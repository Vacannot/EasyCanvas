// The sync: SyncTests and the sync part of ChangesTests of canvas-app/test_app.py, what's new here (who is signed in, one
// sync at a time, Forget my data), and the same syncs run by the Python app, table by table.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Cache, COURSE_TABLES } from "../extension/backend/cache.js";
import { Canvas } from "../extension/backend/canvas.js";
import * as changes from "../extension/backend/changes.js";
import { CanvasError, SignInError, StoreError } from "../extension/backend/errors.js";
import { EXCERPT_CHARS } from "../extension/backend/rows.js";
import { MemoryStore } from "../extension/backend/store.js";
import { fetchCourse, fetchCourses, fetchGroups, plainError, syncDue, Syncer, SYNC_VERSION } from "../extension/backend/sync.js";
import { BASE, browserFetch, canvasData, FakeApi, fakeApi, signIn } from "./fakeapi.js";
import { startFakeCanvas } from "./fakecanvas.js";
import { noPython, python } from "./parity.js";
import { loadRealData } from "./realdata.js";

const refused = (status, path = "x", text = "") => new CanvasError(status, `${BASE}/api/v1/${path}`, text);

async function setUp({ account = 5, fake = fakeApi(), base = BASE } = {}) {
  const store = new MemoryStore();
  await store.open();
  const cache = await Cache.open(store);
  if (account) await signIn(cache, account);
  const syncer = new Syncer(cache, () => fake);
  syncer.baseUrl = base; // as App does
  return { store, cache, fake, syncer, count: (path) => fake.calls.filter((c) => c === path).length,
           course: (id) => cache.courses().find((c) => c.id === id) };
}
/** Changes stored rows of a course table, as if time had passed. */
function age(cache, table, column, seconds, where = () => true) {
  for (const data of cache._t.coursedata.values()) for (const r of data[table]) if (where(r) && r[column]) r[column] -= seconds;
}
const until = async (ready) => { while (!ready()) await new Promise((r) => setTimeout(r, 1)); };
/** A promise to be settled from outside. */
const gate = () => Promise.withResolvers();

// what goes wrong on purpose is logged: keep it, to check that it never quotes anything
const logged = [];
for (const level of ["warn", "error", "log"]) console[level] = (...args) => { logged.push(args.join(" ")); };

test("courses", async () => {
  const { syncer, cache, course } = await setUp();
  await syncer.run();
  assert.deepEqual(cache.courses().map((c) => c.id).sort(), [1, 2, 3]);
  assert.equal(cache.courses().at(-1).id, 3, "finished courses come last");
  assert.deepEqual([course(1).finished, course(3).finished], [0, 1]);
  assert.equal(course(1).html_url, "https://canvas.example/courses/1");
  assert.deepEqual([course(1).total_score, course(1).total_grade, course(1).total_hidden], [87.5, "4", 0]);
  assert.deepEqual([course(2).total_score, course(2).total_hidden], [null, 1], "the course hides its total");
});

test("tasks, their kinds and status", async () => {
  const { syncer, cache } = await setUp();
  await syncer.run();
  const tasks = Object.fromEntries(cache.tasks(1).map((t) => [t.id, t]));
  assert.deepEqual(Object.fromEntries(Object.values(tasks).map((t) => [t.id, `${t.kind} ${t.status}`])), {
    11: "assignment todo", 12: "quiz graded", 14: "discussion submitted", 15: "assignment offline", 16: "assignment missing",
    17: "assignment excused", 18: "external todo" }, "ungraded and unpublished items are not tasks");
  assert.deepEqual([tasks[12].score, tasks[12].quiz_id, tasks[14].discussion_id, tasks[14].late], [8, 120, 140, true]);
  assert.deepEqual(tasks[11].hand_in, ["online_upload"]);
  assert.deepEqual(cache.tasks(1).slice(0, 2).map((t) => t.id), [16, 11], "dated tasks first, earliest first");
});

test("course material", async () => {
  const { syncer, cache, count, course } = await setUp();
  await syncer.run();
  const m = cache.material(1);
  assert.deepEqual(m.modules.map((x) => x.name), ["Week 1", "Week 2"]);
  assert.deepEqual(m.modules[0].items.map((i) => i.title), ["Lecture 1 slides", "Hand-in 1", "Exercises.pdf", "Old notes.pdf", "Lab rules"]);
  assert.equal(m.modules[0].items[1].due_at, "2026-12-20T22:59:00Z");
  assert.deepEqual(m.modules[1].items.map((i) => [i.page_url, i.locked]), [["reading-guide", true]], "big module's items fetched");
  assert.deepEqual(m.pages.map((p) => p.title), ["Start here", "Lab rules", "Reading guide"], "front page first; pages only linked from modules too");
  const files = Object.fromEntries(m.files.map((f) => [f.name, f]));
  assert.deepEqual(Object.keys(files).sort(), ["Exercises.pdf", "Lecture 1.pdf", "Old notes.pdf", "Syllabus.pdf"]);
  assert.deepEqual([files["Exercises.pdf"].size, files["Exercises.pdf"].folder], [999, "Lectures"], "module file fetched on its own");
  assert.ok(files["Old notes.pdf"].locked, "a file Canvas won't show is listed as locked");
  assert.equal(count("courses/1/files/701"), 0, "files already listed aren't fetched again");
  assert.deepEqual([files["Lecture 1.pdf"].folder, files["Syllabus.pdf"].folder], ["Lectures", ""]);
  assert.equal(files["Lecture 1.pdf"].content_type, "application/pdf");
  const [a] = m.announcements;
  assert.equal(a.author, "Teacher");
  assert.ok(a.excerpt.startsWith("Hello class!") && a.excerpt.length <= EXCERPT_CHARS + 1);
  assert.deepEqual(course(1).notes, []);
});

test("a closed area is noted and the rest kept", async () => {
  const { syncer, cache, fake, course } = await setUp();
  fake.data["courses/1/files"] = refused(403);
  fake.data["courses/1/folders"] = refused(403);
  await syncer.run();
  assert.equal(course(1).error, null);
  assert.ok(course(1).notes.some((n) => n.includes("Files")));
  const m = cache.material(1);
  assert.deepEqual(m.files.map((f) => f.name).sort(), ["Exercises.pdf", "Lecture 1.pdf", "Old notes.pdf", "Syllabus.pdf"],
    "files linked from modules, and from texts (Syllabus.pdf: only a page links it), are listed");
  assert.equal(m.modules.length, 2);
});

test("files linked only from texts", async () => {
  // most Chalmers courses close the Files area; a task description can link a file no module has
  const { syncer, cache, fake, count } = await setUp();
  fake.data["courses/1/files"] = refused(403);
  fake.data["courses/1/assignments"][0].description += '<a href="https://canvas.example/courses/1/files/708?verifier=X&wrap=1">sheet</a>' +
    '<a href="/courses/1/files/799">removed</a> <a href="/courses/9/files/800">other course</a>';
  fake.data["courses/1/files/708"] = { id: 708, display_name: "Sheet 4.pdf", size: 10, url: `${BASE}/files/708/download?verifier=Q` };
  await syncer.run();
  assert.equal(cache.file(708).name, "Sheet 4.pdf");
  assert.equal(cache.file(799), null, "a link to a file that's gone isn't listed");
  assert.equal(count("courses/1/files/800"), 0, "another course's file is that course's business");
  assert.equal(count("courses/1/files/705"), 0, "pictures are fetched when shown, not listed");
  await syncer.run();
  assert.equal(count("courses/1/files/708"), 1, "known and recent: kept from the cache");
});

test("an area's error keeps the earlier material", async () => {
  const { syncer, cache, fake, course } = await setUp();
  await syncer.run();
  fake.data["courses/1/pages"] = refused(500, "courses/1/pages");
  await syncer.run();
  assert.match(course(1).error, /500/);
  assert.deepEqual([cache.material(1).pages.length, cache.material(1).files.length], [3, 4]);
});

test("a 401 for something a student may not see is not a sign-out", async () => {
  const { syncer, cache, fake, course } = await setUp();
  fake.data["courses/1/pages/lab-rules"] = refused(401);
  fake.data["courses/1/files/703"] = refused(401);
  fake.data["courses/1/discussion_topics/61/view"] = refused(401);
  await syncer.run();
  assert.deepEqual([course(1).error, syncer.status().error, syncer.status().needs_login], [null, null, false]);
  assert.deepEqual([cache.page(1, "lab-rules").locked, cache.file(703).locked, cache.discussion(61).view], [1, 1, ""]);
});

test("a finished course is fetched once, and again when a sync fetches more", async () => {
  const { syncer, cache, count } = await setUp();
  await syncer.run();
  await syncer.run();
  assert.deepEqual([count("courses/3/assignments"), count("courses/1/assignments")], [1, 2]);
  assert.equal(cache.courses().find((c) => c.id === 3).sync_version, SYNC_VERSION);
  cache._t.course_sync.get(3).sync_version = 1; // as if synced by an older app, which only fetched tasks
  await syncer.run();
  await syncer.run();
  assert.deepEqual([count("courses/3/assignments"), count("courses/3/modules")], [2, 2]);
});

test("page text, links and submissions", async () => {
  const { syncer, cache } = await setUp();
  await syncer.run();
  assert.match(cache.page(1, "reading-guide").body, /the syllabus/);
  const links = cache.courseGraph(1).links.map((l) => `${l.from_type} ${l.from_id} ${l.to_type} ${l.to_id}`);
  for (const l of ["task 11 page reading-guide", "task 11 file 701", "page reading-guide file 702", "page lab-rules file 705"]) assert.ok(links.includes(l), l);
  assert.equal(cache.task(11).submission_raw.submission_comments[0].comment, "Good work");
  assert.equal(cache.task(13), null);
});

test("unchanged pages aren't fetched again; pages only modules know are, after a while", async () => {
  const { syncer, cache, fake, count } = await setUp();
  await syncer.run();
  await syncer.run();
  assert.deepEqual([count("courses/1/pages/reading-guide"), count("courses/1/pages/lab-rules")], [1, 1]);
  fake.data["courses/1/pages"][0].updated_at = "2026-12-01T10:00:00Z"; // changed in Canvas
  await syncer.run();
  assert.equal(count("courses/1/pages/reading-guide"), 2);
  age(cache, "pages", "fetched_at", 13 * 3600, (p) => p.url === "lab-rules");
  await syncer.run();
  assert.equal(count("courses/1/pages/lab-rules"), 2);
});

test("known files aren't asked about again, downloaded ones are", async () => {
  const { syncer, cache, fake, count } = await setUp();
  fake.data["courses/1/files"] = refused(403); // like most Chalmers courses
  await syncer.run();
  assert.equal(count("courses/1/files/703"), 1);
  await cache.saveDownload({ file_id: 701, course_id: 1, name: "Lecture 1.pdf", path: "file:701", size: 5, updated_at: null,
                             modified_at: null, fetched_at: 0, old_copies: [] });
  await syncer.run();
  assert.equal(count("courses/1/files/703"), 1, "known and recent: kept from the cache");
  assert.equal(count("courses/1/files/701"), 2, "downloaded: always checked for updates");
  assert.deepEqual([cache.file(703).name, cache.file(703).folder], ["Exercises.pdf", "Lectures"]);
  assert.ok(cache.file(704).locked, "a hidden file stays hidden");
  fake.data["courses/1/files/701"].size = 6; // a newer version of the downloaded file is noticed on the next sync
  await syncer.run();
  assert.deepEqual(cache.updatedFiles().map((f) => f.id), [701]);
  age(cache, "files", "fetched_at", 4 * 86400);
  await syncer.run();
  assert.equal(count("courses/1/files/703"), 2, "after a few days, asked about again");
});

test("progress", async () => {
  const { syncer, fake } = await setUp();
  fake.data["courses/1/files"] = refused(403);
  const seen = [];
  await fetchCourse(fake, 1, BASE, null, { progress: (...x) => seen.push(x) });
  assert.deepEqual([...new Set(seen.map((x) => x[0]))], ["course lists", "pages", "quizzes", "discussions", "groups", "files"]);
  assert.ok(seen.some((x) => x.join() === "files,4,4"), "701, 703 and 704 (modules) and 702 (a page) asked about one by one");
  const hold = gate();
  fake.data["courses/1/pages/lab-rules"] = async () => { await hold.promise; return { url: "lab-rules", body: "" }; };
  const done = syncer.run();
  await until(() => syncer.status().now[0]?.done === 2);
  const s = syncer.status();
  assert.deepEqual(s.now, [{ course: "MVE001", stage: "pages", done: 2, total: 3 }]);
  assert.deepEqual([s.running, s.total, s.done, s.finished_at], [true, 3, 2, null]);
  hold.resolve();
  await done;
  assert.deepEqual(Object.keys(syncer.status()).sort(),
    ["done", "error", "failed", "finished_at", "needs_login", "now", "running", "started_at", "total"]);
  assert.deepEqual(syncer.status().now, [], "nothing left in progress");
});

test("never more than four requests at a time in a course", async () => {
  const { fake } = await setUp();
  let now = 0, most = 0;
  const slow = (method) => async (...args) => {
    most = Math.max(most, ++now);
    await new Promise((r) => setTimeout(r, 1));
    try { return await fake[method](...args); } finally { now--; }
  };
  await fetchCourse({ get: slow("get"), getAll: slow("getAll") }, 1, BASE);
  assert.equal(most, 4);
});

test("errors in plain words", async () => {
  const { syncer, fake, course } = await setUp();
  assert.equal(plainError(refused(503, "courses/1/assignments", "busy")), "Couldn't fetch its tasks: Canvas had a problem (error 503). Press Sync again in a while.");
  assert.match(plainError(refused("network error", "courses/1/modules")), /its modules.*internet connection/);
  assert.match(plainError(new TypeError("x")), /unexpected.*TypeError/);
  const unsure = Object.assign(refused("network error", "groups/1"), { unsure: true });
  assert.match(plainError(unsure), /isn't known whether this went through/);
  fake.data["courses/1/assignments"] = refused(500, "courses/1/assignments");
  await syncer.run();
  assert.ok(course(1).error.startsWith("Couldn't fetch its tasks: Canvas had a problem (error 500)."));
  assert.ok(!course(1).error.includes("canvas.example"));
});

test("search finds what was synced, and the newest text", async () => {
  const { syncer, cache, fake } = await setUp();
  await syncer.run();
  assert.deepEqual([cache.search("rules")[0].kind, cache.search("rules")[0].ref], ["page", "lab-rules"]);
  assert.ok(cache.search("basis").length, "replies are searchable");
  assert.equal(cache.search("syllabus grading")[0].kind, "syllabus");
  fake.data["courses/1/pages/lab-rules"].body = "<p>Safety first</p>";
  age(cache, "pages", "fetched_at", 1e6, (p) => p.url === "lab-rules");
  await syncer.run();
  assert.deepEqual(cache.search("safety").map((h) => h.ref), ["lab-rules"]);
});

test("syllabus, quizzes and discussions", async () => {
  const { syncer, cache, fake, count } = await setUp();
  Object.assign(fake.data["courses/1/quizzes/41/submissions"].quiz_submissions[0], { validation_token: "SECRET" });
  await syncer.run();
  const m = cache.material(1);
  assert.match(cache.syllabus(1), /Grading/);
  assert.ok(m.has_syllabus);
  assert.deepEqual(m.quizzes.map((q) => q.title), ["Warm-up quiz", "Graded quiz"]);
  assert.equal(m.quizzes[0].results[0].kept_score, 4);
  assert.equal(cache.quizForTask(11).id, 42);
  assert.deepEqual(m.discussions.map((d) => d.title), ["Questions about vectors", "Post first"]);
  assert.equal(cache.discussion(62).view, "", "Canvas hides replies until you post");
  // the next sync asks only for what may have changed
  const asked = () => [count("courses/1/discussion_topics/61/view"), count("courses/1/quizzes/41/submissions")];
  await syncer.run();
  assert.deepEqual(asked(), [1, 1]);
  fake.data["courses/1/discussion_topics?discussions"][0].discussion_subentry_count = 3; // a new reply
  age(cache, "quizzes", "results_at", 13 * 3600);
  await syncer.run();
  assert.deepEqual(asked(), [2, 2]);
  assert.ok(!JSON.stringify([...cache._t.coursedata.values()]).includes("SECRET"), "an attempt's token isn't kept");
});

test("a passing error keeps the syllabus and the replies there were, and they're asked for again", async () => {
  const { syncer, cache, fake, count } = await setUp();
  const view = "courses/1/discussion_topics/61/view", before = { ...fake.data };
  fake.data[view] = refused(500);
  await syncer.run();
  assert.equal(cache.discussion(61).view, null, "not known, which isn't the same as hidden");
  Object.assign(fake.data, { [view]: before[view] });
  await syncer.run();
  assert.ok(cache.discussion(61).view.view.length, "asked for again, though nothing else changed");
  fake.data["courses/1/discussion_topics?discussions"][0].discussion_subentry_count = 3;
  Object.assign(fake.data, { [view]: refused(503), "courses/1": refused(503) });
  await syncer.run();
  assert.ok(cache.discussion(61).view.view.length);
  assert.match(cache.syllabus(1), /Grading/);
  const asked = count(view);
  Object.assign(fake.data, { [view]: refused(403), "courses/1": refused(403) });
  await syncer.run();
  assert.equal(count(view), asked + 1);
  assert.deepEqual([cache.discussion(61).view, cache.syllabus(1)], ["", ""], "hidden now");
});

test("no keys of files in the files' rows", async () => {
  const { syncer, cache, store } = await setUp();
  await syncer.run();
  for (const id of [701, 702, 703]) assert.ok(!JSON.stringify(cache.file(id)).includes("verifier"));
  assert.ok(!JSON.stringify(cache.material(1)).includes("SECRET"));
  assert.ok((await store.loadAll()).coursedata.length, "and it was saved");
});

test("groups", async () => {
  const { syncer, cache, fake } = await setUp();
  await syncer.run();
  const groups = Object.fromEntries(cache.groups(1).map((g) => [g.id, g]));
  assert.deepEqual([groups[71].mine, groups[71].members, groups[71].joinable], [true, ["Ada", "Bo"], false], "teachers choose");
  assert.deepEqual([groups[72].joinable, groups[73].joinable], [true, false], "one is full");
  assert.deepEqual(fake.writes, [], "a sync never changes anything in Canvas");
  const [mine] = await fetchGroups(async (paths) => paths.map(() => refused(403)), 1, null, [{ id: 5, course_id: 1 }, { id: 6, course_id: 2 }]);
  assert.deepEqual([mine.id, mine.members], [5, []]);
});

test("one course failing keeps the rest, and its own earlier tasks", async () => {
  const { syncer, cache, fake, course } = await setUp();
  await syncer.run();
  let s = syncer.status();
  assert.deepEqual([s.error, s.failed, s.done, s.total, s.running], [null, 1, 3, 3, false]);
  assert.match(course(2).error, /403/);
  assert.equal(course(1).error, null);
  fake.data["courses/2/assignments"] = [{ id: 21, name: "Lab report", submission_types: ["online_upload"] }];
  await syncer.run();
  assert.equal(syncer.status().failed, 0);
  for (const e of [refused("network error"), new TypeError("a bug that quotes SECRET")]) {
    fake.data["courses/2/assignments"] = e;
    await syncer.run();
    assert.deepEqual(cache.tasks(2).map((t) => t.id), [21]);
    assert.ok(course(2).error && !course(2).error.includes("SECRET"));
    s = syncer.status();
    assert.deepEqual([s.failed, s.error], [1, null]);
  }
});

test("a removed course disappears", async () => {
  const { syncer, cache, fake } = await setUp();
  await syncer.run();
  fake.data.courses.shift();
  fake.data["courses?completed"].pop();
  await syncer.run();
  assert.ok(!cache.courses().some((c) => c.id === 1));
  assert.deepEqual(cache.tasks(1), []);
});

test("the last sync is remembered", async () => {
  const { syncer, cache } = await setUp();
  await syncer.run();
  assert.ok(Math.abs(syncer.status().finished_at - Date.now() / 1000) < 5);
  assert.equal(new Syncer(cache, null).status().finished_at, syncer.status().finished_at);
});

test("the course list's problems", async () => {
  const { syncer, cache, fake } = await setUp();
  fake.data["courses?completed"] = refused(500);
  fake.data["users/self/groups"] = refused(500);
  await syncer.run();
  assert.deepEqual([syncer.status().error, cache.courses().map((c) => c.id)], [null, [2, 1].sort()]);
  fake.data.courses = refused("network error", "courses");
  await syncer.run();
  assert.match(syncer.status().error, /your course list: Canvas didn't answer/);
  assert.equal(cache.courses().length, 2);
  assert.ok(syncer.status().finished_at, "when the last good one was");
  assert.deepEqual((await fetchCourses(fakeApi())).map((c) => c.id), [1, 2, 3]);
});

// ---------- what's new since the last sync ----------
test("a later sync records what changed, the first one nothing", async () => {
  const { syncer, cache, fake } = await setUp();
  const kinds = () => changes.unseen(cache).map((c) => `${c.kind} ${c.item_id}`).sort();
  await syncer.run();
  await syncer.run();
  assert.deepEqual(kinds(), []);
  const d = fake.data, now = new Date().toISOString().slice(0, 19) + "Z";
  const task = (id) => d["courses/1/assignments"].find((a) => a.id === id);
  task(11).due_at = "2026-12-22T22:59:00Z";
  task(16).submission = { workflow_state: "graded", score: 9, grade: "9" };
  d["courses/1/assignments"].push({ ...task(11), id: 20, name: "Hand-in 2" });
  d["courses/1/discussion_topics"].push({ id: 1002, title: "Room change", posted_at: now, message: "<p>Room B</p>" });
  d["courses/1/students/submissions"][0].submission_comments.push({ id: 3, author_id: 6, author_name: "Teacher", comment: "See also task 3", created_at: now });
  d["courses/1/modules"][0].items.push({ id: 607, position: 6, title: "Lecture 2", type: "File", content_id: 707 });
  d["courses/1/modules"][0].items_count = 6;
  d["courses/1/files/707"] = { id: 707, display_name: "Lecture 2.pdf", size: 10 };
  d["courses/1/modules/502/items"] = refused(500);
  await syncer.run();
  assert.deepEqual(kinds(), [], "the course failed: its old rows stay and nothing is new");
  assert.equal(cache.task(11).due_at, "2026-12-20T22:59:00Z");
  d["courses/1/modules/502/items"] = canvasData()["courses/1/modules/502/items"];
  const told = [];
  syncer.afterSync = (since) => { told.push(changes.countSince(cache, since)); };
  await syncer.run();
  assert.deepEqual(kinds(), ["announcement 1002", "comment 11", "due 11", "file_new 707", "grade 16", "task 20"]);
  assert.deepEqual(told, [{ announcement: 1, comment: 1, due: 1, file_new: 1, grade: 1, task: 1 }]);
  await new Promise((r) => setTimeout(r, 5)); // the next one doesn't start in the same millisecond
  await syncer.run();
  assert.deepEqual([kinds().length, told[1]], [6, {}]);
});

test("a problem after the sync isn't the sync's", async () => {
  const { syncer } = await setUp();
  syncer.afterSync = async () => { throw new Error("no notifications"); };
  await syncer.run();
  assert.deepEqual([syncer.status().error, syncer.status().running], [null, false]);
});

test("the teacher's groups of tasks, and your own choice kept", async () => {
  const { syncer, cache, fake } = await setUp();
  fake.data["courses/1/assignment_groups"] = [{ id: 5, name: "Övningsduggor", position: 1 }];
  fake.data["courses/1/assignments"][0].assignment_group_id = 5;
  await syncer.run();
  assert.deepEqual([cache.task(11).obligation.label, cache.task(11).obligation.source], ["optional", "rules"]);
  await cache.setObligation(11, "required");
  await syncer.run();
  assert.deepEqual([cache.task(11).obligation.label, cache.task(11).obligation.source], ["required", "you"]);
});

// ---------- who is signed in ----------
test("signed out: the sync stops, says so, and changes nothing", async () => {
  const { syncer, cache, fake, count } = await setUp();
  await syncer.run();
  const before = JSON.stringify([...cache._t.coursedata, ...cache._t.course_sync]);
  const lastSync = syncer.status().finished_at;
  for (const path of ["users/self", "courses", "courses/1/pages", "courses/2/assignments"]) {
    const was = fake.data[path];
    fake.data[path] = new SignInError("SECRET");
    if (path === "courses/2/assignments") { // while course 1 is still at it: it must not be stored either
      fake.data["courses/1/pages/lab-rules"] = async () => { await new Promise((r) => setTimeout(r, 20)); return { body: "late" }; };
      age(cache, "pages", "fetched_at", 13 * 3600, (p) => p.url === "lab-rules");
    }
    const asked = count("courses/1/quizzes/41/submissions");
    await syncer.run();
    const s = syncer.status();
    assert.deepEqual([s.needs_login, s.running, s.finished_at, s.now], [true, false, lastSync, []], path);
    assert.match(s.error, /signed out of Canvas.*Sign in/);
    if (path !== "courses/2/assignments") assert.equal(JSON.stringify([...cache._t.coursedata, ...cache._t.course_sync]), before, path);
    else {
      await new Promise((r) => setTimeout(r, 50));
      assert.notEqual(cache.page(1, "lab-rules").body, "late");
      assert.equal(count("courses/1/quizzes/41/submissions"), asked, "and nothing more is asked");
    }
    fake.data[path] = was;
  }
  fake.data["courses/1/pages/lab-rules"] = { body: "now" };
  await syncer.run();
  assert.deepEqual([syncer.status().needs_login, syncer.status().error, cache.page(1, "lab-rules").body], [false, null, "now"]);
});

test("another person's login never replaces your courses", async () => {
  const { syncer, cache, fake } = await setUp();
  await syncer.run();
  const all = () => JSON.stringify(Object.values(cache._t).map((t) => [...t]));
  const before = all();
  fake.data["users/self"] = { id: 6, name: "Bo Ek", short_name: "Bo" };
  fake.calls.length = 0;
  await syncer.run();
  assert.deepEqual(fake.calls, ["users/self"], "nothing else is asked");
  assert.equal(all(), before);
  const s = syncer.status();
  assert.match(s.error, /signed in to Canvas as Bo, but the app holds Ada's courses, so nothing was synced/);
  assert.deepEqual([s.needs_login, s.running], [false, false]);
  fake.data["users/self"] = {};
  await syncer.run();
  assert.match(syncer.status().error, /didn't say who is signed in/);
  assert.equal(all(), before);
});

test("the person changes while a sync runs: nothing of the other one is stored, and the sync stops", async () => {
  const bo = { id: 99, name: "Bo Ek", short_name: "Bo" };
  for (const [path, nothing] of [["courses", "nothing was synced"], ["courses/1/assignments", "the sync stopped"]]) {
    const { syncer, cache, fake } = await setUp();
    await syncer.run();
    const before = JSON.stringify([...cache._t.coursedata, ...cache._t.courses]);
    const real = fake.data[path];
    fake.data[path] = async () => { fake.data["users/self"] = bo; return structuredClone(real).slice(0, 1); }; // from here on it's Bo's
    fake.data["courses/2/assignments"] = async () => { await new Promise((r) => setTimeout(r, 30)); return []; };
    await syncer.run();
    const s = syncer.status();
    assert.match(s.error, new RegExp(`as Bo, but the app holds Ada's courses, so ${nothing}\\. Sign in to Canvas as Ada`));
    assert.deepEqual([s.running, s.now], [false, []]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(JSON.stringify([...cache._t.coursedata, ...cache._t.courses]), before, path);
  }
});

test("not connected yet: nothing is asked or stored", async () => {
  const { syncer, cache, fake } = await setUp({ account: null });
  await syncer.run();
  assert.match(syncer.status().error, /isn't connected to Canvas yet/);
  assert.deepEqual([fake.calls, cache.courses()], [[], []]);
});

// ---------- one at a time, and Forget my data ----------
test("one sync at a time", async () => {
  const { syncer, fake, count } = await setUp();
  const hold = gate();
  fake.data.courses = async () => { await hold.promise; return canvasData().courses; };
  assert.equal(syncer.start(), true);
  assert.equal(syncer.status().running, true, "at once");
  assert.equal(syncer.start(), false);
  const waiting = syncer.run();
  hold.resolve();
  await waiting;
  assert.deepEqual([count("courses"), syncer.status().running], [1, false]);
  assert.equal(syncer.start(), true);
  await syncer.run();
  assert.equal(count("courses"), 2);
});

test("nothing is stored after Forget my data", async () => {
  for (const path of ["users/self", "courses", "users/self/groups", "courses/1/assignments", "courses/1/files/703"]) {
    const { syncer, cache, fake } = await setUp();
    const hold = gate(), real = fake.data[path];
    fake.data[path] = async () => { await hold.promise; return real; };
    let told = false;
    syncer.afterSync = () => { told = true; };
    const done = syncer.run();
    await until(() => fake.calls.includes(path));
    await new Promise((r) => setTimeout(r, 5));
    await cache.clear();
    syncer.reset();
    assert.deepEqual([syncer.status().running, syncer.status().finished_at], [false, null]);
    const calls = fake.calls.length;
    hold.resolve();
    await done;
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(Object.values(cache._t).map((t) => t.size).filter(Boolean), [], path);
    assert.deepEqual([fake.calls.length, told, syncer.status().running, syncer.status().error], [calls, false, false, null], path);
  }
});

test("a new sync after Forget isn't disturbed by the old one", async () => {
  const { syncer, cache, fake } = await setUp();
  const hold = gate(), real = fake.data["courses/1/assignments"];
  fake.data["courses/1/assignments"] = async () => { await hold.promise; return []; };
  const old = syncer.run();
  await until(() => fake.calls.includes("courses/1/assignments"));
  await cache.clear();
  syncer.reset();
  await signIn(cache);
  fake.data["courses/1/assignments"] = real;
  await syncer.run();
  hold.resolve();
  await old;
  assert.equal(cache.tasks(1).length, 7);
  assert.deepEqual([syncer.status().done, syncer.status().error], [3, null]);
});

test("a cache that can't be written ends the sync with an error", async () => {
  const { syncer, store, cache } = await setUp();
  store.commit = async () => { throw new DOMException("disk full", "QuotaExceededError"); };
  await syncer.run();
  assert.match(syncer.status().error, /QuotaExceededError/);
  assert.equal(syncer.status().running, false);
  assert.deepEqual(cache.courses(), []);
});

test("no room left: the store's own words, and the sync ends at the first one", async () => {
  const full = "There's no room left to save this. Free some space.";
  assert.equal(plainError(new StoreError(full)), full);
  for (const fails of [(op) => op.table === "coursedata", () => true]) {
    const { syncer, store, course } = await setUp();
    const commit = store.commit.bind(store);
    store.commit = async (ops) => { if (ops.some(fails)) throw new StoreError(full); return commit(ops); };
    await syncer.run();
    const s = syncer.status();
    assert.deepEqual([s.error, s.running, s.finished_at, course(1)?.error ?? null], [full, false, null, null]);
  }
});

test("data_version goes up with what a sync writes, and only then", async () => {
  const { syncer, cache, fake } = await setUp();
  const first = syncer.dataVersion;
  await syncer.run();
  const second = syncer.dataVersion;
  assert.equal(second - first, 3, "the course list, and each of the two courses that could be fetched");
  fake.data.courses = refused(500);
  await syncer.run();
  assert.equal(syncer.dataVersion, second, "nothing written");
  fake.data.courses = canvasData().courses;
  fake.data["courses/2/assignments"] = async () => { await new Promise((r) => setTimeout(r, 20)); throw new SignInError("out"); };
  await syncer.run();
  assert.ok(syncer.status().error && syncer.dataVersion > second, "some courses came before the error");
  const third = syncer.dataVersion;
  syncer.reset();
  assert.ok(syncer.dataVersion > third, "Forget my data");
  await new Promise((r) => setTimeout(r, 2));
  assert.ok(new Syncer(cache, null).dataVersion > second, "the next tab's numbers are others");
});

test("a sync that was cut off is run again at the next start", async () => {
  const { syncer, cache, fake } = await setUp();
  assert.equal(syncDue(cache), true, "never synced");
  await syncer.run();
  assert.equal(syncDue(cache), false, "just synced");
  const hold = gate();
  fake.data["courses/1/pages"] = async () => { await hold.promise; return []; };
  const done = syncer.run();
  await until(() => fake.calls.filter((c) => c === "courses/1/pages").length === 2);
  assert.equal(syncDue(cache), true, "what the next tab sees if this one is closed now");
  hold.resolve();
  await done;
  assert.equal(syncDue(cache), false);
  for (const e of [new SignInError("out"), refused(500), new TypeError("x")]) {
    fake.data.courses = e;
    await syncer.run();
    assert.equal(syncDue(cache), false, "it ended, with an error that was shown");
  }
  await cache.setState("last_sync", Date.now() / 1000 - 16 * 60);
  assert.equal(syncDue(cache), true);
  await cache.setState("account", null);
  assert.equal(syncDue(cache), false, "not connected");
});

test("what was synced is indexed for the search right away", async () => {
  const { syncer, cache } = await setUp();
  await syncer.run();
  await cache.index.warming;
  assert.equal(cache.index.todo.size, 0);
});

// ---------- the same as Python ----------
const RUN = `
import pathlib, sqlite3, tempfile, time, datetime
import sync, logging
from cache import Cache, COURSE_TABLES
from settings import CanvasError
logging.disable(logging.CRITICAL)
JSON = {"raw", "hand_in", "results", "members", "notes", "old_copies", "info"}
class Fake:
    def __init__(self, answers): self.answers, self.calls = answers, []
    def ask(self, key, path, missing):
        self.calls.append(key)
        v = self.answers.get(key, missing)
        if isinstance(v, dict) and "__refused__" in v: raise CanvasError(v["__refused__"], "https://canvas.example/api/v1/" + path, "no")
        return json.loads(json.dumps(v))
    def get(self, path, params=None): return self.ask(path, path, {"__refused__": 404})
    def get_all(self, path, params=None):
        params = params or {}
        key = path + ("?completed" if params.get("enrollment_state") == "completed" else "")
        if path.endswith("discussion_topics") and "only_announcements" not in params: key = path + "?discussions"
        return self.ask(key, path, [])
def run(scenario):
    out = []
    with tempfile.TemporaryDirectory() as folder:
        cache = Cache(pathlib.Path(folder) / "c.sqlite3")
        for step in scenario["steps"]:
            for dl in step.get("downloads", []): cache.save_download(dict(dl, old_copies="[]"))
            with cache.connect() as db:
                for table, column, by in step.get("age", []): db.execute(f"UPDATE {table} SET {column} = {column} - ?", (by,))
            fake = Fake(step["answers"])
            time.sleep(0.04)
            began = time.time()
            s = sync.Syncer(cache, lambda: fake, scenario["base"])
            s.run()
            tables = {}
            with cache.connect() as db:
                for t in COURSE_TABLES + ("courses", "course_sync", "changes"):
                    rows = [dict(r) for r in db.execute(f"SELECT * FROM {t} ORDER BY " + ("rowid" if t == "links" else "1, 2"))]
                    for r in rows:
                        for k in r:
                            if r[k] is not None and (k in JSON or (k == "view" and r[k] != "")): r[k] = json.loads(r[k])
                    tables[t] = rows
            st = s.status()
            out.append({"began": began, "tables": tables, "calls": sorted(fake.calls),
                        "status": {k: st[k] for k in ("error", "failed", "done", "total")}})
    return out
`;

/** What a step left behind, comparable: times as "in this sync", "earlier" or as they were; rows in a fixed order. */
function comparable({ began, tables, calls, status }) {
  const out = {};
  for (const [table, list] of Object.entries(tables)) {
    out[table] = list.map(({ id, at, ...r }) => {
      for (const k of ["fetched_at", "results_at", "synced_at"]) if (r[k]) r[k] = r[k] >= began ? "now" : "earlier";
      return table === "changes" ? { ...r, at: at >= began ? "now" : "earlier" } : id === undefined ? r : { id, ...r };
    });
    // the order of several courses' rows, and of changes in one sync, is chance: courses finish in any order
    if (table === "links") out[table].sort((a, b) => a.course_id - b.course_id);
    else out[table] = out[table].map((r) => [JSON.stringify([r.id, r.course_id, r.assignment_id, r.url, r.kind, r.item_id]), r]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((x) => x[1]);
  }
  return { tables: out, calls, status };
}

async function mine({ steps, base }) {
  const out = [];
  const { cache } = await setUp({ base });
  for (const step of steps) {
    for (const dl of step.downloads || []) await cache.saveDownload({ ...dl, old_copies: [] });
    for (const [table, column, by] of step.age || []) age(cache, table, column, by);
    const data = { "users/self": { id: 5 } };
    for (const [k, v] of Object.entries(step.answers)) data[k] = v?.__refused__ ? refused(v.__refused__, k.split("?")[0], "no") : v;
    const fake = new FakeApi(data);
    await new Promise((r) => setTimeout(r, 5));
    const began = Date.now() / 1000;
    const syncer = new Syncer(cache, () => fake, base);
    await syncer.run();
    const tables = {};
    for (const t of COURSE_TABLES) tables[t] = [...cache._t.coursedata.values()].flatMap((d) => d[t]);
    for (const t of ["courses", "course_sync", "changes"]) tables[t] = [...cache._t[t].values()];
    const { error, failed, done, total } = syncer.status();
    out.push(structuredClone({ began, tables, calls: fake.calls.filter((c) => c !== "users/self").sort(), status: { error, failed, done, total } }));
  }
  return out;
}

const answers = (change = {}) => {
  const { downloads, "users/self": me, ...data } = canvasData();
  for (const [k, v] of Object.entries(data)) if (v instanceof CanvasError) data[k] = { __refused__: v.status };
  return { ...data, ...change };
};

test("a sync leaves the same rows as Python's: first, second, later, and with each part refused", { skip: noPython }, async () => {
  const no = (status) => ({ __refused__: status });
  const scenarios = {
    "again and later": [{ answers: answers() }, { answers: answers() },
      { answers: answers(), age: [["pages", "fetched_at", 13 * 3600], ["quizzes", "results_at", 13 * 3600], ["files", "fetched_at", 4 * 86400]] },
      { answers: answers() }],
  };
  // Files closed, a download, a newer version, texts with more links, New Quizzes, odd and missing values
  const more = answers({ "courses/1/files": no(403) });
  more["courses/1/assignments"][0].description += '<a href="/courses/1/files/708?wrap=1">a</a><a href="/courses/1/files/799">b</a><a href="/courses/9/files/800">c</a><a href="/files/701">d</a>';
  more["courses/1/files/708"] = { id: 708, filename: "Sheet.pdf", hidden_for_user: true };
  more["courses/1/assignment_groups"] = [{ id: 5, name: "Labs", position: 1 }, { name: "no id" }, { id: 6 }];
  more["courses/1/modules"][1] = { id: 502, items: [] };
  more["courses/1/modules"].push({ id: 503, name: null, position: null, items_count: 3, items: [{ id: 690, type: "Page", title: "Hidden", page_url: "it's (hidden)" }] });
  more["courses/1/modules/503/items"] = [{ id: 691, type: "Page", title: "Å page", page_url: "å-sida" }, { id: 692, type: "ExternalUrl", external_url: "https://x.example" }, { id: 693, type: "File", title: "", content_id: 720 }];
  more["courses/1/pages/å-sida"] = { title: "Å", body: null };
  more["courses/1/discussion_topics?discussions"].push({ id: 63, title: "", is_announcement: true }, { id: 64, message: null, pinned: true, created_at: "2026-11-01T00:00:00Z" });
  more["courses/1/quizzes"].push({ id: 43 });
  more["courses/1/quizzes/43/submissions"] = {};
  more["users/self/groups"].push({ id: 79, name: null, course_id: 1 }, { id: 80, course_id: 2 });
  more["groups/79/users"] = [{ name: "Öa" }, { name: "Zo" }, {}, { name: "𝔸" }, { name: "ﬀ" }];
  const newer = structuredClone(more);
  newer["courses/1/files/701"].size = 6;
  newer["courses/1/pages"][0].updated_at = "2026-12-01T10:00:00Z";
  newer["courses/1/discussion_topics?discussions"][0].last_reply_at = "2026-12-03T09:00:00Z";
  newer["courses/1/assignments"][1].submission.score = 9;
  newer["courses/2/assignments"] = [];
  const download = { file_id: 701, course_id: 1, name: "Lecture 1.pdf", path: "x", size: 5, updated_at: null, modified_at: null, fetched_at: 1 };
  scenarios["files closed, then changes"] = [{ answers: more }, { answers: more, downloads: [download] }, { answers: newer }, { answers: newer },
    { answers: { ...newer, courses: newer.courses.slice(1), "courses?completed": [] } }];
  // each address refused in its own way, in a first sync and after a good one (404 and "network error" were compared once
  // too: they go the way of 403 and 500)
  for (const status of [401, 403, 500]) {
    for (const path of Object.keys(answers())) {
      if (path === "courses/2/assignments") continue;
      // here a passing error keeps the syllabus and threads there were; Python empties them (tested below)
      if (status === 500 && (path === "courses/1" || path.endsWith("/view"))) continue;
      const first = { answers: answers({ [path]: no(status) }) };
      scenarios[`${path} ${status}`] = [first, { answers: answers() }, { ...first, age: [["pages", "fetched_at", 13 * 3600], ["quizzes", "results_at", 13 * 3600], ["files", "fetched_at", 4 * 86400]] }];
    }
  }
  const names = Object.keys(scenarios);
  const theirs = python(`${RUN}
from concurrent.futures import ThreadPoolExecutor
with ThreadPoolExecutor(8) as pool: out = list(pool.map(run, data))`, names.map((n) => ({ steps: scenarios[n], base: BASE })));
  let steps = 0, compared = 0;
  for (const [i, name] of names.entries()) {
    const ours = await mine({ steps: scenarios[name], base: BASE });
    ours.forEach((step, n) => {
      const a = comparable(step), b = comparable(theirs[i][n]);
      assert.deepEqual(a, b, `${name}, sync ${n + 1}`);
      steps++;
      compared += Object.values(a.tables).flat().length;
    });
  }
  assert.ok(steps > 250 && compared > 10000, `${steps} syncs, ${compared} rows`);
});

test("the user's real courses sync to the same rows as in Python", { skip: noPython }, async (t) => {
  const real = loadRealData();
  if (!real) return t.skip("no real data on this computer");
  // Canvas's answers, put together again from what the app stored
  const data = { courses: real.courses.map(([, c]) => ({ ...c.raw, id: c.id, name: c.name })) };
  for (const [id, d] of real.coursedata) {
    const at = (path) => `courses/${id}/${path}`;
    const subs = new Map(d.submissions.map((s) => [s.assignment_id, s.raw]));
    data[at("assignments")] = d.tasks.map((x) => x.raw);
    data[at("students/submissions")] = [...subs.values()];
    data[at("modules")] = d.modules.map((m) => ({ ...m, items: d.module_items.filter((i) => i.module_id === m.id)
      .map((i) => ({ ...i, content_details: { due_at: i.due_at, points_possible: i.points, locked_for_user: Boolean(i.locked) } })) }));
    data[at("pages")] = d.pages.filter((p) => p.page_id).map(({ body, ...p }) => p);
    for (const p of d.pages) if (!p.locked) data[at(`pages/${encodeURIComponent(p.url).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`)] = p;
    data[at("folders")] = [...new Map(d.files.map((f) => [f.folder_id, { id: f.folder_id, full_name: `course files/${f.folder}` }])).values()].filter((f) => f.id);
    data[at("files")] = id % 2 ? { __refused__: 403 } : d.files.map((f) => ({ ...f, display_name: f.name, locked: Boolean(f.locked) }));
    for (const f of d.files) data[at(`files/${f.id}`)] = { ...f, display_name: f.name, locked: Boolean(f.locked) };
    data[at("discussion_topics")] = d.announcements.map((a) => ({ ...a, author: { display_name: a.author } }));
    data[at("discussion_topics?discussions")] = d.discussions.map((x) => ({ ...x, discussion_subentry_count: x.reply_count, author: { display_name: x.author }, locked: Boolean(x.locked) }));
    for (const x of d.discussions) if (x.view) data[at(`discussion_topics/${x.id}/view`)] = x.view;
    data[at("quizzes")] = d.quizzes.map((q) => ({ ...q, points_possible: q.points }));
    for (const q of d.quizzes) data[at(`quizzes/${q.id}/submissions`)] = { quiz_submissions: q.results || [] };
    data[at("assignment_groups")] = d.assignment_groups;
    data[at("groups")] = d.groups;
    data[`courses/${id}`] = { id, syllabus_body: d.course_info[0]?.syllabus };
  }
  const base = "https://canvas.chalmers.se";
  const scenario = { base, steps: [{ answers: data }, { answers: data, age: [["files", "fetched_at", 4 * 86400]] }] };
  const theirs = python(`${RUN}\nout = run(data)`, scenario);
  const ours = await mine(scenario);
  let rows = 0;
  const different = [];
  ours.forEach((step, n) => {
    const a = comparable(step), b = comparable(theirs[n]);
    for (const table of Object.keys(b.tables)) {
      const [x, y] = [a.tables[table], b.tables[table]];
      rows += y.length;
      if (x.length !== y.length) different.push(`${table}: ${x.length} rows, ${y.length} in Python`);
      else x.forEach((r, i) => { try { assert.deepEqual(r, y[i]); } catch { different.push(`${table} ${typeof r.id === "number" ? r.id : i}`); } });
    }
    if (JSON.stringify(a.calls) !== JSON.stringify(b.calls)) different.push(`calls of sync ${n + 1}`);
    if (JSON.stringify(a.status) !== JSON.stringify(b.status)) different.push(`status of sync ${n + 1}`);
  });
  t.diagnostic(`${rows} rows compared`);
  if (different.length) assert.fail(`${different.length} differ: ${different.slice(0, 10).join(", ")}`); // no content: it's private
  assert.ok(rows > 100);
});

// ---------- with the real client, over HTTP ----------
test("over HTTP: the same rows as from memory, and a login that ends half-way", async () => {
  const fake = await startFakeCanvas({ extras: true });
  try {
    const browser = browserFetch();
    await browser.login(fake.url);
    const { cache, syncer, store } = await setUp({ base: fake.url });
    const waits = [];
    syncer.makeApi = () => new Canvas(fake.url, { fetch: browser.fetch, csrf: browser.csrf(fake.url), sleep: async (ms) => { waits.push(ms); } });
    fake.state.data["courses/1/users"] = [];
    for (const [what, how] of [["courses/1/modules", 500], ["courses/1/pages/start", "cut"], ["courses/4/files", "drop"], ["users/self", "rate limit"]]) fake.state.fail(what, how);
    const began = Date.now() / 1000;
    fake.state.clearLog();
    await syncer.run();
    assert.deepEqual([syncer.status().error, syncer.status().failed, syncer.status().done], [null, 1, 4]);
    assert.equal(waits.length, 4, "each problem asked about once more");
    assert.deepEqual([fake.state.changes(), fake.state.leaks], [[], []]);
    assert.ok(fake.state.requests.every((r) => r.server === "canvas" && r.cookies._normandy_session));

    // the same answers from memory
    const { files, ...data } = fake.state.data;
    for (const [k, v] of Object.entries(data)) if (v.constructor.name === "Refusal") data[k] = refused(v.status);
    const other = await setUp({ base: fake.url, fake: new FakeApi(data) });
    await other.syncer.run();
    const tables = (c) => comparable({ began, status: null, calls: null, tables: Object.fromEntries(COURSE_TABLES.map((t) =>
      [t, structuredClone([...c._t.coursedata.values()].flatMap((d) => d[t]))])) }).tables;
    assert.deepEqual(tables(cache), tables(other.cache));
    assert.ok(cache.tasks(4).length);

    // signed out while it runs
    fake.state.delay = (r) => { if (r.path.endsWith("/courses/1/modules")) fake.state.logout(); return 0; };
    await syncer.run();
    fake.state.delay = 0;
    assert.deepEqual([syncer.status().needs_login, syncer.status().running], [true, false]);
    assert.deepEqual(tables(cache).tasks, tables(other.cache).tasks, "what was there stays");
    // signed in again
    await browser.login(fake.url);
    await syncer.run();
    assert.deepEqual([syncer.status().needs_login, syncer.status().error], [false, null]);
    const secrets = [browser.cookies(fake.url).get("_normandy_session"), decodeURIComponent(browser.cookies(fake.url).get("_csrf_token"))];
    const saved = JSON.stringify([await store.loadAll(), syncer.status(), logged]);
    for (const s of secrets) assert.ok(s && !saved.includes(s));
  } finally {
    await fake.close();
  }
});

test("what was logged quotes nothing", () => {
  assert.ok(logged.length > 5);
  for (const line of logged) assert.match(line, /^(could not list (finished courses|your groups) \([\w ]+\)|(sync|after sync|course \d+): \w+ ?[\w ]*)$/);
});
