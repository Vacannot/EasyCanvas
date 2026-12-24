"use strict";
// home.js: The overview, for all courses (Upcoming) or for one: the focus card (the one task to do next, with the
// documents it needs), what's new, and announcements. The tasks themselves are in the list beside it (list.js).

// What to do next: the first task still to come. Bonus and optional ones wait while there's something else.
function focusTask(tasks) {
  const g = groupTasks(tasks.filter((t) => !hiddenTask(t.id) && !t.locked));
  const byDate = (list) => [...list].sort((a, b) => a.due_at.localeCompare(b.due_at));
  const coming = byDate([...g.week, ...g.later]);
  return coming.find((t) => !isOptional(t)) || byDate(g.overdue).reverse()[0] || coming[0] || null;
}

function focusCard(tasks, withCourse) {
  const t = focusTask(tasks);
  if (!t) {
    const g = groupTasks(tasks), left = g.undated.length + g.stale.length;
    return el("section", { class: "focus" }, el("h2", {}, "Nothing is due"),
      el("p", {}, left ? `${plural(left, "older or undated task")} ${left === 1 ? "is" : "are"} in the task list.` : "You're up to date."));
  }
  const late = new Date(t.due_at) < Date.now();
  const material = el("div", { class: "focus-docs" });
  api(`/api/task?id=${t.id}`).then((full) => {
    const list = full.material.main.slice(0, 3);
    if (!list.length) return;
    fill(material, el("h3", {}, "What you need"), list.map((c) => {
      const d = materialDoc(c, full.course_id);
      return el("a", { href: docHref(d), class: "focus-doc", onclick: (e) => {  // straight to the task, with this document open
        if (!roomy.matches || e.ctrlKey || e.metaKey || e.shiftKey) return;
        e.preventDefault();
        docs.last.set(`task:${t.id}`, d);
        location.hash = `#/task/${t.id}`;
      } }, el("span", {}, c.name), c.reasons[0] ? el("span", { class: "muted" }, c.reasons[0]) : null);
    }));
  }).catch(() => {});  // the card is fine without it
  return el("section", { class: "focus", "aria-label": "Do this next" },
    el("div", { class: "focus-main" },
      el("p", { class: `focus-due${late ? " overdue" : ""}` }, `Due ${fmtDate(t.due_at)} (${relative(t.due_at)})`),
      el("h2", {}, el("a", { href: `#/task/${t.id}` }, t.name)),
      el("div", { class: "facts" }, withCourse ? el("span", {}, t.course_name) : null, obligationBadge(t), t.points ? el("span", {}, `${num(t.points)} points`) : null),
      el("a", { href: `#/task/${t.id}`, class: "button primary" }, "Open task")),
    material);
}

function updatedSection(courseId) {
  const files = state.updated.filter((f) => (courseId ? f.course_id === courseId : !hiddenCourse(f.course_id)));
  if (!files.length) return null;
  return section(`Changed in Canvas since you downloaded them (${files.length})`,
    rows(files.map((f) => row({ title: f.name, href: `#/file/${f.id}`, meta: courseId ? null : el("span", {}, f.course_code || f.course_name),
                                right: el("span", { class: "badge s-updated" }, "updated") }))));
}

// Everything under a page's top on Upcoming and on a course's Overview
function overview(courseId) {
  const anns = state.announcements.filter((a) => (courseId ? a.course_id === courseId : !hiddenCourse(a.course_id)));
  return [
    focusCard(scopeTasks(courseId), !courseId),
    whatsNewSection(courseId),  // changes.js
    updatedSection(courseId),
    anns.length ? section("Announcements, last 14 days", rows(anns.map((a) => announcementCard(a, !courseId)))) : null,
  ];
}

function renderUpcoming() {
  const g = groupTasks(currentTasks());
  fill(main(),
    viewHead({ title: "Upcoming", facts: state.courses.length ? [
      el("span", {}, g.week.length ? `${plural(g.week.length, "task")} due in the next 7 days` : "Nothing due in the next 7 days"),
      g.overdue.length ? el("span", { class: "overdue" }, `${g.overdue.length} overdue`) : null] : null }),
    state.courses.length ? overview(null)
      : empty(firstSync() ? "Fetching your courses from Canvas for the first time. They show up here as they arrive…" : "No data yet: press Sync."));
}
