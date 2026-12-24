import assert from "node:assert/strict";
import { test } from "node:test";
import { fold, searchQuery, SearchIndex } from "../extension/backend/search.js";
import { noPython, noRealData, python } from "./parity.js";
import { PYTHON_CACHE, realCache } from "./realdata.js";
import { sampleCache, sampleData } from "./sample.js";

const refs = (hits) => hits.map((h) => h.ref);
const doc = (ref, title, body = "", place = "") => ({ kind: "page", ref, title, body, place });

test("finds words by their beginning, everywhere in a course", async () => {
  const cache = await sampleCache();
  const [first] = cache.search("rules");
  assert.deepEqual([first.kind, first.ref, first.course_code, first.finished], ["page", "lab-rules", "MVE001", 0]);
  assert.match(first.snippet + first.title, /\x02Rules\x03/);
  assert.deepEqual(refs(cache.search("lecture slides")), ["701"], "found by the module item's title too");
  assert.ok(refs(cache.search("lectu")).includes("701"), "an unfinished word");
  assert.equal(cache.search("week")[0].kind, "module", "a name match ranks above a place match");
  assert.deepEqual(cache.search('"; DROP TABLE tasks; --'), [], "odd input is just words");
  assert.deepEqual([cache.search(""), cache.search("  _ - "), cache.search(null)], [[], [], []]);
  assert.ok(cache.search("rules", 1).length);
  assert.deepEqual(cache.search("rules", 3), []);
  assert.deepEqual(refs(cache.search("basis")), ["61"], "replies are searchable");
  assert.equal(cache.search("syllabus grading")[0].kind, "syllabus");
  assert.deepEqual(cache.search("course book").map((h) => [h.kind, h.ref, h.url]),
    [["link", "607", "https://book.example/"]]);
  assert.deepEqual(refs(cache.search("vectors")).sort(), ["41", "61"]);
  assert.deepEqual(cache.search("graded quiz").map((h) => h.kind), [], "graded quizzes are found as tasks");
});

test("a course synced again replaces its part", async () => {
  const cache = await sampleCache();
  assert.ok(cache.search("rules").length);
  const data = sampleData(1);
  data.pages[2].body = "<p>Safety first</p>";
  await cache.replaceCourseData(1, data, 6);
  assert.deepEqual(refs(cache.search("safety")), ["lab-rules"]);
  assert.ok(!cache.search("rules").some((h) => h.snippet.includes("Rules")));
});

test("current courses come before finished ones, and names before texts", () => {
  const index = new SearchIndex();
  index.setCourse(1, [doc("a", "Other", "matrix matrix matrix"), doc("b", "Matrix")]);
  index.setCourse(2, [doc("c", "Matrix")]);
  const order = (id) => ({ 1: 1, 2: 0 })[id];
  assert.deepEqual(refs(index.query("matrix", { order })), ["c", "b", "a"]);
  assert.deepEqual(refs(index.query("matrix", { order: (id) => (id === 2 ? null : 0) })), ["b", "a"]);
  assert.deepEqual(refs(index.query("matrix", { order, limit: 1 })), ["c"]);
  index.removeCourse(2);
  assert.deepEqual(refs(index.query("matrix", { order })), ["b", "a"]);
});

test("accents, capitals and odd characters", () => {
  assert.deepEqual(searchQuery("Övning_2 Läb a+b"), [["ovning", "2"], ["lab"], ["a"], ["b"]]);
  assert.equal(searchQuery("a b c d e f g h i j k l m n").length, 12);
  assert.equal(fold("Å-é ø ß").folded, " a e ø ß");
  const index = new SearchIndex();
  // letters with the accents on their own, as in names of files from a Mac
  const accents = "Den o\u0308vre gra\u0308nsen";
  index.setCourse(1, [doc("1", accents), doc("2", "f(\u{1d465}) = \u{1d466}2 \u{1f600} done"),
    doc("3", "dugga_1 dugga 2 dugga,1b")]);
  assert.equal(index.query("övre gräns")[0].title, "Den \x02o\u0308vre\x03 \x02gra\u0308nsen\x03");
  assert.equal(index.query("\u{1d466} done")[0].title, "f(\u{1d465}) = \x02\u{1d466}2\x03 \u{1f600} \x02done\x03");
  assert.equal(index.query("dugga_1")[0].title, "\x02dugga_1\x03 dugga 2 \x02dugga,1b\x03",
    "the parts follow each other");
});

test("indexing goes on in short slices, and a search finishes it", async () => {
  const index = new SearchIndex();
  let made = 0;
  const slow = Array.from({ length: 30 }, (_, i) => ({ ...doc(i, `n${i}`), body: () => {
    const until = performance.now() + 5;
    while (performance.now() < until);
    made++;
    return "word";
  } }));
  index.setCourse(1, slow);
  assert.equal(made, 0, "nothing is read before it's needed");
  const done = index.warmUp();
  assert.equal(index.warmUp(), done, "one at a time");
  await new Promise((r) => setTimeout(r));
  assert.ok(made > 0 && made < 15, "a slice, not all");
  assert.equal(index.query("word").length, 30, "a search that comes first doesn't miss anything");
  await done;
  assert.equal(made, 30, "and nothing is read twice");
});

test("a megabyte of the same word is searched in a moment", () => {
  for (const body of ["a ".repeat(5e5), "a_".repeat(5e5), "a. ".repeat(3e5) + "b", "a" + " ".repeat(1e6) + "b", "x".repeat(1e6)]) {
    const index = new SearchIndex();
    index.setCourse(1, [doc("p", body, body)]);
    index.setFile(7, body);
    const from = performance.now();
    for (const typed of ["a", "a b", "a_b", "a_a_b"]) { index.query(typed); index.queryFiles(typed); }
    assert.ok(performance.now() - from < 10_000);
  }
});

test("one unreadable course doesn't stop the others", (t) => {
  t.mock.method(console, "warn", () => {});
  const index = new SearchIndex();
  index.setCourse(1, () => { throw new TypeError("odd data"); });
  index.setCourse(2, [doc("1", "word")]);
  assert.equal(index.query("word").length, 1);
});

// ---------- next to FTS5 ----------
const FTS = `
import sqlite3
from cache import search_query
db = sqlite3.connect(":memory:")
db.execute("CREATE VIRTUAL TABLE s USING fts5(title, body, place, tokenize = 'unicode61 remove_diacritics 2')")
db.executemany("INSERT INTO s (rowid, title, body, place) VALUES (?, ?, ?, ?)",
  [(i, *d) for i, d in enumerate(data["docs"])])
out = []
for q in data["queries"]:
    fts = search_query(q)
    out.append([list(r) for r in db.execute("""
        SELECT rowid, highlight(s, 0, char(2), char(3)), snippet(s, 1, char(2), char(3), '…', 14),
               snippet(s, 2, char(2), char(3), '…', 10), -bm25(s, 10.0, 1.0, 3.0) AS score
        FROM s WHERE s MATCH ? ORDER BY score DESC, rowid""", (fts,))] if fts else [])
`;

test("hits, order, marks and snippets are FTS5's", { skip: noPython }, (t) => {
  let seed = 3;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return Math.floor(seed / 2 ** 31 * n); };
  const words = ["lab", "Labb", "läb", "la\u0308bb", "övning", "a", "ab", "b", "A_b", "dugga_1", "x2", "ﬁn", "1",
    "12",
    "Ångström", "\u{1d465}y", "µ", "ß", "naïve", "end"];
  const between = [" ", " ", " ", "  ", ". ", ": ", ", ", "-", "_", "\n", " \u{1f600} ", "...", "’", "\u0308 "];
  const text = (n) => Array.from({ length: random(n) },
    () => words[random(words.length)] + between[random(between.length)]).join("");
  const docs = Array.from({ length: 150 }, () => [text(6), text(random(3) ? 60 : 12), text(20)]);
  const queries = [...words, "l", "la b", "a a", "a ab b", "lab end övn", "a_b 1", "dugga_1 x", "end lab", "_ a", "zzz",
    "a_", "naive 12"];
  const index = new SearchIndex();
  index.setCourse(1, docs.map(([title, body, place], i) => doc(i, title, body, place)));
  const theirs = python(FTS, { docs, queries });
  let hits = 0;
  queries.forEach((q, i) => {
    const mine = index.query(q, { limit: 1000 });
    const want = theirs[i];
    hits += want.length;
    assert.deepEqual(refs(mine).map(Number).sort((a, b) => a - b), want.map((r) => r[0]).sort((a, b) => a - b),
      `hits of ${q}`);
    const scores = new Map(want.map((r) => [String(r[0]), r[4]]));
    for (let k = 1; k < mine.length; k++) assert.ok(scores.get(mine[k - 1].ref) >= scores.get(mine[k].ref) - 1e-9,
      `order of ${q}`);
    const by = new Map(want.map((r) => [String(r[0]), r]));
    for (const h of mine) assert.deepEqual([h.title, h.snippet, h.place], by.get(h.ref).slice(1, 4),
      `marks of ${q} in ${h.ref}`);
  });
  t.diagnostic(`${queries.length} searches, ${hits} hits compared`);
});

test("the real data: the same hits as in Python, quickly", { skip: noRealData, timeout: 300_000 }, async (t) => {
  // words and beginnings of words taken evenly from the data itself, alone and two together
  const theirs = python(PYTHON_CACHE + `
import re
with cache.connect() as db:
    texts = [f"{r[0]} {r[1]} {r[2]}" for r in db.execute("SELECT title, body, place FROM search ORDER BY rowid")]
    texts += [r[0] for r in db.execute("SELECT body FROM file_search")]
words = sorted({w for x in texts for w in re.findall(r"\\w+", x.lower())})
step = max(1, len(words) // 260)
some = words[::step]
queries = some + [w[:3] for w in some[::4]] + [w[:1] for w in some[::20]]
for x in texts[::25]:
    ws = re.findall(r"\\w+", x.lower())
    if len(ws) > 3: queries.append(ws[0] + " " + ws[len(ws) // 2][:4])
out = [[q, [[h["kind"], h["course_id"], h["ref"], h["title"], h["snippet"], h["place"],
  h["finished"]] for h in cache.search(q, None, 100000)]] for q in queries]
`);
  const cache = await realCache();
  let longest = 0, total = 0;
  const step = cache.index.step.bind(cache.index);
  cache.index.step = (ms) => {
    const t0 = performance.now();
    const more = step(ms);
    const took = performance.now() - t0;
    longest = Math.max(longest, took);
    total += took;
    return more;
  };
  await cache.warmUpSearch();
  t.diagnostic(`indexing: ${total.toFixed(0)} ms in all, the longest slice ${longest.toFixed(0)} ms`);
  const slices = longest;

  const times = [];
  const key = (h) => h.slice(0, 3).join("|");
  // SQLite's list of characters is from before some emoji, which it takes for words: snippets with them may be cut
  // elsewhere
  const emoji = new Set([...cache.index.docs.rows].filter((r) =>
    /\p{Extended_Pictographic}/u.test(r.title.text + r.body.text + r.place.text))
    .map((r) => key([r.kind, r.course_id, r.ref])));
  let hits = 0, marks = 0, withEmoji = 0;
  const bad = [];
  theirs.forEach(([q, want], i) => {
    const t0 = performance.now();
    cache.search(q);
    times.push(performance.now() - t0);
    // all of them: where a list is cut off depends on hits that rank the same
    const found = cache.search(q, null, 100000);
    const mine = found.map((h) => [h.kind, h.course_id, h.ref, h.title, h.snippet, h.place, h.finished]);
    const a = new Map(mine.map((h) => [key(h), h])), b = new Map(want.map((h) => [key(h), h]));
    hits += b.size;
    if (a.size !== b.size || [...a.keys()].some((k) => !b.has(k))) bad.push(i);
    for (const [k, h] of a) if (b.has(k) &&
      JSON.stringify(h) !== JSON.stringify(b.get(k))) { if (emoji.has(k)) withEmoji++; else marks++; }
  });
  times.sort((x, y) => x - y);
  t.diagnostic(`${theirs.length} searches, ${hits} hits in Python; ${bad.length} searches with another set of hits; ` +
               `${marks} hits with other marks or snippets, and ${withEmoji} in texts with emoji`);
  t.diagnostic(`a search takes ${times[times.length >> 1].toFixed(1)} ms (median), ` +
               `${times.at(-1).toFixed(1)} ms at most`);
  assert.deepEqual(bad, [], "searches (by number) whose hits differ");
  assert.equal(marks, 0);
  assert.ok(times[times.length >> 1] < 30, "quick enough");
  assert.ok(slices < 100, "indexing doesn't hold up the page");
});
