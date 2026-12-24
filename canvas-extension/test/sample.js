// Made-up course data in the shape sync.fetchCourse returns it, for tests that need a filled cache without a sync:
//
//   const cache = await sampleCache();               // courses 1 and 2 (current) and 3 (finished), 1 and 3 with data
//   const data = sampleData(); data.tasks.push(row("tasks", { id: 20, name: "Hand-in 2" }));
//   await cache.replaceCourseData(1, data, 1);
//
// The same course as canvas_data() in the Python app's test_app.py, after a sync.
import { Cache } from "../extension/backend/cache.js";
import { MemoryStore } from "../extension/backend/store.js";

const BASE = "https://canvas.example";
export const SAMPLE_VERSION = 6; // the sync_version the sample courses are saved with

const DEFAULTS = {
  courses: { id: 1, name: "Course", code: null, term: "HT26", term_start: "2026-09-01", finished: 0, html_url: null,
    raw: {},
             total_score: null, total_grade: null, total_hidden: 0 },
  tasks: { id: 1, course_id: 1, name: "Task", kind: "assignment", due_at: null, unlock_at: null, lock_at: null,
    points: 10,
           hand_in: ["online_upload"], status: "todo", late: 0, score: null, grade: null, submitted_at: null, locked: 0,
           quiz_id: null, discussion_id: null, html_url: null, position: 0, raw: {} },
  modules: { id: 1, course_id: 1, name: "Module", position: 1, unlock_at: null, state: null },
  module_items: { id: 1, course_id: 1, module_id: 1, position: 1, indent: 0, title: "Item", type: "File",
    content_id: null,
                  page_url: null, html_url: null, external_url: null, due_at: null, points: null, locked: 0 },
  pages: { course_id: 1, url: "page", page_id: null, title: "Page", updated_at: null, front_page: 0, html_url: null,
    locked: 0,
           body: "", fetched_at: 1 },
  files: { id: 1, course_id: 1, folder_id: null, folder: "", name: "File", size: 1, content_type: null,
    created_at: null,
           updated_at: null, modified_at: null, locked: 0, fetched_at: 1 },
  announcements: { id: 1, course_id: 1, title: "Announcement", posted_at: null, author: null, excerpt: "", message: "",
    html_url: null },
  submissions: { assignment_id: 1, course_id: 1, raw: {} },
  links: { course_id: 1, from_type: "page", from_id: "page", to_type: "file", to_id: "1", as_image: 0 },
  course_info: { course_id: 1, syllabus: "" },
  quizzes: { id: 1, course_id: 1, title: "Quiz", quiz_type: "practice_quiz", description: "", due_at: null,
    unlock_at: null,
             lock_at: null, time_limit: null, allowed_attempts: 1, question_count: 1, points: 1, assignment_id: null,
               locked: 0,
             html_url: null, position: 0, results: [], results_at: 1 },
  discussions: { id: 1, course_id: 1, title: "Discussion", message: "", author: null, posted_at: null,
    last_reply_at: null,
                 reply_count: 0, unread_count: 0, assignment_id: null, locked: 0, pinned: 0, html_url: null, view: null,
                   view_key: "0|" },
  groups: { id: 1, course_id: 1, name: "Group", members_count: 0, max_membership: null, join_level: "invitation_only",
            category_id: null, mine: 0, joinable: 0, members: [] },
  assignment_groups: { id: 1, course_id: 1, name: "Assignments", position: 1 },
  downloads: { file_id: 1, course_id: 1, name: "File", path: "file:1", size: 1, updated_at: null, modified_at: null,
    fetched_at: 1,
               old_copies: [] },
};

/** One row of a table, with every column. */
export const row = (table, values = {}) => structuredClone({ ...DEFAULTS[table], ...values });

/** The three course rows, as sync.fetchCourses returns them. */
export const sampleCourses = () => [
  row("courses", { id: 1, name: "Linear Algebra", code: "MVE001", html_url: `${BASE}/courses/1`, total_score: 87.5,
    total_grade: "4" }),
  row("courses", { id: 2, name: "Physics", code: "FFY002", html_url: `${BASE}/courses/2`, total_hidden: 1 }),
  row("courses", { id: 3, name: "Old Course", code: "OLD003", term: "VT25", term_start: "2025-01-15", finished: 1,
                   html_url: `${BASE}/courses/3` }),
];

function firstCourse() {
  const task = (id, name, position, more = {}, raw = {}) => row("tasks", {
    id, name, position, html_url: `${BASE}/courses/1/assignments/${id}`, ...more,
      raw: { id, name, points_possible: 10, ...raw } });
  const item = (id, position, title, type, more = {}) => row("module_items",
    { id, module_id: 501, position, title, type, ...more });
  return {
    tasks: [
      task(11, "Hand-in 1", 0, { due_at: "2026-12-20T22:59:00Z" }, {
        assignment_group_id: 5,
        description: '<p>Read <a href="/courses/1/pages/reading-guide">the guide</a> and the ' +
                     '<a href="https://canvas.example/courses/1/files/701/download">slides</a>.</p>',
        rubric: [{ id: "c1", description: "Correctness", points: 5, ratings: [{ id: "r1", description: "Full marks",
          points: 5 }] }] }),
      task(12, "Quiz 1", 1, { kind: "quiz", hand_in: ["online_quiz"], status: "graded", score: 8, grade: "8",
        quiz_id: 42,
                              submitted_at: "2026-12-01T10:00:00Z" }),
      task(14, "Seminar", 3, { kind: "discussion", hand_in: ["discussion_topic"], status: "submitted", late: 1,
        discussion_id: 140,
                               submitted_at: "2026-12-02T10:00:00Z" }),
      task(15, "Exam", 4, { hand_in: ["on_paper"], status: "offline" }),
      task(16, "Lab", 5, { due_at: "2026-11-01T10:00:00Z", status: "missing" }),
    ],
    assignment_groups: [row("assignment_groups", { id: 5, name: "Övningsduggor" })],
    submissions: [row("submissions", { assignment_id: 11, raw: {
      assignment_id: 11, user_id: 5, workflow_state: "graded", score: 7, grade: "7", attempt: 1,
      submission_comments: [{ author_name: "Teacher", comment: "Good work", created_at: "2026-12-20T10:00:00Z" }],
      rubric_assessment: { c1: { points: 3, comments: "Check step 2" } } } })],
    modules: [row("modules", { id: 502, name: "Week 2", position: 2 }),
      row("modules", { id: 501, name: "Week 1", position: 1 })],
    module_items: [
      item(601, 1, "Lecture 1 slides", "File", { content_id: 701 }),
      item(604, 3, "Exercises.pdf", "File", { content_id: 703 }),
      item(606, 5, "Lab rules", "Page", { page_url: "lab-rules" }),
      item(602, 2, "Hand-in 1", "Assignment", { content_id: 11, due_at: "2026-12-20T22:59:00Z", points: 10 }),
      item(607, 6, "Course book", "ExternalUrl", { external_url: "https://book.example/" }),
      item(603, 1, "Reading guide", "Page", { module_id: 502, page_url: "reading-guide", locked: 1 }),
    ],
    pages: [
      row("pages", { url: "reading-guide", page_id: 801, title: "Reading guide", updated_at: "2026-11-01T10:00:00Z",
                     body: '<p>See <a href="/courses/1/files/702">the syllabus</a>.</p>' }),
      row("pages", { url: "start", page_id: 802, title: "Start here", front_page: 1, body: "<h2>Welcome</h2>" }),
      row("pages", { url: "lab-rules", title: "Lab rules", updated_at: "2026-09-05T10:00:00Z", body: "<p>Rules</p>" }),
    ],
    files: [
      row("files", { id: 701, folder_id: 902, folder: "Lectures", name: "Lecture 1.pdf", size: 5,
        content_type: "application/pdf",
                     updated_at: "2026-09-02T08:00:00Z", modified_at: "2026-09-02T08:00:00Z" }),
      row("files", { id: 702, folder_id: 901, name: "Syllabus.pdf", size: 2000 }),
      row("files", { id: 703, folder_id: 902, folder: "Lectures", name: "Exercises.pdf", size: 999,
        updated_at: "2026-10-01T08:00:00Z" }),
    ],
    announcements: [row("announcements", { id: 1001, title: "Welcome", posted_at: "2026-09-01T08:00:00Z",
      author: "Teacher",
                                           excerpt: "Hello class!", message: "<p>Hello <b>class</b>!</p>" })],
    course_info: [row("course_info",
      { syllabus: '<h2>Grading</h2><p>See <a href="/courses/1/quizzes/41">the warm-up</a>.</p>' })],
    quizzes: [
      row("quizzes", { id: 41, title: "Warm-up quiz", description: "<p>Practice on vectors</p>", allowed_attempts: -1,
        question_count: 5,
                       points: 5, results: [{ attempt: 2, score: 4, kept_score: 4, finished_at: "2026-11-02T10:00:00Z",
                                              workflow_state: "complete", time_spent: null }] }),
      row("quizzes", { id: 42, title: "Graded quiz", quiz_type: "assignment", assignment_id: 12, time_limit: 30,
        points: 10, position: 1 }),
    ],
    discussions: [
      row("discussions", {
        id: 61, title: "Questions about vectors", message: "<p>Ask here</p>", author: "Teacher", reply_count: 2,
          unread_count: 1,
        last_reply_at: "2026-11-03T09:00:00Z", view_key: "2|2026-11-03T09:00:00Z",
        view: { participants: [{ id: 5, display_name: "Ada <script>" }, { id: 6, display_name: "Bo" }],
                view: [{ id: 1, user_id: 5, message: "<p>What is a basis?</p>", created_at: "2026-11-02T08:00:00Z",
                         replies: [{ id: 2, user_id: 6, message: "<p>A spanning set, independent.</p>",
                                     created_at: "2026-11-03T09:00:00Z" }] }] } }),
      row("discussions", { id: 62, title: "Post first", message: "<p>Introduce yourself</p>", reply_count: 4, view: "",
        view_key: "4|" }),
    ],
    groups: [
      row("groups", { id: 71, name: "Lab group 3", members_count: 2, mine: 1, members: ["Ada", "Bo"] }),
      row("groups", { id: 72, name: "Project team A", members_count: 1, max_membership: 4,
        join_level: "parent_context_auto_join", joinable: 1 }),
      row("groups", { id: 73, name: "Project team B", members_count: 4, max_membership: 4,
        join_level: "parent_context_auto_join" }),
    ],
    links: [
      row("links", { from_type: "task", from_id: "11", to_type: "page", to_id: "reading-guide" }),
      row("links", { from_type: "task", from_id: "11", to_type: "file", to_id: "701" }),
      row("links", { from_type: "page", from_id: "reading-guide", to_type: "file", to_id: "702" }),
    ],
    notes: [],
  };
}

/** What sync.fetchCourse returns for a course: course 1 is full, the others have one task. A new copy each time. */
export function sampleData(courseId = 1) {
  if (courseId === 1) return firstCourse();
  const id = courseId * 10 + 1;
  return { tasks: [row("tasks", { id, course_id: courseId, name: "Old hand-in", status: "graded", grade: "Pass",
    raw: { id } })], notes: [] };
}

/** An open Cache with the sample courses in it. */
export async function sampleCache(store = new MemoryStore()) {
  await store.open();
  const cache = await Cache.open(store);
  await cache.replaceCourses(sampleCourses());
  await cache.replaceCourseData(1, sampleData(1), SAMPLE_VERSION);
  await cache.replaceCourseData(3, sampleData(3), SAMPLE_VERSION);
  return cache;
}
