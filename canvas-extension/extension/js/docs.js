"use strict";
// docs.js: The document pane at the right. On a task page it holds the task's material: a list with the reasons,
// and a tab per document. Anywhere else it opens when you follow a link to a file. Documents you've opened stay
// loaded while you're on the same task, so swapping between them keeps your place in each.

// A document is { type: "file", id, name } or { type: "page", course_id, url, name }.
const docs = {
  key: null,          // what the pane belongs to, e.g. "task:12"; another key starts over
  tabs: [],           // documents; own: part of the task's material (always has a tab)
  active: null,       // the document shown (its docKey), or null for the material list
  list: null,         // the task's material list (an element), or null outside tasks
  tool: null,         // makes a button for the bar while a document is open (Rank with AI), or null
  panels: new Map(),  // docKey -> element, for the documents opened here
  last: new Map(),    // key -> the document last shown there (null: the list), to come back to
  wide: false,
};
try { docs.wide = localStorage.getItem("docsWide") === "1"; } catch (e) { /* private window */ }

const MAX_OPEN_DOCS = 6;  // the ones shown longest ago are unloaded after that
const roomy = matchMedia("(min-width: 1000px)");  // room for the pane; the same number is in style.css

const docKey = (d) => (d.type === "file" ? `file:${d.id}` : `page:${d.course_id}:${d.url}`);
const docHref = (d) => (d.type === "file" ? `#/file/${d.id}` : pageUrl(d.course_id, d.url));

function docFromHref(href) {
  let m = (href || "").match(/^(?:\/index\.html)?#\/file\/(\d+)$/);
  if (m) return { type: "file", id: Number(m[1]) };
  m = (href || "").match(/^(?:\/index\.html)?#\/course\/(\d+)\/page\/(.+)$/);
  return m ? { type: "page", course_id: Number(m[1]), url: decodeURIComponent(m[2]) } : null;
}

// Called by every view: what the pane belongs to now. The same key again (the page was redrawn) keeps the open
// documents as they are. show: the document to start with when you haven't been here before.
function setDocs(key, { items = [], list = null, show = null, tool = null } = {}) {
  docs.tool = tool;
  const fresh = docs.key !== key;
  if (fresh) {
    docs.key = key;
    docs.tabs = [];
    docs.active = null;
    docs.panels.clear();
    fill(document.getElementById("side"), el("div", { class: "doc-bar" }), el("div", { class: "doc-body" }));
  }
  const own = items.map((d) => ({ ...d, own: true }));
  const known = new Set(own.map(docKey));
  docs.tabs = [...own, ...docs.tabs.filter((d) => !known.has(docKey(d)) && (!d.own || docs.panels.has(docKey(d))))
    .map((d) => ({ ...d, own: false }))];
  if (docs.list !== list) {
    docs.list?.remove();
    docs.list = list;
  }
  placeList();
  if (fresh && list) {
    const start = docs.last.has(key) ? docs.last.get(key) : show;
    if (start && roomy.matches) { openDoc(start, false); return; }
  }
  drawDocs();
}

// The material list lives in the pane, or in the page itself when the window is too narrow for a pane.
function placeList() {
  if (!docs.list) return;
  const home = roomy.matches ? document.querySelector("#side .doc-body") : main().querySelector(".material-slot");
  if (home && docs.list.parentElement !== home) home.prepend(docs.list);
}

function openDoc(d, focus = true) {
  if (!roomy.matches || setupNeeded() || !docs.key || location.hash.startsWith("#/file/")) return false;
  const key = docKey(d);
  if (!docs.tabs.some((x) => docKey(x) === key)) docs.tabs.push({ ...d, own: false });
  docs.active = key;
  docs.last.set(docs.key, d);
  let panel = docs.panels.get(key);
  if (!panel) {
    panel = el("div", { class: "doc-panel" });
    document.querySelector("#side .doc-body").append(panel);
    if (d.type === "file") renderFile(d.id, panel); else renderPage(d.course_id, d.url, panel);
  }
  docs.panels.delete(key);  // last in the map: shown most recently
  docs.panels.set(key, panel);
  for (const [old, node] of docs.panels) {
    if (docs.panels.size <= MAX_OPEN_DOCS) break;
    node.remove();
    docs.panels.delete(old);
  }
  drawDocs();
  if (focus) document.querySelector("#side .doc-tab[aria-pressed=true]")?.focus({ preventScroll: true });
  return true;
}

function showDocList() {
  docs.active = null;
  docs.last.set(docs.key, null);
  drawDocs();
}

function closeDoc(d) {
  const key = docKey(d), at = docs.tabs.findIndex((x) => docKey(x) === key);
  if (at < 0) return;
  docs.panels.get(key)?.remove();
  docs.panels.delete(key);
  docs.tabs.splice(at, 1);
  if (docs.active === key) {
    const next = docs.tabs[Math.min(at, docs.tabs.length - 1)];
    if (next) { openDoc(next); return; }
    showDocList();
    if (!docsShown()) main().focus({ preventScroll: true });
    return;
  }
  drawDocs();
}

function closeAllDocs() {  // outside a task: puts the pane away
  const had = document.getElementById("side").contains(document.activeElement);
  setDocs(null);
  setDocs(viewKey());
  if (had) main().focus({ preventScroll: true });
}

// The next or previous document (the [ and ] keys); the material list comes before the first one.
function stepDoc(by) {
  const keys = [...(docs.list ? [null] : []), ...docs.tabs.map(docKey)];
  const at = keys.indexOf(docs.active) + by;
  if (at < 0 || at >= keys.length) return;
  if (keys[at] === null) showDocList(); else openDoc(docs.tabs.find((d) => docKey(d) === keys[at]), false);
}

const docsShown = () => roomy.matches && !setupNeeded() && Boolean(docs.key) && Boolean(docs.list || docs.tabs.length);

function drawDocs() {
  const side = document.getElementById("side"), shown = docsShown();
  side.hidden = !shown;
  document.body.classList.toggle("docs-open", shown);
  document.body.classList.toggle("docs-wide", shown && docs.wide);
  placeNav();  // main.js
  const bar = side.querySelector(".doc-bar");
  if (!shown || !bar) return;
  if (docs.list) docs.list.hidden = docs.active !== null;
  for (const [key, node] of docs.panels) node.hidden = key !== docs.active;
  const hadFocus = bar.contains(document.activeElement);
  const current = docs.tabs.find((d) => docKey(d) === docs.active);
  const tab = (d) => {
    const on = docKey(d) === docs.active;
    return el("span", { class: `doc-tab-wrap${on ? " on" : ""}` },
      el("button", { type: "button", class: "doc-tab", "aria-pressed": String(on), title: d.name || "", onclick: () => openDoc(d) },
        el("span", {}, d.name || "Opening…")),
      d.own ? null : el("button", { type: "button", class: "doc-close", "aria-label": `Close ${d.name || "this document"}`,
                                    onclick: () => closeDoc(d) }, "×"));
  };
  fill(bar,
    el("div", { class: "doc-tabs", role: "group", "aria-label": "Documents" },
      docs.list ? el("span", { class: `doc-tab-wrap${docs.active === null ? " on" : ""}` },
        el("button", { type: "button", class: "doc-tab", "aria-pressed": String(docs.active === null), onclick: showDocList }, "All material")) : null,
      docs.tabs.map(tab)),
    el("div", { class: "doc-tools" },
      current && docs.tool ? docs.tool() : null,
      current ? el("a", { href: docHref(current), class: "doc-page-link" }, "Open as page") : null,
      el("button", { type: "button", class: "quiet", "aria-pressed": String(docs.wide), title: "Give the documents more room, or show the task list again",
                     onclick: toggleWide }, docs.wide ? "Show tasks" : "More room"),
      docs.list ? null : button("Close", closeAllDocs, "quiet")));
  const active = bar.querySelector(".doc-tab[aria-pressed=true]");
  active?.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (hadFocus) active?.focus({ preventScroll: true });
}

function toggleWide() {
  docs.wide = !docs.wide;
  try { localStorage.setItem("docsWide", docs.wide ? "1" : "0"); } catch (e) { /* private window */ }
  drawDocs();
}

// a document says what it's called once it has loaded (a link in a text only has a number)
function nameDoc(d, name) {
  const tab = docs.tabs.find((x) => docKey(x) === docKey(d));
  if (tab && tab.name !== name) { tab.name = name; drawDocs(); }
}

// A click on a link to a file (in the app, or inside a Canvas text frame) opens it in the pane. Links to Canvas
// pages do the same on a task, so you never leave it to read something.
function docLinkClick(e) {
  if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest && e.target.closest("a[href]");
  if (!a || a.closest(".doc-page-link, .crumbs, #task-list, #search-results")) return;
  const d = docFromHref(a.getAttribute("href"));
  if (!d || (d.type === "page" && !docs.key?.startsWith("task:"))) return;
  if (openDoc(d)) e.preventDefault();
}
document.addEventListener("click", docLinkClick);
roomy.addEventListener("change", () => {  // the list moves between the page and the pane; nothing is redrawn
  if (docs.list) docs.list.hidden = false;
  placeList();
  drawDocs();
});
