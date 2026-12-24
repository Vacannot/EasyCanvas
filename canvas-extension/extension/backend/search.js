// Search over plain text in memory, in place of the Python app's FTS5 tables. It finds, ranks and marks as FTS5
// does: words as its unicode61 tokenizer splits them with remove_diacritics 2 ("lab" finds "Läb"), bm25 for the
// order, and its highlight() and snippet().
//
// There's no word index: each text is kept a second time "folded" (lower case, accents gone, every character
// that isn't part of a word a space), and " lab" is looked up in it with indexOf. That's quick to build, never out of
// step with the text, and fast enough: a course list's worth of text is a few MB.

// around matching words (the page turns them into highlights, as text)
export const HIT_START = "\x02", HIT_END = "\x03";

const WEIGHTS = { title: 10, body: 1, place: 3 };
const COLUMNS = Object.keys(WEIGHTS);
const MAX_WORDS = 12;
const SLICE_MS = 20; // the background work stops for a moment after this long, so the page stays responsive

// ---------- folding ----------
const SPACE = 32, UNKNOWN = 0, DROP = 1; // DROP: an accent on its own; it belongs to the word but isn't written
const FOLDED = new Uint16Array(65536); // what each UTF-16 unit becomes, filled in as they turn up
const WORD = /^[\p{L}\p{N}\p{Co}]$/u;
const ACCENTS = /^\p{M}+$/u;
// The accents FTS5 knows on their own (the ones Latin letters are decomposed into)
const LONE_ACCENTS = new Set([0x300, 0x301, 0x302, 0x303, 0x304, 0x306, 0x307, 0x308, 0x309, 0x30a, 0x30b, 0x30c, 0x30f,
  0x311, 0x31b, 0x323, 0x324, 0x325, 0x326, 0x327, 0x328, 0x32d, 0x32e, 0x330, 0x331]);

// Letters with two small forms, which FTS5 takes as one (a micro sign finds a Greek mu)
const SAME = { "µ": "μ", "ς": "σ", "ſ": "s", "ϐ": "β", "ϑ": "θ", "ϕ": "φ", "ϖ": "π", "ϰ": "κ", "ϱ": "ρ", "ϵ": "ε" };

function foldChar(char) {
  if (SAME[char]) char = SAME[char];
  const code = char.codePointAt(0);
  if (LONE_ACCENTS.has(code)) return DROP;
  if (!WORD.test(char)) return SPACE;
  const lower = char.toLowerCase();
  const parts = lower.normalize("NFD");
  if (parts.length > 1 && /[a-z]/.test(parts[0]) && ACCENTS.test(parts.slice(1))) return parts.charCodeAt(0);
  return lower.length === char.length ? lower.codePointAt(0) : code;
}

/** {folded, map, tokens}: the text in searchable form with a space in front, so folded[i + 1] belongs to
 * text[i]. If accents standing on their own were dropped, map[i] gives the place in the text instead. */
export function fold(text) {
  const n = text.length;
  const out = new Uint16Array(n + 1);
  out[0] = SPACE;
  let map = null, k = 1, tokens = 0, inWord = false;
  for (let i = 0; i < n; i++) {
    const unit = text.charCodeAt(i);
    let f = FOLDED[unit];
    if (unit >= 0xd800 && unit < 0xe000) { // half of a character outside the basic plane (𝑥)
      const code = text.codePointAt(i);
      const to = code > 0xffff ? foldChar(String.fromCodePoint(code)) : SPACE;
      if (to > 0xffff) {
        const pair = String.fromCodePoint(to);
        if (map) { map[k - 1] = i; map[k] = i + 1; }
        out[k++] = pair.charCodeAt(0);
        out[k++] = pair.charCodeAt(1);
        i++;
        if (!inWord) { inWord = true; tokens++; }
        continue;
      }
      f = SPACE; // the other half, if any, comes round as one more space
    } else if (f === UNKNOWN) f = FOLDED[unit] = foldChar(text[i]);
    if (f === DROP) {
      if (inWord) {
        if (!map) { map = new Uint32Array(n + 1); for (let j = 0; j < k; j++) map[j] = j; }
        continue;
      }
      f = SPACE; // a word can't begin with one
    }
    if (map) map[k - 1] = i;
    out[k++] = f;
    if (f === SPACE) inWord = false;
    else if (!inWord) { inWord = true; tokens++; }
  }
  if (map) map[k - 1] = n;
  let folded = "";
  for (let i = 0; i < k; i += 8192) folded += String.fromCharCode.apply(null, out.subarray(i, Math.min(k, i + 8192)));
  return { folded, map, tokens };
}

/** What you typed as a list of phrases, or null. Every word must match the start of a word ("dugga" finds
 * "Dugga1_2023.pdf"); a word FTS5 would split ("a_b") is a phrase: its parts must follow each other. */
export function searchQuery(text) {
  const words = (String(text ?? "").toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []).slice(0, MAX_WORDS);
  const phrases = words.map((w) => fold(w).folded.trim().split(/ +/)).filter((parts) => parts[0]);
  return phrases.length ? phrases : null;
}

// ---------- matching ----------
/** Where a phrase begins in a folded text at or after `from`, or -1. */
function find(folded, phrase, from) {
  const first = " " + phrase[0];
  if (phrase.length === 1) return folded.indexOf(first, from);
  for (let at = folded.indexOf(first, from); at >= 0; at = folded.indexOf(first, at + 1)) {
    let end = at + first.length, i = 1;
    for (; i < phrase.length && folded[end] === " "; i++) {
      while (folded[end] === " ") end++;
      if (!folded.startsWith(phrase[i], end)) break;
      end += phrase[i].length;
    }
    if (i === phrase.length) return at;
  }
  return -1;
}

function count(folded, phrase) {
  let n = 0;
  for (let at = find(folded, phrase, 0); at >= 0; at = find(folded, phrase, at + 1)) n++;
  return n;
}

/** Where each word begins and ends in the folded text. */
function wordsOf(column) {
  const { folded, tokens } = column;
  const starts = new Uint32Array(tokens), ends = new Uint32Array(tokens);
  let at = 0;
  for (let i = 0; i < tokens; i++) {
    while (folded.charCodeAt(at) === SPACE) at++;
    starts[i] = at;
    at = folded.indexOf(" ", at);
    if (at < 0) at = folded.length;
    ends[i] = at;
  }
  return { starts, ends };
}

/** Every match in a column: [{word, phrase, size}], by place. */
function matches(column, words, phrases) {
  const out = [];
  phrases.forEach((phrase, p) => {
    let word = 0;
    for (let at = find(column.folded, phrase, 0); at >= 0; at = find(column.folded, phrase, at + 1)) {
      while (words.starts[word] !== at + 1) word++;
      out.push({ word, phrase: p, size: phrase.length });
    }
  });
  return out.sort((a, b) => a.word - b.word || a.phrase - b.phrase);
}

/** Text with the matches marked, from word `first` to word `last` (null: all of it, however long). */
function marked(column, words, found, first = 0, last = null) {
  const { text, map, tokens } = column;
  const place = (at) => (map ? map[at - 1] : at - 1);
  const cut = last !== null && last < tokens - 1;
  let from = first > 0 ? place(words.starts[first]) : 0;
  const stop = cut ? place(words.ends[last]) : text.length;
  if (last === null) last = tokens - 1;
  let out = first > 0 ? "…" : "";
  for (let i = 0; i < found.length;) {
    let start = found[i].word, end = start + found[i].size - 1;
    for (i++; i < found.length && found[i].word <= end; i++) end = Math.max(end, found[i].word + found[i].size - 1);
    if (start < first || start > last) continue; // FTS5 also leaves out a phrase that began before the snippet
    const a = place(words.starts[start]), b = place(words.ends[Math.min(end, last)]);
    out += text.slice(from, a) + HIT_START + text.slice(a, b) + HIT_END;
    from = b;
  }
  return out + text.slice(from, stop) + (cut ? "…" : "");
}

function highlight(column, phrases) {
  if (!phrases.some((p) => find(column.folded, p, 0) >= 0)) return column.text;
  const words = wordsOf(column);
  return marked(column, words, matches(column, words, phrases));
}

/** The best `size` words of a text: FTS5's own choice, which likes different words together and the start of a
 * sentence. Without a match, how the text begins. */
function snippet(column, phrases, size) {
  const { text, folded, tokens } = column;
  if (!tokens) return text;
  const words = wordsOf(column);
  const found = matches(column, words, phrases);
  let best = 0, start = 0;
  const score = (from, i) => { // the matches from the i-th on that fit in `size` words after `from`
    const seen = new Set();
    let points = 0, end = 0;
    for (; i < found.length && found[i].word < from + size; i++) {
      points += seen.has(found[i].phrase) ? 1 : 1000;
      seen.add(found[i].phrase);
      end = found[i].word + found[i].size;
    }
    return { points, end };
  };
  // where sentences begin: the first word, and words after "." or ":" and a space (kept up to the match being looked
  // at)
  const place = (at) => (column.map ? column.map[at - 1] : at - 1);
  const beginsSentence = (word) => {
    const before = place(words.starts[word]) - 1;
    let i = before;
    while (i >= 0 && " \t\n\r".includes(text[i])) i--;
    return i >= 0 && i !== before && (text[i] === "." || text[i] === ":");
  };
  let sentence = 0, looked = 0, inSentence = 0;
  for (let i = 0; i < found.length; i++) {
    const at = found[i].word;
    let same = i;
    while (same > 0 && found[same - 1].word === at) same--;
    const here = score(at, same);
    if (here.points > best) {
      best = here.points;
      start = at - Math.trunc((size - (here.end - at)) / 2);
      if (start + size > tokens) start = tokens - size;
      if (start < 0) start = 0;
    }
    if (tokens > size) {
      for (; looked < at; looked++) if (beginsSentence(looked + 1)) sentence = looked + 1;
      if (sentence < at) {
        while (found[inSentence].word < sentence) inSentence++;
        const points = score(sentence, inSentence).points + (sentence === 0 ? 120 : 100);
        if (points > best) { best = points; start = sentence; }
      }
    }
  }
  return marked(column, words, found, start, start + size - 1);
}

// ---------- the index ----------
const NO_TEXT = { text: "", folded: " ", map: null, tokens: 0 };
const columnOf = (text) => (text ? { text, ...fold(text) } : NO_TEXT);

/** One searchable table: rows with some text columns, and bm25 over them. */
class Table {
  constructor(weights) {
    this.weights = weights;
    this.columns = Object.keys(weights);
    this.rows = new Set();
    this.tokens = 0;
  }

  add(row) {
    row.tokens = this.columns.reduce((n, c) => n + row[c].tokens, 0);
    this.tokens += row.tokens;
    this.rows.add(row);
  }

  remove(row) {
    if (this.rows.delete(row)) this.tokens -= row.tokens;
  }

  /** The rows matching every phrase, best first. order(row): what comes before the ranking (0 first), null: leave
   * out. */
  query(phrases, order, limit) {
    const has = (row, phrase) => this.columns.some((c) => row[c].tokens && find(row[c].folded, phrase, 0) >= 0);
    const hitRows = phrases.map(() => 0); // how many rows have each phrase, for its weight: rare words count more
    const found = [];
    for (const row of this.rows) {
      let all = true;
      phrases.forEach((phrase, i) => { if (has(row, phrase)) hitRows[i]++; else all = false; });
      if (!all) continue;
      const first = order(row);
      if (first !== null) found.push({ row, first, score: 0 });
    }
    const average = this.tokens / this.rows.size;
    const rarity = hitRows.map((n) => Math.max(Math.log((this.rows.size - n + 0.5) / (n + 0.5)), 1e-6));
    for (const hit of found) {
      phrases.forEach((phrase, i) => {
        const freq = this.columns.reduce((n, c) => n + this.weights[c] * count(hit.row[c].folded, phrase), 0);
        hit.score += rarity[i] * freq * 2.2 / (freq + 1.2 * (0.25 + 0.75 * hit.row.tokens / average));
      });
    }
    return found.sort((a, b) => a.first - b.first || b.score - a.score).slice(0, limit).map((hit) => hit.row);
  }
}

export class SearchIndex {
  constructor() {
    this.clear();
  }

  clear() {
    this.docs = new Table(WEIGHTS);
    this.files = new Table({ body: 1 });
    this.byCourse = new Map(); // course id -> its rows in docs
    this.byFile = new Map();
    this.todo = new Map(); // "c<course id>" or "f<file id>" -> an iterator that does that part's work step by step
    this.warming = null;
  }

  /** A course's searchable things: [{kind, ref, url, title, body, place}], or a function that gives them. A body may be
   * a function too. Nothing is read before it's needed. */
  setCourse(courseId, docs) {
    this.removeCourse(courseId);
    this.todo.set(`c${courseId}`, this._courseWork(courseId, docs));
  }

  removeCourse(courseId) {
    this.todo.delete(`c${courseId}`);
    for (const row of this.byCourse.get(courseId) || []) this.docs.remove(row);
    this.byCourse.delete(courseId);
  }

  setFile(fileId, body) {
    this.removeFile(fileId);
    if (body) this.todo.set(`f${fileId}`, this._fileWork(fileId, body));
  }

  removeFile(fileId) {
    this.todo.delete(`f${fileId}`);
    const row = this.byFile.get(fileId);
    if (row) this.files.remove(row);
    this.byFile.delete(fileId);
  }

  * _courseWork(courseId, docs) {
    const rows = [];
    this.byCourse.set(courseId, rows);
    for (const doc of typeof docs === "function" ? docs() : docs) {
      const body = typeof doc.body === "function" ? doc.body() : doc.body;
      const row = { course_id: courseId, kind: doc.kind, ref: String(doc.ref), url: doc.url ?? null,
                    title: columnOf(doc.title), body: columnOf(body), place: columnOf(doc.place) };
      rows.push(row);
      this.docs.add(row);
      yield;
    }
  }

  * _fileWork(fileId, body) {
    const row = { file_id: fileId, body: columnOf(body) };
    this.byFile.set(fileId, row);
    this.files.add(row);
  }

  /** Does index work for about this many ms. Returns whether anything is left. */
  step(ms = Infinity) {
    const until = performance.now() + ms;
    for (const [key, work] of this.todo) {
      try {
        while (!work.next().done) if (performance.now() >= until) return true;
      } catch (e) { // one course with something unreadable in it must not stop the search of the others
        console.warn(`search: part of ${key} couldn't be indexed (${e.name})`);
      }
      this.todo.delete(key);
      if (performance.now() >= until) break;
    }
    return this.todo.size > 0;
  }

  /** Does the work in the background, in short slices. (A search that comes first does what's left itself.) */
  warmUp() {
    this.warming ??= (async () => {
      try {
        do await new Promise((resolve) => setTimeout(resolve)); while (this.step(SLICE_MS));
      } finally {
        this.warming = null;
      }
    })();
    return this.warming;
  }

  /** What matches, best first: [{course_id, kind, ref, url, title, snippet, place}]. order(courseId): 0 comes first,
   * then 1; null leaves the course out. */
  query(text, { courseId = null, limit = 50, order = () => 0 } = {}) {
    const phrases = searchQuery(text);
    if (!phrases) return [];
    this.step();
    const rows = this.docs.query(phrases, (r) => (courseId && r.course_id !== courseId ? null : order(r.course_id)),
      limit);
    return rows.map((r) => ({
      course_id: r.course_id, kind: r.kind, ref: r.ref, url: r.url, title: highlight(r.title, phrases),
      snippet: snippet(r.body, phrases, 14), place: snippet(r.place, phrases, 10),
    }));
  }

  /** Files whose text matches, best first: [{file_id, snippet}]. order(fileId): as for query. */
  queryFiles(text, { limit = 15, order = () => 0 } = {}) {
    const phrases = searchQuery(text);
    if (!phrases) return [];
    this.step();
    const rows = this.files.query(phrases, (r) => order(r.file_id), limit);
    return rows.map((r) => ({ file_id: r.file_id, snippet: snippet(r.body, phrases, 16) }));
  }
}
