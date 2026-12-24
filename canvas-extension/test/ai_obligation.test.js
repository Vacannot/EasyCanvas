// backend/ai_obligation.js: AIObligationUnitTests and AIObligationTests of canvas-app/test_app.py (all of them).
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import * as aiFiles from "../extension/backend/ai_files.js";
import * as aiObligation from "../extension/backend/ai_obligation.js";
import { KEY, aiApp, startFakeAI } from "./fakeai.js";
import { makePdf } from "./fakecanvas.js";
import { differing, noPython, noRealData, python, seeded } from "./parity.js";
import { PYTHON_CACHE, realCache } from "./realdata.js";
import { SAMPLE_VERSION, sampleData } from "./sample.js";

const fake = await startFakeAI();
after(() => fake.close());
beforeEach(() => fake.reset());

const SYLLABUS = "<p>Kursens upplägg. Inlämningsuppgifterna är obligatoriska och måste vara godkända. " +
  "Boken heter Linjär algebra. Lunch serveras i Kårhuset.</p>";
async function courseApp(change = () => {}) {
  const a = await aiApp((d) => { d.course_info[0].syllabus = SYLLABUS; change(d); });
  await a.setUp(fake);
  return Object.assign(a, {
    run: (more = {}) => a.post("/api/ai/obligation/run", { course_id: 1, ...more }),
    preview: async () => (await a.get("/api/ai/obligation/preview?id=1"))[1],
    label: async (id) => (await a.get(`/api/task?id=${id}`))[1].obligation,
  });
}
const labels = (...rows) => JSON.stringify({ tasks: rows.map(([task, label, quote]) => ({ task, label, quote })) });

test("excerpts keep the sentences about requirements", () => {
  const text = "Välkommen till kursen. Föreläsningar ges på tisdagar. Dessutom finns nio obligatoriska " +
    "inlämningsuppgifter, en frivillig dugga, och ett antal quiz. Boken heter Kretsanalys. " +
    `Lunch serveras i Kårhuset. Kaffe finns också.\n${"12 3 5 7 ".repeat(100)}bonus 9 9 ${"4 4 ".repeat(100)}`;
  const out = aiObligation.excerpts(text);
  assert.ok(out.includes("nio obligatoriska inlämningsuppgifter, en frivillig dugga"));
  assert.ok(out.includes("Föreläsningar ges på tisdagar."), "the sentence before, for context");
  assert.ok(!out.includes("Lunch"));
  assert.ok(out.includes("bonus"));
  assert.ok(out.length < 900, "a timetable with no full stops is cut to the words around the match");
});

test("quotes must be in the text", () => {
  const sent = "Man måste redovisa alla laborationer för att bli godkänd. Duggorna ger bonuspoäng.";
  const reply = labels(["t1", "required", "måste  redovisa alla laborationer"], ["t2", "bonus", "Duggorna ger bonuspoäng"],
    ["t3", "optional", "Övningarna är frivilliga"], // not in the text: made up
    ["t9", "required", "måste redovisa alla laborationer"], // unknown task
    ["t2", "required", "måste redovisa alla laborationer"], // second answer for t2
    ["t1", "maybe", "Duggorna ger bonuspoäng"]);
  const [got] = aiObligation.parse(reply, new Map([["t1", 11], ["t2", 12], ["t3", 13]]), sent);
  assert.deepEqual(got.map(([t, label]) => [t, label]), [[11, "required"], [12, "bonus"]]);
});

test("only opted-in courses", async () => {
  const { get, post, run } = await courseApp();
  assert.equal((await run({ agree: true }))[0], 409);
  assert.equal((await get("/api/ai/obligation/preview?id=1"))[0], 409);
  assert.equal((await get("/api/ai/obligation/preview"))[0], 409);
  assert.equal((await get("/api/ai/obligation"))[0], 400);
  assert.equal((await post("/api/ai/obligation/run", {}))[0], 400);
  assert.deepEqual((await get("/api/ai/obligation?id=1"))[1], { last_run: null, running: null });
  assert.deepEqual(fake.requests, []);
});

test("preview, agreement, run, and whose word counts", async () => {
  const { answers, cache, canvas, get, label, post, preview, run, turn } = await courseApp();
  await turn(true);
  let [status, body] = await run();
  assert.deepEqual([status, body.needs_agreement], [409, true]);
  assert.deepEqual(fake.requests, [], "nothing sent before you agree");
  const p = await preview();
  assert.equal(p.agreed, false);
  assert.ok(p.prompts[0].includes("Inlämningsuppgifterna är obligatoriska"));
  assert.ok(!p.prompts[0].includes("Lunch"));
  assert.ok(!p.prompts[0].includes("Secret physics"), "another course");
  const tid = p.prompts[0].split("\n").find((l) => l.includes("Hand-in 1")).split(" | ")[0];
  fake.reply = labels([tid, "required", "Inlämningsuppgifterna är obligatoriska"]);
  [status, body] = await run({ agree: true });
  assert.deepEqual([status, body.run.tasks, body.run.sources, body.last_run.tasks], [200, 1, ["Syllabus"], 1]);
  assert.deepEqual(fake.requests[0].body.messages.map((m) => m.content), [p.system, p.prompts[0]], "exactly the preview");
  let o = await label(11);
  assert.deepEqual([o.label, o.source, o.quote], ["required", "ai", "Inlämningsuppgifterna är obligatoriska"]);
  await post("/api/obligation", { task_id: 11, label: "optional" }); // your choice wins
  assert.equal((await label(11)).source, "you");
  await post("/api/obligation", { task_id: 11, label: null });
  const data = sampleData(1);
  data.course_info[0].syllabus = SYLLABUS;
  await cache.replaceCourseData(1, data, SAMPLE_VERSION); // kept across syncs
  assert.equal((await label(11)).source, "ai");
  assert.equal((await run())[1].run.cached, true);
  assert.equal(fake.requests.length, 1);
  await turn(false); // Stop: the AI's labels go
  o = await label(11);
  assert.notEqual(o?.source, "ai");
  assert.equal((await get("/api/ai/obligation?id=1"))[1].last_run, null);
  assert.deepEqual(canvas.writes, []);
  assert.ok(!answers.join().includes(KEY));
});

test("nothing to read", async () => {
  const { run, turn } = await courseApp((d) => {
    d.course_info[0].syllabus = "<p>Välkommen!</p>";
    for (const p of d.pages) p.title = "Week 1";
  });
  await turn(true);
  const [status, body] = await run({ agree: true });
  assert.equal(status, 409);
  assert.match(body.error, /don't say anything about what's required/);
  assert.deepEqual(fake.requests, []);
});

test("a downloaded course PM only with the file opt-in", async () => {
  const { files, preview, readFiles, run, turn } = await courseApp();
  const add = (id, name, words) => {
    const blob = new Blob([makePdf(words)]);
    return files.adopt({ file_id: id, course_id: 1, name, size: blob.size, updated_at: null, modified_at: null, fetched_at: 1 }, blob);
  };
  await add(702, "Kurs-PM.pdf", "All labs are mandatory.");
  await add(703, "Exercises.pdf", "This is optional.");
  await turn(true);
  fake.reply = '{"tasks": []}';
  assert.equal((await run({ agree: true }))[0], 200);
  assert.ok(!fake.sent().includes("labs are mandatory"));
  await readFiles(true);
  const p = await preview();
  assert.ok(p.prompts[0].includes("[File “Kurs-PM.pdf”]\nAll labs are mandatory."));
  assert.ok(!p.prompts[0].includes("This is optional"));
  assert.deepEqual([p.agreed, /look like a course PM\. Your/.test(p.note)], [false, true]);
  assert.ok((await run())[1].needs_agreement);
});

test("Stop while the AI works, and one run at a time", async () => {
  const { app, cache, run, turn } = await courseApp();
  await turn(true);
  fake.reply = labels(["t1", "required", "Inlämningsuppgifterna är obligatoriska"]);
  let second;
  fake.during = async () => { second = await run(); await turn(false); };
  const [status, out] = await run({ agree: true });
  assert.equal(status, 409);
  assert.match(out.error, /You stopped the AI/);
  assert.equal(second[0], 502);
  assert.match(second[1].error, /already working out/);
  await turn(true);
  assert.ok(!cache.tasks(1).some((t) => t.obligation?.source === "ai"));
  assert.deepEqual([app.classifier.busy, app.classifier.running.size], [false, 0]);
});

// ---------- the same as Python ----------
test("excerpts, questions, notes and labels are Python's", { skip: noPython }, async () => {
  const random = seeded(5), pick = (list) => list[Math.floor(random() * list.length)], int = (n) => Math.floor(random() * n);
  const bits = ["måste", "must", "mustå", "MUST", "pass", "passé", "Pass.", "grade", "grader", "upgrade ", "krav:", "bonus", "Obligatoriskt",
    "godkänt", "lunch", "bok", "😀", "x\n", "\n\n", ".", "!", "? ", "; ", "\u00a0", "\x1c", "\ufeff", "\u2028", "\x85", "a b c", "VALFRI", "…"];
  const text = () => Array.from({ length: int(150) }, () => pick(bits) + pick([" ", " ", ". ", ""])).join("");
  const texts = [...Array.from({ length: 1500 }, text), ...Array.from({ length: 30 }, () => text().repeat(20)),
    "ord ".repeat(300) + "måste " + "😀 ".repeat(300), ""];
  const points = [0, 1, 7.5, 10, 0.1, 100, 99999.95, 123456.7, 1e6, 1234567, 0.00012345, 0.00001, 33.333333, 1e20, 999999.7, null];
  const tasks = Array.from({ length: 150 }, (_, id) => ({ id, name: pick(["Lab  1", "Dugga\n2", "å"]), kind: pick([null, "quiz"]),
    group_name: pick([null, "", " Labs "]), grading_type: pick([null, "pass_fail", "points"]), points: points[id % points.length],
    due_at: pick([null, "2026-01-01T00:00:00Z", "2999-01-01T00:00:00Z"]) }));
  const sent = "Alla labbar MÅSTE vara godkända! Duggor_ger (bonus) – poäng.";
  const quotes = ["alla  labbar måste", "duggor_ger bonus poäng", "duggor ger bonus", "labbar", "poäng", "", 'vara "godkända"', null];
  const replies = Array.from({ length: 200 }, () => JSON.stringify({ tasks: Array.from({ length: int(5) }, () => ({ task: pick(["t1", "t2 ", "t3"]),
    label: pick(["required", " Bonus", "OPTIONAL", "maybe", null]), quote: pick(quotes) })) }));
  const srcs = [["Syllabus", "All labs."], ["Page “x”", "y"]], base = "http://127.0.0.1:9/v1";
  const titles = ["Kurs-PM", "kurs  pm", "Kurs\u00a0PM", "Course-memo", "course information", "coursework", "OM KURSEN", "VÄLKOMMEN", "Vecka 1", "SYLLABUS", "pm"];
  const theirs = python(`
import ai, ai_obligation as o, settings
ids = {"t1": 1, "t2": 2, "t3": 3}
prompt, tids = o.build_prompt("C", data["srcs"], data["tasks"])
ai._write_json(settings.AI_CONFIG_FILE, {"provider": "custom", "base_url": data["base"]})
o.agree(7)
out = {"excerpts": [o.excerpts(t) for t in data["texts"]], "prompt": [prompt, list(map(list, tids.items()))],
       "parsed": [o.parse(r, ids, data["sent"]) for r in data["replies"]], "system": o.SYSTEM,
       "titles": [bool(o.PM_TITLE.search(t)) for t in data["titles"]],
       "notes": [o.privacy_note(f) for f in (False, True)], "agreed": o.ai_files._config()["course_agreed"]}
`, { texts, tasks, sent, replies, srcs, base, titles });
  assert.deepEqual(differing(texts.map((t) => aiObligation.excerpts(t)), theirs.excerpts), []);
  const [prompt, tids] = aiObligation.buildPrompt("C", srcs, tasks);
  assert.deepEqual([prompt, [...tids]], theirs.prompt);
  const ids = new Map([["t1", 1], ["t2", 2], ["t3", 3]]);
  assert.deepEqual(replies.map((r) => aiObligation.parse(r, ids, sent)), theirs.parsed);
  assert.ok(theirs.parsed.some(([found]) => found.length));
  assert.equal(aiObligation.SYSTEM, theirs.system);

  const { cache, post } = await aiApp((d) => {
    d.pages = titles.map((title, i) => ({ ...d.pages[0], url: `p${i}`, title, body: `<p>This page is mandatory ${i}</p>` }));
    d.course_info = [];
  });
  await post("/api/ai", { provider: "custom", base_url: base, model: "m" });
  assert.deepEqual([false, true].map((f) => aiObligation.privacyNote(cache, f)),
    theirs.notes.map((n) => n.replace("Canvas token", "Canvas login")));
  const found = new Set((await aiObligation.sources(cache, 1)).map(([name]) => name));
  assert.deepEqual(titles.map((t) => found.has(`Page “${t}”`)), theirs.titles);
  await aiFiles.setOptedIn(cache, 1, true);
  await post("/api/ai/obligation/run", { course_id: 1, agree: true }); // (nobody there: only the agreement counts)
  assert.deepEqual([theirs.agreed, cache.getState("ai_config").course_agreed],
    [["obligation|127.0.0.1:9|7|v1"], ["obligation|127.0.0.1:9|1|v1"]]);
});

test("the same questions for the real courses", { skip: noRealData, timeout: 300_000 }, async () => {
  const cache = await realCache();
  const ids = cache.courses().map((c) => c.id);
  await cache.setState("ai_config", { provider: "custom", base_url: "https://ai.example/v1", model: "m", courses: ids, read_files: ids });
  const theirs = python(`${PYTHON_CACHE}
import ai, ai_files, ai_obligation as o, app, files, filetext, pathlib, settings
ai._write_json(settings.AI_CONFIG_FILE, {"provider": "custom", "base_url": "https://ai.example/v1", "courses": data, "read_files": data})
real = files.Files(cache, None, pathlib.Path(app.__file__).parent / "data")
names = {c["id"]: c["name"] for c in cache.courses()}
out = {"courses": [], "texts": {}}
for d in cache.downloads().values():
    if o.PM_TITLE.search(d["name"] or "") and filetext.readable(d["name"]):
        path = real.local_path(d["file_id"])
        out["texts"][str(d["file_id"])] = filetext.text(path, d["name"], o.MAX_FILE_READ) if path else ""
for cid in data:
    srcs = o.sources(cache, cid, real.local_path)
    out["courses"].append([srcs, o.build_prompt(names[cid], srcs, cache.tasks(cid))[0]])
`, ids);
  const files = { text: async (id) => theirs.texts[id] || "" };
  const mine = [];
  for (const id of ids) {
    const srcs = await aiObligation.sources(cache, id, files);
    mine.push([srcs, aiObligation.buildPrompt(cache.courses().find((c) => c.id === id).name, srcs, cache.tasks(id))[0]]);
  }
  assert.deepEqual(differing(mine, theirs.courses, ids), [], "courses whose questions differ (ids)");
  console.log(`real data: ${ids.length} courses, ${mine.filter(([s]) => s.length).length} with texts about requirements, ` +
    `${Object.keys(theirs.texts).length} course PM files`);
});
