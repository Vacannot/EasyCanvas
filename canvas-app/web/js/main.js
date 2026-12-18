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
