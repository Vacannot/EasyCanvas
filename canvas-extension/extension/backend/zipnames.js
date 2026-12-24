// The names of the files inside a zip, without downloading it (the user allowed this for AI runs).
//
// A zip keeps its table of contents (the "central directory") at the very end. `peek` asks Canvas for only the last
// 64 KB of the file, finds the table there (asking once more for just the table if it's bigger) and reads the names.
// Nothing of the zip is saved; only the list of names goes into the cache. `local` reads a downloaded zip.
import {ZipNamesError} from "./errors.js";
import {decodeName, openZip, openZipBlob} from "./zip.js";

export const TAIL = 64 * 1024;
const MAX_DIRECTORY = 1024 * 1024;
export const MAX_NAMES = 300;

/** Where a four-byte signature last starts, looking back from `from`; -1 if nowhere. */
function lastSignature(v, signature, from) {
  let i = from;
  while (i >= 0 && v.getUint32(i) !== signature) i--;
  return i;
}

/** {size, offset} of the table of contents, from the end-of-directory record in the tail. */
function endRecord(tail) {
  const v = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const i = lastSignature(v, 0x504B0506, tail.length - 4);
  if (i < 0 || tail.length - i < 22) throw new ZipNamesError("no zip table of contents at the end of this file");
  let size = v.getUint32(i + 12, true), offset = v.getUint32(i + 16, true);
  if (offset === 0xFFFFFFFF || size === 0xFFFFFFFF) {  // zip64: the real numbers sit in another record
    const j = lastSignature(v, 0x504B0606, i - 4);
    if (j < 0 || tail.length - j < 56) throw new ZipNamesError("this zip64 file's table of contents couldn't be found");
    size = Number(v.getBigUint64(j + 40, true));
    offset = Number(v.getBigUint64(j + 48, true));
  }
  return {size, offset};
}

const isFile = (name) => name && !name.endsWith("/") && !name.startsWith("__MACOSX/");

/** The file names in a central directory (folders left out). */
export function namesFromDirectory(data) {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength), out = [];
  let i = 0;
  while (i + 46 <= data.length && v.getUint32(i) === 0x504B0102 && out.length < MAX_NAMES) {
    const nameLength = v.getUint16(i + 28, true);
    const name = decodeName(data.subarray(i + 46, i + 46 + nameLength), v.getUint16(i + 8, true), true);
    if (isFile(name)) out.push(name);
    i += 46 + nameLength + v.getUint16(i + 30, true) + v.getUint16(i + 32, true);
  }
  return out;
}

/** Names inside a zip that isn't downloaded. readRange(start, length) -> {data, total}: a Canvas client's readRange for
 *  the file's download link. */
export async function peek(readRange, size = null) {
  const first = await readRange(-TAIL, TAIL), tail = first.data;
  const total = first.total || size;
  if (!total) throw new ZipNamesError("the file's size is unknown");
  const place = endRecord(tail);
  if (place.size > MAX_DIRECTORY) throw new ZipNamesError("this zip's table of contents is too big to read");
  const tailStart = total - tail.length;
  if (place.offset >= tailStart) {  // the whole table is in what we have (the usual case)
    return namesFromDirectory(tail.subarray(place.offset - tailStart, place.offset - tailStart + place.size));
  }
  return namesFromDirectory((await readRange(place.offset, place.size)).data);
}

const shown = (zip) => zip.entries.filter((e) => !e.is_dir && !e.name.startsWith("__MACOSX/")).slice(0, MAX_NAMES)
  .map((e) => e.name);

/** Names inside a downloaded zip. */
export function local(bytes) {
  try {
    return shown(openZip(bytes));
  } catch (e) {
    throw new ZipNamesError(e.message);
  }
}

/** The same for a Blob, reading only its table of contents. */
export async function localBlob(blob) {
  try {
    return shown(await openZipBlob(blob));
  } catch (e) {
    throw new ZipNamesError(e.message);
  }
}

/** A short line of the names, for the AI: "lab2/main.m; lab2/data.csv; …". */
export function summary(names, limit = 300) {
  const out = [];
  let n = 0;
  for (const name of names) {
    const length = [...name].length;
    if (n + length + 2 > limit) {
      out.push(`… and ${names.length - out.length} more`);
      break;
    }
    out.push(name);
    n += length + 2;
  }
  return out.join("; ");
}
