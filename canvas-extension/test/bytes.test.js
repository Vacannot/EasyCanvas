// inflate.js, zip.js, zipnames.js and xml.js: what they read, and that they read it as Python does.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {test} from "node:test";
import zlib from "node:zlib";

import {inflate, inflateStatus} from "../extension/backend/inflate.js";
import {parseXML, XMLError} from "../extension/backend/xml.js";
import {BadZipFile, crc32, decodeName, openZip, openZipBlob} from "../extension/backend/zip.js";
import * as zipnames from "../extension/backend/zipnames.js";
import {makeZip} from "./fakecanvas.js";
import {expected} from "./expected.js";

const b64 = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
const unb64 = (text) => new Uint8Array(Buffer.from(text, "base64"));
const sameBytes = (a, b, why) => assert.ok(Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0, why);

/** Random numbers that are the same on every run. */
function dice(seed) {
  return (n) => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) % n;
  };
}

/** Bytes with some repetition in them, `letters` different ones. */
function sample(roll, size, letters) {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i++) out[i] = i > 40 && roll(3) === 0 ? out[i - 1 - roll(40)] : roll(letters);
  return out;
}

// ---------- inflate ----------
test("inflate: every level and strategy gives the original back", () => {
  const roll = dice(1);
  for (let k = 0; k < 250; k++) {
    const data = sample(roll, k < 5 ? k : roll(30000), 1 + roll(256));
    const options = {level: k % 10, strategy: k % 5, memLevel: 1 + k % 9};
    sameBytes(inflate(zlib.deflateSync(data, options), {strict: true}), data, `zlib ${k}`);
    sameBytes(inflate(zlib.deflateRawSync(data, options), {strict: true, zlib: false}), data, `raw ${k}`);
  }
});

test("inflate: cut off, damaged and too big", () => {
  const data = Buffer.from("The quick brown fox jumps over the lazy dog. ".repeat(500));
  const packed = zlib.deflateSync(data);
  const half = inflate(packed.subarray(0, packed.length >> 1));
  assert.ok(half.length > 0 && half.length < data.length);
  sameBytes(half, data.subarray(0, half.length), "the start is right");
  assert.throws(() => inflate(packed.subarray(0, packed.length >> 1), {strict: true}), /too early/);
  assert.equal(inflateStatus(packed.subarray(0, -2)).status, "cut");
  assert.equal(inflateStatus(Buffer.from("hello")).status, "damaged");
  assert.equal(inflateStatus(new Uint8Array(0)).status, "cut");
  const wrongSum = Buffer.from(packed);
  wrongSum[wrongSum.length - 1] ^= 1;
  assert.equal(inflateStatus(wrongSum).status, "damaged");

  sameBytes(inflate(packed, {maxOutput: 100}), data.subarray(0, 100), "stops at maxOutput");
  assert.equal(inflate(packed, {maxOutput: data.length, strict: true}).length, data.length, "exactly fits");
  assert.throws(() => inflate(packed, {maxOutput: data.length - 1, strict: true}), /too big/);
  const bomb = zlib.deflateSync(Buffer.alloc(100_000_000));
  const some = inflate(bomb, {maxOutput: 1000});
  assert.equal(some.buffer.byteLength, 1000, "no more memory than asked for");
});

test("inflate: fast enough for big files", () => {
  const data = sample(dice(2), 8_000_000, 90), packed = zlib.deflateSync(data);
  const start = performance.now();
  const out = inflate(packed);
  const ms = performance.now() - start;
  assert.equal(out.length, data.length);
  assert.ok(ms < 800, `8 MB took ${ms.toFixed(0)} ms`);  // (10 MB/s; normally it's over 100)
});

test("inflate: same as Python's zlib on cut and damaged streams", () => {
  const roll = dice(3), cases = [];
  for (let k = 0; k < 1500; k++) {
    const packed = Buffer.from(zlib.deflateSync(sample(roll, roll(3000), 1 + roll(256)),
      {level: k % 10, strategy: k % 5}));
    const changed = roll(2) ? packed.subarray(0, roll(packed.length + 1)) : packed;
    if (roll(3) === 0) for (let i = roll(3); i >= 0 && changed.length; i--) changed[roll(changed.length)] = roll(256);
    cases.push(b64(changed));
  }
  const theirs = expected("inflate", cases);
  const differ = cases.flatMap((c, i) => {
    const {data, status} = inflateStatus(unb64(c));
    return (status === "damaged" ? null : createHash("sha256").update(data).digest("hex").slice(0, 16)) === theirs[i] ? [] : [i];
  });
  assert.ok(theirs.filter((t) => t === null).length > 100, "some are damaged");
  assert.deepEqual(differ, []);
});

// ---------- zip ----------
test("zip: list and read", async () => {
  const bytes = new Uint8Array(makeZip({"lab/readme.txt": "hello", "lab/": "", "lab/Rä.txt": "x".repeat(5000)}));
  for (const zip of [openZip(bytes), await openZipBlob(new Blob([bytes]))]) {
    assert.deepEqual(zip.entries.map((e) => [e.index, e.name, e.size, e.is_dir]),
      [[0, "lab/readme.txt", 5, false], [1, "lab/", 0, true], [2, "lab/Rä.txt", 5000, false]]);
    assert.deepEqual(Object.keys(zip.entries[0]),
      ["index", "name", "size", "compressed_size", "method", "encrypted", "is_dir"]);
    sameBytes(await zip.read(0), Buffer.from("hello"));
    assert.equal(zip.find("lab/Rä.txt"), 2);
    assert.equal(zip.find("nope"), -1);
    await assert.rejects(async () => zip.read(2, 4999), BadZipFile, "over the limit: not unpacked");
    await assert.rejects(async () => zip.read(9), BadZipFile);
  }
  assert.throws(() => openZip(Buffer.from("not a zip")), BadZipFile);
  await assert.rejects(openZipBlob(new Blob(["not a zip"])), BadZipFile);
  assert.equal(crc32(Buffer.from("123456789")), 0xCBF43926);
});

test("zip: a size that lies can't unpack to more than it says", () => {
  const bytes = new Uint8Array(makeZip({"a": "0".repeat(100000)}));
  const at = Buffer.from(bytes).indexOf("PK\x01\x02");
  new DataView(bytes.buffer).setUint32(at + 24, 10, true);
  assert.throws(() => openZip(bytes).read(0), BadZipFile);
});

test("zip: a Blob is read in parts", async () => {
  const roll = dice(7), big = Buffer.alloc(3_000_000).map(() => roll(256));
  const bytes = makeZip({"big.bin": big, "small.txt": "small"});
  let read = 0;
  const blob = new Blob([bytes]), slice = blob.slice.bind(blob);
  blob.slice = (from, to) => {
    const part = slice(from, to);
    read += part.size;
    return part;
  };
  const zip = await openZipBlob(blob);
  assert.equal(Buffer.from(await zip.read(1)).toString(), "small");
  assert.ok(read < 400_000, "not the whole file");
});

/** What we make of it, in the snippet's shape. */
async function look(open) {
  let zip;
  try {
    zip = await open();
  } catch (e) {
    assert.ok(e instanceof BadZipFile, `${e.name} instead of BadZipFile`);
    return null;
  }
  const files = [];
  for (const e of zip.entries) {
    let data = null;
    try {
      data = b64(await zip.read(e.index));
    } catch (error) {
      assert.ok(error instanceof BadZipFile, `${error.name} instead of BadZipFile`);
    }
    files.push([e.name, e.size, e.compressed_size, e.method, e.is_dir, data]);
  }
  return files;
}

test("zip: same as Python's zipfile, damaged ones included", async () => {
  const cases = expected("zip"), differ = [];
  let good = 0;
  for (const [i, [raw, theirs]] of cases.entries()) {
    const bytes = unb64(raw);
    // the one difference: bzip2 and LZMA inside a zip aren't unpacked here
    for (const file of theirs ?? []) if (file[3] === 12 || file[3] === 14) file[5] = null;
    if (theirs?.some((f) => f[5] !== null)) good++;
    const ours = await look(() => openZip(bytes)), fromBlob = await look(() => openZipBlob(new Blob([bytes])));
    if (JSON.stringify(ours) !== JSON.stringify(theirs)) differ.push(i);
    if (JSON.stringify(fromBlob) !== JSON.stringify(theirs)) differ.push(`blob ${i}`);
  }
  assert.ok(good > 500, "many can still be read");
  assert.deepEqual(differ, []);
});

test("zip: old file name encoding", () => {
  const all = Uint8Array.from({length: 256}, (_, i) => i);
  assert.equal(decodeName(all, 0), expected("cp437"));
});

// ---------- the names in a zip ----------
/** A zip whose files don't compress, so the table of contents sits far from the start. */
function zipOfNames(names) {
  const roll = dice(5);
  return makeZip(Object.fromEntries(names.map((n) => [n, n.endsWith("/") ? "" : Buffer.alloc(2000).map(() =>
    roll(256))])));
}

function reader(data) {
  const reads = [];
  const readRange = async (start, n) => {
    reads.push(n);
    const part = start < 0 ? data.subarray(start) : data.subarray(start, start + n);
    return {data: new Uint8Array(part.subarray(0, n)), total: data.length};
  };
  return [readRange, reads];
}

test("zipnames: names from the end only", async () => {
  const names = [...Array.from({length: 60}, (_, i) => `lab2/part${i}/run.m`), "lab2/", "ReportsTemplates/rapport.docx",
    "Rä.txt"];
  const data = zipOfNames(names), [readRange, reads] = reader(data);
  assert.ok(data.length > zipnames.TAIL, "a zip bigger than what's read");
  assert.deepEqual(await zipnames.peek(readRange), names.filter((n) => !n.endsWith("/")));
  assert.deepEqual(reads, [zipnames.TAIL], "one request, for the end only");
  assert.deepEqual(zipnames.local(data), names.filter((n) => !n.endsWith("/")));
  assert.deepEqual(await zipnames.localBlob(new Blob([data])), names.filter((n) => !n.endsWith("/")));
});

test("zipnames: a table of contents longer than the first read: one more request for exactly the table", async () => {
  const names = Array.from({length: 450}, (_, i) => `folder-with-a-long-name-${i}/${"x".repeat(120)}${i}.txt`);
  const [readRange, reads] = reader(zipOfNames(names));
  assert.equal((await zipnames.peek(readRange)).length, zipnames.MAX_NAMES);
  assert.equal(reads.length, 2);
  assert.ok(reads[0] + reads[1] < 200_000);
});

test("zipnames: not a zip, and the short line of names", async () => {
  const name = {name: "ZipNamesError"};
  await assert.rejects(zipnames.peek(reader(Buffer.from("just some text".repeat(100)))[0]), name);
  await assert.rejects(zipnames.peek(async () => ({data: new Uint8Array(3), total: null})), name);
  assert.throws(() => zipnames.local(Buffer.from("just some text")), name);
  assert.equal(zipnames.summary(["a.m", "b.m", "c.m"], 10), "a.m; b.m; … and 1 more");
});

test("zipnames: same as Python", async () => {
  const cases = expected("zipnames");
  const differ = [];
  for (const [i, [raw, ...theirs]] of cases.entries()) {
    const bytes = unb64(raw), ours = [];
    for (const job of [() => zipnames.peek(reader(bytes)[0]), () => zipnames.local(bytes)]) {
      try {
        const names = await job();
        ours.push(names, zipnames.summary(names, 40));
      } catch (e) {
        assert.equal(e.name, "ZipNamesError");
        ours.push(null, null);
      }
    }
    if (JSON.stringify(ours) !== JSON.stringify(theirs)) differ.push(i);
  }
  assert.deepEqual(differ, []);
});

// ---------- xml ----------
test("xml: the tree, find and iter", () => {
  const ns = {a: "urn:a", b: "urn:b"};
  const root = parseXML(`<?xml version="1.0"?><!-- hi --><a:doc xmlns:a="urn:a" xmlns="urn:b" x="1 &amp; 2" a:y='q"'>
    one<p>two<b/>three</p>four<!-- x -->five<a:p><p><![CDATA[<raw> & ]]>&#229;&#xe4;</p></a:p></a:doc>\n`);
  assert.equal(root.tag, "{urn:a}doc");
  assert.deepEqual(root.attrs, {x: "1 & 2", "{urn:a}y": 'q"'});
  assert.equal(root.children[0].tail, "fourfive");
  assert.equal(root.children[0].children[0].tail, "three");
  assert.equal(root.find("a:p/b:p", ns).text, "<raw> & åä");
  assert.equal(root.find("a:p/a:p", ns), null);
  assert.equal(root.findall(".//b:p", ns).length, 2);
  assert.equal(root.find(".//a:p/b:p", ns).text, "<raw> & åä");
  assert.deepEqual(root.iter("{urn:b}p").map((p) => p.text), ["two", "<raw> & åä"]);
  assert.deepEqual(root.iter().map((e) => e.local), ["doc", "p", "b", "p", "p"]);
  assert.equal(root.get("nope"), null);
});

test("xml: nothing that makes a small file huge", () => {
  assert.throws(() => parseXML('<!DOCTYPE a [<!ENTITY b "bbbb">]><a>&b;</a>'), XMLError);
  assert.throws(() => parseXML("<a>".repeat(5000) + "</a>".repeat(5000)), XMLError);
  assert.throws(() => parseXML("<a>&b;</a>"), XMLError);
});

test("xml: same as Python's ElementTree, damaged ones included", () => {
  const roll = dice(6);
  const good = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<w:d xmlns:w="urn:w" w:a="1"><w:p>å&lt;b&gt;</w:p>\r\n</w:d>',
    '<a x="1\n2\t3&#10;4" y=\'"\'>t<b xmlns="urn:x"><c d="1"/><e xmlns=""/></b>u<!--c-->v<?pi x?>w</a><!-- end -->\n',
    '<a><![CDATA[x < y && z]]> &#x1F600; &quot;&apos;<b\n c = "d" /></a >', "<a xml:space='preserve'> </a>",
      "\ufeff<a/>",
    '<r xmlns:p="urn:1"><p:x p:a="1" a="2"/><q xmlns:p="urn:2"><p:x/></q><p:x/></r>', "<å é='1'>ö</å>", "<a.b-c:d/>",
  ];
  const bad = ["", " ", "x", "<a>", "<a></b>", "<a/><b/>", "<a b=1/>", "<a b='1' b='2'/>", "<a b='<'/>",
    "<a>&nbsp;</a>",
    "<a>]]></a>", "<a><!-- a -- b --></a>", "<p:a/>", "<a>&#0;</a>", "<a>\x01</a>", "<a>&amp</a>", "< a/>", "<a/>x",
    "<a b='1'c='2'/>", '<a xmlns:p=""/>', '<a xmlns:p="u" xmlns:q="u" p:x="1" q:x="2"/>', "<1a/>",
      " <?xml version='1.0'?><a/>",
    "<a>&#xD800;</a>", "<a>&#x110000;</a>", "<a></a", "<a b='1", "<![CDATA[x]]><a/>", "<a><?x</a>",
      "<a:b:c xmlns:a='u'/>"];
  const cases = [...good, ...bad].map((t) => Buffer.from(t));
  const letters = "<>&;\"'=/!?-[]: ax1\n";
  for (let k = 0; k < 4000; k++) {
    const text = [...good[roll(good.length)]];
    for (let i = roll(3); i >= 0; i--) text.splice(roll(text.length), roll(2), roll(4) ? letters[roll(letters.length)]
      : "");
    cases.push(Buffer.from(text.join("")));
  }
  cases.push(Buffer.from([0xFF, 0xFE, ...Buffer.from("<a>å</a>", "utf16le")]), Buffer.from("<a>\xe5</a>", "latin1"),
    Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><a>\xe5</a>', "latin1"));
  const theirs = expected("xml", cases.map(b64));
  const dump = (e) => [e.tag, Object.entries(e.attrs).sort(([a], [b]) => a < b ? -1 : 1), e.text, e.tail,
    e.children.map(dump)];
  const differ = [];
  cases.forEach((c, i) => {
    let ours = null;
    try {
      ours = dump(parseXML(new Uint8Array(c)));
    } catch (e) {
      assert.equal(e.name, "XMLError");
    }
    if (JSON.stringify(ours) !== JSON.stringify(theirs[i])) differ.push(i);
  });
  assert.ok(theirs.filter(Boolean).length > 600, `only ${theirs.filter(Boolean).length} can still be read`);
  assert.deepEqual(differ.map((i) => cases[i].toString()), []);
});
