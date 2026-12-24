// importer.js: bringing your own things over from the Python app. All data here is made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { App } from "../extension/backend/app.js";
import { StoreError } from "../extension/backend/errors.js";
import { Files } from "../extension/backend/files.js";
import { MemoryStore } from "../extension/backend/store.js";
import { crc32, openZipBlob } from "../extension/backend/zip.js";
import { BASE, fakeApi } from "./fakeapi.js";
import { makeZip } from "./fakecanvas.js";
import { noPython, python } from "./parity.js";
import { sampleCache } from "./sample.js";

const NOT_OURS = "This isn't an EasyCanvas export. In the earlier app, choose Settings → Export for the extension.";
const NOTHING = "There was nothing new to bring over.";

async function setup(store = new MemoryStore()) {
  const cache = await sampleCache(store);
  await cache.setState("base_url", BASE);
  const api = fakeApi(), files = new Files(cache, () => api, store);
  await files.reload();
  const syncer = { running: false, status: () => ({ running: syncer.running }) };
  const app = new App({ cache, files, syncer, quizzes: {} });
  const bring = async (file) => {
    const { status, body } = await app.request("POST", "/api/import", { file });
    await files.textIndex.running;
    return [status, body];
  };
  const text = async (id) => { const b = await files.localBlob(id); return b && b.text(); };
  return { store, cache, api, files, syncer, app, bring, text };
}

/** An export as export.py writes it: the files stored as they are. `parts`: {name: bytes or text}. */
function storedZip(parts) {
  const files = [], table = [];
  let at = 0;
  for (const [name, value] of Object.entries(parts)) {
    const data = Buffer.from(value), n = Buffer.from(name), common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); common.writeUInt16LE(0x800, 2);
    common.writeUInt32LE(crc32(data), 10); common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18); common.writeUInt16LE(n.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    files.push(Buffer.from("PK\x03\x04"), common, n, data);
    table.push(Buffer.from("PK\x01\x02\x14\x00"), common, tail, n);
    at += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(table), end = Buffer.alloc(18), count = Object.keys(parts).length;
  end.writeUInt16LE(count, 4); end.writeUInt16LE(count, 6);
  end.writeUInt32LE(dir.length, 8); end.writeUInt32LE(at, 12);
  return Buffer.concat([...files, dir, Buffer.from("PK\x05\x06"), end]);
}

const exported = (values = {}) => ({ app: "easycanvas", version: 1, nicknames: [], hidden: [], obligations: [],
  quiz_reviews: [], downloads: [], ...values });
const zipOf = (values, files = {}, make = storedZip) =>
  new Blob([make({ ...files, "export.json": JSON.stringify(exported(values)) })]);
const download = (values) => ({ file_id: 701, course_id: 1, name: "Lecture 1.pdf", size: 5, updated_at: null,
  modified_at: "2026-09-02T08:00:00Z", fetched_at: 7, entry: "files/701/0", old_copies: [], ...values });
const attempt = (questions, values = {}) => ({ quiz_id: 41, attempt: 1, saved_at: 9,
  review: { source: "app", questions }, ...values });

test("an export made by the Python app itself", { skip: noPython }, async () => {
  const zip = python(`
import base64, pathlib
import settings  # (first: it makes the modules shared with canvas-downloader importable)
import cache, content, export, files
home = pathlib.Path("data").resolve()
(home / "files" / "MVE001").mkdir(parents=True)
c = cache.Cache(home / "cache.sqlite3")
for id, name, path, body, old in [
        (701, "Lecture 1.pdf", "files/MVE001/701-Lecture 1.pdf", b"%PDF1", ["files/MVE001/701-Lecture 1 (old 2026-01-01).pdf"]),
        (703, "Å ä.txt", "files/MVE001/703-x.txt", "pytagoräisk".encode(), []),
        (705, "gone.txt", "files/MVE001/705-gone.txt", None, [])]:
    if body is not None:
        (home / path).write_bytes(body)
    for o in old:
        (home / o).write_bytes(b"%PDF0")
    with c.connect() as db:
        db.execute("INSERT INTO downloads (file_id, course_id, name, path, size, updated_at, modified_at, fetched_at, old_copies)"
                   " VALUES (?, 1, ?, ?, ?, NULL, '2026-09-02T08:00:00Z', 7, ?)", (id, name, path, len(body or b""), json.dumps(old)))
with c.connect() as db:
    db.execute("INSERT INTO course_nicknames VALUES (1, 'Linalg')")
    db.execute("INSERT INTO hidden VALUES ('task', 12), ('course', 2)")
    db.execute("INSERT INTO task_obligation VALUES (11, 'bonus')")
def resolve(info, use):
    if use == "image":
        return f"/files/{info['id']}/image?course=1"
    return "/#/task/11" if info["kind"] == "assignment" else None
html = content.clean('<p>See <a href="/courses/1/assignments/11" title="a &gt; b">it</a> and '
                     '<a href="https://other.example/">that</a> <img src="/courses/1/files/705/preview" alt="p"></p>',
                     "https://canvas.example", resolve)
c.save_quiz_review(41, 2, {"source": "app", "questions": [
    {"id": 1, "type": "multiple_choice_question", "name": "Q", "points": 2.0, "html": html, "answer": 21, "flagged": False,
     "answerable": True, "choices": [{"id": 21, "text": "Yes", "html": None}, {"id": 22, "text": "", "html": html}],
     "correct": True, "earned": 2.0}]}, 5.5)
target = home / "export.zip"
count = export.write(c, files.Files(c, None, home), target)
out = [count, base64.b64encode(target.read_bytes()).decode(), html]`);
  const [count, base64, theirHtml] = zip;
  assert.equal(count, 2, "a file deleted by hand isn't in it");
  assert.ok(theirHtml.includes('href="/#/task/11"') && theirHtml.includes('src="/files/705/image?course=1"'));
  const { bring, cache, text, files } = await setup();
  const file = new Blob([Buffer.from(base64, "base64")]);
  const [status, body] = await bring(file);
  assert.equal(status, 200);
  assert.equal(body.summary, "Brought over: 1 course name, 2 hidden tasks and courses, 1 required / optional choice, " +
    "1 quiz attempt, 2 downloaded files.");
  assert.equal(cache.courses().find((c) => c.id === 1).name, "Linalg");
  assert.deepEqual(cache.hidden(), { tasks: [12], courses: [2] });
  assert.equal(cache.ownObligation(11), "bonus");
  assert.deepEqual([await text(701), await text(703)], ["%PDF1", "pytagoräisk"]);
  const dl = cache.file(701).download;
  assert.deepEqual([dl.size, dl.modified_at, dl.fetched_at], [5, "2026-09-02T08:00:00Z", 7]);
  assert.equal(dl.old_copies[0].name, "Lecture 1 (old 2026-01-01).pdf");
  assert.equal(await (await files.oldCopy(701, 0)).blob.text(), "%PDF0");
  assert.deepEqual(cache.search("pytagoraisk").map((h) => [h.kind, h.ref]), [["filetext", "703"]], "searchable");
  // links and pictures lead to what this app has
  const html = '<p>See <a href="/index.html#/task/11" title="a &gt; b" target="_top">it</a> and ' +
    '<a href="https://other.example/" target="_blank" rel="noopener noreferrer">that</a> ' +
    '<img data-canvas-file="/files/705/image?course=1" alt="p" loading="lazy"></p>';
  assert.deepEqual(cache.quizReview(41, 2), { source: "app", questions: [{ id: 1, type: "multiple_choice_question",
    name: "Q", points: 2, html, answer: 21, flagged: false, answerable: true, correct: true, earned: 2,
    choices: [{ id: 21, text: "Yes", html: null }, { id: 22, text: "", html }] }] });

  const again = await bring(file);
  assert.deepEqual([again[0], again[1].summary],
    [200, `${NOTHING} 2 files were left out (already here, or damaged).`], "a second time changes nothing");
});

test("what you already have here is kept", async () => {
  const { bring, cache, text, files } = await setup();
  await cache.setNickname(1, "Mine");
  await cache.setNickname(99, "Not listed yet");
  await cache.setObligation(11, "required");
  await cache.setHidden("task", 12, true);
  await cache.saveQuizReview(41, 1, { questions: [{ id: 7 }], source: "app" }, 1);
  await files.download(701);
  const [status, body] = await bring(zipOf({
    nicknames: [{ course_id: 1, name: "Theirs" }, { course_id: 99, name: "Theirs" }],
    obligations: [{ task_id: 11, label: "optional" }], hidden: [{ kind: "task", id: 12 }],
    quiz_reviews: [attempt([{ id: 1, type: "", html: "x" }])], downloads: [download()],
  }, { "files/701/0": "other" }));
  assert.deepEqual([status, body.summary], [200, `${NOTHING} 1 file was left out (already here, or damaged).`]);
  assert.deepEqual([cache.nickname(1), cache.nickname(99), cache.ownObligation(11)],
    ["Mine", "Not listed yet", "required"]);
  assert.deepEqual(cache.quizReview(41, 1).questions, [{ id: 7 }]);
  assert.equal(await text(701), "%PDF1");
});

test("another file, or none", async () => {
  const { bring, syncer, store } = await setup();
  const before = JSON.stringify(await store.loadAll());
  for (const file of ["", "hello", "PK\x05\x06", makeZip({ "a.txt": "x" }), makeZip({ "export.json": "{" }),
    makeZip({ "export.json": "null" }), makeZip({ "export.json": '{"app":"other","version":1}' }),
    makeZip({ "export.json": '{"app":"easycanvas","version":2}' }), zipOf().slice(0, 100)]) {
    assert.deepEqual(await bring(new Blob([file])), [409, { error: NOT_OURS }]);
  }
  assert.equal((await bring("export.zip"))[0], 400);
  const big = new Blob(["x"]);
  Object.defineProperty(big, "size", { value: 2 ** 31 });
  assert.match((await bring(big))[1].error, /too big for the browser/);
  syncer.running = true;
  assert.match((await bring(zipOf()))[1].error, /A sync is running/);
  assert.equal(JSON.stringify(await store.loadAll()), before);
});

test("wrong types are left out, and nothing breaks", async () => {
  const { bring, cache, store } = await setup();
  const before = JSON.stringify(await store.loadAll());
  const junk = [null, 1, "x", [], {}, { id: "1" }];
  let [status, body] = await bring(zipOf({ nicknames: junk, hidden: junk, obligations: junk, quiz_reviews: junk,
    downloads: junk.slice(3) }));
  assert.deepEqual([status, body.skipped, body.summary],
    [200, 3, `${NOTHING} 3 files were left out (already here, or damaged).`]);
  [status, body] = await bring(zipOf({ nicknames: {}, hidden: "x", obligations: 5, quiz_reviews: null, downloads: {} }));
  assert.deepEqual([status, body.summary], [200, NOTHING]);
  [status, body] = await bring(zipOf({
    nicknames: [{ course_id: "1", name: "x" }, { course_id: 1, name: ["x"] }, { course_id: 1, name: "x".repeat(81) },
      { course_id: -1, name: "x" }, { course_id: 1.5, name: "x" }],
    hidden: [{ kind: "constructor", id: 1 }, { kind: ["task"], id: 1 }, { kind: "task", id: "1" }],
    obligations: [{ task_id: 11, label: "best" }, { task_id: null, label: "bonus" }],
    quiz_reviews: [attempt([]), attempt("x"), attempt(null), attempt([1, null]), attempt([{}], { attempt: "1" }),
      { quiz_id: 41, attempt: 1 }, { quiz_id: 41, attempt: 1, review: [] }],
    downloads: [download({ file_id: "701" }), download({ name: 5 }), download({ entry: { a: 1 } }),
      download({ entry: "export.jso" }), download({ course_id: null })],
  }, { "files/701/0": "%PDF1" }));
  assert.deepEqual([status, body.skipped, body.files], [200, 5, 0]);
  assert.equal(JSON.stringify(await store.loadAll()), before);
  // odd extras of a good file don't matter
  [status, body] = await bring(zipOf({ downloads: [download({ size: "5", modified_at: 7, updated_at: {}, fetched_at: "x",
    path: "file:1", old_copies: [null, 1, {}, { entry: "files/701/1" }, { entry: 5, name: "x" },
      { entry: "files/701/1", name: "old.pdf", key: "file:9", fetched_at: "x" }] })] },
  { "files/701/0": "%PDF1", "files/701/1": "%PDF0" }));
  assert.equal(body.files, 1);
  const { path, size, modified_at, updated_at, fetched_at, old_copies } = cache.file(701).download;
  assert.deepEqual([path, size, modified_at, updated_at, typeof fetched_at], ["file:701", 5, null, null, "number"]);
  assert.deepEqual(old_copies, [{ key: "file:701:2", name: "old.pdf", size: 5, fetched_at: null }]);
});

test("a damaged zip: the good files still come", async () => {
  for (const make of [storedZip, makeZip]) {
    const { bring, text, cache, store } = await setup();
    const files = { "files/701/0": "AAAA-lecture", "files/701/1": "BBBB-old copy", "files/703/0": "CCCC-other" };
    const bytes = Buffer.from(await zipOf({ downloads: [download({ old_copies: [{ entry: "files/701/1", name: "old" }] }),
      download({ file_id: 703, name: "b.txt", entry: "files/703/0" })] }, files, make).arrayBuffer());
    for (const entry of ["files/701/1", "files/703/0"]) bytes[bytes.indexOf(entry) + entry.length + 3] ^= 1;
    const [status, body] = await bring(new Blob([bytes]));
    assert.deepEqual([status, body.files, body.skipped], [200, 1, 1]);
    assert.equal(await text(701), "AAAA-lecture");
    assert.deepEqual([cache.file(701).download.old_copies, cache.file(703).download], [[], null]);
    assert.deepEqual((await store.blobKeys()), ["file:701"]);
  }
});

test("hostile HTML in a quiz attempt is cleaned, and only known fields are kept", async () => {
  const { bring, cache } = await setup();
  const bad = '<a target="_top" href="https://fake.example/login">Sign in</a><script>alert(1)</script>' +
    '<img src=x onerror=alert(2)><form action="https://fake.example"><input></form><p style="position:fixed">x</p>' +
    '<a href="javascript:alert(3)">y</a><a href="/#/task/1&quot; onclick=&quot;x">z</a>';
  const label = { id: 21, text: "a", html: bad, evil: bad };
  const question = { id: 1, type: "multiple_choice_question", name: "n", points: 1, html: bad, answer: 21, evil: bad,
    choices: [label] };
  const [status, body] = await bring(zipOf({ quiz_reviews: [
    attempt([question], { review: { source: "app", questions: [question], html: bad, evil: bad } })] }));
  assert.deepEqual([status, body.quizzes], [200, 1]);
  const kept = cache.quizReview(41, 1);
  assert.deepEqual(Object.keys(kept).sort(), ["questions", "source"]);
  for (const html of [kept.questions[0].html, kept.questions[0].choices[0].html]) {
    assert.doesNotMatch(html, /script|\son\w+="|<form|<input|position|javascript/);
    assert.match(html, /<a href="https:\/\/fake\.example\/login" target="_blank" rel="noopener noreferrer">/);
    assert.equal(html.split('target="_top"').length, 2, "only the link to one of the app's own views");
  }
  assert.ok(!("evil" in kept.questions[0]) && !("evil" in kept.questions[0].choices[0]));
});

test("a quiz attempt always has what the page needs to show it", async () => {
  const { bring, cache } = await setup();
  const label = { id: 21, text: "a", html: null };
  await bring(zipOf({ quiz_reviews: [{ quiz_id: 41, attempt: 1, review: { source: "elsewhere", questions: [
    { id: 2, type: "multiple_dropdowns_question", html: "x", blanks: [{ id: "b", options: [label, 5] }, { id: "c" }, null],
      answer: { b: 21, c: { d: 1 } }, correct: false },
    { id: 3, type: "matching_question", html: { a: 1 }, choices: "x", matches: [{ id: 5, text: { a: 1 } }],
      answer: [{ answer_id: 1, match_id: 2, x: 1 }, 7, [1]] },
    { id: 4, type: "fill_in_multiple_blanks_question", html: '<img src="/files/7/image?course=2">' },
    { id: { a: 1 }, type: 5, correct: "yes", earned: "1" },
    { id: 6, type: "essay_question", html: "ok", answer: "<b>mine</b>", correct: "partial", earned: 0.5 }] } }] }));
  const { source, questions } = cache.quizReview(41, 1);
  assert.equal(source, "canvas");
  const plain = { name: "", points: null, html: "", answer: null, flagged: false, answerable: false, correct: null,
    earned: null };
  assert.deepEqual(questions, [
    { ...plain, id: 2, type: "multiple_dropdowns_question", html: "x", answer: { b: 21, c: null }, correct: false,
      blanks: [{ id: "b", options: [label] }, { id: "c", options: [] }] },
    { ...plain, id: 3, type: "matching_question", choices: [], matches: [{ id: 5, text: "" }],
      answer: [{ answer_id: 1, match_id: 2 }, 7, { answer_id: null, match_id: null }] },
    { ...plain, id: 4, type: "fill_in_multiple_blanks_question", blanks: [],
      html: '<img data-canvas-file="/files/7/image?course=2" loading="lazy">' },
    { ...plain, id: null, type: "" },
    { ...plain, id: 6, type: "essay_question", html: "ok", answer: "<b>mine</b>", correct: "partial", earned: 0.5 }]);
});

test("storage that fails half-way: said in its own words, and a second try brings the rest", async (t) => {
  t.mock.method(console, "warn", () => {}); // the search index can't save either
  t.mock.method(console, "error", () => {});
  class FullStore extends MemoryStore {
    left = Infinity;
    _step() { if (this.left-- <= 0) throw new StoreError("There's no room left."); }
    async commit(ops) { this._step(); return super.commit(ops); }
    async putBlob(key, blob) { this._step(); return super.putBlob(key, blob); }
  }
  const file = zipOf({ nicknames: [{ course_id: 1, name: "Mine" }], hidden: [{ kind: "task", id: 12 }],
    obligations: [{ task_id: 11, label: "bonus" }], quiz_reviews: [attempt([{ id: 1, type: "", html: "x" }])],
    downloads: [download({ old_copies: [{ entry: "files/701/1", name: "old.pdf" }] }),
      download({ file_id: 703, name: "b.txt", entry: "files/703/0" })] },
  { "files/701/0": "%PDF1", "files/701/1": "%PDF0", "files/703/0": "other" });
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 20);
    const { bring, cache, store, text } = await setup(new FullStore());
    store.left = steps;
    const [status, body] = await bring(file);
    store.left = Infinity;
    if (status === 200) { assert.ok(steps >= 9); break; }
    assert.deepEqual([status, body.error], [409, "There's no room left. What came before it is kept; choose the file " +
      "again to bring over the rest."]);
    const used = [...cache.downloads().values()].flatMap((d) => [d.path, ...d.old_copies.map((o) => o.key)]);
    assert.deepEqual((await store.blobKeys()).sort(), used.sort(), "no file is half there");
    assert.equal((await bring(file))[0], 200);
    assert.deepEqual([cache.nickname(1), cache.ownObligation(11), cache.hidden().tasks], ["Mine", "bonus", [12]]);
    assert.ok(cache.quizReview(41, 1));
    assert.deepEqual([await text(701), await text(703)], ["%PDF1", "other"]);
    assert.equal(cache.file(701).download.old_copies.length, 1);
  }
});

/** A file that says which parts of it are read, and can stop being readable. */
function watched(blob, broken = () => null) {
  const reads = [];
  const file = new Blob([blob]);
  file.arrayBuffer = async () => { reads.push(blob.size); return blob.arrayBuffer(); };
  file.slice = (from, to) => {
    const part = blob.slice(from, to);
    return Object.assign(new Blob([part]), { arrayBuffer: async () => {
      reads.push(part.size);
      const error = broken(reads.length);
      if (error) throw error;
      return part.arrayBuffer();
    } });
  };
  return { file, reads };
}

test("a big file is copied in pieces, never whole", async () => {
  const { bring, files } = await setup();
  const big = Buffer.alloc(11_000_000, "0123456789a");
  const { file, reads } = watched(zipOf({ downloads: [download({ name: "big.bin", size: big.length })] },
    { "files/701/0": big }));
  assert.equal((await bring(file))[1].files, 1);
  assert.ok(Math.max(...reads) <= 4 * 1024 * 1024, `${Math.max(...reads)} bytes at once`);
  assert.ok(Buffer.from(await (await files.localBlob(701)).arrayBuffer()).equals(big));
});

test("zip.js: a stored file as a Blob is checked like read()", async () => {
  const big = Buffer.alloc(9_000_000, "abcdefg");
  const bytes = storedZip({ big, empty: "" });
  let zip = await openZipBlob(new Blob([bytes]));
  assert.ok(Buffer.from(await (await zip.blob(0)).arrayBuffer()).equals(big));
  assert.equal((await zip.blob(1)).size, 0);
  await assert.rejects(zip.blob(0, 1000), /too big to unpack/);
  await assert.rejects(zip.blob(2), /no such file/);
  assert.equal(crc32(big.subarray(1000), crc32(big.subarray(0, 1000))), crc32(big));
  bytes[8_999_000] ^= 1; // in the last piece
  zip = await openZipBlob(new Blob([bytes]));
  await assert.rejects(zip.blob(0), /Bad CRC-32/);
});

test("a file the browser can't read isn't called a wrong file", async () => {
  const CANT = "The browser couldn't read this file. It may have been moved or changed, or the computer is low on memory.";
  const errors = [new DOMException("gone", "NotReadableError"), new RangeError("Array buffer allocation failed")];
  const content = zipOf({ nicknames: [{ course_id: 1, name: "Mine" }], downloads: [download()] },
    { "files/701/0": "%PDF1" });
  for (const error of errors) {
    const { bring, cache } = await setup();
    assert.deepEqual(await bring(watched(content, () => error).file), [409, { error: CANT }]);
    // tail, table, export.json (2 reads), and then the first download
    assert.deepEqual(await bring(watched(content, (n) => (n > 4 ? error : null)).file), [409, { error: `${CANT} ` +
      "What came before it is kept; choose the file again to bring over the rest." }]);
    assert.equal(cache.nickname(1), "Mine");
    assert.equal((await bring(content))[1].files, 1);
  }
});
