// pdftext.js: the text of a PDF.
import assert from "node:assert/strict";
import {existsSync, readdirSync, readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import zlib from "node:zlib";

import * as pdftext from "../extension/backend/pdftext.js";
import {CANVAS_APP, noPython, python} from "./parity.js";

const latin1 = (text) => Buffer.from(text, "latin1");

/** A stream object's body. */
function stream(data, {compress = false, entries = "", length = true} = {}) {
  const bytes = compress ? zlib.deflateSync(latin1(data)).toString("latin1") : data;
  return `<< ${length ? `/Length ${bytes.length}` : "/Length 99 0 R"}${compress ? " /Filter /FlateDecode"
    : ""} ${entries} >>\n`
    + `stream\n${bytes}\nendstream`;
}

/** A PDF of these objects (numbered from 1). */
function pdfOf(objects, trailer = "<< /Root 1 0 R >>") {
  return latin1("%PDF-1.4\n" + objects.map((body, i) => `${i + 1} 0 obj\n${body}\nendobj\n`).join("")
    + `trailer\n${trailer}\n%%EOF\n`);
}

/** test_app.py's make_pdf: one page whose content stream is `content`. cmap: a ToUnicode table. */
function makePdf(content, {compress = false, cmap = null, fontType = "Type1"} = {}) {
  const font = `<< /Type /Font /Subtype /${fontType} /BaseFont /Helvetica`
    + (cmap ? " /ToUnicode 6 0 R >>" : " /Encoding /WinAnsiEncoding >>");
  return pdfOf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    stream(content, {compress}), font, ...(cmap ? [stream(cmap, {compress})] : [])]);
}

test("plain text", () => {
  const pdf = makePdf("BT /F1 12 Tf 72 700 Td (Lab 2: Receptsok) Tj 0 -14 Td [(Use the files in) -250 "
    + "(ReportsTemplates.zip)] TJ T* (Due \\(soon\\)) Tj ET");
  assert.equal(pdftext.text(pdf), "Lab 2: Receptsok\nUse the files in ReportsTemplates.zip\nDue (soon)");
  assert.equal(pdftext.text(pdf, 5), "Lab 2");
});

test("compressed, with two-byte codes and a font table (Word and LaTeX)", () => {
  const cmap = "/CIDInit /ProcSet findresource begin 1 begincodespacerange <0000> <FFFF> endcodespacerange "
    + "3 beginbfchar <0001> <00E5> <0002> <00E4> <0003> <00F6> endbfchar "
    + "1 beginbfrange <0010> <0012> <0041> endbfrange endcmap";
  const pdf = makePdf("BT /F1 1 Tf 12 0 0 12 72 700 Tm <0010001100120001> Tj 12 0 0 12 72 686 Tm <00020003> Tj ET",
    {compress: true, cmap, fontType: "Type0"});
  assert.equal(pdftext.text(pdf), "ABCå\näö");
});

test("not a PDF, protected, and pages without text", () => {
  const error = {name: "PDFError"};
  assert.throws(() => pdftext.text(Buffer.from("hello")), error);
  assert.throws(() => pdftext.text(new Uint8Array(pdftext.MAX_BYTES + 1)), error);
  assert.throws(() => pdftext.text(pdfOf(["<< /Type /Catalog >>"], "<< /Root 1 0 R /Encrypt 5 0 R >>")), error);
  assert.equal(pdftext.text(makePdf("q 100 0 0 100 0 0 cm Q")), "", "a page with no text");
});

test("files made to break a reader end quickly", () => {
  const start = performance.now();
  const throws = (pdf) => {
    try {
      return pdftext.text(pdf);
    } catch (e) {
      assert.equal(e.name, "PDFError");
      return null;
    }
  };
  throws(makePdf("[".repeat(100_000)));
  throws(makePdf("BT " + ")".repeat(100_000) + "(x) Tj"));
  throws(pdfOf(["[".repeat(100_000)]));
  // a page tree and a form that contain themselves
  assert.equal(throws(pdfOf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [2 0 R 2 0 R 2 0 R] >>"])),
    "");
  throws(pdfOf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] >>",
    "<< /Type /Page /Contents 4 0 R /Resources << /XObject << /X 4 0 R >> >> >>",
    stream("/X Do /X Do (a) Tj", {entries: "/Subtype /Form"})]));
  // thousands of streams without an end
  throws(latin1("%PDF-1.4\n" + "1 0 obj<<>>stream\n".repeat(100_000)));
  // 300 MB of nothing in a small stream
  const bomb = zlib.deflateSync(Buffer.alloc(300_000_000, " ")).toString("latin1");
  throws(pdfOf(["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] >>",
    "<< /Type /Page /Contents 4 0 R >>",
    `<< /Length ${bomb.length} /Filter /FlateDecode >>\nstream\n${bomb}\nendstream`]));
  assert.ok(performance.now() - start < 10_000);
});

test("cut counts characters as Python does", () => {
  assert.equal(pdftext.cut("a😀b😀c", 3), "a😀b");
  assert.equal(pdftext.cut("abc", 5), "abc");
  assert.equal(pdftext.charCount("a😀b"), 3);
});

const THEIRS = `
import base64, os, tempfile, pdftext
out = []
path = os.path.join(tempfile.mkdtemp(), "x.pdf")
for raw, limit in data:
    with open(path, "wb") as f:
        f.write(base64.b64decode(raw))
    try:
        out.append(pdftext.text(path, limit))
    except pdftext.PDFError:
        out.append(None)
    except Exception:
        out.append(False)  # Python stops with an error of its own
os.unlink(path)
os.rmdir(os.path.dirname(path))
`;

function compare(cases) {
  const theirs = python(THEIRS, cases.map(([raw, limit]) => [Buffer.from(raw).toString("base64"), limit]));
  const differ = [];
  cases.forEach(([raw, limit], i) => {
    let ours = null;
    try {
      ours = pdftext.text(new Uint8Array(raw), limit);
    } catch (e) {
      assert.equal(e.name, "PDFError", `${e.name} in case ${i}`);
    }
    if (theirs[i] !== false && ours !== theirs[i]) differ.push(i);
  });
  return {differ, theirs, good: theirs.filter((t) => t).length, stopped: theirs.filter((t) => t === false).length};
}

function dice(seed) {
  return (n) => {
    seed = Math.imul(seed, 1103515245) + 12345 | 0;
    return (seed >>> 8) % n;
  };
}

/** A PDF with a bit of everything, different every time. */
function anyPdf(roll) {
  const pick = (list) => list[roll(list.length)];
  const many = (n, make) => Array.from({length: roll(n)}, make).join("");
  const number = () => pick([String(roll(900)), `-${roll(400)}`, `${roll(50)}.${roll(99)}`, `-.${roll(9)}5`, "+3", "0",
    "12.", "-0"]);
  const hex = (n) => roll(16 ** n).toString(16).padStart(n, "0")[pick(["toUpperCase", "toLowerCase"])]();
  const string = () => pick([
    () => `(${many(5, () => pick(["Lab ", "\\(x\\)", "(in)", "\\344", "\\53", "\\7", "\\n", "\\\r\n", "\\\n", "\\q",
      "\xe5", "\x93", " ",
      "\r", "word", "\\\\"]))})`,
    () => `<${many(9, () => hex(2))}${pick(["", "", " ", "\n"])}>`, () => `<${many(6, () => `00${hex(2)}`)}>`])();
  const command = () => pick([
    () => `/F${1 + roll(5)} ${number()} Tf`, () => `${string()} Tj`, () => `${string()} Tj`, () => `${string()} '`,
    () => `1 2 ${string()} "`, () => `[${many(6, () => pick([string, number])() + " ")}] TJ`, () =>
      `${number()} ${number()} Td`,
    () => `${number()} ${number()} TD`, () => `${number()} 0 0 ${number()} ${number()} ${number()} Tm`, () => "T*",
      () => "ET", () => "BT",
    () => `/X${1 + roll(3)} Do`, () => "BI /W 2 ID \x01\xff(EI", () => "% a comment (\n", () =>
      `/P <</MCID ${roll(9)}/A[/B 1 0 R]>> BDC`,
    () => many(230, () => "1 "), () => pick([")", "}", "{", ">", "]", "true", "/a#20b", "/#zz"]), () =>
      `${number()}${string()}Tj`])();
  const content = () => many(30, () => command() + pick([" ", "\n", "\r\n", "\t"]));
  const table = () => {
    const wide = roll(3) ? 4 : 2, code = () => hex(wide);
    const range = () => {
      const a = roll(16 ** wide - 40), b = a + roll(30), h = (x) => x.toString(16).padStart(wide, "0");
      return `<${h(a)}> <${h(b)}> ${pick([() => `<${hex(4)}>`, () => `<00660069${hex(4)}>`, () => `<${hex(2)}>`, () =>
        "<D800>",
        () => `[${many(9, () => `<00${hex(2)}> `)}]`])()}\n`;
    };
    return `${roll(4) ? `1 begincodespacerange <${"0".repeat(wide)}> <${"F".repeat(wide)}> endcodespacerange\n` : ""}`
      + `9 beginbfchar\n${many(40, () => `<${code()}> <${pick([hex(4), `${hex(4)}${hex(4)}`, "D83DDE00", "",
      hex(2)])}>\n`)}endbfchar\n`
      + `9 beginbfrange\n${many(12, range)}endbfrange`;
  };
  const packed = () => ({compress: roll(2) === 0, length: roll(4) !== 0});
  const fonts = "/Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R /F4 << /Subtype /TrueType >> >>";
  const objects = [
    roll(12) ? "<< /Type /Catalog /Pages 2 0 R >>" : "<< /Type /Nothing >>",
    `<< /Type /Pages /Kids [3 0 R ${roll(2) ? "9 0 R" : ""} ${roll(3) ? ""
      : "<< /Kids [3 0 R] >>"}] /Resources << ${fonts} >> >>`,
    `<< /Type /Page ${pick([`/Resources << ${fonts} /XObject << /X1 8 0 R /X2 10 0 R >> >>`, "",
      "/Resources << >>"])} /Contents ${
      pick(["4 0 R", "[4 0 R 12 0 R]", "[4 0 R 99 0 R 11 0 R]"])} >>`,
    stream(content(), packed()),
    `<< /Type /Font /Subtype /Type1 /Encoding << /Differences [ 65 /a /b /adieresis ${pick(["",
      "/fi /uni00E5 /u1F600 /.notdef"])
    } 97 /space /one /endash ] >> >>`,
    "<< /Subtype /Type0 /ToUnicode 13 0 R >>", "<< /Subtype /TrueType /ToUnicode 14 0 R >>",
    stream(content(), {...packed(), entries: `/Subtype /Form ${pick(["", "/Resources << >>", "/Resources 15 0 R"])}`}),
    "<< /Type /Page /Contents 12 0 R >>",
    stream(content(), {...packed(), entries: "/Subtype /Image"}), "12 0 R", stream(content(), packed()),
    stream(table(), packed()), stream(table(), packed()), `<< ${fonts} /XObject << /X1 8 0 R /X3 8 0 R >> >>`,
  ];
  if (roll(3) === 0) {  // some of them inside an object stream (and not outside it), maybe behind a PNG predictor
    const inside = [2, 3, 5, 6, 7, 9, 15].filter(() => roll(2));
    const bodies = inside.map((n) => objects[n - 1]);
    let at = 0;
    const header = inside.map((n, i) => {
      const here = at;
      at += bodies[i].length + 1;
      return `${n} ${here}`;
    }).join(" ") + " ";
    for (const n of inside) objects[n - 1] = null;
    let body = latin1(header + bodies.join("\n"));
    let parms = "";
    if (roll(2)) {
      const columns = 1 + roll(7);
      body = Buffer.concat([body, Buffer.alloc((columns - body.length % columns) % columns, 32)]);
      const rows = [];
      for (let r = 0; r * columns < body.length; r++) {
        const kind = roll(5), row = Buffer.alloc(columns + 1);
        row[0] = kind;
        for (let j = 0; j < columns; j++) {
          const k = r * columns + j, a = j ? body[k - 1] : 0, b = r ? body[k - columns] : 0, c = r && j
            ? body[k - columns - 1] : 0;
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          row[j + 1] = body[k] - [0, a, b, a + b >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][kind];
        }
        rows.push(row);
      }
      body = Buffer.concat(rows);
      parms = `/DecodeParms << /Predictor 12 /Columns ${columns} >>`;
    }
    objects.push(stream(body.toString("latin1"), {compress: true,
      entries: `/Type /ObjStm /N ${inside.length} /First ${header.length} ${parms}`}));
  }
  return latin1(`%PDF-1.5\n${objects.map((o, i) => o === null ? "" : `${i + 1} 0 obj${pick(["\n", " ",
    "\r\n"])}${o}\nendobj\n`).join("")}`
    + "trailer << /Root 1 0 R >>\n%%EOF");
}

test("same text as Python for all kinds of PDFs, damaged ones included", {skip: noPython}, () => {
  const roll = dice(11), cases = [];
  for (let i = 0; i < 900; i++) {
    let raw = anyPdf(roll);
    if (i % 3 === 2) {
      for (let k = roll(6); k >= 0; k--) raw[roll(raw.length)] = roll(256);
      if (roll(4) === 0) raw = raw.subarray(0, roll(raw.length));
    }
    cases.push([raw, roll(3) ? null : 1 + roll(80)]);
  }
  const {differ, good, stopped} = compare(cases);
  assert.ok(good > 600, `only ${good} have text`);
  assert.ok(stopped < 100, `Python stopped on ${stopped}`);
  assert.deepEqual(differ, []);
});

test("same text as Python for the user's own files", {
  skip: noPython || (existsSync(join(CANVAS_APP, "data", "files")) ? false : "no real files on this computer"),
}, (t) => {
  const folder = join(CANVAS_APP, "data", "files");
  const names = readdirSync(folder, {recursive: true}).filter((n) => /\.pdf$/i.test(n));
  if (!names.length) return t.skip("no PDFs among them");
  const files = names.map((n) => readFileSync(join(folder, n))).filter((raw) => raw.length <= pdftext.MAX_BYTES);
  const {differ, good} = compare(files.flatMap((raw) => [[raw, null], [raw, 600]]));
  // (only counts are ever shown: the files are private)
  t.diagnostic(`${files.length} files, each whole and cut: ${good} with text, ${differ.length} differ`);
  assert.equal(differ.length, 0, `${differ.length} of ${files.length * 2} answers differ`);
});
