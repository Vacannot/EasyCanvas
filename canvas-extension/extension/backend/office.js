// Word, PowerPoint and Excel files (and zip archives) shown in the app.
//
// .docx, .pptx and .xlsx files are zip archives of XML. These readers turn them into simple HTML: text, headings,
// lists, tables and pictures (as data: addresses), not the exact layout. The HTML is built from escaped text, and the
// app still passes it through content.clean before it's shown.
//
// Old binary formats (.doc, .ppt, .xls) aren't read: the page offers "Show in folder" for those.
import {OfficeError} from "./errors.js";
import {escapeHTML, strip} from "./html.js";
import {parseXML} from "./xml.js";
import {openZip, openZipBlob} from "./zip.js";

const NS = {
  w: "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  p: "http://schemas.openxmlformats.org/presentationml/2006/main",
  r: "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  s: "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
};
const R_ID = `{${NS.r}}id`, R_EMBED = `{${NS.r}}embed`, W_VAL = `{${NS.w}}val`;
const A_P = `{${NS.a}}p`, A_T = `{${NS.a}}t`, S_T = `{${NS.s}}t`;

export const OFFICE_EXTS = new Set([".docx", ".pptx", ".xlsx"]);
export const MAX_PART = 30 * 1024 * 1024;     // one XML part or picture, unpacked: more isn't read (zip bombs)
const MAX_PICTURES = 25 * 1024 * 1024;        // all pictures in one file together
const MAX_ROWS = 300;                         // per Excel sheet
const MAX_COLS = 50;
// the picture kinds content.clean lets through as data: addresses
const PICTURE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp"};

const DAMAGED = "This file is damaged and can't be shown.";

const esc = (text) => escapeHTML(text || "", true);

/** ".docx" of "a/b.docx", as os.path.splitext: a name that only starts with dots has no extension. */
export function extension(name) {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const at = base.lastIndexOf(".");
  return at > 0 && /[^.]/.test(base.slice(0, at)) ? base.slice(at) : "";
}

const baseName = (path) => path.slice(path.lastIndexOf("/") + 1);

/** "ppt/slides" + "../media/a.png" -> "ppt/media/a.png" */
function resolvePart(folder, target) {
  const out = [];
  for (const piece of `${folder}/${target}`.split("/")) {
    if (!piece || piece === ".") continue;
    if (piece !== ".." || !out.length || out.at(-1) === "..") out.push(piece);
    else out.pop();
  }
  return out.join("/") || ".";
}

function base64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x6000) {  // (a multiple of 3, so the pieces fit together)
    text += btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + 0x6000)));
  }
  return text;
}

/** An Office file: its parts, relationships and pictures. */
class Package {
  constructor(bytes) {
    try {
      this.zip = openZip(bytes);
    } catch {
      throw new OfficeError("This file is damaged, or not really an Office file.");
    }
    this.pictureBytes = 0;
  }

  read(name) {
    const index = this.zip.find(name);
    if (index === -1) return null;
    if (this.zip.entries[index].size > MAX_PART) {
      throw new OfficeError("This file is too big to show in the app. Use “Show in folder”.");
    }
    try {
      return this.zip.read(index, MAX_PART);
    } catch {
      throw new OfficeError(DAMAGED);
    }
  }

  xml(name) {
    const data = this.read(name);
    if (data === null) return null;
    try {
      return parseXML(data);
    } catch {
      throw new OfficeError(DAMAGED);
    }
  }

  /** Map {relationship id: target part name} for a part. */
  rels(part) {
    const at = part.lastIndexOf("/"), folder = at === -1 ? "" : part.slice(0, at);
    const root = this.xml(`${folder ? folder + "/" : ""}_rels/${part.slice(at + 1)}.rels`);
    const out = new Map();
    for (const r of root ? root.children : []) {
      const target = r.get("Target") || "";
      if (r.get("TargetMode") === "External") continue;
      out.set(r.get("Id"), target.startsWith("/") ? target.replace(/^\/+/, "") : resolvePart(folder, target));
    }
    return out;
  }

  /** An <img> with the picture inside it, or a note when it can't be shown. */
  picture(name, alt = "") {
    const kind = PICTURE_TYPES[extension(name || "").toLowerCase()];
    const data = kind ? this.read(name) : null;
    if (data === null || this.pictureBytes + data.length > MAX_PICTURES) {
      return `<span>[${esc(alt) || "picture"}]</span>`;
    }
    this.pictureBytes += data.length;
    return `<img src="data:${kind};base64,${base64(data)}" alt="${esc(alt)}">`;
  }
}

const textOf = (el, tag) => el.iter(tag).map((t) => t.text || "").join("");

// ---------- Word ----------
function isOn(props, name) {
  const el = props?.find(name, NS);
  return Boolean(el) && !["0", "false"].includes(el.get(W_VAL));
}

function wordRuns(p, pkg, rels) {
  const out = [];
  for (const node of p.iter()) {
    const tag = node.local;
    if (tag === "r") {
      const text = node.children.map((t) => t.tag.endsWith("}t") ? t.text || "" : t.tag.endsWith("}tab") ? "\t"
        : t.tag.endsWith("}br") ? "\n" : "").join("");
      if (!text) continue;
      const props = node.find("w:rPr", NS);
      let piece = esc(text).replaceAll("\n", "<br>");
      if (isOn(props, "w:b")) piece = `<strong>${piece}</strong>`;
      if (isOn(props, "w:i")) piece = `<em>${piece}</em>`;
      out.push(piece);
    } else if (tag === "blip") {
      const target = rels.get(node.get(R_EMBED));
      if (target) out.push(pkg.picture(target));
    }
  }
  return out.join("");
}

function wordBlock(el, pkg, rels) {
  const tag = el.local;
  if (tag === "tbl") {
    const rows = el.findall("w:tr", NS).map((tr) => "<tr>" + tr.findall("w:tc", NS).map((tc) => {
      let inner = tc.children.map((c) => wordBlock(c, pkg, rels)).join("");
      if (inner.startsWith("<p>") && inner.endsWith("</p>") && inner.indexOf("<p>", 3) === -1) {
        inner = inner.slice(3, -4);  // a cell with one paragraph: just its text
      }
      return `<td>${inner}</td>`;
    }).join("") + "</tr>");
    return "<table>" + rows.join("") + "</table>";
  }
  if (tag !== "p") return "";
  const inner = wordRuns(el, pkg, rels);
  const style = (el.find("w:pPr/w:pStyle", NS)?.get(W_VAL) || "").toLowerCase();
  if (!inner) return "";
  if (style === "title") return `<h1>${inner}</h1>`;
  const m = /^(?:heading|rubrik)\s*(\d)/.exec(style);
  if (m) {
    const level = Math.min(Number(m[1]) + 1, 4);
    return `<h${level}>${inner}</h${level}>`;
  }
  if (el.find("w:pPr/w:numPr", NS) || style.startsWith("list")) return `<li>${inner}</li>`;
  return `<p>${inner}</p>`;
}

function word(bytes) {
  const pkg = new Package(bytes);
  const doc = pkg.xml("word/document.xml");
  if (!doc) throw new OfficeError("This doesn't look like a Word document.");
  const rels = pkg.rels("word/document.xml");
  const parts = [];
  let inList = false;
  for (const el of doc.find("w:body", NS)?.children ?? []) {
    const block = wordBlock(el, pkg, rels);
    if (block.startsWith("<li>") !== inList) {
      parts.push(inList ? "</ul>" : "<ul>");
      inList = !inList;
    }
    parts.push(block);
  }
  if (inList) parts.push("</ul>");
  return parts.join("");
}

// ---------- PowerPoint ----------
/** "2.4em": whole numbers as 6.0, as in the saved answers the tests compare with. */
function em(level) {
  const n = level * 1.2;
  return Number.isInteger(n) ? n.toFixed(1) : String(n);
}

function slideText(root, pkg, rels) {
  const out = [];
  for (const sp of root.iter()) {
    const tag = sp.local;
    if (tag === "sp") {
      const paras = [];
      for (const p of sp.iter(A_P)) {
        const text = textOf(p, A_T);
        if (!strip(text)) continue;
        const level = parseInt(p.find("a:pPr", NS)?.get("lvl") || "0", 10) || 0;
        paras.push([level, esc(text)]);
      }
      if (!paras.length) continue;
      const ph = sp.find(".//p:nvPr/p:ph", NS);
      if (ph && ["title", "ctrTitle"].includes(ph.get("type"))) {
        out.push("<h3>" + paras.map(([, t]) => t).join(" ") + "</h3>");
      } else if (paras.length === 1) {
        out.push(`<p>${paras[0][1]}</p>`);
      } else {
        out.push("<ul>" + paras.map(([i, t]) => `<li style="margin-left: ${em(i)}em">${t}</li>`).join("") + "</ul>");
      }
    } else if (tag === "pic") {
      const blip = sp.find(".//a:blip", NS);
      const name = sp.find("p:nvPicPr/p:cNvPr", NS);
      const target = blip ? rels.get(blip.get(R_EMBED)) : null;
      if (target) out.push(pkg.picture(target, name?.get("descr") || ""));
    } else if (tag === "graphicFrame") {
      const tbl = sp.find(".//a:tbl", NS);
      if (!tbl) continue;
      const rows = tbl.findall("a:tr", NS).map((tr) =>
        "<tr>" + tr.findall("a:tc", NS).map((tc) => `<td>${esc(textOf(tc, A_T))}</td>`).join("") + "</tr>");
      out.push("<table>" + rows.join("") + "</table>");
    }
  }
  return out.join("");
}

function slideNotes(root) {
  const texts = root.iter(`{${NS.p}}sp`)
    .filter((sp) => sp.find(".//p:nvPr/p:ph", NS)?.get("type") === "body")
    .flatMap((sp) => sp.iter(A_P).map((p) => esc(textOf(p, A_T))))
    .filter((t) => strip(t));
  return texts.length ? "<aside><b>Notes</b>" + texts.map((t) => `<p>${t}</p>`).join("") + "</aside>" : "";
}

function powerpoint(bytes) {
  const pkg = new Package(bytes);
  const pres = pkg.xml("ppt/presentation.xml");
  if (!pres) throw new OfficeError("This doesn't look like a PowerPoint file.");
  const rels = pkg.rels("ppt/presentation.xml");
  const slides = pres.findall("p:sldIdLst/p:sldId", NS).map((s) => s.get(R_ID)).filter((id) => rels.has(id));
  const out = [];
  slides.forEach((id, i) => {
    const part = rels.get(id), root = pkg.xml(part);
    if (!root) return;
    const slideRels = pkg.rels(part);
    const body = slideText(root, pkg, slideRels);
    const notesPart = [...slideRels.values()].find((t) => t.includes("notesSlide"));
    const notesRoot = notesPart ? pkg.xml(notesPart) : null;
    // plain tags (content.clean drops classes): content.css draws each slide as a card
    out.push(`<section><h6>Slide ${i + 1}</h6>${body || "<p>(no text)</p>"}${notesRoot ? slideNotes(notesRoot) : ""}`
      + "</section>");
  });
  return out.join("") || "<p>This presentation has no slides.</p>";
}

// ---------- Excel ----------
function column(ref) {
  let n = 0;
  for (const ch of /^[A-Z]+/.exec(ref || "")?.[0] ?? "A") n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

// Excel's built-in date and time formats
const isDateFormat = (id) => id >= 14 && id < 23 || id >= 45 && id <= 47;

/** The cell styles (by index) that show a number as a date or time. */
function dateStyles(pkg) {
  const root = pkg.xml("xl/styles.xml"), out = new Set(), custom = new Map();
  if (!root) return out;
  for (const f of root.findall("s:numFmts/s:numFmt", NS)) {
    const code = (f.get("formatCode") || "").replace(/"[^"]*"|\[[^\]]*\]|\\./gu, "").toLowerCase();
    custom.set(parseInt(f.get("numFmtId") || "0", 10), /[dmyhs]/.test(code));
  }
  root.findall("s:cellXfs/s:xf", NS).forEach((xf, i) => {
    const id = parseInt(xf.get("numFmtId") || "0", 10);
    if (isDateFormat(id) || custom.get(id)) out.add(i);
  });
  return out;
}

function excelDate(text) {
  const trimmed = strip(text);
  const days = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(trimmed) ? Number(trimmed) : NaN;
  // microseconds into the day, rounded as Python's timedelta does (to even), then cut to whole minutes
  const exact = days % 1 * 86400e6, whole = Math.trunc(exact), rest = exact - whole;
  let micros = whole + Math.round(rest);
  if (Math.abs(rest) === 0.5) micros = whole + (whole % 2 ? Math.sign(rest) : 0);
  const minutes = Math.floor(micros / 60e6);
  const when = new Date(Date.UTC(1899, 11, 30) + Math.trunc(days) * 86400000 + minutes * 60000);
  const year = when.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) return text;  // not a date a calendar has: the number itself
  const iso = `${String(year).padStart(4, "0")}${when.toISOString().slice(-20, -8)}`;
  return days % 1 ? iso.replace("T", " ") : iso.slice(0, 10);
}

/** A number with six digits that count, as Python's "%.6g" writes it: 0.30000000000000004 -> 0.3. */
export function sixDigits(text) {
  const x = Number(text);
  if (x === 0) return Object.is(x, -0) ? "-0" : "0";
  let [digits, exponent] = x.toExponential(5).split("e");
  // toExponential rounds a tie up, Python rounds it to the even digit
  const exact = Math.abs(x).toExponential(60).split("e")[0].replace(".", "");
  if (/^50*$/.test(exact.slice(6)) && Number(exact[5]) % 2 === 0) {
    digits = (x < 0 ? "-" : "") + exact[0] + "." + exact.slice(1, 6);
    exponent = x.toExponential(60).split("e")[1];
  }
  const e = Number(exponent);
  if (e >= -4 && e < 6) return String(Number(`${digits}e${e}`));
  const power = String(Math.abs(e)).padStart(2, "0");
  return `${digits.replace(/\.?0+$/, "")}e${e < 0 ? "-" : "+"}${power}`;
}

function cellText(c, shared, dates) {
  const kind = c.get("t"), v = c.find("s:v", NS), text = v?.text || "";
  if (kind === "s" && /^\d+$/.test(text) && Number(text) < shared.length) return shared[Number(text)];
  if (kind === "inlineStr") return textOf(c, S_T);
  if (!v) return "";
  const style = c.get("s") || "";
  if (kind === null && /^\d+$/.test(style) && dates.has(Number(style))) return excelDate(text);
  if (kind === null && /^-?\d+\.\d{6,}$/.test(text)) return sixDigits(text);
  return text;
}

function excel(bytes) {
  const pkg = new Package(bytes);
  const book = pkg.xml("xl/workbook.xml");
  if (!book) throw new OfficeError("This doesn't look like an Excel file.");
  const rels = pkg.rels("xl/workbook.xml");
  const shared = (pkg.xml("xl/sharedStrings.xml")?.children ?? []).map((si) => textOf(si, S_T));
  const dates = dateStyles(pkg);
  const out = [];
  for (const sheet of book.findall("s:sheets/s:sheet", NS)) {
    const part = rels.get(sheet.get(R_ID));
    const root = part ? pkg.xml(part) : null;
    if (!root) continue;
    const rows = [];
    let more = 0;
    for (const row of root.iter(`{${NS.s}}row`)) {
      if (rows.length >= MAX_ROWS) {
        more++;
        continue;
      }
      const cells = [];
      for (const c of row.findall("s:c", NS)) {
        const col = column(c.get("r"));
        if (col < MAX_COLS) cells[col] = cellText(c, shared, dates);
      }
      if (cells.length) rows.push("<tr>" + Array.from(cells, (t) => `<td>${esc(t)}</td>`).join("") + "</tr>");
    }
    out.push(`<h3>${esc(sheet.get("name"))}</h3>`
      + (rows.length ? `<table>${rows.join("")}</table>` : "<p>(empty)</p>")
      + (more ? `<p>… and ${more} more rows. Open the file to see them all.</p>` : ""));
  }
  return out.join("") || "<p>This workbook has no sheets.</p>";
}

/** HTML for a .docx, .pptx or .xlsx file; its name says which. */
export function render(bytes, name) {
  const reader = {".docx": word, ".pptx": powerpoint, ".xlsx": excel}[extension(String(name || "").toLowerCase())];
  if (!reader) throw new OfficeError("The app can't show this kind of file.");
  return reader(bytes);
}

// ---------- zip archives ----------
const DAMAGED_ZIP = "This zip file is damaged.";
const DAMAGED_INSIDE = "This file inside the zip can't be read.";

const listed = (zip) => zip.entries.filter((e) => !e.is_dir).map(({index, name, size}) => ({index, name, size}));

function checkIndex(zip, index) {
  const entry = Number.isInteger(index) ? zip.entries[index] : null;
  if (!entry || entry.is_dir) throw new OfficeError("There's no such file in this zip.");
  if (entry.size > MAX_PART) {
    throw new OfficeError("This file is too big to show from inside the zip. Unpack it first.");
  }
  return baseName(entry.name);
}

function plain(error, message) {
  return error instanceof OfficeError ? error : new OfficeError(message);
}

/** The files in a zip archive: [{index, name, size}]. */
export function zipEntries(bytes) {
  try {
    return listed(openZip(bytes));
  } catch (e) {
    throw plain(e, DAMAGED_ZIP);
  }
}

/** [name, bytes] of one file in a zip archive. */
export function zipRead(bytes, index) {
  try {
    const zip = openZip(bytes), name = checkIndex(zip, index);
    return [name, zip.read(index, MAX_PART)];
  } catch (e) {
    throw plain(e, DAMAGED_INSIDE);
  }
}

// The same for a Blob, reading only the parts it needs (a zip can be a gigabyte).
export async function zipEntriesBlob(blob) {
  try {
    return listed(await openZipBlob(blob));
  } catch (e) {
    throw plain(e, DAMAGED_ZIP);
  }
}

export async function zipReadBlob(blob, index) {
  try {
    const zip = await openZipBlob(blob), name = checkIndex(zip, index);
    return [name, await zip.read(index, MAX_PART)];
  } catch (e) {
    throw plain(e, DAMAGED_INSIDE);
  }
}
