// groups.js: joining and leaving, the people list. Ported from test_groups, test_join_and_leave_group, test_people and
// test_no_other_code_sends_changes in canvas-app/test_app.py; what the routes check (confirm: true) is app.js's.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { Canvas } from "../extension/backend/canvas.js";
import { CanvasError, GroupError, SignInError } from "../extension/backend/errors.js";
import { Groups } from "../extension/backend/groups.js";
import { fakeApi, signIn } from "./fakeapi.js";
import { startFakeCanvas } from "./fakecanvas.js";
import { noPython, python } from "./parity.js";
import { sampleCache } from "./sample.js";

async function setup(api = fakeApi()) {
  const cache = await sampleCache();
  await signIn(cache);
  return { cache, api, groups: new Groups(cache, () => api) };
}
const refused = (message) => ({ name: "GroupError", message });

test("only groups, quizzes and hand-ins send changes", () => {
  const folder = new URL("../extension/backend/", import.meta.url);
  // join, leave; start, answer, turn in; upload address, hand in
  const changes = { "groups.js": 2, "quizzes.js": 3, "handin.js": 2 };
  for (const name of readdirSync(folder)) {
    if (!name.endsWith(".js") || name === "canvas.js") continue;
    const code = readFileSync(new URL(name, folder), "utf8");
    assert.equal(code.split(".send(").length - 1, changes[name] || 0, `${name}: .send(`);
    assert.equal(code.split(".uploadFile(").length - 1, name === "handin.js" ? 1 : 0, `${name}: .uploadFile(`);
  }
});

test("join and leave", async () => {
  const { cache, api, groups } = await setup();
  assert.equal((await groups.join(72)).mine, 1);
  assert.deepEqual(api.writes, [["POST", "groups/72/memberships", { user_id: "self" }, null]]);
  assert.deepEqual([cache.group(72).members, cache.group(72).joinable, cache.group(71).members],
    [["Me"], 0, ["Ada", "Bo"]]);
  const left = await groups.leave(72);
  assert.deepEqual([left.mine, left.joinable], [0, 1]);
  assert.deepEqual(api.writes.at(-1), ["DELETE", "groups/72/memberships/self", null, null]);
});

test("refused here first: nothing is sent", async () => {
  const { api, groups } = await setup();
  const cannot = refused("You can't join this group yourself: it's full, or the teachers put people in it.");
  await assert.rejects(groups.join(73), cannot, "full");
  await assert.rejects(groups.join(71), cannot, "teachers choose");
  await assert.rejects(groups.leave(72), refused("You're not in this group."));
  await assert.rejects(groups.join(999), refused("This group isn't in the app. Sync, then try again."));
  assert.deepEqual([api.writes, api.calls], [[], []]);
});

test("Canvas's errors, in plain words", async () => {
  const { cache, api, groups } = await setup();
  const url = "https://canvas.example/api/v1/groups/72/memberships";
  const fails = (e) => { api.send = async () => { throw e; }; };
  fails(new CanvasError(403, url, "no"));
  await assert.rejects(groups.join(72), refused("Canvas didn't let you join this group (error 403)."));
  fails(new CanvasError(404, url));
  await assert.rejects(groups.leave(71), refused("Couldn't leave the group: Couldn't fetch data: Canvas couldn't find it (error 404). The course may have changed."));
  fails(Object.assign(new CanvasError("network error", url), { unsure: true }));
  await assert.rejects(groups.join(72), refused("Canvas didn't answer, so it isn't known whether this went through. Check in Canvas before trying again."));
  fails(new SignInError("out"));
  await assert.rejects(groups.join(72), SignInError);
  assert.equal(cache.group(72).mine, 0);
  // the change went through, only reading the groups again failed: that's what is said
  delete api.send;
  api.data["users/self/groups"] = undefined;
  api.getAll = async () => { throw new CanvasError(500, "x"); };
  await assert.rejects(groups.join(72), refused("You joined the group in Canvas, but the app couldn't load the groups again. Press Sync to see it here."));
});

test("somebody else is signed in: nothing is sent, and their groups aren't stored", async () => {
  const { cache, api, groups } = await setup();
  const before = JSON.stringify(cache.groups(1));
  const other = { id: 99, name: "Bo Ek", short_name: "Bo" };
  api.data["users/self"] = other;
  await assert.rejects(groups.join(72), { name: "SetupError", message: "You're signed in to Canvas as Bo, but the app holds " +
    "Ada's courses, so you didn't join the group. Sign in to Canvas as Ada, or use Settings → Forget my data first." });
  await assert.rejects(groups.leave(71), /so you didn't leave the group/);
  await assert.rejects(groups.refresh(1), /the groups weren't updated/);
  api.data["users/self"] = new CanvasError("network error", "x");
  await assert.rejects(groups.join(72), { name: "SetupError", message: "Canvas didn't say who is signed in (no answer), so " +
    "you didn't join the group. Check your internet connection and try again." });
  assert.deepEqual([api.writes, JSON.stringify(cache.groups(1))], [[], before]);
});

test("a course that hides its groups still shows yours", async () => {
  const { cache, api, groups } = await setup();
  api.data["courses/1/groups"] = new CanvasError(403, "x");
  api.data["groups/71/users"] = new CanvasError(403, "x");
  await groups.refresh(1);
  assert.deepEqual(cache.groups(1).map((g) => [g.id, g.mine, g.members]), [[71, true, []]]);
});

test("people", async () => {
  const { cache, api, groups } = await setup();
  assert.equal(await groups.fetchPeople(1), 2);
  const [people, at] = cache.people(1);
  assert.deepEqual(people.map((p) => [p.name, p.roles]), [["Teach Er", ["Teacher"]], ["Ada Lovelace", ["Student"]]]);
  assert.ok(at > 0);
  api.data["courses/1/users"] = new CanvasError(401, "x");
  await assert.rejects(groups.fetchPeople(1), refused("This course doesn't show its people list to students."));
  api.data["courses/1/users"] = new CanvasError(500, "https://canvas.example/api/v1/courses/1/users");
  await assert.rejects(groups.fetchPeople(1), GroupError);
  assert.equal(cache.people(1)[0].length, 2, "the earlier list stays");
});

test("people's roles are Python's", { skip: noPython }, async () => {
  const users = [
    { id: 1, name: "A", enrollments: [{ type: "TaEnrollment" }, { type: "StudentEnrollment", course_id: 1 },
      { type: "StudentEnrollment" }] },
    { id: 2, sortable_name: null, enrollments: [{ type: "TeacherEnrollment", course_id: 2 }] },
    { id: 3, name: "C", enrollments: [{ type: "Custom", role: "DesignerEnrollment" },
      { type: "constructor", role: "Grader" }, {}] },
    { id: 4, name: "D", sortable_name: "D, d" }, { id: 5, name: null,
      enrollments: [{ role: "Övrig" }, { role: "Zeta" }] },
  ];
  const theirs = python(`
import json, settings, groups
class Cache:
    def replace_people(self, course_id, rows): self.rows = rows
class Api:
    def get_all(self, path, params): return data
cache = Cache()
groups.Groups(cache, Api).fetch_people(1)
out = [dict(r, roles=json.loads(r["roles"])) for r in cache.rows]`, users);
  let mine;
  const api = { getAll: async () => users };
  await new Groups({ replacePeople: async (id, rows) => { mine = rows; } }, () => api).fetchPeople(1);
  assert.deepEqual(mine, theirs);
});

test("over HTTP, with the browser's login", async (t) => {
  const fake = await startFakeCanvas();
  t.after(() => fake.close());
  const cookies = (await fetch(`${fake.url}/login/fake`)).headers.getSetCookie().map((c) => c.split(";")[0]);
  const csrf = decodeURIComponent(cookies.find((c) => c.startsWith("_csrf_token=")).slice(12));
  const browser = (url, options = {}) => fetch(url, { ...options,
    headers: { ...options.headers, ...(options.credentials === "include" ? { Cookie: cookies.join("; ") } : {}) } });
  const { cache, groups } = await setup(new Canvas(fake.url, { fetch: browser, csrf: async () => csrf,
    sleep: async () => {} }));
  await groups.join(72);
  assert.deepEqual([cache.group(72).mine, cache.group(72).members], [1, ["Me"]]);
  await groups.leave(72);
  assert.equal(cache.group(72).mine, 0);
  assert.deepEqual(fake.state.changes(), ["POST groups/72/memberships", "DELETE groups/72/memberships/self"]);
  fake.state.fail("memberships", "drop");
  await assert.rejects(groups.join(72), /^GroupError: Canvas didn't answer, so it isn't known/);
  assert.equal(fake.state.changes().length, 3, "sent once");
  assert.equal(await groups.fetchPeople(1), 2);
  fake.state.logout();
  await assert.rejects(groups.join(72), SignInError);
});
