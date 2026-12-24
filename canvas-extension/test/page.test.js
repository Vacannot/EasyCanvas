// The page's own rules (a port of PageTests in the Python app's test_app.py), and what the extension may contain
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const root = new URL("../extension/", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8").replaceAll("\r\n", "\n"); // Git on Windows writes \r\n
const scripts = readdirSync(new URL("js/", root)).filter((n) => n.endsWith(".js")).sort();
const modules = readdirSync(new URL("backend/", root)).filter((n) => n.endsWith(".js")).sort();
const code = (text) => text.split("\n").map((l) => l.replace(/(^|\s)\/\/.*$/, "")).join("\n");
const themes = () => JSON.parse(read("js/theme.js").match(/^const PRESETS = (\{.*?^\});/ms)[1]);

test("no browser pop-ups: they can be switched off, and then the app couldn't ask", () => {
  for (const name of scripts) assert.doesNotMatch(code(read(`js/${name}`)), /(?<![.\w])(window\.)?(confirm|alert|prompt)\s*\(/, name);
});

test("every script is loaded, in the right order", () => {
  const html = read("index.html");
  const loaded = [...html.matchAll(/<script src="js\/([\w.]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...loaded].sort(), scripts);
  assert.deepEqual([loaded[0], loaded[1], loaded.at(-1)], ["theme.js", "core.js", "main.js"]);
  assert.match(html, /js\/main\.js"><\/script>\s*<script type="module" src="backend\/main\.js">/);
});

test("the window widths in the styles and the scripts agree", () => {
  assert.ok(read("style.css").includes("@media (max-width: 999px)"));
  assert.ok(read("js/docs.js").includes("(min-width: 1000px)"));
  assert.ok(read("js/main.js").includes("(max-width: 1299px)"));
});

test("colours only come from tokens.css", () => {
  const known = new Set(Object.keys(themes().workbench.light));
  for (const name of ["style.css", "content.css"]) {
    const css = read(name).replace(/\/\*.*?\*\//gs, "");
    assert.deepEqual(css.match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(|(?<![\w-])(?:white|black)(?![\w-])/g), null, name);
    for (const [, used] of css.matchAll(/var\(--([\w-]+)/g)) assert.ok(known.has(used) || ["font", "badge"].includes(used), `${name}: --${used}`);
  }
});

test("the default theme is the one in tokens.css", () => {
  const [light, dark, chosen] = read("tokens.css").split(/@media|:root\[data/)
    .map((block) => Object.fromEntries([...block.matchAll(/--([\w-]+): (#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]])));
  assert.deepEqual(light, themes().workbench.light);
  assert.deepEqual(dark, themes().workbench.dark);
  assert.deepEqual(chosen, dark);
});

test("the ready-made themes are readable", () => {
  const light = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const pairs = JSON.parse(read("js/appearance.js").match(/const READABLE = (\[.*?\]);/s)[1]);
  const all = themes();
  for (const [name, theme] of Object.entries(all)) {
    for (const look of ["light", "dark"]) {
      const c = { ...all.workbench[look], ...theme[look] };
      for (const [a, b] of pairs) {
        const [hi, lo] = [light(c[a]), light(c[b])].sort((x, y) => y - x);
        assert.ok((hi + 0.05) / (lo + 0.05) >= 4.5, `${name} ${look}: ${a} on ${b}`);
      }
    }
  }
});

test("the page asks the backend, never the web, and every address it asks for exists", () => {
  const routes = new Set();
  for (const name of modules) for (const m of read(`backend/${name}`).matchAll(/"(\/api\/[\w/-]+)"/g)) routes.add(m[1]);
  for (const name of scripts) {
    const text = code(read(`js/${name}`));
    assert.doesNotMatch(text, /\bfetch\(|XMLHttpRequest/, name);
    for (const m of text.matchAll(/["'`](\/api\/[\w/-]+)/g)) assert.ok(routes.has(m[1]), `${name} asks for ${m[1]}`);
  }
});

test("only groups, quizzes and hand-ins can change anything in Canvas", () => {
  for (const name of modules) {
    const text = code(read(`backend/${name}`));
    if (!["groups.js", "quizzes.js", "handin.js"].includes(name)) assert.doesNotMatch(text, /\.(send|uploadFile)\(/, name);
    if (!["canvas.js", "ai.js"].includes(name)) assert.doesNotMatch(text, /(?<![.\w])fetch\(/, `${name}: requests go through canvas.js or ai.js`);
    assert.doesNotMatch(text, /\beval\(|new Function\(|\bimportScripts\(|https?:\/\/[^"'`]*\.js["'`]/, name);
  }
});

test("the manifest works for both browsers and names files that exist", () => {
  const m = JSON.parse(read("manifest.json"));
  assert.equal(m.manifest_version, 3);
  assert.deepEqual(m.background.scripts, [m.background.service_worker]);
  for (const p of [m.background.service_worker, ...Object.values(m.icons), ...Object.values(m.action.default_icon)]) assert.ok(readFileSync(new URL(p, root)).length, p);
  assert.match(m.content_security_policy.extension_pages, /script-src 'self';/);
  assert.ok(m.browser_specific_settings.gecko.id);
  assert.ok(!m.permissions.includes("storage"), "IndexedDB and localStorage need no permission");
  assert.ok(!m.browser_specific_settings.gecko_android, "not until it has been tried on a phone");
  assert.ok(!m.host_permissions.some((h) => h.includes("127.0.0.1") || h.includes("*://")), "nothing broad, no test hosts");
});

test("the styles that keep things inside the window", () => {
  const css = read("style.css"), narrow = css.slice(css.indexOf("@media (max-width: 999px)"));
  assert.match(css, /^#main \{[^}]*position: relative/m, "nothing inside the page can make the window scroll");
  assert.match(narrow, /\.search \{ position: static; \}/);
  assert.match(narrow, /#search-results \{ left: 1rem; right: 1rem; width: auto; \}/);
  for (const name of scripts) assert.doesNotMatch(read(`js/${name}`), /type: "file"[^)]*visually-hidden/, `${name}: an invisible Tab stop`);
});

test("the README names what isn't supported", () => {
  assert.match(readFileSync(new URL("../README.md", root), "utf8"), /Not supported: .*first-party isolation/);
});

// ---------- the page's scripts, running in a small stand-in for a browser ----------
// Just enough of a document for the scripts to draw in. What it looks like and real clicks: test/e2e/app.mjs.
const PART = /:not\(\[([\w-]+)\]\)|\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]|([.#]?)([\w-]+)/g;
const fits = (node, step) => [...step.matchAll(PART)].every(([, not, attr, value, mark, word]) => {
  if (not) return !node.hasAttribute(not);
  if (attr) return node.hasAttribute(attr) && (value === undefined || node.getAttribute(attr) === value);
  if (mark) return mark === "#" ? node.getAttribute("id") === word : node.classList.contains(word);
  return node.tagName === word.toUpperCase();
});
const matches = (n, selector) => selector.split(",").some((one) => {
  const steps = one.replace(/>/g, " ").trim().split(/\s+/);
  if (!fits(n, steps.pop())) return false;
  let up = n.parentElement;
  for (const step of steps.reverse()) {
    while (up && !fits(up, step)) up = up.parentElement;
    if (!up) return false;
    up = up.parentElement;
  }
  return true;
});

class FakeNode {
  constructor(doc, tag) { Object.assign(this, { doc, tagName: tag.toUpperCase(), attrs: new Map(), childNodes: [], parentElement: null, heard: {}, value: "" }); }
  get children() { return this.childNodes.filter((c) => c.tagName !== "#TEXT"); }
  get isConnected() { return this.doc.documentElement.contains(this); }
  get textContent() { return this.tagName === "#TEXT" ? this.text : this.childNodes.map((c) => c.textContent).join(""); }
  set textContent(t) { this.replaceChildren(...(t === "" ? [] : [String(t)])); }
  get className() { return this.getAttribute("class") || ""; }
  set className(v) { this.setAttribute("class", v); }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean);
    const toggle = (x, on = !list().includes(x)) => { this.className = [...list().filter((y) => y !== x), ...(on ? [x] : [])].join(" "); };
    return { contains: (x) => list().includes(x), add: (x) => toggle(x, true), remove: (x) => toggle(x, false), toggle };
  }
  get dataset() {
    const name = (k) => `data-${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
    return new Proxy({}, { get: (_, k) => this.getAttribute(name(k)) ?? undefined, set: (_, k, v) => { this.setAttribute(name(k), v); return true; },
      deleteProperty: (_, k) => { this.removeAttribute(name(k)); return true; } });
  }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === "value") this.value = String(v); }
  removeAttribute(k) { this.attrs.delete(k); }
  hasAttribute(k) { return this.attrs.has(k); }
  append(...nodes) {
    for (const n of nodes) {
      const node = n instanceof FakeNode ? n : Object.assign(new FakeNode(this.doc, "#text"), { text: String(n) });
      node.remove();
      node.parentElement = this;
      this.childNodes.push(node);
    }
  }
  prepend(...nodes) { this.append(...nodes, ...this.childNodes); }
  replaceChildren(...nodes) { for (const c of [...this.childNodes]) c.remove(); this.append(...nodes); }
  remove() {
    if (this.contains(this.doc.activeElement)) this.doc.activeElement = this.doc.body;
    if (this.parentElement) this.parentElement.childNodes = this.parentElement.childNodes.filter((c) => c !== this);
    this.parentElement = null;
  }
  contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
  matches(s) { return this.tagName !== "#TEXT" && matches(this, s); }
  closest(s) { return this.matches(s) ? this : this.parentElement?.closest(s) ?? null; }
  querySelectorAll(s) { return this.childNodes.flatMap((c) => [...(c.matches(s) ? [c] : []), ...c.querySelectorAll(s)]); }
  querySelector(s) { return this.querySelectorAll(s)[0] ?? null; }
  addEventListener(type, run) { (this.heard[type] ||= []).push(run); }
  removeEventListener(type, run) { this.heard[type] = (this.heard[type] || []).filter((r) => r !== run); }
  fire(type) {
    const e = { type, target: this, button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const run of this.heard[type] || []) run(e);
    return e;
  }
  click() { this.fire("click"); }
  focus() { if (this.isConnected && !this.disabled) this.doc.activeElement = this; }
  get disabled() { return Boolean(this.off); }
  set disabled(on) { this.off = on; if (on && this.doc.activeElement === this) this.doc.activeElement = this.doc.body; }  // as in browsers
  get hidden() { return this.hasAttribute("hidden"); }
  set hidden(on) { if (on) this.setAttribute("hidden", ""); else this.removeAttribute("hidden"); }
  showModal() {}
  close() { this.fire("close"); }
  scrollIntoView() {}
}

const soon = (ms = 20) => new Promise((r) => setTimeout(r, ms));
async function until(check, what) {
  for (let i = 0; i < 400; i++) { if (check()) return; await soon(5); }
  assert.fail(`waited for: ${what}`);
}

/** The page with its scripts, on a backend that answers from `answers`: {"/api/…": value or (body, query) => value}. */
async function openPage(answers = {}, { hash = "", scheme = "chrome-extension", blob = () => new Blob(["x"]), narrow = false } = {}) {
  const doc = { title: "" }, asked = [], permissions = [];
  const downloads = { list: [], shown: [], refuse: () => false };
  const listener = (heard = {}) => ({ heard, addEventListener: (type, run) => { (heard[type] ||= []).push(run); },
    removeEventListener: (type, run) => { heard[type] = (heard[type] || []).filter((x) => x !== run); } });
  const tag = (name) => new FakeNode(doc, name), root_ = tag("html");
  Object.assign(doc, listener(), { documentElement: root_, head: tag("head"), body: tag("body"), createElement: tag, contains: (n) => root_.contains(n),
    querySelector: (s) => root_.querySelector(s), querySelectorAll: (s) => root_.querySelectorAll(s), getElementById: (id) => root_.querySelector(`#${id}`) });
  root_.append(doc.head, doc.body);
  doc.activeElement = doc.body;
  let at = doc.body;  // index.html's own elements
  for (const [, end, name, rest] of read("index.html").replace(/<!--.*?-->|<script.*?<\/script>/gs, "").split("<body>")[1].matchAll(/<(\/?)([a-z]\w*)([^>]*)>/g)) {
    if (end) { if (at !== doc.body) at = at.parentElement; continue; }
    const node = tag(name);
    for (const [, k, v] of rest.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) node.setAttribute(k, v ?? "");
    at.append(node);
    if (name !== "input") at = node;
  }
  const addresses = new Set(), saved = new Map();
  class PageURL extends URL {
    static createObjectURL() { const a = `blob:${Math.random()}`; addresses.add(a); return a; }
    static revokeObjectURL(a) { addresses.delete(a); }
  }
  const chrome = {
    runtime: { getURL: (p) => `${scheme}://app/${p}` },
    permissions: { request: async ({ origins }) => { permissions.push(...origins); return true; } },
    downloads: {
      download: async ({ filename }) => {
        if (downloads.refuse(filename)) throw new Error("Invalid filename");
        const id = downloads.list.length + 1;
        downloads.list.push({ id, filename: `C:/Downloads/${filename}`, state: "complete", exists: true });
        return id;
      },
      search: async ({ id }) => downloads.list.filter((d) => d.id === id),
      show: async (id) => { downloads.shown.push(downloads.list.find((d) => d.id === id).filename); },
    } };
  const win = { ...listener(), document: doc, chrome, console, Blob, URLSearchParams, URL: PageURL, Node: FakeNode, navigator: {}, location: { hash },
    scrollTo() {}, clearTimeout, setTimeout: (run, ms) => setTimeout(run, ms).unref(), matchMedia: () => ({ matches: narrow, addEventListener() {} }),
    localStorage: { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, String(v)), removeItem: (k) => saved.delete(k) },
    MutationObserver: class { observe() {} }, ResizeObserver: class { observe() {} } };
  win.window = win;
  vm.createContext(win);
  const run = (text, filename) => vm.runInContext(text, win, { filename });
  for (const [, name] of read("index.html").matchAll(/<script src="js\/([\w.]+)"/g)) run(read(`js/${name}`), name);
  const all = {
    "/api/status": { sync: { running: false, finished_at: 1 }, base_url: "https://canvas.example", setup: { needed: null }, account: "Ada", data_version: 1 },
    "/api/courses": { courses: [] }, "/api/tasks": { tasks: [] }, "/api/announcements": { announcements: [] }, "/api/updated": { files: [] },
    "/api/hidden": { tasks: [], courses: [] }, "/api/changes": { changes: [], notify: false }, ...answers };
  const request = async (method, address, body) => {
    const [path, query] = address.split("?");
    asked.push({ method, path, body });
    if (!(path in all)) return { status: 404, body: { error: `no answer for ${path}` } };
    const value = typeof all[path] === "function" ? await all[path](body, new URLSearchParams(query)) : all[path];
    return value.status >= 400 ? value : { status: 200, body: structuredClone(value) };
  };
  for (const ready of win.heard["easycanvas-backend"]) ready({ detail: { request, fileBlob: async (path) => blob(path) } });
  const count = (path) => asked.filter((a) => a.path === path).length;
  await until(() => count("/api/status") >= 2, "the first load");
  return { win, doc, asked, permissions, downloads, addresses, answers: all, run, count, find: doc.querySelector,
    text: () => doc.getElementById("main").textContent, go: (h) => { win.location.hash = h; run("route()"); },
    leaves: () => FakeNode.prototype.fire.call(win, "beforeunload").defaultPrevented,  // true: the browser asks
    button: (words, within = "body") => doc.querySelectorAll(`${within} button`).find((b) => b.textContent === words) };
}

const fileAnswer = (id, name, kind) => ({ id, name, course_id: 1, course_name: "Algebra", folder: "", size: 5, locked: false, updated: false,
  modified_at: null, updated_at: null, canvas_url: null, download: kind ? { kind, present: true, fetched_at: 100, old: [], old_copies: 0 } : null });

test("a link in a PDF can't quietly replace the app", async () => {
  const answers = { "/api/file": fileAnswer(7, "Slides.pdf", "pdf") };
  const firefox = await openPage(answers, { scheme: "moz-extension", hash: "#/file/7" });
  await until(() => firefox.find("iframe.pdf"), "the PDF");
  const sandbox = firefox.find("iframe.pdf").getAttribute("sandbox");
  assert.match(sandbox, /allow-scripts allow-same-origin/);
  assert.doesNotMatch(sandbox, /top-navigation/);
  assert.match(firefox.text(), /To follow a link in the PDF, hold Ctrl/);
  firefox.find("iframe.pdf").focus();
  assert.equal(firefox.leaves(), false, "nothing to ask: the sandbox stops it");

  const chrome = await openPage(answers, { hash: "#/file/7" });  // its PDF viewer refuses to work in a sandbox
  await until(() => chrome.find("iframe.pdf"), "the PDF");
  assert.equal(chrome.find("iframe.pdf").getAttribute("sandbox"), null);
  assert.equal(chrome.leaves(), false, "nothing clicked in the PDF");
  chrome.find("iframe.pdf").focus();
  assert.equal(chrome.leaves(), true);
  chrome.run(`fill(main(), "Another view")`);
  assert.equal(chrome.leaves(), false, "no PDF any more");
});

test("leaving asks first while a hand-in is half-written", async () => {
  const p = await openPage();
  p.run(`main().append(el("section", { class: "handin" }, el("textarea"), el("input", { type: "url" }), el("ul", { class: "handin-files" })))`);
  assert.equal(p.leaves(), false, "nothing written yet");
  p.find(".handin textarea").value = "My answer";
  assert.equal(p.leaves(), true);
  p.find(".handin textarea").value = " ";
  assert.equal(p.leaves(), false);
  p.run(`document.querySelector(".handin-files").append(el("li", {}, "answer.pdf"))`);
  assert.equal(p.leaves(), true, "a picked file");
});

test("names for saved copies: the extension stays, and nothing browsers refuse", async () => {
  const p = await openPage();
  const name = (t) => p.run(`fileName(${JSON.stringify(t)})`), folder = (t) => p.run(`folderName(${JSON.stringify(t)})`);
  assert.equal(name("x".repeat(85) + ".pdf"), "x".repeat(80) + ".pdf");
  assert.equal(name(`${"x".repeat(79)} y.pdf`), "x".repeat(79) + ".pdf", "no space at the cut");
  assert.equal(name("Lecture 1.pdf"), "Lecture 1.pdf");
  assert.equal(name("a\u200bb\u00a0c\u202e.pdf"), "ab c.pdf");
  assert.equal(name('a/b:c?"~.pdf '), "a_b_c___.pdf");
  assert.deepEqual(["con.pdf", "COM1.x.pdf", "aux", "console.pdf"].map(name), ["_con.pdf", "_COM1.x.pdf", "_aux", "console.pdf"]);
  assert.equal(name("...pdf"), "file.pdf");
  assert.equal(name("å😀".repeat(50) + ".docx"), "å😀".repeat(40) + ".docx", "no half characters");
  assert.deepEqual(["Con", "..", `${"y".repeat(79)} z`, "Kurs 1."].map(folder), ["_Con", "Course", "y".repeat(79), "Kurs 1"]);
});

test("a name the browser refuses anyway: saved under a plain one", async () => {
  const p = await openPage();
  p.downloads.refuse = (n) => /desktop|\.url$/.test(n);
  await p.run(`saveCopy("/files/7/view", "desktop.ini", "Algebra")`);
  await p.run(`saveCopy("/files/8/view", "Canvas.url", "Algebra")`);
  assert.deepEqual(p.downloads.list.map((d) => d.filename), ["C:/Downloads/EasyCanvas/Algebra/file-7.ini", "C:/Downloads/EasyCanvas/Algebra/file-8.url.download"]);
  p.downloads.refuse = () => true;
  await assert.rejects(p.run(`saveCopy("/files/7/view", "a.pdf", "Algebra")`), /Invalid filename/);
});

test("show in folder never shows another file, also when the browser's numbers have started again", async () => {
  const p = await openPage();
  p.win.file = fileAnswer(7, "Lecture 1.pdf", "pdf");
  await p.run("showInFolder(file)");
  await p.run("showInFolder(file)");
  assert.equal(p.downloads.list.length, 1, "not saved twice");
  p.downloads.list = [{ id: 1, filename: "C:/Downloads/SOMETHING ELSE.pdf", state: "complete", exists: true }];  // Firefox was restarted
  await p.run("showInFolder(file)");
  assert.equal(p.downloads.list.length, 2);
  p.win.localStorage.setItem("savedCopies", JSON.stringify({ "7|100": 1 }));  // as the first version saved it: only a number
  await p.run("showInFolder(file)");
  assert.equal(p.downloads.list.length, 3);
  assert.ok(p.downloads.shown.length === 4 && p.downloads.shown.every((n) => n.endsWith("/Algebra/Lecture 1.pdf")), String(p.downloads.shown));
});

test("a slow preview doesn't cover what was opened after it", async () => {
  const reads = [];
  const p = await openPage({ "/api/file": (body, q) => (q.get("id") === "8" ? fileAnswer(8, "Code.zip", "zip") : fileAnswer(7, "Slides.pdf", "pdf")),
    "/api/file/zip": { entries: [{ index: 0, name: "slow.txt", kind: "text", size: 1 }, { index: 1, name: "fast.txt", kind: "text", size: 1 }] } },
  { blob: () => new Promise((r) => { reads.push((text) => r(new Blob([text]))); }) });
  p.go("#/file/7");
  await until(() => reads.length === 1, "the PDF's bytes to be asked for");
  p.win.location.hash = "#/grades";
  p.run(`fill(main(), "The grades")`);
  reads[0]("pdf");
  await soon();
  assert.equal(p.text(), "The grades");

  p.go("#/file/8");  // two files inside a zip: the one pressed last is shown
  await until(() => p.button("slow.txt"), "the zip's list");
  p.button("slow.txt").click();
  p.button("fast.txt").click();
  await until(() => reads.length === 3, "both to be read");
  reads[2]("FAST");
  await until(() => p.text().includes("FAST"), "the second one");
  reads[1]("SLOW");
  await soon();
  assert.ok(p.text().includes("FAST") && !p.text().includes("SLOW"));
});

test("data written by a sync this tab didn't see running is loaded", async () => {
  const p = await openPage(), status = p.answers["/api/status"], loads = p.count("/api/tasks");
  await p.run("pollSync()");
  assert.equal(p.count("/api/tasks"), loads, "nothing new");
  status.data_version = 2;  // finished_at is the same, as when the sync ended with an error
  p.answers["/api/tasks"] = { tasks: [{ id: 5, name: "New deadline", course_id: 1, status: "todo" }] };
  await p.run("pollSync()");
  assert.equal(p.run("state.tasks[0].name"), "New deadline");
  await p.run("pollSync()");
  assert.equal(p.count("/api/tasks"), loads + 1, "once");
  status.data_version = 3;
  status.sync.running = true;
  await p.run("pollSync()");
  assert.equal(p.count("/api/tasks"), loads + 1, "a later sync is shown when it's done, not course by course");
  status.sync.finished_at = null;
  await p.run("pollSync()");
  assert.equal(p.count("/api/tasks"), loads + 2, "the first one course by course");
});

test("every picture of a text is shown, however many there are", async () => {
  const p = await openPage();
  p.run(`var text = el("div"); text.defaultView = window;
    for (let i = 0; i < 80; i++) text.append(el("img", { "data-canvas-file": "/files/" + i + "/image" }));
    showPictures(text)`);
  await soon();
  const shown = p.win.text.children.map((i) => i.src);
  assert.equal(new Set(shown).size, 80);
  assert.ok(shown.every((a) => p.addresses.has(a)), "none was taken back");
});

test("signed out and sync errors are said outside the drawer too", async () => {
  const p = await openPage({}, { narrow: true }), status = p.answers["/api/status"];
  const bar = p.find("#sync-alert"), signIn = p.find("#sync-alert button");
  assert.ok(p.find("#find").contains(bar) && !p.find("#rail").contains(bar));
  assert.equal(bar.classList.contains("on"), false);
  Object.assign(status, { signed_out: true, sync: { running: false, finished_at: 1, error: "You're signed out of Canvas." } });
  await p.run("pollSync()");
  assert.ok(bar.classList.contains("on"));
  assert.match(bar.textContent, /You're signed out of Canvas/);
  assert.equal(signIn.hidden, false);
  Object.assign(status, { signed_out: false, sync: { running: false, finished_at: 1, error: "Another account" } });
  await p.run("pollSync()");
  assert.match(bar.textContent, /Another account/);
  assert.equal(signIn.hidden, true);
  status.sync = { running: false, finished_at: 2 };
  await p.run("pollSync()");
  assert.equal(bar.classList.contains("on"), false);
  assert.match(read("style.css"), /^body\.drawer-nav #sync-alert\.on \{ display: flex/m);
});

test("setup: an address without https:// or from a course page works, and the browser's question is explained", async () => {
  const p = await openPage({ "/api/setup": { status: 401, body: { error: "You're not signed in", signed_out: true } } });
  Object.assign(p.answers["/api/status"], { setup: { needed: "missing" }, account: null });
  await p.run("load()");
  const field = p.find("#setup-address");
  assert.equal(field.getAttribute("type"), "text", "the browser's own check of addresses wants https://");
  assert.match(p.text(), /If your browser asks whether EasyCanvas may access your data on that site, choose Allow/);
  field.value = " canvas.kth.se/courses/123?x=1 ";
  p.find("form").fire("submit");
  await until(() => p.text().includes("You're not signed in"), "the answer");
  assert.deepEqual(p.permissions, ["https://canvas.kth.se/*"]);
  assert.equal(p.asked.find((a) => a.path === "/api/setup").body.base_url, "https://canvas.kth.se");
  assert.ok(p.doc.querySelectorAll("form a").some((a) => a.getAttribute("href") === "https://canvas.kth.se"));
  assert.equal(p.run(`schoolAddress("http://127.0.0.1:81/x")`), "http://127.0.0.1:81");
  assert.equal(p.run(`schoolAddress("not an address")`), "not an address");
  assert.equal(p.button("Forget my data…"), undefined, "nothing is stored yet");
});

test("setup: with access taken away there's a way out for another account", async () => {
  const p = await openPage({ "/api/forget": { ok: true, problems: [] } });
  p.answers["/api/status"].setup.needed = "permission";
  await p.run("load()");
  assert.match(p.text(), /The app holds Ada's courses/);
  p.button("Forget my data…").click();
  Object.assign(p.answers["/api/status"], { setup: { needed: "missing" }, account: null });
  p.button("Forget my data", "dialog").click();
  await until(() => p.text().includes("Connect the app to Canvas"), "the first screen");
  assert.equal(p.count("/api/forget"), 1);
});

test("the keyboard focus stays where you are after a dialog and after Download", async () => {
  let have = null;
  const p = await openPage({ "/api/file": () => fileAnswer(7, "Notes.txt", have), "/api/download": () => { have = "text"; return {}; } }, { hash: "#/file/7" });
  await until(() => p.button("Download"), "the file's page");
  p.run(`main().append(action("Delete…", async () => { await ask("Sure?"); }))`);
  const del = p.button("Delete…"), get = p.button("Download");
  del.focus();
  del.click();
  p.button("Cancel", "dialog").click();
  await until(() => del.textContent === "Delete…", "the button to come back");
  assert.equal(p.doc.activeElement, del);
  get.focus();
  get.click();
  await until(() => p.find("pre") && p.doc.activeElement !== p.doc.body, "the file and the focus");
  assert.equal(p.doc.activeElement.textContent, "Notes.txt");
});
