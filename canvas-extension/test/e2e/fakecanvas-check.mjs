// Checks test/fakecanvas.js by itself, and against the Python app: its sample data against test_app.py's, and a whole
// sync by the Python app over HTTP (with the browser cookie) against the same sync with test_app.py's fake Canvas.
//   node test/e2e/fakecanvas-check.mjs        (offline; needs python)
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {fileURLToPath} from "node:url";
import {canvasData, startFakeCanvas, QUIZ_TOKEN} from "../fakecanvas.js";

const APP = fileURLToPath(new URL("../../../canvas-app", import.meta.url));
let passed = 0;
const failed = [];
async function check(name, run) {
  try { await run(); passed++; console.log("ok   "
    + name); } catch (e) { failed.push(name); console.log(`FAIL ${name}\n${e.message}`); }
}

function python(code, input) {
  return new Promise((done, bad) => {
    const p = spawn("python", ["-c", code, APP], {env: {...process.env, PYTHONDONTWRITEBYTECODE: "1",
      PYTHONIOENCODING: "utf-8"}});
    let out = "", err = "";
    p.stdout.on("data", (d) => out += d);
    p.stderr.on("data", (d) => err += d);
    p.on("error", bad).on("exit", (n) => n ? bad(new Error(err.slice(-3000))) : done(JSON.parse(out)));
    p.stdin.end(JSON.stringify(input ?? null));
  });
}

const START = `
import sys, json, tempfile
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import test_app as t
from cache import Cache
from sync import Syncer
`;

/** A tiny browser: keeps cookies per host name (ports don't matter), adds the csrf header, follows nothing. */
function browser() {
  const jar = {};
  return async (address, {method = "GET", headers = {}, body, csrf = true, cookies = true} = {}) => {
    const mine = jar[new URL(address).hostname] ||= {};
    const h = {...headers};
    if (cookies && Object.keys(mine).length) h.Cookie = Object.entries(mine).map(([k, v]) => `${k}=${v}`).join("; ");
    if (method !== "GET" && csrf && mine._csrf_token) h["X-CSRF-Token"] = decodeURIComponent(mine._csrf_token);
    const r = await fetch(address, {method, headers: h, body, redirect: "manual"});
    for (const c of r.headers.getSetCookie()) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
      if (v) mine[k] = v; else delete mine[k];
    }
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text.replace(/^while\(1\);/, "")); } catch { /* not JSON */ }
    return {status: r.status, headers: r.headers, text, data, jar: mine};
  };
}

await check("sample data equals test_app.py's (dates moved, file sizes and addresses aside)", async () => {
  const theirs = await python(START + `
def plain(v):
    if isinstance(v, Exception): return {"refused": v.status}
    if isinstance(v, bytes): return v.hex()
    if isinstance(v, dict): return {k: plain(x) for k, x in v.items()}
    if isinstance(v, list): return [plain(x) for x in v]
    return v
data = t.FakeQuizCanvas(t.canvas_data()).data
print(json.dumps({"data": plain(data), "questions": plain(t.QUIZ_QUESTIONS), "png": t.PNG.hex()}))`);
  const mine = canvasData("https://canvas.example", Date.UTC(2026, 11, 19, 12));
  assert.equal(mine.files[705].bytes.toString("hex"), theirs.png);
  delete theirs.data.downloads; delete mine.files;
  delete mine["users/self"];  // in SetupTests there, not in canvas_data
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (!v || typeof v !== "object") return v;
    if (v.constructor.name === "Refusal") return {refused: v.status};
    const o = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, strip(x)]));
    if (o.display_name && o.id) { delete o.size; delete o.url; }
    return o;
  };
  assert.deepEqual(strip(mine), strip(theirs.data));
  const fake = await startFakeCanvas();
  await fake.close();
  assert.deepEqual((await import("../fakecanvas.js")).QUIZ_QUESTIONS, theirs.questions);
});

await check("the Python app syncs the same rows over HTTP as from its own fake", async () => {
  const fake = await startFakeCanvas({now: Date.UTC(2026, 11, 19, 12)});
  try {
    const go = browser(), home = await go(fake.url + "/login/fake");
    const cookie = Object.entries(home.jar).map(([k, v]) => `${k}=${v}`).join("; ");
    const out = await python(START + `
a = json.load(sys.stdin)
import settings
sys.path.insert(0, str(Path(sys.argv[1]).parent / "canvas-downloader"))
from canvas_api import Canvas, CanvasError
def run(make, base):
    tmp = tempfile.mkdtemp()
    cache = Cache(Path(tmp) / "c.sqlite3")
    s = Syncer(cache, make, base)
    s.run()
    with cache.connect() as db:
        out = {}
        for n in ("courses tasks submissions modules module_items pages announcements course_info quizzes discussions "
                  "groups links files course_sync").split():
            rows = [dict(r) for r in db.execute(f"select * from {n}")]
            for r in rows:
                for k in ("fetched_at", "results_at", "synced_at", "seconds", "size", "duration"): r.pop(k, None)
                if n == "courses": r.pop("raw", None)
            out[n] = sorted(json.dumps(r, sort_keys=True, default=str).replace(base, "BASE") for r in rows)
    return out
real = run(lambda: Canvas(a["url"], cookie=a["cookie"]), a["url"])
own = run(lambda: t.FakeQuizCanvas(t.canvas_data()), t.BASE)
diff = {n: len(set(real[n]) ^ set(own[n])) for n in own}
api = Canvas(a["url"], cookie=a["cookie"])
api_url = api.get("courses/1/files/701")["url"]
data, total = api.read_range(api_url, -100, 100)
tmp = Path(tempfile.mkdtemp()) / "x.pdf"
api.download(api_url, str(tmp))
try: api.send("DELETE", "groups/71/memberships/self"); refused = None
except CanvasError as e: refused = e.status
print(json.dumps({"rows": {n: len(real[n]) for n in own}, "diff": diff, "range": [len(data), total],
                  "size": tmp.stat().st_size, "tail": tmp.read_bytes()[-100:] == data, "refused": refused,
                  "example": [x for n in own for x in sorted(set(real[n]) ^ set(own[n]))][:4]}))`, {url: fake.url,
                    cookie});
    const total = Object.values(out.rows).reduce((a, b) => a + b);
    console.log(`     ${total} rows in ${Object.keys(out.rows).length} tables: ${JSON.stringify(out.diff)}`);
    assert.ok(total > 40);
    assert.ok(Object.values(out.diff).every((n) => n === 0), out.example.join("\n"));
    const size = fake.state.data.files[701].bytes.length;
    assert.deepEqual([out.range, out.size, out.tail], [[100, size], size, true]);
    assert.equal(out.refused, 422, "a change without the csrf header");
    assert.deepEqual(fake.state.leaks, []);
  } finally { await fake.close(); }
});

const fake = await startFakeCanvas({extras: true}), {state, url} = fake, go = browser();
const api = (path, opts) => go(`${url}/api/v1/${path}`, opts);
const form = (o) => ({method: "POST", body: new URLSearchParams(o)});

await check("signed out, signed in, logged out", async () => {
  let r = await api("courses");
  assert.equal(r.status, 401);
  assert.equal(r.text, '{"status":"unauthenticated","errors":[{"message":"user authorization required"}]}');
  await go(url + "/login/fake");
  r = await api("courses");
  assert.equal(r.status, 200);
  assert.ok(r.text.startsWith("while(1);["));
  state.logout();
  assert.equal((await api("courses")).status, 401);
  state.signedOut = "login";
  assert.equal((await api("courses")).headers.get("location"), url + "/login/canvas");
  state.signedOut = "sso";
  assert.equal((await api("courses")).headers.get("location"), fake.filesUrl + "/sso/login");
  state.signedOut = "401";
  await go(url + "/login/fake");
});
await check("paging: 10 at a time, per_page and page honoured", async () => {
  state.data["courses/4/pages"] = Array.from({length: 23}, (_, i) => ({url: "p" + i, title: "P" + i}));
  let next = `${url}/api/v1/courses/4/pages?sort=title`;
  const sizes = [];
  while (next) {
    const r = await go(next);
    sizes.push(r.data.length);
    next = /<([^>]+)>; rel="next"/.exec(r.headers.get("link"))?.[1];
  }
  assert.deepEqual(sizes, [10, 10, 3]);
  assert.equal((await api("courses/4/pages?per_page=100")).data.length, 23);
  assert.equal((await api("courses/4/pages?per_page=5&page=5")).data.length, 3);
});
await check("changes need the csrf header; joining and leaving a group", async () => {
  assert.equal((await api("groups/72/memberships", {...form({user_id: "self"}), csrf: false})).status, 422);
  assert.equal((await api("groups/72/memberships", form({user_id: "self"}))).status, 200);
  assert.deepEqual((await api("users/self/groups")).data.map((g) => g.id), [71, 72]);
  assert.equal((await api("groups/72/memberships/self", {method: "DELETE"})).status, 200);
  assert.deepEqual((await api("users/self/groups")).data.map((g) => g.id), [71]);
  assert.equal((await api("groups/73x/memberships", form({}))).status, 404);
});
await check("a quiz: start, answer, turn in", async () => {
  const at = "courses/1/quizzes/41/submissions", post = (b) => ({method: "POST", body: JSON.stringify(b),
    headers: {"Content-Type": "application/json"}});
  const sub = (await api(at, form({}))).data.quiz_submissions[0];
  assert.deepEqual([sub.id, sub.attempt, sub.validation_token], [900, 3, QUIZ_TOKEN]);
  assert.equal((await api(at, form({}))).status, 409);
  const answer = {attempt: 3, validation_token: QUIZ_TOKEN, quiz_questions: [{id: 1, answer: 11}]};
  assert.equal((await api("quiz_submissions/900/questions", post({...answer, validation_token: "x"}))).status, 403);
  assert.equal((await api("quiz_submissions/900/questions", post(answer))).status, 200);
  assert.equal((await api("quiz_submissions/900/questions")).data.quiz_submission_questions[0].answer, 11);
  assert.ok((await api(at + "/900/time")).data.time_left > 1700);
  const done = await api(at + "/900/complete", form({attempt: "3", validation_token: QUIZ_TOKEN}));
  assert.equal(done.data.quiz_submissions[0].score, 3);
  assert.equal((await api("quiz_submissions/900/questions", post(answer))).status, 400);
  const q = (await api("quiz_submissions/900/questions")).data.quiz_submission_questions[0];
  assert.deepEqual([q.answer, q.correct], [null, true]);
});
await check("handing in: ticket, upload, confirm, submit", async () => {
  for (const mode of ["201", "303"]) {
    state.uploadMode = mode;
    const t = (await api("courses/4/assignments/401/submissions/self/files", form({name: "r.pdf", size: "3"}))).data;
    const body = new FormData();
    for (const [k, v] of Object.entries(t.upload_params)) body.set(k, v);
    body.set("file", new Blob(["abc"], {type: "application/pdf"}), "r.pdf");
    const up = await go(t.upload_url, {method: "POST", body, csrf: false});
    assert.equal(up.status, +mode);
    assert.ok(up.headers.get("location").startsWith(url + "/api/v1/files/"));
    const id = (await go(up.headers.get("location"))).data?.id ?? up.data?.id;
    const last = state.uploads.at(-1);
    assert.deepEqual([last.id, last.bytes.toString(), last.filename, last.credentials], [id, "abc", "r.pdf", false]);
    const done = await api("courses/4/assignments/401/submissions",
      form({"submission[submission_type]": "online_upload",
      "submission[file_ids][]": String(id)}));
    assert.equal(done.status, 201);
  }
  assert.equal((await api("courses/4/assignments/401?include[]=submission")).data.submission.attempt, 2);
  assert.equal((await api("courses/4/assignments/401/submissions", form({"submission[submission_type]": "online_upload",
    "submission[file_ids][]": "12345"}))).status, 400);
});
await check("files: redirect to the other host, ranges, a verifier in place of a login, locked files", async () => {
  const meta = (await api("courses/4/files/714")).data, r = await go(meta.url);
  assert.equal(r.status, 302);
  const at = r.headers.get("location");
  assert.ok(at.startsWith(fake.filesUrl));
  const part = await go(at, {headers: {Range: "bytes=-22"}});
  assert.equal(part.headers.get("content-range"), `bytes ${meta.size - 22}-${meta.size - 1}/${meta.size}`);
  assert.equal(part.headers.get("access-control-allow-origin"), null);
  assert.ok(part.text.startsWith("PK\x05\x06"));
  assert.equal((await go(at, {headers: {Range: "bytes=0-3"}})).text, "PK\x03\x04");
  assert.equal((await go(at, {headers: {Cookie: "_normandy_session=x"}})).status, 400);
  assert.equal(state.leaks.length, 1);
  assert.equal((await go(meta.url, {cookies: false})).status, 302);
  assert.ok((await go(meta.url.replace(/verifier=.*/, "verifier=no"),
    {cookies: false})).headers.get("location").endsWith("/login/canvas"));
  assert.equal((await go(url + "/files/702/download")).status, 403);
});
await check("failures, delays and new versions on demand", async () => {
  state.fail("courses/1/pages", 500, 2);
  state.fail("courses/1/folders", "rate limit");
  state.fail("courses/1/files", 429);
  assert.deepEqual([(await api("courses/1/pages")).status, (await api("courses/1/pages")).status,
    (await api("courses/1/pages")).status],
    [500, 500, 200]);
  const r = await api("courses/1/folders");
  assert.deepEqual([r.status, /rate limit/i.test(r.text)], [403, true]);
  assert.equal((await api("courses/1/files")).status, 429);
  state.fail("users/self", "drop");
  await assert.rejects(api("users/self"));
  state.fail("users/self", "cut");
  await assert.rejects(api("users/self"));
  state.delay = 60;
  const start = performance.now();
  await api("users/self");
  assert.ok(performance.now() - start > 50);
  state.delay = 0;
  const before = (await api("courses/4/files/715")).data;
  state.updateFile(715, "new text");
  const after = (await api("courses/4/files/715")).data;
  assert.notEqual(before.updated_at, after.updated_at);
  assert.equal(after.size, 8);
});
await fake.close();
console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
