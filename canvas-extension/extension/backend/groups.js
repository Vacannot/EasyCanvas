// groups.js: joining and leaving groups, and the course's people list, which is fetched only when you ask for it
// (the lists are long: up to 1,500 people and half a minute per course).
//
// Only this file, quizzes.js and handin.js may send a change to Canvas.
import { CanvasError, GroupError } from "./errors.js";
import { checkPerson } from "./identity.js";
import { fetchGroups, plainError } from "./sync.js";

const ROLE_TEXT = new Map(Object.entries({ StudentEnrollment: "Student", TeacherEnrollment: "Teacher",
  TaEnrollment: "TA", DesignerEnrollment: "Course designer", ObserverEnrollment: "Observer" }));

export class Groups {
  constructor(cache, makeApi) {
    this.cache = cache;
    this.makeApi = makeApi;
  }

  join(groupId) { return this._change(groupId, true); }
  leave(groupId) { return this._change(groupId, false); }

  async _change(groupId, join) {
    const group = this.cache.group(groupId);
    if (!group) throw new GroupError("This group isn't in the app. Sync, then try again.");
    if (join && !group.joinable) {
      throw new GroupError("You can't join this group yourself: it's full, or the teachers put people in it.");
    }
    if (!join && !group.mine) throw new GroupError("You're not in this group.");
    const api = this.makeApi();
    await checkPerson(this.cache, api, `you didn't ${join ? "join" : "leave"} the group`);
    try {
      if (join) await api.send("POST", `groups/${groupId}/memberships`, { user_id: "self" });
      else await api.send("DELETE", `groups/${groupId}/memberships/self`);
    } catch (e) {
      if (!(e instanceof CanvasError)) throw e;
      const what = join ? "join" : "leave";
      if ([401, 403].includes(e.status)) {
        throw new GroupError(`Canvas didn't let you ${what} this group (error ${e.status}).`);
      }
      // unsure: perhaps it could
      throw new GroupError(e.unsure ? plainError(e) : `Couldn't ${what} the group: ${plainError(e)}`);
    }
    try {
      await this.refresh(group.course_id, api);
    } catch { // the change itself went through: never say it failed
      throw new GroupError(`You ${join ? "joined" : "left"} the group in Canvas, but the app couldn't load the ` +
        `groups again. Press Sync to see it here.`);
    }
    return this.cache.group(groupId);
  }

  /** Fetches one course's groups again (after a change). */
  async refresh(courseId, api = this.makeApi()) {
    let courseGroups = null;
    try {
      courseGroups = await api.getAll(`courses/${courseId}/groups`);
    } catch (e) {
      if (!(e instanceof CanvasError) || ![401, 403, 404].includes(e.status)) throw e;
    }
    const myGroups = await api.getAll("users/self/groups");
    const getMany = async (paths) => {
      const out = [];
      for (const path of paths) {
        try {
          out.push(await api.getAll(path));
        } catch (e) {
          if (!(e instanceof CanvasError)) throw e;
          out.push(e);
        }
      }
      return out;
    };
    const groups = await fetchGroups(getMany, courseId, courseGroups, myGroups);
    await checkPerson(this.cache, api, "the groups weren't updated"); // never another person's groups in your courses
    await this.cache.replaceGroups(courseId, groups);
  }

  /** The course's people (names and roles), saved in the cache. Returns how many. */
  async fetchPeople(courseId) {
    let users;
    try {
      users = await this.makeApi().getAll(`courses/${courseId}/users`, { "include[]": ["enrollments"] });
    } catch (e) {
      if (!(e instanceof CanvasError)) throw e;
      if ([401, 403, 404].includes(e.status)) {
        throw new GroupError("This course doesn't show its people list to students.");
      }
      throw new GroupError(plainError(e));
    }
    const rows = users.map((u) => {
      const here = (u.enrollments || []).filter((e) => (e.course_id ?? courseId) === courseId);
      const names = here.map((e) => ROLE_TEXT.get(e.type) || ROLE_TEXT.get(e.role) || e.role || "Member");
      const roles = [...new Set(names)].sort();
      return { course_id: courseId, user_id: u.id, name: u.name || "", sortable_name: u.sortable_name || u.name || "",
               roles: roles.length ? roles : ["Member"] };
    });
    await this.cache.replacePeople(courseId, rows);
    return rows.length;
  }
}
