"use strict";
// grades.js: The Grades page.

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
    tasks.length ? scrollBox(`Grades for ${c.name}`, el("table", { class: "grades-table" },
      el("thead", {}, el("tr", {}, el("th", {}, "Task"), el("th", {}, "Due"), el("th", {}, "Status"), el("th", { class: "num" }, "Score"))),
      el("tbody", {}, tasks.map((t) => el("tr", {},
        el("td", {}, el("a", { href: `#/task/${t.id}` }, t.name)),
        el("td", { class: "muted" }, t.due_at ? fmtDay(t.due_at) : "–"),
        el("td", {}, el("span", { class: `badge s-${t.status}` }, STATUS_TEXT[t.status] || t.status)),
        el("td", { class: "num" }, scoreText(t))))))) : el("p", { class: "empty" }, "No tasks in this course."));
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
