"use strict";
// main.js: Which view to show for the address, loading data, and sync. Loaded last.

// ---------- routing ----------
// What the document pane belongs to on pages that aren't a task (a task sets its own, see renderTask)
function viewKey() {
  const m = location.hash.match(/^#\/course\/(\d+)/);
  return m ? `course:${m[1]}` : `view:${location.hash}`;
}

function route() {
  const hash = location.hash;
  let m, view = "page";
  if (setupNeeded()) {
    setDocs(null);
    document.body.dataset.view = "page";
    renderSetup();
    return;
  }
  document.body.classList.remove("setup-mode");
  const course = hash.match(/^#\/course\/(\d+)/);
  if (course) state.scope = Number(course[1]);
  else if (/^(#\/?)?$/.test(hash)) state.scope = null;  // other pages keep the list you came from
  if (!hash.startsWith("#/task/")) setDocs(hash.startsWith("#/file/") ? null : viewKey());
  if (hash.startsWith("#/settings")) {
    renderCourses("settings");
    renderSettings();
  } else if (hash.startsWith("#/grades")) {
    renderCourses("grades");
    renderGrades();
  } else if ((m = hash.match(/^#\/task\/(\d+)/))) {
    view = "task";
    renderCourses(state.scope);
    renderTask(Number(m[1]));
  } else if ((m = hash.match(/^#\/quiz\/(\d+)/))) {
    renderQuiz(Number(m[1]));
  } else if ((m = hash.match(/^#\/discussion\/(\d+)/))) {
    renderDiscussion(Number(m[1]));
  } else if ((m = hash.match(/^#\/file\/(\d+)/))) {
    view = "file";
    renderFile(Number(m[1]));
  } else if ((m = hash.match(/^#\/course\/(\d+)\/page\/(.+)$/))) {
    renderCourses(Number(m[1]));
    renderPage(Number(m[1]), decodeURIComponent(m[2]));
  } else if ((m = hash.match(/^#\/course\/(\d+)(?:\/(\w+))?/))) {
    const id = Number(m[1]);
    const tab = TABS.some(([key]) => key === m[2]) ? m[2] : "tasks";
    if (tab === "tasks") view = "overview";
    renderCourses(id);
    renderCourse(id, tab);
  } else {
    view = "overview";
    renderCourses(null);
    renderUpcoming();
  }
  document.body.dataset.view = view;  // narrow windows show the task list only under an overview
  renderTaskList();
  if (route.shown !== hash) { main().scrollTop = 0; window.scrollTo(0, 0); }  // redrawn after a sync: stay where you are
  route.shown = hash;
  setNav(false);
}

// ---------- page chrome: tab title, focus, course list on narrow screens, shortcuts ----------
// The tab's title follows the view's heading (views fill in later when they fetch, so watch for it).
new MutationObserver(() => {
  const h1 = main().querySelector("h1");
  const title = h1 ? `${h1.textContent.trim()} · EasyCanvas` : "EasyCanvas";
  if (document.title !== title) document.title = title;
}).observe(main(), { childList: true, subtree: true });

// On smaller windows the menu is a drawer: a dialog while open, with the rest of the page inert (so
// keyboard and screen-reader users stay inside it) and focus back on the Courses button when it closes.
const narrow = matchMedia("(max-width: 1299px)");  // the same number is in style.css

function setNav(open) {
  const nav = document.getElementById("rail"), menu = document.getElementById("menu-button");
  const wasOpen = document.body.classList.contains("nav-open");
  open = open && document.body.classList.contains("drawer-nav");
  if (open === wasOpen) return;
  document.body.classList.toggle("nav-open", open);
  menu.setAttribute("aria-expanded", String(open));
  for (const id of ["find", "list", "main", "side"]) document.getElementById(id).inert = open;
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

// The menu is a drawer when the window is too small for it, or when the documents have been given its room.
function placeNav() {
  document.body.classList.toggle("drawer-nav", narrow.matches || document.body.classList.contains("docs-wide"));
  setNav(false);
}

const SHORTCUTS = [["/", "Search"], ["u", "Upcoming"], ["g", "Grades"], ["j k", "Next or previous task in the list"],
                   ["[ ]", "Previous or next document on a task, or tab in a course"],
                   ["Esc", "Close the search or the menu, or go back to the list of material"]];

function setupChrome() {
  document.getElementById("menu-button").addEventListener("click", () => setNav(!document.body.classList.contains("nav-open")));
  document.getElementById("skip").addEventListener("click", () => main().focus());
  document.querySelector("#rail .drawer-close").addEventListener("click", () => setNav(false));
  document.getElementById("nav-backdrop").addEventListener("click", () => setNav(false));  // a tap beside it
  narrow.addEventListener("change", placeNav);
  placeNav();
  // after following a link, start reading at the new view (keyboard and screen readers), not at the old link
  window.addEventListener("hashchange", () => { if (!document.activeElement?.closest?.(".search")) main().focus({ preventScroll: true }); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.classList.contains("nav-open")) { setNav(false); return; }
    if (e.key === "Escape" && document.body.classList.contains("docs-open") && !e.target.closest?.(".search, dialog")) {
      if (docs.list) showDocList(); else closeAllDocs();
      return;
    }
    const t = e.target;
    if (e.ctrlKey || e.metaKey || e.altKey || t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.closest?.("dialog")) return;
    if (e.key === "u") location.hash = "#/";
    else if (e.key === "g") location.hash = "#/grades";
    else if (e.key === "j" || e.key === "k") stepTask(e.key === "j" ? 1 : -1);
    else if ((e.key === "[" || e.key === "]") && docsShown() && docs.list) stepDoc(e.key === "]" ? 1 : -1);
    else if (e.key === "[" || e.key === "]") {
      const tabs = [...main().querySelectorAll(".tabs a")];
      const at = tabs.findIndex((a) => a.classList.contains("active"));
      const next = tabs[at + (e.key === "]" ? 1 : -1)];
      if (at >= 0 && next) location.hash = next.getAttribute("href");
    }
  });
}

// ---------- data and sync ----------
// Something half-written that a redraw would throw away: a hand-in, a quiz, a form in Settings, any box you're typing in
function editing() {
  const at = document.activeElement;
  return location.hash.startsWith("#/settings") || Boolean(main().querySelector(".quiz-form, .handin textarea"))
    || (main().contains(at) && at.matches("input, textarea, select"));
}

// What leaving or closing the app's tab would lose: something half-written, or the app itself when Chrome's PDF viewer
// follows a link in a PDF (files.js). Such a link has to be clicked, so only a PDF that has the focus counts.
function losesSomething() {
  const written = [...document.querySelectorAll(".handin textarea, .handin input[type=url], .bug-dialog textarea")].some((x) => x.value.trim());
  return written || Boolean(document.querySelector(".handin-files li")) || Boolean(document.activeElement?.matches("iframe.pdf:not([sandbox])"));
}

// background: the data changed by itself (a sync), so what you're in the middle of stays as it is
async function load(background = false) {
  state.status = await api("/api/status");
  if (setupNeeded()) { route(); return; }
  const version = state.status.data_version;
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
  state.dataVersion = version;
  if (background && editing()) {
    renderCourses(location.hash.startsWith("#/settings") ? "settings" : state.scope);
    renderTaskList();
  } else route();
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
  trouble.error = s.running ? "" : s.error || "";
  showTrouble();
}

// When the menu is a drawer, its sync status can't be seen: what's wrong is then said above the list as well, so old
// deadlines never look current.
const trouble = { error: "", signedOut: false };
function showTrouble() {
  const text = trouble.error || (trouble.signedOut ? "You're signed out of Canvas. What you see here may be old." : "");
  const said = document.querySelector("#sync-alert span");
  if (said.textContent !== text) said.textContent = text;  // screen readers read it out each time it's set
  document.getElementById("sync-alert").classList.toggle("on", Boolean(text));
  document.querySelector("#sync-alert button").hidden = !trouble.signedOut;
}

// Signed out of Canvas: what's cached stays readable, and signing in is one press away.
function showSignedOut(on) {
  document.getElementById("sign-in-button").hidden = !on;
  if (state.status) state.status.signed_out = on;
  trouble.signedOut = Boolean(on);
  showTrouble();
}

let signingIn = false;
function signInToCanvas() {
  signingIn = true;
  window.open(state.status.base_url, "_blank", "noopener");
}

async function startSync() {
  const { sync } = await post("/api/sync");
  state.wasSyncing = true;
  showSignedOut(false);
  showSync(sync);
  pollSync();
}

let pollTimer = null;
async function pollSync() {
  clearTimeout(pollTimer);  // only ever one of these at a time
  try {
    const status = await api("/api/status");
    const { sync } = status;
    const wasNeeded = setupNeeded();
    state.status = status;
    showSync(sync);
    showSignedOut(status.signed_out);
    const changed = status.data_version !== state.dataVersion;  // by any sync since the last load(), also another tab's
    if (setupNeeded()) {
      if (!wasNeeded) route(); // forgotten, or not allowed to read Canvas any more
    // first sync: show each course as soon as it has arrived, instead of an empty page for minutes
    } else if (sync.running ? changed && !sync.finished_at : changed || state.wasSyncing) await load(true);
    state.wasSyncing = sync.running;
    pollTimer = setTimeout(pollSync, sync.running ? 1000 : 10000);
  } catch (e) {
    document.getElementById("sync-status").textContent = e.message;
    pollTimer = setTimeout(pollSync, 5000);
  }
}

document.getElementById("sync-button").addEventListener("click", startSync);
document.getElementById("sign-in-button").addEventListener("click", signInToCanvas);
document.querySelector("#sync-alert button").addEventListener("click", signInToCanvas);
window.addEventListener("beforeunload", (e) => { if (losesSomething()) e.preventDefault(); });  // the browser asks
window.addEventListener("focus", () => {  // back from signing in to Canvas in another tab: finish what the sign-out stopped
  if (signingIn && !setupNeeded()) { signingIn = false; startSync(); }
});
window.addEventListener("hashchange", route);
setupSearch();
setupChrome();
setupFeedback();
load().then(pollSync).catch((e) => {
  fill(main(), el("p", { class: "error" }, `Could not load: ${e.message}`));
});
