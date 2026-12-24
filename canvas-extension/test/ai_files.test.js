// backend/ai_files.js: AICourseTests and the course parts of AIReviewTests of canvas-app/test_app.py. All of them are
// here; what only looked at the Python source (no use of the token) has no counterpart.
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import * as aiFiles from "../extension/backend/ai_files.js";
import { CanvasError } from "../extension/backend/errors.js";
import { KEY, aiApp, startFakeAI } from "./fakeai.js";
import { makePdf, makeZip } from "./fakecanvas.js";
import { differing, noPython, noRealData, python, seeded } from "./parity.js";
import { PYTHON_CACHE, realCache } from "./realdata.js";
import { SAMPLE_VERSION, sampleData } from "./sample.js";

const fake = await startFakeAI();
after(() => fake.close());
beforeEach(() => fake.reset());

/** The app with the fake AI set up, plus short names for what these tests do. */
async function courseApp(change) {
  const a = await aiApp(change);
  await a.setUp(fake);
  return Object.assign(a, {
    status: async (id = 1) => (await a.get(`/api/ai/course?id=${id}`))[1],
    preview: (id = 1, more = false) => a.get(`/api/ai/course/preview?id=${id}&more=${more ? 1 : 0}`),
    run: (more = {}) => a.post("/api/ai/course/run", { course_id: 1, ...more }),
    material: async (task) => (await a.get(`/api/task?id=${task}`))[1].material,
    download: (id, name, blob) => a.files.adopt({ file_id: id, course_id: 1, name, size: blob.size, updated_at: null,
      modified_at: null, fetched_at: 1 }, blob),
  });
}
const links = (...rows) => JSON.stringify({ links: rows.map(([task, file, score, reason = "x"]) => ({ task, file, score, reason })) });
const pdf = (words) => new Blob([makePdf(words)]);

test("reading files is a separate opt-in", async () => {
  const { app, cache, post, preview, readFiles, run, status, turn, download } = await courseApp();
  await turn(true);
  await download(703, "Exercises.pdf", pdf("Use MatlabAndSimulink.zip for part 2"));
  assert.equal((await status()).reads_files, false, "off until you turn it on");
  let [, prev] = await preview();
  assert.ok(!prev.prompts[0].includes("MatlabAndSimulink"), "names only");
  assert.match(prev.note, /files themselves are never sent/);
  const readRoute = (body) => post("/api/ai/course/read-files", body);
  assert.equal((await readRoute({ course_id: 1, on: true }))[0], 400, "must confirm");
  assert.equal((await readRoute({ course_id: 2, on: true, confirm: true }))[0], 409, "only on a course the AI works on");
  const [code, out] = await readFiles(true);
  assert.deepEqual([code, out.reads_files], [200, true]);
  [, prev] = await preview();
  assert.match(prev.prompts[0], /Exercises\.pdf \| /);
  assert.match(prev.prompts[0], /text: Use MatlabAndSimulink\.zip for part 2/);
  assert.match(prev.note, /the start of the text of each file you downloaded/);
  assert.equal(prev.agreed, false);
  // agreeing to names only earlier doesn't cover file text: the page must show the preview again
  const [refused, asks] = await run();
  assert.deepEqual([refused, asks.needs_agreement], [409, true]);
  fake.reply = '{"links": []}';
  assert.equal((await run({ agree: true }))[0], 200);
  assert.ok(fake.sent().includes("MatlabAndSimulink"));
  // "Rank with AI" on a task in this course gets the downloaded file's text as well
  const excerpt = async () => (await app.aiCandidates(cache.task(11))).find((c) => c.id === 703)?.excerpt;
  await cache.saveAiLinks(1, [[11, 703, 9, "x"]], "m"); // makes it a candidate
  assert.match(await excerpt(), /MatlabAndSimulink/);
  // Stop turns it off too, so turning the AI on again later starts with names only
  await turn(false);
  await turn(true);
  assert.equal((await status()).reads_files, false);
  assert.ok(!(await preview())[1].prompts[0].includes("MatlabAndSimulink"));
  assert.equal(await excerpt(), undefined);
});

const ZIP = "https://canvas.example/files/8201/download?verifier=SECRETV";
const LAB = makeZip({ "lab2/MatlabAndSimulink/model.slx": "x", "lab2/ReportsTemplates/report.docx": "y" });
const withZip = (d) => { d.files.push({ ...d.files[0], id: 8201, name: "Lab stuff.zip", folder: "", size: LAB.length }); };
function serveZip(canvas) {
  canvas.data["courses/1/files/8201"] = { id: 8201, url: ZIP, size: LAB.length };
  canvas.data.downloads[ZIP] = new Uint8Array(LAB);
}
const ranges = (canvas) => canvas.calls.filter((c) => c.startsWith("range")).length;

test("peeks inside zips on a run", async () => {
  const { answers, cache, canvas, preview, run, turn } = await courseApp(withZip);
  serveZip(canvas);
  await turn(true);
  assert.equal(canvas.calls.length, 0, "not before a run");
  const [, prev] = await preview(); // the preview already shows them
  assert.ok(prev.prompts[0].includes("Lab stuff.zip | contains: lab2/MatlabAndSimulink/model.slx; lab2/ReportsTemplates/report.docx"));
  assert.match(prev.note, /names of the files inside/);
  assert.equal(ranges(canvas), 1);
  assert.ok(!canvas.calls.some((c) => c.startsWith("download")), "never the whole file");
  fake.reply = '{"links": []}';
  assert.equal((await run({ agree: true }))[0], 200);
  assert.ok(fake.sent().includes("MatlabAndSimulink"));
  assert.equal(ranges(canvas), 1, "known now: not asked again");
  // nothing is peeked for a course the AI doesn't work on
  assert.equal((await preview(2))[0], 409);
  assert.ok(!(answers.join() + fake.sent() + JSON.stringify(cache.zipVersions())).includes("SECRETV"));
});

test("zips: a downloaded copy is read here, one that fails is left for another day", async () => {
  const { cache, canvas, download, preview, turn } = await courseApp((d) => {
    withZip(d);
    d.files.push({ ...d.files[0], id: 8202, name: "HERE.ZIP" }, { ...d.files[0], id: 8203, name: "locked.zip", locked: 1 });
  });
  await turn(true);
  await download(8202, "HERE.ZIP", new Blob([makeZip({ "inside/here.m": "x" })]));
  canvas.data["courses/1/files/8201"] = new CanvasError(403, "x");
  canvas.data["files/8201"] = { id: 8201, url: ZIP, size: 5, locked_for_user: true };
  const [status, prev] = await preview();
  assert.equal(status, 200);
  assert.ok(prev.prompts[0].includes("contains: inside/here.m"));
  assert.deepEqual(canvas.calls, ["courses/1/files/8201", "files/8201"]);
  assert.deepEqual([...cache.zipVersions()].map(([id, [, , ok]]) => [id, ok]).sort(), [[8201, false], [8202, true]]);
  await preview();
  assert.equal(canvas.calls.length, 2, "not again for three days");
});

test("the button is only there with a provider", async () => {
  const { answers, get, post, setUp, turn } = await aiApp();
  assert.deepEqual((await get("/api/ai/course?id=1"))[1], { ready: false, provider: "off", opted_in: false, reads_files: false,
    last_run: null, links: 0, running: null });
  assert.equal((await turn(true))[0], 409, "no provider: can't turn it on");
  await setUp(fake);
  let [, s] = await get("/api/ai/course?id=1");
  assert.deepEqual([s.ready, s.opted_in], [true, false], "off until the user says");
  const [status, out] = await turn(true);
  assert.deepEqual([status, out.opted_in], [200, true]);
  await setUp(fake); // saving the AI settings again keeps the course list
  [, s] = await get("/api/ai/course?id=1");
  assert.ok(s.opted_in);
  [, s] = await get("/api/ai/course?id=2");
  assert.ok(!s.opted_in, "only the course it was turned on for");
  assert.equal((await turn(true, 99))[0], 404);
  assert.deepEqual(fake.requests, [], "turning it on sends nothing");
  for (const [path, body] of [["/api/ai/course", { course_id: "1", on: true }], ["/api/ai/course", { course_id: 1 }], ["/api/ai/course", null],
    ["/api/ai/course/read-files", {}], ["/api/ai/course/run", null], ["/api/ai/course/run", { course_id: 1.5 }], ["/api/ai/link/remove", { task_id: 1 }]]) {
    assert.equal((await post(path, body))[0], 400);
  }
  assert.equal((await get("/api/ai/course"))[0], 400);
  assert.ok(!answers.join().includes(KEY));
});

test("only opted-in courses reach the AI", async () => {
  const { answers, post, preview, run, turn } = await courseApp();
  await turn(true);
  fake.reply = '{"links": []}';
  // course 2 was never opted in: refused before anything is built or sent, even with agree
  for (const body of [{}, { agree: true }, { agree: true, more: true }]) {
    const [status, out] = await post("/api/ai/course/run", { course_id: 2, ...body });
    assert.equal(status, 409);
    assert.match(out.error, /isn't set to work on this course/);
  }
  assert.equal((await preview(2))[0], 409);
  assert.deepEqual(fake.requests, []);
  // course 1: asks first, and the preview shows exactly what will be sent (names only by default)
  let [status, out] = await run();
  assert.deepEqual([status, out.needs_agreement], [409, true]);
  assert.match(out.note, /stays on this computer/);
  assert.deepEqual(fake.requests, []);
  const [, p] = await preview();
  assert.equal(p.agreed, false);
  assert.ok(p.prompts[0].includes("Lecture 1.pdf"));
  assert.ok(!p.prompts[0].includes("description:"), "descriptions only if the user agrees to more");
  assert.ok((await preview(1, true))[1].prompts[0].includes("description:"));
  [status] = await run({ agree: true });
  assert.equal(status, 200);
  assert.equal(fake.requests.length, 1);
  const { messages } = fake.requests[0].body;
  assert.deepEqual(messages.map((m) => m.content), [p.system, p.prompts[0]], "sent exactly what the preview showed");
  assert.ok(!fake.sent().includes("Secret physics"), "nothing from a course that isn't opted in");
  assert.ok(!fake.sent().includes("Practice on vectors"));
  assert.ok((await preview())[1].agreed);
  // agreeing to names doesn't cover descriptions, nor another service
  assert.ok((await run({ more: true }))[1].needs_agreement);
  // Stop: no more runs for the course
  await turn(false);
  assert.equal((await run({ agree: true }))[0], 409);
  assert.equal(fake.requests.length, 1);
  assert.ok(!answers.join().includes(KEY));
});

test("another service needs a new agreement", async () => {
  const { run, setUp, turn } = await courseApp();
  await turn(true);
  fake.reply = '{"links": []}';
  await run({ agree: true });
  await setUp({ url: "https://elsewhere.example/v1" });
  const [status, out] = await run();
  assert.deepEqual([status, out.needs_agreement], [409, true]);
  assert.match(out.note, /is sent to elsewhere\.example/);
});

test("links on task pages", async () => {
  const { cache, material, post, preview, run, status, turn } = await courseApp();
  await turn(true);
  const [, { prompts: [prompt] }] = await preview();
  const lines = (letter) => [...prompt.matchAll(new RegExp(`^(${letter}\\d+) \\| (.+)$`, "gm"))];
  const tid = lines("t").find(([, , rest]) => rest.includes("| Hand-in 1"))[1];
  assert.deepEqual((await material(11)).ai, [], "nothing before a run");
  const fid = lines("f").find(([, , rest]) => rest.startsWith("Exercises.pdf"))[1];
  const other = lines("f").find(([, id]) => id !== fid)[1];
  const listed = [...(await material(16)).main, ...(await material(16)).maybe].map((c) => c.id);
  assert.ok(!listed.includes(703));
  const lab = lines("t").find(([, , rest]) => rest.includes("| Lab"))[1];
  fake.reply = links([lab, fid, 7, "The instructions, filed under the wrong week."],
    [lab, other, 4, "unsure"], // too unsure: not kept
    ["t99", fid, 10], [tid, "f999", 10]); // unknown ids: ignored
  let [code, out] = await run({ agree: true });
  assert.deepEqual([code, out.links, out.run.links, out.last_run.links], [200, 1, 1, 1]);
  assert.deepEqual((await material(16)).ai.map((c) => [c.id, c.ai_link]), [[703, "The instructions, filed under the wrong week."]]);
  // kept across syncs
  await cache.replaceCourseData(1, sampleData(1), SAMPLE_VERSION);
  assert.equal(cache.aiLinks(1).length, 1);
  // a wrong link is removed, and stays removed when the AI is asked again
  assert.equal((await post("/api/ai/link/remove", { task_id: 16, file_id: 703 }))[0], 200);
  assert.deepEqual((await material(16)).ai, []);
  [code, out] = await run({ fresh: true });
  assert.deepEqual([code, out.links, fake.requests.length], [200, 0, 2]);
  [code, out] = await run();
  assert.deepEqual([out.run.cached, fake.requests.length], [true, 2], "the saved answer");
  // Stop hides the course's links
  await cache.saveAiLinks(1, [[16, 701, 6, ""]], "m");
  assert.deepEqual((await material(16)).ai.map((c) => c.ai_link), [aiFiles.NO_REASON]);
  await turn(false);
  assert.deepEqual((await material(16)).ai, []);
  assert.equal((await status()).links, 0);
});

test("progress while the AI works, and one run at a time", async () => {
  const { run, status, turn } = await courseApp();
  await turn(true);
  const seen = [];
  fake.reply = '{"links": []}';
  fake.during = async () => {
    seen.push((await status()).running);
    seen.push(await run());
  };
  const [code] = await run({ agree: true, fresh: true });
  assert.equal(code, 200);
  assert.deepEqual([seen[0].done, seen[0].total, seen[0].seconds], [0, 1, 0]);
  assert.equal(seen[1][0], 502);
  assert.match(seen[1][1].error, /already working on a course/);
  assert.equal((await status()).running, null, "gone when the run ends");
  Object.assign(fake, { during: null, status: 500 });
  assert.equal((await run({ fresh: true }))[0], 502);
  assert.equal((await status()).running, null, "also when it fails");
  assert.equal((await run({ fresh: true }))[0], 200);
});

test("a big course in parts", () => {
  const files = Array.from({ length: 450 }, (_, id) => ({ id, name: `file ${String(id).padStart(4, "0")}.pdf`, folder: "" }));
  const graph = { modules: [], items: [], files };
  const prompts = aiFiles.buildPrompts("C", graph, [{ id: 1, name: "Lab 1", kind: "assignment" }]);
  assert.equal(prompts.length, 3, "at most MAX_FILES files per question");
  assert.ok(prompts.every(([p]) => p.includes("Lab 1")), "every part has all the tasks");
  assert.equal(prompts.reduce((n, [, , f]) => n + f.size, 0), 450);
  assert.deepEqual(aiFiles.buildPrompts("C", graph, []), [], "no tasks: nothing to ask");
});

test("a course with nothing to connect", async () => {
  const { run, turn } = await courseApp((d) => { d.files = []; });
  await turn(true);
  const [status, out] = await run({ agree: true });
  assert.equal(status, 409);
  assert.match(out.error, /no tasks or no files/);
  assert.deepEqual(fake.requests, []);
});

test("big courses send the tasks that matter", () => {
  const two = (n) => String(n).padStart(2, "0");
  const tasks = Array.from({ length: 100 }, (_, id) => ({ id, name: `T${id}`, due_at: `2026-${two(1 + Math.floor(id / 10))}-${10 + (id % 10)}T00:00:00Z` }));
  tasks.push({ id: 100, name: "No date", due_at: null });
  const kept = aiFiles.nearestTasks(tasks, 30, "2026-10-01T00:00:00Z").map((t) => t.id);
  // 90-99 are still to come and 100 has no date; then the ones due most recently, back to 71
  assert.deepEqual(kept, Array.from({ length: 30 }, (_, i) => 71 + i), "in the order they came in");
  assert.deepEqual(aiFiles.nearestTasks(tasks.slice(0, 5), 30), tasks.slice(0, 5));
});

// ---------- the user changes their mind during a run ----------
const manyFiles = (d) => {
  for (let i = 0; i < 450; i++) d.files.push({ ...d.files[0], id: 5000 + i, name: `part ${i}.pdf` });
};

test("Stop while the AI works: the rest isn't sent, and nothing is stored", async () => {
  const { app, cache, run, turn } = await courseApp(manyFiles);
  await turn(true);
  fake.reply = links(["t1", "f1", 9]);
  let stopping;
  fake.during = async () => { stopping = turn(false); await stopping; };
  const [status, out] = await run({ agree: true });
  assert.equal(status, 409);
  assert.match(out.error, /You stopped the AI/);
  assert.equal(fake.requests.length, 1);
  await turn(true);
  assert.deepEqual(cache.aiLinks(1), []);
  assert.equal(cache.getState("ai_files:1"), null);
  assert.equal(app.placer.busy, false);
  // and the answer that came too late isn't used later either
  fake.during = null;
  await run();
  assert.equal(fake.requests.length, 4);
});

test("Stop just before the answer is saved", async () => {
  const { app, cache, run, turn } = await courseApp();
  await turn(true);
  // pressed in the same moment the answer comes: its change is still being saved when the run wants to save
  app.placer.client = () => ({ chat: async () => { turn(false); return [links(["t1", "f1", 9]), "m"]; } });
  const [status] = await run({ agree: true });
  assert.equal(status, 409);
  await turn(true);
  assert.deepEqual(cache.aiLinks(1), []);
});

test("Stop while the question is being put together", async () => {
  const { canvas, cache, run, turn } = await courseApp(withZip);
  serveZip(canvas);
  await turn(true);
  canvas.data["courses/1/files/8201"] = async () => { await turn(false); return { url: ZIP, size: LAB.length }; };
  const [status, out] = await run({ agree: true });
  assert.equal(status, 409);
  assert.match(out.error, /You stopped the AI/);
  assert.deepEqual([fake.requests.length, cache.zipVersions().size], [0, 0]);
});

test("other settings or file reading turned on or off during a run: nothing more is sent", async () => {
  const changes = {
    "file reading off": (a) => a.readFiles(false),
    "another service": (a) => a.setUp({ url: "https://elsewhere.example/v1" }),
  };
  for (const [what, change] of Object.entries(changes)) {
    fake.reset();
    const a = await courseApp(manyFiles);
    await a.turn(true);
    await a.readFiles(true);
    fake.reply = links(["t1", "f1", 9]);
    fake.during = () => change(a);
    const [status, out] = await a.run({ agree: true });
    assert.equal(status, 409, what);
    assert.match(out.error, /settings were changed/);
    assert.equal(fake.requests.length, 1, what);
    assert.deepEqual(a.cache.aiLinks(1), []);
  }
});

test("a run without an agreement sends nothing, however it's started", async () => {
  const { app, turn } = await courseApp();
  await turn(true);
  await assert.rejects(app.placer.run(1), /settings were changed/);
  await assert.rejects(app.placer.run(2), /isn't set to work/);
  assert.deepEqual(fake.requests, []);
});

test("everything forgotten during a run", async () => {
  const { cache, run, turn } = await courseApp();
  await turn(true);
  fake.reply = links(["t1", "f1", 9]);
  fake.during = () => cache.clear();
  assert.equal((await run({ agree: true }))[0], 409);
  assert.deepEqual((await cache.store.loadAll()).state ?? [], []);
  assert.deepEqual((await cache.store.loadAll()).ai_answers ?? [], []);
});

// ---------- the same as Python ----------
/** Prompts as plain lists, for comparing. */
const plain = (prompts) => prompts.map(([p, t, f]) => [p, [...t], [...f]]);
const BUILD = `
import ai_files
def build(name, graph, tasks, more, texts):
    return [[p, [list(x) for x in t.items()], [list(x) for x in f.items()]]
            for p, t, f in ai_files.build_prompts(name, graph, tasks, more, texts)]
`;

test("questions, notes and links are Python's", { skip: noPython }, async () => {
  const random = seeded(4), pick = (list) => list[Math.floor(random() * list.length)], int = (n) => Math.floor(random() * n);
  const names = ["Lab 2", "lab 2", "Övning", "övning", "Zebra.zip", "a\nb", "😀.pdf", "\uffee", "x".repeat(200)];
  const jobs = Array.from({ length: 80 }, () => {
    const files = Array.from({ length: int(300) }, (_, id) => ({ id, name: pick(names), folder: pick([null, "", "B", "a", "Å\n"]),
      zip_names: random() < 0.2 ? Array.from({ length: int(30) }, (_x, i) => `dir/file ${i}.m`) : [] }));
    const tasks = Array.from({ length: int(120) }, (_, id) => ({ id, name: pick(names), kind: pick(["quiz", null, "assignment"]),
      due_at: pick([null, "2026-10-01T00:00:00Z", "2999-01-01T00:00:00Z", `2026-0${1 + int(9)}-11T00:00:00Z`]), quiz_id: pick([null, id]),
      discussion_id: pick([null, id]), description: pick([null, "", "<p>Read <b>this</b>\n now</p>", `<p>${"å 😀 ".repeat(100)}</p>`]) }));
    const modules = Array.from({ length: 5 }, (_, id) => ({ id, name: pick(["", ...names]) }));
    const items = Array.from({ length: int(200) }, () => ({ module_id: int(6), type: pick(["File", "File", "Assignment", "Quiz", "Discussion", "Page"]),
      content_id: pick([null, int(120)]) }));
    const texts = files.filter(() => random() < 0.1).map((f) => [f.id, "some text ".repeat(int(60))]);
    return [pick(names), { files, modules, items }, tasks, random() < 0.5, texts];
  });
  const reply = JSON.stringify([{ task: " t1", file: "f1", score: "9", reason: " a  b " }, { task: "t1", file: "f1", score: 3 },
    { task: "t2", file: "f1", score: null }, { task: "t9", file: "f1", score: 1 }, { task: "t2", file: "f2", score: 99, reason: "å".repeat(300) }]);
  const base = "https://ai.example:8443/v1";
  const theirs = python(`${BUILD}
import ai, settings
out = {"prompts": [build(n, g, t, m, dict(map(tuple, x))) for n, g, t, m, x in data["jobs"]], "system": ai_files.SYSTEM,
       "links": ai_files.parse_links(data["reply"], {"t1": 1, "t2": 2}, {"f1": 11, "f2": 12})}
ai._write_json(settings.AI_CONFIG_FILE, {"provider": "custom", "base_url": data["base"]})
out["notes"] = [ai_files.privacy_note(m, f) for m in (False, True) for f in (False, True)]
ai_files.agree(7, True)
out["agreed"] = ai_files._config()["course_agreed"]
`, { jobs, reply, base });
  const mine = jobs.map(([n, g, t, m, x]) => plain(aiFiles.buildPrompts(n, g, t, m, new Map(x))));
  assert.ok(mine.filter((p) => p.length > 1).length > 10, "some in several parts");
  mine.forEach((p, i) => assert.deepEqual(p, theirs.prompts[i]));
  assert.equal(aiFiles.SYSTEM, theirs.system);
  assert.deepEqual(aiFiles.parseLinks(reply, new Map([["t1", 1], ["t2", 2]]), new Map([["f1", 11], ["f2", 12]])), theirs.links);
  const { cache, post } = await aiApp();
  await post("/api/ai", { provider: "custom", base_url: base, model: "m" });
  const notes = [false, true].flatMap((m) => [false, true].map((f) => aiFiles.privacyNote(cache, m, f)));
  assert.deepEqual(notes, theirs.notes.map((n) => n.replace("Canvas token", "Canvas login")));
  assert.deepEqual(theirs.agreed, ["ai.example:8443|7|descriptions|v2"]);
  await aiFiles.setOptedIn(cache, 1, true);
  await post("/api/ai/course/run", { course_id: 1, more: true, agree: true }); // (no such service: only the agreement counts)
  assert.deepEqual(cache.getState("ai_config").course_agreed, ["ai.example:8443|1|descriptions|v2"]);
});

test("the same questions for the real courses", { skip: noRealData, timeout: 300_000 }, async () => {
  const cache = await realCache();
  const ids = cache.courses().map((c) => c.id);
  await cache.setState("ai_config", { provider: "custom", base_url: "https://ai.example/v1", model: "m", courses: ids, read_files: ids });
  const theirs = python(`${PYTHON_CACHE}${BUILD}
import ai, app, files, os, pathlib, settings, types, relevance
ai._write_json(settings.AI_CONFIG_FILE, {"provider": "custom", "base_url": "https://ai.example/v1", "courses": data, "read_files": data})
real = files.Files(cache, None, pathlib.Path(app.__file__).parent / "data")
names = {c["id"]: c["name"] for c in cache.courses()}
out = {"courses": [], "texts": {}, "rank": []}
for cid in data:
    tasks = cache.ai_course_tasks(cid)
    for t in tasks:
        t["description"] = json.loads(t.pop("raw") or "{}").get("description") or ""
    texts = ai_files.file_texts(cache, real.local_path, cid)
    out["texts"].update({f"{i}|600": t for i, t in texts.items()})
    out["texts"].update({f"{i}|800": t for i, t in ai_files.file_texts(cache, real.local_path, cid, 800).items()})
    graph = cache.course_graph(cid)
    out["courses"].append([build(names[cid], graph, tasks, more, texts) for more in (False, True)])
me = types.SimpleNamespace(cache=cache, files=real)
for t in cache.tasks():
    task = dict(cache.task(t["id"]))
    p, ids = ai.build_prompt(task, "", app.App._ai_candidates(me, task))
    material = relevance.suggest(task, cache.course_graph(t["course_id"]))
    ai_files.add_to_material(cache, task, material, cache.downloads())
    out["rank"].append([t["id"], p, [[c["type"], c.get("id", c.get("url")), c["score"], c.get("ai_link")]
                                     for g in ("main", "maybe", "ai") for c in material[g]]])
`, ids);
  const files = { text: async (id, limit) => theirs.texts[`${id}|${limit}`] || "" };
  const mine = [];
  for (const id of ids) {
    const texts = await aiFiles.fileTexts(cache, files, id);
    const { name } = cache.courses().find((c) => c.id === id);
    const tasks = cache.aiCourseTasks(id).map((t) => ({ ...t, description: t.raw?.description }));
    mine.push([false, true].map((more) => plain(aiFiles.buildPrompts(name, cache.courseGraph(id), tasks, more, texts))));
  }
  assert.deepEqual(differing(mine, theirs.courses, ids), [], "courses whose questions differ (ids)");

  const { App } = await import("../extension/backend/app.js");
  const { buildPrompt } = await import("../extension/backend/ai.js");
  const { suggest } = await import("../extension/backend/relevance.js");
  const app = new App({ cache, files, syncer: {}, quizzes: {} });
  const ranks = [];
  for (const { id, course_id: courseId } of cache.tasks()) {
    const task = cache.task(id), material = suggest(task, cache.courseGraph(courseId));
    aiFiles.addToMaterial(cache, task, material, cache.downloads());
    ranks.push([id, buildPrompt(task, "", await app.aiCandidates(task))[0],
      ["main", "maybe", "ai"].flatMap((g) => material[g].map((c) => [c.type, c.id ?? c.url, c.score, c.ai_link ?? null]))]);
  }
  const taskIds = ranks.map(([id]) => id);
  assert.deepEqual(differing(ranks, theirs.rank, taskIds), [], "tasks whose ranking question or material differs (ids)");
  console.log(`real data: ${ids.length} courses, ${mine.flat(2).length} questions, ${ranks.length} tasks, ` +
    `${Object.keys(theirs.texts).length} file texts`);
});
