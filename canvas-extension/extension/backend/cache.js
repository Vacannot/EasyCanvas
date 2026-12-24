// The local cache: the structure of your courses, so the app never waits for Canvas.
//
// Everything is in memory as plain rows (the Python app's tables and columns) and in the store (store.js). Reads are
// answered from memory, as copies. Writes are saved first and then shown, one at a time and all or nothing, so the app
// always shows a complete earlier state or a complete new one, never half of each.
import * as changes from "./changes.js";
import * as content from "./content.js";
import * as obligation from "./obligation.js";
import * as rows from "./rows.js";
import { SearchIndex } from "./search.js";
import { TABLES } from "./store.js";

// The tables with rows per course, replaced together on each sync of the course, with their columns. "=0": never null.
const COLUMNS = {
  tasks: "id course_id name kind due_at unlock_at lock_at points hand_in status late=0 score grade " +
         "submitted_at locked=0 quiz_id discussion_id html_url position raw",
  modules: "id course_id name position unlock_at state",
  module_items: "id course_id module_id position indent=0 title type content_id page_url html_url external_url " +
                "due_at points locked=0",
  pages: "course_id url page_id title updated_at front_page=0 html_url locked=0 body fetched_at",
  files: "id course_id folder_id folder name size content_type created_at updated_at modified_at locked=0 fetched_at",
  announcements: "id course_id title posted_at author excerpt message html_url",
  submissions: "assignment_id course_id raw",
  links: "course_id from_type from_id to_type to_id as_image=0",
  course_info: "course_id syllabus",
  quizzes: "id course_id title quiz_type description due_at unlock_at lock_at time_limit allowed_attempts " +
           "question_count points assignment_id locked=0 html_url position results results_at",
  discussions: "id course_id title message author posted_at last_reply_at reply_count=0 unread_count=0 " +
               "assignment_id locked=0 pinned=0 html_url view view_key",
  groups: "id course_id name members_count=0 max_membership join_level category_id mine=0 joinable=0 members",
  assignment_groups: "id course_id name position",
};
export const COURSE_TABLES = Object.keys(COLUMNS);
const COURSE_COLUMNS = "id name code term term_start finished=0 html_url raw total_score total_grade total_hidden=0";
const DOWNLOAD_COLUMNS = "file_id course_id name path size updated_at modified_at fetched_at old_copies";

// What identifies a row (links have nothing: they're kept as they come)
const KEY = Object.fromEntries(COURSE_TABLES.map((t) => [t, "id"]));
Object.assign(KEY, { pages: "url", submissions: "assignment_id", course_info: "course_id", links: null });

/** Makes a function that gives a row exactly these columns. */
function shape(columns) {
  const list = columns.split(" ").map((c) => c.split("="));
  return (row) => {
    const out = {};
    for (const [name, zero] of list) out[name] = row[name] ?? (zero ? 0 : null);
    return out;
  };
}
const shapes = Object.fromEntries(COURSE_TABLES.map((t) => [t, shape(COLUMNS[t])]));
const courseShape = shape(COURSE_COLUMNS), downloadShape = shape(DOWNLOAD_COLUMNS);

const nowSeconds = () => Date.now() / 1000;

const splits = new Map(); // "id name" -> ["id", "name"], as pick runs for every row of a list
/** An object with some columns of a row. */
function pick(row, columns) {
  if (!splits.has(columns)) splits.set(columns, columns.split(" "));
  const out = {};
  for (const c of splits.get(columns)) out[c] = row[c];
  return out;
}

/** A copy of a small JSON value. (Canvas's own big answers, `raw`, `view` and `review`, are handed out as they are.) */
const copy = (value) => {
  if (Array.isArray(value)) return value.map(copy);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copy(v)]));
};

// ---------- sorting as SQLite does ----------
/** By character code; null first. (JavaScript's own < puts characters outside the basic plane before some inside
 * it.) */
function compare(a, b) {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  if (typeof a !== "string") return a < b ? -1 : 1;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x === y) continue;
    const surrogateX = x >= 0xd800 && x < 0xe000, surrogateY = y >= 0xd800 && y < 0xe000;
    return surrogateX !== surrogateY ? (surrogateX ? 1 : -1) : x - y;
  }
  return a.length - b.length;
}

const noCase = (s) => (s === null ? null : s.replace(/[A-Z]+/g, (x) => x.toLowerCase())); // COLLATE NOCASE: A-Z only
const isNull = (x) => (x === null ? 1 : 0);

/** Sorted by what keys(row) gives: a list of values, each compared in turn; `down`: which of them go downwards. */
function sorted(list, keys, down = []) {
  const wrapped = list.map((row) => ({ row, keys: keys(row) }));
  wrapped.sort((a, b) => {
    for (let i = 0; i < a.keys.length; i++) {
      const c = compare(a.keys[i], b.keys[i]);
      if (c) return down[i] ? -c : c;
    }
    return 0;
  });
  return wrapped.map((w) => w.row);
}

// ---------- downloads ----------
/** Which copy of a download this is (a new version or a fresh download changes it), for file_search. */
export const downloadVersion = (dl) => `${dl.path}|${dl.size}|${dl.fetched_at}`;

/** Whether Canvas has a newer version of a downloaded file: its content date or size changed. (Its other date also
 * changes when a file is only renamed or moved, so it's used only when there's no content date.) */
export function isUpdated(f, dl) {
  if ((f.size ?? null) === null) return false; // Canvas no longer shows the file: nothing to compare
  if (f.size !== (dl.size ?? null)) return true;
  if (f.modified_at && dl.modified_at) return f.modified_at !== dl.modified_at;
  return Boolean(f.updated_at && dl.updated_at && f.updated_at !== dl.updated_at);
}

// ---------- search ----------
/** Every reply in a stored discussion thread, nested ones too. */
function threadEntries(view) {
  const out = [...(view?.view || [])];
  for (let i = 0; i < out.length; i++) out.push(...(out[i].replies || []));
  return out;
}

const SEARCHED = ["modules", "module_items", "tasks", "pages", "files", "announcements", "quizzes", "discussions",
  "course_info"];

/** What can be found in one course, for the search index. The HTML is read when the index gets to it. */
function* searchDocs(courseId, data) {
  const modules = new Map(data.modules.map((m) => [m.id, m.name]));
  const places = new Map(); // "File|7" or "Page|start" -> module names and item titles that point to it
  for (const it of data.module_items) {
    const module = modules.get(it.module_id) ?? "";
    const key = it.type === "Page" ? `Page|${it.page_url}` : `${it.type}|${it.content_id}`;
    if (!places.has(key)) places.set(key, []);
    places.get(key).push(module, it.title);
    if (["ExternalUrl", "ExternalTool"].includes(it.type) && !it.content_id) {
      yield { kind: "link", ref: it.id, url: it.external_url || it.html_url, title: it.title, body: "", place: module };
    }
  }
  const place = (key, ...extra) => [...new Set([...extra, ...(places.get(key) || [])].filter(Boolean))].join(" · ");
  const text = (html) => () => content.text(html);
  for (const [id, name] of modules) yield { kind: "module", ref: id, title: name, body: "", place: "" };
  for (const t of data.tasks) {
    const type = { quiz: "Quiz", discussion: "Discussion" }[t.kind] || "Assignment";
    yield { kind: "task", ref: t.id, title: t.name, body: text(t.raw?.description), place: place(`${type}|${t.id}`) };
  }
  for (const p of data.pages) yield { kind: "page", ref: p.url, title: p.title, body: text(p.body),
    place: place(`Page|${p.url}`) };
  for (const f of data.files) yield { kind: "file", ref: f.id, title: f.name, body: "",
    place: place(`File|${f.id}`, f.folder) };
  for (const a of data.announcements) yield { kind: "announcement", ref: a.id, title: a.title, body: text(a.message),
    place: "" };
  for (const q of data.quizzes) { // graded quizzes are found as tasks already
    if (!q.assignment_id) yield { kind: "quiz", ref: q.id, title: q.title, body: text(q.description), place: "" };
  }
  for (const d of data.discussions) {
    const body = () => [d.message, ...threadEntries(d.view).map((e) => e.message)]
      .map((m) => content.text(m)).join(" ").trim();
    yield { kind: "discussion", ref: d.id, title: d.title, body, place: "" };
  }
  const syllabus = data.course_info[0]?.syllabus;
  if (syllabus) yield { kind: "syllabus", ref: courseId, title: "Syllabus", body: text(syllabus), place: "" };
}

/** A course's rows as they're kept: every table there, every column there, one row per key (the last one counts), in
 * the order of their keys, which is also the order SQLite gives them in when a query doesn't say. */
function courseRecord(courseId, data) {
  const record = {};
  for (const table of COURSE_TABLES) {
    let list = (data[table] || []).map((r) => ({ ...shapes[table](r), course_id: courseId }));
    const key = KEY[table];
    if (key) list = sorted([...new Map(list.map((r) => [r[key], r])).values()], (r) => [r[key]]);
    record[table] = list;
  }
  return record;
}

const NO_DATA = courseRecord(null, {});
const put = (table, key, value) => ({ op: "put", table, key, value });
const del = (table, key) => ({ op: "delete", table, key });

export class Cache {
  /** Reads everything the store has. Use this, not the constructor. */
  static async open(store) {
    const cache = new Cache(store);
    const saved = await store.loadAll();
    // course rows saved by an older version of the app get the newer columns here
    cache._apply(Object.entries(saved).flatMap(([table, list]) => list.map(([key, value]) =>
      put(table, key, table === "coursedata" ? courseRecord(key, value) : value))));
    return cache;
  }

  constructor(store) {
    this.store = store;
    this.index = new SearchIndex();
    this._writes = Promise.resolve();
    this._empty();
  }

  _empty() {
    this._t = Object.fromEntries(TABLES.map((t) => [t, new Map()]));
    // the course tables' rows by their own id, over all courses (pages: "course id|url")
    this._by = Object.fromEntries(COURSE_TABLES.map((t) => [t, new Map()]));
    this._found = new Map(); // answers of _firstWith, until a course changes
    this.index.clear();
  }

  // ---------- writing: how ----------
  /** One write at a time: plan(ops) looks at the rows and lists what to save, then it's saved, then shown. If saving
   * fails nothing has changed. Returns what plan returned. */
  _write(plan) {
    const run = this._writes.then(async () => {
      const ops = [];
      const result = plan(ops);
      if (ops.length) {
        await this.store.commit(ops);
        this._apply(ops);
      }
      return result;
    });
    this._writes = run.catch(() => {}); // a failed write is its caller's to handle; the next one goes on
    return run;
  }

  _apply(ops) {
    for (const { op, table, key, value } of ops) {
      if (table === "coursedata") this._applyCourse(key, op === "put" ? value : null);
      if (table === "file_search") {
        if (op === "put") this.index.setFile(key, value.body);
        else this.index.removeFile(key);
      }
      if (op === "put") this._t[table].set(key, value);
      else this._t[table].delete(key);
    }
  }

  _applyCourse(courseId, record) {
    const keyOf = (table, row) => (table === "pages" ? `${row.course_id}|${row.url}` : row[KEY[table]]);
    const old = this._t.coursedata.get(courseId);
    for (const table of COURSE_TABLES) {
      if (!KEY[table] || record?.[table] === old?.[table]) continue;
      const by = this._by[table];
      for (const row of old?.[table] || []) if (by.get(keyOf(table, row)) === row) by.delete(keyOf(table, row));
      for (const row of record?.[table] || []) by.set(keyOf(table, row), row);
    }
    this._found.clear();
    if (record && old && SEARCHED.every((t) => record[t] === old[t])) return; // joined a group: nothing to index again
    if (record) this.index.setCourse(courseId, () => searchDocs(courseId, record));
    else this.index.removeCourse(courseId);
  }

  /** Saves a course's record. A row that another course had (Canvas moved it, or both list it) goes to the last one. */
  _putCourse(ops, courseId, record) {
    const others = new Map();
    for (const table of COURSE_TABLES) {
      if (!KEY[table] || table === "pages" || table === "course_info") continue;
      for (const row of record[table]) {
        const had = this._by[table].get(row[KEY[table]]);
        if (!had || had.course_id === courseId) continue;
        const other = others.get(had.course_id) || { ...this._data(had.course_id) };
        other[table] = other[table].filter((r) => r !== had);
        others.set(had.course_id, other);
      }
    }
    for (const [id, other] of others) ops.push(put("coursedata", id, other));
    ops.push(put("coursedata", courseId, record));
  }

  /** Changes some columns of one row of a course table (found by its id). */
  _putRow(ops, table, row, values) {
    const data = this._data(row.course_id);
    const list = data[table].map((r) => (r === row ? { ...r, ...values } : r));
    this._putCourse(ops, row.course_id, { ...data, [table]: list });
  }

  // ---------- reading: how ----------
  _data(courseId) {
    return this._t.coursedata.get(courseId) || NO_DATA;
  }

  _every(table) {
    return [...this._t.coursedata.values()].flatMap((d) => d[table]);
  }

  /** Your own name for a course where you gave one: {name, canvas_name, nickname}, or null if the course is gone. */
  _names(courseId) {
    const c = this._t.courses.get(courseId);
    if (!c) return null;
    const nickname = this._t.course_nicknames.get(courseId)?.name ?? null;
    return { name: nickname ?? c.name, canvas_name: c.name, nickname };
  }

  /** A copy of a row with its course's name, or null when the row or its course isn't there. */
  _withCourse(row) {
    const names = row && this._names(row.course_id);
    return names ? { ...row, course_name: names.name } : null;
  }

  /** The row (the one with the lowest id) that has a value in a column, through a table made when first asked for. */
  _firstWith(table, column, value) {
    if ((value ?? null) === null) return null;
    const name = `${table}.${column}`;
    if (!this._found.has(name)) {
      const by = new Map();
      for (const row of this._by[table].values()) {
        const had = by.get(row[column]);
        if (!had || row.id < had.id) by.set(row[column], row);
      }
      this._found.set(name, by);
    }
    return this._found.get(name).get(value) || null;
  }

  // ---------- state ----------
  getState(key, fallback = null) {
    const row = this._t.state.get(key);
    return row ? copy(row.value) : fallback;
  }

  setState(key, value) {
    const saved = JSON.parse(JSON.stringify(value ?? null)); // as it is now, whatever the caller does with it later
    return this._write((ops) => { ops.push(put("state", key, { key, value: saved })); });
  }

  /** Forget my data: everything, downloads too. */
  clear() {
    const run = this._writes.then(async () => {
      await this.store.clear();
      this._empty();
    });
    this._writes = run.catch(() => {});
    return run;
  }

  // ---------- writing (sync) ----------
  /** courses: rows with the columns of the courses table. Courses no longer listed are removed with their tasks. (An
   * empty list removes nothing: Canvas listing no course at all is more likely a hiccup than the truth.) */
  replaceCourses(courses) {
    return this._write((ops) => {
      const keep = new Set(courses.map((c) => c.id));
      if (keep.size) {
        for (const table of ["coursedata", "people", "course_sync", "courses"]) {
          for (const id of this._t[table].keys()) if (!keep.has(id)) ops.push(del(table, id));
        }
      }
      for (const c of courses) ops.push(put("courses", c.id, courseShape(c)));
    });
  }

  /** Replace everything stored about one course, in one go. data: what sync.fetchCourse returns (lists of rows per
   * table, and notes). What's new since the last sync goes in `changes` at the same time. */
  replaceCourseData(courseId, data, version) {
    return this._write((ops) => {
      const now = nowSeconds();
      const record = courseRecord(courseId, data);
      const downloads = sorted([...this._t.downloads.values()].filter((d) => d.course_id === courseId),
        (d) => [d.file_id]);
      // the new rows in the order Canvas gave them, so what's new is told in that order
      const fresh = Object.fromEntries(COURSE_TABLES.map((t) => [t, (data[t] || []).map(shapes[t])]));
      const old = { ...this._data(courseId), downloads };
      const syncedAt = this._t.course_sync.get(courseId)?.synced_at ?? null;
      const news = changes.record([...this._t.changes.values()], courseId, old, fresh, syncedAt, now);
      for (const id of news.remove) ops.push(del("changes", id));
      for (const row of news.add) ops.push(put("changes", row.id, row));
      this._putCourse(ops, courseId, record);
      ops.push(put("course_sync", courseId,
                   { course_id: courseId, synced_at: now, error: null, sync_version: version,
                     notes: [...(data.notes || [])] }));
    });
  }

  /** Keep the course's earlier rows, and remember why this sync of it failed. */
  courseFailed(courseId, error) {
    return this._write((ops) => {
      const old = this._t.course_sync.get(courseId) || { course_id: courseId, synced_at: null, sync_version: null,
        notes: null };
      ops.push(put("course_sync", courseId, { ...old, error }));
    });
  }

  // ---------- reading (the page) ----------
  courses() {
    const list = sorted([...this._t.courses.values()].map((c) => ({ c, names: this._names(c.id) })),
                        ({ c, names }) => [c.finished, c.term_start, names.name, c.id], [false, true]);
    return list.map(({ c, names }) => {
      const s = this._t.course_sync.get(c.id);
      const { tasks } = this._data(c.id);
      return {
        id: c.id, ...names, ...pick(c, "code term finished html_url total_score total_grade total_hidden"),
        synced_at: s?.synced_at ?? null, error: s?.error ?? null, sync_version: s?.sync_version ?? null,
        notes: [...(s?.notes || [])], task_count: tasks.length,
        open_count: tasks.filter((t) => t.status === "todo" || t.status === "missing").length,
      };
    });
  }

  // Required / optional / bonus (obligation.js): your own choice, else the AI's, else the rules' guess
  _addObligation(out, t) {
    const ai = this._t.ai_obligation.get(t.id);
    out.group_name = this._by.assignment_groups.get(t.raw?.assignment_group_id)?.name ?? null;
    out.grading_type = t.raw?.grading_type ?? null;
    out.obligation = obligation.decide(out, out.group_name, this._by.quizzes.get(t.quiz_id)?.quiz_type ?? null,
                                       this._t.task_obligation.get(t.id)?.label ?? null,
                                       ai ? { label: ai.label, quote: ai.quote, sources: ai.sources } : null);
    return out;
  }

  tasks(courseId = null) {
    const all = courseId === null ? this._every("tasks") : this._data(courseId).tasks;
    const list = sorted(all.filter((t) => this._t.courses.has(t.course_id)),
                        (t) => [isNull(t.due_at), t.due_at, t.position, t.name, t.id]);
    const courses = new Map(); // looked up once per course, not per task
    return list.map((t) => {
      if (!courses.has(t.course_id)) {
        courses.set(t.course_id, [this._names(t.course_id).name, this._t.courses.get(t.course_id).code]);
      }
      const [name, code] = courses.get(t.course_id);
      return this._addObligation({
        id: t.id, course_id: t.course_id, course_name: name, course_code: code, name: t.name, kind: t.kind,
        due_at: t.due_at, unlock_at: t.unlock_at, lock_at: t.lock_at, points: t.points, hand_in: [...(t.hand_in || [])],
        status: t.status,
        late: Boolean(t.late), score: t.score, grade: t.grade, submitted_at: t.submitted_at, locked: Boolean(t.locked),
        quiz_id: t.quiz_id, discussion_id: t.discussion_id, html_url: t.html_url,
      }, t);
    });
  }

  /** Your own required / optional / bonus for a task (null: back to the rules' guess). Kept across syncs. */
  setObligation(taskId, label) {
    return this._write((ops) => {
      ops.push(label === null ? del("task_obligation", taskId)
        : put("task_obligation", taskId, { task_id: taskId, label }));
    });
  }

  /** Your own choice for a task, or null; also for a task that isn't listed (yet). */
  ownObligation(taskId) {
    return this._t.task_obligation.get(taskId)?.label ?? null;
  }

  /** A course's modules (each with its items), pages, files and announcements. */
  material(courseId) {
    const data = this._data(courseId);
    const byPlace = (r) => [isNull(r.position), r.position, r.id];
    const modules = sorted(data.modules, byPlace).map((m) => ({ ...pick(m, "id name position unlock_at state"),
      items: [] }));
    const byModule = new Map(modules.map((m) => [m.id, m]));
    for (const it of sorted(data.module_items, byPlace)) {
      byModule.get(it.module_id)?.items.push({
        ...pick(it, "id module_id position indent title type content_id page_url html_url external_url due_at points"),
        locked: Boolean(it.locked),
      });
    }
    return {
      modules,
      pages: sorted(data.pages, (p) => [p.front_page, noCase(p.title)], [true]).map((p) => ({
        ...pick(p, "url title updated_at html_url"), front_page: Boolean(p.front_page), locked: Boolean(p.locked),
      })),
      files: sorted(data.files, (f) => [noCase(f.folder), noCase(f.name)]).map((f) => {
        const dl = this._t.downloads.get(f.id);
        return { ...pick(f, "id folder name size content_type created_at updated_at modified_at"),
          locked: Boolean(f.locked),
                 downloaded: Boolean(dl), updated: Boolean(dl && isUpdated(f, dl)) };
      }),
      announcements: sorted(data.announcements, (a) => [a.posted_at], [true])
        .map((a) => pick(a, "id title posted_at author excerpt html_url")),
      quizzes: sorted(data.quizzes, (q) => [q.position]).map((q) => ({
        ...pick(q, "id title quiz_type due_at unlock_at lock_at time_limit allowed_attempts question_count points " +
                "assignment_id"),
        locked: Boolean(q.locked), results: copy(q.results || []),
      })),
      discussions: sorted(data.discussions, (d) => [d.pinned, d.last_reply_at ?? d.posted_at],
        [true, true]).map((d) => ({
        ...pick(d, "id title author posted_at last_reply_at reply_count unread_count assignment_id"),
        locked: Boolean(d.locked), pinned: Boolean(d.pinned),
      })),
      has_syllabus: Boolean(this.syllabus(courseId)),
      groups: this.groups(courseId),
    };
  }

  /** Announcements of courses that aren't finished, newest first. */
  announcements(since = null, limit = 50) {
    const current = this._every("announcements").filter((a) => this._t.courses.get(a.course_id)?.finished === 0 &&
      (!since || (a.posted_at !== null && a.posted_at >= since)));
    return sorted(current, (a) => [a.posted_at, a.id], [true, true]).slice(0, limit).map((a) => ({
      ...pick(a, "id course_id title posted_at author excerpt html_url"),
      course_name: this._names(a.course_id).name, course_code: this._t.courses.get(a.course_id).code,
    }));
  }

  // ---------- single items ----------
  /** Map(url -> {url, updated_at, body, fetched_at}) for a course's pages, so sync can skip unchanged text. */
  pageVersions(courseId) {
    return new Map(this._data(courseId).pages.map((p) => [p.url, pick(p, "url updated_at body fetched_at")]));
  }

  /** Everything matching what you typed, best first: current courses before finished ones; then matches inside
   * files. */
  search(text, courseId = null, limit = 50) {
    const hits = this.index.query(text, { courseId, limit, order: (id) => this._t.courses.get(id)?.finished ?? null });
    return [...hits.map((h) => ({ ...h, ...this._hitCourse(h.course_id) })), ...this.searchFiles(text, courseId)];
  }

  /** Downloads whose text matches, best first: kind "filetext". */
  searchFiles(text, courseId = null, limit = 15) {
    const order = (fileId) => {
      const dl = this._t.downloads.get(fileId);
      if (!dl || (courseId && dl.course_id !== courseId)) return null;
      return this._t.courses.get(dl.course_id)?.finished ?? null;
    };
    return this.index.queryFiles(text, { limit, order }).map(({ file_id, snippet }) => {
      const dl = this._t.downloads.get(file_id);
      return { kind: "filetext", course_id: dl.course_id, ref: String(file_id), url: null, title: dl.name, snippet,
               place: "", ...this._hitCourse(dl.course_id) };
    });
  }

  _hitCourse(courseId) {
    const c = this._t.courses.get(courseId);
    return { course_name: this._names(courseId).name, course_code: c.code, finished: c.finished };
  }

  /** Gets the search ready in the background, a little at a time. (Without it, the first search does the work.) */
  warmUpSearch() {
    return this.index.warmUp();
  }

  // ---------- search inside files (filesearch.js fills it) ----------
  /** Downloads whose current version isn't in file_search yet, newest first (and forgets text of downloads that are
   * gone). */
  fileTextTodo() {
    return this._write((ops) => {
      for (const id of this._t.file_search.keys()) if (!this._t.downloads.has(id)) ops.push(del("file_search", id));
      const todo = [...this._t.downloads.values()].filter((d) =>
        this._t.file_search.get(d.file_id)?.version !== downloadVersion(d));
      return sorted(todo, (d) => [d.fetched_at, d.file_id], [true]).map(copy);
    });
  }

  /** Store a download's text for searching, unless the download changed or went away meanwhile (then false). */
  saveFileText(fileId, version, text) {
    return this._write((ops) => {
      const dl = this._t.downloads.get(fileId);
      if (!dl || downloadVersion(dl) !== version) return false;
      ops.push(put("file_search", fileId, { file_id: fileId, version, body: text }));
      return true;
    });
  }

  /** Map(course id -> short name) (the course code when there is one), for sync progress. */
  courseNames() {
    return new Map([...this._t.courses.values()].map((c) => {
      const { nickname, name } = this._names(c.id);
      return [c.id, nickname || c.code || name];
    }));
  }

  /** [Map(file id -> row), Set(ids you've downloaded)] of a course, so sync can skip asking Canvas about files it knows
   * (downloaded files are always checked for a newer version). */
  fileVersions(courseId) {
    const downloaded = [...this._t.downloads.values()].filter((d) => d.course_id === courseId).map((d) => d.file_id);
    return [new Map(this._data(courseId).files.map((f) => [f.id, { ...f }])), new Set(downloaded)];
  }

  /** Map(quiz id -> {id, results, results_at}), so sync can skip results it fetched recently. */
  quizVersions(courseId) {
    return new Map(this._data(courseId).quizzes.map((q) =>
      [q.id, { id: q.id, results: copy(q.results), results_at: q.results_at }]));
  }

  /** Map(discussion id -> {id, view, view_key}), so sync fetches a thread only when it changed. */
  discussionVersions(courseId) {
    return new Map(this._data(courseId).discussions.map((d) => [d.id, pick(d, "id view view_key")]));
  }

  /** Groups of one course, or yours in every course; yours first. */
  groups(courseId = null) {
    const list = courseId ? this._data(courseId).groups : sorted(this._every("groups").filter((g) => g.mine),
      (g) => [g.id]);
    return sorted(list.filter((g) => this._t.courses.has(g.course_id)),
                  (g) => [g.mine, this._t.courses.get(g.course_id).finished, noCase(g.name)], [true])
      .map((g) => ({ ...this._withCourse(g), mine: Boolean(g.mine), joinable: Boolean(g.joinable),
        members: copy(g.members || []) }));
  }

  group(groupId) {
    const g = this._by.groups.get(groupId);
    return g ? { ...g, members: copy(g.members) } : null;
  }

  /** After joining or leaving: one course's groups, all at once. */
  replaceGroups(courseId, list) {
    return this._write((ops) => {
      const { groups } = courseRecord(courseId, { groups: list });
      this._putCourse(ops, courseId, { ...this._data(courseId), groups });
    });
  }

  /** [a course's people by name, when they were fetched (null: never)]. */
  people(courseId) {
    const saved = this._t.people.get(courseId);
    const list = sorted(saved?.rows || [], (p) => [noCase(p.sortable_name), p.user_id]);
    return [list.map((p) => ({ ...pick(p, "user_id name sortable_name"), roles: [...(p.roles || [])] })),
      saved?.fetched_at ?? null];
  }

  replacePeople(courseId, list) {
    const columns = shape("course_id user_id name sortable_name roles");
    const byId = new Map(list.map((p) => [p.user_id, columns(p)]));
    return this._write((ops) => {
      ops.push(put("people", courseId, { course_id: courseId, rows: [...byId.values()], fetched_at: nowSeconds() }));
    });
  }

  syllabus(courseId) {
    return this._data(courseId).course_info[0]?.syllabus ?? null;
  }

  quiz(quizId) {
    const q = this._withCourse(this._by.quizzes.get(quizId));
    return q && { ...q, results: copy(q.results) };
  }

  /** After you turn in a quiz in the app: your attempts, as Canvas now has them. */
  saveQuizResults(quizId, results, when) {
    const saved = copy(results);
    return this._write((ops) => {
      const q = this._by.quizzes.get(quizId);
      if (q) this._putRow(ops, "quizzes", q, { results: saved, results_at: when });
    });
  }

  quizReview(quizId, attempt) {
    return this._t.quiz_reviews.get(`${quizId}|${attempt}`)?.review ?? null;
  }

  quizReviewAttempts(quizId) {
    return [...this._t.quiz_reviews.values()].filter((r) => r.quiz_id === quizId).map((r) => r.attempt)
      .sort((a, b) => a - b);
  }

  saveQuizReview(quizId, attempt, review, when) {
    const row = { quiz_id: quizId, attempt, review: JSON.parse(JSON.stringify(review)), saved_at: when };
    return this._write((ops) => { ops.push(put("quiz_reviews", `${quizId}|${attempt}`, row)); });
  }

  quizForTask(assignmentId) {
    const q = this._firstWith("quizzes", "assignment_id", assignmentId);
    return q ? this.quiz(q.id) : null;
  }

  discussion(discussionId) {
    return this._withCourse(this._by.discussions.get(discussionId));
  }

  announcement(announcementId) {
    const a = this._by.announcements.get(announcementId);
    return a ? { ...a } : null;
  }

  page(courseId, url) {
    return this._withCourse(this._by.pages.get(`${courseId}|${url}`));
  }

  /** A task with Canvas's answer (raw) and your submission's (submission_raw). */
  task(taskId) {
    const t = this._withCourse(this._by.tasks.get(taskId));
    if (!t) return null;
    const c = this._t.courses.get(t.course_id);
    return this._addObligation({ ...t, hand_in: copy(t.hand_in), course_code: c.code, course_url: c.html_url,
                                 submission_raw: this._by.submissions.get(taskId)?.raw ?? null }, t);
  }

  /** The task id for an assignment, quiz or discussion id, or null. */
  findTask(kind, itemId) {
    if (kind === "assignment") return this._by.tasks.get(itemId)?.id ?? null;
    const column = { quiz: "quiz_id", discussion: "discussion_id" }[kind];
    if (!column) throw new Error(`Unknown kind of task: ${kind}`);
    return this._firstWith("tasks", column, itemId)?.id ?? null;
  }

  moduleItem(itemId) {
    const it = this._by.module_items.get(itemId);
    return it ? { ...it } : null;
  }

  /** A file's Canvas details, with what you've downloaded of it (download, updated). */
  file(fileId) {
    const f = this._by.files.get(fileId), dl = this._t.downloads.get(fileId);
    if (!f && !dl) return null;
    const out = f ? { ...f, course_name: this._names(f.course_id)?.name ?? null,
      course_url: this._t.courses.get(f.course_id)?.html_url ?? null }
      : { id: fileId, name: dl.name, course_id: dl.course_id };
    return { ...out, download: dl ? copy(dl) : null, updated: Boolean(f && dl && isUpdated(f, dl)) };
  }

  // ---------- downloads and pictures ----------
  /** Map(file id -> row) of everything you've downloaded. */
  downloads() {
    return new Map([...this._t.downloads].map(([id, dl]) => [id, copy(dl)]));
  }

  /** After handing in (handin.js): the task's status from Canvas's fresh answer, without waiting for a sync. Your
   * submission keeps its comments and rubric scores; only the hand-in fields are updated. */
  saveHandin(courseId, a) {
    return this._write((ops) => {
      const old = this._by.tasks.get(a.id);
      if (!old) return;
      const fresh = shapes.tasks(rows.taskRow(courseId, a, old.position));
      const data = this._data(old.course_id);
      const next = { ...data, tasks: data.tasks.map((t) => (t !== old ? t
        : { ...t, ...pick(fresh, "status late score grade submitted_at locked raw") })) };
      if (a.submission) {
        const { submission_comments, rubric_assessment, ...sent } = a.submission;
        const raw = { ...(this._by.submissions.get(a.id)?.raw || {}), ...sent };
        const rest = data.submissions.filter((s) => s.assignment_id !== a.id);
        next.submissions = sorted([...rest, { assignment_id: a.id, course_id: old.course_id, raw }],
          (s) => [s.assignment_id]);
      }
      this._putCourse(ops, old.course_id, next);
    });
  }

  deleteDownload(fileId) {
    // not found any more
    return this._write((ops) => { ops.push(del("downloads", fileId), del("file_search", fileId)); });
  }

  saveDownload(row) {
    const saved = copy(downloadShape(row));
    return this._write((ops) => { ops.push(put("downloads", saved.file_id, saved)); });
  }

  /** Files you downloaded that Canvas now has a newer version of. */
  updatedFiles() {
    const out = [];
    for (const dl of sorted([...this._t.downloads.values()], (d) => [d.file_id])) {
      const f = this._withCourse(this._by.files.get(dl.file_id));
      if (f && isUpdated(f, dl)) out.push({ ...f, course_code: this._t.courses.get(f.course_id).code,
        locked: Boolean(f.locked) });
    }
    return out;
  }

  image(fileId) {
    const row = this._t.images.get(fileId);
    return row ? { ...row } : null;
  }

  saveImage(fileId, path, contentType) {
    return this._write((ops) => {
      ops.push(put("images", fileId, { file_id: fileId, path, content_type: contentType, fetched_at: nowSeconds() }));
    });
  }

  // ---------- your own course names ----------
  /** Give a course your own name in the app (null or "" goes back to Canvas's name). */
  setNickname(courseId, name) {
    return this._write((ops) => {
      ops.push(name ? put("course_nicknames", courseId, { course_id: courseId, name })
        : del("course_nicknames", courseId));
    });
  }

  /** The name you gave a course, or null; also for a course that isn't listed (yet). */
  nickname(courseId) {
    return this._t.course_nicknames.get(courseId)?.name ?? null;
  }

  // ---------- hidden tasks and courses ----------
  hidden() {
    const ids = (kind) => [...this._t.hidden.values()].filter((h) => h.kind === kind).map((h) => h.id)
      .sort((a, b) => a - b);
    return { tasks: ids("task"), courses: ids("course") };
  }

  setHidden(kind, itemId, hide) {
    const key = `${kind}|${itemId}`;
    return this._write((ops) => { ops.push(hide ? put("hidden", key, { kind, id: itemId }) : del("hidden", key)); });
  }

  // ---------- what's new (changes.js) ----------
  /** The changes not marked as seen, newest first, with their course's name (hidden ones too: changes.unseen leaves
   * them out). */
  unseenChanges() {
    const list = [...this._t.changes.values()].filter((c) => !c.seen && this._t.courses.has(c.course_id));
    return sorted(list, (c) => [c.at, c.id], [true, true]).map((c) => ({
      ...pick(c, "id course_id kind item_id title at"), info: copy(c.info || {}),
      course_name: this._names(c.course_id).name, course_code: this._t.courses.get(c.course_id).code,
    }));
  }

  markChangesSeen(ids) {
    return this._write((ops) => {
      for (const id of new Set(ids)) {
        const row = this._t.changes.get(id);
        if (row) ops.push(put("changes", id, { ...row, seen: 1 }));
      }
    });
  }

  // ---------- answers from the AI ----------
  aiAnswer(key, maxAge) {
    const row = this._t.ai_answers.get(key);
    return row && nowSeconds() - row.created_at < maxAge ? copy(row.answer) : null;
  }

  saveAiAnswer(key, answer) {
    const saved = JSON.parse(JSON.stringify(answer));
    return this._write((ops) => {
      const now = nowSeconds();
      for (const [old, row] of this._t.ai_answers) {
        if (row.created_at < now - 90 * 86400) ops.push(del("ai_answers", old));
      }
      ops.push(put("ai_answers", key, { key, answer: saved, created_at: now }));
    });
  }

  // ---------- files the AI connected to tasks (ai_files.js) ----------
  aiCourseTasks(courseId) {
    return this._data(courseId).tasks.map((t) => pick(t, "id name kind due_at quiz_id discussion_id raw"));
  }

  /** Map(file id -> [version, checked_at, read ok]) for zips already looked inside. */
  zipVersions() {
    return new Map([...this._t.zip_contents].map(([id, z]) => [id, [z.version, z.checked_at, z.names !== null]]));
  }

  saveZipNames(fileId, names, version) {
    const row = { file_id: fileId, names: names === null ? null : [...names], version, checked_at: nowSeconds() };
    return this._write((ops) => { ops.push(put("zip_contents", fileId, row)); });
  }

  /** Replace a course's AI links with [[task id, file id, score, reason], ...]. Links the user removed stay removed. */
  saveAiLinks(courseId, links, model) {
    return this._write((ops) => {
      const now = nowSeconds();
      const taken = new Set();
      for (const [key, ln] of this._t.ai_links) {
        if (ln.course_id === courseId && !ln.removed) ops.push(del("ai_links", key));
        else taken.add(key);
      }
      for (const [taskId, fileId, score, reason] of links) {
        const key = `${taskId}|${fileId}`;
        if (taken.has(key)) continue;
        taken.add(key);
        ops.push(put("ai_links", key, { course_id: courseId, task_id: taskId, file_id: fileId, score, reason, model,
          created_at: now, removed: 0 }));
      }
    });
  }

  /** A course's AI links that weren't removed, with the file's name (files no longer listed are left out). */
  aiLinks(courseId) {
    const list = [...this._t.ai_links.values()].filter((ln) => ln.course_id === courseId && !ln.removed &&
      this._by.files.has(ln.file_id));
    return sorted(list, (ln) => [ln.task_id, ln.score, ln.file_id], [false, true]).map((ln) => ({
      ...pick(ln, "task_id file_id score reason model"), ...pick(this._by.files.get(ln.file_id), "name locked"),
    }));
  }

  removeAiLink(taskId, fileId) {
    const key = `${taskId}|${fileId}`;
    return this._write((ops) => {
      const link = this._t.ai_links.get(key);
      if (link) ops.push(put("ai_links", key, { ...link, removed: 1 }));
    });
  }

  // ---------- the AI's required / optional / bonus (ai_obligation.js) ----------
  /** Replace a course's AI labels with [[task id, label, quote], ...]. */
  saveAiObligation(courseId, found, model, sources) {
    return this._write((ops) => {
      const now = nowSeconds();
      this._dropAiObligation(ops, courseId);
      for (const [taskId, label, quote] of found) {
        ops.push(put("ai_obligation", taskId, { task_id: taskId, course_id: courseId, label, quote, sources, model,
          created_at: now }));
      }
    });
  }

  clearAiObligation(courseId) {
    return this._write((ops) => this._dropAiObligation(ops, courseId));
  }

  _dropAiObligation(ops, courseId) {
    for (const [taskId, row] of this._t.ai_obligation) {
      if (row.course_id === courseId) ops.push(del("ai_obligation", taskId));
    }
  }

  /** [[title, body HTML], ...] of a course's pages whose title matches a pattern (those with text only). */
  pagesWithTitles(courseId, pattern) {
    const list = this._data(courseId).pages.filter((p) => p.body && (p.title || "").search(pattern) >= 0);
    return sorted(list, (p) => [p.title]).map((p) => [p.title, p.body]);
  }

  /** Map(page url -> body HTML) for some pages of a course. */
  pageBodies(courseId, urls) {
    const wanted = new Set(urls);
    return new Map(this._data(courseId).pages.filter((p) => wanted.has(p.url)).map((p) => [p.url, p.body || ""]));
  }

  // ---------- for the "material for this task" rules ----------
  /** Everything relevance.js needs about one course: files, pages, modules with items, and links. */
  courseGraph(courseId) {
    const data = this._data(courseId);
    const some = (list, columns) => list.map((r) => pick(r, columns));
    return {
      files: data.files.map((f) => ({
        ...pick(f, "id name folder size content_type created_at updated_at modified_at locked"),
        zip_names: [...(this._t.zip_contents.get(f.id)?.names || [])],
      })),
      pages: some(data.pages, "url title updated_at locked"),
      modules: some(sorted(data.modules, (m) => [isNull(m.position), m.position, m.id]), "id name position unlock_at"),
      items: some(sorted(data.module_items, (i) => [i.module_id, isNull(i.position), i.position, i.id]),
                  "id module_id position indent title type content_id page_url due_at"),
      links: some(data.links, "from_type from_id to_type to_id as_image"),
      tasks: some(data.tasks, "id name due_at quiz_id discussion_id"),
    };
  }
}
