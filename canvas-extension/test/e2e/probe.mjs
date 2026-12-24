// Asks real Firefox and Chrome the questions the extension's design rests on, with the small extension in probe/.
//   node test/e2e/probe.mjs [firefox] [chrome] [--shots <folder>]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {available, launch} from "../browsers.js";
import {startFakeCanvas} from "../fakecanvas.js";

const PROBE = fileURLToPath(new URL("probe/", import.meta.url));
const args = process.argv.slice(2), shotsAt = args.indexOf("--shots");
const shots = shotsAt >= 0 ? path.resolve(args.splice(shotsAt, 2)[1]) : null;
const names = args.length ? args : ["firefox", "chrome"];
const answers = new Map();  // question -> {firefox, chrome}
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A one-page PDF that is all magenta, so a screenshot tells whether a viewer drew it. */
function magentaPdf() {
  const draw = "1 0 1 rg 0 0 595 842 re f";
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R >>",
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`];
  let out = "%PDF-1.4\n";
  const at = objs.map((o, i) => { const n = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return n; });
  const xref = out.length;
  out += `xref\n0 5\n0000000000 65535 f \n${at.map((n) => String(n).padStart(10, "0") + " 00000 n \n").join("")}`;
  return Buffer.from(out + `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`).toString("base64");
}

/** A copy of the probe extension with a changed manifest, in a temporary folder. */
function variant(change) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "easycanvas-probe-"));
  fs.cpSync(PROBE, dir, {recursive: true});
  const file = path.join(dir, "manifest.json"), manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  change(manifest);
  fs.writeFileSync(file, JSON.stringify(manifest));
  return dir;
}

function note(name, question, answer) {
  const row = answers.get(question) || {};
  row[name] = typeof answer === "string" ? answer : JSON.stringify(answer);
  answers.set(question, row);
}

/** Runs one question; an error is an answer too, and never stops the others. */
async function ask(name, question, run) {
  try { note(name, question, await run()); } catch (e) { note(name, question, "FAILED: " + e.message.split("\n")[0]); }
}

const cookies = (r) => Object.keys(r.cookies).map((n) => ({_normandy_session: "session", _csrf_token: "csrf"}[n]
  || n)).join(" ") || "none";

/** Shows a PDF through `tag` and measures how much of the window it paints. */
async function showPdf(p, name, label, tag, hash) {
  const state = await p.eval((t, b, h) => probe.pdf(t, b, h), tag, magentaPdf(), hash);
  let share = 0;
  for (let n = 0; n < 16 && share < 0.05; n++) {  // the viewer needs a moment
    await sleep(250);
    share = await p.eval((b) => probe.coloured(b), (await p.screenshot()).toString("base64"));
  }
  if (shots) await p.screenshot(path.join(shots, `${name}-${label}.png`));
  return `${share >= 0.05 ? "RENDERED" : "not rendered"} (${Math.round(share * 100)}% of the window; ${state.state}, frame: ${state.inside})`;
}

async function main(name) {
  const fake = await startFakeCanvas(), {state, url} = fake, last = () => state.requests.at(-1);
  const api = url + "/api/v1/", b = await launch(name, {extension: PROBE});
  const q = (question, run) => ask(name, question, run);
  try {
    note(name, "version", b.version);
    let p = await b.open("/index.html", {width: 900, height: 700});
    await q("a0 signed out", async () => {
      const r = await p.eval((u) => probe.get(u), api + "courses");
      return `${r.status} ${r.head}`;
    });
    for (const same of ["", "Lax", "Strict"]) {
      state.sameSite = same;
      const tab = await b.open(url + "/login/fake?probe");
      await q(`a session cookie, SameSite=${same || "(not given)"}`, async () => {
        const r = await p.eval((u) => probe.get(u), api + "courses?per_page=1");
        return `${r.status}, prefix ${r.head.startsWith("while(1);")}, Link readable ${r.link}; cookies sent: ${cookies(last())}`;
      });
      await tab.close();
    }
    state.sameSite = "Lax";
    const tab = await b.open(url + "/login/fake");  // stays open: (c2) needs a Canvas tab
    const token = await p.eval((u) => probe.csrf(u), url).catch(() => null);
    await q("b cookies.get _csrf_token", async () => token
      ? `yes, decoded it is ${token.startsWith("+/") && token.endsWith("==") ? "whole (+ / = intact)" : "damaged"}`
        : "null");
    await q("c change with X-CSRF-Token", async () => {
      const r = await p.eval((u, t) => probe.change(u, "POST", {user_id: "self"}, t), api + "groups/72/memberships",
        token);
      const l = last();
      return `${r.status ?? r.error}; Origin: ${String(l.origin).replace(/\/\/.*/, "//<extension>")}; Referer: ${l.headers.referer ?? "none"}; `
        + `Sec-Fetch-Site: ${l.headers["sec-fetch-site"] ?? "none"}; preflights: ${state.requests.filter((x) => x.method === "OPTIONS").length}`;
    });
    await q("c DELETE", async () => (await p.eval((u, t) => probe.change(u, "DELETE", null, t), api
      + "groups/72/memberships/self",
      token)).status);
    await q("c without the header", async () => (await p.eval((u) => probe.change(u, "DELETE", null, null),
      api + "groups/72/memberships/self")).status);
    await q("c2 the same from inside a Canvas tab (scripting)", async () => {
      const r = await p.eval((u, w, t) => probe.changeInTab(u, w, t), url, "/api/v1/groups/72/memberships/self", token);
      return `${r.status ?? r.error}; Origin: ${last().origin === url ? "Canvas's own" : last().origin}`;
    });

    const meta = state.data["courses/1/files/701"], size = meta.size;
    await q("d download through the redirect", async () => {
      const r = await p.eval((u) => probe.get(u), meta.url);
      return r.error || `${r.status} ${r.type}, ${r.size === size ? "whole" : "NOT whole"}, starts ${r.head.slice(0, 5)}, response.url is on `
        + `${r.url.startsWith(fake.filesUrl) ? "the file host" : r.url}, redirected ${r.redirected}; the file host saw cookies: ${cookies(last())}, leaks ${state.leaks.length}`;
    });
    for (const range of ["bytes=-100", "bytes=0-9"]) {
      await q(`d Range ${range} through the redirect`, async () => {
        const r = await p.eval((u, h) => probe.get(u, {headers: {Range: h}}), meta.url, range);
        return r.error || `${r.status}, ${r.size} bytes, Content-Range readable: ${r.range === null ? "no" : r.range.replace(size, "SIZE")
          .replace(size - 100, "SIZE-100").replace(size - 1, "SIZE-1")}; preflights: ${state.requests.filter((x) => x.method === "OPTIONS").length}`;
      });
    }
    state.signedOut = "login";
    await q("d signed out, redirected to the login page", async () => {
      state.logout();
      const r = await p.eval((u) => probe.get(u), api + "courses");
      return `${r.status}, response.url path ${r.url && new URL(r.url).pathname}, HTML ${/^<!doctype/i.test(r.head)}`;
    });
    state.signedOut = "401";
    await tab.goto(url + "/login/fake");
    const token2 = await p.eval((u) => probe.csrf(u), url);
    for (const mode of ["201", "303", "301"]) {
      await q(`e upload answered with ${mode}`, async () => {
        state.uploadMode = mode;
        const r = await p.eval(async (u, t) => probe.upload(await probe.ticket(u, t)), url, token2);
        const up = state.uploads.at(-1);
        return r.error || `${r.status}, Location ${r.location === null ? "not readable" : r.location.startsWith(url) ? "readable" : r.location}, `
          + `response.url ${mode === "201" ? "(the upload address)" : r.url.startsWith(url) && r.url.includes("create_success") ? "is the confirm address" : r.url}; `
          + `file whole ${up?.bytes.toString() === "abc"}, credentials to the file host: ${up?.credentials}`
          + (mode === "201" ? "" : `; confirm request signed in: ${state.confirms.at(-1)?.signedIn}`);
      });
    }

    for (const hash of ["", "#view=FitH"]) {
      await q(`f iframe with a blob: PDF${hash && " and " + hash}`, () => showPdf(p, name, "iframe" + (hash && "-fith"),
        "iframe", hash));
    }
    await q("f <object> and <embed> with object-src 'none'", async () =>
      `object: ${await showPdf(p, name, "object-none", "object", "")}; embed: ${await showPdf(p, name, "embed-none", "embed", "")}`);
    await q("g sandboxed srcdoc frame", () => p.eval(() => probe.srcdoc()));
    await q("g a click on a link in it reaches the page's listener", async () => {
      await p.click("iframe#content >> #a");
      return `${await p.eval("linkClicks")} click(s)`;
    });
    await q("h module worker (with an import, a Blob each way)", () => p.eval(() => probe.worker()));

    const two = await b.open("/index.html");
    await q("i navigator.locks", async () => `first tab: ${await p.eval(() => probe.lead())}, second: ${await two.eval(() => probe.lead())}`);
    await q("i BroadcastChannel with a 1 MB Blob, there and back", async () => {
      await p.eval(() => probe.listen());
      return two.eval(() => probe.ask());
    });
    await q("i the lock moves on when the first tab closes", async () => {
      await p.close();
      const start = Date.now();
      await two.waitFor("leads", {timeout: 5000});
      return `yes, after ${Date.now() - start} ms`;
    });
    p = two;
    await p.setSize(900, 700);
    await q("j IndexedDB: 20 MB Blob, page reloaded", async () => {
      const saved = await p.eval(() => probe.saveBig(20 * 1024 * 1024));
      await p.reload();
      const start = Date.now(), read = await p.eval(() => probe.readBig());
      return `${saved.hash === read.hash ? "same bytes" : "DIFFERENT"}, Blob ${read.isBlob}, type kept ${read.type === "application/pdf"}, `
        + `saved in ${saved.ms} ms, read in ${Date.now() - start} ms; storage.persisted() ${read.persisted}, quota ${read.quotaGB} GB`;
    });
    for (const n of [1, 2]) {
      await q(`k downloads.download into a subfolder, time ${n}`, async () => {
        const r = await p.eval(() => probe.save("EasyCanvas/Course åäö/file.pdf"));
        if (r.error) return r.error;
        const there = fs.existsSync(r.filename) && fs.readFileSync(r.filename, "utf8") === "%PDF probe";
        return `${r.state}: ${path.relative(b.downloads, r.filename).replaceAll("\\", "/")}, on disk ${there}, downloads.show: ${r.show}`;
      });
    }
    await q("l notifications.create", () => p.eval(() => probe.notify()));
    await q("m background", async () => (await p.eval(() => chrome.storage.local.get("background"))).background
      || "didn't run");
    await q("m toolbar button opens the page", async () => {
      await b.clickToolbarButton();
      await b.waitForPage("#clicked", {timeout: 5000});
      return "yes";
    });
    if (name === "chrome") {
      await q("m errors and warnings about the manifest", async () => {
        const page = await b.open("chrome://extensions/");
        return page.eval(async (id) => {
          const x = await chrome.developerPrivate.getExtensionInfo(id);
          return {manifest: x.manifestErrors.map((e) => e.message), runtime: x.runtimeErrors.map((e) => e.message)};
        }, b.id);
      });
    } else {
      await q("m errors and warnings about the manifest", () => b.system((id) => {
        const {extension} = WebExtensionPolicy.getByID(id);
        return {errors: extension.errors || [], warnings: extension.warnings || []};
      }, b.id));
    }
    note(name, "policy violations and errors on the page", [...new Set(p.errors().map((m) => m.text.slice(0,
      150)))].join(" | ") || "none");
  } finally { await b.close(); await fake.close(); }

  await other(name, "object-src 'self' blob:", (m) => {
    const csp = m.content_security_policy;
    csp.extension_pages = csp.extension_pages.replace("object-src 'none'", "object-src 'self' blob:");
  }, async (p, b, q) => {
    await q("f <object>/<embed> with object-src 'self' blob:", async () =>
      `object: ${await showPdf(p, name, "object-blob", "object", "")}; embed: ${await showPdf(p, name, "embed-blob", "embed", "")}`);
    await q("f iframe with object-src 'self' blob:", () => showPdf(p, name, "iframe-object-blob", "iframe", ""));
  });
  await other(name, "no frame-src blob:", (m) => {
    const csp = m.content_security_policy;
    csp.extension_pages = csp.extension_pages.replace("frame-src 'self' blob:", "frame-src 'self'");
  }, (p, b, q) => q("f iframe without blob: in frame-src", () => showPdf(p, name, "iframe-no-blob", "iframe", "")));
  await other(name, "file host without permission", (m) => {
    const csp = m.content_security_policy;
    csp.extension_pages = csp.extension_pages.replace("connect-src 'self'", "connect-src 'self' http:");
    m.permissions.push("declarativeNetRequestWithHostAccess");
  }, async (p, b, q, fake) => {
    fake.state.filesHost = "files.localhost";
    const meta = fake.state.data["courses/1/files/701"];
    await b.open(fake.url + "/login/fake");
    await q("d the file host isn't in host_permissions", async () => {
      const r = await p.eval((u) => probe.get(u), meta.url);
      return r.error || `${r.status}, ${r.size} bytes`;
    });
    await q("c3 Origin removed by declarativeNetRequest", async () => {
      const rule = await p.eval((h) => probe.dropOrigin(h), "127.0.0.1");
      if (rule.error) return rule.error;
      const token = await p.eval((u) => probe.csrf(u), fake.url);
      const r = await p.eval((u, t) => probe.change(u, "POST", {user_id: "self"}, t), fake.url
        + "/api/v1/groups/72/memberships", token);
      return `${r.status ?? r.error}; Origin header: ${fake.state.requests.at(-1).headers.origin ?? "absent"}`;
    });
  });
  // a fresh start each: Chrome's prompt stays
  for (const [origin, accept] of [["https://*/*", true], ["http://*/*", false]]) {
    await other(name, `permissions ${origin}`, () => {}, async (p, b, q) => {
      await q(`n permissions.request ${origin} without a click`, () => p.eval((o) => probe.askNow(o), [origin]));
      await q(`n permissions.request ${origin} in a real click`, async () => {
        await p.eval((o) => { window.wanted = o; }, [origin]);
        await p.click("#ask");
        let asked = "";
        if (name === "firefox") asked = `prompt: "${await b.answerPrompt(accept)}", ${accept ? "accepted" : "refused"}; `;
        const answer = await p.waitFor(() => window.asked !== "open" && [window.asked],
          {timeout: 4000}).catch(() => null);
        const now = await p.eval((o) => chrome.permissions.contains({origins: o}), [origin]);
        return `${asked}${answer ? `answer ${answer[0]}` : "a prompt, still open after 4 s (nothing here can answer it)"}; granted: ${now}`;
      });
    });
  }
}

/** Start again with a changed manifest and ask a few more questions. */
async function other(name, label, change, run, options = {}) {
  const dir = variant(change), fake = await startFakeCanvas();
  let b = null;
  try {
    b = await launch(name, {extension: dir, ...options});
    const p = await b.open("/index.html", {width: 900, height: 700});
    await run(p, b, (question, r) => ask(name, question, r), fake);
  } catch (e) {
    note(name, `manifest with ${label}`, (b ? "FAILED: " : "the browser refuses the extension: ")
      + e.message.split("\n")[0]);
  } finally {
    await b?.close();
    await fake.close();
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

if (shots) fs.mkdirSync(shots, {recursive: true});
const ran = [];
for (const name of names) {
  if (!available(name)) { console.log(`${name} isn't installed here: skipped`); continue; }
  try { await main(name); } catch (e) { note(name, "the run", "STOPPED: " + e.stack); }
  ran.push(name);
}
for (const [question, row] of [...answers].sort(([x], [y]) => (x < y ? -1 : 1))) {
  console.log(`\n${question}`);
  for (const name of ran) console.log(`  ${name.padEnd(8)}${row[name] ?? "-"}`);
}
const bad = [...answers.values()].flatMap((r) => Object.values(r)).filter((v) => /^(FAILED|STOPPED)/.test(v)).length;
console.log(`\n${answers.size} questions, ${bad} that failed to run`);
process.exit(bad ? 1 : 0);
