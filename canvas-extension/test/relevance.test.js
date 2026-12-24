import assert from "node:assert/strict";
import { test } from "node:test";
import * as relevance from "../extension/backend/relevance.js";
import { differing, noPython, noRealData, python, seeded } from "./parity.js";

const { suggest, tokens } = relevance;
const file = (id, name, folder = "", extra = {}) => ({
  id, name, folder, size: 1, content_type: "", created_at: null, updated_at: null, modified_at: null,
    locked: 0, ...extra,
});
const task = (id, name, extra = {}) => ({ id, name, due_at: null, quiz_id: null, discussion_id: null, ...extra });

function graph() {
  const item = (id, module_id, position, title, type, content_id = null, page_url = null) =>
    ({ id, module_id, position, indent: 0, title, type, content_id, page_url, due_at: null });
  const link = (from_type, from_id, to_type, to_id) => ({ from_type, from_id, to_type, to_id, as_image: 0 });
  return {
    files: [[1, "Uppgift 3.pdf"], [2, "Uppgift 2.pdf"], [3, "Lab-PM.pdf"], [4, "Formelblad.pdf"], [5, "Random.pdf"],
            [6, "Uppgift 3.pdf"], [7, "Brandsäkerhet regler.pdf"]].map(([id, name]) => file(id, name)),
    pages: [{ url: "info", title: "Information om inlämningar", updated_at: null, locked: 0 },
            { url: "guide", title: "Guide", updated_at: null, locked: 0 }],
    items: [ // module 1: two parts; the task sits in the second
      item(10, 1, 1, "Intro", "SubHeader"), item(11, 1, 2, "Random", "File", 5), item(12, 1, 3, "Hand-ins",
        "SubHeader"),
      item(13, 1, 4, "Inl. uppg. 3", "Assignment", 100), item(14, 1, 5, "Formelblad", "File", 4),
      item(15, 2, 1, "Guide", "Page", null, "guide"), item(16, 2, 2, "Lab-PM", "File", 3)],
    links: [link("task", "100", "page", "info"), link("page", "info", "file", "1"), link("task", "100", "page",
      "guide")],
    modules: [{ id: 1, name: "Week 3", position: 1, unlock_at: null }, { id: 2, name: "Labs", position: 2,
      unlock_at: null }],
    tasks: [],
  };
}

test("rules", () => {
  const out = suggest(task(100, "Inl. uppg. 3"), graph());
  const main = new Map(out.main.map((c) => [`${c.type} ${c.id ?? c.url}`, c]));
  assert.ok(main.get("page info").reasons.includes("Linked from the task"));
  assert.ok(main.get("file 1").reasons.some((r) => r.includes("which the task links to")), "one step away");
  assert.ok(main.get("file 4").reasons.some((r) => r.includes("Same part of module")));
  assert.ok(main.get("file 3").reasons.some((r) => r.includes("Next to “Guide”")));
  assert.ok(!main.has("file 5"), "other part of the module, no other reason");
  assert.ok(!main.has("file 2"), "wrong number");
  assert.ok(!main.has("file 6"), "same name as file 1: shown once");
  assert.equal(out.main[0].url, "info", "strongest first");
  assert.ok(!("all" in out));
});

test("names", () => {
  assert.deepEqual(tokens("Inl. uppg. 3 - Möbius"), [new Set(["uppg", "mobius"]), new Set([3]), new Set()]);
  assert.deepEqual(tokens("Dugga2023-lösningar.pdf"), [new Set(["dugga", "losn"]), new Set(), new Set([2023])]);
  const g = graph();
  g.files.push(file(8, "Säkerhet.pdf"));
  const out = suggest(task(200, "Test i brandsäkerhet"), g);
  const found = [...out.main, ...out.maybe].find((c) => c.name === "Säkerhet.pdf");
  assert.ok(found, "Swedish compound words match");
  assert.ok(found.reasons[0].includes("“Säkerhet”"), "reasons quote the name as written");
});

test("same folder", () => {
  // GitHub issue 1: the lab's zips sit in the same Canvas folder as the lab instructions, with no other clue.
  const t = task(100, "Inl. uppg. 3");
  const g = graph();
  g.files[0].folder = "02 Lab"; // "Uppgift 3.pdf", found through the linked page
  g.files.push(file(20, "MatlabAndSimulink.zip", "02 Lab"), file(21, "ReportsTemplates.zip", "02 Lab"));
  for (let i = 0; i < 25; i++) g.files.push(file(30 + i, `Other ${i}.pdf`, "Big folder"));
  g.files[1].folder = "Big folder";
  const out = suggest(t, g, true);
  const maybe = new Map(out.maybe.map((c) => [c.name, c]));
  assert.ok(maybe.has("MatlabAndSimulink.zip"));
  assert.ok(maybe.get("ReportsTemplates.zip").reasons[0].includes("“02 Lab”"));
  assert.ok(!out.all.some((c) => c.name.startsWith("Other")), "big folders say nothing");
  g.files[0].folder = "";
  assert.ok(!suggest(t, g, true).all.some((c) => c.name === "MatlabAndSimulink.zip"), "nor does the top level");
});

test("the names inside zips are used", () => {
  const t = task(100, "Laboration 2: filter design");
  const g = graph();
  g.files.push(file(40, "material.zip", "", { zip_names: ["laboration2/filterdesign.m", "laboration2/data.csv"] }));
  const z = suggest(t, g, true).all.find((c) => c.id === 40);
  assert.ok(z.reasons[0].startsWith("Files inside match: "));
  g.files.at(-1).zip_names = ["src/main.m"];
  assert.ok(!suggest(t, g, true).all.some((c) => c.id === 40));
});

// ---------- the same as Python ----------
const list = ([words, numbers, years]) => [[...words].sort(), [...numbers].sort((a, b) => a - b), [...years].sort((a,
  b) => a - b)];

test("names: the same as Python", { skip: noPython }, () => {
  const names = ["", null, "a.pdf", "x.PDF", "x.pdf\n", "Uppgiften 12.docx", "LABORATION_3b", "Övning 007",
    "Tenta 2023-08-15", "1899 1900 2100 2101 99 100",
    "ﬁlter ½ x² ①", "İstanbul rapport", "ẞ straße", "\u{1f600} Lab 2 \u{1f600}", "❤\ufe0f Lab-rapport", "a\ufe0fbc",
      "tra\u0308ning Ö", "\u{1d400}bc",
    "ab\u0903cd e\u0301f \u05b0x \u0334y", "한국어 lab", "x m s i", "ex. fl hand ass", "föreläsningsanteckningar",
      "Lösningsförslag.tar.gz", "Ａ４ ｌａｂ"];
  const theirs = python(`
import relevance
def one(n):
    spelled = {}
    w, k, y = relevance.tokens(n, spelled)
    return [[sorted(w), sorted(k), sorted(y)], sorted(spelled.items())]
out = {"names": [one(n) for n in data], "constants": {k: v for k,
  v in vars(relevance).items() if k.isupper() and k[0] != "_"}}`, names);
  names.forEach((name, i) => {
    const spelled = new Map();
    assert.deepEqual([list(tokens(name, spelled)), [...spelled].sort()], theirs.names[i], JSON.stringify(name));
  });
  for (const [k, v] of Object.entries(theirs.constants)) assert.deepEqual(relevance[k], v, k);
});

/** Random courses, the same in every run. */
function madeUpCourses(count) {
  const random = seeded(7);
  const int = (n) => Math.floor(random() * n);
  const pick = (from) => from[int(from.length)];
  const words = ["Uppgift", "Lab", "laboration", "Föreläsning", "Dugga", "brandsäkerhet", "säkerhet", "filter",
    "Filterdesign", "design", "Möbius",
    "Rapport", "mall", "Övning", "lösningar", "tenta", "PM", "och", "\u{1f600}", "ﬁber", "Python", "matris",
      "Matriser", "HT", "å"];
  const name = () => Array.from({ length: 1 + int(4) }, () => (int(4) ? pick(words) : pick(["1", "2", "3", "12",
    "2023", "2024"])))
    .join(pick([" ", "_", "-", ""])) + pick(["", ".pdf", ".zip", ".docx"]);
  const date = () => pick([null, "", `2026-1${int(3)}-${10 + int(19)}T10:00:00Z`, `2026-12-0${1 + int(9)}`]);
  return Array.from({ length: count }, () => {
    const files = Array.from({ length: int(40) }, (_, i) => file(i + 1, name(), pick(["", "A", "B", "Lab"]), {
      created_at: date(), updated_at: date(), locked: int(2), zip_names: int(4) ? [] : [name() + "/" + name(), "a\\" +
        name(), name()] }));
    const pages = Array.from({ length: int(8) }, (_, i) => ({ url: `p${i}`, title: name(), updated_at: date(),
      locked: int(2) }));
    const items = Array.from({ length: int(70) }, (_, i) => {
      const type = pick(["File", "File", "File", "Page", "SubHeader", "Assignment", "Quiz", "Discussion",
        "ExternalUrl"]);
      return { id: i + 1, module_id: 1 + int(3), position: i, indent: 0, title: pick([name(), ""]), type, due_at: null,
               content_id: type === "Page" || type === "SubHeader" ? null : 1 + int(45),
                 page_url: type === "Page" ? `p${int(9)}` : null };
    });
    const links = Array.from({ length: int(25) }, () => {
      const to_type = pick(["file", "file", "page", "module_item", "url", "assignment"]);
      const [from_type, from_id] = pick([["task", "1"], ["page", `p${int(8)}`], ["page", `p${int(8)}`],
        ["announcement", "1"]]);
      return { from_type, from_id, to_type, as_image: 0,
               to_id: to_type === "page" ? `p${int(9)}` : to_type === "url" ? "https://x.example" : String(1 +
                 int(45)) };
    });
    const modules = [1, 2].map((id) => ({ id, name: pick([name(), null]), position: id, unlock_at: null }));
    return [task(1, name(), { due_at: date(), quiz_id: pick([null, 2]), discussion_id: pick([null, 3]) }),
            { files, pages, items, links, modules, tasks: [] }];
  });
}

const PYTHON = `
import relevance
def both(task, graph):
    return [relevance.suggest(dict(task), graph), relevance.suggest(dict(task), graph, wide=True)]
`;
const both = (t, g) => [suggest(t, g), suggest(t, g, true)];

test("made-up courses: the same as Python", { skip: noPython }, () => {
  const courses = madeUpCourses(1500);
  const theirs = python(PYTHON + "out = [both(t, g) for t, g in data]", courses);
  const different = differing(courses.map(([t, g]) => both(t, g)), theirs);
  if (different.length) assert.deepEqual(both(...courses[different[0]]),
    theirs[different[0]], `course ${different[0]} of ${different.length}`);
  assert.ok(theirs.filter(([r]) => r.main.length > 1).length > 300, "they do test something");
});

test("every real task: the same as Python", { skip: noRealData }, (t) => {
  // Private: only counts and ids may be shown.
  const real = python(PYTHON + `
from cache import Cache
db = real_db()
class ReadOnly:
    connect = staticmethod(lambda: db)
tasks = [dict(r) for r in db.execute("SELECT id, course_id, name, due_at, quiz_id, discussion_id FROM tasks")]
graphs = {c: Cache.course_graph(ReadOnly, c) for c in {t["course_id"] for t in tasks}}
out = {"tasks": tasks, "graphs": graphs, "results": [both(t, graphs[t["course_id"]]) for t in tasks]}`);
  const mine = real.tasks.map((d) => both(d, real.graphs[d.course_id]));
  const ids = real.tasks.map((d) => d.id);
  assert.deepEqual(differing(mine, real.results, ids), []);
  const found = real.results.filter(([, wide]) => wide.all.length).length;
  t.diagnostic(`${ids.length} real tasks, ${found} with candidates, wide and not: no differences`);
});
