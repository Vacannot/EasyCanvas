"use strict";
// main.js: Which view to show for the address, loading data, and sync. Loaded last.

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
  setNav(false);
  if (hash.startsWith("#/file/")) closeBeside();
}

// ---------- page chrome: tab title, focus, course list on narrow screens, shortcuts ----------
// The tab's title follows the view's heading (views fill in later when they fetch, so watch for it).
new MutationObserver(() => {
  const h1 = main().querySelector("h1");
  const title = h1 ? `${h1.textContent.trim()} · Canvas study app` : "Canvas study app";
  if (document.title !== title) document.title = title;
}).observe(main(), { childList: true, subtree: true });

// On narrow screens the course list is a drawer: a dialog while open, with the rest of the page inert (so
// keyboard and screen-reader users stay inside it) and focus back on the Courses button when it closes.
const narrow = matchMedia("(max-width: 760px)");

function setNav(open) {
  const nav = document.getElementById("courses"), menu = document.getElementById("menu-button");
  const wasOpen = document.body.classList.contains("nav-open");
  open = open && narrow.matches;
  if (open === wasOpen) return;
  document.body.classList.toggle("nav-open", open);
  menu.setAttribute("aria-expanded", String(open));
  for (const outside of [main(), document.querySelector("header")]) outside.inert = open;
  if (open) {
    nav.setAttribute("role", "dialog");
    nav.setAttribute("aria-modal", "true");
    nav.querySelector(".drawer-close").focus();
  } else {
    nav.removeAttribute("role");
    nav.removeAttribute("aria-modal");
    if (nav.contains(document.activeElement) || document.activeElement === document.body) menu.focus();
  }
}

const SHORTCUTS = [["/", "Search"], ["u", "Upcoming"], ["g", "Grades"], ["[  ]", "Previous or next tab in a course"],
                   ["Esc", "Close the search, the course list or the file beside the page"]];

function setupChrome() {
  document.getElementById("menu-button").addEventListener("click", () => setNav(!document.body.classList.contains("nav-open")));
  document.getElementById("skip").addEventListener("click", () => main().focus());
  document.getElementById("nav-backdrop").addEventListener("click", () => setNav(false));  // a tap beside it
  narrow.addEventListener("change", () => setNav(false));  // window made wide: it's a sidebar again
  // after following a link, start reading at the new view (keyboard and screen readers), not at the old link
  window.addEventListener("hashchange", () => { if (!document.activeElement?.closest?.(".search")) main().focus({ preventScroll: true }); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.classList.contains("nav-open")) { setNav(false); return; }
    if (e.key === "Escape" && document.body.classList.contains("side-open") && !e.target.closest?.(".search")) { closeBeside(); return; }
    const t = e.target;
    if (e.ctrlKey || e.metaKey || e.altKey || t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    if (e.key === "u") location.hash = "#/";
    else if (e.key === "g") location.hash = "#/grades";
    else if (e.key === "[" || e.key === "]") {
      const tabs = [...main().querySelectorAll(".tabs a")];
      const at = tabs.findIndex((a) => a.classList.contains("active"));
      const next = tabs[at + (e.key === "]" ? 1 : -1)];
      if (at >= 0 && next) location.hash = next.getAttribute("href");
    }
  });
}

// ---------- data and sync ----------
async function load() {
  state.status = await api("/api/status");
  if (setupNeeded()) { route(); return; }
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const [c, t, a, u, h, ch] = await Promise.all([api("/api/courses"), api("/api/tasks"),
    api(`/api/announcements?since=${encodeURIComponent(since)}&limit=20`), api("/api/updated"), api("/api/hidden"),
    api("/api/changes")]);
  state.changes = ch.changes;
  state.notifyChanges = ch.notify;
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
setupChrome();
setupFeedback();
load().then(pollSync).catch((e) => {
  fill(main(), el("p", { class: "error" }, `Could not load: ${e.message}`));
});
