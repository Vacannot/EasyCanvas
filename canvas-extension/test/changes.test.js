import assert from "node:assert/strict";
import { test } from "node:test";
import * as changes from "../extension/backend/changes.js";
import { noPython, python } from "./parity.js";
import { row, sampleCache, sampleData } from "./sample.js";

const kinds = (cache) => changes.unseen(cache).map((c) => `${c.kind} ${c.item_id}`).sort();
const sync = (cache, data) => cache.replaceCourseData(1, data, 6);

/** The course after a week in Canvas: something of every kind has changed. */
function changed() {
  const d = sampleData(1);
  const now = new Date().toISOString().slice(0, 19) + "Z";
  const task = (id) => d.tasks.find((t) => t.id === id);
  task(11).due_at = "2026-12-22T22:59:00Z";
  Object.assign(task(16), { status: "graded", score: 9, grade: "9" });
  d.tasks.push(row("tasks", { id: 20, name: "Hand-in 2", due_at: "2027-01-10T22:59:00Z" }));
  d.announcements.push(row("announcements", { id: 1002, title: "Room change", posted_at: now, author: "Teacher" }),
                       // only now visible
                       row("announcements", { id: 1003, title: "An old one", posted_at: "2026-09-02T08:00:00Z" }));
  d.submissions[0].raw.submission_comments.push(
    { id: 3, author_id: 6, author_name: "Teacher", comment: "See also\n task 3", created_at: now },
    { id: 4, author_id: 5, author_name: "Me", comment: "Thanks", created_at: now }); // your own: not new
  d.module_items.push(row("module_items", { id: 608, module_id: 501, title: "Lecture 2", content_id: 707 }),
                      row("module_items", { id: 609, module_id: 502, title: "Lecture 2 again", content_id: 707 }),
                      // was in a module already
                      row("module_items", { id: 610, module_id: 502, title: "Moved", content_id: 701 }));
  d.files.push(row("files", { id: 707, name: "Lecture 2.pdf", size: 10 }));
  return d;
}

test("the first sync records nothing, nor does one without changes", async () => {
  const cache = await sampleCache();
  assert.deepEqual(kinds(cache), []);
  await sync(cache, sampleData(1));
  assert.deepEqual(kinds(cache), []);
});

test("a later sync records what changed", async () => {
  const cache = await sampleCache();
  await sync(cache, changed());
  assert.deepEqual(kinds(cache), ["announcement 1002", "comment 11", "due 11", "file_new 707", "grade 16", "task 20"]);
  const by = Object.fromEntries(changes.unseen(cache).map((c) => [c.kind, c]));
  assert.deepEqual(by.due.info, { from: "2026-12-20T22:59:00Z", to: "2026-12-22T22:59:00Z" });
  assert.deepEqual(by.grade.info, { score: 9, grade: "9", points: 10, old_score: null, old_grade: null });
  assert.deepEqual(by.comment.info, { count: 1, author: "Teacher", text: "See also task 3" });
  assert.deepEqual([by.file_new.title, by.file_new.info], ["Lecture 2.pdf", { module: "Week 1" }]);
  assert.deepEqual([by.task.course_name, by.task.course_code], ["Linear Algebra", "MVE001"]);
  await sync(cache, changed()); // the same again: nothing more
  assert.equal(kinds(cache).length, 6);

  // moved again: still one line, from the first date
  const again = changed();
  again.tasks[0].due_at = "2026-12-23T22:59:00Z";
  again.submissions[0].raw.submission_comments.push({ id: 5, author_id: 6, author_name: "TA",
    comment: "x".repeat(200) });
  await sync(cache, again);
  const info = (kind) => changes.unseen(cache).filter((c) => c.kind === kind).map((c) => c.info);
  assert.deepEqual(info("due"), [{ from: "2026-12-20T22:59:00Z", to: "2026-12-23T22:59:00Z" }]);
  assert.deepEqual(info("comment"), [{ count: 2, author: "TA", text: "x".repeat(140) + "…" }]);
  // moved back: nothing to tell
  again.tasks[0].due_at = "2026-12-20T22:59:00Z";
  await sync(cache, again);
  assert.deepEqual(info("due"), []);

  // hidden tasks and courses don't show; your own course name does
  await cache.setHidden("task", 20, true);
  assert.ok(!kinds(cache).includes("task 20"));
  await cache.setNickname(1, "LinAlg");
  assert.ok(changes.unseen(cache).every((c) => c.course_name === "LinAlg"));
  await cache.setHidden("course", 1, true);
  assert.deepEqual(kinds(cache), []);
  await cache.setHidden("course", 1, false);
  await changes.markSeen(cache, [...changes.unseen(cache).map((c) => c.id), 9999]);
  assert.deepEqual(kinds(cache), []);
});

test("a failed course records nothing", async () => {
  const cache = await sampleCache();
  await cache.courseFailed(1, "Canvas had a problem");
  assert.deepEqual(kinds(cache), []);
  await sync(cache, changed()); // its last good sync still counts
  assert.equal(kinds(cache).length, 6);
});

test("an area that opens again isn't new", async () => {
  const cache = await sampleCache();
  await sync(cache, { ...sampleData(1), announcements: [], submissions: [], module_items: [] });
  await sync(cache, sampleData(1));
  assert.deepEqual(kinds(cache), []);
});

test("a download that got a newer version is told once", async () => {
  const cache = await sampleCache();
  await cache.saveDownload(row("downloads", { file_id: 701, size: 5, modified_at: "2026-09-02T08:00:00Z" }));
  const data = sampleData(1);
  Object.assign(data.files[0], { size: 6, modified_at: "2026-12-01T08:00:00Z" });
  await sync(cache, data);
  assert.deepEqual(kinds(cache), ["file_updated 701"]);
  await changes.markSeen(cache, changes.unseen(cache).map((c) => c.id));
  await sync(cache, data);
  assert.deepEqual(kinds(cache), [], "said once");
});

test("old changes are pruned, seen or not", async () => {
  const cache = await sampleCache();
  await sync(cache, changed());
  for (const c of cache._t.changes.values()) c.at -= 31 * 86400;
  await cache.replaceCourseData(3, sampleData(3), 6); // any course's sync does it
  assert.equal(cache._t.changes.size, 0);
});

test("a notification, if you switched it on", async () => {
  const cache = await sampleCache();
  const started = Date.now() / 1000;
  await new Promise((r) => setTimeout(r, 5));
  await sync(cache, changed());
  const shown = [];
  const notify = async (title, text) => { shown.push(title, text); };
  assert.equal(await changes.afterSync(cache, started, notify), false, "off by default");
  await cache.setState(changes.NOTIFY_KEY, true);
  assert.equal(await changes.afterSync(cache, started, notify), true);
  assert.equal(await changes.afterSync(cache, Date.now() / 1000 + 1, notify), false, "nothing new since then");
  assert.deepEqual(shown, ["EasyCanvas: what's new",
    "1 new grade, 1 new comment, 1 announcement, 1 new file, 1 new task, 1 moved due date."]);
  assert.equal(changes.summary({ due: 2, grade: 3 }), "3 new grades, 2 moved due dates");
});

test("a notification the browser refuses doesn't stop anything", async (t) => {
  const cache = await sampleCache();
  await cache.setState(changes.NOTIFY_KEY, true);
  await sync(cache, changed());
  t.mock.method(console, "warn", () => {});
  assert.equal(await changes.afterSync(cache, 0, async () => { throw new Error("no"); }), false);
});

test("routes", async () => {
  const app = { cache: await sampleCache() };
  const get = () => changes.GET["/api/changes"](app, new URLSearchParams());
  const post = (path, body) => changes.POST[path](app, new URLSearchParams(), body);
  assert.deepEqual(await get(), [200, { changes: [], notify: false }]);
  assert.equal((await post("/api/changes/seen", { ids: ["1"] }))[0], 400);
  assert.equal((await post("/api/changes/seen", null))[0], 400);
  assert.deepEqual(await post("/api/changes/seen", { ids: [] }), [200, { ok: true }]);
  assert.deepEqual(await post("/api/changes/notify", { on: true }), [200, { notify: true }]);
  assert.equal((await get())[1].notify, true);
  assert.deepEqual(await post("/api/changes/notify", { on: false }), [200, { notify: false }]);
  assert.equal((await post("/api/changes/notify", { on: "yes" }))[0], 400);
});

test("several syncs in a row record the same as in Python", { skip: noPython }, async () => {
  const cache = await sampleCache();
  const downloads = [row("downloads", { file_id: 701, size: 5, modified_at: "2026-09-02T08:00:00Z" })];
  for (const d of downloads) await cache.saveDownload(d);
  // each step changes the one before it at random (always the same way)
  let seed = 7;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return Math.floor(seed / 2 ** 31 * n); };
  const now = new Date().toISOString().slice(0, 19) + "Z";
  const steps = [sampleData(1)];
  for (let i = 0; i < 40; i++) {
    const d = structuredClone(steps.at(-1));
    const task = d.tasks[random(d.tasks.length)];
    if (random(2)) task.due_at = [null, "", "2026-12-20T22:59:00Z", "2026-12-24T00:00:00Z"][random(4)];
    if (random(2)) Object.assign(task, [{ score: null, grade: null }, { score: random(3), grade: "x" },
      { score: null, grade: "" }][random(3)]);
    if (!random(4)) d.tasks.push(row("tasks", { id: 100 + i, name: `T${i}` }));
    if (!random(3)) d.announcements.push(row("announcements", { id: 2000 + i, title: `A${i}`,
      posted_at: [null, now, "2026-01-01T00:00:00Z"][random(3)] }));
    if (!random(8)) d.announcements = [];
    const comments = d.submissions[0].raw.submission_comments;
    if (random(2)) comments.push({ id: random(2) ? 50 + i : null, author_id: 5 + random(2), author_name: "N",
      comment: ` c\n${i} `.repeat(1 + random(40)), created_at: now });
    if (random(2)) d.module_items.push(row("module_items", { id: 3000 + i, module_id: [501, 502, 9][random(3)],
      title: `I${i}`, content_id: 700 + random(20), type: random(4) ? "File" : "Page" }));
    if (random(2)) d.files.push(row("files", { id: 700 + random(20), name: `F${i}` }));
    if (!random(4)) d.files[0].size = 5 + random(2);
    d.files = [...new Map(d.files.map((f) => [f.id, f])).values()];
    steps.push(d);
  }
  const mine = [];
  for (const d of steps) {
    await sync(cache, d);
    mine.push(changes.unseen(cache));
    if (mine.length % 9 === 0) await changes.markSeen(cache, changes.unseen(cache).slice(0, 4).map((c) => c.id));
  }
  const theirs = python(`
import pathlib, tempfile
import changes
from cache import Cache, COURSE_TABLES
folder = tempfile.TemporaryDirectory()
cache = Cache(pathlib.Path(folder.name) / "c.sqlite3")
asText = {"raw", "hand_in", "results", "members", "view", "old_copies"}
def text(r): return {k: json.dumps(v) if k in asText and v is not None and v != "" else v for k, v in r.items()}
cache.replace_courses([dict(id=1, name="Linear Algebra", code="MVE001", term=None, term_start=None, finished=0,
  html_url=None, raw="{}", total_score=None, total_grade=None, total_hidden=0)])
out = []
for i, d in enumerate([data["steps"][0]] + data["steps"]):
    cache.replace_course_data(1, {t: ([text(r) for r in d[t]] if t in COURSE_TABLES else d[t]) for t in d}, 6)
    if i == 0:
        for dl in data["downloads"]: cache.save_download(text(dl))
        continue
    out.append(changes.unseen(cache))
    if len(out) % 9 == 0: changes.mark_seen(cache, [c["id"] for c in changes.unseen(cache)[:4]])
`, { steps, downloads });
  const plain = (list) => list.map(({ id, at, ...c }) => c);
  assert.ok(mine.at(-1).length > 20, "enough happened");
  // times and ids aside (Python uses a freed id again), the same lines; and in the same order where marking doesn't
  // depend on it
  const sortable = (list) => plain(list).map((c) => JSON.stringify(Object.entries(c).sort().map(([k, v]) =>
    [k, k === "info" ? Object.entries(v).sort() : v]))).sort();
  steps.forEach((_, i) => assert.deepEqual(sortable(mine[i]), sortable(theirs[i]), `step ${i}`));
});
