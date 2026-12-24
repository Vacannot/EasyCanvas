import assert from "node:assert/strict";
import { test } from "node:test";
import { Cache, COURSE_TABLES, downloadVersion, isUpdated } from "../extension/backend/cache.js";
import { FileIndex } from "../extension/backend/filesearch.js";
import { MemoryStore } from "../extension/backend/store.js";
import { noPython, noRealData, python } from "./parity.js";
import { loadRealData, PYTHON_CACHE, realCache } from "./realdata.js";
import { row, sampleCache, sampleCourses, sampleData } from "./sample.js";

const ids = (list) => list.map((x) => x.id);
const byId = (list) => new Map(list.map((x) => [x.id, x]));

// ---------- reading ----------
test("courses: current ones first, then by name", async () => {
  const cache = await sampleCache();
  const courses = cache.courses();
  assert.deepEqual(ids(courses), [1, 2, 3]);
  assert.deepEqual([courses[0].task_count, courses[0].open_count], [5, 2]);
  assert.deepEqual([courses[0].total_score, courses[0].total_grade, courses[1].total_hidden, courses[2].finished],
    [87.5, "4", 1, 1]);
  assert.deepEqual([courses[1].synced_at, courses[1].notes], [null, []], "never synced");
  assert.ok(courses[0].synced_at > 0);
});

test("tasks: dated first, flags as booleans", async () => {
  const cache = await sampleCache();
  assert.deepEqual(ids(cache.tasks(1)), [16, 11, 12, 14, 15]);
  assert.deepEqual(ids(cache.tasks()), [16, 11, 31, 12, 14, 15]);
  const t = byId(cache.tasks(1));
  assert.deepEqual([t.get(14).late, t.get(11).locked, t.get(11).hand_in], [true, false, ["online_upload"]]);
  assert.equal(t.get(11).course_name, "Linear Algebra");
  assert.deepEqual(cache.tasks(99), []);
});

test("a course's material", async () => {
  const cache = await sampleCache();
  const m = cache.material(1);
  assert.deepEqual(m.modules.map((x) => x.name), ["Week 1", "Week 2"]);
  assert.deepEqual(m.modules[0].items.map((i) => i.title),
                   ["Lecture 1 slides", "Hand-in 1", "Exercises.pdf", "Lab rules", "Course book"]);
  assert.equal(m.modules[1].items[0].locked, true);
  assert.deepEqual(m.pages.map((p) => p.title), ["Start here", "Lab rules", "Reading guide"], "front page first");
  assert.deepEqual(m.files.map((f) => f.name), ["Syllabus.pdf", "Exercises.pdf", "Lecture 1.pdf"]);
  assert.deepEqual([m.files[0].downloaded, m.files[0].updated], [false, false]);
  assert.deepEqual(m.quizzes.map((q) => q.title), ["Warm-up quiz", "Graded quiz"]);
  assert.equal(m.quizzes[0].results[0].kept_score, 4);
  assert.deepEqual(m.discussions.map((d) => d.title), ["Questions about vectors", "Post first"]);
  assert.equal(m.has_syllabus, true);
  assert.deepEqual(m.groups.map((g) => [g.id, g.mine, g.joinable]), [[71, true, false], [72, false, true],
    [73, false, false]]);
  const empty = cache.material(2);
  assert.deepEqual([empty.modules, empty.files, empty.has_syllabus, empty.groups], [[], [], false, []]);
});

test("single items", async () => {
  const cache = await sampleCache();
  assert.equal(cache.task(11).submission_raw.score, 7);
  assert.equal(cache.task(11).course_url, "https://canvas.example/courses/1");
  assert.equal(cache.task(12).submission_raw, null);
  assert.equal(cache.task(999), null);
  assert.deepEqual([cache.findTask("assignment", 11), cache.findTask("quiz", 42), cache.findTask("discussion", 140)],
    [11, 12, 14]);
  assert.deepEqual([cache.findTask("quiz", 41), cache.findTask("quiz", null)], [null, null]);
  assert.equal(cache.quizForTask(12).id, 42);
  assert.equal(cache.quizForTask(11), null);
  assert.equal(cache.quiz(41).course_name, "Linear Algebra");
  assert.equal(cache.discussion(62).view, "", "Canvas hides replies until you post");
  assert.equal(cache.discussion(61).view.participants.length, 2);
  assert.match(cache.page(1, "lab-rules").body, /Rules/);
  assert.equal(cache.page(2, "lab-rules"), null);
  assert.equal(cache.moduleItem(601).content_id, 701);
  assert.match(cache.syllabus(1), /Grading/);
  assert.equal(cache.syllabus(2), null);
  assert.equal(cache.announcement(1001).title, "Welcome");
  assert.deepEqual(cache.announcements().map((a) => a.course_code), ["MVE001"]);
  assert.deepEqual(cache.announcements("2026-09-02"), []);
  assert.deepEqual(cache.groups().map((g) => g.id), [71], "yours, in every course");
  assert.equal(cache.group(72).members_count, 1);
  assert.deepEqual([...cache.courseNames()], [[1, "MVE001"], [2, "FFY002"], [3, "OLD003"]]);
  const graph = cache.courseGraph(1);
  assert.deepEqual(ids(graph.files), [701, 702, 703]);
  assert.deepEqual(graph.links.map((l) => l.to_id), ["reading-guide", "701", "702"],
    "links in the order they were found");
  assert.deepEqual([...cache.pageBodies(1, ["start", "nowhere"])], [["start", "<h2>Welcome</h2>"]]);
  assert.deepEqual(cache.pagesWithTitles(1, /guide|rules/i).map(([title]) => title), ["Lab rules", "Reading guide"]);
  assert.equal(cache.pageVersions(1).get("reading-guide").updated_at, "2026-11-01T10:00:00Z");
  assert.equal(cache.quizVersions(1).get(41).results.length, 1);
  assert.equal(cache.discussionVersions(1).get(61).view_key, "2|2026-11-03T09:00:00Z");
});

test("what a read gives can be changed without changing the cache", async () => {
  const cache = await sampleCache();
  const spoil = (x) => {
    if (Array.isArray(x)) { x.forEach(spoil); x.push("spoiled"); return; }
    if (!x || typeof x !== "object") return;
    for (const [k, v] of Object.entries(x)) if (!["raw", "submission_raw",
      "view"].includes(k)) { spoil(v); if (typeof v !== "object") x[k] = "spoiled"; }
  };
  await cache.saveDownload(row("downloads", { file_id: 701, old_copies: [{ key: "file:701:old:1", name: "a", size: 1,
    fetched_at: 1 }] }));
  await cache.setState("list", [{ a: 1 }]);
  const reads = {
    courses: () => cache.courses(), tasks: () => cache.tasks(), task: () => cache.task(11),
      material: () => cache.material(1),
    announcements: () => cache.announcements(), groups: () => cache.groups(1), group: () => cache.group(71),
      quiz: () => cache.quiz(41),
    file: () => cache.file(701), downloads: () => [...cache.downloads().values()], updated: () => cache.updatedFiles(),
    graph: () => cache.courseGraph(1), hidden: () => cache.hidden(), state: () => cache.getState("list"),
      page: () => cache.page(1, "start"),
    quizzes: () => [...cache.quizVersions(1).values()], files: () => [...cache.fileVersions(1)[0].values()],
    search: () => cache.search("rules"), discussion: () => cache.discussion(61), people: () => cache.people(1),
  };
  for (const [name, read] of Object.entries(reads)) {
    const before = JSON.stringify(read());
    spoil(read());
    assert.equal(JSON.stringify(read()), before, name);
  }
});

// ---------- writing ----------
test("rows of courses that are gone don't show", async () => {
  const cache = await sampleCache();
  await cache.setNickname(1, "LinAlg");
  await cache.saveDownload(row("downloads", { file_id: 701 }));
  await cache.replaceCourses(sampleCourses().slice(1));
  assert.deepEqual(ids(cache.courses()), [2, 3]);
  assert.deepEqual([cache.tasks(1), cache.task(11), cache.search("rules"), cache.groups()], [[], null, [], []]);
  assert.deepEqual(cache.file(701).download.file_id, 701, "your download is still yours");
  await cache.replaceCourses(sampleCourses());
  assert.equal(cache.courses().find((c) => c.id === 1).name, "LinAlg", "your name for it was kept");
  await cache.replaceCourses([]);
  assert.equal(cache.courses().length, 3, "an empty list from Canvas removes nothing, as in the Python app");
});

test("the same key twice: the last one counts, also from another course", async () => {
  const cache = await sampleCache();
  const data = sampleData(1);
  data.files.push(row("files", { id: 702, name: "Again.pdf" }));
  await cache.replaceCourseData(1, data, 6);
  assert.equal(cache.material(1).files.filter((f) => f.id === 702).length, 1);
  assert.equal(cache.file(702).name, "Again.pdf");
  await cache.replaceCourseData(2, { files: [row("files", { id: 702, course_id: 2, name: "Moved.pdf" })] }, 6);
  assert.deepEqual([cache.file(702).name, cache.file(702).course_id], ["Moved.pdf", 2]);
  assert.ok(!ids(cache.material(1).files).includes(702));
  const again = await Cache.open(cache.store); // and it's saved that way
  assert.deepEqual([ids(again.material(1).files).includes(702), again.file(702).course_id], [false, 2]);
});

test("a failed course keeps its rows and says why; a good sync clears it", async () => {
  const cache = await sampleCache();
  await cache.courseFailed(1, "Canvas had a problem");
  await cache.courseFailed(2, "closed");
  const [one, two] = cache.courses();
  assert.deepEqual([one.error, one.sync_version, one.task_count, two.error, two.synced_at],
    ["Canvas had a problem", 6, 5, "closed", null]);
  assert.ok(one.synced_at);
  await cache.replaceCourseData(1, { ...sampleData(1), notes: ["The Files area is closed"] }, 7);
  assert.deepEqual([cache.courses()[0].error, cache.courses()[0].notes, cache.courses()[0].sync_version],
    [null, ["The Files area is closed"], 7]);
});

test("everything is there again after a restart", async () => {
  const cache = await sampleCache();
  await cache.setHidden("task", 16, true);
  await cache.setObligation(11, "bonus");
  await cache.replacePeople(1, [{ course_id: 1, user_id: 6, name: "Teach Er", sortable_name: "er, Teach",
    roles: ["Teacher"] },
                                { course_id: 1, user_id: 5, name: "Ada Lovelace", sortable_name: "Lovelace, Ada",
                                  roles: ["Student"] }]);
  await cache.saveQuizReview(41, 2, { questions: [], source: "app" }, 5);
  await cache.saveZipNames(703, ["a.m"], "v1");
  await cache.saveZipNames(702, null, "v1");
  await cache.saveImage(705, "image:705", "image/png");
  await cache.saveAiObligation(1, [[12, "required", "must"]], "model", "Syllabus");
  await cache.setState("x", { a: [1] });
  const again = await Cache.open(cache.store);
  const look = (c) => [c.courses(), c.tasks(), c.material(1), c.hidden(), c.people(1), c.quizReview(41, 2),
    c.quizReviewAttempts(41),
    [...c.zipVersions()], c.image(705), c.getState("x"), c.courseGraph(1), c.search("rules"), c.task(11)];
  assert.deepEqual(look(again), look(cache));
  assert.deepEqual(again.people(1)[0].map((p) => p.user_id), [6, 5], "capitals don't matter for the order");
  assert.deepEqual([again.zipVersions().get(703)[2], again.zipVersions().get(702)[2]], [true, false]);
  assert.equal(again.task(12).obligation.source, "ai");
  assert.equal(again.task(11).obligation.source, "you");
  assert.equal(again.getState("nothing", 7), 7);
});

test("course rows saved by an older version get the newer columns", async () => {
  const store = new MemoryStore();
  await store.commit([{ op: "put", table: "courses", key: 1, value: sampleCourses()[0] },
                      { op: "put", table: "coursedata", key: 1, value: { files: [{ id: 5, course_id: 1,
                        name: "Old.pdf" }] } }]);
  const cache = await Cache.open(store);
  assert.deepEqual([cache.file(5).locked, cache.file(5).size], [0, null]);
  assert.deepEqual(cache.tasks(), []);
});

test("writes at the same time don't lose each other", async () => {
  const store = new MemoryStore();
  const commit = store.commit.bind(store);
  store.commit = async (ops) => { await new Promise((r) => setTimeout(r, Math.random() * 3)); return commit(ops); };
  const cache = await sampleCache(store);
  const names = Array.from({ length: 10 }, (_, i) => `n${i}`);
  await Promise.all([
    ...names.map((n, i) => cache.setHidden("task", i, true)),
    cache.saveQuizResults(41, [{ attempt: 3 }], 9), // three changes of the same course's record
    cache.replaceGroups(1, [row("groups", { id: 99, name: "New", mine: 1 })]),
    cache.saveHandin(1, { id: 11, name: "Hand-in 1", submission_types: ["online_upload"],
      submission: { submitted_at: "2026-12-20T00:00:00Z" } }),
  ]);
  for (const c of [cache, await Cache.open(store)]) {
    assert.equal(c.hidden().tasks.length, 10);
    assert.equal(c.quiz(41).results[0].attempt, 3);
    assert.deepEqual(ids(c.groups(1)), [99]);
    assert.equal(c.task(11).status, "submitted");
  }
});

test("a write that can't be saved changes nothing, and the next one works", async () => {
  const cache = await sampleCache();
  const { commit } = cache.store;
  cache.store.commit = async () => { throw new Error("disk full"); };
  const failing = cache.replaceCourseData(1, sampleData(3), 9);
  await assert.rejects(failing, /disk full/);
  assert.deepEqual([cache.tasks(1).length, cache.courses()[0].sync_version], [5, 6]);
  cache.store.commit = commit;
  await cache.setNickname(1, "LinAlg");
  assert.equal(cache.courses()[0].name, "LinAlg");
});

test("handing in updates the task and keeps comments and rubric scores", async () => {
  const cache = await sampleCache();
  await cache.saveHandin(1, { id: 11, name: "Hand-in 1", submission_types: ["online_upload"], locked_for_user: true,
                              submission: { assignment_id: 11, workflow_state: "submitted",
                                submitted_at: "2026-12-21T00:00:00Z", late: true,
                                            submission_comments: [], attempt: 2 } });
  const t = cache.task(11);
  assert.deepEqual([t.status, t.late, t.locked, t.position, t.due_at], ["submitted", 1, 1, 0, "2026-12-20T22:59:00Z"]);
  assert.deepEqual([t.submission_raw.attempt, t.submission_raw.submission_comments.length,
    t.submission_raw.rubric_assessment.c1.points], [2, 1, 3]);
  await cache.saveHandin(1, { id: 12345, submission: {} }); // a task that isn't there: nothing happens
  assert.equal(cache.task(12345), null);
});

test("your own names show everywhere and survive a sync", async () => {
  const cache = await sampleCache();
  await cache.setNickname(1, "My course");
  await cache.replaceCourses(sampleCourses());
  const c = byId(cache.courses()).get(1);
  assert.deepEqual([c.name, c.canvas_name, c.nickname], ["My course", "Linear Algebra", "My course"]);
  assert.ok(cache.tasks(1).every((t) => t.course_name === "My course"));
  assert.equal(cache.courseNames().get(1), "My course");
  assert.equal(cache.search("rules")[0].course_name, "My course");
  await cache.setNickname(1, "");
  assert.deepEqual([byId(cache.courses()).get(1).name, byId(cache.courses()).get(1).nickname],
    ["Linear Algebra", null]);
});

test("required or optional: the group's name, and your own choice first", async () => {
  const cache = await sampleCache();
  const label = () => cache.tasks(1).find((t) => t.id === 11).obligation;
  assert.equal(label().label, "optional");
  assert.match(label().reason, /Övningsduggor/);
  assert.equal(cache.task(11).obligation.source, "rules");
  await cache.saveAiObligation(1, [[11, "bonus", "gives bonus points"]], "m", "Syllabus");
  assert.deepEqual([label().label, label().source], ["bonus", "ai"]);
  await cache.setObligation(11, "required");
  await cache.replaceCourseData(1, sampleData(1), 6);
  assert.deepEqual([label().label, label().source], ["required", "you"]);
  await cache.setObligation(11, null);
  await cache.clearAiObligation(1);
  assert.equal(label().source, "rules");
});

test("AI links: removed ones stay removed, files no longer listed are left out", async () => {
  const cache = await sampleCache();
  await cache.saveAiLinks(1, [[11, 701, 5, "a"], [11, 703, 9, "b"], [11, 703, 1, "twice"], [12, 999, 9, "gone"]], "m");
  assert.deepEqual(cache.aiLinks(1).map((l) => [l.file_id, l.score, l.name]),
    [[703, 9, "Exercises.pdf"], [701, 5, "Lecture 1.pdf"]]);
  await cache.removeAiLink(11, 703);
  await cache.saveAiLinks(1, [[11, 703, 9, "again"], [11, 702, 6, "c"]], "m");
  assert.deepEqual(cache.aiLinks(1).map((l) => l.file_id), [702]);
});

test("AI answers get old", async () => {
  const cache = await sampleCache();
  await cache.saveAiAnswer("k", { ranking: [[1, 9, "x"]] });
  assert.deepEqual(cache.aiAnswer("k", 60), { ranking: [[1, 9, "x"]] });
  assert.equal(cache.aiAnswer("k", -1), null);
  assert.equal(cache.aiAnswer("other", 60), null);
  cache._t.ai_answers.get("k").created_at -= 91 * 86400;
  await cache.saveAiAnswer("new", {});
  assert.equal(cache.aiAnswer("k", Infinity), null, "removed after 90 days");
});

test("downloads and newer versions in Canvas", async () => {
  const cache = await sampleCache();
  await cache.saveDownload(row("downloads", { file_id: 701, name: "Lecture 1.pdf", size: 5,
    modified_at: "2026-09-02T08:00:00Z" }));
  assert.equal(cache.file(701).updated, false);
  assert.deepEqual(cache.fileVersions(1)[1], new Set([701]));
  const data = sampleData(1);
  Object.assign(data.files[0], { size: 6, modified_at: "2026-12-10T08:00:00Z" });
  await cache.replaceCourseData(1, data, 6);
  assert.equal(cache.file(701).updated, true);
  assert.deepEqual(cache.updatedFiles().map((f) => [f.id, f.locked, f.course_code]), [[701, false, "MVE001"]]);
  assert.equal(cache.material(1).files.find((f) => f.id === 701).updated, true);
  await cache.deleteDownload(701);
  assert.deepEqual([cache.file(701).download, cache.updatedFiles(), cache.downloads().size], [null, [], 0]);
  // no longer listed in Canvas
  await cache.saveDownload(row("downloads", { file_id: 5, course_id: 1, name: "Gone.pdf" }));
  assert.deepEqual([cache.file(5).name, cache.file(5).updated], ["Gone.pdf", false]);
});

test("isUpdated", () => {
  assert.ok(isUpdated({ size: 2, modified_at: "a" }, { size: 1, modified_at: "a" }));
  assert.ok(isUpdated({ size: 1, modified_at: "b" }, { size: 1, modified_at: "a" }));
  assert.ok(!isUpdated({ size: 1, modified_at: "a", updated_at: "z" }, { size: 1, modified_at: "a", updated_at: "y" }),
    "renamed or moved only");
  assert.ok(!isUpdated({ size: null }, { size: 1 }), "no longer visible: nothing to compare");
});

test("forget my data", async () => {
  const cache = await sampleCache();
  await cache.store.putBlob("file:1", new Blob(["x"]));
  const write = cache.setState("x", 1); // still being saved
  await cache.clear();
  await write;
  assert.deepEqual([cache.courses(), cache.tasks(), cache.getState("x"), cache.search("rules"),
    await cache.store.blobKeys()], [[], [], null, [], []]);
  assert.deepEqual(Object.values(await cache.store.loadAll()).flat(), []);
  await cache.replaceCourses(sampleCourses());
  assert.equal(cache.courses().length, 3);
});

// ---------- search inside downloads (filesearch.js) ----------
test("downloads are read for search once per version", async () => {
  const cache = await sampleCache();
  const blobs = new Map([[701, new Blob(["Kirchhoff's laws for the lab"])], [702, new Blob(["\x00\x01"])]]);
  let asked = 0;
  const index = new FileIndex(cache, { localBlob: async (id) => { asked++; return blobs.get(id) ?? null; } });
  const save = (id, name, at) => cache.saveDownload(row("downloads", { file_id: id, name, path: `file:${id}`,
    fetched_at: at }));
  await save(701, "notes.txt", 1);
  await save(702, "picture.png", 2);
  await save(703, "lost.txt", 3); // its bytes are gone
  const hits = (text, course = null) => cache.search(text, course).filter((h) => h.kind === "filetext").map((h) =>
    h.ref);
  assert.deepEqual(hits("kirchhoff"), []);
  assert.equal(await index.catchUp(), 2);
  assert.deepEqual([hits("kirchhoff"), hits("kirchhoff", 1), hits("kirchhoff", 2)], [["701"], ["701"], []]);
  const [hit] = cache.search("kirch laws").filter((h) => h.kind === "filetext");
  assert.deepEqual([hit.title, hit.snippet, hit.place, hit.url], ["notes.txt",
    "\x02Kirchhoff\x03's \x02laws\x03 for the lab", "", null]);
  asked = 0;
  assert.equal(await index.catchUp(), 0, "already read: not read again");
  assert.equal(asked, 1, "only the one whose bytes are missing is looked for");
  await cache.replaceCourseData(1, sampleData(1), 6);
  assert.deepEqual(hits("kirchhoff"), ["701"], "still found after a sync");
  blobs.set(701, new Blob(["Determinants and volume"]));
  await save(701, "notes.txt", 9);
  await Promise.all([index.kick(), index.kick()]);
  assert.deepEqual([hits("kirchhoff"), hits("determinants")], [[], ["701"]], "the old version's text is gone");
  assert.equal(await cache.saveFileText(701, "another version", "x"), false, "the download changed meanwhile");
  await cache.deleteDownload(701);
  assert.deepEqual(hits("determinants"), []);
  const again = await Cache.open(cache.store);
  assert.deepEqual((await again.fileTextTodo()).map(downloadVersion), ["file:703|1|3"]);
});

// ---------- next to the Python app ----------
const show = (differing) => `${differing.length} differ: ${differing.slice(0, 20).join(", ")}`; // names and ids only
const canonical = (x) => JSON.stringify(x, (k, v) => (v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

// Everything the page reads, from a Python Cache, with JSON text read
const READ_ALL = `
def load(v): return json.loads(v) if v else v
def task(i):
    t = cache.task(i)
    if t: t.update(raw=load(t["raw"]), hand_in=load(t["hand_in"]), submission_raw=load(t["submission_raw"]))
    return t
def quiz(i):
    q = cache.quiz(i)
    q["results"] = load(q["results"])
    return q
def discussion(i):
    d = cache.discussion(i)
    d["view"] = load(d["view"])
    return d
def file(i):
    f = cache.file(i)
    f["download"] = bool(f["download"])
    return f
def ids(table, key="id"):
    with cache.connect() as db: return [r[0] for r in db.execute(f"SELECT {key} FROM {table} ORDER BY 1")]
cs = ids("courses") + [-1]
out = {"courses": cache.courses(), "tasks": cache.tasks(), "announcements": cache.announcements(),
  "announcements500": cache.announcements(None, 500),
    "since": cache.announcements("2026-10", 500), "groups": cache.groups(), "updatedFiles": cache.updated_files(),
      "hidden": cache.hidden(),
    "courseNames": sorted(cache.course_names().items()), "last_sync": cache.get_state("last_sync"),
    "tasksOf": {c: cache.tasks(c) for c in cs}, "material": {c: cache.material(c) for c in cs},
      "graph": {c: cache.course_graph(c) for c in cs},
    "groupsOf": {c: cache.groups(c) for c in cs}, "syllabus": {c: cache.syllabus(c) for c in cs},
    "titles": {c: cache.pages_with_titles(c, __import__("re").compile("a", __import__("re").I)) for c in cs},
    "aiTasks": {c: [dict(t, raw=load(t["raw"])) for t in cache.ai_course_tasks(c)] for c in cs},
    "task": {i: task(i) for i in ids("tasks")}, "quiz": {i: quiz(i) for i in ids("quizzes")},
      "file": {i: file(i) for i in ids("files")},
    "discussion": {i: discussion(i) for i in ids("discussions")},
      "moduleItem": {i: cache.module_item(i) for i in ids("module_items")},
    "quizForTask": {i: (cache.quiz_for_task(i) or {}).get("id") for i in ids("tasks")},
    "findQuiz": {i: cache.find_task("quiz", i) for i in ids("quizzes")},
      "findDiscussion": {i: cache.find_task("discussion", i) for i in ids("discussions")}}
`;

/** Compares all of it with a cache here: [how many things, which differ (as "name" or "name:id")]. */
function compareReads(cache, theirs) {
  const each = (name, read) => Object.fromEntries(Object.keys(theirs[name]).map((id) => [id, read(Number(id))]));
  const mine = {
    courses: cache.courses(), tasks: cache.tasks(), announcements: cache.announcements(),
      announcements500: cache.announcements(null, 500),
    since: cache.announcements("2026-10", 500), groups: cache.groups(), updatedFiles: cache.updatedFiles(),
      hidden: cache.hidden(),
    courseNames: [...cache.courseNames()].sort((a, b) => a[0] - b[0]), last_sync: cache.getState("last_sync"),
    tasksOf: each("tasksOf", (c) => cache.tasks(c)), material: each("material", (c) => cache.material(c)),
      graph: each("graph", (c) => cache.courseGraph(c)),
    groupsOf: each("groupsOf", (c) => cache.groups(c)), syllabus: each("syllabus", (c) => cache.syllabus(c)),
    titles: each("titles", (c) => cache.pagesWithTitles(c, /a/i)), aiTasks: each("aiTasks",
      (c) => cache.aiCourseTasks(c)),
    task: each("task", (i) => cache.task(i)), quiz: each("quiz", (i) => cache.quiz(i)),
    file: each("file", (i) => { const f = cache.file(i); return { ...f, download: Boolean(f.download) }; }),
    discussion: each("discussion", (i) => cache.discussion(i)), moduleItem: each("moduleItem",
      (i) => cache.moduleItem(i)),
    quizForTask: each("quizForTask", (i) => cache.quizForTask(i)?.id ?? null),
    findQuiz: each("findQuiz", (i) => cache.findTask("quiz", i)), findDiscussion: each("findDiscussion",
      (i) => cache.findTask("discussion", i)),
  };
  let compared = 0;
  const differing = [];
  for (const [name, want] of Object.entries(theirs)) {
    const parts = want && typeof want === "object" && !Array.isArray(want) &&
      name !== "hidden" ? Object.keys(want) : [null];
    for (const id of parts) {
      compared++;
      const [a, b] = id === null ? [mine[name], want] : [mine[name][id], want[id]];
      if (canonical(a) !== canonical(b)) differing.push(id === null ? name : `${name}:${id}`);
    }
  }
  return [compared, differing];
}

test("the real data reads the same as in Python", { skip: noRealData, timeout: 120_000 }, async (t) => {
  const [compared, differing] = compareReads(await realCache(), python(PYTHON_CACHE + READ_ALL));
  t.diagnostic(`${compared} answers compared, ${differing.length} differ`);
  assert.ok(compared > 100);
  assert.ok(!differing.length, show(differing));
});

test("made-up data with every odd value reads the same as in Python", { skip: noPython }, async (t) => {
  // names out of order, equal dates and positions, no position, capitals, letters after z and characters outside the
  // basic plane, a course without a name of yours, two finished courses
  const names = ["b", "A", "a", "Ö", "z", "Z", "\u{1d465}", "\uff21", "", "Å 1", "a b", "_"];
  const pickOf = (list, i) => list[i % list.length];
  const courses = names.slice(0, 5).map((name, i) => row("courses", { id: 50 - i, name,
    term_start: pickOf([null, "2026-09-01", "2025-01-01"], i), finished: i > 2 ? 1 : 0,
      code: i % 2 ? `C${i}` : null }));
  const data = {};
  let n = 1000;
  for (const c of courses) {
    const many = (table, make) => names.map((name, i) => row(table, { course_id: c.id,
      id: n + ((i * 7) % 12) + 100 * Object.keys(make).length, ...make(name, i) }));
    n += 1000;
    data[c.id] = {
      tasks: many("tasks", (name, i) => ({ id: n + (i * 7) % 12, name: name || "Lab 1",
        due_at: pickOf([null, "2026-12-01T00:00:00Z", "2026-11-01T00:00:00Z", "2026-12-01T00:00:00Z"], i),
          position: pickOf([null, 1, 2], i),
        status: pickOf(["todo", "missing", "graded"], i), quiz_id: i < 4 ? n + 100 + (i % 2) : null,
          discussion_id: i > 8 ? n + 200 : null, late: i % 2,
        raw: pickOf([{ assignment_group_id: n + 1, grading_type: "pass_fail" }, {},
          { assignment_group_id: 5, grading_type: null }], i) })),
      assignment_groups: [row("assignment_groups", { id: n + 1, course_id: c.id, name: "Bonusuppgifter" })],
      modules: many("modules", (name, i) => ({ id: n + 300 + (i * 5) % 12, name,
        position: pickOf([2, null, 1, 1], i) })),
      module_items: many("module_items", (name, i) => ({ id: n + 400 + (i * 5) % 12,
        module_id: n + 300 + (i % 4) + (i > 9 ? 9000 : 0), title: name, position: pickOf([null, 3, 3, 1], i),
          locked: i % 2 })),
      pages: many("pages", (name, i) => ({ id: undefined, url: `p${name}${i}`, title: name, front_page: i === 5 ? 1 : 0,
        body: pickOf([null, "", "<p>x</p>"], i) })).map(({ id, ...p }) => p),
      files: many("files", (name, i) => ({ id: n + 500 + (i * 5) % 12, name, folder: pickOf(["", "b", "B", "a"], i),
        size: i === 3 ? null : i, modified_at: pickOf([null, "2026-01-01"], i), updated_at: "2026-01-02" })),
      announcements: many("announcements", (name, i) => ({ id: n + 600 + (i * 5) % 12, title: name,
        posted_at: i ? `2026-1${i % 3}-0${i % 9}T00:00:0${i % 7}Z` : null })),
      submissions: [row("submissions", { assignment_id: n + 3, course_id: c.id, raw: { score: 1.5, x: "å" } })],
      quizzes: many("quizzes", (name, i) => ({ id: n + 100 + (i * 5) % 12, title: name, position: i === 4 ? null : i,
        assignment_id: i < 6 ? n + (i % 3) : null, quiz_type: pickOf(["practice_quiz", "assignment"], i) })),
      discussions: many("discussions", (name, i) => ({ id: n + 200 + (i * 5) % 12, title: name, pinned: i % 5 ? 0 : 1,
        last_reply_at: i % 3 ? null : `2026-10-${10 + i}`, posted_at: i === 7 ? null : `2026-10-${11 + i}`,
          view: pickOf([null, "", { view: [] }], i) })),
      groups: many("groups", (name, i) => ({ id: n + 700 + (i * 5) % 12, name, mine: i % 4 ? 0 : 1,
        members: i % 4 ? [] : ["B", "A"] })),
      course_info: [row("course_info", { course_id: c.id, syllabus: c.id % 2 ? "" : "<p>s</p>" })],
      links: names.map((name, i) => row("links", { course_id: c.id, from_id: name, to_id: String(99 - i) })),
      notes: c.id % 2 ? ["closed"] : [],
    };
  }
  const extras = { nicknames: [[50, "Zebra"], [48, "mine"]], hidden: [["task", 7], ["course", 48], ["task", 3]],
    mine: [[2003, "bonus"]],
    zip: [[2500, ["b.txt", "a.txt"]], [2501, null]],
    downloads: [1, 2, 3, 4].map((i) => row("downloads", { file_id: 2500 + i, course_id: 50, size: i === 2 ? 99 : i,
      updated_at: i === 4 ? "2025" : null })) };
  const cache = await Cache.open(new MemoryStore());
  const times = {};
  await cache.replaceCourses(courses);
  for (const c of courses) await cache.replaceCourseData(c.id, data[c.id], 6);
  for (const [id, name] of extras.nicknames) await cache.setNickname(id, name);
  for (const [kind, id] of extras.hidden) await cache.setHidden(kind, id, true);
  for (const [id, label] of extras.mine) await cache.setObligation(id, label);
  for (const [id, zip] of extras.zip) await cache.saveZipNames(id, zip, "v");
  for (const d of extras.downloads) await cache.saveDownload(d);
  for (const c of cache.courses()) times[c.id] = c.synced_at;

  const theirs = python(`
import pathlib, tempfile
from cache import Cache, COURSE_TABLES
folder = tempfile.TemporaryDirectory()
cache = Cache(pathlib.Path(folder.name) / "c.sqlite3")
asText = {"raw", "hand_in", "results", "members", "view"}
def text(r): return {k: json.dumps(v) if k in asText and v is not None and v != "" else v for k, v in r.items()}
cache.replace_courses([text(c) for c in data["courses"]])
for c in data["courses"]:
    d = data["data"][str(c["id"])]
    cache.replace_course_data(c["id"], {t: ([text(r) for r in d[t]] if t in COURSE_TABLES else d[t]) for t in d}, 6)
for a in data["nicknames"]: cache.set_nickname(*a)
for a in data["hidden"]: cache.set_hidden(a[0], a[1], True)
for a in data["mine"]: cache.set_obligation(*a)
for a in data["zip"]: cache.save_zip_names(a[0], a[1], "v")
for d in data["downloads"]: cache.save_download(dict(d, old_copies="[]"))
with cache.connect() as db:
    for i, at in data["times"].items(): db.execute("UPDATE course_sync SET synced_at = ? WHERE course_id = ?",
      (at, int(i)))
${READ_ALL}`, { courses, data, times, ...extras });
  const [compared, differing] = compareReads(cache, theirs);
  t.diagnostic(`${compared} answers compared, ${differing.length} differ`);
  assert.ok(!differing.length, show(differing));
});

test("the real data survives saving and opening again, and reading is quick", { skip: noRealData }, async (t) => {
  const tables = loadRealData();
  const cache = await realCache();
  const saved = await cache.store.loadAll();
  assert.equal(saved.coursedata.length, tables.coursedata.length);
  assert.deepEqual(Object.keys(cache._t.coursedata.values().next().value), COURSE_TABLES);
  const timed = (f) => {
    f();
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) f();
    return (performance.now() - t0) / 10;
  };
  const ms = { tasks: timed(() => cache.tasks()), courses: timed(() => cache.courses()),
               material: timed(() => cache.courses().forEach((c) => cache.material(c.id))) };
  t.diagnostic(`tasks() ${ms.tasks.toFixed(1)} ms, courses() ${ms.courses.toFixed(1)} ms, ` +
               `material() of all courses ${ms.material.toFixed(1)} ms`);
  assert.ok(ms.tasks < 50);
});
