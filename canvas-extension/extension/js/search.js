"use strict";
// search.js: The search box at the top.

// ---------- search ----------
const SEARCH_GROUPS = [["task", "Tasks"], ["page", "Pages"], ["file", "Files"], ["module", "Modules"],
                       ["quiz", "Quizzes"], ["discussion", "Discussions"], ["syllabus", "Syllabus"],
                       ["link", "Links"], ["announcement", "Announcements"], ["filetext", "Inside your files"]];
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
  if (r.kind === "file" || r.kind === "filetext") return `#/file/${r.ref}`;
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
