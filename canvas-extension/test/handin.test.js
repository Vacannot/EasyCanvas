// handin.js: handing in. Ported from HandInTests in canvas-app/test_app.py. Left out: test_upload_never_sends_the_token
// (canvas.js's; checked here over HTTP too) and test_file_route (app.js's).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Canvas } from "../extension/backend/canvas.js";
import { CanvasError, HandInError, SignInError } from "../extension/backend/errors.js";
import { HandIn, KEEP_FOR, MAX_FILE, textToHtml } from "../extension/backend/handin.js";
import { BASE, canvasData, FakeApi, signIn } from "./fakeapi.js";
import { startFakeCanvas } from "./fakecanvas.js";
import { differing, noPython, noRealData, python } from "./parity.js";
import { sampleCache } from "./sample.js";

const PATH = "courses/1/assignments/11";
const UPLOAD = "https://uploads.example/bucket/SIGNED-PATH?X-Signature=SECRET";

/** HandInCanvas of test_app.py: plays the three upload steps and the hand-in itself. */
class HandInApi extends FakeApi {
  constructor() {
    super(canvasData());
    this.assignment = this.data[PATH] = { ...this.data["courses/1/assignments"].find((a) => a.id === 11),
      allowed_extensions: ["pdf", "txt"], allowed_attempts: 3, submission_types: ["online_upload", "online_text_entry"],
      submission: { workflow_state: "unsubmitted", attempt: 0 }, due_at: "2099-01-01T00:00:00Z" };
    for (let id = 901; id < 910; id++) this.data[`${BASE}/api/v1/files/${id}/create_success?uuid=u`] = { id,
      display_name: "x" };
  }

  async send(method, path, data = null) {
    this.writes.push([method, path, data]);
    if (path.endsWith("/submissions/self/files")) return { upload_url: UPLOAD,
      upload_params: { key: "k1", Policy: "p" } };
    assert.equal(path, `${PATH}/submissions`);
    const sub = this.assignment.submission;
    Object.assign(sub, { workflow_state: "submitted", submitted_at: "2026-12-19T12:00:00Z", attempt: sub.attempt + 1,
      submission_type: data["submission[submission_type]"] });
    return structuredClone(sub);
  }

  async uploadFile(...args) {
    await super.uploadFile(...args);
    return { status: 303, location: `${BASE}/api/v1/files/${900 + this.uploads.length}/create_success?uuid=u`,
      answer: {} };
  }
}

async function setup(t, api = new HandInApi()) {
  const said = [];
  for (const name of ["log", "info", "warn", "error"]) t.mock.method(console, name, (...args) =>
    said.push(args.join(" ")));
  const cache = await sampleCache();
  await signIn(cache);
  const h = new HandIn(cache, () => api);
  const pick = async (name, body = "%PDF-1 my report", task = 11) =>
    (await h.addFile(task, name, new Blob([body]))).token;
  return { cache, api, h, pick, said };
}
const handedIn = (api) => api.writes.filter((w) => w[1].endsWith("/submissions")).length;
const refused = (message) => ({ name: "HandInError", message });

test("the options come from Canvas now", async (t) => {
  const { api, h } = await setup(t);
  const opt = await h.options(11);
  assert.deepEqual([opt.kinds, opt.extensions, opt.attempts_left, opt.why_not, opt.max_files, opt.max_file],
    [["text", "files"], ["pdf", "txt"], 3, null, 10, 500 * 1024 * 1024]);
  assert.deepEqual(api.calls, [PATH], "asked live, not from the cache");
  Object.assign(api.assignment, { locked_for_user: true,
    lock_explanation: "<p>This assignment was locked Dec 1.</p>" });
  assert.equal((await h.options(11)).why_not, "This assignment was locked Dec 1.");
  await assert.rejects(h.options(999), refused("This task isn't in the app. Sync, then try again."));
});

test("hand in files", async (t) => {
  const { cache, api, h, pick } = await setup(t);
  const token = await pick("Report.pdf");
  assert.match(token, /^[0-9a-f-]{36}$/);
  const r = await h.submit(11, "files", { files: [token], comment: "Thanks!", confirm: true });
  assert.deepEqual(r, { attempt: 1, submitted_at: "2026-12-19T12:00:00Z", late: false, kind: "files",
    files: ["Report.pdf"] });
  const [up] = api.uploads;
  assert.deepEqual([up.url, up.params, up.filename, await up.blob.text(), up.contentType],
    [UPLOAD, { key: "k1", Policy: "p" }, "Report.pdf", "%PDF-1 my report", "application/pdf"]);
  assert.deepEqual(api.writes, [
    ["POST", `${PATH}/submissions/self/files`, { name: "Report.pdf", size: "16", content_type: "application/pdf" }],
    ["POST", `${PATH}/submissions`, { "submission[submission_type]": "online_upload", "submission[file_ids][]": [901],
      "comment[text_comment]": "Thanks!" }]]);
  assert.equal(cache.task(11).status, "submitted", "shown as handed in without a sync");
  await assert.rejects(h.submit(11, "files", { files: [token], confirm: true }), /^HandInError: Pick the files again/,
    "the picked file is gone");
});

test("hand in text and a link", async (t) => {
  const { api, h } = await setup(t);
  await h.submit(11, "text", { text: "Line one\nline <two>\n\nSecond para", confirm: true });
  assert.equal(api.writes.at(-1)[2]["submission[body]"], "<p>Line one<br>line &lt;two&gt;</p><p>Second para</p>");
  await assert.rejects(h.submit(11, "url", { url: "https://example.org/report", confirm: true }),
    refused("This assignment doesn't take that kind of hand-in."));
  api.assignment.submission_types.push("online_url");
  for (const url of ["", null, "example.org", "ftp://example.org/x", "https://", "https:///x", "javascript:alert(1)"]) {
    await assert.rejects(h.submit(11, "url", { url, confirm: true }),
      refused("Give a full link that starts with https:// (or http://)."));
  }
  await h.submit(11, "url", { url: " https://example.org/report ", confirm: true });
  assert.deepEqual(api.writes.at(-1)[2], { "submission[submission_type]": "online_url",
    "submission[url]": "https://example.org/report" });
});

test("refusals send nothing", async (t) => {
  const { api, h, pick } = await setup(t);
  const no = (kind, options, message) => assert.rejects(h.submit(11, kind, { confirm: true, ...options }), message
    ? refused(message) : HandInError);
  const pdf = await pick("Report.pdf");
  for (const confirm of [false, undefined, "yes", 1]) await no("files", { files: [pdf], confirm },
    "Handing in needs your confirmation.");
  for (const kind of ["constructor", null, "online_url"]) await no(kind, {}, "Choose text, a link or files.");
  assert.deepEqual(api.calls, [], "Canvas isn't even asked");
  await no("files", { files: [pdf, await pick("photo.png")] },
    "This assignment only takes .pdf, .txt files: photo.png can't be handed in.");
  await no("files", { files: ["no-such-token"] }, "Pick the files again: some of them aren't here any more.");
  await no("files", { files: [] });
  await no("files", { files: [await pick("other.pdf", "x", 16)] }, "Some of these files were picked for another task.");
  await no("files", { files: await Promise.all(Array.from({ length: 11 }, (_, i) => pick(`${i}.pdf`))) },
    "At most 10 files at a time.");
  for (const text of ["   ", null, 5]) await no("text", { text }, "Write something to hand in.");
  await no("text", { text: "x".repeat(512 * 1024 + 1) },
    "The text is too long for the app. Hand it in on Canvas instead.");
  await no("text", { text: "x", comment: "x".repeat(8 * 1024 + 1) }, "The comment is too long.");
  api.assignment.can_submit = false;
  await no("text", { text: "x" }, "Canvas says you can't hand this in now.");
  api.assignment.submission.attempt = 3;
  await no("text", { text: "late idea" }, "You've used all your attempts.");
  assert.deepEqual([api.writes, api.uploads], [[], []]);
});

test("picked files: names, sizes, a day at most", async (t) => {
  const { h, api, pick } = await setup(t);
  assert.equal((await h.addFile(11, "..\\..\\evil:name?.pdf", new Blob(["x"]))).name, "evil_name_.pdf");
  assert.equal((await h.addFile(11, null, new Blob(["x"]))).name, "file");
  await assert.rejects(h.addFile(11, "a.pdf", new Blob([])), refused("This file is empty."));
  await assert.rejects(h.addFile(11, "a.pdf", { size: MAX_FILE + 1 }),
    refused("This file is too big for the app (over 500 MB). Hand it in on Canvas instead."));
  await assert.rejects(h.addFile(999, "a.pdf", new Blob(["x"])), HandInError);
  await assert.rejects(h.addFile(11, "a.pdf", { size: 3, arrayBuffer: async () => { throw new Error("gone"); } }),
    refused("The file couldn't be read whole. Try again."));
  const removed = await pick("a.pdf");
  h.removeFile(removed);
  h.removeFile("unknown");
  await assert.rejects(h.submit(11, "files", { files: [removed], confirm: true }), /Pick the files again/);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  h._picked.clear();
  const token = await pick("a.pdf");
  t.mock.timers.tick(KEEP_FOR - 1);
  assert.equal(h._picked.size, 1);
  t.mock.timers.tick(1);
  assert.equal(h._picked.size, 0, "forgotten by itself");
  await assert.rejects(h.submit(11, "files", { files: [token], confirm: true }), /Pick the files again/);
  assert.deepEqual(api.writes, []);
});

test("an upload is confirmed only on Canvas itself", async (t) => {
  const { api, h, pick } = await setup(t);
  const token = await pick("Report.pdf");
  for (const location of ["https://evil.example/steal", "http://canvas.example/api/v1/files/1",
    "https://canvas.example.evil.example/x", "nonsense"]) {
    api.uploadFile = async () => ({ status: 301, location, answer: {} });
    await assert.rejects(h.submit(11, "files", { files: [token], confirm: true }),
      refused("Canvas's upload of “Report.pdf” ended somewhere unexpected, so it wasn't confirmed. Nothing was handed in."));
    assert.ok(!api.calls.includes(location));
  }
  assert.equal(handedIn(api), 0);
});

test("problems before the hand-in say that nothing was handed in", async (t) => {
  const { cache, api, h, pick, said } = await setup(t);
  const token = await pick("Report.pdf"), second = await pick("b.pdf");
  const seen = [];
  const fails = async (what) => {
    const e = await h.submit(11, "files", { files: [token, second], confirm: true }).catch((x) => x);
    assert.ok(e instanceof HandInError, what);
    assert.match(e.message, /Nothing was handed in\./, what);
    seen.push(e.message);
  };
  const { uploadFile, send, get } = HandInApi.prototype;
  api.uploadFile = async () => { throw new CanvasError(500, UPLOAD, "SECRET detail"); };
  await fails("the file host refuses");
  api.uploadFile = async () => { throw new CanvasError("network error", UPLOAD); };
  await fails("no answer");
  api.uploadFile = async () => { throw new TypeError(`Failed to fetch ${UPLOAD}`); };
  await fails("something else");
  api.uploadFile = async () => ({ status: 200, location: null, answer: {} });
  await fails("not confirmed");
  let n = 0;
  api.uploadFile = async (...args) => { if (++n === 2) throw new CanvasError(503, UPLOAD);
    return uploadFile.apply(api, args); };
  await fails("the second of two");
  api.uploadFile = uploadFile;
  api.send = async (method, path, data) => { if (path.endsWith("/files")) throw new CanvasError(400, `${BASE}/x`,
    "quota"); return send.call(api, method, path, data); };
  await fails("no upload address");
  api.send = async () => ({});
  await fails("an empty ticket");
  api.send = send;
  api.get = async (path, params) => { if (path.includes("create_success")) throw new CanvasError(404, path);
    return get.call(api, path, params); };
  await fails("confirming fails");
  api.get = async (path, params) => { if (path.includes("create_success")) throw new SignInError("out");
    return get.call(api, path, params); };
  await assert.rejects(h.submit(11, "files", { files: [token], confirm: true }), SignInError);
  api.get = get;
  assert.equal(handedIn(api), 0);
  assert.equal(cache.task(11).status, "todo");
  assert.doesNotMatch([...seen, ...said].join("\n"), /SECRET|SIGNED|uploads\.example|uuid/,
    "the upload's address is never told");
  await h.submit(11, "files", { files: [token, second], confirm: true }); // the files are still here
  assert.equal(handedIn(api), 1);
});

test("the hand-in itself: refused, or not known", async (t) => {
  const { cache, api, h, pick } = await setup(t);
  const token = await pick("Report.pdf"), { send } = HandInApi.prototype;
  let error;
  api.send = async (method, path, data) => { const out = await send.call(api, method, path, data);
    if (path.endsWith("/submissions")) throw error; return out; };
  const submit = () => h.submit(11, "files", { files: [token], confirm: true });
  error = new CanvasError(400, `${BASE}/api/v1/${PATH}/submissions`, "Invalid submission");
  await assert.rejects(submit(), refused("Canvas refused the hand-in (error 400: Invalid submission). Nothing was handed in."));
  const unknown = refused("Canvas didn't give a clear answer, so it's not known whether your work was handed in. Check the task in Canvas before you try again.");
  for (const e of [new CanvasError("network error", "x"), new CanvasError(504, "x"),
    new CanvasError("unexpected answer", "x"), new CanvasError(302, "x"), new SyntaxError("x")]) {
    error = e;
    api.assignment.submission.attempt = 0;
    await assert.rejects(submit(), unknown);
  }
  error = new SignInError("out");
  api.assignment.submission.attempt = 0;
  await assert.rejects(submit(), SignInError);
  assert.equal(handedIn(api), 7, "each sent once");
  assert.equal(cache.task(11).status, "todo");
});

test("after it's handed in, nothing may look as if it wasn't", async (t) => {
  for (const [what, breaks] of Object.entries({
    reading: (api) => { api.data[PATH] = new CanvasError(500, "x"); }, "signed out": (api) =>
      { api.data[PATH] = new SignInError("x"); },
    saving: (api, cache) => { cache.saveHandin = async () => { throw new Error("no room"); }; } })) {
    const { cache, api, h, said } = await setup(t), { send } = HandInApi.prototype;
    api.send = async (...args) => { const out = await send.apply(api, args); breaks(api, cache); return out; };
    const r = await h.submit(11, "text", { text: "PRIVATE", confirm: true });
    assert.deepEqual([r.attempt, r.submitted_at], [1, "2026-12-19T12:00:00Z"], what);
    assert.equal(said.length, 1);
    assert.doesNotMatch(said[0], /PRIVATE/);
    t.mock.restoreAll();
  }
});

test("somebody else is signed in: nothing is uploaded or handed in", async (t) => {
  const { cache, api, h, pick } = await setup(t);
  const token = await pick("Report.pdf"), second = await pick("b.pdf");
  const bo = { id: 99, name: "Bo Ek", short_name: "Bo" }, ada = api.data["users/self"];
  const wrong = { name: "SetupError", message: "You're signed in to Canvas as Bo, but the app holds Ada's courses, so " +
    "nothing was handed in. Sign in to Canvas as Ada, or use Settings → Forget my data first." };
  api.data["users/self"] = bo;
  await assert.rejects(h.submit(11, "text", { text: "mine", confirm: true }), wrong);
  await assert.rejects(h.submit(11, "files", { files: [token], confirm: true }), wrong);
  api.data["users/self"] = new CanvasError("network error", "x");
  await assert.rejects(h.submit(11, "text", { text: "mine", confirm: true }), /no answer\), so nothing was handed in/);
  assert.deepEqual([api.writes, api.uploads], [[], []]);
  // the person changes during the uploads
  api.data["users/self"] = ada;
  const { uploadFile, send } = HandInApi.prototype;
  api.uploadFile = async (...args) => { api.data["users/self"] = bo; return uploadFile.apply(api, args); };
  await assert.rejects(h.submit(11, "files", { files: [token, second], confirm: true }), wrong);
  await assert.rejects(h.submit(11, "files", { files: [token], confirm: true }), wrong);
  assert.deepEqual([api.uploads.length, handedIn(api)], [1, 0]);
  // told when the form opens
  api.assignment.submission.user_id = 99;
  await assert.rejects(h.options(11), wrong);
  // right after it: the other person's submission isn't saved as yours
  api.data["users/self"] = ada;
  api.send = async (...args) => { const out = await send.apply(api, args); api.assignment.submission.user_id = 99; return out; };
  await h.submit(11, "text", { text: "mine", confirm: true });
  assert.equal(cache.task(11).status, "todo");
});

test("never twice at once", async (t) => {
  const { api, h } = await setup(t);
  let go;
  const gate = new Promise((r) => { go = r; }), { send } = HandInApi.prototype;
  api.send = async (...args) => { await gate; return send.apply(api, args); };
  const one = h.submit(11, "text", { text: "one", confirm: true });
  const busy = refused("This task is being handed in already. Wait until that's done.");
  await assert.rejects(h.submit(11, "text", { text: "two", confirm: true }), busy, "right away");
  await new Promise((r) => setTimeout(r, 5));
  await assert.rejects(h.submit(11, "text", { text: "two", confirm: true }), busy, "and while it's sent");
  go();
  await one;
  assert.equal(handedIn(api), 1);
  await h.submit(11, "text", { text: "a new version", confirm: true });
  assert.equal(handedIn(api), 2, "afterwards a new version can be handed in");
});

test("over HTTP: every way an upload is answered, lost answers, signed out", async (t) => {
  const fake = await startFakeCanvas();
  t.after(() => fake.close());
  const cookies = (await fetch(`${fake.url}/login/fake`)).headers.getSetCookie().map((c) => c.split(";")[0]);
  const csrf = decodeURIComponent(cookies.find((c) => c.startsWith("_csrf_token=")).slice(12));
  let lose = null; // the next change to an address that ends like this is done, but its answer never arrives
  const browser = async (url, options = {}) => {
    const answer = await fetch(url, { ...options,
      headers: { ...options.headers, ...(options.credentials === "include" ? { Cookie: cookies.join("; ") } : {}) } });
    if (!lose || options.method !== "POST" || !url.endsWith(lose)) return answer;
    lose = null;
    throw new TypeError(`Failed to fetch ${url}`);
  };
  const api = new Canvas(fake.url, { fetch: browser, csrf: async () => csrf, sleep: async () => {} });
  const { cache, h, pick, said } = await setup(t, api);
  const { state } = fake, seen = [];
  const assignment = state.data["courses/1/assignments"].find((a) => a.id === 11);
  Object.assign(assignment, { submission_types: ["online_upload", "online_text_entry"],
    submission: { workflow_state: "unsubmitted", attempt: 0 } });
  const run = async (work) => { try { const r = await work; seen.push(JSON.stringify(r)); return r;
    } catch (e) { seen.push(`${e.name} ${e.message}`); throw e; } };
  const sent = () => state.changes().filter((c) => c.endsWith("/submissions")).length;
  const files = async (...names) => ({ files: await Promise.all(names.map((n) => pick(n, `bytes of ${n}`))),
    confirm: true });

  for (const [i, mode] of ["201", "303", "301"].entries()) {
    state.uploadMode = mode;
    state.clearLog();
    const r = await run(h.submit(11, "files", await files("Report å.pdf", "b.txt")));
    assert.deepEqual([r.attempt, r.files], [i + 1, ["Report å.pdf", "b.txt"]], mode);
    assert.deepEqual(state.uploads.map((u) => [u.bytes.toString(), u.type, u.credentials]),
                     [["bytes of Report å.pdf", "application/pdf", false], ["bytes of b.txt", "text/plain", false]],
                       mode);
    assert.deepEqual(state.confirms.filter((c) => c.signedIn).map((c) => c.id), mode === "201" ? []
      : state.uploads.map((u) => u.id), mode);
    assert.deepEqual(state.requests.find((q) => q.api === `${PATH}/submissions`).body["submission[file_ids][]"],
      state.uploads.map((u) => String(u.id)));
    const withKey = state.requests.filter((q) => q.headers["x-csrf-token"]);
    assert.ok(withKey.length === 3 && withKey.every((q) => q.server === "canvas" && q.method === "POST"),
      "the csrf value goes with changes on Canvas only");
    assert.deepEqual([state.leaks, sent()], [[], 1], mode);
  }
  assert.equal(cache.task(11).status, "submitted");

  // answers that get lost
  state.clearLog();
  lose = "/submissions";
  await assert.rejects(run(h.submit(11, "text", { text: "lost", confirm: true })),
    /not known whether your work was handed in\. Check the task in Canvas/);
  assert.deepEqual([sent(), assignment.submission.attempt], [1, 4], "Canvas has it, and it wasn't sent again");
  state.fail(/\/upload\//, "drop");
  await assert.rejects(run(h.submit(11, "files", await files("c.pdf"))),
    /^HandInError: Couldn't upload “c\.pdf” to Canvas \(no answer\)\. Nothing was handed in\./);
  state.fail(/\/upload\//, 500);
  await assert.rejects(run(h.submit(11, "files", await files("c.pdf"))), /\(error 500\)\. Nothing was handed in\./);
  state.fail("/submissions/self/files", 500);
  await assert.rejects(run(h.submit(11, "files", await files("c.pdf"))), /Nothing was handed in\./);
  assert.deepEqual([sent(), assignment.submission.attempt], [1, 4]);

  // the login ends in the middle
  state.uploadMode = "303";
  const send = api.uploadFile;
  api.uploadFile = async (...args) => { const out = await send.apply(api, args); state.logout(); return out; };
  await assert.rejects(run(h.submit(11, "files", await files("d.pdf"))), SignInError);
  await assert.rejects(run(h.options(11)), SignInError);
  assert.equal(sent(), 1);
  const told = [...seen, ...said, JSON.stringify(await cache.store.loadAll())].join("\n");
  assert.ok(!told.includes(csrf) && !told.includes(encodeURIComponent(csrf)));
  assert.doesNotMatch(told, /\/upload\/|create_success|uuid=/);
});

// ---------- the same as Python ----------
const NOW = Date.UTC(2026, 11, 19, 12);
const DESCRIBE = `
import settings, handin
from datetime import datetime, timezone
now = datetime(2026, 12, 19, 12, tzinfo=timezone.utc)
`;

test("options, text and file names are Python's", { skip: noPython }, async (t) => {
  const { h } = await setup(t);
  const assignments = [{}, { submission_types: ["online_upload", "online_url", "online_text_entry", "media_recording"],
    allowed_attempts: -1 },
    { submission_types: ["online_url"], allowed_attempts: 2, submission: { attempt: 1,
      submitted_at: "2026-12-01T10:00:00Z", submission_type: "online_url" }, due_at: "2026-12-19T11:59:59Z",
      group_category_id: 4 },
    { submission_types: ["online_url"], allowed_attempts: 2, submission: { attempt: 5 }, can_submit: false },
      { submission_types: ["online_url"], can_submit: false, due_at: "2026-12-19T12:00:00Z" },
    { submission_types: ["on_paper"], locked_for_user: true }, { submission_types: ["online_upload"],
      locked_for_user: true, lock_explanation: "<p>Until <b>May</b></p>", allowed_extensions: [".PDF", "Docx", "..x"] },
    { submission_types: null, submission: null, allowed_extensions: null, due_at: null }];
  const texts = ["", "a", " a \r\n\r\n b\n c", "a\n \t\n\n\nb & 'c' \"d\"", "a\n\u00a0\nb", "a\r\rb",
    "\ufeffx\n\ufeff\ny", "a\n\x1c\nb"];
  const names = ["a.pdf", "C:\\x\\b.pdf", "../c.pdf", "ab:c?.txt", " d ", "", "/", "x\ty.pdf", "å".repeat(250),
    "😀".repeat(210), "..", 'q".pdf'];
  const theirs = python(`${DESCRIBE}
import io, pathlib, tempfile
class Cache:
    def task(self, id): return {"id": id}
h = handin.HandIn(Cache(), None, pathlib.Path(tempfile.mkdtemp(dir=".")))
def name(n):
    try:
        return h.add_file(1, n, io.BytesIO(b"x"), 1)["name"]
    except OSError:
        return None  # not a name for this disk
out = [[handin.HandIn.describe(a, now) for a in data[0]], [handin.text_to_html(x) for x in data[1]], [name(n) for n in data[2]]]`,
    [assignments, texts, names]);
  assert.deepEqual(assignments.map((a) => HandIn.describe(a, NOW)), theirs[0]);
  assert.deepEqual(texts.map(textToHtml), theirs[1]);
  const mine = await Promise.all(names.map(async (n) => (await h.addFile(11, n, new Blob(["x"]))).name));
  const compared = theirs[2].map((n, i) => [n, mine[i]]).filter(([n]) => n !== null);
  assert.ok(compared.length >= 8);
  for (const [python, js] of compared) assert.equal(js, python);
});

test("the options of the real assignments", { skip: noRealData }, () => {
  const [ids, raws, theirs] = python(`${DESCRIBE}
rows = [(r[0], json.loads(r[1])) for r in real_db().execute("SELECT id, raw FROM tasks ORDER BY id")]
out = [[r[0] for r in rows], [r[1] for r in rows], [handin.HandIn.describe(r[1], now) for r in rows]]`);
  assert.ok(ids.length);
  assert.deepEqual(differing(raws.map((a) => HandIn.describe(a, NOW)), theirs, ids), []);
});
