// Zip archives (and Office files, which are zip archives), read the way Python's zipfile reads them.
//
// openZip works on bytes in memory. openZipBlob reads only the parts it needs of a stored file, so listing a zip of
// a gigabyte doesn't load a gigabyte.
import {inflate} from "./inflate.js";

/** Not a zip, or a damaged one. The callers turn it into their own error, in plain words. */
export class BadZipFile extends Error {
  constructor(message) {
    super(message);
    this.name = "BadZipFile";
  }
}

const END_RECORD = 22, END_RECORD_64 = 56, LOCATOR_64 = 20, ENTRY = 46, LOCAL_HEADER = 30;
const MAX_COMMENT = 0xFFFF;
const UTF8_NAME = 0x800, ENCRYPTED = 0x1, PATCHED = 0x20, STRONG_ENCRYPTION = 0x40;

const CP437 = "ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌" +
  "█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0";
const utf8 = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});
const utf8Loose = new TextDecoder("utf-8", {ignoreBOM: true});

/** A file name from a zip. `loose`: broken UTF-8 becomes "\ufffd" instead of an error. */
export function decodeName(raw, flags, loose = false) {
  if (flags & UTF8_NAME) {
    if (loose) return utf8Loose.decode(raw);
    try {
      return utf8.decode(raw);
    } catch {
      throw new BadZipFile("a file name in this zip is damaged");
    }
  }
  let out = "";
  for (const c of raw) out += c < 128 ? String.fromCharCode(c) : CP437[c - 128];
  return out;
}

const CRC = new Int32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? c >>> 1 ^ 0xEDB88320 : c >>> 1;
  CRC[i] = c;
}

/** `before`: the checksum of what came before these bytes, to take a big file in pieces. */
export function crc32(data, before = 0) {
  let c = ~before;
  for (let i = 0; i < data.length; i++) c = c >>> 8 ^ CRC[(c ^ data[i]) & 255];
  return ~c >>> 0;
}

const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const u64 = (v, at) => v.getUint32(at, true) + v.getUint32(at + 4, true) * 2 ** 32;

/** Where the table of contents is: {start, size, concat}. `tail` is the end of the file, `total` the whole size.
 *  concat: how many bytes sit in front of the archive proper (a zip glued to the end of another file). */
function findDirectory(tail, total) {
  const v = view(tail), n = tail.length;
  let at = n - END_RECORD;
  if (at < 0) throw new BadZipFile("File is not a zip file");
  if (v.getUint32(at) !== 0x504B0506 || v.getUint16(at + 20) !== 0) {  // there's a comment after the record
    const first = Math.max(0, n - MAX_COMMENT - END_RECORD);
    for (at = n - 4; at >= first && v.getUint32(at) !== 0x504B0506;) at--;
    if (at < first || at + END_RECORD > n) throw new BadZipFile("File is not a zip file");
  }
  let size = v.getUint32(at + 12, true), offset = v.getUint32(at + 16, true);
  let start = total - n + at - size;
  const locator = at - LOCATOR_64;
  if (locator >= 0 && v.getUint32(locator) === 0x504B0607) {
    if (v.getUint32(locator + 4, true) !== 0 || v.getUint32(locator + 16, true) > 1) {
      throw new BadZipFile("zipfiles that span multiple disks are not supported");
    }
    const record = locator - END_RECORD_64;
    if (record >= 0 && v.getUint32(record) === 0x504B0606) {
      size = u64(v, record + 40);
      offset = u64(v, record + 48);
      start = total - n + record - size;
    }
  }
  if (start < 0) throw new BadZipFile("Bad offset for central directory");
  return {start, size, concat: start - offset};
}

const TAIL = END_RECORD + MAX_COMMENT + LOCATOR_64 + END_RECORD_64;

/** ZIP64 sizes and the Unicode name, from an entry's extra field. */
function readExtra(entry, extra, nameCrc) {
  const v = view(extra);
  let at = 0;
  while (extra.length - at >= 4) {
    const type = v.getUint16(at, true), n = v.getUint16(at + 2, true);
    let p = at + 4;
    const end = p + n;
    if (end > extra.length) throw new BadZipFile("Corrupt extra field");
    if (type === 1) {
      const number = () => {
        if (p + 8 > end) throw new BadZipFile("Corrupt zip64 extra field");
        p += 8;
        return u64(v, p - 8);
      };
      if (entry.size === 0xFFFFFFFF) entry.size = number();
      if (entry.compressed_size === 0xFFFFFFFF) entry.compressed_size = number();
      if (entry.offset === 0xFFFFFFFF) entry.offset = number();
    } else if (type === 0x7075) {
      if (n < 5) throw new BadZipFile("Corrupt unicode path extra field (0x7075)");
      if (extra[p] === 1 && v.getUint32(p + 1, true) === nameCrc) {
        entry.name = cleanName(decodeName(extra.subarray(p + 5, end), UTF8_NAME)) || entry.name;
      }
    }
    at = end;
  }
}

/** Up to the first null character, and with forward slashes: some Windows programs write "folder\file". */
function cleanName(name) {
  const at = name.indexOf("\0");
  return (at === -1 ? name : name.slice(0, at)).replaceAll("\\", "/");
}

function readDirectory(data, {start, size, concat}) {
  const v = view(data), entries = [];
  let at = 0;
  while (at < size) {
    if (at + ENTRY > data.length) throw new BadZipFile("Truncated central directory");
    if (v.getUint32(at) !== 0x504B0102) throw new BadZipFile("Bad magic number for central directory");
    const flags = v.getUint16(at + 8, true);
    const nameLength = v.getUint16(at + 28, true), extraLength = v.getUint16(at + 30, true);
    const raw = data.subarray(at + ENTRY, at + ENTRY + nameLength);
    const inHeader = decodeName(raw, flags);
    if ((data[at + 6]) > 63) throw new BadZipFile(`zip file version ${data[at + 6] / 10}`);
    const entry = {index: entries.length, name: cleanName(inHeader), size: v.getUint32(at + 24, true),
      compressed_size: v.getUint32(at + 20, true), method: v.getUint16(at + 10, true),
      encrypted: (flags & ENCRYPTED) !== 0, is_dir: false};
    // what only reading needs stays out of the list that callers pass around
    const hidden = {offset: v.getUint32(at + 42, true), flags, crc: v.getUint32(at + 16, true), inHeader, end: 0};
    const sizes = {name: entry.name, size: entry.size, compressed_size: entry.compressed_size, offset: hidden.offset};
    const extra = data.subarray(at + ENTRY + nameLength, at + ENTRY + nameLength + extraLength);
    if (extra.length >= 4) readExtra(sizes, extra, crc32(raw));
    hidden.offset = sizes.offset + concat;
    entry.name = sizes.name;
    entry.size = sizes.size;
    entry.compressed_size = sizes.compressed_size;
    entry.is_dir = entry.name.endsWith("/");
    Object.defineProperty(entry, "hidden", {value: hidden});
    entries.push(entry);
    at += ENTRY + nameLength + extraLength + v.getUint16(at + 32, true);
  }
  // Where each file's data has to stop: entries that overlap are a trick to make a tiny zip unpack to a huge one.
  let end = start;
  for (const entry of [...entries].sort((a, b) => a.hidden.offset - b.hidden.offset).reverse()) {
    entry.hidden.end = end;
    end = entry.hidden.offset;
  }
  return entries;
}

/** Checks an entry's own header; returns where its data starts, counted from the header's start. */
function dataStart(entry, header) {
  const {offset, flags, inHeader, end} = entry.hidden;
  if (header.length < LOCAL_HEADER) throw new BadZipFile("Truncated file header");
  const v = view(header);
  if (v.getUint32(0) !== 0x504B0304) throw new BadZipFile("Bad magic number for file header");
  const nameLength = v.getUint16(26, true), extraLength = v.getUint16(28, true);
  if (flags & (PATCHED | STRONG_ENCRYPTION)) throw new BadZipFile("this kind of zip isn't supported");
  if (decodeName(header.subarray(LOCAL_HEADER, LOCAL_HEADER + nameLength), v.getUint16(6, true)) !== inHeader) {
    throw new BadZipFile("File name in directory and header differ.");
  }
  const at = LOCAL_HEADER + nameLength + extraLength;
  if (offset + at + entry.compressed_size > end && end !== offset) {
    throw new BadZipFile("Overlapped entries (possible zip bomb)");
  }
  if (entry.encrypted) throw new BadZipFile("this file is password-protected");
  return at;
}

function unpack(entry, packed) {
  let data;
  if (entry.method === 0) data = packed.slice(0, entry.size);
  else if (entry.method === 8) data = inflate(packed, {zlib: false, maxOutput: entry.size, expect: entry.size});
  else throw new BadZipFile("this kind of compression isn't supported");
  if (crc32(data) !== entry.hidden.crc) throw new BadZipFile("Bad CRC-32");
  return data;
}

function pick(entries, index, maxBytes) {
  const entry = entries[index];
  if (!entry) throw new BadZipFile("no such file in this zip");
  if (entry.size > maxBytes) throw new BadZipFile("this file is too big to unpack");
  return entry;
}

/** A name's place in the list, or -1. Of several with the same name the last one counts, as in Python. */
const finder = (entries) => (name) => entries.findLastIndex((e) => e.name === name);

/** {entries: [{index, name, size, compressed_size, method, encrypted, is_dir}], read(index, maxBytes), find(name)}.
 *  read() throws for a file that unpacks to more than maxBytes, before unpacking anything. */
export function openZip(bytes) {
  const place = findDirectory(bytes.subarray(Math.max(0, bytes.length - TAIL)), bytes.length);
  const entries = readDirectory(bytes.subarray(place.start, place.start + place.size), place);
  return {
    entries,
    find: finder(entries),
    read(index, maxBytes = Infinity) {
      const entry = pick(entries, index, maxBytes), from = entry.hidden.offset;
      const at = from < 0 ? -1 : from + dataStart(entry, bytes.subarray(from));
      if (at < 0) throw new BadZipFile("Truncated file header");
      return unpack(entry, bytes.subarray(at, at + entry.compressed_size));
    },
  };
}

const PIECE = 4 * 1024 * 1024; // checking this much takes a few ms, so the page stays responsive in between

/** The same for a Blob, with an async read(). blob(index, maxBytes) gives a file as a Blob: one that's stored as it is
 *  (as in an export from the earlier app) is copied and checked in pieces, so it's never in memory as a whole. */
export async function openZipBlob(blob) {
  const part = async (from, to) => new Uint8Array(await blob.slice(from, Math.max(from, to)).arrayBuffer());
  const place = findDirectory(await part(Math.max(0, blob.size - TAIL), blob.size), blob.size);
  const entries = readDirectory(await part(place.start, place.start + place.size), place);
  /** Where an entry's data starts in the file. */
  const start = async (entry) => {
    const from = entry.hidden.offset;
    if (from < 0) throw new BadZipFile("Truncated file header");
    return from + dataStart(entry, await part(from, from + LOCAL_HEADER + 2 * 0xFFFF));
  };
  return {
    entries,
    find: finder(entries),
    async read(index, maxBytes = Infinity) {
      const entry = pick(entries, index, maxBytes), at = await start(entry);
      return unpack(entry, await part(at, at + entry.compressed_size));
    },
    async blob(index, maxBytes = Infinity) {
      const entry = pick(entries, index, maxBytes);
      if (entry.method !== 0) return new Blob([await this.read(index, maxBytes)]);
      const at = await start(entry), end = at + Math.min(entry.size, entry.compressed_size), pieces = [];
      let crc = 0;
      for (let from = at; from < end; from += PIECE) {
        const bytes = await part(from, Math.min(from + PIECE, end));
        crc = crc32(bytes, crc);
        pieces.push(new Blob([bytes])); // (browsers keep big Blobs on disk)
      }
      if (crc !== entry.hidden.crc) throw new BadZipFile("Bad CRC-32");
      return new Blob(pieces);
    },
  };
}
