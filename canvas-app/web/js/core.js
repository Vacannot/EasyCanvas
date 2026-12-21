"use strict";
// Canvas study app, split into plain scripts that share one global scope, loaded in order by index.html
// (core.js first, main.js last). No build step. Everything reads the local cache through the app's
// own API. Canvas HTML arrives cleaned by the server and is shown only inside sandboxed frames
// (contentFrame), never put into this page directly.
// core.js: State, shared helpers and small building blocks used by every view.

const state = {
  courses: [], tasks: [], announcements: [], updated: [], hidden: { tasks: [], courses: [] },
  material: {}, scope: null, showHidden: false, onlyDownloaded: false, wasSyncing: false,
  status: null, // the last /api/status answer
  // scope: the course whose tasks the list shows (list.js), or null for all current courses
  changes: [], notifyChanges: false, // what's new since you last looked (changes.js)
};

const TABS = [["tasks", "Overview"], ["modules", "Modules"], ["pages", "Pages"], ["files", "Files"],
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
  for (const c of children.flat(Infinity)) {  // lists inside lists too (a view may return sections per folder)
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
  const look = frameLook();  // theme.js: light or dark, and the user's colours
  frame.srcdoc = `<!doctype html><html${look.attr}><head><meta charset="utf-8"><link rel="stylesheet" href="/content.css">${look.style}</head><body>${html}</body></html>`;
  frame.addEventListener("load", () => {
    const doc = frame.contentDocument;
    if (!doc) return;
    showLook();  // the look may have changed while it loaded
    doc.addEventListener("click", (e) => docLinkClick(e));  // file links open in the document pane (docs.js)
    // the content's own height (scrollHeight is never less than the frame, so short texts never shrank)
    const fit = () => {
      if (!frame.offsetParent) return;  // in a document tab that isn't shown: it's measured again when it is
      frame.style.height = `${Math.ceil(doc.documentElement.getBoundingClientRect().height) + 4}px`;
    };
    fit();
    new ResizeObserver(fit).observe(doc.body);
  });
  return frame;
}

function scrollBox(label, table) {
  return el("div", { class: "table-wrap", tabindex: "0", role: "region", "aria-label": label }, table);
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

// ---------- the app's own pop-ups ----------
// Used instead of the browser's confirm() and alert(), which a user can switch off for a site (they then
// return false / do nothing at once, and the app couldn't ask anything). The text's first paragraph (up to a
// blank line) is the heading, the rest the explanation.
// ask(): resolves to true for the OK button, false for Cancel, Esc or a click outside.
//   opts.ok: the OK button's words; opts.danger: a red OK button, and Cancel has the focus.
function ask(text, opts = {}) {
  return appDialog(text, opts, true);
}

// tell(): just a message with OK. Resolves when it's closed.
function tell(text, opts = {}) {
  return appDialog(text, opts, false);
}

function appDialog(text, { ok = "OK", danger = false } = {}, withCancel) {
  return new Promise((resolve) => {
    const [head, ...rest] = String(text).split(/\n\s*\n/);
    const id = `app-dialog-${Date.now()}`;
    const dlg = el("dialog", { class: "app-dialog", "aria-labelledby": id, role: withCancel ? "alertdialog" : "dialog" });
    let answer = false;
    const done = (value) => { answer = value; dlg.close(); };
    const okButton = button(ok, () => done(true), danger ? "danger" : "primary");
    const cancel = withCancel ? button("Cancel", () => done(false)) : null;
    dlg.append(
      el("h2", { id }, head),
      ...rest.map((p) => el("p", {}, p)),
      el("div", { class: "toolbar" }, okButton, cancel));
    dlg.addEventListener("click", (e) => { if (e.target === dlg) done(false); });  // the backdrop
    dlg.addEventListener("close", () => { dlg.remove(); resolve(withCancel ? answer : undefined); });
    document.body.append(dlg);
    dlg.showModal();
    (danger && cancel ? cancel : okButton).focus();
  });
}
