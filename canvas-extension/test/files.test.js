// files.js: downloads, old copies, pictures. Ported from FileTests in canvas-app/test_app.py. Left out:
// test_names_stay_inside_the_data_folder, test_delete_never_leaves_the_data_folder (there are no paths here) and
// test_show_in_folder_per_system (the page does it with the browser's downloads API). test_is_updated is in
// cache.test.js.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Cache } from "../extension/backend/cache.js";
import { Canvas } from "../extension/backend/canvas.js";
import { CanvasError, FileError, SignInError } from "../extension/backend/errors.js";
import { Files, MAX_PICTURE, sniffPicture, viewKind } from "../extension/backend/files.js";
import { FileIndex } from "../extension/backend/filesearch.js";
import { MemoryStore } from "../extension/backend/store.js";
import { BASE, fakeApi } from "./fakeapi.js";
import { makePdf, makeZip, startFakeCanvas } from "./fakecanvas.js";
import { differing, noPython, noRealData, python } from "./parity.js";
import { SAMPLE_VERSION, sampleCache, sampleData } from "./sample.js";

const V1 = `${BASE}/files/701/download?verifier=V1`, V2 = `${BASE}/files/701/download?verifier=V2`;
const latin1 = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const later = "2026-12-10T08:00:00Z";
const today = () => { const d = new Date(), two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const deferred = () => { let go; const promise = new Promise((r) => { go = r; }); return { promise, go }; };
const tick = () => new Promise((r) => setTimeout(r, 5));

async function setup({ store = new MemoryStore(), api = fakeApi() } = {}) {
  const cache = await sampleCache(store);
  const files = new Files(cache, () => api, store);
  await files.reload();
  const text = async (id) => { const b = await files.localBlob(id); return b && b.text(); };
  const downloads = (url) => api.calls.filter((c) => c === `download ${url}`).length;
  return { store, cache, api, files, text, downloads };
}

/** Canvas gets a new version of file 701, and a sync sees it. */
async function newVersion(cache, api, { size = 6, url = V2, when = later, name = "Lecture 1.pdf" } = {}) {
  const data = sampleData();
  Object.assign(data.files.find((f) => f.id === 701), { size, modified_at: when, name });
  await cache.replaceCourseData(1, data, SAMPLE_VERSION);
  Object.assign(api.data["courses/1/files/701"], { size, modified_at: when, url, display_name: name });
}

/** Every row's bytes are there, nothing else is, and the newest bytes are as long as the row says. */
async function consistent(cache, store, files) {
  const used = [];
  for (const dl of cache.downloads().values()) {
    for (const [key, size] of [[dl.path, dl.size], ...dl.old_copies.map((o) => [o.key, o.size])]) {
      used.push(key);
      assert.equal((await store.getBlob(key))?.size, size, `${key} has its own bytes`);
    }
    assert.ok(files.present(dl.file_id));
  }
  assert.deepEqual((await store.blobKeys()).filter((k) => k.startsWith("file:")).sort(), used.sort());
}

test("download, and never overwrite", async () => {
  const { store, cache, api, files, text, downloads } = await setup();
  assert.equal(files.present(701), false);
  assert.equal(await files.localBlob(701), null);
  assert.deepEqual(api.calls, [], "nothing is fetched by itself");
  let f = await files.download(701);
  assert.equal(await text(701), "%PDF1");
  assert.deepEqual([files.present(701), f.updated, f.download.path, f.download.size], [true, false, "file:701", 5]);
  await files.download(701); // same version: nothing fetched
  assert.equal(downloads(V1), 1);
  // Canvas gets a new version: marked updated, the copy stays as it was
  await newVersion(cache, api);
  assert.equal(cache.file(701).updated, true);
  assert.deepEqual(cache.updatedFiles().map((x) => x.id), [701]);
  assert.equal(await text(701), "%PDF1", "never replaced behind your back");
  // fetching the new version keeps the old copy
  f = await files.download(701);
  assert.equal(await text(701), "%PDF2!");
  assert.equal(f.updated, false);
  assert.equal(f.download.old_copies.length, 1);
  const [old] = f.download.old_copies;
  assert.deepEqual([old.name, old.size], [`Lecture 1 (old ${today()}).pdf`, 5]);
  assert.equal(await (await store.getBlob(old.key)).text(), "%PDF1");
  // and once more, on the same day
  await newVersion(cache, api, { size: 5, url: V1, when: "2026-12-11T08:00:00Z" });
  f = await files.download(701);
  assert.deepEqual(f.download.old_copies.map((o) => o.name), [`Lecture 1 (old ${today()}).pdf`,
    `Lecture 1 (old ${today()} 2).pdf`]);
  assert.deepEqual(await Promise.all(f.download.old_copies.map(async (o) => (await store.getBlob(o.key)).text())),
    ["%PDF1", "%PDF2!"]);
  await consistent(cache, store, files);
  assert.doesNotMatch(JSON.stringify([...cache.downloads().values()]), /verifier|https?:/,
    "addresses are never stored");
});

test("delete a download with its old copies", async () => {
  const { store, cache, api, files, text } = await setup();
  await files.download(701);
  await newVersion(cache, api);
  await files.download(701);
  assert.deepEqual(await files.delete(701), { removed: 2, trashed: false });
  assert.deepEqual(await store.blobKeys(), []);
  assert.equal(cache.file(701).download, null, "not downloaded any more");
  assert.equal(cache.file(701).name, "Lecture 1.pdf", "still in the app's list");
  assert.equal(files.present(701), false);
  await assert.rejects(files.delete(701), { name: "FileError", message: "This file isn't downloaded." });
  await files.download(701); // and it can be downloaded again
  assert.equal(await text(701), "%PDF2!");
});

test("locked and unknown files", async () => {
  const { api, files, store } = await setup();
  await assert.rejects(files.download(702), /^FileError: Canvas doesn't let you download this file yet \(it's locked\)\.$/);
  await assert.rejects(files.download(999), /^FileError: This file isn't in the app's list/);
  api.data["courses/1/files/703"] = new CanvasError(403, "x");
  await assert.rejects(files.download(703), /it's hidden, locked or removed/);
  assert.deepEqual(api.calls.slice(-2), ["courses/1/files/703", "files/703"], "both ways of asking are tried");
  api.data["courses/1/files/703"] = new CanvasError(500, "x");
  await assert.rejects(files.download(703), CanvasError);
  api.data["courses/1/files/703"] = new SignInError("out");
  await assert.rejects(files.download(703), SignInError);
  assert.deepEqual(await store.blobKeys(), []);
});

test("a failed or cut-off download changes nothing", async () => {
  const { store, cache, api, files, text } = await setup();
  await files.download(701);
  await newVersion(cache, api);
  const before = cache.file(701);
  api.data.downloads[V2] = latin1("%PD");
  await assert.rejects(files.download(701), /^FileError: The file didn't arrive whole, so it wasn't saved\. Try again\.$/);
  api.data.downloads[V2] = new CanvasError("network error", `${BASE}/files/701/download`);
  await assert.rejects(files.download(701), CanvasError);
  assert.deepEqual(cache.file(701), before);
  assert.equal(await text(701), "%PDF1");
  await consistent(cache, store, files);
  // a size Canvas doesn't tell can't be checked
  api.data.downloads[V2] = latin1("%PD");
  delete api.data["courses/1/files/701"].size;
  assert.equal((await files.download(701)).download.size, 3);
});

/** A store that stops working after some changes, as when the browser is closed. */
class DyingStore extends MemoryStore {
  left = Infinity;
  _step() { if (this.left-- <= 0) throw new Error("There's no room left to save this."); }
  async commit(ops) { this._step(); return super.commit(ops); }
  async putBlob(key, blob) { this._step(); return super.putBlob(key, blob); }
  async deleteBlob(key) { this._step(); return super.deleteBlob(key); }
}

test("rows and bytes belong together wherever it stops", async (t) => {
  t.mock.method(console, "warn", () => {}); // the search index can't save either
  const runs = { download: (files) => files.download(701), delete: (files) => files.delete(701) };
  for (const [name, run] of Object.entries(runs)) {
    let finished = false;
    for (let steps = 0; !finished; steps++) {
      assert.ok(steps < 20);
      const { store, cache, api, files } = await setup({ store: new DyingStore() });
      await files.download(701);
      await files.textIndex.running;
      await newVersion(cache, api);
      if (name === "delete") { await files.download(701); await files.textIndex.running; }
      store.left = steps;
      try {
        await run(files);
        await files.textIndex.running;
        finished = store.left >= 0;
      } catch (e) {
        if (name === "download") assert.ok(e instanceof FileError && e.message === "There's no room left to save this.",
          "said in the store's words");
      }
      store.left = Infinity;
      // opened again
      const again = await Cache.open(store);
      const filesAgain = new Files(again, () => api, store);
      await filesAgain.reload();
      await consistent(again, store, filesAgain);
      const dl = again.file(701).download;
      if (dl) assert.equal(await (await filesAgain.localBlob(701)).text(), dl.size === 5 ? "%PDF1" : "%PDF2!");
      if (name === "download") assert.ok(dl, "the copy you had is never lost");
    }
  }
});

test("a full disk keeps nothing half-way, and the app goes on", async () => {
  for (const steps of [0, 1]) { // the bytes, then the row
    const { store, cache, files } = await setup({ store: new DyingStore() });
    store.left = steps;
    await assert.rejects(files.download(701), /no room left/);
    assert.equal(cache.file(701).download, null);
    assert.equal(files.present(701), false);
    store.left = Infinity;
    await files.reload();
    assert.deepEqual(await store.blobKeys(), []);
    await files.download(701);
    await consistent(cache, store, files);
  }
});

test("start: strays go, everything a row points to stays", async () => {
  const { store, cache, api, files } = await setup();
  await files.download(701);
  await newVersion(cache, api);
  await files.download(701);
  await files.picture(705, 1);
  const kept = (await store.blobKeys()).sort();
  for (const key of ["file:701:9", "file:703", "file:70", "image:706", "image:70"]) await store.putBlob(key,
    new Blob(["x"]));
  await store.putBlob("something else", new Blob(["x"]));
  await files.reload();
  assert.deepEqual((await store.blobKeys()).sort(), [...kept, "something else"].sort());
});

test("a copy whose bytes are gone can be downloaded again", async () => {
  const { store, cache, files, text } = await setup();
  await files.download(701);
  await store.deleteBlob("file:701");
  await files.reload();
  assert.equal(files.present(701), false);
  assert.ok(cache.file(701).download);
  assert.equal(await files.localBlob(701), null);
  assert.equal(await files.text(701), "");
  const f = await files.download(701);
  assert.deepEqual([await text(701), f.download.old_copies], ["%PDF1", []]);
  await consistent(cache, store, files);
});

test("one download at a time; the same file twice is fetched once; delete waits", async () => {
  const { api, files, cache, store } = await setup();
  Object.assign(api.data["courses/1/files/703"], { size: 5, url: V1 });
  let running = 0, most = 0;
  const gate = deferred(), real = api.download;
  api.download = async (...args) => {
    most = Math.max(most, ++running);
    await gate.promise;
    running--;
    return real.apply(api, args);
  };
  const all = [files.download(701), files.download(701), files.download(703)];
  const deleted = files.delete(701);
  let done = false;
  deleted.then(() => { done = true; });
  await tick();
  assert.equal(done, false, "waits for the running download");
  gate.go();
  await Promise.all(all);
  assert.deepEqual(await deleted, { removed: 1, trashed: false });
  assert.equal(most, 1);
  assert.equal(api.calls.filter((c) => c === `download ${V1}`).length, 2, "701 once and 703 once");
  await consistent(cache, store, files);
});

test("forgetting everything while something is being fetched", async () => {
  const { api, files, cache, store } = await setup();
  const gate = deferred(), real = api.download;
  api.download = async (...args) => { await gate.promise; return real.apply(api, args); };
  const download = files.download(701), picture = files.picture(705, 1);
  await tick();
  await cache.clear();
  await files.reload();
  gate.go();
  await assert.rejects(download, FileError);
  await picture;
  assert.deepEqual(await store.blobKeys(), []);
  assert.deepEqual([cache.downloads().size, cache.image(705)], [0, null]);
});

test("taking over downloads from the Python app", async () => {
  const { store, cache, files, text } = await setup();
  const row = { file_id: 701, course_id: 1, name: "Lecture 1.pdf", size: 5, updated_at: null,
    modified_at: "2026-09-02T08:00:00Z", fetched_at: 7 };
  const old = [{ blob: new Blob(["ab"]), name: "Lecture 1 (old 2026-01-01).pdf", size: 2, fetched_at: 3 },
    { blob: new Blob(["c"]), name: "b.pdf", size: 1 }];
  assert.equal(await files.adopt(row, new Blob(["%PDF1"], { type: "text/html" }), old), true);
  assert.equal(await text(701), "%PDF1");
  const dl = cache.file(701).download;
  assert.deepEqual([dl.fetched_at, dl.old_copies.map((o) => [o.name, o.size, o.fetched_at])],
                   [7, [["Lecture 1 (old 2026-01-01).pdf", 2, 3], ["b.pdf", 1, null]]]);
  assert.equal((await files.localBlob(701)).type, "", "the kind is decided when it's shown");
  assert.equal(await files.adopt({ ...row, name: "other" }, new Blob(["x"])), false, "never overwritten");
  assert.equal(await text(701), "%PDF1");
  await consistent(cache, store, files);
});

test("search inside downloads", async () => {
  const { cache, api, files } = await setup();
  const hits = (text, course = null) => cache.search(text, course).filter((h) => h.kind === "filetext").map((h) =>
    [Number(h.ref), h.title]);
  const serve = (url, words) => { const pdf = new Uint8Array(makePdf(words)); api.data.downloads[url] = pdf;
    return pdf.length; };
  api.data["courses/1/files/701"].size = serve(V1, "Eigenvalues of a symmetric matrix are real");
  await files.download(701);
  await files.textIndex.running;
  assert.deepEqual(hits("eigenval symmetric"), [[701, "Lecture 1.pdf"]]);
  assert.deepEqual([hits("eigenvalues", 1).length, hits("eigenvalues", 2).length], [1, 0]);
  await newVersion(cache, api, { size: serve(V2, "Determinants and volume") });
  assert.equal(hits("eigenvalues").length, 1, "still found after a sync");
  await files.download(701);
  await files.textIndex.running;
  assert.deepEqual([hits("determinants").length, hits("eigenvalues").length], [1, 0], "the old version's text is gone");
  assert.match(await files.text(701), /Determinants and volume/);
  await files.delete(701);
  assert.deepEqual(hits("determinants"), []);
  assert.equal(await files.text(701), "");
  assert.equal(await files.textIndex.catchUp(), 0);
});

test("of a big file only what's needed is read for the search", async () => {
  const { cache } = await setup();
  let whole = 0;
  const row = { course_id: 1, updated_at: null, modified_at: null, fetched_at: 1, old_copies: [] };
  const blobs = {
    1: new Blob([makeZip({ "maxwell.txt": "x", "b.bin": randomBytes(300_000) })]),
    2: Object.defineProperty(new Blob(["%PDF"]), "size", { value: 1e9 }), // over what the PDF reader takes
  };
  for (const blob of Object.values(blobs)) blob.arrayBuffer = () => { whole++; throw new Error("read whole"); };
  await cache.saveDownload({ ...row, file_id: 1, name: "week.zip", path: "file:1", size: blobs[1].size });
  await cache.saveDownload({ ...row, file_id: 2, name: "book.pdf", path: "file:2", size: 1e9 });
  assert.equal(await new FileIndex(cache, { localBlob: async (id) => blobs[id] }).catchUp(), 2);
  assert.equal(whole, 0);
  assert.deepEqual(cache.search("maxwell").map((h) => h.ref), ["1"]);
});

test("a file's text is read once per version", async () => {
  const { cache, api, store } = await setup();
  let reads = 0;
  const files = new Files(cache, () => api, store, { text: async (blob, name, limit) =>
    { reads++; return (await blob.text()).slice(0, limit); } });
  await files.download(701);
  assert.deepEqual([await files.text(701, 4), await files.text(701, 4), await files.text(701, 9)],
    ["%PDF", "%PDF", "%PDF1"]);
  assert.equal(reads, 2, "once per length");
  await newVersion(cache, api);
  await files.download(701);
  assert.equal(await files.text(701, 9), "%PDF2!");
});

// ---------- pictures ----------
test("pictures", async () => {
  const { api, files, downloads, store } = await setup();
  const P = `${BASE}/files/705/download?verifier=P`;
  const several = await Promise.all([files.picture(705, 1), files.picture(705, 1), files.picture(705)]);
  for (const blob of [...several, await files.picture(705, 1)]) {
    assert.equal(blob.type, "image/png");
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), latin1("\x89PNG"));
  }
  assert.equal(downloads(P), 1, "fetched once, then kept");
  assert.equal(await files.picture(701, 1), null, "not a picture");
  assert.equal(downloads(V1), 0);
  assert.equal((await files.picture(706, 1)).type, "image/svg+xml");
  assert.deepEqual((await store.blobKeys()).sort(), ["image:705", "image:706"]);
  // the kept bytes went missing: fetched again
  await store.deleteBlob("image:705");
  assert.equal((await files.picture(705, 1)).size, 4);
  assert.equal(downloads(P), 2);
});

test("pictures that are too big, cut off or fail aren't kept", async () => {
  const { api, files, store } = await setup();
  const meta = api.data["courses/1/files/705"];
  meta.size = MAX_PICTURE + 1;
  assert.equal(await files.picture(705, 1), null);
  assert.ok(!api.calls.some((c) => c.startsWith("download")));
  meta.size = 400;
  assert.equal(await files.picture(705, 1), null, "cut off");
  delete meta.size;
  api.download = async () => { throw new CanvasError(500, "x"); };
  await assert.rejects(files.picture(705, 1), CanvasError);
  assert.deepEqual(await store.blobKeys(), []);
  delete api.download;
  assert.equal((await files.picture(705, 1)).size, 4, "and it's tried again next time");
});

test("a picture that turns out to be too big, or none, is fetched once, and never whole", async () => {
  const { api, files, store } = await setup();
  const own = (id) => `${BASE}/users/3/files/${id}/preview?verifier=TEACHER`, asked = [];
  for (const id of [811, 812, 813]) {
    api.data[`courses/1/files/${id}`] = new CanvasError(403, "x");
    files.rememberSource(id, own(id));
  }
  delete api.data["courses/1/files/705"].size;
  let answer;
  api.download = async (url, onProgress, options) => { asked.push([url, options]); return answer(); };
  const refused = async (id) => {
    asked.length = 0;
    assert.deepEqual([await files.picture(id, 1), await files.picture(id, 1)], [null, null]);
    return asked.length;
  };
  answer = () => { throw Object.assign(new CanvasError("unexpected answer", "x"), { tooBig: true }); };
  assert.equal(await refused(811), 1, "a lecture recording, from the address in the page");
  assert.deepEqual(asked, [[own(811), { max: MAX_PICTURE }]]);
  assert.equal(await refused(705), 1, "and from the API, bigger than Canvas said");
  assert.deepEqual(asked[0][1], { max: MAX_PICTURE });
  answer = () => new Blob(["<html>"]);
  assert.equal(await refused(812), 1, "not a picture");
  answer = () => { throw new CanvasError("network error", "x"); };
  assert.equal(await refused(813), 2, "a failure isn't remembered");
  assert.deepEqual(await store.blobKeys(), []);
  delete api.download;
  assert.equal(await files.picture(705, 1), null);
  await files.reload(); // everything forgotten
  assert.equal((await files.picture(705, 1)).size, 4);
});

test("a picture there's no room for is still shown", async () => {
  const { files, store, cache } = await setup({ store: new DyingStore() });
  store.left = 0;
  assert.equal((await files.picture(705, 1)).size, 4);
  assert.equal(cache.image(705), null);
});

test("at most 4 pictures are fetched at the same time", async () => {
  const { api, files } = await setup();
  let running = 0, most = 0;
  api.download = async () => { most = Math.max(most, ++running); await tick(); running--; return new Blob(["x"]); };
  const ids = Array.from({ length: 11 }, (_, i) => 800 + i);
  for (const id of ids) api.data[`courses/1/files/${id}`] = { id, "content-type": "image/png",
    url: `${BASE}/files/${id}/download` };
  const all = await Promise.all(ids.map((id) => files.picture(id, 1)));
  assert.ok(all.every((b) => b?.size === 1));
  assert.equal(most, 4);
});

test("teachers' own pictures: only from Canvas, only real pictures", async () => {
  const { api, files, downloads } = await setup();
  const own = (id, host = "canvas.example") => `https://${host}/users/3/files/${id}/preview?verifier=TEACHER`;
  const png = latin1("\x89PNG\r\n\x1a\nrest");
  for (const id of [811, 812, 813, 814, 815]) api.data[`courses/1/files/${id}`] = new CanvasError(403, "x");
  for (const host of ["canvas.example", "evil.example"]) api.data.downloads[own(811, host)] = png;
  assert.equal(await files.picture(811, 1), null, "no address known");
  files.rememberSource(811, own(811, "evil.example"));
  assert.equal(await files.picture(811, 1), null);
  assert.equal(downloads(own(811, "evil.example")), 0, "another site is never asked");
  files.rememberSource(811, own(811));
  assert.equal((await files.picture(811, 1)).type, "image/png");
  files.rememberSource(812, own(812));
  api.data.downloads[own(812)] = latin1("<html>Log in</html>");
  assert.equal(await files.picture(812, 1), null, "not a picture");
  files.rememberSource(813, own(813));
  api.data.downloads[own(813)] = new SignInError("out");
  assert.equal(await files.picture(813, 1), null);
  files.rememberSource(814, own(814).replace("https:", "http:"));
  files.rememberSource(815, "javascript:alert(1)");
  assert.deepEqual([await files.picture(814, 1), await files.picture(815, 1)], [null, null]);
  // the oldest addresses are dropped, and all of them when everything is forgotten
  api.data.downloads[own(812)] = api.data.downloads[own(813)] = png;
  for (let i = 0; i < 4999; i++) files.rememberSource(10000 + i, own(10000 + i));
  assert.equal(await files.picture(812, 1), null, "dropped");
  assert.ok(await files.picture(813, 1), "one of the last 5000");
  api.data["courses/1/files/14998"] = new CanvasError(403, "x");
  api.data.downloads[own(14998)] = png;
  await files.reload();
  assert.equal(await files.picture(14998, 1), null);
});

// ---------- with the real client ----------
async function browserApi(fake) {
  const cookies = (await fetch(`${fake.url}/login/fake`)).headers.getSetCookie().map((c) => c.split(";")[0]);
  const browser = (url, options = {}) => fetch(url, { ...options,
    headers: { ...options.headers, ...(options.credentials === "include" ? { Cookie: cookies.join("; ") } : {}) } });
  return new Canvas(fake.url, { fetch: browser, csrf: async () => null, sleep: async () => {} });
}

test("over HTTP: download, cut-off answers, pictures, signed out", async (t) => {
  const fake = await startFakeCanvas();
  t.after(() => fake.close());
  const api = await browserApi(fake), { files, cache, store } = await setup({ api });
  const [bytes, picture] = [fake.state.data.files[701].bytes, fake.state.data.files[705].bytes];
  fake.state.fail("/download", "cut");
  await files.download(701);
  assert.deepEqual(Buffer.from(await (await files.localBlob(701)).arrayBuffer()), bytes);
  assert.deepEqual(fake.state.leaks, []);
  assert.equal((await files.picture(705, 1)).size, picture.length);
  files.rememberSource(705, `${fake.url}/users/3/files/705/preview?verifier=P`);
  delete fake.state.data["courses/1/files/705"];
  await store.deleteBlob("image:705");
  assert.equal((await files.picture(705, 1)).type, "image/png", "from the address in the page");
  fake.state.updateFile(701, makePdf("A new version"));
  const data = sampleData();
  Object.assign(data.files.find((f) => f.id === 701), { size: fake.state.data["courses/1/files/701"].size,
    modified_at: "2030-01-01T00:00:00Z" });
  await cache.replaceCourseData(1, data, SAMPLE_VERSION);
  fake.state.fail("/files/701/download", 404);
  const failed = await files.download(701).catch((e) => e);
  assert.ok(failed instanceof CanvasError);
  assert.doesNotMatch(failed.message, /verifier|token=/);
  fake.state.logout();
  await assert.rejects(files.download(701), SignInError);
  assert.deepEqual(Buffer.from(await (await files.localBlob(701)).arrayBuffer()), bytes,
    "the earlier copy is untouched");
  await consistent(cache, store, files);
});

// ---------- the same as Python ----------
const NAMES = ["a.pdf", "A.PDF", "x.docx", "x.pptx", "x.xlsx", "x.doc", "x.zip", "x.png", "x.JPeG", "x.svg", "x.html",
  "x.m", "x.tar.gz", "", null,
  "noext", ".pdf", "..pdf", "a.", "dir.pdf/file", "x.py ", "å.txt", "x.kt", "x.log", "x.webp", "x.ipynb", "x.vhdl",
    "a b.c"];

test("viewKind and sniffPicture are Python's", { skip: noPython }, () => {
  const heads = ["\x89PNG\r\n\x1a\nabc", "\x89PNG", "\xff\xd8\xff\xe0", "\xff\xd8", "GIF87a", "GIF89a..", "GIF88a",
    "RIFF1234WEBPVP8", "RIFF1234WAVE", "BM", "B", "",
    "<svg xmlns=''>", "\xef\xbb\xbf \r\n\t<SVG>", "<?xml version='1.0'?><svg>", "<?xml version='1.0'?><html>",
      "<!-- x --><svg>", "\x0b<svg>", "<html><svg>", " BM"];
  const [kinds, types] = python(`
import base64, settings, files
out = [[files.view_kind(n) for n in data[0]], [files.sniff_picture(base64.b64decode(h)) for h in data[1]]]`,
    [NAMES, heads.map((h) => Buffer.from(h, "latin1").toString("base64"))]);
  assert.deepEqual(NAMES.map(viewKind), kinds);
  assert.deepEqual(heads.map((h) => sniffPicture(latin1(h))), types);
});

test("viewKind on the real files' names", { skip: noRealData }, () => {
  const theirs = python(`
import settings, files
out = [[r[0], r[1], files.view_kind(r[1])] for r in real_db().execute("SELECT id, name FROM files ORDER BY id")]`);
  assert.deepEqual(differing(theirs.map((r) => viewKind(r[1])), theirs.map((r) => r[2]), theirs.map((r) => r[0])), []);
});
