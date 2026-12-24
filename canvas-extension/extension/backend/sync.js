// Sync: fetch the structure of your courses from Canvas into the local cache. A port of canvas-app/sync.py.
//
// Runs once when the app starts and whenever you press Sync. Courses are fetched a few at a time; one course failing
// (closed to students, network hiccup) keeps its earlier rows and doesn't stop the others.
//
// Each course's tasks, modules (with their items), pages, files and announcements are stored together in one write.
// Finished courses don't change, so they are fetched only the first time (and again when a new version of the app syncs
// more than before: see SYNC_VERSION).
//
// Teachers can close parts of a course to students (the Files area, often). Canvas then answers 403 or 404; that part
// is left empty and the course page says why. Any other error fails the whole course, which keeps its earlier rows.
//
// The browser's login can change at any time, so each sync first asks Canvas who is signed in, and again before storing
// what it fetched: another person's courses must never replace yours.
import * as content from "./content.js";
import { CanvasError, SetupError, SignInError, StoreError } from "./errors.js";
import { samePerson } from "./identity.js";
import * as rows from "./rows.js";

const COURSES = 3; // courses fetched at the same time: fast, but polite to Canvas's rate limit
const REQUESTS = 4; // inside one course: requests at the same time

// Raise this when a sync starts fetching more of each course, so finished courses get fetched once more.
// 6 is what the Python app's version 6 fetches: everything up to files linked from texts.
export const SYNC_VERSION = 6;

const HOUR = 3600 * 1000;
// Pages known only from modules have no "last changed" date until they're fetched, so their text is fetched again when
// it's older than this (pages from the Pages list are fetched only when they change).
const PAGE_REFRESH = 12 * HOUR;
// Module-linked files are asked about one by one (the Files area is usually closed), which is most of a sync. A file
// the cache already knows is asked about again only after this long, or on every sync if you've downloaded it (so
// "updated in Canvas" is always right). New files are always asked about.
const FILE_REFRESH = 3 * 24 * HOUR;
// Your results for each quiz are one request per quiz; they're asked for again after this long.
const QUIZ_REFRESH = 12 * HOUR;

const SIGNED_OUT = "You're signed out of Canvas. Sign in to Canvas in this browser, then press Sync.";

/** Canvas won't show this part of the course to students (403/404). */
class Closed extends Error {}
/** The sync this belongs to is over (somebody signed out, or Forget my data): do nothing more. */
class Stopped extends Error {}

/** work(item) for every item, a few at a time: the results in order. The first error stops the rest. */
async function pool(items, size, work) {
  const out = new Array(items.length);
  let next = 0, failed = false;
  const worker = async () => {
    while (next < items.length && !failed) {
      const i = next++;
      try {
        out[i] = await work(items[i]);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

/** The answer, or the CanvasError in its place. Anything else (signed out) is thrown. */
async function orError(promise) {
  try {
    return await promise;
  } catch (e) {
    if (e instanceof CanvasError) return e;
    throw e;
  }
}

/** Canvas won't show this to you, as opposed to an error that may be gone next time. */
const isHidden = (e) => [401, 403, 404].includes(e.status);

// ---------- fetching ----------
/** Your current courses, then the finished ones; courses whose dates hide them from you are left out. */
export async function fetchCourses(api, baseUrl = "") {
  const include = { "include[]": ["term", "total_scores"] };
  const current = (await api.getAll("courses", include)).filter((c) => c.name);
  const seen = new Set(current.map((c) => c.id));
  let finished = await orError(api.getAll("courses", { ...include, enrollment_state: "completed" }));
  if (finished instanceof CanvasError) {
    console.warn(`could not list finished courses (${finished.status})`);
    finished = [];
  }
  return [...current.map((c) => rows.courseRow(c, rows.isFinished(c), baseUrl)),
    ...finished.filter((c) => c.name && !seen.has(c.id)).map((c) => rows.courseRow(c, true, baseUrl))];
}

/** rows.groupRows, with the members of your groups fetched (a few requests). getMany: async (paths) -> each result, or
 * the CanvasError in its place. */
export async function fetchGroups(getMany, courseId, courseGroups, myGroups) {
  const mine = (myGroups || []).filter((g) => g.course_id === courseId).map((g) => g.id);
  const results = await getMany(mine.map((id) => `groups/${id}/users`));
  const members = new Map();
  mine.forEach((id, i) => {
    if (!(results[i] instanceof CanvasError)) members.set(id, results[i].map((u) => u.name || "").sort(byCharacter));
  });
  return rows.groupRows(courseId, courseGroups, myGroups, members);
}

/** Sorted as Python sorts texts: by character, not by UTF-16 unit. */
function byCharacter(a, b) {
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    if (x[i] !== y[i]) return x[i].codePointAt(0) - y[i].codePointAt(0);
  }
  return x.length - y.length;
}

// a page's name as one part of an address
const quotePage = (url) => encodeURIComponent(url)
  .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Everything the app keeps about one course, plus notes on the parts that are closed to students.
 *
 * known: what the cache already has ({pages: Map(url -> {updated_at, body, fetched_at}), files: Map(id -> row),
 * downloaded: Set(file ids), quizzes, discussions, my_groups, syllabus}), so page text and file details are fetched only when
 * they may have changed. now: ms. progress(stage, done, total): told how far it got, for the page ("files 12/40"). */
export async function fetchCourse(api, courseId, baseUrl = "", known = null,
                                  { now = Date.now(), progress = null } = {}) {
  known ??= {};
  const report = (stage, done = 0, total = 0) => progress?.(stage, done, total);
  const stamp = now / 1000;
  const recent = (seconds, limit) => Boolean(seconds) && now - seconds * 1000 < limit;
  const out = { notes: [] };
  const course = `courses/${courseId}`;

  const fetchEach = (stage, paths, method = "get") => {
    let count = 0;
    report(stage, 0, paths.length);
    return pool(paths, REQUESTS, async (path) => {
      const result = await orError(api[method](path));
      report(stage, ++count, paths.length);
      return result;
    });
  };
  const closed = (what, e) => { out.notes.push(`${what} closed to students in Canvas (${e.message}).`); };

  report("course lists");
  // The course's lists don't depend on each other: ask for them all at once
  const lists = {
    assignments: ["assignments", { "include[]": ["submission"], order_by: "position" }],
    submissions: ["students/submissions",
      { "student_ids[]": "self", "include[]": ["submission_comments", "rubric_assessment"] }],
    modules: ["modules", { "include[]": ["items", "content_details"] }],
    pages: ["pages", { sort: "title" }],
    folders: ["folders"],
    files: ["files", { sort: "name" }],
    announcements: ["discussion_topics", { only_announcements: "true" }],
    course: null,
    quizzes: ["quizzes"],
    discussions: ["discussion_topics", { order_by: "recent_activity" }],
    groups: ["groups"],
    assignment_groups: ["assignment_groups"], // for required / optional
  };
  await pool(Object.keys(lists), REQUESTS, async (name) => {
    const [path, params = null] = lists[name] || [];
    lists[name] = await orError(path ? api.getAll(`${course}/${path}`, params)
      : api.get(course, { "include[]": ["syllabus_body"] }));
  });
  /** One of the lists, or else(); Closed is for the caller to note if Canvas hides it from students. */
  const area = (name, hidden) => {
    const r = lists[name];
    if (!(r instanceof CanvasError)) return r;
    if (r.status !== 403 && r.status !== 404) throw r;
    return hidden(new Closed(String(r.status)));
  };
  const none = () => [];

  const { assignments } = lists;
  // without its tasks, the course can't be shown: keep the old copy
  if (assignments instanceof CanvasError) throw assignments;
  out.tasks = assignments.flatMap((a, i) => (rows.isTask(a) ? [rows.taskRow(courseId, a, i)] : []));
  // the teacher's groups of tasks ("Laborationer", "Övningsduggor" …): names say a lot about what's required
  const taskGroups = lists.assignment_groups;
  out.assignment_groups = taskGroups instanceof CanvasError || !taskGroups ? [] : taskGroups.filter((g) => g.id)
    .map((g) => ({ id: g.id, course_id: courseId, name: g.name || "", position: g.position ?? null }));

  const taskIds = new Set(out.tasks.map((t) => t.id));
  out.submissions = area("submissions", none).filter((s) => taskIds.has(s.assignment_id))
    .map((s) => rows.submissionRow(courseId, s));

  let modules = area("modules", (e) => { closed("Modules", e); return []; });
  for (const m of modules) { // big modules come without their items: fetch those separately
    if (m.items && m.items.length >= (m.items_count || 0)) continue;
    const items = await orError(api.getAll(`${course}/modules/${m.id}/items`, { "include[]": ["content_details"] }));
    if (items instanceof CanvasError) {
      if (items.status !== 403 && items.status !== 404) throw items;
      closed("Modules", new Closed(String(items.status)));
      modules = [];
      break;
    }
    m.items = items;
  }
  [out.modules, out.module_items] = rows.moduleRows(courseId, modules);
  const items = out.module_items;

  // Pages: the Pages list, plus pages linked from modules (many courses hide the list but use modules)
  const pages = area("pages", () => {
    out.notes.push("The Pages list is hidden in this course; pages linked from modules are shown.");
    return [];
  });
  out.pages = pages.filter((p) => p.url).map((p) => rows.pageRow(courseId, p));
  const havePages = new Set(out.pages.map((p) => p.url));
  for (const it of items) {
    if (it.type !== "Page" || !it.page_url || havePages.has(it.page_url)) continue;
    havePages.add(it.page_url);
    out.pages.push(rows.pageRow(courseId, { url: it.page_url, title: it.title, html_url: it.html_url,
                                            locked_for_user: it.locked }));
  }

  // Page text: kept from the cache unless the page is new or may have changed
  const stalePages = out.pages.filter((p) => {
    const old = known.pages?.get(p.url);
    if ((old?.body ?? null) === null) return true;
    const unchanged = p.updated_at ? p.updated_at === old.updated_at : recent(old.fetched_at, PAGE_REFRESH);
    if (!unchanged) return true;
    Object.assign(p, { body: old.body, fetched_at: old.fetched_at, updated_at: p.updated_at || old.updated_at });
    return false;
  });
  const pageAnswers = await fetchEach("pages", stalePages.map((p) => `${course}/pages/${quotePage(p.url)}`));
  stalePages.forEach((p, i) => {
    const r = pageAnswers[i];
    if (r instanceof CanvasError) {
      if (![401, 403, 404].includes(r.status)) throw r;
      Object.assign(p, { body: "", fetched_at: stamp, locked: 1 }); // hidden or removed
      return;
    }
    Object.assign(p, { body: r.body || "", fetched_at: stamp, updated_at: r.updated_at ?? null,
                       title: r.title || p.title, page_id: r.page_id || p.page_id,
                       front_page: r.front_page || p.front_page ? 1 : 0, locked: r.locked_for_user ? 1 : 0 });
  });

  const announcements = area("announcements", (e) => { closed("Announcements", e); return []; });
  out.announcements = announcements.map((a) => rows.announcementRow(courseId, a));

  // Syllabus (most courses have one, some leave it empty)
  const info = lists.course;
  const syllabus = info instanceof CanvasError ? (isHidden(info) ? "" : known.syllabus) : info.syllabus_body;
  out.course_info = [{ course_id: courseId, syllabus: syllabus || "" }]; // a passing error keeps what there was

  // Quizzes (classic ones: New Quizzes are external tools and only show as tasks), with your results
  out.quizzes = area("quizzes", none).map((q, i) => rows.quizRow(courseId, q, i));
  const staleQuizzes = out.quizzes.filter((q) => {
    const old = known.quizzes?.get(q.id);
    if (!recent(old?.results_at, QUIZ_REFRESH)) return true;
    Object.assign(q, { results: old.results, results_at: old.results_at });
    return false;
  });
  const results = await fetchEach("quizzes", staleQuizzes.map((q) => `${course}/quizzes/${q.id}/submissions`));
  const keep = ["attempt", "score", "kept_score", "finished_at", "workflow_state", "time_spent"];
  staleQuizzes.forEach((q, i) => {
    const r = results[i];
    // locked or closed: no results to show
    q.results = r instanceof CanvasError ? known.quizzes?.get(q.id)?.results || []
      // only these: an attempt also has a validation token
      : (r.quiz_submissions || []).map((x) => Object.fromEntries(keep.map((k) => [k, x[k] ?? null])));
    q.results_at = stamp;
  });

  // Discussions (not announcements), with their threads; a thread is fetched again only when it changed
  out.discussions = area("discussions", none).filter((d) => !d.is_announcement)
    .map((d) => rows.discussionRow(courseId, d));
  const staleThreads = out.discussions.filter((d) => {
    const old = known.discussions?.get(d.id);
    if ((old?.view ?? null) === null || old.view_key !== d.view_key) return true;
    d.view = old.view;
    return false;
  });
  const views = await fetchEach("discussions", staleThreads.map((d) => `${course}/discussion_topics/${d.id}/view`));
  // 403: the course wants you to post before you can read replies
  staleThreads.forEach((d, i) => {
    if (!(views[i] instanceof CanvasError)) d.view = views[i] ?? {};
    else if (isHidden(views[i])) d.view = "";
    else { // a passing error: what was there stays, and it's asked for again next time
      const old = known.discussions?.get(d.id);
      Object.assign(d, { view: old?.view ?? null, view_key: old?.view_key ?? null });
    }
  });

  // Groups: the course's, and yours (known.my_groups, fetched once per sync for all courses)
  out.groups = await fetchGroups((paths) => fetchEach("groups", paths, "getAll"), courseId,
                                 area("groups", () => null), known.my_groups);

  // What each task description, page, announcement and discussion links to (for "material for this task")
  const texts = [
    ...assignments.filter((a) => taskIds.has(a.id)).map((a) => ["task", a.id, a.description]),
    ...out.pages.map((p) => ["page", p.url, p.body]),
    ...announcements.map((a) => ["announcement", a.id, a.message]),
    ...out.discussions.map((d) => ["discussion", d.id, d.message]),
  ];
  out.links = texts.flatMap(([type, id, body]) => rows.linkRows(courseId, type, id, body, baseUrl));
  // files those texts link to (not pictures, which are fetched when a page is shown), in this course
  const linkedFiles = texts.flatMap(([, , body]) => content.links(body, baseUrl))
    .filter((x) => x.kind === "file" && x.as === "link" && [null, undefined, courseId].includes(x.course_id))
    .map((x) => x.id);

  // Files: the Files area, plus files linked from modules and from the texts above. When the Files area is closed,
  // Canvas still answers for each linked file on its own, so those are fetched one by one.
  const folders = new Map(area("folders", none) // closed: files are still listed, just without folder names
    .map((f) => [f.id, (f.full_name || "").split("/").slice(1).join("/")])); // drop "course files"
  const files = area("files", () => {
    out.notes.push("The Files area is closed in this course; files linked from modules and texts are shown.");
    return [];
  });
  out.files = files.map((f) => rows.fileRow(courseId, f, folders, stamp));
  const haveFiles = new Set(out.files.map((f) => f.id));
  const wanted = [];
  // files linked from modules, then from task descriptions, pages, announcements and discussions
  const candidates = [
    ...items.filter((it) => it.type === "File" && it.content_id).map((it) => [it.content_id, it.title]),
    ...linkedFiles.map((id) => [id, null]),
  ];
  for (const [id, title] of candidates) {
    if (haveFiles.has(id)) continue;
    haveFiles.add(id);
    const old = known.files?.get(id);
    if (old && !known.downloaded?.has(id) && recent(old.fetched_at, FILE_REFRESH)) {
      out.files.push(Object.fromEntries(rows.FILE_COLUMNS.map((k) => [k, old[k] ?? null]))); // as the cache has it
    } else {
      wanted.push([id, title]);
    }
  }
  const metas = await fetchEach("files", wanted.map(([id]) => `${course}/files/${id}`));
  wanted.forEach(([id, title], i) => {
    let meta = metas[i];
    if (meta instanceof CanvasError) {
      if (![401, 403, 404].includes(meta.status)) throw meta;
      if (title === null) return; // a link to a file that's hidden or gone: nothing to list
      meta = { id, display_name: title, locked_for_user: true }; // hidden
    }
    out.files.push(rows.fileRow(courseId, meta, folders, stamp));
  });
  return out;
}

// Which part of a course a Canvas address is about, for error messages
const PARTS = [["students/submissions", "your submissions"], ["assignments", "its tasks"], ["modules", "its modules"],
  ["pages", "its pages"], ["folders", "its files"], ["files", "its files"], ["discussion_topics", "its announcements"],
  ["courses", "your course list"]];

/** What went wrong, in words a student can act on (never the address with its details). */
export function plainError(e) {
  if (e instanceof StoreError) return e.message; // it says what to do (free some space, reload the page)
  if (!(e instanceof CanvasError)) {
    return `Something unexpected went wrong (${e?.name || "Error"}). Press Sync again; if it keeps happening, ` +
      "tell whoever gave you the app.";
  }
  const { status } = e;
  if (e.unsure) { // a change (canvas.js send): pressing it again could do it twice
    const why = typeof status === "number" ? `Canvas had a problem (error ${status})` : "Canvas didn't answer";
    return `${why}, so it isn't known whether this went through. Check in Canvas before trying again.`;
  }
  const part = PARTS.find(([key]) => (e.url || "").includes(key))?.[1] || "data";
  if (status === "network error") {
    return `Couldn't fetch ${part}: Canvas didn't answer. Check your internet connection and press Sync again.`;
  }
  if (status === 429 || status >= 500) {
    return `Couldn't fetch ${part}: Canvas had a problem (error ${status}). Press Sync again in a while.`;
  }
  if (status === 401 || status === 403) {
    return `Couldn't fetch ${part}: Canvas doesn't let you see it (error ${status}).`;
  }
  if (status === 404) {
    return `Couldn't fetch ${part}: Canvas couldn't find it (error 404). The course may have changed.`;
  }
  return `Couldn't fetch ${part}: Canvas answered with an error (${status}).`;
}

const seconds = () => Date.now() / 1000;

// The app syncs when it's opened. Reloading the page or opening it again shortly after isn't "opened" again.
const SYNC_AGAIN_AFTER = 15 * 60;

/** When the app starts: is it time to sync? Also if the last sync never ended, because its tab was closed. */
export function syncDue(cache) {
  const last = cache.getState("last_sync");
  return Boolean(cache.getState("account")) &&
    (!last || seconds() - last > SYNC_AGAIN_AFTER || Boolean(cache.getState("sync_started")));
}

/** Runs one sync at a time and reports how far it got. */
export class Syncer {
  constructor(cache, makeApi, baseUrl = "") {
    this.cache = cache;
    this.makeApi = makeApi; // () -> Canvas client
    this.baseUrl = baseUrl;
    // Goes up when a sync has written course data, so that every tab knows when to load again. It starts at the time, so
    // that the next tab to run the syncs has other numbers.
    this.dataVersion = Date.now();
    this.afterSync = null; // (startedAt) -> anything, called when a sync has finished
    this.reset();
  }

  /** Forget the last sync (after "Forget my data"). One that is still going stops, and stores nothing more. */
  reset() {
    if (this._run) this._run.stopped = true;
    this.dataVersion++;
    this._run = null; // the sync going on: {stopped}
    this._finished = Promise.resolve();
    this._now = new Map(); // course id -> what's being fetched
    this._status = { running: false, done: 0, total: 0, error: null, failed: 0, needs_login: false, started_at: null,
                     finished_at: this.cache.getState("last_sync") };
  }

  /** What the page shows: times in seconds; now: the courses being fetched, [{course, stage, done, total}]. */
  status() {
    const now = [...this._now.values()].map((x) => ({ ...x })).sort((a, b) => byCharacter(a.course, b.course));
    return { ...this._status, now };
  }

  /** Start a sync in the background. Returns false if one is already running. */
  start() {
    if (this._status.running) return false;
    const run = { stopped: false };
    this._run = run;
    this._now.clear();
    Object.assign(this._status, { running: true, done: 0, total: 0, error: null, failed: 0, needs_login: false,
                                  started_at: seconds() });
    this._finished = this._sync(run);
    return true;
  }

  /** The same, for waiting until it's done (or until the one already running is). Never fails: see status(). */
  run() {
    this.start();
    return this._finished;
  }

  /** The Canvas client for one sync: once that has stopped, its requests in line aren't sent any more. */
  _client(run) {
    const api = this.makeApi();
    const ask = (method) => async (...args) => {
      this._check(run);
      const answer = await api[method](...args);
      this._check(run);
      return answer;
    };
    return { get: ask("get"), getAll: ask("getAll") };
  }

  _check(run) { if (run.stopped) throw new Stopped(); }

  async _sync(run) {
    await null; // start() returns first
    const startedAt = this._status.started_at;
    const { cache, baseUrl } = this;
    const outcome = {};
    try {
      if (!cache.getState("account")) {
        throw new SetupError("The app isn't connected to Canvas yet. Connect it on the setup screen, then sync.");
      }
      const api = this._client(run);
      samePerson(cache, await api.get("users/self"), "nothing was synced");
      await cache.setState("sync_started", startedAt); // see syncDue
      const courses = await fetchCourses(api, baseUrl);
      let myGroups = await orError(api.getAll("users/self/groups"));
      if (myGroups instanceof CanvasError) {
        console.warn(`could not list your groups (${myGroups.status})`);
        myGroups = [];
      }
      samePerson(cache, await api.get("users/self"), "nothing was synced");
      this._check(run);
      await cache.replaceCourses(courses);
      this.dataVersion++;
      const synced = new Map(cache.courses().map((c) => [c.id, c]));
      const todo = courses.map((c) => c.id).filter((id) => {
        const c = synced.get(id);
        return !(c?.finished && c.synced_at && (c.sync_version || 0) >= SYNC_VERSION);
      });
      this._check(run);
      this._status.total = todo.length;
      await pool(todo, COURSES, (id) => this._syncCourse(run, api, id, myGroups, baseUrl));
      this._check(run);
      const finishedAt = seconds();
      await cache.setState("last_sync", finishedAt);
      outcome.finished_at = finishedAt;
    } catch (e) {
      if (run.stopped) return; // reset() has made a new status
      if (e instanceof SignInError) Object.assign(outcome, { error: SIGNED_OUT, needs_login: true });
      else if (e instanceof SetupError || e instanceof StoreError) outcome.error = e.message;
      else {
        console.warn(`sync: ${e.name} ${e.status ?? ""}`); // no message: it could quote course content
        outcome.error = plainError(e);
      }
    }
    if (run.stopped) return;
    run.stopped = true; // what other courses still had going on ends here: nothing is stored after this
    try { await cache.setState("sync_started", null); } catch { /* the next start syncs once more */ }
    if (this._run !== run) return; // Forget my data came in between
    // what was synced is made searchable now, not when you type
    cache.warmUpSearch().catch((e) => console.warn(`search: ${e.name}`));
    this._now.clear();
    Object.assign(this._status, outcome, { running: false });
    if (outcome.finished_at && this.afterSync) { // e.g. a notification about what's new (changes.afterSync)
      try { await this.afterSync(startedAt); } catch (e) { console.warn(`after sync: ${e.name}`); }
    }
  }

  async _syncCourse(run, api, courseId, myGroups, baseUrl) {
    const { cache } = this;
    const course = cache.courseNames().get(courseId) ?? String(courseId);
    const progress = (stage, done, total) => {
      if (!run.stopped) this._now.set(courseId, { course, stage, done, total });
    };
    try {
      const [files, downloaded] = cache.fileVersions(courseId);
      const known = { pages: cache.pageVersions(courseId), files, downloaded, quizzes: cache.quizVersions(courseId),
                      discussions: cache.discussionVersions(courseId), my_groups: myGroups,
                      syllabus: cache.syllabus(courseId) };
      const data = await fetchCourse(api, courseId, baseUrl, known, { progress });
      samePerson(cache, await api.get("users/self"), "the sync stopped");
      this._check(run);
      await cache.replaceCourseData(courseId, data, SYNC_VERSION);
      this.dataVersion++;
    } catch (e) {
      // signed out, somebody else signed in, no room: that goes for the other courses too
      if ([SignInError, SetupError, StoreError].some((kind) => e instanceof kind) || run.stopped) throw e;
      console.warn(`course ${courseId}: ${e.name} ${e.status ?? ""}`);
      await cache.courseFailed(courseId, `${plainError(e)} What was fetched before is still shown.`);
      if (!run.stopped) this._status.failed++;
    }
    if (run.stopped) return;
    this._status.done++;
    this._now.delete(courseId);
  }
}
