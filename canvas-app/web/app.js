"use strict";
// Canvas study app: everything here reads the local cache through the app's own API, so it's instant.

const state = { courses: [], tasks: [], announcements: [], material: {}, showDone: false, wasSyncing: false };

const TABS = [["tasks", "Tasks"], ["modules", "Modules"], ["pages", "Pages"], ["files", "Files"],
              ["news", "Announcements"]];
const ITEM_TEXT = { File: "File", Page: "Page", Assignment: "Assignment", Quiz: "Quiz", Discussion: "Discussion",
                    ExternalUrl: "Link", ExternalTool: "External tool" };

const STATUS_TEXT = {
  todo: "to do", missing: "missing", submitted: "handed in", graded: "graded",
  excused: "excused", offline: "not in Canvas",
};
const KIND_TEXT = { assignment: "Assignment", quiz: "Quiz", discussion: "Discussion", external: "External tool" };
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

function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function relative(iso) {
  if (!iso) return "";
  const days = (new Date(iso) - Date.now()) / 86400000;
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (Math.abs(days) < 1) return rtf.format(Math.round(days * 24), "hour");
  return rtf.format(Math.round(days), "day");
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
  return url ? el("a", { href: url, target: "_blank", rel: "noopener" }, text) : text;
}

function num(x) { return Number.isInteger(x) ? String(x) : String(Math.round(x * 100) / 100); }

// tasks of courses that aren't finished
function currentTasks() {
  const finishedIds = new Set(state.courses.filter((c) => c.finished).map((c) => c.id));
  return state.tasks.filter((t) => !finishedIds.has(t.course_id));
}

// ---------- rendering ----------
function renderCourses(activeId) {
  const nav = document.getElementById("courses");
  const link = (c) => el("a", { href: `#/course/${c.id}`, class: c.id === activeId ? "active" : null,
                                title: c.error ? `Last sync failed: ${c.error}` : c.name },
    el("span", {}, c.name, c.error ? el("span", { class: "error" }, " ⚠") : null),
    el("span", { class: "count" }, c.open_count || ""));
  const current = state.courses.filter((c) => !c.finished);
  const finished = state.courses.filter((c) => c.finished);
  fill(nav,
    el("a", { href: "#/", class: activeId === null ? "active" : null }, el("span", {}, "Upcoming"),
       el("span", { class: "count" }, currentTasks().filter((t) => OPEN.has(t.status)).length || "")),
    el("h2", {}, "Courses"),
    current.length ? current.map(link) : el("p", { class: "empty" }, "No courses yet."),
    finished.length ? el("details", {}, el("summary", {}, el("h2", {}, `Finished (${finished.length})`)),
                         finished.map(link)) : null,
  );
}

function taskCard(t, withCourse) {
  const overdue = OPEN.has(t.status) && t.due_at && new Date(t.due_at) < Date.now();
  let result = null;
  if (t.status === "graded") {
    result = t.score !== null && t.points ? `${num(t.score)} / ${num(t.points)}` : (t.grade ?? "");
  } else if (t.points) {
    result = `${num(t.points)} pts`;
  }
  return el("div", { class: "task" },
    el("div", {},
      el("div", { class: "name" }, t.html_url ? el("a", { href: t.html_url, target: "_blank", rel: "noopener" }, t.name) : t.name),
      el("div", { class: "meta" },
        el("span", {}, KIND_TEXT[t.kind] || t.kind),
        withCourse ? el("span", {}, t.course_code || t.course_name) : null,
        t.due_at ? el("span", { class: overdue ? "overdue" : null, title: t.due_at },
                      `due ${fmtDate(t.due_at)} (${relative(t.due_at)})`) : el("span", {}, "no due date"),
        t.locked ? el("span", {}, "locked") : null,
        t.late ? el("span", { class: "overdue" }, "late") : null)),
    el("div", { class: "right" },
      el("span", { class: `badge s-${t.status}` }, STATUS_TEXT[t.status] || t.status),
      result ? el("div", { class: "muted" }, result) : null));
}

function group(title, tasks, withCourse) {
  if (!tasks.length) return null;
  return el("section", {}, el("h2", {}, `${title} (${tasks.length})`), tasks.map((t) => taskCard(t, withCourse)));
}

function doneToggle() {
  return el("label", {},
    el("input", { type: "checkbox", checked: state.showDone, onchange: (e) => { state.showDone = e.target.checked; route(); } }),
    " Show handed in and graded");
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
  const sections = [
    group("Overdue or missing", overdue, true),
    group("Next 7 days", thisWeek, true),
    group("Later", later, true),
    group("No due date", undated, true),
    group("Done", done, true),
    state.announcements.length ? el("section", {}, el("h2", {}, "Announcements, last 14 days"),
                                   state.announcements.map((a) => announcementCard(a, true))) : null,
  ].filter(Boolean);
  fill(document.getElementById("main"),
    el("h1", {}, "Upcoming"),
    el("div", { class: "toolbar" }, doneToggle()),
    sections.length ? sections : el("p", { class: "empty" },
      state.courses.length ? "Nothing to do right now." : "No data yet: wait for the first sync to finish."));
}

function announcementCard(a, withCourse) {
  return el("div", { class: "task" },
    el("div", {},
      el("div", { class: "name" }, outLink(a.html_url, a.title)),
      el("div", { class: "meta" },
        withCourse ? el("span", {}, a.course_code || a.course_name) : null,
        el("span", { title: a.posted_at || "" }, a.posted_at ? `${fmtDate(a.posted_at)} (${relative(a.posted_at)})` : ""),
        a.author ? el("span", {}, a.author) : null),
      a.excerpt ? el("div", { class: "excerpt" }, a.excerpt) : null));
}

function renderTasksTab(tasks) {
  const open = tasks.filter((t) => OPEN.has(t.status));
  const done = tasks.filter((t) => !OPEN.has(t.status));
  return [group("To do", open, false),
          group("Handed in, graded or not in Canvas", done, false),
          tasks.length ? null : el("p", { class: "empty" }, "No graded tasks in this course.")];
}

function renderModulesTab(m) {
  if (!m.modules.length) return el("p", { class: "empty" }, "No modules in this course.");
  return m.modules.map((mod) => el("section", { class: "module" },
    el("h2", {}, mod.name, mod.unlock_at && new Date(mod.unlock_at) > Date.now()
      ? el("span", { class: "muted" }, ` · opens ${fmtDay(mod.unlock_at)}`) : null),
    mod.items.length ? el("ul", { class: "items" }, mod.items.map((it) => it.type === "SubHeader"
      ? el("li", { class: "subheader", style: `padding-left:${0.9 + it.indent * 1.2}rem` }, it.title)
      : el("li", { style: `padding-left:${0.9 + it.indent * 1.2}rem` },
          el("span", { class: "kind" }, ITEM_TEXT[it.type] || it.type),
          outLink(it.type === "ExternalUrl" ? it.external_url : it.html_url, it.title),
          it.due_at ? el("span", { class: "muted" }, ` · due ${fmtDate(it.due_at)}`) : null,
          it.locked ? el("span", { class: "muted" }, " · locked") : null)))
      : el("p", { class: "empty" }, "Empty module.")));
}

function renderPagesTab(m) {
  if (!m.pages.length) return el("p", { class: "empty" }, "No pages in this course.");
  return el("ul", { class: "items" }, m.pages.map((p) => el("li", {},
    outLink(p.html_url, p.title),
    p.front_page ? el("span", { class: "muted" }, " · front page") : null,
    p.updated_at ? el("span", { class: "muted" }, ` · updated ${fmtDay(p.updated_at)}`) : null,
    p.locked ? el("span", { class: "muted" }, " · locked") : null)));
}

function renderFilesTab(m, course) {
  if (!m.files.length) return el("p", { class: "empty" }, "No files in this course.");
  const byFolder = new Map();
  for (const f of m.files) {
    const key = f.folder || "";
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(f);
  }
  return [...byFolder].map(([folder, files]) => el("section", {},
    el("h2", {}, folder || "Top folder", el("span", { class: "muted" }, ` (${files.length})`)),
    el("table", { class: "files" }, el("tbody", {}, files.map((f) => el("tr", { class: f.locked ? "muted" : null },
      el("td", {}, f.locked || !course.html_url ? f.name : outLink(`${course.html_url}/files/${f.id}`, f.name),
         f.locked ? " (locked)" : ""),
      el("td", { class: "num" }, fmtSize(f.size)),
      el("td", { class: "num", title: f.updated_at || "" }, fmtDay(f.modified_at || f.updated_at))))))));
}

function renderNewsTab(m) {
  if (!m.announcements.length) return el("p", { class: "empty" }, "No announcements in this course.");
  return m.announcements.map((a) => announcementCard(a, false));
}

async function renderCourse(id, tab) {
  const main = document.getElementById("main");
  const course = state.courses.find((c) => c.id === id);
  if (!course) {
    fill(main, el("p", { class: "empty" }, "Course not found."));
    return;
  }
  const head = [
    el("h1", {}, course.name),
    el("div", { class: "toolbar muted" },
      course.term ? el("span", {}, course.term) : null,
      outLink(course.html_url, "Open in Canvas"),
      course.error ? el("span", { class: "error" }, `Last sync failed: ${course.error}`) : null),
    el("div", { class: "tabs" }, TABS.map(([key, label]) =>
      el("a", { href: `#/course/${id}/${key}`, class: key === tab ? "active" : null }, label))),
  ];
  if (tab === "tasks") {
    fill(main, head, renderTasksTab(state.tasks.filter((t) => t.course_id === id)));
    return;
  }
  if (!state.material[id]) {
    fill(main, head, el("p", { class: "muted" }, "Loading…"));
    try {
      state.material[id] = await api(`/api/material?course_id=${id}`);
    } catch (e) {
      fill(main, head, el("p", { class: "error" }, `Could not load: ${e.message}`));
      return;
    }
    if (location.hash !== `#/course/${id}/${tab}`) return; // the user moved on meanwhile
  }
  const m = state.material[id];
  const notes = (course.notes || []).filter((n) => (tab === "files" && n.includes("Files")) ||
                                                   (tab === "pages" && n.includes("Pages")));
  const body = { modules: renderModulesTab, pages: renderPagesTab, files: renderFilesTab, news: renderNewsTab }[tab](m, course);
  fill(main, head, notes.map((n) => el("p", { class: "note" }, n)), body);
}

function route() {
  const m = location.hash.match(/^#\/course\/(\d+)(?:\/(\w+))?/);
  const id = m ? Number(m[1]) : null;
  const tab = m && TABS.some(([key]) => key === m[2]) ? m[2] : "tasks";
  renderCourses(id);
  if (id === null) renderUpcoming(); else renderCourse(id, tab);
}

// ---------- data and sync ----------
async function load() {
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const [c, t, a] = await Promise.all([api("/api/courses"), api("/api/tasks"),
                                       api(`/api/announcements?since=${encodeURIComponent(since)}&limit=20`)]);
  state.courses = c.courses;
  state.tasks = t.tasks;
  state.announcements = a.announcements;
  state.material = {}; // fetched again per course when shown
  route();
}

function showSync(s) {
  const label = document.getElementById("sync-status");
  const button = document.getElementById("sync-button");
  button.disabled = s.running;
  label.className = s.error ? "error" : "muted";
  if (s.running) {
    label.textContent = s.total ? `Syncing… ${s.done} / ${s.total} courses` : "Syncing…";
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
    const { sync } = await api("/api/status");
    showSync(sync);
    if (state.wasSyncing && !sync.running) await load();
    state.wasSyncing = sync.running;
    setTimeout(pollSync, sync.running ? 1000 : 10000);
  } catch (e) {
    document.getElementById("sync-status").textContent = "The app isn't running.";
    setTimeout(pollSync, 5000);
  }
}

document.getElementById("sync-button").addEventListener("click", async () => {
  const { sync } = await api("/api/sync", { method: "POST", headers: { "X-Canvas-App": "1" } });
  state.wasSyncing = true;
  showSync(sync);
  setTimeout(pollSync, 500);
});
window.addEventListener("hashchange", route);
load().then(pollSync).catch((e) => {
  fill(document.getElementById("main"),el("p", { class: "error" }, `Could not load: ${e.message}`));
});
