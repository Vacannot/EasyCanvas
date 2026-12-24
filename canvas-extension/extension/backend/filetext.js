// Plain text from a downloaded file, for the AI (only when the user lets the AI read a course's files) and for
// searching inside your downloads (filesearch.js).
//
// PDF (pdftext.js), Word / PowerPoint / Excel (office.js, then the same text conversion as Canvas pages), plain text
// and code, and for zip files the list of what's inside. Everything is read from the copy the user already downloaded:
// nothing is fetched for this.
import * as content from "./content.js";
import {splitSpace} from "./html.js";
import * as office from "./office.js";
import * as pdftext from "./pdftext.js";
import {sharedClient} from "./textclient.js";
import {openZip, openZipBlob} from "./zip.js";

export const TEXT_EXTS = new Set([".txt", ".md", ".csv", ".m", ".py", ".c", ".h", ".cpp", ".java", ".js", ".json",
  ".tex", ".r", ".sql", ".xml", ".html", ".htm", ".ipynb", ".asm", ".s", ".v", ".vhd", ".sflisp"]);
const MAX_TEXT_FILE = 2 * 1024 * 1024;
const MAX_NAMES = 60;

/** "pdf", "office", "zip", "text", or null for a kind the app gets no text from. */
export function kind(name) {
  const ext = office.extension(name || "").toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (office.OFFICE_EXTS.has(ext)) return "office";
  if (ext === ".zip") return "zip";
  return TEXT_EXTS.has(ext) ? "text" : null;
}

/** Can the app get text out of this kind of file? */
export function readable(name) {
  return kind(name) !== null;
}

const utf8 = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}), cp1252 = new TextDecoder("windows-1252");
const NOT_IN_CP1252 = new Set([0x81, 0x8D, 0x8F, 0x90, 0x9D]);

/** UTF-8, else Windows-1252, else Latin-1 (which has a character for every byte). */
export function decodeText(raw) {
  try {
    return utf8.decode(raw);
  } catch {
    if (!raw.some((c) => NOT_IN_CP1252.has(c))) return cp1252.decode(raw);
    // (what TextDecoder calls latin1 is Windows-1252)
    let out = "";
    for (let i = 0; i < raw.length; i += 0x4000) out += String.fromCharCode.apply(null, raw.subarray(i, i + 0x4000));
    return out;
  }
}

const textBytes = (limit) => Math.min(MAX_TEXT_FILE, limit * 4);

function zipText(zip) {
  const names = zip.entries.filter((e) => !e.is_dir).map((e) => e.name);
  return "Files in this zip: " + names.slice(0, MAX_NAMES).join("; ")
    + (names.length > MAX_NAMES ? ` … and ${names.length - MAX_NAMES} more` : "");
}

function read(bytes, name, limit) {
  switch (kind(name)) {
    case "pdf": return pdftext.text(bytes, limit);
    case "office": return content.text(office.render(bytes, name));
    case "zip": return zipText(openZip(bytes));
    case "text": return decodeText(bytes.subarray(0, textBytes(limit)));
    default: return "";
  }
}

const squeeze = (text, limit) => pdftext.cut(splitSpace(text).join(" "), limit);

/** The file's text, squeezed to single spaces and cut to `limit` characters ("" when there's none or it can't be
 *  read: a scanned PDF, a damaged or password-protected file). Takes a while for a big file: the page uses text(). */
export function extract(bytes, name, limit = 4000) {
  try {
    return squeeze(read(bytes, name, limit), limit);
  } catch {
    return "";
  }
}

/** The same for a Blob, reading only what's needed of it. */
export async function extractBlob(blob, name, limit = 4000) {
  try {
    const k = kind(name);
    if (k === "zip") return squeeze(zipText(await openZipBlob(blob)), limit);
    if (!k || k === "pdf" && blob.size > pdftext.MAX_BYTES) return "";
    const part = k === "text" ? blob.slice(0, textBytes(limit)) : blob;
    return extract(new Uint8Array(await part.arrayBuffer()), name, limit);
  } catch {
    return "";
  }
}

/** extract() in the worker where there is one, else here. `source`: the bytes, or a Blob. */
export async function text(source, name, limit = 4000) {
  return kind(name) ? sharedClient().text(source, name, limit) : "";
}
