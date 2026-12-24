// Unpacks deflate data (RFC 1951) and zlib streams (RFC 1950), synchronously. The browser's own
// DecompressionStream is async only, and gives nothing at all for a stream that's cut off, which real PDFs have.
//
// What counts as damaged is what zlib counts as damaged, so pdftext.js reads as much of a broken PDF as other readers do.

const LITERAL = 1 << 10, END = 1 << 11, INVALID = 1 << 9;
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577];
const CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MATCH = 258;      // the longest copy one symbol can ask for
const PADDING = 16;     // zero bytes after the end, so the bit reader never has to check for it

// A table entry is one number: code length (bits 0-3), extra bits (4-8), flags (9-11), value (12 and up).
const LIT_ENTRY = new Int32Array(288), DIST_ENTRY = new Int32Array(32), CODE_ENTRY = new Int32Array(19);
for (let i = 0; i < 288; i++) {
  LIT_ENTRY[i] = i < 256 ? LITERAL | i << 12 : i === 256 ? END
    : i < 286 ? LENGTH_EXTRA[i - 257] << 4 | LENGTH_BASE[i - 257] << 12 : INVALID;
}
for (let i = 0; i < 32; i++) DIST_ENTRY[i] = i < 30 ? Math.max(0, (i >> 1) - 1) << 4 | DIST_BASE[i] << 12 : INVALID;
for (let i = 0; i < 19; i++) CODE_ENTRY[i] = i << 12;

const litTable = new Int32Array(1 << 15), distTable = new Int32Array(1 << 15), codeTable = new Int32Array(1 << 7);
const counts = new Uint16Array(16), next = new Uint16Array(17), lengths = new Uint8Array(320);

/** Fills `table` for these code lengths; returns how many bits to look up at a time, or -1 for a set of lengths that
 *  can't be a code. `loose`: a single one-bit code (or none) is allowed, as zlib does for distances and literals. */
function build(table, lens, from, count, entries, loose) {
  counts.fill(0);
  for (let i = 0; i < count; i++) counts[lens[from + i]]++;
  let max = 15;
  while (max && !counts[max]) max--;
  if (!max) {  // no codes at all: fine until one is used
    if (!loose) return -1;
    table[0] = table[1] = INVALID | 1;
    return 1;
  }
  let left = 1;
  for (let n = 1; n <= 15; n++) {
    left = left * 2 - counts[n];
    if (left < 0) return -1;
  }
  if (left > 0 && (!loose || max !== 1)) return -1;
  const size = 1 << max;
  if (left > 0) table.fill(INVALID | 1, 0, size);
  counts[0] = 0;
  let code = 0;
  for (let n = 1; n <= max; n++) {
    code = code + counts[n - 1] << 1;
    next[n] = code;
  }
  for (let i = 0; i < count; i++) {
    const n = lens[from + i];
    if (!n) continue;
    let c = next[n]++, reversed = 0;
    for (let k = 0; k < n; k++) {
      reversed = reversed << 1 | c & 1;
      c >>= 1;
    }
    const entry = entries[i] | n;
    for (let k = reversed, step = 1 << n; k < size; k += step) table[k] = entry;
  }
  return max;
}

const fixedLit = new Int32Array(1 << 9), fixedDist = new Int32Array(1 << 5);
{
  const lens = new Uint8Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288);
  build(fixedLit, lens, 0, 288, LIT_ENTRY, false);
  build(fixedDist, new Uint8Array(32).fill(5), 0, 32, DIST_ENTRY, false);
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(i + 3800, data.length);  // as far as the sums stay whole numbers under 2^31
    for (; i < end; i++) b += a += data[i];
    a %= 65521;
    b %= 65521;
  }
  return (b << 16 | a) >>> 0;
}

/** {data, status}: status is "done", "cut" (the stream ends too early), "damaged", or "full" (maxOutput reached).
 *  `data` is everything unpacked until then. `expect`: the size if it's known, to get the memory right at once. */
export function inflateStatus(bytes, {zlib = true, maxOutput = Infinity, expect = 0} = {}) {
  let src = bytes, end = bytes.length, pos = 0;  // end: where the real bytes stop in src
  if (zlib) {
    if (end < 2) {
      // zlib looks at the header only when it has both bytes
      return {data: new Uint8Array(0), status: "cut"};
    }
    const cmf = src[0], flags = src[1];
    if ((cmf << 8 | flags) % 31 || (cmf & 15) !== 8 || cmf >> 4 > 7 || flags & 32) {
      return {data: new Uint8Array(0), status: "damaged"};
    }
    pos = 2;
  }
  let cap = Math.max(1024, Math.min(expect || bytes.length * 4, 1 << 28));
  if (cap > maxOutput) cap = Math.max(maxOutput, 0);
  let out = new Uint8Array(cap + MATCH), op = 0;
  let hold = 0, bits = 0, status = "";
  let safe = -1;        // up to here a few bytes can be read without passing the end
  let last = false;

  // Near the end, go on in a copy with zeros after it.
  function toTail() {
    const from = Math.max(0, pos - 4), rest = src.subarray(from, end);
    src = new Uint8Array(rest.length + PADDING);
    src.set(rest);
    end = rest.length;
    pos -= from;
    safe = Infinity;
  }
  function grow(need) {
    let size = cap;
    while (size < need) size *= 2;
    cap = Math.min(size, Math.max(maxOutput, need));
    const bigger = new Uint8Array(cap + MATCH);
    bigger.set(out.subarray(0, op));
    out = bigger;
  }
  // The slow reader, for block headers only.
  function take(n) {
    while (bits < n) {
      hold |= (pos < end ? src[pos] : 0) << bits;
      pos++;
      bits += 8;
    }
    const value = hold & (1 << n) - 1;
    hold >>>= n;
    bits -= n;
    return value;
  }
  const over = () => pos * 8 - bits > end * 8;

  // The hot loop: one block's symbols.
  function symbols(lit, litBits, dist, distBits) {
    const litMask = (1 << litBits) - 1, distMask = (1 << distBits) - 1;
    let s = src, p = pos, h = hold, b = bits, o = out, w = op, full = cap, result = "";
    const inTail = () => {
      pos = p;
      toTail();
      s = src;
      p = pos;
    };
    for (;;) {
      if (p > safe) inTail();
      if (safe === Infinity && p > end + 8) {  // only zeros left
        result = "cut";
        break;
      }
      if (b < 15) {
        h |= (s[p] | s[p + 1] << 8) << b;
        p += 2;
        b += 16;
      }
      let e = lit[h & litMask], n = e & 15;
      h >>>= n;
      b -= n;
      if (e & LITERAL) {
        if (safe === Infinity && p * 8 - b > end * 8) {
          result = "cut";
          break;
        }
        if (w >= full) {
          if (w >= maxOutput) {
            result = "full";
            break;
          }
          op = w;
          grow(w + 1);
          o = out;
          full = cap;
        }
        o[w++] = e >> 12;
        continue;
      }
      if (e & (END | INVALID)) {
        result = safe === Infinity && p * 8 - b > end * 8 ? "cut" : e & END ? "" : "damaged";
        break;
      }
      if (b < 15) {
        h |= (s[p] | s[p + 1] << 8) << b;
        p += 2;
        b += 16;
      }
      n = e >> 4 & 31;
      let length = (e >> 12) + (h & (1 << n) - 1);
      h >>>= n;
      b -= n;
      if (b < 15) {
        h |= (s[p] | s[p + 1] << 8) << b;
        p += 2;
        b += 16;
      }
      e = dist[h & distMask];
      n = e & 15;
      h >>>= n;
      b -= n;
      if (e & INVALID) {
        result = safe === Infinity && p * 8 - b > end * 8 ? "cut" : "damaged";
        break;
      }
      if (b < 15) {
        h |= (s[p] | s[p + 1] << 8) << b;
        p += 2;
        b += 16;
      }
      n = e >> 4 & 31;
      const back = (e >> 12) + (h & (1 << n) - 1);
      h >>>= n;
      b -= n;
      if (safe === Infinity && p * 8 - b > end * 8) {
        result = "cut";
        break;
      }
      if (back > w) {
        result = "damaged";
        break;
      }
      let tooMuch = false;
      if (w + length > full) {
        if (w + length > maxOutput) {
          tooMuch = true;
          length = maxOutput - w;
        }
        if (w + length > full) {
          op = w;
          grow(w + length);
          o = out;
          full = cap;
        }
      }
      for (let from = w - back, stop = w + length; w < stop;) o[w++] = o[from++];
      if (tooMuch) {
        result = "full";
        break;
      }
    }
    pos = p;
    hold = h;
    bits = b;
    op = w;
    return result;
  }

  safe = end - PADDING;
  while (!status && !last) {
    last = take(1) === 1;
    const type = take(2);
    if (over()) {
      status = "cut";
    } else if (type === 0) {
      take(bits & 7);
      const length = take(16);
      // (two steps: 32 bits at once don't fit in `hold`)
      const check = take(16);
      if (over()) {
        status = "cut";
      } else if (length !== (~check & 0xFFFF)) {
        status = "damaged";
      } else {
        pos -= bits >> 3;
        hold = bits = 0;
        let n = Math.min(length, end - pos);
        if (n < length) status = "cut";
        if (op + n > maxOutput) {
          n = maxOutput - op;
          status = "full";
        }
        if (op + n > cap) grow(op + n);
        out.set(src.subarray(pos, pos + n), op);
        op += n;
        pos += n;
      }
    } else if (type === 1) {
      status = symbols(fixedLit, 9, fixedDist, 5);
    } else if (type === 2) {
      const nlit = take(5) + 257, ndist = take(5) + 1, ncode = take(4) + 4;
      if (over()) {
        status = "cut";
        break;
      }
      if (nlit > 286 || ndist > 30) {
        status = "damaged";
        break;
      }
      lengths.fill(0, 0, 19);
      for (let i = 0; i < ncode; i++) lengths[CODE_ORDER[i]] = take(3);
      if (over()) {
        status = "cut";
        break;
      }
      const codeBits = build(codeTable, lengths, 0, 19, CODE_ENTRY, false);
      if (codeBits < 0) {
        status = "damaged";
        break;
      }
      const total = nlit + ndist;
      for (let i = 0; i < total && !status;) {
        while (bits < 14) {
          hold |= (pos < end ? src[pos] : 0) << bits;
          pos++;
          bits += 8;
        }
        const e = codeTable[hold & (1 << codeBits) - 1], symbol = e >> 12;
        hold >>>= e & 15;
        bits -= e & 15;
        if (symbol < 16) {
          if (over()) status = "cut";
          lengths[i++] = symbol;
          continue;
        }
        const repeat = symbol === 16 ? 3 + take(2) : symbol === 17 ? 3 + take(3) : 11 + take(7);
        if (over()) status = "cut";
        else if (symbol === 16 && !i || i + repeat > total) status = "damaged";
        else {
          lengths.fill(symbol === 16 ? lengths[i - 1] : 0, i, i + repeat);
          i += repeat;
        }
      }
      if (status) break;
      const litBits = lengths[256] ? build(litTable, lengths, 0, nlit, LIT_ENTRY, true) : -1;
      const distBits = litBits < 0 ? -1 : build(distTable, lengths, nlit, ndist, DIST_ENTRY, true);
      status = distBits < 0 ? "damaged" : symbols(litTable, litBits, distTable, distBits);
    } else {
      status = "damaged";
    }
  }
  const data = op === out.length ? out : out.slice(0, op);  // never keeps the spare room alive
  if (!status) {
    status = "done";
    if (zlib) {
      pos -= bits >> 3;
      if (pos + 4 > end) status = "cut";
      else if ((src[pos] << 24 | src[pos + 1] << 16 | src[pos + 2] << 8 | src[pos + 3]) >>> 0 !== adler32(data)) {
        status = "damaged";
      }
    }
  }
  return {data, status};
}

/** The unpacked bytes. A cut-off or damaged stream gives what could be read; with `strict` it throws instead.
 *  The output stops at maxOutput bytes (with `strict`, more than that throws). */
export function inflate(bytes, {zlib = true, maxOutput = Infinity, expect = 0, strict = false} = {}) {
  const {data, status} = inflateStatus(bytes, {zlib, maxOutput, expect});
  if (strict && status !== "done") {
    throw new Error(status === "cut" ? "the compressed data ends too early"
      : status === "full" ? "the unpacked data is too big" : "the compressed data is damaged");
  }
  return data;
}
