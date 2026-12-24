// Drives REAL Firefox and Chrome for the browser tests, without packages: a throwaway profile in a temporary folder,
// headless, with an unpacked extension loaded. Firefox over WebDriver BiDi, Chrome over DevTools messages on a pipe.
//
//   const b = await launch("firefox", {extension: "…/extension"});     // or "chrome"
//   b.name  b.id  b.origin ("moz-extension://…")  b.version  b.downloads (folder downloads go to)
//   const p = await b.open("/index.html#/settings");                   // "/…" is inside the extension
//   await p.eval((a, b) => a + b, 1, 2);    await p.eval("document.title");   // promises are awaited, errors thrown
//   await p.goto(url); await p.waitFor(() => document.querySelector(".ready"), {timeout: 10000});
//   await p.click("#save");  await p.click("iframe.body >> a.link");   // ">>" goes into a same-origin frame
//   await p.type("input[name=q]", "text", {clear: true});  await p.key("Escape");  await p.key("Control+a");
//   await p.setFiles("input[type=file]", [path]);  await p.setSize(1440, 900);  await p.screenshot("x.png");
//   await p.click("#link", {ctrl: true});
//   p.leave = false;    // Chrome only: answer "Cancel" when the page asks before it's left; p.asked counts the questions
//   await b.answerPrompt(true);    // Firefox only: Chrome gives no way to answer its permission prompt
//   p.console   [{type: "log"|"warn"|"error"|"uncaught", text}]        await p.close();
//   await b.pages();  await b.waitForPage("index.html");  await b.clickToolbarButton();  await b.close();
//
// Only processes started here are ever stopped, by their number. Nothing leaves this computer: every address except
// 127.0.0.1, localhost and *.localhost fails. Set EASYCANVAS_FIREFOX / EASYCANVAS_CHROME if they're installed
// elsewhere.
import {spawn, spawnSync} from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const firstThere = (...paths) => paths.find((p) => p && fs.existsSync(p));
const PROGRAMS = {
  firefox: () => firstThere(process.env.EASYCANVAS_FIREFOX, "C:/Program Files/Mozilla Firefox/firefox.exe",
    "/Applications/Firefox.app/Contents/MacOS/firefox", "/usr/bin/firefox"),
  chrome: () => firstThere(process.env.EASYCANVAS_CHROME, "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"),
};
const COMMAND_TIMEOUT = 60000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The promise's result, or after `ms` null (with `message`: an error). Leaves no timer behind that keeps Node alive.
 * */
function within(promise, ms, message) {
  let timer;
  const late = new Promise((done, failed) => {
    timer = setTimeout(() => message ? failed(new Error(message)) : done(null), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The browser's program, or undefined if it isn't on this computer (tests can then skip). */
export const available = (name) => PROGRAMS[name]();

export async function launch(name, {extension, headless = true, prefs = {}, args = []} = {}) {
  const program = available(name);
  if (!program) throw new Error(`${name} isn't installed on this computer`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `easycanvas-${name}-`));
  const browser = new {firefox: Firefox, chrome: Chrome}[name](name, program, profile);
  try {
    fs.mkdirSync(browser.downloads);
    await browser.start({headless, prefs, args, extension: extension && path.resolve(extension)});
    return browser;
  } catch (e) {
    await browser.close();
    throw e;
  }
}

/** Starting Firefox also installs an update it has downloaded: into the user's own Firefox, while they may be using it.
 *  So don't start it then. (Seen on 2026-12-23: the first run of these tests did just that.) */
function refusePendingUpdate() {
  if (process.platform !== "win32" || process.env.EASYCANVAS_FIREFOX_UPDATE_OK) return;
  const root = process.env.ProgramData || "C:/ProgramData";
  for (const dir of fs.readdirSync(root).filter((n) => /^Mozilla-/.test(n))) {
    const updates = path.join(root, dir, "updates");
    for (const install of fs.existsSync(updates) ? fs.readdirSync(updates) : []) {
      const status = path.join(updates, install, "updates", "0", "update.status");
      if (fs.existsSync(status) && /^(pending|applied|applying)/.test(fs.readFileSync(status, "utf8"))) {
        throw new Error("Firefox has an update waiting, which this test would install. Restart your own Firefox first "
          + "(or set EASYCANVAS_FIREFOX_UPDATE_OK=1 to let it).");
      }
    }
  }
}

/** Requests and answers matched by number, over whatever carries the messages. */
class Wire {
  constructor(post, onEvent) { Object.assign(this, {post, onEvent, waiting: new Map(), last: 0, closed: null}); }

  send(method, params = {}, extra = {}) {
    if (this.closed) return Promise.reject(new Error(this.closed));
    const id = ++this.last;
    return new Promise((done, failed) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        failed(new Error(`the browser didn't answer ${method} in ${COMMAND_TIMEOUT / 1000} s`));
      }, COMMAND_TIMEOUT);
      this.waiting.set(id, {method, done, failed, timer});
      this.post(JSON.stringify({id, method, params, ...extra}));
    });
  }

  take(text) {
    const m = JSON.parse(text), w = m.id && this.waiting.get(m.id);
    if (!w) { if (m.method) this.onEvent(m); return; }
    this.waiting.delete(m.id);
    clearTimeout(w.timer);
    if (m.error) w.failed(new Error(`${w.method}: ${m.error.message ?? `${m.error}: ${m.message}`}`));
    else w.done(m.result);
  }

  end(why) {
    this.closed ||= why;
    for (const w of this.waiting.values()) { clearTimeout(w.timer); w.failed(new Error(`${w.method}: ${why}`)); }
    this.waiting.clear();
  }
}

class Browser {
  constructor(name, program, profile) {
    Object.assign(this, {name, program, profile, id: null, origin: null, version: "", known: new Map(),
      pids: new Set()});
    this.downloads = path.join(profile, "downloads");
    this.stopNow = () => {  // also when a test ends without close()
      this.kill();
      try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 10,
        retryDelay: 200}); } catch { /* still held */ }
    };
    process.once("exit", this.stopNow);
  }

  spawn(args, stdio, env = {}) {
    this.process = spawn(this.program, args, {stdio, windowsHide: true, env: {...process.env, ...env}});
    this.pids.add(this.process.pid);
    // Windows may give the number to another program
    this.process.once("exit", () => this.pids.delete(this.process.pid));
    // "close", not "exit": on Windows firefox.exe starts the real browser and leaves; that one keeps the pipes open
    this.exited = new Promise((done) => this.process.once("close", done).once("error", done));
    this.exited.then(() => { this.gone = true; this.wire?.end(`${this.name} has closed`); });
  }

  address(url) { return url.startsWith("/") ? this.origin + url : url; }

  async open(url = "about:blank", {width, height} = {}) {
    const page = await this.newPage();
    if (width) await page.setSize(width, height);
    if (url !== "about:blank") await page.goto(url);
    return page;
  }

  /** The first tab whose address contains `part` (one the extension opened, say). */
  async waitForPage(part, {timeout = 10000} = {}) {
    for (const end = Date.now() + timeout; ;) {
      for (const p of await this.pages()) if ((await p.url()).includes(part)) return p;
      if (Date.now() > end) throw new Error(`no tab with ${part} after ${timeout} ms`);
      await sleep(100);
    }
  }

  kill() {
    if (process.platform === "win32") {  // with its child processes, by number: never by name
      if (this.name === "firefox" && !this.gone && !this.wire) this.findReal();
      for (const pid of this.pids) spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {stdio: "ignore",
        windowsHide: true});
    } else for (const pid of this.pids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone already */ } }
  }

  /** The real Firefox's number, before it has told us: the process with our own profile folder on its command line. */
  findReal() {
    const r = spawnSync("powershell", ["-NoProfile", "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='firefox.exe'\" | "
      + `Where-Object { $_.CommandLine -like '*${path.basename(this.profile)}*' } | ForEach-Object { $_.ProcessId }`],
    {encoding: "utf8", windowsHide: true});
    for (const pid of (r.stdout || "").split(/\s+/)) if (pid) this.pids.add(+pid);
  }

  async close() {
    process.off("exit", this.stopNow);
    if (this.process && !this.gone) {
      if (this.wire && !this.wire.closed) await within(this.quit().catch(() => {}), 3000);
      await within(this.exited, 3000);
      if (!this.gone) this.kill();
      await within(this.exited, 5000);
    }
    this.wire?.end("closed");
    // the last child processes let go of the profile a moment later
    await fs.promises.rm(this.profile, {recursive: true, force: true, maxRetries: 20, retryDelay: 250});
  }
}

// ---------- what a page offers, the same in both browsers ----------

/** Runs in the page: the middle of an element, in the window's coordinates, scrolled into view. */
function locate(selector, force) {
  let doc = document, x = 0, y = 0, el = null;
  const steps = selector.split(">>").map((s) => s.trim());
  const frames = [];
  for (const [i, step] of steps.entries()) {
    el = doc.querySelector(step);
    if (!el) throw new Error(`nothing matches ${step}`);
    if (i < steps.length - 1) {
      frames.push(el);
      if (!(doc = el.contentDocument)) throw new Error(`can't look inside ${step}`);
    }
  }
  el.scrollIntoView({block: "center", inline: "center", behavior: "instant"});
  for (const f of frames) {
    const r = f.getBoundingClientRect();
    x += r.left + f.clientLeft;
    y += r.top + f.clientTop;
  }
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) throw new Error(`${selector} isn't visible`);
  const at = [r.left + r.width / 2, r.top + r.height / 2], hit = doc.elementFromPoint(...at);
  if (!force && !(hit && (el.contains(hit) || hit.contains(el)))) {
    const by = hit ? hit.tagName + "." + hit.className : "nothing (outside the window)";
    throw new Error(`${selector} is covered by ${by}`);
  }
  return {x: Math.round(x + at[0]), y: Math.round(y + at[1])};
}

function focusIn(selector, clear) {
  let doc = document, el = null;
  for (const step of selector.split(">>")) {
    el = doc.querySelector(step.trim());
    if (!el) throw new Error(`nothing matches ${step}`);
    doc = el.contentDocument || doc;
  }
  el.focus();
  if (clear && "value" in el) {
    el.value = "";
    el.dispatchEvent(new Event("input", {bubbles: true}));
  }
}

class Page {
  constructor(browser, target) {
    this.browser = browser;
    this.target = target;
    this.console = [];
    this.leave = true;  // what's answered when the page asks before it's left (Chrome; Firefox always leaves)
    this.asked = 0;
  }

  /** The value of a function call or an expression, through JSON. Promises are awaited, page errors thrown here. */
  eval(what, ...args) { return this.run(what, args, false); }

  /** The same, as if the user had just clicked (for what browsers only allow then). */
  evalAsUser(what, ...args) { return this.run(what, args, true); }

  async run(what, args, user) {
    const call = typeof what === "function"
      ? `(${what})(${args.map((a) => JSON.stringify(a) ?? "undefined").join(", ")})`
      : `(${what}\n)`;
    const text = await this.evaluate(`(async () => {
      const v = await ${call};
      return v === undefined ? "" : JSON.stringify(v);
    })()`,
      user);
    return text ? JSON.parse(text) : undefined;
  }

  async waitFor(what, {timeout = 10000, every = 50} = {}, ...args) {
    let last = null;
    for (const end = Date.now() + timeout; ;) {
      try {
        const v = await this.run(typeof what === "function" ? what
          : `(() => { const v = ${what}; return v instanceof Node || v; })`
          + "()", args, false);
        if (v) return v;
        last = null;
      } catch (e) { last = e; }  // the page may be loading
      if (Date.now() > end) {
        throw new Error(`waited ${timeout} ms for ${String(what).slice(0, 200)}${last ? `; last error: ${last.message}` : ""}`);
      }
      await sleep(every);
    }
  }

  url() { return this.eval("location.href"); }
  errors() { return this.console.filter((m) => m.type === "error" || m.type === "uncaught"); }

  async click(selector, {force = false, button = 0, count = 1, ctrl = false} = {}) {
    await this.front();
    await this.eval(locate, selector, force);  // scrolls; what follows sees the final place
    const at = await this.eval(locate, selector, force);
    await this.press(at.x, at.y, button, count, ctrl);
  }

  async type(selector, text, {clear = false} = {}) {
    await this.eval(focusIn, selector, clear);
    await this.insert(text);
  }

  /** Fronts the tab first: hidden tabs aren't painted (Chrome never answers then, and PDF viewers stop loading). */
  async screenshot(file) {
    await this.front();
    const bytes = Buffer.from(await this.capture(), "base64");
    if (file) fs.writeFileSync(file, bytes);
    return bytes;
  }
}

// ---------- Firefox: WebDriver BiDi ----------

const BIDI_KEYS = {Escape: "\uE00C", Enter: "\uE007", Tab: "\uE004", Backspace: "\uE003", Delete: "\uE017",
  Shift: "\uE008",
  Control: "\uE009", Alt: "\uE00A", Meta: "\uE03D", ArrowLeft: "\uE012", ArrowUp: "\uE013", ArrowRight: "\uE014",
  ArrowDown: "\uE015", Home: "\uE011", End: "\uE010", PageUp: "\uE00E", PageDown: "\uE00F", " ": " "};

const FIREFOX_PREFS = {
  "browser.shell.checkDefaultBrowser": false, "browser.startup.homepage": "about:blank", "browser.startup.page": 0,
  "browser.newtabpage.enabled": false, "browser.aboutwelcome.enabled": false, "startup.homepage_welcome_url": "",
  "datareporting.policy.dataSubmissionEnabled": false, "datareporting.healthreport.uploadEnabled": false,
  "toolkit.telemetry.enabled": false, "toolkit.telemetry.reportingpolicy.firstRun": false, "app.update.enabled": false,
  "app.normandy.enabled": false, "extensions.update.enabled": false, "extensions.getAddons.cache.enabled": false,
  "extensions.webextensions.userScripts.enabled": true, "browser.safebrowsing.malware.enabled": false,
  "browser.safebrowsing.phishing.enabled": false, "network.captive-portal-service.enabled": false,
  "network.connectivity-service.enabled": false, "browser.tabs.warnOnClose": false, "browser.warnOnQuit": false,
  "datareporting.policy.firstRunURL": "", "browser.download.alwaysOpenPanel": false,
  // everything outside this computer goes to a port nobody listens on
  "network.proxy.type": 1, "network.proxy.http": "127.0.0.1", "network.proxy.http_port": 9,
    "network.proxy.ssl": "127.0.0.1",
  "network.proxy.ssl_port": 9, "network.proxy.no_proxies_on": "127.0.0.1, localhost, .localhost", "network.trr.mode": 5,
};

class Firefox extends Browser {
  async start({headless, prefs, args, extension}) {
    refusePendingUpdate();
    const all = {...FIREFOX_PREFS, "browser.download.folderList": 2,
      "browser.download.dir": path.resolve(this.downloads),
      "browser.download.useDownloadDir": true, ...prefs};
    if (extension) {  // choose the extension's address in advance: Firefox makes up a random one per profile
      const manifest = JSON.parse(fs.readFileSync(path.join(extension, "manifest.json"), "utf8"));
      const id = manifest.browser_specific_settings?.gecko?.id;
      if (!id) throw new Error("the manifest has no browser_specific_settings.gecko.id");
      const uuid = crypto.randomUUID();
      all["extensions.webextensions.uuids"] = JSON.stringify({[id]: uuid});
      this.origin = `moz-extension://${uuid}`;
    }
    fs.writeFileSync(path.join(this.profile, "user.js"),
      Object.entries(all).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});\n`).join(""));
    // system access (the variable since Firefox 162 or so, the option before): without it BiDi won't open
    // moz-extension://
    this.spawn(["--remote-debugging-port=0", "--remote-allow-system-access", ...(headless ? ["--headless"] : []),
      "--profile", this.profile, "--no-remote",
      ...args, "about:blank"], ["ignore", "ignore", "pipe"], {MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1",
      MOZ_HEADLESS_WIDTH: "1700", MOZ_HEADLESS_HEIGHT: "1200"});
    const base = await this.announced();
    const socket = new WebSocket(base + "/session");
    this.wire = new Wire((text) => socket.send(text), (m) => this.event(m));
    socket.onmessage = (m) => this.wire.take(m.data);
    socket.onclose = () => this.wire.end("Firefox closed the connection");
    await new Promise((done, failed) => {
      socket.onopen = done;
      socket.onerror = () => failed(new Error("no connection to Firefox"));
    });
    const {capabilities} = await this.send("session.new", {capabilities: {alwaysMatch: {
      unhandledPromptBehavior: {default: "ignore", beforeUnload: "accept"}}}});
    if (capabilities["moz:processID"]) this.pids.add(capabilities["moz:processID"]);
    this.version = capabilities.browserVersion;
    await this.send("session.subscribe", {events: ["log.entryAdded"]});
    await this.system(watchConsole);
    if (extension) {
      this.id = (await this.send("webExtension.install", {extensionData: {type: "path", path: extension}})).extension;
    }
  }

  /** The address Firefox prints when it's ready to be driven. */
  announced() {
    return new Promise((done, failed) => {
      let text = "";
      const timer = setTimeout(() => failed(new Error("Firefox didn't start in 60 s")), 60000);
      this.process.stderr.on("data", (d) => {
        text = (text + d).slice(-5000);
        const m = /WebDriver BiDi listening on (ws:\S+)/.exec(text);
        if (m) { clearTimeout(timer); done(m[1]); }
      });
      this.exited.then(() => {
        clearTimeout(timer);
        failed(new Error(`Firefox closed at once: ${text.slice(-500)}`));
      });
    });
  }

  send(method, params) { return this.wire.send(method, params); }
  quit() { return this.send("browser.close"); }

  event({method, params}) {
    if (method !== "log.entryAdded") return;
    const page = this.known.get(params.source?.context);
    page?.console.push({type: params.type === "javascript" ? "uncaught" : params.method || params.level,
      text: params.text || ""});
  }

  page(id) {
    if (!this.known.has(id)) this.known.set(id, new FirefoxPage(this, id));
    return this.known.get(id);
  }

  /** Run a function in Firefox's own window (its toolbar, prompts and tabs), for what BiDi can't do on extension
   * pages. */
  async system(what, ...args) {
    const {contexts} = this.window ? {} : await this.send("browsingContext.getTree", {maxDepth: 0,
      "moz:scope": "chrome"});
    this.window ||= contexts.find((c) => c.url.endsWith("/browser.xhtml")).context;
    return new FirefoxPage(this, this.window).eval(what, ...args);
  }

  /** As if the user pressed the extension's button in the toolbar. */
  clickToolbarButton() {
    return this.system((id) => {
      const {ExtensionParent} = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
      const {extension} = WebExtensionPolicy.getByID(id);
      ExtensionParent.apiManager.global.browserActionFor(extension).triggerAction(window);
    }, this.id);
  }

  /** Answers the question Firefox shows the user (permissions, say): presses its first button, or its second. */
  async answerPrompt(accept = true, {timeout = 5000} = {}) {
    for (const end = Date.now() + timeout; ;) {
      const text = await this.system((yes) => {
        const n = document.querySelector("#notification-popup popupnotification:not([hidden])");
        if (!n || PopupNotifications.panel.state !== "open") return null;
        const asked = n.getAttribute("label") || n.textContent || "a question";
        (yes ? n.button : n.secondaryButton).click();
        return asked;
      }, accept);
      if (text) return text.replace(/\s+/g, " ").trim();
      if (Date.now() > end) throw new Error(`Firefox asked nothing in ${timeout} ms`);
      await sleep(100);
    }
  }

  async readConsole() {
    for (const {id, type, text} of await this.system(() => window.easycanvasConsole.splice(0))) {
      this.known.get(id)?.console.push({type, text});
    }
  }

  async newPage() { return this.page((await this.send("browsingContext.create", {type: "tab"})).context); }

  async pages() {
    const {contexts} = await this.send("browsingContext.getTree", {maxDepth: 0});
    return contexts.map((c) => this.page(c.context));
  }
}

/** Runs in Firefox's own window. BiDi reports no console messages of extension pages, so collect them here: what
 *  pages log, uncaught errors and policy violations, picked up in the process where they happen. */
function watchConsole() {
  const {NavigableManager} = ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs");
  const waiting = window.easycanvasConsole = [];
  const add = (innerWindowId, type, text) => {
    const context = WindowGlobalParent.getByInnerWindowId(innerWindowId)?.browsingContext.top;
    const id = context && context.currentURI?.scheme === "moz-extension"
      && NavigableManager.getIdForBrowsingContext(context);
    if (id) waiting.push({id, type, text});
  };
  const inEachProcess = () => {
    const tell = (innerID, level, text) => Services.cpmm.sendAsyncMessage("easycanvas:console", {innerID, level, text});
    Services.console.registerListener((m) => {
      if (!(m instanceof Ci.nsIScriptError) || !m.innerWindowID) return;
      const js = /javascript|promise/i.test(m.category), warning = m.flags & Ci.nsIScriptError.warningFlag;
      tell(m.innerWindowID, warning ? "warn" : js ? "uncaught" : "error", m.errorMessage);
    });
    const storage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
    storage.addLogEventListener((m) => {
      const {innerID, level, arguments: args} = m.wrappedJSObject;
      const text = Array.from(args, (a) => {
        try { return a && typeof a === "object" ? (a.message || JSON.stringify(a))
          : String(a); } catch (e) { return "object"; }
      }).join(" ");
      tell(innerID, level, text);
    }, Services.scriptSecurityManager.getSystemPrincipal());
  };
  Services.ppmm.addMessageListener("easycanvas:console", ({data}) => add(data.innerID, data.level, data.text));
  Services.ppmm.loadProcessScript(`data:,(${encodeURIComponent(inEachProcess)})()`, true);
}

class FirefoxPage extends Page {
  async evaluate(expression, user) {
    try { return await this.evaluateOnly(expression, user); } finally {
      if (this.browser.origin && this.browser.known.has(this.target)) await this.browser.readConsole();
    }
  }

  async evaluateOnly(expression, user) {
    const r = await this.browser.send("script.evaluate", {expression, target: {context: this.target},
      awaitPromise: true,
      userActivation: user});
    if (r.type === "exception") throw new Error(r.exceptionDetails.text);
    return r.result.value;
  }

  async goto(url) {
    await this.browser.send("browsingContext.navigate", {context: this.target, url: this.browser.address(url),
      wait: "complete"});
  }

  reload() { return this.browser.send("browsingContext.reload", {context: this.target, wait: "complete"}); }

  act(id, type, actions, more = {}) {
    return this.browser.send("input.performActions", {context: this.target, actions: [{type, id, ...more, actions}]});
  }

  async press(x, y, button, count, ctrl = false) {
    const clicks = Array.from({length: count}, () => [{type: "pointerDown", button}, {type: "pointerUp",
      button}]).flat();
    const control = (type) => ctrl && this.act("keyboard", "key", [{type, value: BIDI_KEYS.Control}]);
    await control("keyDown");
    await this.act("mouse", "pointer", [{type: "pointerMove", x, y}, ...clicks], {parameters: {pointerType: "mouse"}});
    await control("keyUp");
  }

  insert(text) {
    return this.act("keyboard", "key", [...text].flatMap((c) => {
      const value = c === "\n" ? BIDI_KEYS.Enter : c;
      return [{type: "keyDown", value}, {type: "keyUp", value}];
    }));
  }

  key(keys) {
    const list = splitKeys(keys).map((k) => BIDI_KEYS[k] || k);
    return this.act("keyboard", "key", [...list.map((value) => ({type: "keyDown", value})),
      ...list.toReversed().map((value) => ({type: "keyUp", value}))]);
  }

  async setFiles(selector, files) {
    // BiDi won't set files on extension pages: make them in the page (small ones: they travel as text)
    const list = files.map((f) => ({name: path.basename(f), data: fs.readFileSync(f).toString("base64")}));
    await this.eval((where, given) => {
      const el = document.querySelector(where), all = new DataTransfer();
      if (!el) throw new Error(`nothing matches ${where}`);
      const types = {pdf: "application/pdf", png: "image/png", txt: "text/plain", zip: "application/zip"};
      for (const {name, data} of given) {
        const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        all.items.add(new File([bytes], name, {type: types[name.split(".").pop().toLowerCase()] || ""}));
      }
      el.files = all.files;
      for (const type of ["input", "change"]) el.dispatchEvent(new Event(type, {bubbles: true}));
    }, selector, list);
  }

  async setSize(width, height) {
    await this.front();  // a hidden tab isn't laid out, so it would never get the size
    await this.browser.system((id, w, h) => {
      const {NavigableManager} = ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs");
      const {style} = NavigableManager.getBrowsingContextById(id).embedderElement;
      for (const [side, n] of [["width", w], ["height", h]]) {
        for (const p of [side, "min-" + side, "max-" + side]) style.setProperty(p, n + "px", "important");
      }
      style.setProperty("flex", "none", "important");
    }, this.target, width, height);
    await this.waitFor((w, h) => innerWidth === w && innerHeight === h, {timeout: 5000}, width, height);
  }

  async capture() { return (await this.browser.send("browsingContext.captureScreenshot",
    {context: this.target})).data; }
  front() {
    return this.browser.system((id) => {
      const {NavigableManager} = ChromeUtils.importESModule("chrome://remote/content/shared/NavigableManager.sys.mjs");
      gBrowser.selectedTab = gBrowser.getTabForBrowser(NavigableManager.getBrowsingContextById(id).embedderElement);
    }, this.target);
  }

  async close() {
    await this.browser.send("browsingContext.close", {context: this.target});
    this.browser.known.delete(this.target);
  }
}

// ---------- Chrome: DevTools messages over a pipe ----------

const CODES = {Escape: 27, Enter: 13, Tab: 9, Backspace: 8, Delete: 46, Shift: 16, Control: 17, Alt: 18, Meta: 91,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34, " ": 32,
  "/": 191, "[": 219, "]": 221, ".": 190, ",": 188};
const MODIFIERS = {Alt: 1, Control: 2, Meta: 4, Shift: 8};

class Chrome extends Browser {
  async start({headless, args, extension}) {
    fs.mkdirSync(path.join(this.profile, "Default"));
    fs.writeFileSync(path.join(this.profile, "Default", "Preferences"), JSON.stringify({
      download: {default_directory: path.resolve(this.downloads), prompt_for_download: false},
      profile: {exit_type: "Normal"}, credentials_enable_service: false}));
    this.spawn([...(headless ? ["--headless=new"] : []), `--user-data-dir=${this.profile}`, "--remote-debugging-pipe",
      "--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check", "--disable-sync",
      "--disable-background-networking", "--disable-component-update", "--disable-default-apps", "--no-pings",
      "--disable-search-engine-choice-screen", "--window-size=1440,900",
      "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost , EXCLUDE *.localhost",
      ...args, "about:blank"], ["ignore", "ignore", "ignore", "pipe", "pipe"]);
    const [, , , to, from] = this.process.stdio;
    this.wire = new Wire((text) => to.write(text + "\0"), (m) => this.event(m));
    to.on("error", () => {});
    from.on("error", () => {});
    let parts = [];
    from.on("data", (d) => {  // messages end with a zero byte and may arrive in pieces
      for (let at; (at = d.indexOf(0)) >= 0; d = d.subarray(at + 1)) {
        this.wire.take(Buffer.concat([...parts, d.subarray(0, at)]).toString());
        parts = [];
      }
      if (d.length) parts.push(d);
    });
    this.version = (await this.send("Browser.getVersion")).product.replace("Chrome/", "");
    if (extension) {
      this.id = (await this.send("Extensions.loadUnpacked", {path: extension})).id;
      this.origin = `chrome-extension://${this.id}`;
    }
  }

  send(method, params, sessionId) { return this.wire.send(method, params, sessionId ? {sessionId} : {}); }
  quit() { return this.send("Browser.close"); }

  /** As if the user pressed the extension's button in the toolbar. */
  async clickToolbarButton() {
    const {targetInfos} = await this.send("Target.getTargets", {filter: [{type: "tab"}]});
    await this.send("Extensions.triggerAction", {id: this.id, targetId: targetInfos[0].targetId});
  }

  event({method, params, sessionId}) {
    const page = [...this.known.values()].find((p) => p.session === sessionId);
    if (!page) return;
    if (method === "Runtime.consoleAPICalled") {
      page.console.push({type: {warning: "warn"}[params.type] || params.type,
        text: params.args.map((a) => a.value !== undefined ? String(a.value) : a.description || a.type).join(" ")});
    } else if (method === "Runtime.exceptionThrown") {
      const d = params.exceptionDetails;
      page.console.push({type: "uncaught", text: d.exception?.description || d.text});
    } else if (method === "Log.entryAdded") {  // blocked by the page's policy, failed requests …
      page.console.push({type: {warning: "warn"}[params.entry.level] || params.entry.level,
        text: params.entry.text + (params.entry.url ? ` (${params.entry.url})` : "")});
    } else if (method === "Page.javascriptDialogOpening") {
      const leaving = params.type === "beforeunload";
      if (leaving) page.asked++;
      this.send("Page.handleJavaScriptDialog", {accept: leaving && page.leave}, sessionId).catch(() => {});
    } else if (method === "Page.loadEventFired") page.loaded?.();
  }

  async page(targetId) {
    if (!this.known.has(targetId)) {
      const page = new ChromePage(this, targetId);
      this.known.set(targetId, page);
      page.ready = (async () => {
        page.session = (await this.send("Target.attachToTarget", {targetId, flatten: true})).sessionId;
        await Promise.all(["Page", "Runtime", "Log"].map((d) => page.send(d + ".enable")));
        await page.send("Emulation.setFocusEmulationEnabled", {enabled: true});  // every tab acts as if in front
      })();
    }
    const page = this.known.get(targetId);
    await page.ready;
    return page;
  }

  async newPage() { return this.page((await this.send("Target.createTarget", {url: "about:blank"})).targetId); }

  async pages() {
    const {targetInfos} = await this.send("Target.getTargets");
    const found = await Promise.all(targetInfos.filter((t) => t.type === "page").map((t) => this.page(t.targetId)
      .catch(() => { this.known.delete(t.targetId); })));  // closed meanwhile
    return found.filter(Boolean);
  }
}

class ChromePage extends Page {
  send(method, params) { return this.browser.send(method, params, this.session); }

  async evaluate(expression, user) {
    const r = await this.send("Runtime.evaluate", {expression, awaitPromise: true, returnByValue: true,
      userGesture: user});
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description || String(d.exception?.value ?? d.text));
    }
    return r.result.value;
  }

  async goto(url) {
    const loaded = new Promise((done) => { this.loaded = done; });
    const r = await this.send("Page.navigate", {url: this.browser.address(url)});
    if (r.errorText) throw new Error(`${url}: ${r.errorText}`);
    if (r.loaderId) await within(loaded, 30000, `${url} didn't load in 30 s`);
  }

  async reload() {
    const loaded = new Promise((done) => { this.loaded = done; });
    await this.send("Page.reload");
    await within(loaded, 30000, "the page didn't reload in 30 s");
  }

  async press(x, y, button, count, ctrl = false) {
    const mouse = (type, more) => this.send("Input.dispatchMouseEvent", {type, x, y, modifiers: ctrl ? 2 : 0, ...more});
    const which = {button: ["left", "middle", "right"][button]};
    await mouse("mouseMoved");
    for (let n = 1; n <= count; n++) {
      await mouse("mousePressed", {...which, clickCount: n});
      await mouse("mouseReleased", {...which, clickCount: n});
    }
  }

  insert(text) { return this.send("Input.insertText", {text}); }

  async key(keys) {
    let modifiers = 0;
    const list = splitKeys(keys), event = (type, key) => {
      const plain = key.length === 1 && !(modifiers & 7);
      return this.send("Input.dispatchKeyEvent", {type: type === "keyDown" && !plain && key !== "Enter" ? "rawKeyDown"
        : type, key,
        modifiers, code: /^[a-z]$/i.test(key) ? "Key" + key.toUpperCase() : /^\d$/.test(key) ? "Digit" + key : key,
        windowsVirtualKeyCode: CODES[key] || key.toUpperCase().charCodeAt(0),
        ...(type === "keyDown" && (plain || key === "Enter") ? {text: key === "Enter" ? "\r" : key} : {})});
    };
    for (const k of list) { modifiers |= MODIFIERS[k] || 0; await event("keyDown", k); }
    for (const k of list.toReversed()) { modifiers &= ~(MODIFIERS[k] || 0); await event("keyUp", k); }
  }

  async setFiles(selector, files) {
    const {result} = await this.send("Runtime.evaluate",
      {expression: `document.querySelector(${JSON.stringify(selector)})`});
    if (!result.objectId) throw new Error(`nothing matches ${selector}`);
    await this.send("DOM.setFileInputFiles", {objectId: result.objectId, files: files.map((f) => path.resolve(f))});
  }

  async setSize(width, height) {
    await this.send("Emulation.setDeviceMetricsOverride", {width, height, deviceScaleFactor: 1, mobile: false});
  }

  async capture() { return (await this.send("Page.captureScreenshot", {format: "png"})).data; }
  front() { return this.send("Page.bringToFront"); }

  async close() {
    await this.browser.send("Target.closeTarget", {targetId: this.target});
    for (let n = 0; n < 100; n++) {  // Chrome answers before the tab is gone
      const {targetInfos} = await this.browser.send("Target.getTargets");
      if (!targetInfos.some((t) => t.targetId === this.target)) break;
      await sleep(20);
    }
    this.browser.known.delete(this.target);
  }
}

/** "Control+Shift+a" -> its keys; "+" itself is a key too. */
function splitKeys(keys) { return keys.length === 1 ? [keys] : keys.split("+").map((k) => k || "+"); }
