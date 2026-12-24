// filetext.js (text from any kind of file) and textclient.js (the same in a worker, with a time limit).
import assert from "node:assert/strict";
import {existsSync, readdirSync, readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {Worker as Thread} from "node:worker_threads";

import * as filetext from "../extension/backend/filetext.js";
import {TextClient} from "../extension/backend/textclient.js";
import {makeDocx, makePdf, makePptx, makeXlsx, makeZip} from "./fakecanvas.js";
import {CANVAS_APP, noPython, python} from "./parity.js";

test("kinds of files", () => {
  assert.deepEqual(["a.PDF", "b.docx", "c.zip", "d.m", "e.exe", ".pdf", "pdf", "", null].map(filetext.kind),
    ["pdf", "office", "zip", "text", null, null, null, null, null]);
  assert.equal(filetext.readable("lab.pptx"), true);
  assert.equal(filetext.readable("lab.ppt"), false);
});

test("text of each kind", async () => {
  const cases = [
    [makeZip({"lab/model.slx": "x", "lab/run.m": "y", "empty/": ""}), "lab.zip",
      "Files in this zip: lab/model.slx; lab/run.m"],
    [Buffer.from("x = 1;  % å\n\nplot(x)"), "a.m", "x = 1; % å plot(x)"],
    [Buffer.from([0]), "a.exe", ""],
    [Buffer.from("hello"), "fake.pdf", ""],
    [Buffer.from("hello"), "fake.docx", ""],
    [Buffer.from("hello"), "fake.zip", ""],
    [makePdf("Lab 2 (part 1)"), "a.pdf", "Lab 2 (part 1)"],
    [makeDocx(), "a.docx", "Lab 2: Filters Prepare before <script> the lab."],
  ];
  for (const [bytes, name, expected] of cases) {
    assert.equal(filetext.extract(bytes, name), expected, name);
    assert.equal(await filetext.extractBlob(new Blob([bytes]), name), expected, `${name} as a Blob`);
    assert.equal(await filetext.text(bytes, name), expected, `${name}, async`);
  }
  assert.equal(filetext.extract(Buffer.from("word ".repeat(5000)), "long.txt", 100).length, 100);
  const many = makeZip(Object.fromEntries(Array.from({length: 65}, (_, i) => [`f${i}`, ""])));
  assert.ok(filetext.extract(many, "a.zip").endsWith("; f59 … and 5 more"));
});

test("text files in old encodings", () => {
  assert.equal(filetext.decodeText(Buffer.from([0x52, 0xE4, 0x80])), "Rä€");
  assert.equal(filetext.decodeText(Buffer.from([0x81, 0x80])), "\x81\x80");
  assert.equal(filetext.decodeText(Buffer.from("\ufeffå")), "\ufeffå");
});

const THEIRS = `
import base64, os, pathlib, tempfile, filetext
folder = tempfile.mkdtemp()
out = []
for i, (name, raw, limit) in enumerate(data):
    path = pathlib.Path(folder) / f"{i}-{name}"
    path.write_bytes(base64.b64decode(raw))
    try:
        out.append(filetext.text(path, name, limit, remember=False))
    except Exception:  # on some damaged files Python stops with an error; here they just have no text
        out.append(False)
    path.unlink()
os.rmdir(folder)
`;

async function compare(cases) {
  const theirs = python(THEIRS, cases.map(([name, raw, limit]) => [name, Buffer.from(raw).toString("base64"), limit]));
  const differ = [];
  for (const [i, [name, raw, limit]] of cases.entries()) {
    if (theirs[i] === false) continue;
    if (filetext.extract(raw, name, limit) !== theirs[i]) differ.push(i);
    if (await filetext.extractBlob(new Blob([raw]), name, limit) !== theirs[i]) differ.push(`blob ${i}`);
  }
  return {differ, good: theirs.filter(Boolean).length, stopped: theirs.filter((t) => t === false).length};
}

test("same text as Python", {skip: noPython}, async () => {
  const cases = [];
  const files = [["a.docx", makeDocx()], ["b.PPTX", makePptx()], ["c.xlsx", makeXlsx()], ["d.pdf",
    makePdf("Räkna \x93")],
    ["e.zip", makeZip({"a/å.txt": "x", "b/": "", "__MACOSX/c": "y"})],
    ["f.zip", makeZip(Object.fromEntries(Array.from({length: 70}, (_, i) => [`file${i}.txt`, "x"])))],
    ["g.txt", Buffer.from("\ufeffRä\u0085kna 😀😀  på\u00a0\u2003\x1c x\0y")], ["h.csv", Buffer.from("r\xe4t;\x93x\x94",
      "latin1")],
    ["i.m", Buffer.from("r\xe4t \x81", "latin1")], ["j.html", Buffer.from("<b>x</b>")], ["k.bin", Buffer.from("x")],
    ["l.txt", Buffer.alloc(0)], ["m.txt", Buffer.from("å".repeat(100))]];
  for (const [name, raw] of files) for (const limit of [1, 5, 7, 33, 4000]) cases.push([name, raw, limit]);
  let n = 1;
  for (const [name, raw] of files.slice(0, 6)) {
    for (let k = 0; k < 60; k++) {  // damaged ones
      const bytes = Buffer.from(raw);
      for (let i = 0; i <= k % 3; i++) bytes[(n = n * 48271 % 2147483647) % bytes.length] = n >> 8 & 255;
      cases.push([name, bytes, 4000]);
    }
  }
  const {differ, good, stopped} = await compare(cases);
  assert.ok(good > 150, `only ${good} have text`);
  assert.ok(stopped < 100, `Python stopped on ${stopped}`);
  assert.deepEqual(differ, []);
});

test("same text as Python for the user's own files", {
  skip: noPython || (existsSync(join(CANVAS_APP, "data", "files")) ? false : "no real files on this computer"),
}, async (t) => {
  const folder = join(CANVAS_APP, "data", "files");
  const names = readdirSync(folder, {recursive: true}).filter(filetext.readable);
  const cases = names.map((n) => [n.replace(/.*[\\/]/, ""), readFileSync(join(folder, n)), 200_000]);
  const {differ, good, stopped} = await compare(cases);
  assert.equal(stopped, 0);
  // (only counts are ever shown: the files are private)
  t.diagnostic(`${cases.length} files: ${good} with text, ${differ.length} differ`);
  assert.equal(differ.length, 0);
});

// ---------- the worker ----------
/** textworker.js in a Node thread, behind the parts of the browser's Worker that TextClient uses.
 *  `hang`: file names that make it hang, as a hostile file could; `crash`: names that stop the whole worker. */
class FakeWorker {
  static started = 0;
  static running = 0;

  constructor() {
    FakeWorker.started++;
    FakeWorker.running++;
    const url = new URL("../extension/backend/textworker.js", import.meta.url).href;
    this.thread = new Thread(`
      const {parentPort} = require("node:worker_threads");
      globalThis.self = {postMessage: (data, transfer) => parentPort.postMessage(data, transfer)};
      const ready = import(${JSON.stringify(url)});
      parentPort.on("message", async (data) => {
        await ready;
        if (data.args[1] === "hang.pdf") for (;;);
        if (data.args[1] === "crash.docx") throw new Error("crashed");
        self.onmessage({data});
      });`, {eval: true});
    this.thread.on("message", (data) => this.onmessage({data}));
    this.thread.on("error", () => this.onerror({}));
    this.thread.on("exit", () => FakeWorker.running--);
  }

  postMessage(data) {
    this.thread.postMessage(data);
  }

  terminate() {
    this.thread.terminate();
  }
}

/** What every client has to do, with a worker or without. */
async function works(client) {
  const zip = makeZip({"lab/a.txt": "hello", "b/": ""});
  for (const wrap of [(b) => new Uint8Array(b), (b) => new Blob([b])]) {
    const answers = await Promise.all([client.text(wrap(makePdf("Lab 2")), "a.pdf"), client.render(wrap(makeXlsx()),
      "a.xlsx"),
      client.zipEntries(wrap(zip)), client.names(wrap(zip)), client.zipRead(wrap(zip), 0)]);
    assert.equal(answers[0], "Lab 2");
    assert.ok(answers[1].startsWith("<h3>Measurements</h3><table>"));
    assert.deepEqual(answers[2], [{index: 0, name: "lab/a.txt", size: 5}]);
    assert.deepEqual(answers[3], ["lab/a.txt"]);
    assert.equal(answers[4][0], "a.txt");
    assert.equal(Buffer.from(answers[4][1]).toString(), "hello");
  }
  const bad = Buffer.from("not a zip");
  await assert.rejects(client.render(bad, "a.docx"), {name: "OfficeError", message: /damaged/});
  await assert.rejects(client.zipRead(zip, 7), {name: "OfficeError", message: "There's no such file in this zip."});
  await assert.rejects(client.names(bad), {name: "ZipNamesError"});
  assert.equal(await client.text(bad, "a.pdf"), "");
}

test("client without a worker", () => works(new TextClient({start: null})));

test("client with a worker", async () => {
  const client = new TextClient({start: () => new FakeWorker()}), before = FakeWorker.started;
  await works(client);
  assert.equal(FakeWorker.started, before + 1, "one worker for everything");
  // the caller's own bytes stay usable
  const bytes = new Uint8Array(makePdf("Mine"));
  await client.text(bytes, "a.pdf");
  assert.equal(await client.text(bytes, "a.pdf"), "Mine");
  client.stop();
});

test("a file that hangs or crashes the worker doesn't take the others with it", async () => {
  const client = new TextClient({start: () => new FakeWorker(), timeout: 1500}), before = FakeWorker.started;
  assert.equal(await client.text(makePdf("First"), "a.pdf"), "First");
  const hangs = client.text(makePdf("x"), "hang.pdf"), renders = client.render(makeDocx(), "hang.pdf");
  const after = client.text(makePdf("After"), "a.pdf");
  await assert.rejects(renders, {name: "OfficeError", message: "This file takes too long to read."});
  assert.equal(await hangs, "", "no text from it");
  assert.equal(await after, "After", "waiting doesn't count as working");
  await assert.rejects(client.render(makeDocx(), "crash.docx"), {name: "OfficeError"});
  assert.equal(await client.text(makePdf("Again"), "a.pdf"), "Again");
  assert.equal(FakeWorker.started, before + 4);
  client.stop();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(FakeWorker.running, 0, "stopped workers are really gone");
});

test("a browser that won't start the worker: read here instead", async () => {
  await works(new TextClient({start: () => { throw new Error("blocked"); }}));
  await works(new TextClient({start: () => {
    const worker = {postMessage: () => setTimeout(() => worker.onerror({}), 5), terminate() {}};
    return worker;
  }}));
});
