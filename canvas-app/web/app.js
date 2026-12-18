"use strict";
// Canvas study app: everything here reads the local cache through the app's own API, so it's instant.
// Canvas HTML (descriptions, pages, announcements) arrives cleaned by the server and is shown only inside
// sandboxed frames (contentFrame), never put into this page directly.

const state = {
  courses: [], tasks: [], announcements: [], updated: [], hidden: { tasks: [], courses: [] },
  material: {}, showDone: false, showHidden: false, onlyDownloaded: false, wasSyncing: false,
  status: null, // the last /api/status answer
};

const TABS = [["tasks", "Tasks"], ["modules", "Modules"], ["pages", "Pages"], ["files", "Files"],
              ["quizzes", "Quizzes"], ["discussions", "Discussions"], ["news", "Announcements"], ["syllabus", "Syllabus"],
              ["groups", "Groups"], ["people", "People"]];
// shown only when the course has some (known once its material has loaded)
const OPTIONAL_TABS = { quizzes: (m) => m.quizzes.length, discussions: (m) => m.discussions.length,
                        syllabus: (m) => m.has_syllabus, groups: (m) => m.groups.length };
const QUIZ_TYPE_TEXT = { assignment: "Graded quiz", practice_quiz: "Practice quiz", graded_survey: "Graded survey",
                         survey: "Survey" };
const ITEM_TEXT = { File: "File", Page: "Page", Assignment: "Assignment", Quiz: "Quiz", Discussion: "Discussion",
                    ExternalUrl: "Link", ExternalTool: "External tool" };
const STATUS_TEXT = {
  todo: "to do", missing: "missing", submitted: "handed in", graded: "graded",
  excused: "excused", offline: "not in Canvas", closed: "closed",
};
const KIND_TEXT = { assignment: "Assignment", quiz: "Quiz", discussion: "Discussion", external: "External tool" };
const HAND_IN_TEXT = {
  online_upload: "file upload", online_text_entry: "text", online_url: "website address", media_recording: "recording",
  online_quiz: "quiz", discussion_topic: "discussion post", external_tool: "external tool", on_paper: "on paper",
  none: "not handed in through Canvas", student_annotation: "annotation",
};
const OPEN = new Set(["todo", "missing"]);

// ---------- small helpers ----------
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : String(c));
  }
  return node;
}

// replaceChildren() doesn't flatten lists or skip nulls the way el() does, so put children in through el()
function fill(node, ...children) {
  node.replaceChildren(...el("div", {}, ...children).childNodes);
}

async function api(path, options = {}) {
  const resp = await fetch(path, options);
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(body.error || `HTTP ${resp.status}`);
  return body;
}

function post(path, body) {
  return api(path, { method: "POST", headers: { "X-Canvas-App": "1", "Content-Type": "application/json" },
                     body: JSON.stringify(body || {}) });
}

function fmtDate(iso) {
  if (!iso) return "";
  return new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function relative(iso) {
  if (!iso) return "";
  const days = (new Date(iso) - Date.now()) / 86400000;
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (Math.abs(days) < 1) return rtf.format(Math.round(days * 24), "hour");
  return rtf.format(Math.round(days), "day");
}

function relativeTime(seconds) {
  const mins = Math.round((Date.now() / 1000 - seconds) / 60);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)} h ago`;
  return `on ${new Date(seconds * 1000).toLocaleDateString([], { day: "numeric", month: "short" })}`;
}

function fmtDay(iso) {
  return iso ? new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "";
}

function fmtSize(bytes) {
  if (bytes === null || bytes === undefined) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0, n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(n < 10 ? 1 : 0) : n} ${units[i]}`;
}

function outLink(url, text) {
  return url ? el("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, text) : text;
}

function num(x) { return Number.isInteger(x) ? String(x) : String(Math.round(x * 100) / 100); }

function main() { return document.getElementById("main"); }

function pageUrl(courseId, url) { return `#/course/${courseId}/page/${encodeURIComponent(url)}`; }

const hiddenTask = (id) => state.hidden.tasks.includes(id);
const hiddenCourse = (id) => state.hidden.courses.includes(id);

// tasks of courses that aren't finished or hidden, without hidden tasks (unless asked)
function currentTasks() {
  const skip = new Set(state.courses.filter((c) => c.finished || hiddenCourse(c.id)).map((c) => c.id));
  return state.tasks.filter((t) => !skip.has(t.course_id) && (state.showHidden || !hiddenTask(t.id)));
}

// the task a module item (assignment, quiz, discussion) belongs to
function taskFor(item) {
  if (item.type === "Assignment") return state.tasks.find((t) => t.id === item.content_id);
  if (item.type === "Quiz") return state.tasks.find((t) => t.quiz_id === item.content_id);
  if (item.type === "Discussion") return state.tasks.find((t) => t.discussion_id === item.content_id);
  return null;
}

// Cleaned Canvas HTML in a sandboxed frame: no scripts can run in it (and the page's security policy also
// forbids them). It shares this page's origin only so this page can size it to its content.
function contentFrame(html, empty) {
  if (!html || !html.trim()) return el("p", { class: "empty" }, empty || "Nothing here.");
  const frame = el("iframe", {
    class: "content", title: "Canvas content",
    sandbox: "allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-top-navigation-by-user-activation",
  });
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/content.css"></head><body>${html}</body></html>`;
  frame.addEventListener("load", () => {
    const doc = frame.contentDocument;
    if (!doc) return;
    const fit = () => { frame.style.height = `${doc.documentElement.scrollHeight + 4}px`; };
    fit();
    new ResizeObserver(fit).observe(doc.body);
  });
  return frame;
}

function button(label, onclick, cls) {
  return el("button", { type: "button", class: cls || null, onclick }, label);
}

// a button that shows "working" while its promise runs, and an error next to it if it fails
function action(label, run, cls) {
  const msg = el("span", { class: "error action-msg" });
  const b = button(label, async () => {
    b.disabled = true;
    msg.textContent = "";
    const old = b.textContent;
    b.textContent = "Working…";
    try {
      await run();
    } catch (e) {
      msg.textContent = e.message;
    } finally {
      b.disabled = false;
      b.textContent = old;
    }
  }, cls);
  return el("span", { class: "action" }, b, msg);
}

async function setHidden(kind, id, hide) {
  state.hidden = await post("/api/hide", { kind, id, hidden: hide });
  route();
}

// ---------- sidebar ----------
function renderCourses(activeId) {
  const nav = document.getElementById("courses");
  const link = (c) => el("a", { href: `#/course/${c.id}`, class: c.id === activeId ? "active" : null,
                                title: c.error ? `Last sync failed: ${c.error}` : c.name },
    el("span", {}, c.name, c.error ? el("span", { class: "error" }, " ⚠") : null),
    el("span", { class: "count" }, c.open_count || ""));
  const current = state.courses.filter((c) => !c.finished && !hiddenCourse(c.id));
  const finished = state.courses.filter((c) => c.finished && !hiddenCourse(c.id));
  const hidden = state.courses.filter((c) => hiddenCourse(c.id));
  const fold = (title, list) => list.length
    ? el("details", { open: list.some((c) => c.id === activeId) }, el("summary", {}, el("h2", {}, `${title} (${list.length})`)), list.map(link))
    : null;
  fill(nav,
    el("a", { href: "#/", class: activeId === null ? "active" : null }, el("span", {}, "Upcoming"),
       el("span", { class: "count" }, currentTasks().filter((t) => OPEN.has(t.status)).length || "")),
    el("a", { href: "#/grades", class: activeId === "grades" ? "active" : null }, el("span", {}, "Grades")),
    el("h2", {}, "Courses"),
    current.length ? current.map(link) : el("p", { class: "empty" }, "No courses yet."),
    fold("Finished", finished),
    fold("Hidden", hidden),
  );
}

// ---------- tasks ----------
function taskCard(t, withCourse) {
  const overdue = OPEN.has(t.status) && t.due_at && new Date(t.due_at) < Date.now();
  let result = null;
  if (t.status === "graded") {
    result = t.score !== null && t.points ? `${num(t.score)} / ${num(t.points)}` : (t.grade ?? "");
  } else if (t.points) {
    result = `${num(t.points)} pts`;
  }
  return el("div", { class: `task${hiddenTask(t.id) ? " is-hidden" : ""}` },
    el("div", {},
      el("div", { class: "name" }, el("a", { href: `#/task/${t.id}` }, t.name)),
      el("div", { class: "meta" },
        el("span", {}, KIND_TEXT[t.kind] || t.kind),
        withCourse ? el("span", {}, t.course_code || t.course_name) : null,
        t.due_at ? el("span", { class: overdue ? "overdue" : null, title: t.due_at },
                      `due ${fmtDate(t.due_at)} (${relative(t.due_at)})`) : el("span", {}, "no due date"),
        t.locked ? el("span", {}, "locked") : null,
        t.late ? el("span", { class: "overdue" }, "late") : null,
        hiddenTask(t.id) ? el("span", {}, "hidden") : null)),
    el("div", { class: "right" },
      el("span", { class: `badge s-${t.status}` }, STATUS_TEXT[t.status] || t.status),
      result ? el("div", { class: "muted" }, result) : null));
}

function group(title, tasks, withCourse) {
  if (!tasks.length) return null;
  return el("section", {}, el("h2", {}, `${title} (${tasks.length})`), tasks.map((t) => taskCard(t, withCourse)));
}

function toggle(label, key) {
  return el("label", {},
    el("input", { type: "checkbox", checked: state[key], onchange: (e) => { state[key] = e.target.checked; route(); } }),
    ` ${label}`);
}

function updatedSection() {
  const files = state.updated.filter((f) => !hiddenCourse(f.course_id));
  if (!files.length) return null;
  return el("section", {}, el("h2", {}, `Updated in Canvas since you downloaded them (${files.length})`),
    el("ul", { class: "items" }, files.map((f) => el("li", {},
      el("span", { class: "kind" }, f.course_code || f.course_name),
      el("a", { href: `#/file/${f.id}` }, f.name),
      el("span", { class: "badge s-updated" }, "updated")))));
}

function renderUpcoming() {
  const now = Date.now(), week = now + 7 * 86400000;
  const tasks = currentTasks();
  const open = tasks.filter((t) => OPEN.has(t.status));
  const overdue = open.filter((t) => t.due_at && new Date(t.due_at) < now);
  const thisWeek = open.filter((t) => t.due_at && new Date(t.due_at) >= now && new Date(t.due_at) < week);
  const later = open.filter((t) => t.due_at && new Date(t.due_at) >= week);
  const undated = open.filter((t) => !t.due_at);
  const done = state.showDone ? tasks.filter((t) => !OPEN.has(t.status))
    .sort((a, b) => (b.due_at || "").localeCompare(a.due_at || "")) : [];
  const anns = state.announcements.filter((a) => !hiddenCourse(a.course_id));
  const sections = [
    updatedSection(),
    group("Overdue or missing", overdue, true),
    group("Next 7 days", thisWeek, true),
    group("Later", later, true),
    group("No due date", undated, true),
    group("Done", done, true),
    anns.length ? el("section", {}, el("h2", {}, "Announcements, last 14 days"),
                     anns.map((a) => announcementCard(a, true))) : null,
  ].filter(Boolean);
  const hiddenCount = state.hidden.tasks.length;
  fill(main(),
    el("h1", {}, "Upcoming"),
    el("div", { class: "toolbar" }, toggle("Show handed in and graded", "showDone"),
       hiddenCount ? toggle(`Show hidden tasks (${hiddenCount})`, "showHidden") : null),
    sections.length ? sections : el("p", { class: "empty" },
      firstSync() ? "Fetching your courses from Canvas for the first time. They show up here as they arrive…"
        : state.courses.length ? "Nothing to do right now." : "No data yet: press Sync."));
}

function rubricTable(rubric, assessment) {
  if (!rubric.length) return null;
  return el("section", {}, el("h2", {}, "Rubric"),
    el("table", { class: "rubric" },
      el("thead", {}, el("tr", {}, el("th", {}, "Criterion"), el("th", {}, "Ratings"), el("th", { class: "num" }, "Points"))),
      el("tbody", {}, rubric.map((c) => {
        const mine = assessment[c.id] || {};
        return el("tr", {},
          el("td", {}, el("div", { class: "name" }, c.description), c.long_description ? el("div", { class: "muted" }, c.long_description) : null,
             mine.comments ? el("div", { class: "comment" }, `Comment: ${mine.comments}`) : null),
          el("td", {}, el("div", { class: "ratings" }, c.ratings.map((r) => el("div", { class: `rating${mine.rating_id && mine.rating_id === r.id ? " chosen" : ""}`, title: r.long_description || "" },
            el("span", {}, r.description), el("span", { class: "muted" }, ` ${num(r.points ?? 0)}`))))),
          el("td", { class: "num" }, mine.points !== undefined && mine.points !== null ? `${num(mine.points)} / ${num(c.points ?? 0)}` : num(c.points ?? 0)));
      }))));
}

function yourWork(t) {
  const s = t.submission;
  const result = t.status === "graded" ? (s.score !== null && t.points ? `${num(s.score)} / ${num(t.points)}` : s.grade) : null;
  const facts = [
    el("span", { class: `badge s-${t.status}` }, STATUS_TEXT[t.status] || t.status),
    s.submitted_at ? el("span", {}, `handed in ${fmtDate(s.submitted_at)}`) : null,
    s.attempt > 1 ? el("span", {}, `attempt ${s.attempt}`) : null,
    s.late ? el("span", { class: "overdue" }, "late") : null,
    result ? el("span", { class: "result" }, `Result: ${result}`) : null,
  ];
  return el("section", {}, el("h2", {}, "Your work"),
    el("div", { class: "facts" }, facts),
    s.files.length ? el("ul", { class: "plain" }, s.files.map((f) => el("li", {}, `📎 ${f.name}`, f.size ? el("span", { class: "muted" }, ` · ${fmtSize(f.size)}`) : null))) : null,
    s.url ? el("p", {}, "Website: ", outLink(s.url, s.url)) : null,
    s.body ? contentFrame(s.body) : null,
    s.canvas_url && (s.files.length || s.comments.length) ? el("p", {}, outLink(s.canvas_url, "Open your submission in Canvas")) : null,
    s.comments.length ? el("div", { class: "comments" }, el("h3", {}, "Comments"), s.comments.map((c) => el("div", { class: "comment-card" },
      el("div", { class: "meta" }, el("b", {}, c.author || ""), ` · ${fmtDate(c.created_at)}`),
      el("div", { class: "comment-text" }, c.comment),
      c.files.length ? el("div", { class: "muted" }, c.files.map((n) => `📎 ${n}`).join("  ")) : null))) : null);
}

function materialRow(c, courseId) {
  const href = c.type === "file" ? `#/file/${c.id}` : pageUrl(courseId, c.url);
  return el("li", {},
    el("div", {}, el("span", { class: "kind" }, c.type === "file" ? "File" : "Page"),
      el("a", { href }, c.name),
      c.locked ? el("span", { class: "muted" }, " · locked") : null,
      c.downloaded ? el("span", { class: "muted" }, " · downloaded") : null),
    c.ai_reason ? el("div", { class: "why ai-why" }, `AI: ${c.ai_reason}`) : null,
    el("div", { class: "why" }, c.reasons.join(" · ")));
}

function materialPanel(t, ranked) {
  const m = ranked ? ranked.material : t.material;
  const panel = el("aside", { class: "material" });
  const rerender = (r) => panel.replaceWith(materialPanel(t, r));
  const rankWithAgreement = async (fresh) => {
    const resp = await fetch("/api/rank", { method: "POST", headers: { "X-Canvas-App": "1", "Content-Type": "application/json" },
                                            body: JSON.stringify({ task_id: t.id, fresh }) });
    const body = await resp.json().catch(() => ({}));
    if (body.needs_agreement) {
      if (!confirm(`${body.note}\n\nRank this task's material with AI?`)) return;
      rerender(await post("/api/rank", { task_id: t.id, fresh, agree: true }));
      return;
    }
    if (!resp.ok) throw new Error(body.error || `HTTP ${resp.status}`);
    rerender(body);
  };
  let aiBar = null;
  if (ranked) {
    aiBar = el("div", { class: "ai-bar" },
      el("span", { class: "muted" }, `Ranked by ${ranked.model}${ranked.cached ? " (saved answer)" : ` in ${ranked.seconds} s`}. `),
      button("Rules' order", () => rerender(null), "link"),
      action("Ask again", () => rankWithAgreement(true), "link"));
  } else if (t.ai_ready && (t.material.main.length || t.material.maybe.length)) {
    aiBar = el("div", { class: "ai-bar" }, action("Rank with AI", () => rankWithAgreement(false)));
  }
  fill(panel,
    el("h2", {}, "Material for this task"),
    aiBar,
    m.main.length ? el("ul", { class: "items" }, m.main.map((c) => materialRow(c, t.course_id)))
                  : el("p", { class: "empty" }, ranked ? "The AI didn't find anything that clearly belongs to this task." : "Nothing found that clearly belongs to this task."),
    m.maybe.length ? el("details", { open: ranked && !m.main.length ? "" : null }, el("summary", {}, `Maybe related (${m.maybe.length})`),
                        el("ul", { class: "items" }, m.maybe.map((c) => materialRow(c, t.course_id)))) : null);
  return panel;
}

async function renderTask(id) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let t;
  try {
    t = await api(`/api/task?id=${id}`);
  } catch (e) {
    fill(main(), el("p", { class: "error" }, e.message));
    return;
  }
  if (location.hash !== `#/task/${id}`) return;
  renderCourses(t.course_id);
  const overdue = OPEN.has(t.status) && t.due_at && new Date(t.due_at) < Date.now();
  const handIn = t.hand_in.map((h) => HAND_IN_TEXT[h] || h.replace(/_/g, " ")).join(", ");
  fill(main(),
    el("div", { class: "crumbs" }, el("a", { href: `#/course/${t.course_id}` }, t.course_name)),
    el("h1", {}, t.name),
    el("div", { class: "facts" },
      el("span", {}, KIND_TEXT[t.kind] || t.kind),
      t.due_at ? el("span", { class: overdue ? "overdue" : null }, `Due ${fmtDate(t.due_at)} (${relative(t.due_at)})`) : el("span", {}, "No due date"),
      t.points ? el("span", {}, `${num(t.points)} points`) : null,
      handIn ? el("span", {}, `Hand in: ${handIn}`) : null,
      t.allowed_attempts && t.allowed_attempts > 0 ? el("span", {}, `${t.allowed_attempts} attempt${t.allowed_attempts > 1 ? "s" : ""}`) : null,
      t.unlock_at && new Date(t.unlock_at) > Date.now() ? el("span", {}, `Opens ${fmtDate(t.unlock_at)}`) : null,
      t.lock_at ? el("span", {}, `Closes ${fmtDate(t.lock_at)}`) : null),
    t.locked && t.lock_explanation ? el("p", { class: "note" }, t.lock_explanation) : null,
    el("div", { class: "toolbar" },
      outLink(t.html_url, "Open in Canvas"),
      button(t.hidden ? "Show this task again" : "Hide this task", () => setHidden("task", t.id, !t.hidden))),
    el("div", { class: "task-layout" },
      el("div", { class: "task-main" },
        t.quiz ? el("section", {}, el("h2", {}, "Quiz"),
          el("div", { class: "facts" }, quizFacts(t.quiz)), quizResults(t.quiz)) : null,
        t.discussion_view ? el("p", {}, el("a", { href: `#/discussion/${t.discussion_view}` }, "Read the discussion and its replies →")) : null,
        el("section", {}, el("h2", {}, "Description"), contentFrame(t.description, "This task has no description.")),
        rubricTable(t.rubric, t.submission.rubric),
        yourWork(t)),
      materialPanel(t)));
}

// ---------- course ----------
function announcementCard(a, withCourse) {
  const full = el("div", { class: "full" });
  let open = false;
  const toggleFull = async (e) => {
    open = !open;
    e.target.textContent = open ? "Show less" : "Read all";
    if (!open) { full.replaceChildren(); return; }
    try {
      const body = await api(`/api/announcement?id=${a.id}`);
      if (open) full.replaceChildren(contentFrame(body.html));
    } catch (err) {
      full.replaceChildren(el("p", { class: "error" }, err.message));
    }
  };
  return el("div", { class: "task announcement" },
    el("div", {},
      el("div", { class: "name" }, a.title),
      el("div", { class: "meta" },
        withCourse ? el("span", {}, a.course_code || a.course_name) : null,
        el("span", { title: a.posted_at || "" }, a.posted_at ? `${fmtDate(a.posted_at)} (${relative(a.posted_at)})` : ""),
        a.author ? el("span", {}, a.author) : null,
        el("a", { href: "#", onclick: (e) => { e.preventDefault(); toggleFull(e); } }, "Read all"),
        outLink(a.html_url, "Canvas")),
      a.excerpt ? el("div", { class: "excerpt" }, a.excerpt) : null,
      full));
}

function renderTasksTab(tasks) {
  const visible = tasks.filter((t) => state.showHidden || !hiddenTask(t.id));
  const open = visible.filter((t) => OPEN.has(t.status));
  const done = visible.filter((t) => !OPEN.has(t.status));
  return [group("To do", open, false),
          group("Handed in, graded or not in Canvas", done, false),
          tasks.length ? null : el("p", { class: "empty" }, "No graded tasks in this course.")];
}

function itemLink(it, courseId) {
  if (it.type === "File" && it.content_id) return el("a", { href: `#/file/${it.content_id}` }, it.title);
  if (it.type === "Page" && it.page_url) return el("a", { href: pageUrl(courseId, it.page_url) }, it.title);
  const task = taskFor(it);
  if (task) return el("a", { href: `#/task/${task.id}` }, it.title);
  return outLink(it.type === "ExternalUrl" ? it.external_url : it.html_url, it.title);
}

function renderModulesTab(m, course) {
  if (!m.modules.length) return el("p", { class: "empty" }, "No modules in this course.");
  const files = new Map(m.files.map((f) => [f.id, f]));
  return m.modules.map((mod) => el("section", { class: "module" },
    el("h2", {}, mod.name, mod.unlock_at && new Date(mod.unlock_at) > Date.now()
      ? el("span", { class: "muted" }, ` · opens ${fmtDay(mod.unlock_at)}`) : null),
    mod.items.length ? el("ul", { class: "items" }, mod.items.map((it) => {
      const f = it.type === "File" ? files.get(it.content_id) : null;
      return it.type === "SubHeader"
        ? el("li", { class: "subheader", style: `padding-left:${0.9 + it.indent * 1.2}rem` }, it.title)
        : el("li", { style: `padding-left:${0.9 + it.indent * 1.2}rem` },
            el("span", { class: "kind" }, ITEM_TEXT[it.type] || it.type),
            itemLink(it, course.id),
            it.due_at ? el("span", { class: "muted" }, ` · due ${fmtDate(it.due_at)}`) : null,
            it.locked ? el("span", { class: "muted" }, " · locked") : null,
            f && f.updated ? el("span", { class: "badge s-updated" }, "updated") : f && f.downloaded ? el("span", { class: "muted" }, " · downloaded") : null);
    })) : el("p", { class: "empty" }, "Empty module.")));
}

function renderPagesTab(m, course) {
  if (!m.pages.length) return el("p", { class: "empty" }, "No pages in this course.");
  return el("ul", { class: "items" }, m.pages.map((p) => el("li", {},
    el("a", { href: pageUrl(course.id, p.url) }, p.title),
    p.front_page ? el("span", { class: "muted" }, " · front page") : null,
    p.updated_at ? el("span", { class: "muted" }, ` · updated ${fmtDay(p.updated_at)}`) : null,
    p.locked ? el("span", { class: "muted" }, " · locked") : null)));
}

function renderFilesTab(m, course) {
  if (!m.files.length) return el("p", { class: "empty" }, "No files in this course.");
  const onlyDownloaded = state.onlyDownloaded;
  const files = onlyDownloaded ? m.files.filter((f) => f.downloaded) : m.files;
  const byFolder = new Map();
  for (const f of files) {
    const key = f.folder || "";
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(f);
  }
  const count = m.files.filter((f) => f.downloaded).length;
  return [
    el("div", { class: "toolbar" }, toggle(`Only downloaded (${count})`, "onlyDownloaded")),
    files.length ? null : el("p", { class: "empty" }, "No downloaded files in this course yet."),
    [...byFolder].map(([folder, list]) => el("section", {},
      el("h2", {}, folder || "Top folder", el("span", { class: "muted" }, ` (${list.length})`)),
      el("table", { class: "files" }, el("tbody", {}, list.map((f) => el("tr", { class: f.locked ? "muted" : null },
        el("td", {}, el("a", { href: `#/file/${f.id}` }, f.name), f.locked ? " (locked)" : "",
           f.updated ? el("span", { class: "badge s-updated" }, "updated") : null),
        el("td", { class: "num" }, f.downloaded ? "downloaded" : ""),
        el("td", { class: "num" }, fmtSize(f.size)),
        el("td", { class: "num", title: f.updated_at || "" }, fmtDay(f.modified_at || f.updated_at)))))))),
  ];
}

function quizLink(q) {
  return q.assignment_id && state.tasks.some((t) => t.id === q.assignment_id) ? `#/task/${q.assignment_id}` : `#/quiz/${q.id}`;
}

function bestResult(q) {
  const scores = q.results.map((r) => r.kept_score ?? r.score).filter((x) => x !== null && x !== undefined);
  if (!scores.length) return null;
  return `${num(Math.max(...scores))}${q.points ? ` / ${num(q.points)}` : ""}`;
}

function quizFacts(q) {
  return [
    el("span", {}, QUIZ_TYPE_TEXT[q.quiz_type] || "Quiz"),
    q.question_count ? el("span", {}, `${q.question_count} question${q.question_count > 1 ? "s" : ""}`) : null,
    q.time_limit ? el("span", {}, `${q.time_limit} min`) : null,
    q.allowed_attempts === -1 ? el("span", {}, "unlimited attempts")
      : q.allowed_attempts > 0 ? el("span", {}, `${q.allowed_attempts} attempt${q.allowed_attempts > 1 ? "s" : ""}`) : null,
    q.due_at ? el("span", {}, `due ${fmtDate(q.due_at)}`) : null,
    q.locked ? el("span", {}, "locked") : null,
  ];
}

function renderQuizzesTab(m) {
  if (!m.quizzes.length) return el("p", { class: "empty" }, "No quizzes in this course.");
  return el("div", {}, m.quizzes.map((q) => el("div", { class: "task" },
    el("div", {},
      el("div", { class: "name" }, el("a", { href: quizLink(q) }, q.title)),
      el("div", { class: "meta" }, quizFacts(q))),
    el("div", { class: "right" }, bestResult(q) ? el("div", {}, bestResult(q))
      : q.results.length ? el("div", { class: "muted" }, "done") : el("div", { class: "muted" }, "not tried")))));
}

function quizResults(q) {
  if (!q.results.length) return el("p", { class: "empty" }, "You haven't taken this quiz (as of the last sync).");
  return el("table", { class: "grades-table" },
    el("thead", {}, el("tr", {}, el("th", {}, "Attempt"), el("th", {}, "Finished"), el("th", { class: "num" }, "Score"))),
    el("tbody", {}, q.results.map((r) => el("tr", {},
      el("td", {}, r.attempt ?? "–"),
      el("td", { class: "muted" }, r.finished_at ? fmtDate(r.finished_at) : r.workflow_state === "untaken" ? "not finished" : "–"),
      el("td", { class: "num" }, r.score !== null && r.score !== undefined
        ? `${num(r.score)}${q.points ? ` / ${num(q.points)}` : ""}` : "–")))));
}

async function renderQuiz(id) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let q;
  try { q = await api(`/api/quiz?id=${id}`); } catch (e) { fill(main(), el("p", { class: "error" }, e.message)); return; }
  if (location.hash !== `#/quiz/${id}`) return;
  renderCourses(q.course_id);
  fill(main(),
    el("div", { class: "crumbs" }, el("a", { href: `#/course/${q.course_id}/quizzes` }, q.course_name)),
    el("h1", {}, q.title),
    el("div", { class: "facts" }, quizFacts(q), q.points ? el("span", {}, `${num(q.points)} points`) : null),
    el("div", { class: "toolbar" }, outLink(q.html_url, "Take it in Canvas"),
       q.task_id ? el("a", { href: `#/task/${q.task_id}` }, "Open as a task") : null),
    el("section", {}, el("h2", {}, "Your results"), quizResults(q)),
    el("section", {}, el("h2", {}, "Instructions"), contentFrame(q.description, "This quiz has no instructions.")));
}

function renderDiscussionsTab(m) {
  if (!m.discussions.length) return el("p", { class: "empty" }, "No discussions in this course.");
  return el("div", {}, m.discussions.map((d) => el("div", { class: "task" },
    el("div", {},
      el("div", { class: "name" }, el("a", { href: `#/discussion/${d.id}` }, d.title)),
      el("div", { class: "meta" },
        d.pinned ? el("span", {}, "pinned") : null,
        d.author ? el("span", {}, d.author) : null,
        el("span", {}, `${d.reply_count} repl${d.reply_count === 1 ? "y" : "ies"}`),
        d.last_reply_at ? el("span", {}, `last ${fmtDay(d.last_reply_at)}`) : d.posted_at ? el("span", {}, fmtDay(d.posted_at)) : null,
        d.assignment_id ? el("span", {}, "graded") : null)),
    el("div", { class: "right" }, d.unread_count ? el("span", { class: "badge" }, `${d.unread_count} unread`) : null))));
}

async function renderDiscussion(id) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let d;
  try { d = await api(`/api/discussion?id=${id}`); } catch (e) { fill(main(), el("p", { class: "error" }, e.message)); return; }
  if (location.hash !== `#/discussion/${id}`) return;
  renderCourses(d.course_id);
  fill(main(),
    el("div", { class: "crumbs" }, el("a", { href: `#/course/${d.course_id}/discussions` }, d.course_name)),
    el("h1", {}, d.title),
    el("div", { class: "facts" },
      d.author ? el("span", {}, d.author) : null,
      d.posted_at ? el("span", {}, fmtDate(d.posted_at)) : null,
      el("span", {}, `${d.reply_count} repl${d.reply_count === 1 ? "y" : "ies"}`)),
    el("div", { class: "toolbar" }, outLink(d.html_url, "Reply in Canvas"),
       d.task_id ? el("a", { href: `#/task/${d.task_id}` }, "Open as a task") : null),
    contentFrame(d.message, "No prompt."),
    el("section", {}, el("h2", {}, "Replies"),
      d.thread_hidden ? el("p", { class: "note" }, "Canvas shows the replies only after you've posted yourself. Reply in Canvas, then sync.")
        : contentFrame(d.thread, "No replies yet.")));
}

function groupCard(g, courseId) {
  const size = `${g.members_count}${g.max_membership ? ` of ${g.max_membership}` : ""} member${g.members_count === 1 ? "" : "s"}`;
  const change = async (act) => {
    const verb = act === "join" ? "Join" : "Leave";
    if (!confirm(`${verb} “${g.name}” in Canvas?\n\nThis changes your group membership in Canvas itself, and the teachers and the group can see it.`)) return;
    await post("/api/group", { group_id: g.id, action: act, confirm: true });
    delete state.material[courseId];
    route();
  };
  return el("div", { class: "task" },
    el("div", {},
      el("div", { class: "name" }, g.name, g.mine ? el("span", { class: "badge s-graded" }, "your group") : null),
      el("div", { class: "meta" }, el("span", {}, size),
        g.join_level === "invitation_only" && !g.mine ? el("span", {}, "teachers choose the members") : null),
      g.mine && g.members.length ? el("div", { class: "members muted" }, g.members.join(", ")) : null),
    el("div", { class: "right" },
      g.mine && g.join_level !== "invitation_only" ? action("Leave…", () => change("leave")) : null,
      g.joinable ? action("Join…", () => change("join"), "primary") : null));
}

function renderGroupsTab(m, course) {
  if (!m.groups.length) return el("p", { class: "empty" }, "No groups in this course.");
  const mine = m.groups.filter((g) => g.mine);
  const others = m.groups.filter((g) => !g.mine);
  return el("div", {},
    el("p", { class: "muted" }, "Joining and leaving groups is the only thing the app changes in Canvas. It asks you first."),
    mine.length ? el("section", {}, el("h2", {}, "Your groups"), mine.map((g) => groupCard(g, course.id))) : null,
    others.length ? el("section", {}, el("h2", {}, mine.length ? "Other groups" : "Groups"), others.map((g) => groupCard(g, course.id))) : null);
}

async function renderPeopleTab(id) {
  const want = location.hash;
  const r = await api(`/api/people?course_id=${id}`);
  if (location.hash !== want) return;
  const box = el("div", {});
  const fetchButton = action(r.fetched_at ? "Fetch again" : "Fetch the people list", async () => {
    await post("/api/people/fetch", { course_id: id });
    if (location.hash === want) renderPeopleTab(id);
  }, r.fetched_at ? null : "primary");
  const filter = el("input", { type: "search", class: "people-filter", placeholder: "Filter by name or role",
                               "aria-label": "Filter people" });
  const order = { Teacher: 0, TA: 1, "Course designer": 2 };
  const people = [...r.people].sort((a, b) => Math.min(...a.roles.map((x) => order[x] ?? 9)) - Math.min(...b.roles.map((x) => order[x] ?? 9)));
  const list = el("ul", { class: "people" });
  const show = () => {
    const q = filter.value.trim().toLowerCase();
    const hits = people.filter((p) => !q || p.name.toLowerCase().includes(q) || p.roles.join(" ").toLowerCase().includes(q));
    fill(list, hits.slice(0, 500).map((p) => el("li", {}, el("span", {}, p.name),
      el("span", { class: "muted" }, p.roles.filter((x) => x !== "Student").join(", ")))),
      hits.length > 500 ? el("li", { class: "muted" }, `… and ${hits.length - 500} more: filter to narrow it down`) : null);
  };
  filter.addEventListener("input", show);
  show();
  fill(box,
    r.fetched_at
      ? el("p", { class: "muted" }, `${r.people.length} people, fetched ${relativeTime(r.fetched_at)}. `, fetchButton)
      : el("p", {}, "The people list isn't fetched with every sync, because long lists take a while (up to half a minute). ", fetchButton),
    r.people.length ? filter : null, r.people.length ? list : null);
  const old = main().querySelector(".people-box");
  if (old) old.replaceWith(el("div", { class: "people-box" }, box));
  else { main().lastChild?.remove(); main().append(el("div", { class: "people-box" }, box)); }
}

function renderNewsTab(m) {
  if (!m.announcements.length) return el("p", { class: "empty" }, "No announcements in this course.");
  return m.announcements.map((a) => announcementCard(a, false));
}

async function courseMaterial(id) {
  if (!state.material[id]) state.material[id] = await api(`/api/material?course_id=${id}`);
  return state.material[id];
}

function courseTabs(id, tab) {
  const m = state.material[id];
  const shown = TABS.filter(([key]) => key === tab || !OPTIONAL_TABS[key] || (m && OPTIONAL_TABS[key](m)));
  return el("div", { class: "tabs" }, shown.map(([key, label]) =>
    el("a", { href: `#/course/${id}/${key}`, class: key === tab ? "active" : null }, label)));
}

async function renderCourse(id, tab) {
  const course = state.courses.find((c) => c.id === id);
  if (!course) {
    fill(main(), el("p", { class: "empty" }, "Course not found."));
    return;
  }
  const hidden = hiddenCourse(id);
  const head = [
    el("h1", {}, course.name),
    el("div", { class: "toolbar muted" },
      course.term ? el("span", {}, course.term) : null,
      outLink(course.html_url, "Open in Canvas"),
      button(hidden ? "Show this course again" : "Hide this course", () => setHidden("course", id, !hidden)),
      course.synced_at ? el("span", { title: new Date(course.synced_at * 1000).toLocaleString() },
                            `Synced ${relativeTime(course.synced_at)}`) : el("span", {}, "Not synced yet"),
      course.error ? el("span", { class: "error" }, `Last sync failed: ${course.error}`) : null),
    courseTabs(id, tab),
  ];
  if (tab === "tasks") {
    fill(main(), head, renderTasksTab(state.tasks.filter((t) => t.course_id === id)));
    if (!state.material[id]) { // learn which optional tabs this course has, then show them
      const want = location.hash;
      courseMaterial(id).then(() => {
        if (location.hash === want) main().querySelector(".tabs")?.replaceWith(courseTabs(id, tab));
      }).catch(() => {});
    }
    return;
  }
  if (tab === "people") {
    await courseMaterial(id).catch(() => {});
    fill(main(), head.slice(0, -1), courseTabs(id, tab), el("p", { class: "muted" }, "Loading…"));
    renderPeopleTab(id);
    return;
  }
  if (tab === "syllabus") {
    fill(main(), head, el("p", { class: "muted" }, "Loading…"));
    const want = location.hash;
    const r = await api(`/api/syllabus?course_id=${id}`);
    if (location.hash !== want) return;
    await courseMaterial(id).catch(() => {});
    fill(main(), head.slice(0, -1), courseTabs(id, tab), contentFrame(r.html, "This course has no syllabus in Canvas."));
    return;
  }
  const want = location.hash;
  if (!state.material[id]) fill(main(), head, el("p", { class: "muted" }, "Loading…"));
  let m;
  try {
    m = await courseMaterial(id);
  } catch (e) {
    fill(main(), head, el("p", { class: "error" }, `Could not load: ${e.message}`));
    return;
  }
  if (location.hash !== want) return; // the user moved on meanwhile
  const notes = (course.notes || []).filter((n) => (tab === "files" && n.includes("Files")) ||
                                                   (tab === "pages" && n.includes("Pages")));
  const body = { modules: renderModulesTab, pages: renderPagesTab, files: renderFilesTab, news: renderNewsTab,
                 quizzes: renderQuizzesTab, discussions: renderDiscussionsTab, groups: renderGroupsTab }[tab](m, course);
  fill(main(), head.slice(0, -1), courseTabs(id, tab), notes.map((n) => el("p", { class: "note" }, n)), body);
}

async function renderPage(courseId, url) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let p;
  try {
    p = await api(`/api/page?course_id=${courseId}&url=${encodeURIComponent(url)}`);
  } catch (e) {
    fill(main(), el("p", { class: "error" }, e.message));
    return;
  }
  fill(main(),
    el("div", { class: "crumbs" }, el("a", { href: `#/course/${courseId}/pages` }, p.course_name)),
    el("h1", {}, p.title),
    el("div", { class: "toolbar muted" },
      p.updated_at ? el("span", {}, `Updated ${fmtDay(p.updated_at)}`) : null,
      outLink(p.html_url, "Open in Canvas")),
    p.locked ? el("p", { class: "note" }, "This page is locked in Canvas.") : null,
    p.fetched ? contentFrame(p.html, "This page is empty.") : el("p", { class: "empty" }, "This page's text isn't synced yet. Press Sync."));
}

// ---------- files ----------
async function renderFile(id) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let f;
  try {
    f = await api(`/api/file?id=${id}`);
  } catch (e) {
    fill(main(), el("p", { class: "error" }, e.message));
    return;
  }
  if (location.hash !== `#/file/${id}`) return;
  if (f.course_id) renderCourses(f.course_id);
  const dl = f.download;
  const fetchIt = async () => {
    await post("/api/download", { file_id: id });
    delete state.material[f.course_id];
    state.updated = (await api("/api/updated")).files;
    renderFile(id);
  };
  let actions;
  if (f.locked && !dl) {
    actions = [el("span", { class: "muted" }, "Locked in Canvas: it can't be downloaded yet.")];
  } else if (!dl || !dl.present) {
    actions = [action(dl ? "Download again" : "Download", fetchIt, "primary")];
  } else if (f.updated) {
    actions = [action("Get the new version", fetchIt, "primary"),
               el("span", { class: "muted" }, "Your copy stays: it's kept next to the new one.")];
  } else {
    actions = [];
  }
  if (dl && dl.present) {
    actions.push(action("Show in folder", () => post("/api/reveal", { file_id: id })));
    actions.push(el("a", { href: `/files/${id}/view`, download: f.name }, "Save a copy"));
  }
  if (f.canvas_url) actions.push(outLink(f.canvas_url, "Open in Canvas"));
  fill(main(),
    f.course_name ? el("div", { class: "crumbs" }, el("a", { href: `#/course/${f.course_id}/files` }, f.course_name),
                       f.folder ? ` / ${f.folder}` : "") : null,
    el("h1", {}, f.name, f.updated ? el("span", { class: "badge s-updated" }, "updated in Canvas") : null),
    el("div", { class: "facts" },
      f.size !== null ? el("span", {}, fmtSize(f.size)) : null,
      f.modified_at || f.updated_at ? el("span", {}, `Changed ${fmtDay(f.modified_at || f.updated_at)}`) : null,
      dl ? el("span", {}, `Downloaded ${fmtDay(new Date(dl.fetched_at * 1000).toISOString())}`) : null,
      dl && dl.old_copies ? el("span", {}, `${dl.old_copies} older cop${dl.old_copies > 1 ? "ies" : "y"} kept`) : null),
    el("div", { class: "toolbar" }, actions),
    dl && dl.present ? await filePreview(id, dl.kind) : el("p", { class: "empty" }, dl ? "The downloaded copy is missing from the data folder." : "Download the file to read it here."));
}

async function filePreview(id, kind) {
  const src = `/files/${id}/view`;
  if (kind === "pdf") return el("iframe", { class: "pdf", src, title: "PDF" });
  if (kind === "image") return el("img", { class: "preview", src, alt: "" });
  if (kind === "text") {
    try {
      const resp = await fetch(src);
      return el("pre", { class: "text-file" }, await resp.text());
    } catch (e) {
      return el("p", { class: "error" }, e.message);
    }
  }
  if (kind === "office") {
    try {
      const r = await api(`/api/file/render?id=${id}`);
      return contentFrame(r.html, "This file is empty.");
    } catch (e) {
      return el("p", { class: "error" }, e.message);
    }
  }
  if (kind === "zip") return zipPreview(id);
  return el("p", { class: "empty" }, "The app can't show this kind of file. Use “Show in folder” to open it with your computer's app.");
}

async function zipPreview(id) {
  let r;
  try { r = await api(`/api/file/zip?id=${id}`); } catch (e) { return el("p", { class: "error" }, e.message); }
  const viewer = el("div", { class: "zip-view" });
  const open = async (entry) => {
    fill(viewer, el("h3", {}, entry.name.split("/").pop()), el("p", { class: "muted" }, "Loading…"));
    const src = `/files/${id}/zip/${entry.index}`;
    let body;
    if (entry.kind === "pdf") body = el("iframe", { class: "pdf", src, title: entry.name });
    else if (entry.kind === "image") body = el("img", { class: "preview", src, alt: "" });
    else if (entry.kind === "text") body = el("pre", { class: "text-file" }, await (await fetch(src)).text());
    else if (entry.kind === "office") {
      try { body = contentFrame((await api(`/api/file/render?id=${id}&entry=${entry.index}`)).html, "Empty."); }
      catch (e) { body = el("p", { class: "error" }, e.message); }
    }
    fill(viewer, el("h3", {}, entry.name.split("/").pop()), body);
    viewer.scrollIntoView({ block: "start" });
  };
  return el("div", {},
    el("p", { class: "muted" }, `${r.entries.length} file${r.entries.length === 1 ? "" : "s"} in this zip:`),
    el("ul", { class: "items zip-list" }, r.entries.map((e) => el("li", {},
      ["pdf", "image", "text", "office"].includes(e.kind)
        ? el("a", { href: "#", onclick: (ev) => { ev.preventDefault(); open(e); } }, e.name)
        : el("span", {}, e.name),
      el("span", { class: "muted" }, ` · ${fmtSize(e.size)}`)))),
    viewer);
}

// ---------- setup and settings ----------
function setupNeeded() { return state.status?.setup?.needed; }
function firstSync() { const s = state.status?.sync; return s && s.running && !s.finished_at; }

function renderSetup() {
  document.body.classList.add("setup-mode");
  const st = state.status || {};
  const setup = st.setup || {};
  const base = st.base_url || "https://canvas.chalmers.se";
  const expired = setup.needed === "expired";
  const address = el("input", { id: "setup-address", type: "url", value: base, spellcheck: "false",
                                disabled: setup.address_from_env });
  const token = el("input", { id: "setup-token", type: "password", autocomplete: "off", spellcheck: "false",
                              placeholder: "1234~AbCd…" });
  const message = el("p", { class: "setup-message", role: "status" });
  const connect = el("button", { type: "submit", class: "primary" }, "Connect");
  const settingsLink = () => `${(address.value || base).replace(/\/+$/, "")}/profile/settings`;
  const link = el("a", { href: settingsLink(), target: "_blank", rel: "noopener noreferrer" }, "Canvas settings");
  address.addEventListener("input", () => link.setAttribute("href", settingsLink()));
  const form = el("form", { class: "setup", onsubmit: async (e) => {
    e.preventDefault();
    connect.disabled = true;
    message.className = "setup-message muted";
    message.textContent = "Checking the token with Canvas…";
    try {
      const r = await post("/api/setup", { token: token.value, base_url: address.value });
      token.value = "";
      message.textContent = `Connected as ${r.name}. Fetching your courses…`;
      document.body.classList.remove("setup-mode");
      state.status = null;
      state.wasSyncing = true;
      location.hash = "#/";
      await load();
      pollSync();
    } catch (err) {
      message.className = "setup-message error";
      message.textContent = err.message;
      connect.disabled = false;
    }
  } },
    el("h1", {}, expired ? "Your Canvas token has expired" : "Connect the app to Canvas"),
    el("p", {}, expired
      ? "Canvas no longer accepts the token the app was using. Make a new one the same way as before and paste it below. Your downloads and settings are kept."
      : "The app reads your courses with an access token: a password-like key that you make in Canvas. It stays on this computer."),
    el("ol", {},
      el("li", {}, "Open ", link, " (you may need to log in)."),
      el("li", {}, "Under ", el("b", {}, "Approved integrations"), ", click ", el("b", {}, "+ New access token"), "."),
      el("li", {}, "Write “Study app” as the purpose, pick an expiry date (for example the end of the term), click ",
         el("b", {}, "Generate token"), " and copy the long code it shows."),
      el("li", {}, "Paste it here:")),
    el("label", { for: "setup-token" }, "Access token"), token,
    el("details", { class: "setup-address", open: base !== "https://canvas.chalmers.se" || null },
      el("summary", {}, "Not at Chalmers?"),
      el("label", { for: "setup-address" }, "Your school's Canvas address"), address,
      setup.address_from_env ? el("p", { class: "muted" }, "Set by CANVAS_BASE_URL.") : null),
    el("div", { class: "actions" }, connect),
    message,
    el("p", { class: "muted small" }, "The app only reads from Canvas (apart from joining and leaving groups, if you ask it to). The token is saved in your user folder, never shown again, and never sent anywhere but Canvas."));
  if (setup.token_from_env) {
    fill(main(), el("div", { class: "setup" }, el("h1", {}, "Canvas didn't accept the token"),
      el("p", {}, "The token comes from the CANVAS_TOKEN environment variable. Change it there and start the app again.")));
  } else {
    fill(main(), form);
    token.focus();
  }
  fill(document.getElementById("courses"));
}

function renderSettings() {
  const st = state.status || {};
  const forget = action("Forget my data…", async () => {
    if (!confirm("Remove your saved Canvas token and everything the app has stored on this computer (cached courses, downloaded files, pictures, hidden tasks)?\n\nNothing in Canvas is changed. This can't be undone.")) return;
    const r = await post("/api/forget", { confirm: true });
    if (r.problems.length) alert("Some things couldn't be removed:\n" + r.problems.join("\n"));
    state.status = await api("/api/status");
    state.courses = []; state.tasks = []; state.announcements = []; state.updated = [];
    location.hash = "#/";
    renderSetup();
  }, "danger");
  fill(main(),
    el("h1", {}, "Settings"),
    el("section", {},
      el("h2", {}, "Canvas"),
      el("p", {}, "Connected to ", outLink(st.base_url, st.base_url), "."),
      st.setup?.token_from_env ? el("p", { class: "muted" }, "The token comes from the CANVAS_TOKEN environment variable.")
        : el("p", {}, button("Use a new token", () => { state.status.setup.needed = "new"; renderSetup(); }))),
    aiSettings(),
    el("section", {},
      el("h2", {}, "Your data"),
      el("p", {}, "Removes the saved token, the cached courses, your downloads and everything else the app stores on this computer. Nothing in Canvas is changed."),
      el("p", {}, forget)));
}

// ---------- AI settings (optional) ----------
function aiSettings() {
  const box = el("section", { class: "ai-settings" }, el("h2", {}, "AI ranking (optional)"), el("p", { class: "muted" }, "Loading…"));
  api("/api/ai").then((s) => fill(box, ...aiSettingsForm(s, box))).catch((e) => fill(box, el("p", { class: "error" }, e.message)));
  return box;
}

function aiSettingsForm(s, box) {
  const P = s.providers;
  const provider = el("select", { "aria-label": "AI provider" },
    Object.entries(P).map(([id, p]) => el("option", { value: id, selected: id === s.provider ? "" : null },
      p.label + (p.kind === "cli" && !p.installed ? " (not installed)" : ""))));
  const baseUrl = el("input", { type: "url", class: "wide", placeholder: "https://…/v1", "aria-label": "Address" });
  const models = el("datalist", { id: "ai-models" });
  const model = el("input", { type: "text", class: "wide", list: "ai-models", "aria-label": "Model", spellcheck: "false" });
  const key = el("input", { type: "password", class: "wide", autocomplete: "off", "aria-label": "Key", spellcheck: "false" });
  const fields = el("div", { class: "ai-fields" });
  const result = el("p", { class: "muted ai-result" });
  const note = el("p", { class: "muted small" });
  const freeList = el("div", { class: "ai-models" });

  const fillFields = () => {
    const id = provider.value, p = P[id];
    const same = id === s.provider;
    baseUrl.value = same && s.base_url ? s.base_url : p.base_url || "";
    model.value = same && s.model ? s.model : p.model || "";
    key.value = "";
    key.placeholder = same && s.has_key ? "A key is saved. Paste a new one to replace it." : "Paste your key";
    fill(freeList);
    note.textContent = s.note.replace(/^Ranking a task/, "With AI on, ranking a task");
    if (id === "off") { fill(fields, el("p", { class: "muted" }, "The app uses its own rules only. Nothing is sent anywhere.")); return; }
    if (p.kind === "cli") {
      model.placeholder = "Empty: the tool's default model";
      fill(fields,
        p.note ? el("p", { class: "muted" }, p.note) : null,
        p.installed ? el("p", {}, `Found “${p.tool}” on this computer.`)
                    : el("p", { class: "error" }, `“${p.tool}” isn't installed on this computer (or isn't on the PATH). Install it and sign in to it first.`),
        el("label", {}, el("span", {}, "Model"), model));
      return;
    }
    model.placeholder = "";
    fill(fields,
      p.note ? el("p", { class: "muted" }, p.note) : null,
      el("label", {}, el("span", {}, "Address"), baseUrl),
      el("label", {}, el("span", {}, "Model"), model, models),
      el("p", {}, action(id === "openrouter" ? "List the free models" : "List the models", async () => {
        const params = new URLSearchParams({ provider: id, base_url: baseUrl.value });
        const r = await api(`/api/ai/models?${params}`);
        const shown = id === "openrouter" ? r.models.filter((m) => m.free) : r.models;
        fill(models, shown.map((m) => el("option", { value: m.id })));
        fill(freeList, shown.length
          ? el("ul", { class: "plain" }, shown.slice(0, 40).map((m) => el("li", {},
              el("a", { href: "#", onclick: (ev) => { ev.preventDefault(); model.value = m.id; } }, m.id))))
          : el("p", { class: "muted" }, "No models found."));
      }, "link")),
      freeList,
      p.key === "none" ? null : el("label", {}, el("span", {}, p.key === "optional" ? "Key (if it needs one)" : "Key"), key),
      s.key_from_env ? el("p", { class: "muted" }, "The key comes from the CANVAS_AI_KEY environment variable.") : null,
      p.key_url ? el("p", { class: "muted" }, "Get a key at ", outLink(p.key_url, p.key_url),
                     id === "openrouter" ? ". A free account is enough for the free models." : ".") : null,
      same && s.has_key && !s.key_from_env ? el("p", {}, action("Forget the saved key", async () => {
        s = await post("/api/ai", { provider: id, base_url: baseUrl.value, model: model.value, forget_key: true });
        fillFields(); result.textContent = "The key was removed.";
      }, "link")) : null);
  };
  provider.addEventListener("change", fillFields);
  fillFields();

  const save = async () => {
    s = await post("/api/ai", { provider: provider.value, base_url: baseUrl.value, model: model.value, key: key.value || null });
    fillFields();
  };
  return [
    el("h2", {}, "AI ranking (optional)"),
    el("p", {}, "The app finds a task's material with its own rules. If you like, an AI can also put that material in order and say why, when you press “Rank with AI” on a task."),
    el("label", {}, el("span", {}, "Provider"), provider),
    fields,
    el("p", { class: "toolbar" },
      action("Save", async () => { await save(); result.textContent = provider.value === "off" ? "AI ranking is off." : "Saved."; }, "primary"),
      action("Save and test", async () => {
        await save();
        if (provider.value === "off") { result.textContent = "AI ranking is off."; return; }
        result.textContent = "Asking the AI a small question…";
        try {
          const r = await post("/api/ai/test", {});
          result.textContent = `It works: ${r.model} answered in ${r.seconds} s.`;
        } catch (e) { result.textContent = ""; throw e; }
      })),
    result,
    note,
  ];
}

// ---------- grades ----------
function scoreText(t) {
  if (t.status === "excused") return "excused";
  const pts = t.points ? ` / ${num(t.points)}` : "";
  const worded = t.grade && !/^-?[\d.]+%?$/.test(t.grade); // complete, pass, G (3) …
  if (worded && !t.points) return t.grade; // pass/fail tasks: "complete", not "0 (complete)"
  if (t.score !== null && t.score !== undefined) return `${num(t.score)}${pts}${worded ? ` (${t.grade})` : ""}`;
  if (t.grade) return t.grade;
  return t.points ? `– / ${num(t.points)}` : "–";
}

function totalText(c) {
  if (c.total_hidden) return el("span", { class: "muted" }, "This course doesn't show students their total.");
  if (c.total_score === null || c.total_score === undefined) return el("span", { class: "muted" }, "No total yet.");
  return el("span", {}, el("b", {}, `${num(c.total_score)}%`), c.total_grade ? ` (${c.total_grade})` : "",
            el("span", { class: "muted" }, " so far, counting only graded tasks (Canvas's own total)"));
}

function gradesTable(c) {
  const tasks = state.tasks.filter((t) => t.course_id === c.id); // by due date, as the server sorts them
  return el("section", { class: "grades" },
    el("h2", {}, el("a", { href: `#/course/${c.id}` }, c.name)),
    el("p", {}, "Total: ", totalText(c)),
    tasks.length ? el("table", { class: "grades-table" },
      el("thead", {}, el("tr", {}, el("th", {}, "Task"), el("th", {}, "Due"), el("th", {}, "Status"), el("th", { class: "num" }, "Score"))),
      el("tbody", {}, tasks.map((t) => el("tr", {},
        el("td", {}, el("a", { href: `#/task/${t.id}` }, t.name)),
        el("td", { class: "muted" }, t.due_at ? fmtDay(t.due_at) : "–"),
        el("td", {}, el("span", { class: `badge s-${t.status}` }, STATUS_TEXT[t.status] || t.status)),
        el("td", { class: "num" }, scoreText(t)))))) : el("p", { class: "empty" }, "No tasks in this course."));
}

function renderGrades() {
  const current = state.courses.filter((c) => !c.finished && !hiddenCourse(c.id));
  const finished = state.courses.filter((c) => c.finished && !hiddenCourse(c.id));
  fill(main(),
    el("h1", {}, "Grades"),
    el("p", { class: "muted" }, "Your scores as Canvas has them at the last sync. Totals are Canvas's own, where the course shows them."),
    current.length ? current.map(gradesTable) : el("p", { class: "empty" }, "No current courses."),
    finished.length ? el("details", { class: "finished-grades" },
      el("summary", {}, `Finished courses (${finished.length})`), finished.map(gradesTable)) : null);
}

// ---------- search ----------
const SEARCH_GROUPS = [["task", "Tasks"], ["page", "Pages"], ["file", "Files"], ["module", "Modules"],
                       ["quiz", "Quizzes"], ["discussion", "Discussions"], ["syllabus", "Syllabus"],
                       ["link", "Links"], ["announcement", "Announcements"]];
const search = { seq: 0, results: [], active: -1, courseOnly: false, timer: null };

// Canvas text comes back with \x02 … \x03 around the words that matched; shown as <mark>, never as HTML
function marked(text) {
  const out = [];
  (text || "").split("\x02").forEach((part, i) => {
    if (i === 0) { out.push(part); return; }
    const [hit, rest] = part.split("\x03");
    out.push(el("mark", {}, hit), rest || "");
  });
  return out;
}

function searchTarget(r) {
  if (r.kind === "task") return `#/task/${r.ref}`;
  if (r.kind === "page") return pageUrl(r.course_id, r.ref);
  if (r.kind === "file") return `#/file/${r.ref}`;
  if (r.kind === "module") return `#/course/${r.course_id}/modules`;
  if (r.kind === "announcement") return `#/course/${r.course_id}/news`;
  if (r.kind === "quiz") return `#/quiz/${r.ref}`;
  if (r.kind === "discussion") return `#/discussion/${r.ref}`;
  if (r.kind === "syllabus") return `#/course/${r.course_id}/syllabus`;
  return r.url;
}

function currentCourseId() {
  const m = location.hash.match(/^#\/course\/(\d+)/);
  if (m) return Number(m[1]);
  const t = location.hash.match(/^#\/task\/(\d+)/);
  return t ? state.tasks.find((x) => x.id === Number(t[1]))?.course_id ?? null : null;
}

async function runSearch() {
  const input = document.getElementById("search");
  const box = document.getElementById("search-results");
  const q = input.value.trim();
  const seq = ++search.seq;
  if (!q) { box.hidden = true; return; }
  const course = search.courseOnly ? currentCourseId() : null;
  const r = await api(`/api/search?q=${encodeURIComponent(q)}${course ? `&course_id=${course}` : ""}`);
  if (seq !== search.seq) return; // a newer search has started
  search.results = r.results;
  search.active = r.results.length ? 0 : -1;
  const courseHere = currentCourseId();
  // grouped by type; the group with the best hit first (results come best first, current courses first)
  const groups = SEARCH_GROUPS.map(([kind, label]) => [label, r.results.filter((x) => x.kind === kind)])
    .filter(([, list]) => list.length)
    .sort((a, b) => r.results.indexOf(a[1][0]) - r.results.indexOf(b[1][0]));
  let i = 0;
  fill(box,
    courseHere ? el("label", { class: "search-scope" },
      el("input", { type: "checkbox", checked: search.courseOnly || null, onchange: (e) => {
        search.courseOnly = e.target.checked; runSearch(); input.focus(); } }),
      " This course only") : null,
    groups.length ? groups.map(([label, list]) => el("section", {},
      el("h3", {}, label),
      list.map((x) => {
        const index = i++;
        const external = x.kind === "link";
        return el("a", { href: searchTarget(x), class: "hit", "data-index": index,
                         target: external ? "_blank" : null, rel: external ? "noopener noreferrer" : null,
                         onclick: closeSearch },
          el("div", { class: "hit-title" }, marked(x.title)),
          el("div", { class: "hit-meta muted" }, x.course_code || x.course_name,
             x.finished ? " (finished)" : "", x.place ? el("span", {}, " · ", marked(x.place)) : null),
          x.snippet ? el("div", { class: "hit-snippet" }, marked(x.snippet)) : null);
      })))
    : el("p", { class: "muted empty" }, `Nothing found for “${q}”.`));
  box.hidden = false;
  showActive();
}

function showActive() {
  const hits = document.querySelectorAll("#search-results .hit");
  hits.forEach((h) => h.classList.toggle("active", Number(h.dataset.index) === search.active));
  hits[search.active]?.scrollIntoView({ block: "nearest" });
}

function closeSearch() {
  document.getElementById("search-results").hidden = true;
}

function setupSearch() {
  const input = document.getElementById("search");
  input.addEventListener("input", () => {
    clearTimeout(search.timer);
    search.timer = setTimeout(runSearch, 60);
  });
  input.addEventListener("focus", () => { if (input.value.trim()) runSearch(); });
  input.addEventListener("keydown", (e) => {
    const n = search.results.length;
    if (e.key === "ArrowDown" && n) { search.active = (search.active + 1) % n; showActive(); e.preventDefault(); }
    else if (e.key === "ArrowUp" && n) { search.active = (search.active - 1 + n) % n; showActive(); e.preventDefault(); }
    else if (e.key === "Enter") {
      document.querySelector(`#search-results .hit[data-index="${search.active}"]`)?.click();
      e.preventDefault();
    } else if (e.key === "Escape") { closeSearch(); input.blur(); }
  });
  document.addEventListener("keydown", (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
    if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey) { input.focus(); input.select(); e.preventDefault(); }
  });
  document.addEventListener("click", (e) => { if (!e.target.closest(".search")) closeSearch(); });
}

// ---------- routing ----------
function route() {
  const hash = location.hash;
  let m;
  if (setupNeeded()) {
    renderSetup();
    return;
  }
  document.body.classList.remove("setup-mode");
  if (hash.startsWith("#/settings")) {
    renderCourses("settings");
    renderSettings();
  } else if (hash.startsWith("#/grades")) {
    renderCourses("grades");
    renderGrades();
  } else if ((m = hash.match(/^#\/task\/(\d+)/))) {
    renderCourses(state.tasks.find((t) => t.id === Number(m[1]))?.course_id ?? null);
    renderTask(Number(m[1]));
  } else if ((m = hash.match(/^#\/quiz\/(\d+)/))) {
    renderQuiz(Number(m[1]));
  } else if ((m = hash.match(/^#\/discussion\/(\d+)/))) {
    renderDiscussion(Number(m[1]));
  } else if ((m = hash.match(/^#\/file\/(\d+)/))) {
    renderFile(Number(m[1]));
  } else if ((m = hash.match(/^#\/course\/(\d+)\/page\/(.+)$/))) {
    renderCourses(Number(m[1]));
    renderPage(Number(m[1]), decodeURIComponent(m[2]));
  } else if ((m = hash.match(/^#\/course\/(\d+)(?:\/(\w+))?/))) {
    const id = Number(m[1]);
    const tab = TABS.some(([key]) => key === m[2]) ? m[2] : "tasks";
    renderCourses(id);
    renderCourse(id, tab);
  } else {
    renderCourses(null);
    renderUpcoming();
  }
  window.scrollTo(0, 0);
}

// ---------- data and sync ----------
async function load() {
  state.status = await api("/api/status");
  if (setupNeeded()) { route(); return; }
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const [c, t, a, u, h] = await Promise.all([api("/api/courses"), api("/api/tasks"),
    api(`/api/announcements?since=${encodeURIComponent(since)}&limit=20`), api("/api/updated"), api("/api/hidden")]);
  state.courses = c.courses;
  state.tasks = t.tasks;
  state.announcements = a.announcements;
  state.updated = u.files;
  state.hidden = h;
  state.material = {}; // fetched again per course when shown
  route();
}

function showSync(s) {
  const label = document.getElementById("sync-status");
  const btn = document.getElementById("sync-button");
  btn.disabled = s.running;
  label.className = s.error ? "error" : "muted";
  if (s.running) {
    const now = (s.now || [])[0];
    const stage = now ? ` · ${now.course}: ${now.stage}${now.total ? ` ${now.done}/${now.total}` : ""}` : "";
    label.textContent = s.total ? `Syncing ${s.done}/${s.total} courses${stage}` : "Syncing…";
  } else if (s.error) {
    label.textContent = s.error;
  } else if (s.finished_at) {
    const failed = s.failed ? ` (${s.failed} course${s.failed > 1 ? "s" : ""} failed)` : "";
    label.textContent = `Synced ${new Date(s.finished_at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}${failed}`;
  } else {
    label.textContent = "Not synced yet";
  }
}

async function pollSync() {
  try {
    const status = await api("/api/status");
    const { sync } = status;
    const wasNeeded = setupNeeded();
    const before = state.status?.sync;
    state.status = status;
    showSync(sync);
    if (setupNeeded() && !wasNeeded) route(); // the token stopped working
    // first sync: show each course as soon as it has arrived, instead of an empty page for minutes
    else if (sync.running && !sync.finished_at && before && sync.done > (before.done || 0)) await load();
    if (state.wasSyncing && !sync.running) await load();
    state.wasSyncing = sync.running;
    setTimeout(pollSync, sync.running ? 1000 : 10000);
  } catch (e) {
    document.getElementById("sync-status").textContent = "The app isn't running.";
    setTimeout(pollSync, 5000);
  }
}

document.getElementById("sync-button").addEventListener("click", async () => {
  const { sync } = await post("/api/sync");
  state.wasSyncing = true;
  showSync(sync);
  setTimeout(pollSync, 500);
});
window.addEventListener("hashchange", route);
setupSearch();
load().then(pollSync).catch((e) => {
  fill(main(), el("p", { class: "error" }, `Could not load: ${e.message}`));
});
