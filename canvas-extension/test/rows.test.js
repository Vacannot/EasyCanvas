import assert from "node:assert/strict";
import { test } from "node:test";
import * as rows from "../extension/backend/rows.js";
import { differing, noPython, noRealData, python } from "./parity.js";

const BASE = "https://canvas.example";
const NOW = Date.UTC(2026, 11, 18);

test("dates", () => {
  assert.equal(rows.when("2026-10-19T00:00:00Z"), Date.UTC(2026, 9, 19));
  assert.equal(rows.when("2026-10-19"), Date.UTC(2026, 9, 19));
  for (const bad of [null, undefined, "", "soon", "2026-02-30", "2026-13-01T00:00:00Z", "2026-10-19T25:00:00Z"]) {
    assert.equal(rows.when(bad), null, String(bad));
  }
});

test("old active courses count as finished", () => {
  // Chalmers keeps old enrollments active and ends terms years later: go by the dates instead
  const old = { term: { start_at: "2020-01-06T00:00:00Z", end_at: "2027-06-29T22:00:00Z" } };
  const thisTerm = { term: { start_at: "2026-10-19T00:00:00Z", end_at: "2029-01-16T00:00:00Z" } };
  const ended = { end_at: "2026-11-01T00:00:00Z", term: { start_at: "2026-08-17T00:00:00Z" } };
  assert.equal(rows.isFinished(old, NOW), true);
  assert.equal(rows.isFinished(thisTerm, NOW), false);
  assert.equal(rows.isFinished(ended, NOW), true);
  assert.equal(rows.isFinished({ term: { name: "Default term" } }, NOW), false, "no dates: stays current");
  assert.equal(rows.isFinished({ workflow_state: "completed" }, NOW), true);
});

test("a closed external tool", () => {
  const mobius = { submission_types: ["external_tool"], locked_for_user: true, due_at: "2026-12-01T22:59:00Z" };
  assert.equal(rows.status(mobius, NOW), "closed");
  assert.equal(rows.status({ ...mobius, locked_for_user: false }, NOW), "todo", "still open in Canvas");
  assert.equal(rows.status({ ...mobius, due_at: "2027-01-01T00:00:00Z" }, NOW), "todo", "not due yet");
  assert.equal(rows.status({ ...mobius, submission: { score: 1 } }, NOW), "graded");
});

const task = (id, name, types = ["online_upload"], sub = { workflow_state: "unsubmitted" }, extra = {}) => ({
  id, name, submission_types: types, due_at: null, points_possible: 10, published: true,
  html_url: `${BASE}/courses/1/assignments/${id}`, submission: sub, ...extra,
});
const TASKS = [
  task(11, "Hand-in 1", undefined, undefined, { due_at: "2026-12-20T22:59:00Z" }),
  task(12, "Quiz 1", ["online_quiz"],
    { workflow_state: "graded", score: 8, grade: "8", submitted_at: "2026-12-01T10:00:00Z" }, { quiz_id: 120 }),
  task(13, "Reading", ["not_graded"]),
  task(14, "Seminar", ["discussion_topic"],
    { workflow_state: "submitted", submitted_at: "2026-12-02T10:00:00Z", late: true },
      { discussion_topic: { id: 140 } }),
  task(15, "Exam", ["on_paper"]),
  task(16, "Lab", undefined, { workflow_state: "unsubmitted", missing: true }, { due_at: "2026-11-01T10:00:00Z" }),
  task(17, "Excused", undefined, { excused: true }),
  task(18, "Mobius", ["external_tool"]),
  task(19, "Draft", undefined, undefined, { published: false }),
  task(20, "", ["wiki_page", "online_upload"]), task(21, null, null, null), { id: 22 }, { id: 23, published: null },
  { id: 24, grading_type: "not_graded" }, { id: 25, is_quiz_lti_assignment: true, submission: { score: 0 } },
  { id: 26, submission: { grade: "" } }, { id: 27, submission: { workflow_state: "pending_review" } },
  { id: 28, submission_types: ["none"], locked_for_user: true, discussion_topic: {} },
  { id: 29, submission_types: ["external_tool"], locked_for_user: true, due_at: "2020-01-01" },
];

test("task kinds and status", () => {
  const got = Object.fromEntries(TASKS.slice(0, 9).filter(rows.isTask).map((a) => {
    const row = rows.taskRow(1, a, 0);
    return [row.id, [row.kind, row.status]];
  }));
  assert.deepEqual(got, {
    11: ["assignment", "todo"], 12: ["quiz", "graded"], 14: ["discussion", "submitted"], 15: ["assignment", "offline"],
    16: ["assignment", "missing"], 17: ["assignment", "excused"], 18: ["external", "todo"],
  }, "ungraded and unpublished items are not tasks");
  const quiz = rows.taskRow(1, TASKS[1], 0), seminar = rows.taskRow(1, TASKS[3], 0);
  assert.deepEqual([quiz.score, quiz.quiz_id, seminar.discussion_id, seminar.late], [8, 120, 140, 1]);
  assert.deepEqual(rows.taskRow(1, TASKS[0], 0).hand_in, ["online_upload"]);
});

test("an announcement's preview is cut at 300 characters, never inside an emoji", () => {
  const row = rows.announcementRow(1, { id: 1, message: "<p>Hello <b>class</b>!</p>" + "\u{1f600}".repeat(500) });
  assert.ok(row.excerpt.startsWith("Hello class! \u{1f600}"));
  assert.equal(Array.from(row.excerpt).length, rows.EXCERPT_CHARS + 1);
  assert.ok(row.excerpt.isWellFormed());
});

test("folders and members may be Maps or objects", () => {
  const f = { id: 1, folder_id: 902 };
  assert.equal(rows.fileRow(1, f, { 902: "Lectures" }).folder, "Lectures");
  assert.equal(rows.fileRow(1, f, new Map([[902, "Lectures"]])).folder, "Lectures");
  const groups = [{ id: 71 }];
  assert.deepEqual(rows.groupRows(1, groups, [], new Map([[71, ["Bo"]]]))[0].members, ["Bo"]);
});

// ---------- the same as Python ----------
const PYTHON = `
import json, rows
JSON_COLUMNS = ("raw", "hand_in", "results", "members")  # the values themselves in the extension
def plain(r):
    return {k: json.loads(v) if k in JSON_COLUMNS and isinstance(v, str) else v for k, v in r.items()}
def all_plain(rs):
    return [plain(r) for r in rs]
def ids(d):
    return {int(k): v for k, v in d.items()}
def tasks(ts):
    return [[bool(rows.is_task(a)), plain(rows.task_row(1, a, i))] for i, a in enumerate(ts)]
def courses(cs):
    return [plain(rows.course_row(c, i % 2, b)) for i, c in enumerate(cs) for b in ("", "https://canvas.example")]
`;
const taskResults = (ts) => ts.map((a, i) => [rows.isTask(a), rows.taskRow(1, a, i)]);
const courseResults = (cs) => cs.flatMap((c, i) => ["", BASE].map((b) => rows.courseRow(c, i % 2, b)));

test("every kind of row: the same as Python", { skip: noPython }, () => {
  const data = {
    tasks: TASKS,
    courses: [
      { id: 1, name: "Linear Algebra", course_code: "MVE001", term: { name: "HT26", start_at: "2026-09-01" },
        enrollments: [{ type: "teacher", computed_current_score: 1 },
                      { type: "student", computed_current_score: 87.5, computed_current_grade: "4" }] },
      { id: 2, hide_final_grades: true, enrollments: [{ type: "student" }], start_at: "2026-09-02",
        html_url: "https://x.example" },
      { id: 9 }, { id: 3, name: "", term: null, enrollments: null }, { id: 4, term: { start_at: "" }, start_at: "" },
    ],
    modules: [
      { id: 501, name: "Week 1", position: 1, state: "started", unlock_at: "2026-09-01T00:00:00Z", items: [
        { id: 601, position: 1, title: "Slides", type: "File", content_id: 701, indent: 1,
          html_url: "https://x.example" },
        { id: 602, type: "Assignment", content_details: { due_at: "2026-12-20T22:59:00Z", points_possible: 0,
          locked_for_user: true } },
        { id: 603, type: "ExternalUrl", external_url: "https://y.example", content_details: null }, { id: 604 }] },
      { id: 502, name: "", items: null }, { id: 503 }],
    pages: [{ url: "a", page_id: 1, title: "A", updated_at: "2026-11-01T10:00:00Z", front_page: true, html_url: "h",
      locked_for_user: true },
            { url: "b", title: "" }, { url: "c", front_page: null }],
    files: [{ id: 1, folder_id: 902, display_name: "å.pdf", size: 0, "content-type": "application/pdf",
      created_at: "x", updated_at: "y",
              modified_at: "z" }, { id: 2, filename: "b.pdf", content_type: "a/b", hidden_for_user: true }, { id: 3,
                folder_id: 1, locked: true },
            { id: 4, folder_id: null, display_name: "", "content-type": "" }],
    quizzes: [{ id: 41, title: "Warm-up", quiz_type: "practice_quiz", question_count: 5, allowed_attempts: -1,
      points_possible: 5,
                description: "<p>x</p>", time_limit: 30, assignment_id: 11, locked_for_user: true }, { id: 42 }],
    submissions: [{ assignment_id: 11, score: 7 }],
    discussions: [{ id: 61, title: "Q", message: "<p>x</p>", author: { display_name: "T" },
      discussion_subentry_count: 2,
                    last_reply_at: "2026-11-03T09:00:00Z", unread_count: 1, pinned: true, created_at: "c" },
                  { id: 62, user_name: "U", posted_at: "p", locked: true, author: {} }, { id: 63, author: null,
                    posted_at: "" }],
    announcements: [{ id: 1, message: "<p>Hello <b>class</b>!</p>" + "x".repeat(500), delayed_post_at: "d",
      created_at: "c" },
                    { id: 2, message: "y ".repeat(300), title: "T", posted_at: "p", author: { display_name: "A" } },
                    { id: 3, message: "å".repeat(300), user_name: "U" }, { id: 4, message: "\u{1f600}".repeat(299) +
                      "  \xa0 ab" },
                    { id: 5, message: null, title: "", created_at: "c" }],
    groups: [{ id: 71, name: "Lab group 3", members_count: 2, join_level: "invitation_only", group_category_id: 5 },
             { id: 72, name: "A", members_count: 1, max_membership: 4, join_level: "parent_context_auto_join" },
             { id: 73, members_count: 4, max_membership: 4, join_level: "parent_context_auto_join" },
             { id: 74, join_level: "parent_context_request", max_membership: 2 }],
    mine: [{ id: 71, name: "Mine", course_id: 1 }, { id: 80, course_id: 1, name: "Hidden from the list" }, { id: 81,
      course_id: 2 }],
    links: '<a href="/courses/1/files/7">a</a><img src="/files/8/preview"><a href="/courses/1/pages/b%20c">c</a>' +
      '<a href="https://x.example/?a=1&amp;b=2">d</a><a href="/courses/1/modules/items/9">e</a>' +
      '<img src="/courses/1/files/7">',
    dates: ["2026-10-19", "2026-10-19T10:20:30Z", "2026-10-19T10:20:30.123+02:00", "2026-10-19T10:20", "2026-10-19T10",
      "2026-10-19T",
            "2024-02-29", "2026-02-29", "0001-01-01", "0000-01-01", "2026-00-10", "2026-10-00", "2026-10-19T24:00:00",
              "2026-10-19T23:60:00",
            "2026-10-19 10:00:00", "x", "", "T", "2026-1-1", "20", "2026-10-19Tab:cd:ef"],
  };
  const theirs = python(PYTHON + `
from datetime import datetime, timezone
now = datetime(2026, 12, 18, tzinfo=timezone.utc)
epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
def ms(d):
    return None if d is None else round((d - epoch).total_seconds() * 1000)
folders, members = {902: "Lectures", 1: ""}, {71: ["Bo", "Ada"], 80: ["Me"]}
out = {
  "tasks": tasks(data["tasks"]), "courses": courses(data["courses"]),
  "finished": [rows.is_finished(c, now) for c in data["courses"]],
  "modules": [all_plain(x) for x in rows.module_rows(1, data["modules"])],
  "pages": [rows.page_row(1, p) for p in data["pages"]],
  "files": [rows.file_row(1, f, folders, 5.5) for f in data["files"]],
  "quizzes": [plain(rows.quiz_row(1, q, i)) for i, q in enumerate(data["quizzes"])],
  "submissions": [plain(rows.submission_row(1, s)) for s in data["submissions"]],
  "discussions": [rows.discussion_row(1, d) for d in data["discussions"]],
  "announcements": [rows.announcement_row(1, a) for a in data["announcements"]],
  "groups": [all_plain(rows.group_rows(1, g, m, members)) for g, m in
             ((data["groups"], data["mine"]), (None, data["mine"]), (data["groups"], None))],
  "links": rows.link_rows(1, "task", 5, data["links"], "https://canvas.example"),
  "dates": [ms(rows._when(d)) for d in data["dates"]],
  "constants": [rows.EXCERPT_CHARS, rows.FINISHED_AFTER.total_seconds() * 1000, list(rows.JOINABLE), rows.FILE_COLUMNS],
}`, data);
  const folders = { 902: "Lectures", 1: "" }, members = { 71: ["Bo", "Ada"], 80: ["Me"] };
  const mine = {
    tasks: taskResults(data.tasks), courses: courseResults(data.courses),
    finished: data.courses.map((c) => rows.isFinished(c, NOW)),
    modules: rows.moduleRows(1, data.modules),
    pages: data.pages.map((p) => rows.pageRow(1, p)),
    files: data.files.map((f) => rows.fileRow(1, f, folders, 5.5)),
    quizzes: data.quizzes.map((q, i) => rows.quizRow(1, q, i)),
    submissions: data.submissions.map((s) => rows.submissionRow(1, s)),
    discussions: data.discussions.map((d) => rows.discussionRow(1, d)),
    announcements: data.announcements.map((a) => rows.announcementRow(1, a)),
    groups: [[data.groups, data.mine], [null, data.mine], [data.groups, null]].map(([g, m]) => rows.groupRows(1, g, m,
      members)),
    links: rows.linkRows(1, "task", 5, data.links, BASE),
    dates: data.dates.map((d) => rows.when(d)),
    constants: [rows.EXCERPT_CHARS, rows.FINISHED_AFTER, rows.JOINABLE, rows.FILE_COLUMNS],
  };
  for (const part of Object.keys(theirs)) assert.deepEqual(mine[part], theirs[part], part);
});

test("real tasks, courses and announcements: the same as Python", { skip: noRealData }, (t) => {
  // Private: only counts and ids may be shown.
  const real = python(PYTHON + `
from datetime import datetime, timezone
now = datetime(2026, 12, 18, tzinfo=timezone.utc)
db = real_db()
load = lambda sql: [json.loads(r[0]) for r in db.execute(sql) if r[0]]
ts, cs = load("SELECT raw FROM tasks"), load("SELECT raw FROM courses")
anns = [dict(r) for r in db.execute("SELECT id, title, posted_at, author AS user_name, message, html_url "
                                     "FROM announcements")]
out = {"tasks": ts, "courses": cs, "anns": anns, "task_rows": tasks(ts), "course_rows": courses(cs),
       "finished": [rows.is_finished(c, now) for c in cs], "ann_rows": [rows.announcement_row(1, a) for a in anns]}`);
  const twice = real.courses.flatMap((c) => [c.id, c.id]);
  assert.deepEqual(differing(taskResults(real.tasks), real.task_rows, real.tasks.map((a) => a.id)), []);
  assert.deepEqual(differing(courseResults(real.courses), real.course_rows, twice), []);
  assert.deepEqual(differing(real.courses.map((c) => rows.isFinished(c, NOW)), real.finished), []);
  assert.deepEqual(differing(real.anns.map((a) => rows.announcementRow(1, a)), real.ann_rows, real.anns.map((a) =>
    a.id)), []);
  t.diagnostic(
    `${real.tasks.length} tasks, ${real.courses.length} courses, ${real.anns.length} announcements: no differences`);
});
