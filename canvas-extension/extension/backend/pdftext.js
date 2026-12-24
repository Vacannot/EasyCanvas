// Text from a PDF, without a library.
//
// Good enough for what search and the AI need to see: course PDFs exported from Word, PowerPoint, LaTeX or a browser.
// It reads each page's text drawing commands, follows the fonts' ToUnicode tables (and the simple encodings when a font
// has none), unpacks compressed streams and object streams, and form XObjects. Scanned pages (pictures of text),
// password-protected files and rare filters give no text; text() then returns "" and the caller says so.
import {PDFError} from "./errors.js";
import {strip} from "./html.js";
import {inflateStatus} from "./inflate.js";

export const MAX_BYTES = 40 * 1024 * 1024;
const MAX_PAGES = 60;
const MAX_FORM_DEPTH = 3;
const MAX_UNPACKED = 64 * 1024 * 1024;  // one stream, or one page's streams together: the rest isn't read
const MAX_NESTING = 200;                // lists inside lists; more is a file made to break readers
const MAX_VISITS = 100_000;             // steps through a page tree, which can be made to loop

// ---------- the object parser ----------
// Kinds of bytes: white space, delimiters, digits.
const WHITE = 1, DELIMITER = 2, DIGIT = 4;
const KIND = new Uint8Array(256);
for (const c of " \t\r\n\f\0") KIND[c.charCodeAt(0)] = WHITE;
for (const c of "()<>[]{}/%") KIND[c.charCodeAt(0)] = DELIMITER;
for (const c of "0123456789") KIND[c.charCodeAt(0)] = DIGIT;

const HEX = new Int8Array(256).fill(-1);
for (let i = 0; i < 16; i++) HEX[i.toString(16).charCodeAt(0)] = HEX[i.toString(16).toUpperCase().charCodeAt(0)] = i;

/** What a pattern's \s means for bytes (it has \v, which isn't white space between PDF objects). */
const isPatternSpace = (c) => c === 32 || c >= 9 && c <= 13;

class Ref {
  constructor(num) {
    this.num = num;
  }
}

class Name {
  constructor(text) {
    this.text = text;
  }
}

/** An operator in a content stream (Tj, Td, BT, ...). There's one object per operator, so === compares them. */
class Op {
  constructor(text) {
    this.text = text;
  }
}

const ops = new Map();

function op(text) {
  let known = ops.get(text);
  if (!known) {
    known = new Op(text);
    if (text.length <= 3 && ops.size < 5000) ops.set(text, known);
  }
  return known;
}

const CLOSE_LIST = op("]"), CLOSE_DICT = op(">>"), OPEN_BRACE = op("{"), CLOSE_BRACE = op("}");
const [TF, TJ, TJ_LIST, QUOTE, DOUBLE_QUOTE, TD, TD_LEADING, TM, T_STAR, ET, DO, BI] =
  ["Tf", "Tj", "TJ", "'", '"', "Td", "TD", "Tm", "T*", "ET", "Do", "BI"].map(op);
const isShow = (t) => t === TJ || t === QUOTE || t === DOUBLE_QUOTE;

function latin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x4000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x4000));
  return out;
}

const bytesOf = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

/** Where `pattern` (bytes) is in `data` from `from`, or -1. */
function indexOf(data, pattern, from = 0, to = data.length) {
  const first = pattern[0], stop = to - pattern.length;
  for (let i = data.indexOf(first, from); i !== -1 && i <= stop; i = data.indexOf(first, i + 1)) {
    let k = 1;
    while (k < pattern.length && data[i + k] === pattern[k]) k++;
    if (k === pattern.length) return i;
  }
  return -1;
}

const isAt = (data, pattern, at) => at + pattern.length <= data.length && pattern.every((c, k) => data[at + k] === c);

const ESCAPES = {110: 10, 114: 13, 116: 9, 98: 8, 102: 12};  // \n \r \t \b \f

class Lexer {
  constructor(data, pos = 0) {
    this.data = data;
    this.pos = pos;
    this.depth = 0;
  }

  skip() {
    const d = this.data, n = d.length;
    let p = this.pos;
    while (p < n) {
      const c = d[p];
      if (KIND[c] === WHITE) {
        p++;
      } else if (c === 0x25) {  // % comment
        p = d.indexOf(10, p);
        if (p === -1) p = n;
        else p++;
      } else {
        break;
      }
    }
    this.pos = p;
  }

  /** The next object or operator; null at the end (and for the word null). */
  token() {
    const d = this.data, n = d.length;
    for (;;) {
      this.skip();
      const start = this.pos;
      if (start >= n) return null;
      const c = d[start];
      if (KIND[c] !== DELIMITER) return this.word(start);
      switch (c) {
        case 0x2F: return this.name(start + 1);
        case 0x28: return this.literal();
        case 0x3C: return d[start + 1] === 0x3C ? this.dict() : this.hex(start + 1);
        case 0x5B: return this.list();
        case 0x5D:
          this.pos++;
          return CLOSE_LIST;
        case 0x3E:
          this.pos += d[start + 1] === 0x3E ? 2 : 1;
          return CLOSE_DICT;
        case 0x7B:
          this.pos++;
          return OPEN_BRACE;
        case 0x7D:
          this.pos++;
          return CLOSE_BRACE;
        default:  // a stray ")": skip it
          this.pos++;
      }
    }
  }

  wordEnd(at) {
    const d = this.data;
    while (at < d.length && !(KIND[d[at]] & (WHITE | DELIMITER))) at++;
    return at;
  }

  name(start) {
    const end = this.wordEnd(start);
    this.pos = end;
    const text = latin1(this.data.subarray(start, end));
    return new Name(text.includes("#")
      ? text.replace(/#([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))) : text);
  }

  hex(start) {
    const d = this.data;
    let end = d.indexOf(0x3E, start);
    if (end === -1) end = d.length;
    this.pos = end + 1;
    return hexBytes(d, start, end);
  }

  list() {
    this.enter(1);
    const out = [];
    for (;;) {
      const t = this.token();
      if (t === null || t === CLOSE_LIST) break;
      out.push(t);
    }
    this.depth--;
    return out;
  }

  dict() {
    this.enter(2);
    const out = new Map();
    for (;;) {
      const key = this.token();
      if (key === null || key === CLOSE_DICT) break;
      if (key instanceof Name) out.set(key.text, this.token());
    }
    this.depth--;
    return out;
  }

  enter(skip) {
    this.pos += skip;
    if (++this.depth > MAX_NESTING) throw new PDFError("nested too deeply");
  }

  /** A number, a reference ("12 0 R"), true, false, null or an operator. */
  word(start) {
    const d = this.data, end = this.wordEnd(start);
    this.pos = end;
    let i = start, whole = 0, digits = 0, point = -1;
    if (d[i] === 0x2B || d[i] === 0x2D) i++;
    for (; i < end; i++) {
      const c = d[i];
      if (KIND[c] === DIGIT) {
        whole = whole * 10 + c - 48;
        digits++;
      } else if (c === 0x2E && point === -1) {
        point = i;
      } else {
        break;
      }
    }
    if (i === end && digits) {
      let number = whole;
      if (digits > 15) number = Number(latin1(d.subarray(start, end)).replace(/^[+-]/, ""));
      else if (point !== -1) number = whole / 10 ** (end - 1 - point);
      if (d[start] === 0x2D) number = -number;
      return point === -1 && number >= 0 && this.isReference(end) ? new Ref(number) : number;
    }
    const text = latin1(d.subarray(start, end));
    return text === "true" ? true : text === "false" ? false : text === "null" ? null : op(text);
  }

  /** Is "<generation> R" next? (Then the number before it is a reference.) */
  isReference(at) {
    const d = this.data, stop = Math.min(d.length, at + 24);
    let i = at;
    while (i < stop && isPatternSpace(d[i])) i++;
    const generation = i;
    if (i === at) return false;
    while (i < stop && KIND[d[i]] === DIGIT) i++;
    const space = i;
    if (i === generation) return false;
    while (i < stop && isPatternSpace(d[i])) i++;
    if (i === space || i >= stop || d[i] !== 0x52) return false;
    i++;
    const endsHere = i >= stop || isPatternSpace(d[i])
      || KIND[d[i]] === DELIMITER && d[i] !== 0x7B && d[i] !== 0x7D;
    if (!endsHere) return false;
    this.pos = i;
    return true;
  }

  /** (text), with its escapes read. */
  literal() {
    const d = this.data, n = d.length, start = this.pos + 1;
    // first the usual kind, with nothing special in it: a view of the bytes, no copy
    let i = start;
    while (i < n && d[i] !== 0x29 && d[i] !== 0x28 && d[i] !== 0x5C) i++;
    if (i >= n || d[i] === 0x29) {
      this.pos = Math.min(i + 1, n);
      return d.subarray(start, i);
    }
    const out = Array.from(d.subarray(start, i));
    let depth = 1;
    for (; i < n; i++) {
      const c = d[i];
      if (c === 0x5C) {
        if (++i >= n) break;
        const e = d[i];
        if (ESCAPES[e] !== undefined) {
          out.push(ESCAPES[e]);
        } else if (e >= 0x30 && e <= 0x37) {
          let value = 0, k = i;
          for (; k < i + 3 && k < n && d[k] >= 0x30 && d[k] <= 0x37; k++) value = value * 8 + d[k] - 0x30;
          out.push(value & 0xFF);
          i = k - 1;
        } else if (e === 13) {  // the line goes on
          if (d[i + 1] === 10) i++;
        } else if (e !== 10) {
          out.push(e);
        }
        continue;
      }
      if (c === 0x28) depth++;
      else if (c === 0x29 && --depth === 0) {
        i++;
        break;
      }
      out.push(c);
    }
    this.pos = Math.min(i, n);
    return Uint8Array.from(out);
  }
}

/** The bytes of hex digits (anything else between them is skipped; an odd last digit counts as followed by 0). */
function hexBytes(d, start, end) {
  const out = new Uint8Array(end - start + 1 >> 1);
  let n = 0;
  for (let i = start; i < end; i++) {
    const v = HEX[d[i]];
    if (v < 0) continue;
    out[n >> 1] |= n & 1 ? v : v << 4;
    n++;
  }
  return out.subarray(0, n + 1 >> 1);
}

// ---------- the file ----------
const whole = (value) => typeof value === "number" ? Math.trunc(value) : 0;
const isDict = (value) => value instanceof Map;
const isNamed = (value, text) => value instanceof Name && value.text === text;
/** A dictionary with something in it, or null. */
const filled = (value) => isDict(value) && value.size ? value : null;

function unpackStream(raw, filters, parms) {
  if (!Array.isArray(filters)) filters = filters ? [filters] : [];
  if (!Array.isArray(parms)) parms = Array(Math.max(1, filters.length)).fill(parms);
  let data = raw;
  filters.forEach((filter, i) => {
    const kind = filter instanceof Name ? filter.text : "";
    if (kind === "FlateDecode" || kind === "Fl") {
      const {data: unpacked, status} = inflateStatus(data, {maxOutput: MAX_UNPACKED});
      if (status === "damaged") throw new PDFError("broken stream");
      data = unpacked;
      const p = parms[i];
      if (isDict(p) && whole(p.get("Predictor")) >= 10) data = undoPredictor(data, whole(p.get("Columns")) || 1);
    } else if (kind === "ASCIIHexDecode" || kind === "AHx") {
      const end = data.indexOf(0x3E);
      data = hexBytes(data, 0, end === -1 ? data.length : end);
    } else {
      throw new PDFError(`filter ${kind} isn't supported`);
    }
  });
  return data;
}

/** Undoes the PNG filters: each row starts with the kind of difference it was stored as. */
function undoPredictor(data, columns) {
  if (columns < 1) return new Uint8Array(0);
  const rows = Math.floor(data.length / (columns + 1));
  const out = new Uint8Array(rows * columns);
  for (let r = 0; r < rows; r++) {
    const from = r * (columns + 1), kind = data[from], to = r * columns;
    for (let j = 0; j < columns; j++) {
      const left = j ? out[to + j - 1] : 0, up = r ? out[to + j - columns] : 0;
      let add = 0;
      if (kind === 1) add = left;
      else if (kind === 2) add = up;
      else if (kind === 3) add = left + up >> 1;
      else if (kind === 4) {
        const corner = r && j ? out[to + j - columns - 1] : 0;
        const pa = Math.abs(up - corner), pb = Math.abs(left - corner), pc = Math.abs(left + up - 2 * corner);
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      out[to + j] = data[from + 1 + j] + add;
    }
  }
  return out;
}

const STREAM = bytesOf("stream"), ENDSTREAM = bytesOf("endstream"), PDF = bytesOf("%PDF");
const TRAILER = bytesOf("trailer"), ENCRYPT = bytesOf("/Encrypt");

/** Calls found(num, end) for every "12 0 obj" in the file, in order. */
function eachObject(d, found) {
  const isWord = (c) => c >= 48 && c <= 57 || c >= 65 && c <= 90 || c === 95 || c >= 97 && c <= 122;
  for (let i = 2; i < d.length; i++) {
    // look at every third byte only: "obj" can't hide between two of them
    const c = d[i];
    if (c !== 0x6A) {
      if (c === 0x62) continue;
      if (c === 0x6F) i++;
      else i += 2;
      continue;
    }
    if (d[i - 1] !== 0x62 || d[i - 2] !== 0x6F || i + 1 < d.length && isWord(d[i + 1])) continue;
    let p = i - 3;
    const back = (test) => {
      const from = p;
      while (p >= 0 && test(d[p])) p--;
      return from !== p;
    };
    const isDigit = (x) => KIND[x] === DIGIT;
    if (!back(isPatternSpace) || !back(isDigit) || !back(isPatternSpace)) continue;
    const last = p;
    if (!back(isDigit)) continue;
    let num = 0;
    for (let k = p + 1; k <= last; k++) num = num * 10 + d[k] - 48;
    found(num, i + 1);
  }
}

class Document {
  constructor(data) {
    if (indexOf(data, PDF, 0, Math.min(1024, data.length)) === -1) throw new PDFError("not a PDF");
    this.data = data;
    this.objects = new Map();  // num -> [dict or value, stream bytes or null]
    // the "endstream" found last, so a file of unfinished streams isn't searched again and again
    let nextEnd = -2;
    eachObject(data, (num, end) => {
      const lex = new Lexer(data, end);
      const value = lex.token();
      let stream = null;
      lex.skip();
      if (isDict(value) && isAt(data, STREAM, lex.pos)) {
        let start = lex.pos + 6;
        if (data[start] === 13 && data[start + 1] === 10) start += 2;
        else if (data[start] === 10 || data[start] === 13) start++;
        const length = value.get("Length");
        let stop = -1;
        if (Number.isInteger(length) && length >= 0) {
          let after = start + length;
          const limit = after + 30;
          while (after < limit && isPatternSpace(data[after])) after++;
          if (after + ENDSTREAM.length <= limit && isAt(data, ENDSTREAM, after)) stop = start + length;
        }
        if (stop === -1) {
          if (nextEnd !== -1 && nextEnd < start) nextEnd = indexOf(data, ENDSTREAM, start);
          stop = nextEnd === -1 ? data.length : nextEnd;
        }
        stream = data.subarray(start, stop);
      }
      this.objects.set(num, [value, stream]);  // later copies (incremental updates) win
    });
    if (this.isEncrypted()) throw new PDFError("this PDF is password-protected");
    this.unpackObjects();
  }

  isEncrypted() {
    for (const [value] of this.objects.values()) {
      if (isDict(value) && isNamed(value.get("Type"), "XRef") && value.get("Encrypt")) return true;
    }
    const end = latin1(this.data.subarray(Math.max(0, this.data.length - 4096)));
    if (/\/Encrypt[ \t-\r]+\d+[ \t-\r]+\d+[ \t-\r]+R/.test(end)) return true;
    for (let at = indexOf(this.data, TRAILER); at !== -1;) {
      let stop = this.data.indexOf(0x25, at);
      if (stop === -1) stop = this.data.length;
      if (indexOf(this.data, ENCRYPT, at, stop) !== -1) return true;
      at = indexOf(this.data, TRAILER, stop);
    }
    return false;
  }

  /** Adds the objects packed inside object streams. */
  unpackObjects() {
    for (const [num, [value, stream]] of [...this.objects]) {
      if (!isDict(value) || !isNamed(value.get("Type"), "ObjStm") || stream === null) continue;
      let body;
      try {
        body = this.streamData(num);
      } catch (e) {
        if (e instanceof PDFError) continue;
        throw e;
      }
      const n = whole(this.get(value.get("N"))), first = whole(this.get(value.get("First")));
      const header = new Lexer(body.subarray(0, first)), pairs = [];
      for (let i = 0; i < n && header.pos < header.data.length; i++) pairs.push([header.token(), header.token()]);
      for (const [id, offset] of pairs) {
        if (Number.isInteger(id) && Number.isInteger(offset) && !this.objects.has(id)) {
          this.objects.set(id, [new Lexer(body, first + offset).token(), null]);
        }
      }
    }
  }

  get(value) {
    for (let seen = 0; value instanceof Ref && seen < 20; seen++) value = this.objects.get(value.num)?.[0] ?? null;
    return value ?? null;
  }

  streamData(refOrNum) {
    const [value, raw] = this.objects.get(refOrNum instanceof Ref ? refOrNum.num : refOrNum) ?? [null, null];
    if (raw === null || !isDict(value)) return new Uint8Array(0);
    return unpackStream(raw, this.get(value.get("Filter")), this.get(value.get("DecodeParms")));
  }

  /** Page dictionaries in order (with inherited Resources filled in). */
  pages() {
    const dicts = [...this.objects.values()].map(([value]) => value).filter(isDict);
    const catalog = dicts.find((v) => isNamed(v.get("Type"), "Catalog"));
    const out = [];
    let visits = 0;
    const walk = (ref, inherited, depth) => {
      const node = this.get(ref);
      if (!isDict(node) || depth > 30 || out.length >= MAX_PAGES || ++visits > MAX_VISITS) return;
      const resources = filled(this.get(node.get("Resources"))) ?? inherited;
      if (isNamed(node.get("Type"), "Pages") || node.has("Kids")) {
        const kids = this.get(node.get("Kids"));
        for (const kid of Array.isArray(kids) ? kids : []) walk(kid, resources, depth + 1);
      } else {
        out.push(new Map(node).set("Resources", resources));
      }
    };
    if (catalog) walk(catalog.get("Pages"), null, 0);
    // no usable page tree: every page object, in file order
    return out.length ? out : dicts.filter((v) => isNamed(v.get("Type"), "Page")).slice(0, MAX_PAGES);
  }
}

// ---------- fonts ----------
const WIN_ANSI = {0x80: "€", 0x82: "‚", 0x83: "ƒ", 0x84: "„", 0x85: "…", 0x86: "†", 0x87: "‡", 0x88: "ˆ", 0x89: "‰",
  0x8A: "Š", 0x8B: "‹", 0x8C: "Œ", 0x8E: "Ž", 0x91: "‘", 0x92: "’", 0x93: "“", 0x94: "”", 0x95: "•", 0x96: "–",
  0x97: "—", 0x98: "˜", 0x99: "™", 0x9A: "š", 0x9B: "›", 0x9C: "œ", 0x9E: "ž", 0x9F: "Ÿ"};
const GLYPHS = new Map(Object.entries({space: " ", endash: "–", emdash: "—", quoteleft: "‘", quoteright: "’",
  quotedblleft: "“", quotedblright: "”", bullet: "•", fi: "fi", fl: "fl", ff: "ff", ffi: "ffi", ffl: "ffl",
  adieresis: "ä", odieresis: "ö", aring: "å", Adieresis: "Ä", Odieresis: "Ö", Aring: "Å", eacute: "é", udieresis: "ü",
  hyphen: "-", minus: "−", period: ".", comma: ",", colon: ":", semicolon: ";", parenleft: "(", parenright: ")",
  slash: "/", quotesingle: "'", ellipsis: "…", degree: "°", multiply: "×", plusminus: "±", germandbls: "ß",
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9"}));

function glyph(name) {
  const known = GLYPHS.get(name);
  if (known !== undefined) return known;
  if (name.length === 1) return name;
  const m = /^uni([0-9A-Fa-f]{4})$/.exec(name) ?? /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  const code = m ? parseInt(m[1], 16) : 0x110000;
  return code < 0x110000 ? String.fromCodePoint(code) : "";
}

const utf16 = new TextDecoder("utf-16be", {fatal: true, ignoreBOM: true});

function decodeUTF16(bytes) {
  try {
    return utf16.decode(bytes);
  } catch {
    return "";
  }
}

class Font {
  constructor(doc, ref) {
    const font = filled(doc.get(ref)) ?? new Map();
    this.twoBytes = isNamed(font.get("Subtype"), "Type0");
    this.maps = [null, new Map(), new Map()];  // by the code's length in bytes: code -> text
    this.simple = new Map();
    const encoding = doc.get(font.get("Encoding"));
    const differences = isDict(encoding) ? doc.get(encoding.get("Differences")) : null;
    let code = 0;
    for (const item of Array.isArray(differences) ? differences : []) {
      if (typeof item === "number") code = item;
      else if (item instanceof Name) this.simple.set(code++, glyph(item.text));
    }
    if (font.get("ToUnicode") instanceof Ref) {
      try {
        this.readTable(latin1(doc.streamData(font.get("ToUnicode"))));
      } catch (e) {
        if (!(e instanceof PDFError)) throw e;
      }
    }
    this.single = Array.from({length: 256}, (_, c) => this.maps[1].get(c)
      ?? (this.simple.get(c) || WIN_ANSI[c] || (c >= 32 ? String.fromCharCode(c) : "")));
  }

  /** A ToUnicode table: which codes mean which text. */
  readTable(table) {
    const S = "[ \\t-\\r]*", HEXES = "<([0-9A-Fa-f]+)>";
    const blocks = (name) => [...table.matchAll(new RegExp(`begin${name}([^]*?)end${name}`, "g"))].map((m) => m[1]);
    const bytes = (hex) => hexBytes(bytesOf(hex), 0, hex.length);
    const seen = new Map();  // code length -> the codes of that length
    const add = (number, size, text) => {
      if (number >= 256 ** size) return;
      if (!seen.has(size)) seen.set(size, new Set());
      seen.get(size).add(number);
      if (size === 1 || size === 2) this.maps[size].set(number, text);
    };

    let widest = 0;
    for (const block of blocks("codespacerange")) {
      for (const m of block.matchAll(new RegExp(`${HEXES}${S}<[0-9A-Fa-f]+>`, "g"))) {
        widest = Math.max(widest, m[1].length >> 1);
        this.twoBytes = widest >= 2;
      }
    }
    for (const block of blocks("bfchar")) {
      for (const [, code, text] of block.matchAll(new RegExp(`${HEXES}${S}<([0-9A-Fa-f]*)>`, "g"))) {
        const raw = bytes(code);
        add(raw.reduce((n, c) => n * 256 + c, 0), raw.length, decodeUTF16(bytes(text)));
      }
    }
    const range = new RegExp(`${HEXES}${S}${HEXES}${S}(<[0-9A-Fa-f]*>|\\[[^\\]]*\\])`, "g");
    for (const block of blocks("bfrange")) {
      for (const [, lo, hi, target] of block.matchAll(range)) {
        const from = parseInt(lo, 16), to = parseInt(hi, 16), size = lo.length >> 1;
        if (to - from > 5000) continue;
        if (target.startsWith("[")) {
          [...target.matchAll(/<([0-9A-Fa-f]*)>/g)].forEach((m, k) => add(from + k, size, decodeUTF16(bytes(m[1]))));
          continue;
        }
        const first = bytes(target.slice(1, -1)), width = Math.max(2, first.length);
        for (let k = 0; k <= to - from; k++) {
          // the last bytes count up; a long text before them (a ligature's first letters) stays as it is
          const text = plus(first, width, k);
          add(from + k, size, text ? decodeUTF16(text) : "");
        }
      }
    }
    // the entries' own length beats the declared code space, which some writers get wrong
    const lengths = [...seen].sort((a, b) => b[1].size - a[1].size || a[0] - b[0]);
    if (lengths.length) this.twoBytes = lengths[0][0] >= 2;
  }

  decode(raw) {
    let out = "";
    if (!this.twoBytes) {
      for (let i = 0; i < raw.length; i++) out += this.single[raw[i]];
      return out;
    }
    const map = this.maps[2];
    for (let i = 0; i + 1 < raw.length; i += 2) out += map.get(raw[i] << 8 | raw[i + 1]) ?? "";
    return out;
  }
}

/** first + k as a number of `width` bytes; null when it doesn't fit. */
function plus(first, width, k) {
  const out = new Uint8Array(width);
  out.set(first, width - first.length);
  for (let i = width - 1; i >= 0 && k; i--) {
    k += out[i];
    out[i] = k & 255;
    k >>= 8;
  }
  return k ? null : out;
}

// ---------- the text ----------
const isNumber = (x) => typeof x === "number";

function pageText(doc, content, resourcesRef, out, depth = 0, fonts = new Map()) {
  const resources = filled(doc.get(resourcesRef)) ?? new Map();
  const fontDict = filled(doc.get(resources.get("Font"))) ?? new Map();
  const forms = filled(doc.get(resources.get("XObject"))) ?? new Map();
  const lex = new Lexer(content), stack = [];
  const show = (raw) => out.push(font ? font.decode(raw) : latin1(raw));
  let font = null, lastY = null, size = 1, scale = 1;  // font size (Tf) and the text matrix's vertical scale (Tm)
  for (;;) {
    const t = lex.token();
    if (t === null) break;
    if (!(t instanceof Op)) {
      stack.push(t);
      if (stack.length > 200) stack.splice(0, 100);
      continue;
    }
    const n = stack.length, top = n ? stack[n - 1] : null;
    if (t === TF && n >= 2 && stack[n - 2] instanceof Name) {
      const ref = fontDict.get(stack[n - 2].text) ?? null, key = ref instanceof Ref ? ref.num : ref;
      if (!fonts.has(key)) fonts.set(key, new Font(doc, ref));
      font = fonts.get(key);
      if (isNumber(top) && top) size = Math.abs(top);
    } else if (isShow(t) && top instanceof Uint8Array) {
      if (t !== TJ) out.push("\n");
      show(top);
    } else if (t === TJ_LIST && Array.isArray(top)) {
      for (const part of top) {
        if (part instanceof Uint8Array) show(part);
        else if (isNumber(part) && part < -180) out.push(" ");
      }
    } else if ((t === TD || t === TD_LEADING) && n >= 2 && isNumber(top)) {
      // a move of most of a line is a new line; smaller ones (subscripts, kerning) carry on the same line
      if (Math.abs(top) > 0.7 * size) out.push("\n");
    } else if (t === TM && n >= 6 && stack.slice(-6).every(isNumber)) {
      scale = Math.abs(stack[n - 3]) || 1;
      if (lastY === null || Math.abs(top - lastY) > 0.7 * size * scale) out.push("\n");
      else if (out.length && !/[ \n]$/.test(out[out.length - 1])) out.push(" ");
      lastY = top;
    } else if (t === T_STAR || t === ET) {
      out.push("\n");
    } else if (t === DO && top instanceof Name && depth < MAX_FORM_DEPTH) {
      const ref = forms.get(top.text), form = doc.get(ref);
      if (ref instanceof Ref && isDict(form) && isNamed(form.get("Subtype"), "Form")) {
        const own = form.get("Resources"), used = own instanceof Ref || filled(own) ? own : resources;
        try {
          pageText(doc, doc.streamData(ref), used, out, depth + 1, fonts);
        } catch (e) {
          if (!(e instanceof PDFError)) throw e;
        }
      }
    } else if (t === BI) {  // an inline picture: skip to its end
      const end = indexOf(content, [0x45, 0x49], lex.pos);
      lex.pos = end === -1 ? content.length : end + 2;
    }
    stack.length = 0;
  }
}

/** One page's content streams, one after another. */
function pageContent(doc, page) {
  const contents = doc.get(page.get("Contents"));
  const chunks = [];
  let size = 0;
  for (const ref of Array.isArray(contents) ? contents : [page.get("Contents")]) {
    if (!(ref instanceof Ref) || size > MAX_UNPACKED) continue;
    try {
      const data = doc.streamData(ref);
      chunks.push(data);
      size += data.length + 1;
    } catch (e) {
      if (!(e instanceof PDFError)) throw e;
    }
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(size).fill(10);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length + 1;
  }
  return out;
}

const PAIR = /[\ud800-\udbff][\udc00-\udfff]/;

/** How many characters; one outside the basic plane counts once, as in Python. */
export const charCount = (s) => PAIR.test(s) ? [...s].length : s.length;

/** The first n characters. */
export function cut(s, n) {
  if (s.length <= n) return s;
  // (n characters are at most 2n units long)
  const start = s.slice(0, n * 2);
  return PAIR.test(start) ? Array.from(start).slice(0, n).join("") : s.slice(0, n);
}

/** The PDF's text ("" when it has none we can read), up to `limit` characters. Throws PDFError for bytes that aren't a
 *  readable PDF. */
export function text(bytes, limit = null) {
  if (bytes.length > MAX_BYTES) throw new PDFError("the PDF is too big to read");
  const doc = new Document(bytes);
  const pages = [];
  let total = 0;
  for (const page of doc.pages()) {
    const out = [];
    pageText(doc, pageContent(doc, page), page.get("Resources"), out);
    const squeezed = strip(out.join("").replace(/[ \t\u00a0]+/g, " ").replace(/ ?\n[ \n]*/g, "\n"));
    pages.push(squeezed);
    total += charCount(squeezed);
    if (limit && total > limit) break;
  }
  const joined = pages.filter(Boolean).join("\n\n");
  return limit ? cut(joined, limit) : joined;
}
