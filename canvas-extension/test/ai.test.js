// backend/ai.js: AITests and AIReviewTests of canvas-app/test_app.py. Left out: test_command_line_tools (an extension
// can't start programs).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { after, beforeEach, test } from "node:test";
import * as ai from "../extension/backend/ai.js";
import { Cache } from "../extension/backend/cache.js";
import { AIError } from "../extension/backend/errors.js";
import { MAIN } from "../extension/backend/relevance.js";
import { MemoryStore } from "../extension/backend/store.js";
import { KEY, aiApp, startFakeAI } from "./fakeai.js";
import { noPython, python, seeded } from "./parity.js";

const fake = await startFakeAI();
after(() => fake.close());
beforeEach(() => fake.reset());
const emptyCache = () => Cache.open(new MemoryStore());
const TASK = 11; // "Hand-in 1", which links to a page and a file
const ranking = (...rows) => JSON.stringify({ ranking: rows.map(([id, score, reason = "x"]) => ({ id, score, reason })) });

test("off by default, and the rules' lists are unchanged", async () => {
  const { get, post } = await aiApp();
  const [, s] = await get("/api/ai");
  assert.deepEqual([s.provider, s.ready, s.has_key], ["off", false, false]);
  const [, task] = await get(`/api/task?id=${TASK}`);
  assert.equal(task.ai_ready, false);
  assert.ok(!JSON.stringify(task.material).includes("ai_score"));
  assert.equal((await post("/api/rank", { task_id: TASK }))[0], 409);
  assert.equal((await post("/api/ai/test", {}))[0], 502);
  assert.deepEqual(fake.requests, []);
  assert.ok(!Object.values(s.providers).some((p) => p.kind === "cli"));
});

test("settings keep keys private", async () => {
  const { cache, post, setUp, answers } = await aiApp();
  let [status, out] = await setUp(fake);
  assert.equal(status, 200);
  assert.ok(out.has_key && out.ready);
  assert.ok(!JSON.stringify(cache.getState("ai_config")).includes(KEY));
  assert.deepEqual(cache.getState("ai_keys"), { [new URL(fake.url).host]: KEY });
  // a key belongs to its host: moving to another address doesn't take the key along
  [, out] = await post("/api/ai", { provider: "custom", base_url: "https://example.org/v1", model: "m" });
  assert.equal(out.has_key, false);
  [, out] = await post("/api/ai", { provider: "openrouter" });
  assert.deepEqual([out.base_url, out.model, out.ready], ["https://openrouter.ai/api/v1", "openrouter/free", false]);
  // back at the first address the key is there again, until it's forgotten
  [, out] = await setUp(fake, { key: null });
  assert.equal(out.has_key, true);
  [, out] = await setUp(fake, { key: null, forget_key: true });
  assert.equal(out.has_key, false);
  assert.deepEqual(cache.getState("ai_keys"), {});
  assert.ok(!answers.join().includes(KEY));
});

test("mistakes in the settings change nothing", async () => {
  const { cache, post, setUp } = await aiApp();
  await setUp(fake);
  const before = [cache.getState("ai_config"), cache.getState("ai_keys")];
  const wrong = [
    { provider: "claude-code" }, { provider: "constructor" }, { provider: 7 }, {},
    { provider: "custom", base_url: "http://example.org/v1", model: "m" }, // plain http only on this computer
    { provider: "custom", base_url: "http://localhost.example.org/v1", model: "m" },
    { provider: "custom", base_url: "http://localhost@example.org/v1", model: "m" },
    { provider: "custom", base_url: "https://user:pass@example.org/v1", model: "m" },
    { provider: "custom", base_url: "https:/example.org", model: "m" }, { provider: "custom", base_url: "", model: "m" },
    { provider: "custom", base_url: "ftp://example.org", model: "m" }, { provider: "custom", base_url: "javascript:x", model: "m" },
    { provider: "openrouter", model: "a model" }, { provider: "openai", model: " " }, { provider: "openai" },
    { provider: "openrouter", key: "two words" }, { provider: "openrouter", key: "x".repeat(501) }, { provider: "openrouter", key: "nyckelå" },
  ];
  for (const body of wrong) assert.equal((await post("/api/ai", body))[0], 400, JSON.stringify(body));
  assert.equal((await post("/api/ai", null))[0], 400);
  assert.deepEqual([cache.getState("ai_config"), cache.getState("ai_keys")], before);
  assert.equal(ai.checkBaseUrl(" http://127.0.0.1:1234/v1// "), "http://127.0.0.1:1234/v1");
});

test("ranking", async () => {
  const { app, cache, post, setUp, answers } = await aiApp();
  await setUp(fake);
  const [, ids] = ai.buildPrompt(cache.task(TASK), "", await app.aiCandidates(cache.task(TASK)));
  assert.ok(ids.size >= 2);
  const last = [...ids.keys()].at(-1);
  fake.reply = "```json\n" + ranking([last, 9, "The lab instructions."], ["c99", 10, "made up"], ["c1", 1]) + "\n```";
  let [status, out] = await post("/api/rank", { task_id: TASK });
  assert.deepEqual([status, out.needs_agreement], [409, true], "asks before the first use");
  assert.ok(out.note.includes("stays on this computer"));
  assert.deepEqual(fake.requests, []);
  [status, out] = await post("/api/rank", { task_id: TASK, agree: true });
  assert.equal(status, 200);
  assert.equal(out.material.main[0].ai_reason, "The lab instructions.");
  assert.equal(out.material.main.length, 1, "the made-up id is ignored");
  assert.deepEqual([out.model, out.cached], ["small/model:free", false]);
  const [r] = fake.requests;
  assert.deepEqual([r.method, r.path, r.headers.authorization], ["POST", "/v1/chat/completions", `Bearer ${KEY}`]);
  assert.deepEqual(Object.keys(r.body), ["model", "temperature", "max_tokens", "messages"]);
  assert.deepEqual([r.body.model, r.body.temperature, r.body.max_tokens], ["small/model:free", 0, 4000]);
  assert.deepEqual(r.body.messages.map((m) => m.role), ["system", "user"]);
  assert.ok(r.body.messages[1].content.includes("Hand-in 1"));
  assert.deepEqual([r.headers["x-title"], r.headers.accept, r.headers["content-type"], r.headers.cookie],
    ["Canvas study app", "application/json", "application/json", undefined]);
  // the same question again: the saved answer, no new request
  [status, out] = await post("/api/rank", { task_id: TASK });
  assert.deepEqual([status, out.cached, fake.requests.length], [200, true, 1]);
  // failures: a plain message, never the key
  Object.assign(fake, { status: 429, error: `Rate limit for key ${KEY}` });
  [status, out] = await post("/api/rank", { task_id: TASK, fresh: true });
  assert.equal(status, 502);
  assert.match(out.error, /too many requests.*\[key\]/);
  fake.reply = "Sorry, I can't help with that.";
  [status, out] = await post("/api/rank", { task_id: TASK, fresh: true });
  assert.equal(status, 502);
  assert.match(out.error, /couldn't be read/);
  assert.ok(!answers.join().includes(KEY));
});

test("the test button and the model list", async () => {
  const { get, post, setUp } = await aiApp();
  await setUp(fake);
  fake.reply = '{"ok": true}';
  let [status, out] = await post("/api/ai/test", {});
  assert.deepEqual([status, out.model], [200, "small/model:free"]);
  [status, out] = await get(`/api/ai/models?provider=custom&base_url=${encodeURIComponent(fake.url)}`);
  assert.deepEqual(out.models, [{ id: "small/model:free", free: true }, { id: "big/paid", free: false }],
    "free first; models that don't write text are left out");
  [status, out] = await get("/api/ai/models?provider=off");
  assert.equal(status, 502);
  [status, out] = await get("/api/ai/models?provider=toString&base_url=https://x.example");
  assert.equal(status, 502);
});

test("a key is only sent to its own host", async () => {
  const { get, setUp } = await aiApp();
  await setUp(fake);
  const other = await startFakeAI();
  try {
    await get(`/api/ai/models?provider=custom&base_url=${encodeURIComponent(other.url)}`);
    assert.equal(other.requests.length, 1);
    assert.ok(!JSON.stringify(other.requests).includes(KEY));
    // nor by a redirect
    Object.assign(fake, { trouble: "redirect", elsewhere: `${other.url}/models` });
    const [status, out] = await get(`/api/ai/models?provider=custom&base_url=${encodeURIComponent(fake.url)}`);
    assert.equal(status, 502);
    assert.match(out.error, /another address/);
    assert.equal(other.requests.length, 1);
  } finally {
    await other.close();
  }
});

test("Anthropic", async () => {
  const { get, post } = await aiApp();
  const root = fake.url.slice(0, -3); // the fake's address without /v1
  const save = (more) => post("/api/ai", { provider: "anthropic", base_url: root, ...more });
  let [status, out] = await save({ key: KEY });
  assert.deepEqual([status, out.model, out.ready], [200, "claude-haiku-5-5", true]);
  fake.reply = '{"ok": true}';
  [status, out] = await post("/api/ai/test", {});
  assert.deepEqual([status, out.model], [200, "claude-haiku-5-5"]);
  let r = fake.requests.at(-1);
  assert.deepEqual(r.body.output_config, { effort: "low" });
  assert.ok(!("fallbacks" in r.body), "the default model doesn't take them");
  assert.ok(!("anthropic-beta" in r.headers));
  // a model that takes refusal fallbacks
  await save({ model: "claude-opus-5-5" });
  [status, out] = await post("/api/ai/test", {});
  assert.deepEqual([status, out.model], [200, "claude-opus-5-5"]);
  r = fake.requests.at(-1);
  assert.deepEqual([r.path, r.headers["x-api-key"], r.headers["anthropic-version"]], ["/v1/messages", KEY, "2026-10-21"]);
  assert.equal(r.headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.ok(!("authorization" in r.headers));
  assert.equal(r.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
  assert.deepEqual([r.body.fallbacks, r.body.output_config, r.body.system],
    ["default", { effort: "low" }, "Answer with JSON only."]);
  assert.ok(!("temperature" in r.body), "this API version rejects it");
  // an older model without effort: asked again without it
  await save({ model: "claude-haiku-4-5" });
  Object.assign(fake, { status: 400, error: "effort is not supported on this model" });
  assert.equal((await post("/api/ai/test", {}))[0], 200);
  assert.ok(!("output_config" in fake.requests.at(-1).body));
  assert.ok(!("fallbacks" in fake.requests.at(-1).body));
  fake.stopReason = "refusal";
  [status, out] = await post("/api/ai/test", {});
  assert.equal(status, 502);
  assert.match(out.error, /declined/);
  Object.assign(fake, { stopReason: "end_turn", status: 400, error: "Your credit balance is too low" });
  assert.match((await post("/api/ai/test", {}))[1].error, /no credit left/);
  [, out] = await get(`/api/ai/models?provider=anthropic&base_url=${encodeURIComponent(root)}`);
  assert.deepEqual(out.models, [{ id: "claude-opus-5-5", free: false }]);
});

test("requests never carry the browser's own logins", async () => {
  const real = globalThis.fetch;
  let seen;
  globalThis.fetch = function (url, options) {
    assert.equal(this, globalThis, "browsers refuse fetch called on another object");
    seen = options;
    return real(url, options);
  };
  try {
    await ai.makeClient("custom", fake.url, "m").models();
  } finally {
    globalThis.fetch = real;
  }
  assert.deepEqual([seen.credentials, seen.redirect, seen.referrerPolicy], ["omit", "manual", "no-referrer"]);
});

test("parse and merge", () => {
  const ids = new Map([["c1", { type: "file", id: 1, name: "a", score: 100, reasons: [] }],
    ["c2", { type: "page", url: "b", name: "b", score: 12, reasons: [], excerpt: "e", modules: [], folder: "f", contains: "z" }],
    ["c3", { type: "page", url: "c", name: "c", score: 11, reasons: [] }]]);
  const [ranked, whole] = ai.parseRanking('[{"id": "c2", "score": "8", "reason": "  the   PM "}, {"id": "c3", "score": 2}]', ids);
  assert.deepEqual([ranked, whole], [[["c2", 8, "the PM"], ["c3", 2, ""]], true]);
  const merged = ai.merge(ids, ranked, MAIN);
  assert.deepEqual(merged.main, [{ type: "page", url: "b", name: "b", score: 12, reasons: [], ai_score: 8, ai_reason: "the PM" }]);
  assert.deepEqual(merged.maybe.map((c) => c.name), ["a"], "a sure rule hit stays; a low one goes");
  assert.throws(() => ai.parseRanking("no json here", ids), AIError);
});

test("the AI sees a file's folder", () => {
  const [prompt] = ai.buildPrompt({ name: "Lab 2" }, "", [{ type: "file", name: "x.zip", folder: "02 Lab", reasons: [], score: 15 }]);
  assert.ok(prompt.includes("folder: 02 Lab"));
});

// ---------- AIReviewTests ----------
test("saving the settings keeps the courses and file reading", async () => {
  const { cache, post, setUp, turn, readFiles } = await aiApp();
  await setUp(fake);
  await turn(true);
  await readFiles(true);
  await post("/api/ai/course/run", { course_id: 1, agree: true });
  const kept = cache.getState("ai_config").course_agreed;
  assert.equal(kept.length, 1);
  await setUp(fake);
  await ai.agree(cache);
  await post("/api/ai", { provider: "off" });
  assert.ok(ai.readsFiles(cache, 1));
  assert.deepEqual(cache.getState("ai_config").course_agreed, kept);
});

test("changes to the settings at the same time don't undo each other", async () => {
  const { cache, setUp, turn, readFiles } = await aiApp();
  await setUp(fake);
  await turn(true);
  await Promise.all([ai.agree(cache), turn(false), setUp(fake, { model: "other" }), turn(true, 3), readFiles(true, 3)]);
  const cfg = cache.getState("ai_config");
  assert.deepEqual([cfg.courses, cfg.model, cfg.agreed.length], [[3], "other", 1]);
});

test("each provider has its own saved answers", async () => {
  const cache = await emptyCache();
  const seen = [];
  for (const provider of ["custom", "openai", "custom"]) {
    await ai.saveConfig(cache, provider, { baseUrl: "https://ai.example/v1", model: "m", key: "k" });
    await ai.agree(cache);
    const ranker = new ai.Ranker(cache);
    ranker.client = () => ({ chat: async () => [ranking(["c1", 9]), provider] });
    const rows = [{ type: "file", id: 1, name: "a.pdf", score: 30, reasons: [] }];
    const [, info] = await ranker.rank({ name: "T" }, "", rows, MAIN);
    seen.push([info.model, info.cached]);
  }
  assert.deepEqual(seen, [["custom", false], ["openai", false], ["custom", true]]);
});

test("reading answers", () => {
  const ids = new Map([["c1", {}], ["c2", {}]]);
  const one = '{"id": "c1", "score": 9, "reason": "see [1] {x}"}', c1 = ["c1", 9, "see [1] {x}"];
  for (const [text, want] of [
    ['{"ranking": []}', [[], true]], // nothing fits: an answer, not an error
    ["[]", [[], true]],
    [`[${one}]`, [[c1], true]], // a bare list with one row
    [`Here [as asked]:\n\`\`\`json\n{"ranking": [${one}]}\n\`\`\`\nDone {ok}.`, [[c1], true]],
    [`{"ranking": [${one}, {"id": "c2", "sco`, [[c1], false]], // cut off: the complete rows are used
  ]) assert.deepEqual(ai.parseRanking(text, ids), want, text);
  for (const text of ["no json", '{"ok": true}', "see [1]", '{"ranking": [{"id": "c9", "score": 9}]}', "", null]) {
    assert.throws(() => ai.parseRanking(text, ids), AIError, String(text));
  }
  const start = Date.now(); // answers made to be slow to read
  for (const text of ["[".repeat(300_000), '{"a":'.repeat(100_000), '["'.repeat(100_000)]) {
    assert.throws(() => ai.parseRanking(text, ids), AIError);
  }
  assert.ok(Date.now() - start < 5_000);
});

test("nothing fits is shown as an answer", async () => {
  const { post, setUp } = await aiApp();
  await setUp(fake);
  fake.reply = '{"ranking": []}';
  const [status, out] = await post("/api/rank", { task_id: TASK, agree: true });
  assert.deepEqual([status, out.material.main], [200, []]);
});

test("cut-off answers are not saved", async () => {
  const { post, setUp } = await aiApp();
  await setUp(fake);
  fake.reply = '{"ranking": [{"id": "c1", "score": 9, "reason": "x"}, {"id": "c2", "sc';
  for (let i = 0; i < 2; i++) {
    const [status, out] = await post("/api/rank", { task_id: TASK, agree: true });
    assert.deepEqual([status, out.cached, out.material.main.length], [200, false, 1]);
  }
});

test("models that refuse settings", async () => {
  const { post, setUp } = await aiApp();
  await setUp(fake);
  fake.reply = '{"ok": true}';
  fake.refuse = { max_tokens: "Use 'max_completion_tokens' instead.", temperature: "Only the default is supported." };
  assert.equal((await post("/api/ai/test", {}))[0], 200);
  const { body } = fake.requests.at(-1);
  assert.ok(!("temperature" in body) && !("max_tokens" in body));
  assert.equal(body.max_completion_tokens, 8000);
  assert.equal(fake.requests.length, 3);
  fake.refuse = { model: "No such model." }; // any other refusal: the message, and no endless asking
  assert.equal((await post("/api/ai/test", {}))[0], 502);
  assert.equal(fake.requests.length, 4);
});

test("no answer, half an answer, a late answer", async () => {
  const { post, setUp, answers } = await aiApp();
  await setUp(fake);
  const said = async () => {
    const [status, out] = await post("/api/ai/test", {});
    assert.equal(status, 502);
    return out.error;
  };
  fake.trouble = "drop";
  const dropped = await said();
  assert.match(dropped, /closed the connection/);
  assert.match(dropped, /OLLAMA_ORIGINS/, "a local service may refuse browser extensions");
  fake.trouble = "cut";
  assert.match(await said(), /closed the connection before it had answered\. Try again/);
  fake.trouble = "html";
  assert.match(await said(), /isn't JSON/);
  fake.trouble = "stall"; // the time limit goes on while the answer comes in
  await assert.rejects(ai.makeClient("custom", fake.url, "m", KEY, 0.3).chat("s", "u"), /didn't answer within 0.3 seconds/);
  fake.trouble = null;
  Object.assign(fake, { status: 403, error: "" });
  assert.match(await said(), /refused the request.*OLLAMA_ORIGINS/);
  Object.assign(fake, { status: 401, error: `bad key ${KEY}` });
  assert.match(await said(), /didn't accept the key/);
  // nobody there
  const gone = http.createServer();
  await new Promise((ready) => gone.listen(0, "127.0.0.1", ready));
  const { port } = gone.address();
  await new Promise((done) => gone.close(done));
  await setUp({ url: `http://127.0.0.1:${port}/v1` });
  assert.match(await said(), /Couldn't reach 127\.0\.0\.1.*Is it running\?/);
  assert.ok(!answers.join().includes(KEY));
});

test("nothing is written to the console", async (t) => {
  const { post, setUp } = await aiApp();
  const seen = ["log", "info", "warn", "error", "debug"].map((name) => t.mock.method(console, name, () => {}));
  await setUp(fake);
  Object.assign(fake, { status: 500, error: `oops ${KEY}` });
  await post("/api/ai/test", {});
  fake.trouble = "drop";
  await post("/api/ai/test", {});
  assert.equal(seen.reduce((n, m) => n + m.mock.callCount(), 0), 0);
});

test("ranking uses the links the AI found", async () => {
  const { app, cache, get, post, setUp, turn } = await aiApp((d) => {
    for (const id of [9001, 9002]) d.files.push({ ...d.files[0], id, name: `Zebra ${id}.bin`, folder: "" });
  });
  await setUp(fake);
  const material = async () => (await get(`/api/task?id=${TASK}`))[1].material;
  await cache.saveAiLinks(1, [[TASK, 9001, 9, "The data for it"], [TASK, 9002, 6, "Maybe the template"]], "m");
  assert.deepEqual((await material()).ai, [], "only on a course the AI works on");
  await turn(true);
  const m = await material();
  assert.ok(m.main.some((c) => c.id === 9001), "a sure match is in the main list");
  assert.deepEqual(m.ai.map((c) => c.id), [9002], "an unsure one stays under Maybe related");
  // both take part in the ranking, and are never lost by it
  const [prompt, ids] = ai.buildPrompt(cache.task(TASK), "", await app.aiCandidates(cache.task(TASK)));
  assert.ok(prompt.includes("linked it to this task: The data for it"));
  const [cid] = [...ids].find(([, c]) => c.id === 9002);
  fake.reply = ranking([cid, 10, "Best"]);
  const [status, out] = await post("/api/rank", { task_id: TASK, agree: true });
  assert.equal(status, 200);
  assert.deepEqual(out.material.main.map((c) => c.id), [9002]);
  assert.ok(out.material.maybe.some((c) => c.id === 9001));
});

// ---------- new: what can happen while it waits ----------
test("one ranking at a time, and file texts only while they're allowed", async () => {
  const { cache, setUp, turn, readFiles } = await aiApp();
  await setUp(fake);
  await ai.agree(cache);
  const ranker = new ai.Ranker(cache);
  const cands = [{ type: "file", id: 1, name: "a.pdf", score: 30, reasons: [], excerpt: "INSIDE" },
    { type: "page", url: "p", name: "p", score: 30, reasons: [], excerpt: "PAGE" }];
  let answer;
  const prompts = [];
  ranker.client = () => ({ chat: (system, prompt) => {
    prompts.push(prompt);
    return new Promise((resolve) => { answer = () => resolve([ranking(["c1", 9]), "m"]); });
  } });
  const task = { name: "T", course_id: 1 };
  const first = ranker.rank(task, "", cands, MAIN);
  await assert.rejects(ranker.rank(task, "", cands, MAIN), /still running/);
  answer();
  await first;
  assert.ok(prompts[0].includes("PAGE") && !prompts[0].includes("INSIDE"));
  await turn(true);
  await readFiles(true);
  const second = ranker.rank(task, "", cands, MAIN);
  answer();
  await second;
  assert.ok(prompts[1].includes("INSIDE"));
  // another service than the one the user agreed to
  await setUp({ url: "https://elsewhere.example/v1" });
  await assert.rejects(ranker.rank(task, "", cands, MAIN), /changed just now/);
  assert.equal(prompts.length, 2);
});

test("sha256", () => {
  for (const text of ["", "abc", "å∂ƒ😀", ..."x".repeat(130).split("").map((_, i) => "x".repeat(i)), "y".repeat(100_000)]) {
    assert.equal(ai.sha256(text), createHash("sha256").update(text).digest("hex"));
  }
});

// ---------- the same as Python ----------
test("prompts, notes and constants are Python's", { skip: noPython }, async () => {
  const random = seeded(1), pick = (list) => list[Math.floor(random() * list.length)];
  const words = ["Lab 2", "Föreläsning", "a|b", "x\ny", "tab\tx", "😀 pdf", " space ", "\u00a0nbsp", "very ".repeat(50)];
  const some = () => Array.from({ length: Math.floor(random() * 4) }, () => pick(words));
  const jobs = Array.from({ length: 60 }, (_, i) => [
    { name: pick(words), kind: pick([null, "", "quiz"]) }, pick(["", null, "a\n b ", "😀å ".repeat(1000), "x".repeat(2500), "x".repeat(2501)]),
    Array.from({ length: i }, (_x, n) => ({ type: pick(["file", "page"]), id: n, url: `p${n}`, name: pick(words), modules: some(),
      folder: pick(["", "f\n1"]), contains: pick(["", "z"]), reasons: some(), ai_link: pick(["", "why\nnot"]), excerpt: pick(["", "some text"]) }))]);
  const urls = ["", "https://api.example.org:8080/v1", "http://localhost:1/v1"];
  const theirs = python(`
import ai
out = {"prompts": [], "system": ai.SYSTEM, "notes": [ai.privacy_note("custom", u) for u in data["urls"]]}
for task, desc, cands in data["jobs"]:
    p, ids = ai.build_prompt(task, desc, cands)
    out["prompts"].append([p, [[k, c["id"]] for k, c in ids.items()]])
out["providers"] = {k: v for k, v in ai.PROVIDERS.items() if v.get("kind") != "cli"}
`, { jobs, urls });
  assert.deepEqual(jobs.map((j) => ai.buildPrompt(...j)).map(([p, ids]) => [p, [...ids].map(([k, c]) => [k, c.id])]), theirs.prompts);
  assert.equal(ai.SYSTEM, theirs.system);
  const cache = await emptyCache();
  for (const [i, url] of urls.entries()) {
    await cache.setState("ai_config", { provider: "custom", base_url: url, model: "m" });
    assert.equal(ai.publicSettings(cache).note, theirs.notes[i].replace("Canvas token", "Canvas login"));
  }
  const { anthropic: mine, ...others } = ai.PROVIDERS, { anthropic, ...theirOthers } = theirs.providers;
  assert.deepEqual(others, theirOthers);
  assert.deepEqual({ ...mine, note: "" }, { ...anthropic, note: "" }, "its note doesn't mention Claude Code here");
});

/** Answers as AIs give them, damaged in many ways. */
function answers(count) {
  const random = seeded(2), pick = (list) => list[Math.floor(random() * list.length)];
  const value = (depth = 0) => {
    const kind = Math.floor(random() * (depth > 3 ? 5 : 7));
    if (kind < 2) return pick(["c1", " c2 ", "c3", "t1", "f2", "see [1] {x}", 'say "hi"', "\\", "å 😀", "\n", "required", ""]);
    if (kind === 2) return pick([0, 1, 7, 9.5, -3, 12, 1e3]);
    if (kind === 3) return pick(["8", " 7.5 ", "8/10", "1e1", ".5", "9.", "high", "-2", "+3"]);
    if (kind === 4) return pick([true, false, null]);
    if (kind === 5) return Array.from({ length: Math.floor(random() * 3) }, () => value(depth + 1));
    return row(depth + 1);
  };
  const often = { id: ["c1", " c2 ", "c3"], score: [8, "8", 3.5, " 7.5 ", "8/10"], reason: ["why  so", "", null, "x".repeat(300)] };
  const row = (depth = 1) => Object.fromEntries(["id", "score", "reason", "task", "file", "ranking", "links"]
    .filter((k) => random() < (often[k] ? 0.9 : 0.2))
    .map((k) => [k, k === "reason" || (often[k] && random() < 0.8) ? pick(often[k]) : value(depth)]));
  return Array.from({ length: count }, () => {
    const rows = Array.from({ length: Math.floor(random() * 5) }, () => row());
    let text = JSON.stringify(pick([rows, { ranking: rows }, { note: "x", results: rows }, { links: rows, candidates: rows }, row()]),
                              null, pick([0, 2]));
    if (random() < 0.4) text = text.slice(0, Math.floor(random() * text.length));
    if (random() < 0.3) { // a character changed
      const at = Math.floor(random() * text.length);
      text = text.slice(0, at) + pick(["", "}", "]", "{", '"', "[", ",", "\n"]) + text.slice(at + 1);
    }
    return pick(["", "Here [as asked]:\n", "```json\n", "{ok} ", '"']) + text + pick(["", "\n```", " Done {x}.", "]"]);
  });
}

test("answers are read as Python reads them", { skip: noPython }, () => {
  const texts = answers(6000), ids = ["c1", "c2", "c3"];
  const theirs = python(`
import ai
def attempt(f):
    try: return f()
    except ai.AIError as e: return str(e)
out = [[attempt(lambda: ai.read_rows(t, ("ranking", "results", "candidates"), "id")),
        attempt(lambda: ai.parse_ranking(t, dict.fromkeys(data["ids"])))] for t in data["texts"]]
`, { texts, ids });
  const attempt = (f) => {
    try { return f(); } catch (e) { if (e instanceof AIError) return e.message; throw e; }
  };
  const known = new Map(ids.map((id) => [id, null]));
  let read = 0;
  texts.forEach((text, i) => {
    const mine = [attempt(() => ai.readRows(text, ["ranking", "results", "candidates"], "id")), attempt(() => ai.parseRanking(text, known))];
    if (Array.isArray(mine[1]) && mine[1][0].length) read++;
    assert.deepEqual(mine, theirs[i], text);
  });
  assert.ok(read > 500, `only ${read} had rows`);
});

test("merging is Python's", { skip: noPython }, () => {
  const random = seeded(3), jobs = Array.from({ length: 200 }, () => {
    const cands = Array.from({ length: Math.floor(random() * 40) }, (_, i) => ({ type: "file", id: i, name: `n${i}`, reasons: [],
      score: Math.floor(random() * 50), ...(random() < 0.1 ? { ai_link: "x" } : {}), modules: ["m"] }));
    const rated = cands.flatMap((c, i) => (random() < 0.7 ? [[`c${i + 1}`, Math.floor(random() * 11), "r"]] : []));
    return [cands, rated];
  });
  const theirs = python(`
import ai, relevance
out = [ai.merge(c, {f"c{n}": x for n, x in enumerate(c, 1)}, [tuple(x) for x in r], relevance.MAIN) for c, r in data]`, jobs);
  const mine = jobs.map(([c, r]) => ai.merge(new Map(c.map((x, i) => [`c${i + 1}`, x])), r, MAIN));
  assert.deepEqual(mine, theirs);
});
