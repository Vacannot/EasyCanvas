// office.js: Word, PowerPoint and Excel files to HTML, and files inside zips.
import assert from "node:assert/strict";
import {existsSync, readdirSync, readFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";

import {clean} from "../extension/backend/content.js";
import * as office from "../extension/backend/office.js";
import {makeZip} from "./fakecanvas.js";
import {CANVAS_APP, noPython, python} from "./parity.js";

const BASE = "https://canvas.example.edu";
const PNG = Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001080600000"
  + "01f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082", "hex");
const COMMON = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
  + 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
const W = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ${COMMON}`;
const P = `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ${COMMON}`;
const S = `xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ${COMMON}`;
const relations = (targets) => '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
  + Object.entries(targets).map(([id, target]) => `<Relationship Id="${id}" Target="${target}"/>`).join("")
  + "</Relationships>";

const docx = (body, more = {}) => makeZip({
  "word/document.xml": `<w:document ${W}><w:body>${body}</w:body></w:document>`,
  "word/_rels/document.xml.rels": relations({rId5: "media/image1.png", rId6: "../word/media/drawing.emf",
    rId7: "/word/media/image1.png"}),
  "word/media/image1.png": PNG, "word/media/drawing.emf": "x", ...more,
});

const para = (text, props = "") => `<w:p>${props && `<w:pPr>${props}</w:pPr>`}<w:r><w:t>${text}</w:t></w:r></w:p>`;
const DOCX = docx(para("Lab 2: Filters", '<w:pStyle w:val="Heading1"/>')
  + "<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Prepare</w:t></w:r><w:r><w:t xml:space=\"preserve\"> before &lt;script&gt; the lab."
  + "</w:t></w:r></w:p>"
  + para("Read chapter 7", '<w:numPr><w:ilvl w:val="0"/></w:numPr>')
  + para("Bring a USB stick", '<w:numPr><w:ilvl w:val="0"/></w:numPr>')
  + `<w:tbl><w:tr><w:tc>${para("R")}</w:tc><w:tc>${para("1 kOhm")}</w:tc></w:tr></w:tbl>`
  + '<w:p><w:r><w:drawing><a:blip r:embed="rId5"/></w:drawing></w:r></w:p>');

function pptx(slides, notes = "") {
  const ids = slides.map((_, i) => i + 1);
  return makeZip({
    "ppt/presentation.xml": `<p:presentation ${P}><p:sldIdLst>${ids.map((i) => `<p:sldId r:id="rId${i}"/>`).join("")}`
      + "</p:sldIdLst></p:presentation>",
    "ppt/_rels/presentation.xml.rels": relations(Object.fromEntries(
      ids.map((i) => [`rId${i}`, `slides/slide${ids.length - i + 1}.xml`]))),  // not in file order
    ...Object.fromEntries(slides.map((body, i) => [`ppt/slides/slide${ids.length - i}.xml`,
      `<p:sld ${P}><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`])),
    [`ppt/slides/_rels/slide${ids.length}.xml.rels`]: relations({rId8: "../media/a.PNG",
      ...(notes && {rId9: "../notesSlides/notesSlide1.xml"})}),
    "ppt/media/a.PNG": PNG,
    "ppt/notesSlides/notesSlide1.xml": `<p:notes ${P}><p:cSld><p:spTree>${notes}</p:spTree></p:cSld></p:notes>`,
  });
}

const shape = (type, bullets) => `<p:sp><p:nvSpPr><p:nvPr>${type && `<p:ph type="${type}"/>`}</p:nvPr></p:nvSpPr><p:txBody>`
  + bullets.map(([level, text]) => `<a:p>${level === null ? ""
  : `<a:pPr lvl="${level}"/>`}<a:r><a:t>${text}</a:t></a:r></a:p>`)
    .join("") + "</p:txBody></p:sp>";

function xlsx(rows, {styles = "", shared = ["f (Hz)", "Gain"], sheets = 1} = {}) {
  const ids = Array.from({length: sheets}, (_, i) => i + 1);
  return makeZip({
    "xl/workbook.xml": `<workbook ${S}><sheets>${ids.map((i) =>
      `<sheet name="Measurements &amp; ${i}" r:id="rId${i}"/>`)
      .join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": relations(Object.fromEntries(ids.map((i) => [`rId${i}`, "worksheets/sheet1.xml"]))),
    "xl/sharedStrings.xml": `<sst ${S}>${shared.map((t) => `<si><t>${t}</t></si>`).join("")}</sst>`,
    "xl/worksheets/sheet1.xml": `<worksheet ${S}><sheetData>${rows}</sheetData></worksheet>`,
    ...(styles && {"xl/styles.xml": `<styleSheet ${S}>${styles}</styleSheet>`}),
  });
}
const STYLES = '<numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/><numFmt numFmtId="165" '
  + 'formatCode="0.00&quot; days&quot;[Red]\\d"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/>'
  + '<xf numFmtId="165"/><xf numFmtId="46"/><xf/></cellXfs>';

test("Word", () => {
  const out = office.render(DOCX, "lab.docx");
  assert.ok(out.includes("<h2>Lab 2: Filters</h2>"));
  assert.ok(out.includes("<strong>Prepare</strong>"));
  assert.ok(out.includes("&lt;script&gt;"), "text is escaped");
  assert.ok(out.includes("<ul><li>Read chapter 7</li><li>Bring a USB stick</li></ul>"));
  assert.ok(out.includes("<td>1 kOhm</td>"));
  assert.ok(out.includes('src="data:image/png;base64,'));
  assert.ok(clean(out, BASE, null).includes("data:image/png;base64,"), "the picture survives cleaning");
});

test("PowerPoint", () => {
  const notes = shape("sldNum", [[null, "1"]]) + shape("body", [[null, "Remember the log scale"]]);
  const out = office.render(pptx([shape("title", [[null, "Bode plots"]]) + shape("", [[0, "Magnitude"], [1, "in dB"]]),
    shape("ctrTitle", [[null, "Summary"]])], notes), "f3.pptx");
  assert.ok(out.indexOf("Bode plots") < out.indexOf("Summary"), "slides in the presentation's order");
  assert.ok(out.includes("<h6>Slide 1</h6><h3>Bode plots</h3>"));
  assert.ok(out.includes('<li style="margin-left: 1.2em">in dB</li>'));
  assert.ok(out.includes("<aside><b>Notes</b><p>Remember the log scale</p></aside>"));
});

test("Excel", () => {
  const out = office.render(xlsx('<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
    + '<row r="2"><c r="A2"><v>100</v></c><c r="C2"><v>0.30000000000000004</v></c></row>'
    + '<row r="3"><c r="A3" s="1"><v>46343.8</v></c><c r="B3" s="2"><v>46000</v></c></row>', {styles: STYLES}),
    "data.xlsx");
  assert.ok(out.includes("<h3>Measurements &amp; 1</h3>"));
  assert.ok(out.includes("<tr><td>f (Hz)</td><td>Gain</td></tr>"));
  assert.ok(out.includes("<tr><td>100</td><td></td><td>0.3</td></tr>"));
  assert.ok(out.includes("<tr><td>2026-11-17 19:12</td><td>2025-12-09</td></tr>"), "dates shown as dates");
  const wild = office.render(xlsx('<row><c s="1"><v>1e300</v></c><c r="B1" s="1"><v>soon</v></c></row>',
    {styles: STYLES}),
    "a.xlsx");
  assert.ok(wild.includes("<td>1e300</td><td>soon</td>"), "no calendar has that date: the cell as it is");
});

test("zips and damaged files", async () => {
  const zip = makeZip({"lab/readme.txt": "hello", "lab/": "", "lab/data.xlsx": "x"}), blob = new Blob([zip]);
  const error = {name: "OfficeError"};
  for (const entries of [office.zipEntries(zip), await office.zipEntriesBlob(blob)]) {
    assert.deepEqual(entries, [{index: 0, name: "lab/readme.txt", size: 5}, {index: 2, name: "lab/data.xlsx",
      size: 1}]);
  }
  for (const read of [async (i) => office.zipRead(zip, i), (i) => office.zipReadBlob(blob, i)]) {
    const [name, bytes] = await read(0);
    assert.deepEqual([name, Buffer.from(bytes).toString()], ["readme.txt", "hello"]);
    for (const index of [99, -1, 1, 0.5, "0"]) await assert.rejects(read(index), error);
  }
  assert.throws(() => office.zipEntries(Buffer.from("not a zip")), error);
  assert.throws(() => office.render(Buffer.from("not a zip"), "bad.docx"), error);
  assert.throws(() => office.render(makeZip({"a.txt": "x"}), "bad.docx"), error);
  assert.throws(() => office.render(DOCX, "lab.doc"), error);
  assert.throws(() => office.render(docx("<w:p>"), "bad.docx"), error);
  const damaged = Buffer.from(DOCX);
  damaged.fill(255, 60, 90);
  assert.throws(() => office.render(damaged, "bad.docx"), error);
});

test("a part that unpacks to more than 30 MB isn't read", () => {
  const error = {name: "OfficeError", message: /too big/};
  const big = makeZip({"word/document.xml": Buffer.alloc(31 * 1024 * 1024)});
  assert.throws(() => office.render(big, "bomb.docx"), error);
  assert.throws(() => office.zipRead(big, 0), error);
});

test("numbers with six digits that count, as Python writes them", {skip: noPython}, () => {
  const texts = ["0.30000000000000004", "123456.500000", "123457.500000", "1000005.000000", "0.00001234567",
    "-0.0000000",
    "99999.95000000", "999999.500000", "0.0001000000", "-12345678.123456", "2.5000005", "1234565.0000000",
      "0.000012345650"];
  for (let i = 1; i < 3000; i++) texts.push((Math.sin(i) * 10 ** (i % 14 - 6)).toFixed(6 + i % 9));
  const theirs = python(`out = [f"{float(t):.6g}" for t in data]`, texts);
  assert.deepEqual(texts.map(office.sixDigits), theirs);
});

const RENDER = `
import base64, io, office
out = []
for name, raw in data:
    try:
        out.append(office.render(io.BytesIO(base64.b64decode(raw)), name))
    except (ValueError, OverflowError):
        out.append(False)  # Python stops with an error of its own
    except Exception:
        out.append(None)
`;

function compare(cases) {
  const theirs = python(RENDER, cases.map(([name, raw]) => [name, Buffer.from(raw).toString("base64")]));
  const differ = [];
  cases.forEach(([name, raw], i) => {
    let ours = null;
    try {
      ours = office.render(raw, name);
    } catch (e) {
      assert.equal(e.name, "OfficeError");
    }
    if (theirs[i] !== false && ours !== theirs[i]) differ.push(i);
  });
  return {differ, good: theirs.filter((t) => t).length, stopped: theirs.filter((t) => t === false).length};
}

function dice(seed) {
  return (n) => {
    seed = Math.imul(seed, 1103515245) + 12345 | 0;
    return (seed >>> 8) % n;
  };
}

test("same HTML as Python for all kinds of content", {skip: noPython}, () => {
  const roll = dice(9), cases = [["lab.docx", DOCX]];
  const pick = (list) => list[roll(list.length)];
  const many = (n, make) => Array.from({length: roll(n)}, make).join("");
  const words = () => pick(["Mät", "a &lt; b", "&quot;x&apos;", " ", "", "\n tab\t", "&#x1F600;", "\u0085", "\u00a0",
    "&amp;amp;"]);
  const run = () => `<w:r>${pick(["", `<w:rPr>${pick(["<w:b/>", '<w:b w:val="0"/><w:i/>', '<w:i w:val="false"/>',
    '<w:b w:val="1"/>',
    "<w:b/><w:i/>"])}</w:rPr>`])}<w:t>${words()}</w:t>${pick(["", "<w:br/>", "<w:tab/><w:t>x</w:t>",
      "<w:instrText>no</w:instrText>"])}</w:r>`;
  const style = () => pick(["", "", '<w:numPr/>', ...["Heading1", "heading 3", "Rubrik9", "Title", "ListParagraph",
    "Liststycke",
    "Normal", "heading"].map((s) => `<w:pStyle w:val="${s}"/>`), "<w:pStyle/>"]);
  const picture = () => `<w:r><w:drawing><a:blip r:embed="${pick(["rId5", "rId6", "rId7",
    "rId99"])}"/></w:drawing></w:r>`;
  const block = (depth = 0) => roll(5) || depth > 2 ? `<w:p><w:pPr>${style()}</w:pPr>${many(4, run)}${roll(6) ? ""
    : picture()}</w:p>`
    : `<w:tbl>${many(3, () => `<w:tr>${many(4, () => `<w:tc><w:tcPr/>${many(3, () => block(depth
    + 1))}</w:tc>`)}</w:tr>`)}</w:tbl>`;
  for (let i = 0; i < 250; i++) cases.push(["a.docx", docx(many(9, () => block()) + pick(["", "<w:sectPr/>"]))]);

  const bullets = () => Array.from({length: roll(5)}, () => [pick([null, "", 0, 1, 2, 3, 5, 8]), words()]);
  const slide = () => many(5, () => pick([
    () => shape(pick(["", "title", "ctrTitle", "body", "sldNum"]), bullets()),
    () => `<p:pic><p:nvPicPr><p:cNvPr ${pick(["",
      'descr="A &quot;plot&quot;"'])}/></p:nvPicPr><p:blipFill><a:blip r:embed="${
      pick(["rId8", "rId1"])}"/></p:blipFill></p:pic>`,
    () => `<p:grpSp>${shape("", bullets())}</p:grpSp>`,
    () => `<p:graphicFrame><a:tbl>${many(3, () => `<a:tr>${many(3, () =>
      `<a:tc><a:p><a:r><a:t>${words()}</a:t></a:r></a:p></a:tc>`)}</a:tr>`)
    }</a:tbl></p:graphicFrame>`, () => "<p:graphicFrame/>"])());
  for (let i = 0; i < 250; i++) {
    cases.push(["B.PPTX", pptx(Array.from({length: roll(4)}, slide), pick(["", shape("body", bullets())]))]);
  }

  const number = () => pick([String(roll(60000)), `${roll(60000)}.${roll(1000000)}`, `-${roll(100)}.${roll(10)}`,
    `0.${String(roll(1e9)).padStart(12, "0")}`, "1.5E-7", "", "text", " 7 ", "0.99999999999"]);
  const cell = (r, c) => `<c${pick(["", ` r="${pick(["A", "C", "AB", "AX", "AY", "ZZ"])}${r}"`,
    ` r="${"ABCDEFG"[c]}${r}"`])}${
    pick(["", "", ' t="s"', ' t="str"', ' t="inlineStr"', ' t="b"'])}${pick(["", "", ` s="${roll(7)}"`])}>${
    pick([`<v>${number()}</v>`, `<v>${roll(4)}</v>`, `<is><t>${words()}</t><r><t>y</t></r></is>`, "",
      "<f>A1</f><v>3</v>"])}</c>`;
  for (let i = 0; i < 400; i++) {
    const rows = many(i % 100 ? 8 : 700, (_, r) => `<row r="${r + 1}">${many(6, (__, c) => cell(r + 1, c))}</row>`);
    cases.push(["c.xlsx", xlsx(rows, {styles: pick(["", STYLES]), shared: ["a", "å&lt;", ""], sheets: roll(3)})]);
  }
  const {differ, good, stopped} = compare(cases);
  assert.ok(good > 700, `only ${good} files have content`);
  assert.ok(stopped < 30, `Python stopped on ${stopped}`);
  assert.deepEqual(differ, []);
});

test("same HTML as Python for the user's own files", {
  skip: noPython || (existsSync(join(CANVAS_APP, "data", "files")) ? false : "no real files on this computer"),
}, (t) => {
  const folder = join(CANVAS_APP, "data", "files");
  const names = readdirSync(folder, {recursive: true}).filter((n) => /\.(docx|pptx|xlsx)$/i.test(n));
  if (!names.length) return t.skip("no Office files among them");
  // (only counts and numbers are ever shown: the files are private)
  const {differ} = compare(names.map((n) => [n, readFileSync(join(folder, n))]));
  assert.equal(differ.length, 0, `${differ.length} of ${names.length} files differ`);
});
