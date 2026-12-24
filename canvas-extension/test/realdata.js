// The user's real cache (canvas-app/data/cache.sqlite3) in the extension's record format, in memory, for tests that
// want real inputs. Read-only, through Python. It's private: never print it or put it in a failure message; give counts
// and ids.
import { Cache } from "../extension/backend/cache.js";
import { MemoryStore, TABLES } from "../extension/backend/store.js";
import { noRealData, python } from "./parity.js";

const DUMP = `
import re
db = real_db()
def rows(table):
    return [dict(r) for r in db.execute(f"SELECT * FROM {table} ORDER BY rowid")]
names = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
out = {t: rows(t) for t in data if t in names}
out["file_text"] = [[r[0], r[1]] for r in db.execute("SELECT rowid, body FROM file_search")]
`;

const COURSE_TABLES = ["tasks", "modules", "module_items", "pages", "files", "announcements", "submissions", "links",
  "course_info",
  "quizzes", "discussions", "groups", "assignment_groups"];
const OTHERS = ["courses", "course_sync", "people", "quiz_reviews", "ai_answers", "ai_links", "zip_contents",
  "downloads", "images",
  "hidden", "course_nicknames", "file_search_done", "changes", "task_obligation", "ai_obligation", "state"];
// columns with JSON text in SQLite
const JSON_COLUMNS = { tasks: ["raw", "hand_in"], submissions: ["raw"], courses: ["raw"], quizzes: ["results"],
  groups: ["members"],
  people: ["roles"], course_sync: ["notes"], downloads: ["old_copies"], changes: ["info"], zip_contents: ["names"],
  quiz_reviews: ["review"], ai_answers: ["answer"], state: ["value"] };
const KEYS = { courses: "id", course_sync: "course_id", quiz_reviews: "quiz_id attempt", ai_answers: "key",
  ai_links: "task_id file_id",
  zip_contents: "file_id", downloads: "file_id", images: "file_id", hidden: "kind id", course_nicknames: "course_id",
    changes: "id",
  task_obligation: "task_id", ai_obligation: "task_id", state: "key" };

let loaded; // read once per test file

/** {table: [[key, value], ...]}, as store.loadAll() gives it, or null when there's no real cache here. */
export function loadRealData() {
  if (noRealData) return null;
  if (loaded) return structuredClone(loaded);
  const from = python(DUMP, [...COURSE_TABLES, ...OTHERS]);
  for (const [table, columns] of Object.entries(JSON_COLUMNS)) {
    for (const row of from[table] || []) for (const c of columns) if (row[c] !== null) row[c] = JSON.parse(row[c]);
  }
  for (const d of from.discussions) if (d.view) d.view = JSON.parse(d.view); // "" and null stay
  for (const d of from.downloads || []) {
    d.path = `file:${d.file_id}`;
    d.old_copies = (d.old_copies || []).map((path, n) => ({ key: `file:${d.file_id}:old:${n + 1}`,
      name: path.split(/[\\/]/).at(-1),
                                                            size: null, fetched_at: null }));
  }
  for (const i of from.images || []) i.path = `image:${i.file_id}`;

  const out = Object.fromEntries(TABLES.map((t) => [t, []]));
  for (const [table, key] of Object.entries(KEYS)) {
    out[table] = (from[table] || []).map((r) => {
      const parts = key.split(" ").map((k) => r[k]);
      return [parts.length > 1 ? parts.join("|") : parts[0], r];
    });
  }
  const fetched = new Map();
  out.state = out.state.filter(([key, r]) => {
    if (key.startsWith("people:")) fetched.set(Number(key.slice(7)), r.value);
    return !key.startsWith("people:");
  });
  const people = Map.groupBy(from.people || [], (p) => p.course_id);
  out.people = [...people].map(([id, rows]) => [id, { course_id: id, rows, fetched_at: fetched.get(id) ?? null }]);
  const courses = new Set([...from.courses.map((c) => c.id), ...COURSE_TABLES.flatMap((t) =>
    from[t].map((r) => r.course_id))]);
  const byCourse = Object.fromEntries(COURSE_TABLES.map((t) => [t, Map.groupBy(from[t], (r) => r.course_id)]));
  out.coursedata = [...courses].map((id) => [id, Object.fromEntries(COURSE_TABLES.map((t) =>
    [t, byCourse[t].get(id) || []]))]);
  const texts = new Map(from.file_text), downloads = new Map(out.downloads);
  // read by the Python app: the same version counts as read here
  for (const { file_id } of from.file_search_done || []) {
    const d = downloads.get(file_id);
    if (d) out.file_search.push([file_id, { file_id, version: `${d.path}|${d.size}|${d.fetched_at}`,
      body: texts.get(file_id) || "" }]);
  }
  loaded = out;
  return structuredClone(out);
}

/** A MemoryStore filled with some tables (from loadRealData). */
export async function storeWith(tables) {
  const store = new MemoryStore();
  await store.commit(Object.entries(tables).flatMap(([table, list]) =>
    list.map(([key, value]) => ({ op: "put", table, key, value }))));
  return store;
}

/** An open Cache on the real data, or null when there's none here. */
export async function realCache() {
  const tables = loadRealData();
  return tables && Cache.open(await storeWith(tables));
}

/** Python code that defines `cache`: the Python app's Cache on the real file, read-only (its own __init__ would
 * write). */
export const PYTHON_CACHE = `
import contextlib
from cache import Cache
cache = Cache.__new__(Cache)
_db = real_db()
@contextlib.contextmanager
def _connect():
    yield _db
cache.connect = _connect
`;
