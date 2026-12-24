// Which files and pages belong to a task: rules, strongest first, each with a reason you can read. A port of
// canvas-app/relevance.py.
//
// 1. linked from the task's description
// 2. linked from a page the task links to (one step away)
// 3. in the same module as the task, especially the same part of it (between the same sub-headings), or
//    linked from a page in that part; also next to a page the task links to (same part of the same module).
//    Small modules count for more than big ones, which are often "general information".
// 4. matching names: shared words and numbers ("Inl. uppg. 3" and "Uppgift 3.pdf")
// 5. added in the two weeks before the deadline
//
// Each rule adds points. Material with a strong reason goes in the main list; material with only a weak one
// (a name or a date) goes under "maybe related". No storage or page code here: suggest() takes plain data
// (Cache.courseGraph) so it can be tested on its own, and the AI ranking can reuse the candidates later.
import { strip } from "./html.js";
import { fromIso } from "./rows.js";

export const LINKED = 100;
export const ONE_STEP = 60;
export const SAME_PART = 40;
export const SAME_MODULE = [20, 12, 6]; // small module (up to 10 items), medium (up to 25), big
export const NEXT_TO_LINKED = 25;
export const LINKED_FROM_MODULE_PAGE = 20;
export const NAME_MAX = 30;
export const NUMBER_MATCH = 15;
export const NUMBER_CLASH = -15;
export const RECENT = 8;
export const ZIP_NAMES_MAX = 20; // names inside a zip count a little less than its own name
// same Canvas folder as a file already found: small folder (up to 8 files), up to 20; bigger: 0
export const SAME_FOLDER = [15, 10];

export const MAIN = 25; // points needed for the main list
export const MAYBE = 10; // and for "maybe related"
export const MAIN_MAX = 15;
export const MAYBE_MAX = 6;

const TWO_WEEKS = 14 * 24 * 3600 * 1000;

// words that mean the same thing (Swedish and English), first letters are enough
const SAME = {
  uppg: "uppg uppgift uppgifter inl inlamning inlamningsuppgift assignment hand ass",
  lab: "lab labb laboration laborationer laborations labs",
  ovn: "ovn ovning ovningar ovningsuppgifter exercise exercises ex",
  dugga: "dugga duggor duggan duggorna quiz test",
  tenta: "tenta tentamen tentor exam omtenta",
  losn: "losning losningar losningsforslag solution solutions svar answers facit",
  fl: "forelasning forelasningar fl lecture lectures lect",
  proj: "projekt project",
  rapport: "rapport report",
  sem: "seminarium seminar sem",
  pm: "pm instruktioner instructions anvisningar guide lab-pm",
};
const CANON = new Map(Object.entries(SAME).flatMap(([canon, words]) => words.split(" ").map((w) => [w, canon])));
const LONG_WORDS = [...CANON].filter(([word]) => word.length >= 5);
const STOP = new Set(("pdf doc docx ppt pptx xls xlsx txt zip m html png jpg jpeg " +
  "och i pa av for till med om en ett det den som the and of " +
  "to in a an on for with del part version ny new final slutlig " +
  "vt ht lp kurs course information info nr no uppl s v x").split(" "));

// ---------- small things Python does differently ----------
const combining = new Map(); // mark -> whether Unicode gives it a combining class (Python's unicodedata.combining)

function isCombining(ch) {
  let known = combining.get(ch);
  if (known === undefined) {
    // JavaScript can't ask for the class, but normalising sorts marks by it: one with a class changes places with
    // a mark of the highest common class (230) or of the lowest (1).
    const moves = (s) => s.normalize("NFD") !== s;
    known = moves("\u0301" + ch) || moves(ch + "\u0334");
    combining.set(ch, known);
  }
  return known;
}

/** Python's round(): halves go to the even number. */
function round(x) {
  const low = Math.floor(x);
  return x - low === 0.5 ? low + (low % 2 === 0 ? 0 : 1) : Math.round(x);
}

/** Python's order of texts: by code point. (JavaScript's < puts emoji before some rarer characters.) */
function compare(a, b) {
  if (a === b) return 0;
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    if (x[i] !== y[i]) return x[i].codePointAt(0) - y[i].codePointAt(0);
  }
  return x.length - y.length;
}

const hasSurrogates = (s) => /[\ud800-\udfff]/.test(s);
const length = (s) => (hasSurrogates(s) ? Array.from(s).length : s.length);
const cut = (s, start, end) => (hasSurrogates(s) ? Array.from(s).slice(start, end).join("") : s.slice(start, end));

const isDigits = (s) => /^[0-9]+$/.test(s);
const when = (text) => (text ? fromIso(text.slice(0, 19)) : null);

// ---------- names ----------
function fold(text) {
  return (text || "").toLowerCase().normalize("NFKD").replace(/\p{M}/gu, (ch) => (isCombining(ch) ? "" : ch));
}

/** [words, small numbers, years] (Sets) in a name, with Swedish letters folded and synonyms merged. originals,
 * if given (a Map), gets each word's first spelling as written, for showing in reasons. */
export function tokens(name, originals = null) {
  name = (name || "").replace(/\.[a-z0-9]{1,5}(?=\n?$)/, ""); // drop a file extension
  const folded = fold(name);
  if (length(folded) !== length(name)) name = folded; // folding changed the length (rare letters): no originals then
  const words = new Set(), numbers = new Set(), years = new Set();
  for (const m of folded.matchAll(/[a-z]+|[0-9]+/g)) {
    const part = m[0];
    if (isDigits(part)) {
      const n = Number(part);
      if (n >= 1900 && n <= 2100) years.add(n);
      else if (n < 100) numbers.add(n);
      continue;
    }
    let word = CANON.get(part);
    if (STOP.has(part) || (part.length < 2 && !word)) continue;
    // "uppgiften", "laborationen": match on the start
    word ??= LONG_WORDS.find(([start]) => part.startsWith(start))?.[1] ?? part;
    words.add(word);
    if (originals && !originals.has(word)) {
      const start = length(folded.slice(0, m.index));
      originals.set(word, cut(name, start, start + part.length));
    }
  }
  return [words, numbers, years];
}

const common = (a, b) => [...a].filter((x) => b.has(x));

/** For each module item, which part of the module it's in (parts are separated by sub-headings). */
function partsOf(items) {
  let part = 0;
  return items.map((it) => (it.type === "SubHeader" ? ++part : part));
}

function modulePoints(items) {
  const n = items.filter((it) => it.type !== "SubHeader").length;
  return SAME_MODULE[n <= 10 ? 0 : n <= 25 ? 1 : 2];
}

/** The file or page a module item shows: [type, key], or [null, null]. */
function shownBy(it) {
  if (it.type === "File") return ["file", it.content_id];
  if (it.type === "Page") return ["page", it.page_url];
  return [null, null];
}

function groupBy(rows, key) {
  const out = new Map();
  for (const row of rows) {
    const k = key(row);
    if (out.has(k)) out.get(k).push(row);
    else out.set(k, [row]);
  }
  return out;
}

const quoted = (bits) => bits.map((b) => `“${b}”`).join(", ");

/** {main: [...], maybe: [...]} for a task. Each entry: {type: "file" or "page", id (file id) or
 * url (page), name, score, reasons: [...], locked}. task: id, name, due_at, quiz_id,
 * discussion_id. graph: Cache.courseGraph(). wide: also return `all`, every candidate with points, best first
 * (for AI ranking). */
export function suggest(task, graph, wide = false) {
  const files = new Map(graph.files.map((f) => [f.id, f]));
  const pages = new Map(graph.pages.map((p) => [p.url, p]));
  const cands = new Map(); // "file 7" or "page intro" -> its entry
  const id = (kind, key) => `${kind} ${key}`;

  function cand(kind, key) {
    const row = kind === "file" ? files.get(key) : kind === "page" ? pages.get(key) : null;
    if (!row) return null;
    const k = id(kind, key);
    if (!cands.has(k)) {
      cands.set(k, kind === "file"
        ? { type: "file", id: key, name: row.name, score: 0, reasons: [], locked: Boolean(row.locked) }
        : { type: "page", url: key, name: row.title, score: 0, reasons: [], locked: Boolean(row.locked) });
    }
    return cands.get(k);
  }

  function add(c, points, reason) {
    if (c && !c.reasons.includes(reason)) {
      c.score += points;
      c.reasons.push(reason);
    }
  }

  const itemsById = new Map(graph.items.map((it) => [it.id, it]));

  /** A link's file or page, following module-item links to what they show. */
  function target(link) {
    const { to_type: type, to_id: to } = link;
    if (type === "module_item" && isDigits(to) && itemsById.has(Number(to))) return shownBy(itemsById.get(Number(to)));
    if (type === "file" && isDigits(to)) return ["file", Number(to)];
    if (type === "page") return ["page", to];
    return [null, null];
  }

  const linksByFrom = groupBy(graph.links, (ln) => `${ln.from_type} ${ln.from_id}`);
  const linksFrom = (type, from) => linksByFrom.get(`${type} ${from}`) || [];

  /** Points for everything a page links to, except itself. */
  function addLinkedFrom(page, points, reason) {
    for (const ln of linksFrom("page", page)) {
      const [kind, key] = target(ln);
      if (kind !== "page" || key !== page) add(cand(kind, key), points, reason);
    }
  }

  // 1 and 2: links from the task, and from the pages it links to
  for (const ln of linksFrom("task", task.id)) {
    const [kind, key] = target(ln);
    add(cand(kind, key), LINKED, "Linked from the task");
    if (kind === "page" && pages.has(key)) {
      addLinkedFrom(key, ONE_STEP, `Linked from “${pages.get(key).title}”, which the task links to`);
    }
  }

  // 3: the task's module, and the part of it between sub-headings
  const modules = new Map(graph.modules.map((m) => [m.id, m]));
  const byModule = groupBy(graph.items, (it) => it.module_id);
  const isTaskItem = (it) => (it.type === "Assignment" && it.content_id === task.id)
    || (it.type === "Quiz" && task.quiz_id && it.content_id === task.quiz_id)
    || (it.type === "Discussion" && task.discussion_id && it.content_id === task.discussion_id);

  for (const [moduleId, items] of byModule) {
    if (!items.some(isTaskItem)) continue;
    const moduleName = modules.get(moduleId)?.name || "module";
    const partOf = partsOf(items);
    const headings = new Map(); // part -> its sub-heading
    items.forEach((it, i) => { if (it.type === "SubHeader") headings.set(partOf[i], it.title); });
    const taskParts = new Set(partOf.filter((_, i) => isTaskItem(items[i])));
    items.forEach((it, i) => {
      const [kind, key] = shownBy(it);
      const c = cand(kind, key);
      if (!c) return;
      const samePart = headings.size > 0 && taskParts.has(partOf[i]);
      if (samePart) {
        const head = headings.get(partOf[i]);
        add(c, SAME_PART, `Same part of module “${moduleName}”` + (head ? `: “${head}”` : ""));
      } else {
        add(c, modulePoints(items), `Same module: “${moduleName}”`);
      }
      if (kind === "page" && (samePart || !headings.size)) {
        addLinkedFrom(key, LINKED_FROM_MODULE_PAGE, `Linked from “${pages.get(key).title}”, in the same module`);
      }
    });
  }

  // 3b: next to a page the task links to (in the same part of its module)
  const linkedPages = new Set([...cands.values()]
    .filter((c) => c.type === "page" && c.reasons.includes("Linked from the task")).map((c) => c.url));
  for (const items of byModule.values()) {
    const parts = partsOf(items);
    const points = items.length <= 25 || items.some((x) => x.type === "SubHeader")
      ? NEXT_TO_LINKED : Math.floor(NEXT_TO_LINKED / 2);
    items.forEach((it, i) => {
      if (it.type !== "Page" || !linkedPages.has(it.page_url)) return;
      const title = pages.get(it.page_url).title;
      items.forEach((other, j) => {
        if (j !== i && parts[j] === parts[i]) {
          add(cand(...shownBy(other)), points, `Next to “${title}”, which the task links to`);
        }
      });
    });
  }

  // 3c: in the same Canvas folder as a file that's already well found (lab instructions next to the lab's zips).
  // Only small folders count: the top level and big dumping folders say nothing.
  const inFolder = groupBy(files.values(), (f) => f.folder || "");
  const anchors = new Map();
  for (const c of cands.values()) {
    const folder = c.type === "file" ? files.get(c.id).folder : "";
    if (folder && c.score >= MAIN && inFolder.get(folder).length <= 20 && !anchors.has(folder)) {
      anchors.set(folder, c.name);
    }
  }
  for (const [folder, anchor] of anchors) {
    const points = SAME_FOLDER[inFolder.get(folder).length <= 8 ? 0 : 1];
    const short = length(anchor) <= 50 ? anchor : cut(anchor, 0, 48) + "…";
    for (const f of inFolder.get(folder)) {
      if (f.name !== anchor) add(cand("file", f.id), points, `In the same folder as “${short}”: “${folder}”`);
    }
  }

  // 4: names. Rare shared words count for more (idf over all names in the course).
  const [taskWords, taskNumbers, taskYears] = tokens(task.name);
  const named = [
    ...graph.files.map((f) => ["file", f.id, f.name, f]), ...graph.pages.map((p) => ["page", p.url, p.title, p]),
  ];
  const df = new Map(); // word -> in how many names
  for (const [, , name] of named) for (const w of tokens(name)[0]) df.set(w, (df.get(w) || 0) + 1);
  const total = Math.max(named.length, 1);
  const rarity = (w) => 4 * Math.log(1 + total / (df.get(w) ?? 1));

  /** [points, the words to quote] for how well a name matches the task's name. */
  function namePoints(text) {
    const spelled = new Map();
    const [words, numbers, years] = tokens(text, spelled);
    const shared = new Set(common(taskWords, words));
    let points = 0;
    for (const w of shared) points += Math.min(12, rarity(w));
    // Swedish compounds: "brandsäkerhet" and "säkerhet" share a long part
    for (const a of [...taskWords].filter((w) => !shared.has(w))) {
      for (const b of [...words].filter((w) => !shared.has(w))) {
        const [short, long] = a.length <= b.length ? [a, b] : [b, a];
        if (short.length >= 6 && short !== long && long.includes(short)) {
          points += Math.min(10, rarity(short));
          shared.add(short);
        }
      }
    }
    const bits = [...shared]
      .map((w) => spelled.get(w) || ([...spelled].find(([k]) => k.includes(w)) || [w, w])[1]).sort(compare);
    if (shared.size && taskNumbers.size && numbers.size) {
      const same = common(taskNumbers, numbers).sort((a, b) => a - b);
      points += same.length ? NUMBER_MATCH : NUMBER_CLASH; // clash: "Uppgift 2" for "Inl. uppg. 3"
      bits.push(...same.map(String));
    }
    if (common(taskYears, years).length) points += 3;
    return [Math.min(NAME_MAX, round(points)), bits];
  }

  if (taskWords.size || taskNumbers.size) {
    for (const [kind, key, name, row] of named) {
      const [points, bits] = namePoints(name);
      if (points >= 5) {
        add(cand(kind, key), points, "Name matches: " + quoted(bits));
      } else if (points < 0 && cands.has(id(kind, key))) {
        cands.get(id(kind, key)).score += points; // wrong number: push it down, no reason shown
      } else if (kind === "file" && row.zip_names?.length) {
        // the zip's own name says nothing: the folders and files inside it may ("lab2/main.m")
        const parts = new Set();
        for (const inner of row.zip_names.slice(0, 300)) {
          const bitsOf = inner.replaceAll("\\", "/").split("/");
          const last = bitsOf.pop();
          for (const b of bitsOf) parts.add(b);
          parts.add(last.includes(".") ? last.slice(0, last.lastIndexOf(".")) : last);
        }
        const [inside, insideBits] = namePoints([...parts].join(" "));
        if (inside >= 5) {
          add(cand("file", key), Math.min(inside, ZIP_NAMES_MAX), "Files inside match: " + quoted(insideBits));
        }
      }
    }
  }

  // 5: added shortly before the deadline (only adds to something already found, or as a weak hint)
  const due = when(task.due_at);
  if (due !== null) {
    for (const [kind, key, , row] of named) {
      const added = when(row.created_at || row.updated_at);
      const c = cands.get(id(kind, key));
      if (c && c.score > 0 && added !== null && due - TWO_WEEKS <= added && added <= due) {
        add(c, RECENT, "Added in the two weeks before the deadline");
      }
    }
  }

  const ranked = [];
  const seen = new Set();
  const sorted = [...cands.values()].map((c) => [c, c.name.toLowerCase()])
    .sort(([a, x], [b, y]) => b.score - a.score || compare(x, y));
  for (const [c] of sorted) {
    const key = `${c.type} ${strip(c.name).toLowerCase()}`;
    if (seen.has(key)) continue; // the same file uploaded twice: show it once (the best-scoring copy)
    seen.add(key);
    ranked.push(c);
  }
  const out = {
    main: ranked.filter((c) => c.score >= MAIN).slice(0, MAIN_MAX),
    maybe: ranked.filter((c) => MAYBE <= c.score && c.score < MAIN).slice(0, MAYBE_MAX),
  };
  if (wide) out.all = ranked.filter((c) => c.score > 0);
  return out;
}
