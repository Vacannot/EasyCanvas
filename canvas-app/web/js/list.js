"use strict";
// list.js: The task list beside every page. It shows all current courses, or one course after you've opened it
// (state.scope), and stays put while you move between tasks.

const DAY = 86400000;
const STALE_DAYS = 14;  // overdue for longer than this: folded away, so it doesn't hide what's next

// "Tomorrow", "Fri", "3 Nov", "2 days late"
function dueShort(t) {
  if (!t.due_at) return "";
  const due = new Date(t.due_at), midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((midnight(due) - midnight(new Date())) / DAY);
  if (OPEN.has(t.status) && due < Date.now()) {
    if (days === 0) return "Late today";
    if (days >= -STALE_DAYS) return `${plural(-days, "day")} late`;
  }
  if (days === 0) return `Today ${due.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  if (days === 1) return "Tomorrow";
  if (days > 1 && days < 7) return due.toLocaleDateString(undefined, { weekday: "short" });
  return due.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

// Tasks sorted into the groups the list and the overview use.
function groupTasks(tasks) {
  const now = Date.now(), at = (t) => new Date(t.due_at).getTime();
  const open = tasks.filter((t) => OPEN.has(t.status)), dated = open.filter((t) => t.due_at);
  return {
    overdue: dated.filter((t) => at(t) < now && at(t) >= now - STALE_DAYS * DAY),
    week: dated.filter((t) => at(t) >= now && at(t) < now + 7 * DAY),
    later: dated.filter((t) => at(t) >= now + 7 * DAY),
    undated: open.filter((t) => !t.due_at),
    stale: dated.filter((t) => at(t) < now - STALE_DAYS * DAY),
    done: tasks.filter((t) => !OPEN.has(t.status)).sort((a, b) => (b.due_at || "").localeCompare(a.due_at || "")),
  };
}

// The tasks in view: a course's own (finished courses too), or those of all current courses.
function scopeTasks(courseId) {
  if (!courseId) return currentTasks();
  return state.tasks.filter((t) => t.course_id === courseId && (state.showHidden || !hiddenTask(t.id)));
}

function listRow(t, activeId, withCourse) {
  const on = t.id === activeId;
  const kind = t.obligation ? obligationBadge(t) : el("span", {}, KIND_TEXT[t.kind] || t.kind);
  const right = OPEN.has(t.status) ? dueShort(t) : t.status === "graded" ? scoreText(t) : STATUS_TEXT[t.status] || t.status;
  return el("a", { href: `#/task/${t.id}`, class: `list-row${on ? " active" : ""}${hiddenTask(t.id) ? " is-hidden" : ""}`,
                   "aria-current": on ? "page" : null },
    el("span", { class: "list-name" }, t.name),
    el("span", { class: "list-due", title: t.due_at ? fmtDate(t.due_at) : "No due date" }, right),
    el("span", { class: "list-sub" }, withCourse ? t.course_code || t.course_name : KIND_TEXT[t.kind] || t.kind),
    withCourse || t.obligation ? el("span", { class: "list-kind" }, kind) : null);
}

function renderTaskList() {
  const box = document.getElementById("task-list");
  const course = state.courses.find((c) => c.id === state.scope);
  const m = location.hash.match(/^#\/task\/(\d+)/), activeId = m ? Number(m[1]) : null;
  const all = scopeTasks(course?.id);
  // the task you're reading is always in the list, also when a filter would hide it
  const g = groupTasks(state.hideOptional ? all.filter((t) => !isOptional(t) || t.id === activeId) : all);
  const lines = (list) => list.map((t) => listRow(t, activeId, !course));
  const part = (title, list, cls) => (list.length ? el("section", { class: cls || null }, el("h2", {}, title), lines(list)) : null);
  const fold = (name, title, list) => (list.length
    ? disclosure(`${title} (${list.length})`, { key: `list:${name}`, open: list.some((t) => t.id === activeId) }, lines(list)) : null);
  const hiddenHere = state.tasks.filter((t) => hiddenTask(t.id) && (!course || t.course_id === course.id)).length;
  const nothing = !g.overdue.length && !g.week.length && !g.later.length && !g.undated.length;
  fill(box,
    course ? el("div", { class: "list-scope" }, el("strong", {}, course.name), el("a", { href: "#/" }, "All courses")) : null,
    part("Overdue", g.overdue, "late"),
    part("Next 7 days", g.week, "soon"),
    part("Later", g.later),
    part("No due date", g.undated),
    nothing ? empty(firstSync() ? "Your tasks show up here as they arrive from Canvas…"
      : state.courses.length ? "Nothing to do right now." : "No data yet: press Sync.") : null,
    fold("stale", "Overdue for over two weeks", g.stale),
    fold("done", "Handed in, graded or closed", g.done),
    el("div", { class: "list-filters" }, hideOptionalToggle(all),
      hiddenHere ? toggle(`Show hidden tasks (${hiddenHere})`, "showHidden") : null));
  box.querySelector(".active")?.scrollIntoView({ block: "nearest" });
}

// The next or previous task in the list (the j and k keys)
function stepTask(by) {
  const links = [...document.querySelectorAll("#task-list a.list-row")].filter((a) => a.checkVisibility?.() ?? a.offsetParent);
  const at = links.findIndex((a) => a.classList.contains("active"));
  const next = links[at < 0 ? 0 : at + by];
  if (next) location.hash = next.getAttribute("href");
}
