// What's new since you last looked: what each sync found changed in Canvas, for the box on the home page.
//
// Each sync replaces a course's rows (Cache.replaceCourseData). In the same commit, the differences between the rows
// the cache has and the new ones go in the table `changes` (record() works them out), which syncs never wipe:
//
//     grade         a new grade or a changed score on a task
//     comment       new comments from someone else on your submission
//     announcement  a new announcement
//     file_updated  a file you downloaded that the teacher changed (it shows "updated" from then on)
// file_new      a new file in a module task          a new task
//     due           a task whose due date moved (from when to when)
//
// Nothing is recorded for a course's first good sync (everything would be "new"), and parts that are empty in the cache
// (closed to students before, or listed for the first time by a newer app version) don't count as new either.
// Changes older than KEEP_DAYS are pruned, seen or not.
//
// Optional: a notification from the browser after a sync finds something new (a setting, off by default).
import { isUpdated } from "./cache.js"; // cache.js imports this module too: used at call time only

export const KEEP_DAYS = 30;
// an announcement counts as new only if posted at most this long before the last sync
const ANNOUNCEMENT_SLACK = 7 * 86400;
const TASK_KINDS = ["task", "due", "grade", "comment"];
export const NOTIFY_KEY = "notify_changes"; // in the cache's state: show a notification after a sync (off by default)

const iso = (seconds) => new Date(Math.floor(seconds) * 1000).toISOString().replace(".000Z", "Z");

/** Map(comment key -> comment) of the comments on a stored submission that someone else wrote. */
function comments(sub) {
  const me = sub?.user_id ?? null;
  const out = new Map();
  for (const c of sub?.submission_comments || []) {
    if (me !== null && c.author_id === me) continue; // your own comment
    out.set(String(c.id || `${c.created_at}|${c.comment}`), c);
  }
  return out;
}

/** The differences between what the cache has for a course and its new rows: [[kind, item id, title, info], ...].
 * old: {tasks, submissions, announcements, files, module_items, downloads} (this course's rows); lastSync: when the
 * course was last synced (seconds). */
export function detect(old, data, lastSync) {
  const found = [];
  const oldTasks = new Map((old.tasks || []).map((t) => [t.id, t]));
  for (const t of data.tasks || []) {
    const was = oldTasks.get(t.id);
    if (!was) {
      found.push(["task", t.id, t.name, { due_at: t.due_at, kind: t.kind }]);
      continue;
    }
    if ((was.due_at || null) !== (t.due_at || null)) {
      found.push(["due", t.id, t.name, { from: was.due_at, to: t.due_at }]);
    }
    const graded = t.score !== null || (t.grade !== null && t.grade !== "");
    if (graded && (was.score !== t.score || was.grade !== t.grade)) {
      found.push(["grade", t.id, t.name, { score: t.score, grade: t.grade, points: t.points, old_score: was.score,
        old_grade: was.grade }]);
    }
  }

  // comments on your submissions (only if the cache had your submissions: the list may have been closed)
  const oldSubs = new Map((old.submissions || []).map((s) => [s.assignment_id, s.raw]));
  if (oldSubs.size) {
    const names = new Map((data.tasks || []).map((t) => [t.id, t.name]));
    for (const s of data.submissions || []) {
      const before = comments(oldSubs.get(s.assignment_id));
      const fresh = [...comments(s.raw)].filter(([key]) => !before.has(key)).map(([, c]) => c);
      if (!fresh.length || !oldTasks.has(s.assignment_id)) continue;
      const last = fresh.at(-1);
      const text = [...(last.comment || "").trim().split(/\s+/).join(" ")]; // cut between characters, not inside one
      found.push(["comment", s.assignment_id, names.get(s.assignment_id) ?? "Task",
                  { count: fresh.length, author: last.author_name ?? null,
                    text: text.slice(0, 140).join("") + (text.length > 140 ? "…" : "") }]);
    }
  }

  // announcements: new ones, posted around or after the last sync (not old ones that only now became visible)
  const oldAnns = new Set((old.announcements || []).map((a) => a.id));
  const since = iso(lastSync - ANNOUNCEMENT_SLACK);
  for (const a of data.announcements || []) {
    const recent = a.posted_at ? a.posted_at >= since : oldAnns.size > 0;
    if (oldAnns.has(a.id) || !recent) continue;
    found.push(["announcement", a.id, a.title, { author: a.author, posted_at: a.posted_at }]);
  }

  // files you downloaded that the teacher changed since the last sync
  const oldFiles = new Map((old.files || []).map((f) => [f.id, f]));
  const newFiles = new Map((data.files || []).map((f) => [f.id, f]));
  for (const dl of old.downloads || []) {
    const f = newFiles.get(dl.file_id), was = oldFiles.get(dl.file_id);
    if (f && was && isUpdated(f, dl) && !isUpdated(was, dl)) found.push(["file_updated", dl.file_id, f.name, {}]);
  }

  // new files in modules (a file already in some module, moved to another, isn't new)
  const oldItems = old.module_items || [];
  if (oldItems.length) {
    const oldIds = new Set(oldItems.map((i) => i.id));
    const known = new Set(oldItems.filter((i) => i.type === "File").map((i) => i.content_id));
    const modules = new Map((data.modules || []).map((m) => [m.id, m.name]));
    for (const it of data.module_items || []) {
      const id = it.content_id;
      if (it.type !== "File" || !id || oldIds.has(it.id) || known.has(id)) continue;
      known.add(id); // in two modules: said once
      found.push(["file_new", id, newFiles.get(id)?.name || it.title, { module: modules.get(it.module_id) ?? null }]);
    }
  }
  return found;
}

/** What a sync of one course does to the table `changes`: {remove: [ids], add: [rows]}. rows: all of the table now;
 * old, data: as for detect; syncedAt: the course's last good sync, or null; now: seconds. */
export function record(rows, courseId, old, data, syncedAt, now) {
  const remove = rows.filter((c) => c.at < now - KEEP_DAYS * 86400).map((c) => c.id);
  const add = [];
  if (!syncedAt) return { remove, add }; // the course's first good sync: everything would be new
  const pruned = new Set(remove);
  const waiting = new Map(rows.filter((c) => c.course_id === courseId && !c.seen && !pruned.has(c.id))
    .map((c) => [`${c.kind}|${c.item_id}`, c]));
  let next = rows.reduce((max, c) => Math.max(max, c.id), 0) + 1;
  for (const [kind, itemId, title, info] of detect(old, data, syncedAt)) {
    const before = waiting.get(`${kind}|${itemId}`);
    if (before) { // one line per thing: merge with the change you haven't seen yet
      remove.push(before.id);
      const was = before.info || {};
      if (kind === "due") {
        info.from = was.from ?? null;
        if ((info.from || null) === (info.to || null)) continue; // moved back to where it was
      } else if (kind === "comment") {
        info.count += was.count || 0;
      } else if (kind === "grade") {
        info.old_score = was.old_score ?? null;
        info.old_grade = was.old_grade ?? null;
      }
    }
    add.push({ id: next++, course_id: courseId, kind, item_id: String(itemId), title, info, at: now, seen: 0 });
  }
  return { remove, add };
}

// ---------- reading (the page) ----------
/** The changes you haven't marked as seen, newest first, leaving out hidden courses and tasks. */
export function unseen(cache) {
  const hidden = cache.hidden();
  const courses = new Set(hidden.courses), tasks = new Set(hidden.tasks);
  return cache.unseenChanges().filter((c) => !courses.has(c.course_id) &&
    !(TASK_KINDS.includes(c.kind) && /^\d+$/.test(c.item_id) && tasks.has(Number(c.item_id))));
}

export const markSeen = (cache, ids) => cache.markChangesSeen(ids);

/** {kind: count} of the unseen changes recorded since a time (one sync's finds), hidden ones left out. */
export function countSince(cache, since) {
  const out = {};
  for (const c of unseen(cache)) if (c.at >= since) out[c.kind] = (out[c.kind] || 0) + 1;
  return out;
}

// ---------- a notification from the browser (optional) ----------
const WORDS = [["grade", "new grade", "new grades"], ["comment", "new comment", "new comments"],
  ["announcement", "announcement", "announcements"], ["file_updated", "updated file", "updated files"],
  ["file_new", "new file", "new files"], ["task", "new task", "new tasks"],
    ["due", "moved due date", "moved due dates"]];

/** {kind: count} as words: "2 new grades, 1 announcement". */
export const summary = (counts) => WORDS.filter(([kind]) => counts[kind])
  .map(([kind, one, many]) => `${counts[kind]} ${counts[kind] === 1 ? one : many}`).join(", ");

/** Called when a sync finishes: a notification, if you switched them on and the sync found something.
 * notify(title, text) shows it; it may be async. Returns whether one was shown. */
export async function afterSync(cache, startedAt, notify) {
  if (!cache.getState(NOTIFY_KEY, false)) return false;
  const counts = countSince(cache, startedAt);
  if (!Object.keys(counts).length) return false;
  try {
    return await notify("EasyCanvas: what's new", summary(counts) + ".") !== false;
  } catch (e) { // the browser wouldn't: the box on the home page still says it
    console.warn(`could not show a notification (${e.name})`);
    return false;
  }
}

// ---------- routes (registered in app.js) ----------
export const GET = {
  "/api/changes": async (app) => [200, { changes: unseen(app.cache),
                                         notify: Boolean(app.cache.getState(NOTIFY_KEY, false)) }],
};

export const POST = {
  "/api/changes/seen": async (app, query, body) => {
    const ids = body?.ids;
    if (!Array.isArray(ids) || !ids.every(Number.isInteger)) return [400, { error: "need ids (a list of numbers)" }];
    await markSeen(app.cache, ids);
    return [200, { ok: true }];
  },
  "/api/changes/notify": async (app, query, body) => {
    const on = body?.on;
    if (typeof on !== "boolean") return [400, { error: "need on (true or false)" }];
    await app.cache.setState(NOTIFY_KEY, on);
    return [200, { notify: on }];
  },
};
