// Turning Canvas's answers into the cache's rows: what a task is, its kind and status, which courses
// are finished, and one function per kind of row. No requests here (sync.js does those). A port of canvas-app/rows.py;
// columns that hold JSON text there hold the value itself here.
import * as content from "./content.js";
import { rstrip } from "./html.js";

export const EXCERPT_CHARS = 300; // announcement preview, as plain text

// Canvas submission types that mean "not something you're graded on"
const NOT_A_TASK = ["not_graded", "wiki_page"];
// graded, but not handed in through Canvas (on paper, in class)
const NOT_IN_CANVAS = ["on_paper", "none"];

// A course counts as finished when its term started longer ago than this. Some schools (Chalmers) keep old
// enrollments active and set term end dates years after the term, so Canvas alone never calls them finished.
export const FINISHED_AFTER = 365 * 24 * 3600 * 1000;

/** "2026-10-19", with or without a time ("T10:00:00"), read as UTC: ms since 1970, or null if it isn't a date. */
export function fromIso(text) {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[^](\d\d)(?::(\d\d)(?::(\d\d))?)?)?$/u.exec(text);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1).map((n) => Number(n ?? 0));
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  if (year < 1 || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null; // no such day
  if (hour > 23 || minute > 59 || second > 59) return null;
  return d.setUTCHours(hour, minute, second);
}

/** A Canvas date ("2026-10-19T00:00:00Z", or just "2026-10-19") as ms since 1970, or null. */
export function when(text) {
  if (!text) return null;
  return fromIso(text.includes("T") ? text.slice(0, 19) : text.slice(0, 10));
}

const flag = (value) => (value ? 1 : 0);
/** From a Map or a plain object, whichever the caller has. */
const lookUp = (table, key) => (table instanceof Map ? table.get(key) : table?.[key]);

/** Canvas says the course is concluded, its own end date has passed, or its term began over a year ago. */
export function isFinished(c, now = null) {
  now ??= Date.now();
  if (c.workflow_state === "completed" || c.concluded) return true;
  const end = when(c.end_at);
  if (end !== null && end < now) return true;
  const start = when(c.term?.start_at) ?? when(c.start_at);
  return start !== null && now - start > FINISHED_AFTER;
}

// ---------- turning Canvas data into rows ----------
/** Your course total as Canvas works it out (graded tasks only), or null. total_hidden: 1 when the course
 * doesn't show students their total. */
export function courseTotal(c) {
  if (c.hide_final_grades) return { total_score: null, total_grade: null, total_hidden: 1 };
  const e = (c.enrollments || []).find((x) => x.type === "student") || {};
  return {
    total_score: e.computed_current_score ?? null, total_grade: e.computed_current_grade ?? null, total_hidden: 0,
  };
}

export function courseRow(c, finished, baseUrl = "") {
  const term = c.term || {};
  return {
    ...courseTotal(c),
    id: c.id,
    name: c.name || `Course ${c.id}`,
    code: c.course_code ?? null,
    term: term.name ?? null,
    term_start: term.start_at || (c.start_at ?? null),
    finished: flag(finished),
    // the course list doesn't include the course's address
    html_url: c.html_url || (baseUrl ? `${baseUrl}/courses/${c.id}` : null),
    raw: c,
  };
}

/** A task is something you hand in or are graded on. */
export function isTask(a) {
  const types = a.submission_types || [];
  if (types.some((t) => NOT_A_TASK.includes(t)) || a.grading_type === "not_graded") return false;
  return a.published === undefined || Boolean(a.published);
}

export function kind(a) {
  const types = a.submission_types || [];
  if (a.is_quiz_lti_assignment || a.quiz_id || types.includes("online_quiz")) return "quiz";
  if (types.includes("discussion_topic") || a.discussion_topic?.id) return "discussion";
  if (types.includes("external_tool")) return "external";
  return "assignment";
}

/** Your status on a task: excused, graded, submitted, missing, offline (graded, but not handed in through
 * Canvas), closed (an external tool, such as Möbius, that's locked and past due: Canvas never learns
 * whether you did it) or todo. */
export function status(a, now = null) {
  const sub = a.submission || {};
  const state = sub.workflow_state;
  if (sub.excused) return "excused";
  if ((sub.grade ?? null) !== null || (sub.score ?? null) !== null || state === "graded") return "graded";
  if (sub.submitted_at || state === "submitted" || state === "pending_review") return "submitted";
  if (sub.missing) return "missing";
  if ((a.submission_types || []).some((t) => NOT_IN_CANVAS.includes(t))) return "offline";
  const due = when(a.due_at);
  if (kind(a) === "external" && a.locked_for_user && due !== null && due < (now ?? Date.now())) return "closed";
  return "todo";
}

export function taskRow(courseId, a, position) {
  const sub = a.submission || {};
  return {
    id: a.id,
    course_id: courseId,
    name: a.name || "Untitled",
    kind: kind(a),
    due_at: a.due_at ?? null,
    unlock_at: a.unlock_at ?? null,
    lock_at: a.lock_at ?? null,
    points: a.points_possible ?? null,
    hand_in: a.submission_types || [],
    status: status(a),
    late: flag(sub.late),
    score: sub.score ?? null,
    grade: sub.grade ?? null,
    submitted_at: sub.submitted_at ?? null,
    locked: flag(a.locked_for_user),
    quiz_id: a.quiz_id ?? null,
    discussion_id: a.discussion_topic?.id ?? null,
    html_url: a.html_url ?? null,
    position,
    raw: a,
  };
}

/** [modules, items] */
export function moduleRows(courseId, modules) {
  const mods = [], items = [];
  for (const m of modules) {
    mods.push({
      id: m.id, course_id: courseId, name: m.name || "Module",
      position: m.position ?? null, unlock_at: m.unlock_at ?? null,
      state: m.state ?? null, // your progress: locked, unlocked, started, completed (if tracked)
    });
    for (const it of m.items || []) {
      const details = it.content_details || {};
      items.push({
        id: it.id, course_id: courseId, module_id: m.id,
        position: it.position ?? null, indent: it.indent || 0,
        title: it.title || "", type: it.type || "",
        content_id: it.content_id ?? null, page_url: it.page_url ?? null,
        html_url: it.html_url ?? null, external_url: it.external_url ?? null,
        due_at: details.due_at ?? null, points: details.points_possible ?? null,
        locked: flag(details.locked_for_user),
      });
    }
  }
  return [mods, items];
}

export function pageRow(courseId, p) {
  return {
    course_id: courseId, url: p.url, page_id: p.page_id ?? null,
    title: p.title || p.url, updated_at: p.updated_at ?? null,
    front_page: flag(p.front_page), html_url: p.html_url ?? null,
    locked: flag(p.locked_for_user),
    body: null, fetched_at: null,
  };
}

export function submissionRow(courseId, s) {
  return { assignment_id: s.assignment_id, course_id: courseId, raw: s };
}

export function linkRows(courseId, fromType, fromId, body, baseUrl) {
  return content.links(body, baseUrl).map((info) => ({
    course_id: courseId, from_type: fromType, from_id: String(fromId), to_type: info.kind,
    to_id: info.kind === "url" || info.kind === "page" ? info.url : String(info.id),
    as_image: flag(info.as === "image"),
  }));
}

/** folders: folder id -> its name (a Map or an object). */
export function fileRow(courseId, f, folders, fetchedAt = null) {
  // The file's download url is left out: it carries a key, and a fresh one is asked for at each download.
  return {
    id: f.id, course_id: courseId, folder_id: f.folder_id ?? null,
    folder: lookUp(folders, f.folder_id) ?? "",
    name: f.display_name || f.filename || `File ${f.id}`,
    size: f.size ?? null, content_type: f["content-type"] || (f.content_type ?? null),
    created_at: f.created_at ?? null, updated_at: f.updated_at ?? null,
    modified_at: f.modified_at ?? null,
    locked: flag(f.locked_for_user || f.locked || f.hidden_for_user),
    fetched_at: fetchedAt,
  };
}

export const FILE_COLUMNS = Object.keys(fileRow(0, { id: 0 }, {}));

export function quizRow(courseId, q, position) {
  return {
    id: q.id, course_id: courseId, title: q.title || "Untitled quiz",
    quiz_type: q.quiz_type ?? null, description: q.description || "",
    due_at: q.due_at ?? null, unlock_at: q.unlock_at ?? null, lock_at: q.lock_at ?? null,
    time_limit: q.time_limit ?? null, allowed_attempts: q.allowed_attempts ?? null,
    question_count: q.question_count ?? null, points: q.points_possible ?? null,
    assignment_id: q.assignment_id ?? null, locked: flag(q.locked_for_user),
    html_url: q.html_url ?? null, position, results: [], results_at: null,
  };
}

// Groups anyone in the course may join themselves (the others are set up by teachers)
export const JOINABLE = ["parent_context_auto_join", "parent_context_request"];

/** The course's groups, yours marked, with the members of yours. courseGroups: Canvas's list for the
 * course (null if hidden); myGroups: users/self/groups; members: group id -> [names] (a Map or an object). */
export function groupRows(courseId, courseGroups, myGroups, members) {
  const mine = new Map((myGroups || []).filter((g) => g.course_id === courseId).map((g) => [g.id, g]));
  const groups = new Map((courseGroups || []).map((g) => [g.id, g]));
  for (const [id, g] of mine) if (!groups.has(id)) groups.set(id, g);
  return [...groups.values()].map((g) => {
    const full = g.max_membership && (g.members_count || 0) >= g.max_membership;
    return {
      id: g.id, course_id: courseId, name: g.name || `Group ${g.id}`,
      members_count: g.members_count || 0, max_membership: g.max_membership ?? null,
      join_level: g.join_level ?? null, category_id: g.group_category_id ?? null,
      mine: flag(mine.has(g.id)),
      joinable: flag(!mine.has(g.id) && JOINABLE.includes(g.join_level) && !full),
      members: lookUp(members, g.id) || [],
    };
  });
}

export function discussionRow(courseId, d) {
  const count = d.discussion_subentry_count || 0;
  return {
    id: d.id, course_id: courseId, title: d.title || "Untitled discussion",
    message: d.message || "", author: d.author?.display_name || (d.user_name ?? null),
    posted_at: d.posted_at || (d.created_at ?? null), last_reply_at: d.last_reply_at ?? null,
    reply_count: count, unread_count: d.unread_count || 0,
    assignment_id: d.assignment_id ?? null, locked: flag(d.locked_for_user || d.locked),
    pinned: flag(d.pinned), html_url: d.html_url ?? null,
    view: null, view_key: `${count}|${d.last_reply_at || ""}`,
  };
}

export function announcementRow(courseId, a) {
  let text = content.text(a.message);
  const characters = Array.from(text); // not UTF-16 units: an emoji must not be cut in half
  if (characters.length > EXCERPT_CHARS) text = rstrip(characters.slice(0, EXCERPT_CHARS).join("")) + "…";
  return {
    id: a.id, course_id: courseId, title: a.title || "Untitled",
    posted_at: a.posted_at || a.delayed_post_at || (a.created_at ?? null),
    author: a.author?.display_name || (a.user_name ?? null),
    excerpt: text, message: a.message || "", html_url: a.html_url ?? null,
  };
}
