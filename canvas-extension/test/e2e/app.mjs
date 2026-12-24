// The whole app in real browsers, against the fake Canvas: connect, sync, read, download, search, quiz, hand in, two tabs …
//   node test/e2e/app.mjs [firefox] [chrome] [--shots folder] [--only expression] [--extension folder]
// --only: the steps whose name matches; most need earlier ones ("PDF|slow", as the slow preview is of a downloaded PDF).
// --extension: test another copy of extension/, such as one with a fix taken out, to see that a step notices.
// It loads a copy of extension/ whose manifest also allows this computer's own addresses; nothing else is changed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { available, launch } from "../browsers.js";
import { KEY, startFakeAI } from "../fakeai.js";
import { makePdf, makeZip, QUIZ_TOKEN, startFakeCanvas } from "../fakecanvas.js";

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args.splice(args.indexOf(name), 2)[1] : null);
const shots = option("--shots"), only = option("--only"), source = option("--extension");
const names = args.length ? args : ["firefox", "chrome"];
const here = (p) => fileURLToPath(new URL(p, import.meta.url));

function testCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "easycanvas-extension-"));
  fs.cpSync(source || here("../../extension"), dir, { recursive: true });
  const file = path.join(dir, "manifest.json"), manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  manifest.host_permissions.push("http://127.0.0.1/*", "http://localhost/*");
  fs.writeFileSync(file, JSON.stringify(manifest));
  return dir;
}

const has = (text) => [(t) => document.body.innerText.includes(t), { timeout: 15000 }, text];
const mainHas = (text) => [(t) => document.getElementById("main").innerText.includes(t), { timeout: 15000 }, text];
const framesHave = (text) => [(t) => [...document.querySelectorAll("iframe.content")]
  .some((f) => f.contentDocument?.body?.innerText.includes(t)), { timeout: 15000 }, text];
// presses the button (or link) with exactly these words, inside `within`
async function press(p, words, within = "body") {
  await p.waitFor((w, sel) => {
    document.querySelector("[data-test-press]")?.removeAttribute("data-test-press");
    const b = [...document.querySelectorAll(`${sel} button, ${sel} a`)].filter((x) => x.textContent.trim() === w && !x.disabled && x.checkVisibility()).at(-1);
    b?.setAttribute("data-test-press", "");
    return Boolean(b);
  }, { timeout: 15000 }, words, within);
  await p.click("[data-test-press]");
}
const go = (p, hash) => p.eval((h) => { location.hash = h; }, hash);
const synced = (p) => p.waitFor(() => /^Synced/.test(document.getElementById("sync-status").textContent), { timeout: 30000 });
async function syncNow(p) {
  await p.eval(() => { document.getElementById("sync-status").textContent = ""; });
  await p.click("#sync-button");
  await synced(p);
}

const steps = [];
// expected: what the browser may say in the console in this step, besides the usual refusals
const step = (name, run, expected = null) => steps.push([name, run, expected]);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- quizzes ----------
const attempts = (fake) => fake.state.data["courses/1/quizzes/41/submissions"].quiz_submissions;
const turnIns = (fake) => fake.state.changes().filter((c) => /complete$/.test(c)).length;
const inSeconds = (n) => new Date(Date.now() + n * 1000).toISOString();
const SAVING = /quiz_submissions\/\d+\/questions$/; // the address answers are sent to (reading them has parameters)
async function openQuiz(p, words) {
  await go(p, "#/");
  await p.waitFor(...mainHas("Upcoming"));
  await go(p, "#/quiz/41");
  await p.waitFor(...framesHave("Practice on vectors"));
  await pause(400); // the frame gets its height, which moves the button
  await press(p, words, "#main");
}
const questions = (p) => p.waitFor(() => document.querySelectorAll(".quiz-form .question").length === 8, { timeout: 15000 });
async function startAttempt(p) {
  await openQuiz(p, "Start an attempt…");
  await press(p, "Start the attempt", "dialog");
  await questions(p);
}
async function turnIn(p) {
  await press(p, "Turn in…", "#main");
  await press(p, "Turn in", "dialog");
  await p.waitFor(...mainHas("Turned in"));
}
// "Show in folder" would open a window on this computer: note what it's asked to show instead
const stubShow = (p) => p.eval(() => {
  const d = (globalThis.browser ?? chrome).downloads;
  window.shown = [];
  const stub = async (id) => { window.shown.push(id); };
  try { Object.defineProperty(d, "show", { value: stub, configurable: true, writable: true }); } catch { /* checked below */ }
  return d.show === stub;
});

step("connect: signed out first, then with the browser's login", async ({ b, p, fake }) => {
  await p.waitFor(...mainHas("Connect the app to Canvas"));
  await p.eval(() => { document.querySelector(".setup-address").open = true; });
  await p.type("#setup-address", fake.url, { clear: true });
  await press(p, "Connect");
  await p.waitFor(...mainHas("not signed in"));
  await p.waitFor(...mainHas("Sign in to Canvas"));
  const canvas = await b.open(fake.url + "/login/fake");
  await canvas.close();
  // coming back to the app's tab is enough where the browser tells the page it has the focus (headless Chrome doesn't)
  const byItself = await p.waitFor(() => !document.body.classList.contains("setup-mode"), { timeout: 3000 }).catch(() => false);
  if (!byItself) await press(p, "Connect");
  await synced(p);
  await p.waitFor(...has("Linear Algebra"));
  assert.ok(await p.eval(() => document.title.startsWith("Upcoming")));
  assert.deepEqual(fake.state.changes(), [], "a sync changes nothing in Canvas");
  assert.ok(!fake.state.requests.some((r) => r.server === "files"), "and downloads no files");
});

step("a task: its description, material, grade and rubric", async ({ p }) => {
  await go(p, "#/task/11");
  await p.waitFor(...framesHave("Read the guide"));
  await p.waitFor(...has("Lecture 1.pdf"));
  for (const text of ["Good work", "Correctness", "Check step 2"]) await p.waitFor(...mainHas(text));
  assert.equal(await p.eval(() => [...document.querySelectorAll("iframe.content")].some((f) => f.contentDocument.querySelector("script"))), false);
  // the frame uses the app's own style sheet
  assert.equal(await p.eval(() => getComputedStyle(document.querySelector("iframe.content").contentDocument.body).marginTop), "0px");
});

step("a file link in a Canvas text opens beside the task; downloading shows the PDF", async ({ p, fake, shot }) => {
  await go(p, "#/task/11");
  await p.waitFor(...framesHave("Read the guide"));
  await p.eval(() => { [...document.querySelectorAll("iframe.content")].map((f) => f.contentDocument.querySelector('a[href*="#/file/701"]')).find(Boolean).click(); });
  await press(p, "Download", "#side");
  await p.waitFor(() => document.querySelector("#side iframe.pdf")?.src.startsWith("blob:"), { timeout: 15000 });
  assert.equal(fake.state.leaks.length, 0, "the login never reached the file host");
  await new Promise((r) => setTimeout(r, 1500)); // the browser's PDF viewer
  await shot("task-with-pdf");
});

step("a new version in Canvas: marked, and the old copy is kept", async ({ b, p, fake }) => {
  fake.state.updateFile(701, makePdf("Lecture 1, second version"));
  await syncNow(p);
  await go(p, "#/file/701");
  await p.waitFor(...mainHas("updated in Canvas"));
  await press(p, "Get the new version", "#main");
  await p.waitFor(...mainHas("1 older copy kept"));
  await p.click("#main details summary");
  await press(p, "Save a copy", "#main");
  const folder = path.join(b.downloads, "EasyCanvas", "Linear Algebra");
  for (let i = 0; i < 100 && !(fs.existsSync(folder) && fs.readdirSync(folder).some((n) => /\(old .*\)\.pdf$/.test(n))); i++) await new Promise((r) => setTimeout(r, 100));
  await p.waitFor(() => !document.querySelector("#main .action button:disabled"), { timeout: 15000 }); // the browser has written it
  const [old] = fs.readdirSync(folder);
  assert.match(fs.readFileSync(path.join(folder, old), "latin1"), /vectors and bases/, "the first version's bytes");
  fs.rmSync(path.join(folder, old));
});

step("show in folder saves a copy under Downloads/EasyCanvas", async ({ b, p }) => {
  if (!await stubShow(p)) return "skipped: this browser doesn't let the test replace downloads.show";
  await press(p, "Show in folder", "#main");
  await p.waitFor("shown.length === 1", { timeout: 15000 });
  const file = path.join(b.downloads, "EasyCanvas", "Linear Algebra", "Lecture 1.pdf");
  assert.ok(fs.existsSync(file), "saved in the course's folder");
  await press(p, "Show in folder", "#main");
  await p.waitFor("shown.length === 2", { timeout: 15000 });
  assert.equal(fs.readdirSync(path.dirname(file)).length, 1, "not saved twice");
});

step("show in folder never shows another file that has got the stored number", async ({ b, p }) => {
  if (!await stubShow(p)) return "skipped: this browser doesn't let the test replace downloads.show";
  for (const kind of ["with its name", "a bare number, as stored before"]) {
    const other = await p.eval(async (bare) => {  // as after a restart of Firefox, which counts from 1 again
      const item = await saveCopy("/files/701/old/0", "Something else.pdf", "Linear Algebra");
      const known = JSON.parse(localStorage.getItem("savedCopies"));
      for (const key of Object.keys(known)) known[key] = bare ? item.id : { ...known[key], id: item.id };
      localStorage.setItem("savedCopies", JSON.stringify(known));
      window.shown.length = 0;
      return item.id;
    }, kind !== "with its name");
    await press(p, "Show in folder", "#main");
    await p.waitFor("shown.length === 1", { timeout: 15000 });
    const [id, name] = await p.eval(async () => [shown[0], (await (globalThis.browser ?? chrome).downloads.search({ id: shown[0] }))[0].filename]);
    assert.notEqual(id, other, `not the other file (${kind})`);
    assert.match(path.basename(name), /^Lecture 1( ?\(\d+\))?\.pdf$/);
  }
  fs.rmSync(path.join(b.downloads, "EasyCanvas"), { recursive: true, force: true });
});

step("a click on a link in a PDF doesn't replace the app", async ({ b, p, fake }) => {
  const before = fake.state.data.files[701].bytes, asked = p.asked;
  const visits = () => fake.state.requests.filter((r) => r.path === "/pdf-link").length;
  fake.state.updateFile(701, makePdf("Click me", 0, `${fake.url}/pdf-link`));
  await syncNow(p);
  await go(p, "#/file/701");
  await press(p, "Get the new version", "#main");
  await p.waitFor(() => !document.getElementById("main").innerText.includes("updated in Canvas"), { timeout: 15000 });
  await p.waitFor(() => document.querySelector("#main iframe.pdf")?.src.startsWith("blob:"), { timeout: 15000 });
  await pause(2500); // the browser's PDF viewer
  fake.state.clearLog();
  p.leave = false; // Chrome's viewer can't be kept from trying: the browser asks, and the answer here is Cancel
  try {
    let clicks = 0;
    do { // the viewer may not be ready for the first one
      await p.click("#main iframe.pdf");
      await pause(1500);
    } while (++clicks < 6 && !visits() && (clicks < 2 || (b.name === "chrome" && p.asked === asked)));
    assert.equal(visits(), 0, "the link wasn't followed");
    assert.ok((await p.url()).startsWith(`${b.origin}/index.html`), "the app is still there");
    if (b.name === "chrome") assert.ok(p.asked > asked, "the browser asked");
    // the same place with Ctrl: a new tab. It also shows that the click above did hit the link
    await p.click("#main iframe.pdf", { ctrl: true });
    for (let i = 0; i < 50 && !visits(); i++) await pause(100);
    assert.equal(visits(), 1, "Ctrl and a click opens the link");
    assert.ok((await p.url()).startsWith(`${b.origin}/index.html`));
  } finally { p.leave = true; }
  // (its tab stays open: Firefox's driver can't open tabs any more after closing one that a page opened)
  fake.state.updateFile(701, before); // for the steps after this one
  await syncNow(p);
}, /Blocked attempt to navigate/);

step("a slow preview doesn't cover the page you've moved on to", async ({ p }) => {
  await go(p, "#/");
  await p.waitFor(...mainHas("Upcoming"));
  await p.eval(async () => {
    const b = await backend;
    const quick = b.fileBlob;
    window.quickAgain = () => { b.fileBlob = quick; };
    b.fileBlob = async (...a) => { await new Promise((r) => setTimeout(r, 1500)); return quick.apply(b, a); };
    dropFileUrls("/files/");
  });
  try {
    await go(p, "#/file/701");
    await pause(500);
    await go(p, "#/grades");
    await p.waitFor(() => document.querySelector("#main h1")?.textContent === "Grades");
    await pause(2500);
    assert.deepEqual(await p.eval(() => [location.hash, document.querySelector("#main h1").textContent]), ["#/grades", "Grades"]);
  } finally { await p.eval(() => quickAgain()); }
});

step("Download and Delete with the keyboard: the focus isn't lost", async ({ p }) => {
  const focus = () => p.eval(() => document.activeElement.textContent.trim());
  await go(p, "#/file/703");
  const focusOn = (words) => p.waitFor((w) => {
    const x = [...document.querySelectorAll("#main button")].find((y) => y.textContent.trim() === w && !y.disabled);
    x?.focus();
    return Boolean(x);
  }, { timeout: 15000 }, words);
  await focusOn("Download");
  await p.key("Enter");
  await p.waitFor(() => document.querySelector("#main iframe.pdf"), { timeout: 15000 });
  await p.waitFor(() => document.activeElement.matches("#main .view-title"), { timeout: 3000 });
  await focusOn("Delete…");
  await p.key("Enter");
  await p.waitFor(() => document.querySelector("dialog"));
  await p.key("Escape");
  await p.waitFor(() => !document.querySelector("dialog"));
  await pause(200);
  assert.equal(await focus(), "Delete…", "back on the button after Esc");
  await press(p, "Delete…", "#main"); // not needed any more
  await press(p, "Delete", "dialog");
  await p.waitFor(...mainHas("Download the file to read it here"));
  assert.equal(await focus(), "Exercises.pdf");
});

step("pages and their pictures", async ({ p }) => {
  await go(p, "#/course/1/page/lab-rules");
  await p.waitFor(...framesHave("Rules"));
  await p.waitFor(() => { const i = [...document.querySelectorAll("iframe.content")].map((f) => f.contentDocument?.querySelector("img")).find(Boolean); return i?.src.startsWith("blob:") && i.naturalWidth > 0; }, { timeout: 15000 });
});

step("the course's tabs, discussions and grades", async ({ p }) => {
  for (const [hash, text] of [["#/course/1/modules", "Week 1"], ["#/course/1/files", "Lecture 1.pdf"], ["#/course/1/quizzes", "Warm-up quiz"],
    ["#/course/1/discussions", "Questions about vectors"], ["#/course/1/news", "Welcome"], ["#/course/1/groups", "Lab group 3"], ["#/grades", "Linear Algebra"]]) {
    await go(p, hash);
    await p.waitFor(...mainHas(text));
  }
  await go(p, "#/course/1/syllabus");
  await p.waitFor(...framesHave("Grading"));
  await go(p, "#/discussion/61");
  await p.waitFor(...framesHave("What is a basis?"));
  await go(p, "#/course/1/groups");
  await p.waitFor(...mainHas("Joining or leaving a group changes it in Canvas itself. The app asks you first."));
});

step("Word, PowerPoint, Excel, zip and text files", async ({ p, shot }) => {
  for (const [id, text] of [[711, "Lab 2: Filters"], [712, null], [713, null]]) {
    await go(p, `#/file/${id}`);
    await press(p, "Download", "#main");
    await p.waitFor((t) => { const f = document.querySelector("#main iframe.content")?.contentDocument?.body; return f && f.innerText.trim() && (!t || f.innerText.includes(t)); }, { timeout: 15000 }, text);
  }
  await go(p, "#/file/715");
  await press(p, "Download", "#main");
  await p.waitFor(...mainHas("<b>not bold</b>"));
  await go(p, "#/file/714");
  await press(p, "Download", "#main");
  await press(p, "lab2/main.m", "#main");
  await p.waitFor(...mainHas("plot(x)"));
  await press(p, "lab2/sheet.pdf", "#main");
  await p.waitFor(() => document.querySelector(".zip-view iframe.pdf")?.src.startsWith("blob:"), { timeout: 15000 });
  await press(p, "lab2/plot.png", "#main");
  await p.waitFor(() => document.querySelector(".zip-view img.preview")?.naturalWidth > 0, { timeout: 15000 });
  await shot("zip");
});

step("search, also inside downloaded files", async ({ p }) => {
  await p.type("#search", "vectors", { clear: true });
  await p.waitFor(() => /Questions about/.test(document.getElementById("search-results").innerText), { timeout: 15000 });
  await p.type("#search", "USB stick", { clear: true });
  await p.waitFor(() => /Lab 2 notes\.txt/.test(document.getElementById("search-results").innerText), { timeout: 15000 });
  await p.key("Escape");
});

step("take a quiz: asked first, answers saved, turned in", async ({ p, fake, shot }) => {
  fake.state.data["courses/1/quizzes/41/submissions"].quiz_submissions.length = 0;
  fake.state.clearLog();
  await go(p, "#/quiz/41");
  await press(p, "Start an attempt…", "#main");
  assert.deepEqual(fake.state.changes(), [], "nothing before the user says yes");
  await press(p, "Start the attempt", "dialog");
  await p.waitFor(() => document.querySelectorAll(".question").length === 8, { timeout: 15000 });
  assert.equal(await p.eval((t) => document.documentElement.outerHTML.includes(t) || document.documentElement.outerHTML.includes("weight"), QUIZ_TOKEN), false);
  await p.click('input[name="q1"][value="11"]');
  await p.type('[name="q7"]', "Because å ä ö");
  await p.waitFor(...mainHas("Saved in Canvas at"));
  await p.waitFor(() => !/Saving/.test(document.querySelector(".quiz-status").textContent));
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(fake.state.saved[1], 11);
  assert.match(String(fake.state.saved[7]), /Because å ä ö/);
  await shot("quiz");
  await press(p, "Turn in…", "#main");
  await press(p, "Turn in", "dialog");
  await p.waitFor(...mainHas("Your score: 3 / 5"));
  assert.equal(fake.state.changes().filter((c) => /complete$/.test(c)).length, 1);
  await press(p, "See your answers", "#main");
  await p.waitFor(...mainHas("your answers"));
});

step("a quiz: answers that can't be saved are kept, tried again, and never left out unasked", async ({ p, fake }) => {
  const heal = () => { fake.state.failures.length = 0; };
  fake.state.clearLog();
  await startAttempt(p);
  try {
    fake.state.fail(SAVING, 500, Infinity);
    const essay = "My essay: if a<b & c>d then\n\n  x = 1;\nend"; // Canvas reads answers as HTML
    await p.eval((text) => {
      const box = document.querySelector('[name="q7"]');
      box.value = text;
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }, essay);
    await p.waitFor(...mainHas("Not saved in Canvas yet: question 7"));
    await press(p, "Turn in…", "#main");
    await p.waitFor(...mainHas("couldn't be saved in Canvas, so nothing was turned in"));
    assert.equal(await p.eval(() => document.querySelectorAll("dialog").length), 0, "the ordinary question isn't asked");
    assert.equal(turnIns(fake), 0);
    // leaving the quiz keeps the answer, and it's still sent when Canvas works again
    await go(p, "#/grades");
    await p.waitFor(() => document.querySelector("#main h1")?.textContent === "Grades");
    heal();
    for (let i = 0; i < 250 && !/My essay/.test(fake.state.saved[7]); i++) await pause(100);
    assert.equal(fake.state.saved[7], "My essay: if a&lt;b &amp; c&gt;d then<br><br>&nbsp; x = 1;<br>end", "saved by itself");
    await p.eval(() => { document.querySelectorAll("dialog").forEach((d) => d.close()); });
    await openQuiz(p, "Continue the attempt");
    await questions(p);
    assert.equal(await p.eval(() => document.querySelector('[name="q7"]').value), essay);
    // turned in without the last words only when the user says so, and they stay on the page
    fake.state.fail(SAVING, 500, Infinity);
    await p.type('[name="q7"]', " and more");
    await press(p, "Turn in…", "#main");
    await press(p, "Turn in without them…", "#main");
    assert.equal(turnIns(fake), 0);
    await press(p, "Turn in without them", "dialog");
    await p.waitFor(...mainHas("Canvas didn't get your last answer to question 7"));
    assert.equal(turnIns(fake), 1);
    assert.deepEqual(await p.eval(() => { const x = document.querySelector('[name="q7"]'); return [/and more/.test(x.value), x.readOnly]; }), [true, true]);
  } finally { heal(); }
}, /status of 500|api\/quiz/);

step("a quiz: another attempt, opened in another tab, is left alone", async ({ b, p, fake }) => {
  fake.state.clearLog();
  await startAttempt(p);
  const two = await b.open("/index.html#/", { width: 1440, height: 900 });
  // tab 2 turns in the attempt that tab 1 shows, and starts the next one
  const goOn = async () => {
    await openQuiz(two, "Continue the attempt");
    await questions(two);
    await turnIn(two);
    await startAttempt(two);
    return attempts(fake).at(-1);
  };
  try {
    let next = await goOn();
    await p.type('[name="q7"]', "For the first attempt");
    await p.waitFor(...mainHas("This attempt is already finished in Canvas"));
    await p.waitFor(...mainHas("Canvas didn't get your last answer to question 7"));
    assert.equal(fake.state.saved[7], undefined, "nothing was saved in the new attempt");
    assert.equal(next.workflow_state, "untaken");
    // the same when the old attempt's clock runs out
    next.end_at = inSeconds(15);
    await openQuiz(p, "Continue the attempt");
    await p.waitFor(...mainHas("Time left 0:"));
    const open = await goOn();
    assert.notEqual(open.attempt, next.attempt);
    await p.waitFor((t) => document.getElementById("main").innerText.includes(t), { timeout: 30000 }, "already finished in Canvas");
    await pause(1000);
    assert.equal(open.workflow_state, "untaken", "the newer attempt wasn't turned in");
    assert.equal(turnIns(fake), 2, "only what tab 2 turned in");
    await openQuiz(two, "Continue the attempt");
    await questions(two);
    await turnIn(two);
  } finally { await two.close(); }
}, /status of 40\d/);

step("a quiz: the time left is Canvas's, whatever this computer's clock says", async ({ p, fake }) => {
  fake.state.clearLog();
  await p.eval(() => { const real = Date.now; window.rightClock = () => { Date.now = real; }; Date.now = () => real() + 31 * 60000; });
  try {
    await startAttempt(p); // 30 minutes
    await p.waitFor(() => /Time left (30:00|29:\d\d)/.test(document.querySelector(".quiz-clock").textContent));
    await pause(2500);
    assert.equal(turnIns(fake), 0, "not turned in by a clock that's ahead");
    // the teacher gives more time while the last seconds run
    const now = attempts(fake).at(-1);
    now.end_at = inSeconds(6);
    await openQuiz(p, "Continue the attempt");
    await p.waitFor(...mainHas("Time left 0:"));
    now.end_at = inSeconds(1200);
    await p.waitFor(() => /Time left (20:00|19:\d\d)/.test(document.querySelector(".quiz-clock").textContent), { timeout: 15000 });
    assert.equal(turnIns(fake), 0, "Canvas is asked before anything is turned in");
    // and when the time really is over
    now.end_at = inSeconds(5);
    await openQuiz(p, "Continue the attempt");
    await p.waitFor(...mainHas("Time ran out, so your saved answers were turned in"));
    await pause(500);
    assert.equal(turnIns(fake), 1);
  } finally { await p.eval(() => rightClock()); }
});

step("hand in files, a text and a link", async ({ p, fake, tmp }) => {
  const file = path.join(tmp, "min lösning.txt");
  fs.writeFileSync(file, "My solution");
  for (const [label, mode] of [["Files", "201"], ["Files", "303"], ["Text", null]]) {
    fake.state.clearLog();
    if (mode) fake.state.uploadMode = mode;
    await go(p, "#/");
    await p.waitFor(...mainHas("Upcoming"));
    await go(p, "#/task/401");
    await p.waitFor(() => [...document.querySelectorAll(".handin button")].some((b) => /^Hand in/.test(b.textContent)), { timeout: 15000 });
    await p.waitFor(...framesHave("the lab guide"));
    await new Promise((r) => setTimeout(r, 400)); // the frame gets its height, which moves the button
    await p.click(".handin button");
    await p.waitFor(() => document.querySelector(".handin-kinds"), { timeout: 15000 });
    await p.eval((l) => { [...document.querySelectorAll(".handin-kinds label")].find((x) => x.textContent.trim() === l).querySelector("input").click(); }, label);
    if (mode) {
      await p.setFiles('.handin input[type="file"]', [file]);
      await p.waitFor(() => /min lösning\.txt/.test(document.querySelector(".handin-files")?.innerText), { timeout: 15000 });
    } else await p.type('.handin textarea[aria-label="Your text"]', "Mitt svar <b>");
    assert.deepEqual(fake.state.changes(), []);
    await press(p, "Hand in…", ".handin");
    await press(p, "Hand in", "dialog");
    await p.waitFor(...mainHas("Canvas has it"));
    assert.equal(fake.state.changes().filter((c) => /assignments\/401\/submissions$/.test(c)).length, 1, "handed in once");
    if (mode) {
      assert.equal(fake.state.uploads.at(-1).bytes.toString(), "My solution");
      assert.equal(fake.state.uploads.at(-1).filename, "min lösning.txt");
      assert.ok(!fake.state.uploads.at(-1).credentials && !fake.state.leaks.length, "the login stays with Canvas");
    }
  }
});

step("a sync that ends while you're writing doesn't throw your text away", async ({ p, fake }) => {
  fake.state.data["courses/4/assignments"][0].allowed_attempts = -1; // the earlier hand-ins used them all
  await go(p, "#/"); // the task still says "Handed in"
  await p.waitFor(...mainHas("Upcoming"));
  await go(p, "#/task/401");
  await p.waitFor(...framesHave("the lab guide"));
  await new Promise((r) => setTimeout(r, 400));
  await p.click(".handin button");
  await p.waitFor(() => document.querySelector(".handin-kinds"), { timeout: 15000 });
  await p.eval(() => { [...document.querySelectorAll(".handin-kinds label")].find((x) => x.textContent.trim() === "Text").querySelector("input").click(); });
  await p.type('.handin textarea[aria-label="Your text"]', "Half-written");
  await syncNow(p);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await p.eval(() => document.querySelector('.handin textarea[aria-label="Your text"]')?.value), "Half-written");
});

step("somebody else is signed in to Canvas: nothing is handed in, started or joined", async ({ p, fake, tmp }) => {
  const ada = fake.state.data["users/self"], file = path.join(tmp, "work.txt");
  const refused = [(...words) => words.every((w) => document.getElementById("main").innerText.includes(w)), { timeout: 15000 },
    "You're signed in to Canvas as Bob", "holds Ada's courses"];
  const says = (text) => p.waitFor((t) => document.querySelector("dialog")?.innerText.includes(t), { timeout: 15000 }, text);
  fs.writeFileSync(file, "Ada's work");
  fake.state.data["courses/4/assignments"][0].allowed_attempts = -1;
  fake.state.clearLog();
  try {
    for (const kind of ["Text", "Files"]) {
      fake.state.data["users/self"] = ada;
      await go(p, "#/");
      await p.waitFor(...mainHas("Upcoming"));
      await go(p, "#/task/401");
      await p.waitFor(...framesHave("the lab guide"));
      await pause(400); // the frame gets its height, which moves the button
      await p.click(".handin button");
      await p.waitFor(() => document.querySelector(".handin-kinds"), { timeout: 15000 });
      await p.eval((l) => { [...document.querySelectorAll(".handin-kinds label")].find((x) => x.textContent.trim() === l).querySelector("input").click(); }, kind);
      if (kind === "Files") {
        await p.setFiles('.handin input[type="file"]', [file]);
        await p.waitFor(() => /work\.txt/.test(document.querySelector(".handin-files")?.innerText), { timeout: 15000 });
      } else await p.type('.handin textarea[aria-label="Your text"]', "Ada's text");
      fake.state.data["users/self"] = { id: 99, name: "Bob Berg", short_name: "Bob" }; // while the form is open
      await press(p, "Hand in…", ".handin");
      await says("in Canvas as Ada?");
      await press(p, "Hand in", "dialog");
      await p.waitFor(...refused);
      if (kind === "Text") assert.equal(await p.eval(() => document.querySelector(".handin textarea").value), "Ada's text", "the text is still there");
    }
    assert.equal(fake.state.uploads.length, 0);
    await openQuiz(p, "Start an attempt…");
    await says("in Canvas as Ada?");
    await press(p, "Start the attempt", "dialog");
    await p.waitFor(...refused);
    await go(p, "#/course/1/groups");
    await p.waitFor(...mainHas("Project team A"));
    await press(p, "Join…", "#main");
    await says("in Canvas as Ada?");
    await press(p, "Join", "dialog");
    await p.waitFor(...refused);
    assert.deepEqual(fake.state.changes(), [], "nothing was sent");
  } finally { fake.state.data["users/self"] = ada; }
});

step("join and leave a group", async ({ p, fake }) => {
  fake.state.clearLog();
  await go(p, "#/course/1/groups");
  await p.waitFor(...mainHas("Project team A"));
  await press(p, "Join…", "#main");
  assert.deepEqual(fake.state.changes(), []);
  await p.waitFor(() => document.querySelector("dialog .primary, dialog .danger"));
  await p.click("dialog .primary, dialog .danger");
  await p.waitFor(() => !document.querySelector("dialog"), { timeout: 15000 });
  for (let i = 0; i < 50 && !fake.state.changes().length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(fake.state.changes(), ["POST groups/72/memberships"]);
  await p.waitFor(() => [...document.querySelectorAll("#main button")].some((x) => /^Leave/.test(x.textContent)), { timeout: 15000 });
});

step("AI: set up, shown what is sent, rank a task's material", async ({ p, shot }) => {
  const ai = await startFakeAI();
  try {
    await go(p, "#/settings");
    await p.waitFor(() => document.querySelector('select[aria-label="AI provider"]'), { timeout: 15000 });
    await p.eval(() => { const s = document.querySelector('select[aria-label="AI provider"]'); s.value = "custom"; s.dispatchEvent(new Event("change")); });
    await p.type('input[aria-label="Address"]', ai.url, { clear: true });
    await p.type('input[aria-label="Model"]', "test-model", { clear: true });
    await p.type('input[aria-label="Key"]', KEY);
    await press(p, "Save", ".ai-settings");
    await p.waitFor(...mainHas("Saved."));
    assert.equal(ai.requests.length, 0);
    ai.reply = JSON.stringify({ ranking: [{ id: "c1", score: 9, reason: "Needed for this" }] });
    await go(p, "#/task/401");
    await press(p, "Rank with AI", "#side");
    await p.waitFor(() => document.querySelector("dialog"));
    assert.equal(ai.requests.length, 0, "asked before anything is sent");
    await press(p, "Rank with AI", "dialog");
    await p.waitFor(() => /Ranked by/.test(document.getElementById("side").innerText), { timeout: 15000 });
    assert.equal(ai.requests[0].headers.authorization, `Bearer ${KEY}`);
    assert.ok(!ai.requests[0].headers.cookie);
    await go(p, "#/course/4");
    ai.reply = JSON.stringify({ links: [] });
    await press(p, "Let AI work on this course", "#main");
    await press(p, "Find where files belong", "#main");
    await p.waitFor(() => /Question/.test(document.querySelector("dialog .ai-preview-text")?.innerText), { timeout: 15000 });
    await shot("ai-preview");
    assert.equal(ai.requests.length, 1);
    await press(p, "Send and find where files belong", "dialog");
    await p.waitFor(...mainHas("0 files connected"));
    assert.equal(ai.requests.length, 2);
    assert.ok(!(await p.eval(async (key) => JSON.stringify(await api("/api/ai")).includes(key), KEY)), "the page never gets the key");
    await shot("ai-course");
  } finally { await ai.close(); }
});

step("bring data over from the earlier app", async ({ p, tmp }) => {
  const file = path.join(tmp, "export.zip"), pdf = makePdf("From the earlier app");
  fs.writeFileSync(file, makeZip({ "export.json": JSON.stringify({ app: "easycanvas", version: 1, nicknames: [{ course_id: 2, name: "Fysik" }],
    hidden: [{ kind: "task", id: 18 }], obligations: [{ task_id: 11, label: "bonus" }], quiz_reviews: [],
    downloads: [{ file_id: 703, course_id: 1, name: "Exercises.pdf", size: pdf.length, updated_at: null, modified_at: null, fetched_at: 1700000000,
      entry: "files/703/0", old_copies: [] }, { file_id: 701, course_id: 1, name: "x.pdf", entry: "files/703/0", old_copies: [] }] }), "files/703/0": pdf }));
  await go(p, "#/settings");
  await p.waitFor(...mainHas("Bring your data from the earlier app"));
  await p.setFiles('input[accept=".zip"]', [file]);
  await p.waitFor(...has("Brought over: 1 course name, 1 hidden task or course, 1 required / optional choice, 1 downloaded file. 1 file was left out"));
  await press(p, "OK", "dialog");
  await p.waitFor(...has("Fysik"));
  await go(p, "#/file/703");
  await p.waitFor(() => document.querySelector("#main iframe.pdf")?.src.startsWith("blob:"), { timeout: 15000 });
});

step("an imported quiz attempt: a link in it can't replace the app", async ({ b, p, fake, tmp }) => {
  const file = path.join(tmp, "quiz.zip");
  const html = `<p>Old question <a target="_top" href="${fake.url}/import-link">read this</a></p><script>x()</script>`;
  fs.writeFileSync(file, makeZip({ "export.json": JSON.stringify({ app: "easycanvas", version: 1, quiz_reviews: [
    { quiz_id: 41, attempt: 77, review: { source: "app", questions: [{ id: 7, type: "essay_question", html, answer: "Before" }] } }] }) }));
  await go(p, "#/settings");
  await p.waitFor(...mainHas("Bring your data from the earlier app"));
  await p.setFiles('input[accept=".zip"]', [file]);
  await p.waitFor(...has("Brought over: 1 quiz attempt."));
  await press(p, "OK", "dialog");
  await go(p, "#/quiz/41");
  await p.waitFor(...mainHas("Warm-up quiz"));
  await p.eval(async () => {
    const box = el("div", { id: "test-review" });
    main().prepend(box);
    await renderReview({ id: 41, html_url: null }, 77, box);
  });
  await p.waitFor(...framesHave("Old question"));
  await pause(600); // it's scrolled into view
  await p.click("#test-review iframe.content >> a");
  for (let i = 0; i < 50 && !fake.state.requests.some((r) => r.path === "/import-link"); i++) await pause(100);
  assert.ok(fake.state.requests.some((r) => r.path === "/import-link"), "the link works");
  assert.ok((await p.url()).startsWith(`${b.origin}/index.html`), "in a tab of its own");
});

step("a sync in one tab shows up in the other", async ({ b, p, fake }) => {
  const two = await b.open("/index.html#/", { width: 1440, height: 900 });
  try {
    await two.waitFor(...has("Hand-in 1"));
    for (const [name, syncing, watching] of [["New in tab two", two, p], ["New in tab one", p, two]]) {
      await go(watching, "#/");
      await watching.waitFor(...mainHas("Upcoming"));
      const list = fake.state.data["courses/1/assignments"];
      list.push({ ...list[0], id: 1000 + list.length, name, due_at: inSeconds(2 * 86400), submission: { workflow_state: "unsubmitted" } });
      await watching.eval(async () => { await pollSync(); }); // so that its next look is 10 s away: it doesn't see the sync run
      await syncNow(syncing);
      assert.equal(await watching.eval((n) => state.tasks.some((t) => t.name === n), name), false, "it hasn't looked yet");
      await watching.eval(async () => { await pollSync(); });
      assert.ok(await watching.eval((n) => state.tasks.some((t) => t.name === n) && document.getElementById("list").innerText.includes(n), name),
        `${name}: loaded and shown`);
    }
  } finally { await two.close(); }
});

step("a second tab shares the backend, and takes over when the first closes", async (t) => {
  const two = await t.b.open("/index.html#/task/11", { width: 1440, height: 900 });
  await two.waitFor(...has("Hand-in 1"));
  await two.eval(async () => { await post("/api/rename", { course_id: 1, name: "Linalg" }); });
  assert.equal(await t.p.eval(async () => (await api("/api/courses")).courses.find((c) => c.id === 1).name), "Linalg");
  await go(two, "#/file/711"); // stored bytes come through the other tab
  await two.waitFor(...mainHas("Lab 2 guide.docx"));
  await go(two, "#/file/701");
  await two.waitFor(() => document.querySelector("#main iframe.pdf")?.src.startsWith("blob:"), { timeout: 15000 });
  await t.p.close();
  t.p = two;
  assert.equal(await two.eval(async () => (await api("/api/courses")).courses.find((c) => c.id === 1).name), "Linalg");
  await two.eval(async () => { await load(); });
  await go(two, "#/course/1");
  await two.waitFor(...mainHas("Linalg"));
});

step("after a reload everything is still there, without asking Canvas", async ({ p, fake }) => {
  await synced(p);
  fake.state.clearLog();
  await go(p, "#/file/701");
  // Firefox gives up on a reload that comes while the PDF's own frame is still loading
  await p.waitFor(() => document.querySelector("#main iframe.pdf")?.src.startsWith("blob:"), { timeout: 15000 });
  await pause(500);
  await p.reload();
  await p.waitFor(() => document.querySelector("#main iframe.pdf")?.src.startsWith("blob:"), { timeout: 15000 });
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(fake.state.paths(), []);
});

step("signed out: what's stored stays readable, and signing in goes on", async ({ b, p, fake }) => {
  fake.state.logout();
  await p.click("#sync-button");
  await p.waitFor(() => !document.getElementById("sign-in-button").hidden, { timeout: 15000 });
  await go(p, "#/task/11");
  await p.waitFor(...framesHave("Read the guide"));
  // said where it can be seen in every width: in the menu, or above the page when the menu is a drawer
  const visible = (sel) => p.eval((s) => { const r = document.querySelector(s); const at = r.getBoundingClientRect();
    return r.checkVisibility() && at.left >= 0 && at.right <= innerWidth && at.top >= 0 && at.bottom <= innerHeight; }, sel);
  for (const [width, bar] of [[1440, false], [1150, true], [800, true], [390, true]]) {
    await p.setSize(width, 800);
    await p.waitFor((on) => document.querySelector("#sync-alert").checkVisibility() === on, {}, bar);
    assert.ok(await visible(bar ? "#sync-alert button" : "#sign-in-button"), `a way to sign in at ${width} px`);
    if (bar) assert.match(await p.eval(() => document.querySelector("#sync-alert").innerText), /signed out of Canvas/);
    // (for a moment after the window got narrower, a text's frame is still as wide as before)
    assert.ok(await p.waitFor(() => document.documentElement.scrollWidth <= innerWidth + 1, { timeout: 3000 }).catch(() => false), `nothing sticks out at ${width} px`);
  }
  await p.setSize(1440, 900);
  const canvas = await b.open(fake.url + "/login/fake");
  await canvas.close();
  await syncNow(p);
  assert.equal(await p.eval(() => document.getElementById("sign-in-button").hidden), true);
  assert.equal(await p.eval(() => document.getElementById("sync-alert").classList.contains("on")), false);
});

step("narrow, dark and light", async ({ p, shot }) => {
  await go(p, "#/task/11");
  await p.waitFor(...framesHave("Read the guide"));
  await shot("task-light");
  await p.eval(() => saveTheme("dark"));
  await shot("task-dark");
  await go(p, "#/");
  await p.waitFor(...mainHas("Upcoming"));
  await shot("upcoming-dark");
  await p.setSize(390, 800);
  await shot("upcoming-phone");
  assert.ok(await p.waitFor(() => document.documentElement.scrollWidth <= innerWidth + 1, { timeout: 3000 }).catch(() => false), "nothing sticks out on a phone");
  await p.type("#search", "vectors", { clear: true });
  await p.waitFor(() => /Questions about/.test(document.getElementById("search-results").innerText), { timeout: 15000 });
  await shot("search-phone");
  const box = await p.eval(() => { const r = document.getElementById("search-results").getBoundingClientRect(); return [r.left, innerWidth - r.right, document.documentElement.scrollWidth - innerWidth]; });
  assert.ok(box[0] >= 0 && box[1] >= 0 && box[2] <= 1, `the search results fit: ${box}`);
  await p.key("Escape");
  await p.setSize(1440, 900);
  await p.eval(() => saveTheme("system"));
});

step("Tab in Settings leaves the app where it is", async ({ p }) => {
  await go(p, "#/settings");
  await p.waitFor(...mainHas("Lecture 1.pdf"));
  await p.click("#main h1");
  await p.eval(() => { [...document.querySelectorAll("#main button")].find((x) => /^Choose the export file/.test(x.textContent)).focus(); });
  await p.key("Tab");
  await pause(300);
  assert.deepEqual(await p.eval(() => [scrollY, document.documentElement.scrollHeight <= innerHeight, document.activeElement.textContent]),
    [0, true, "Forget my data…"]);
});

step("delete a download, and forget everything", async ({ p, shot }) => {
  await go(p, "#/settings");
  await p.waitFor(...mainHas("Downloaded files"));
  await p.waitFor(...mainHas("Lecture 1.pdf"));
  await shot("settings");
  await p.click('input[aria-label="Select Lecture 1.pdf"]');
  await p.click(".downloads button:not([disabled])");
  await press(p, "Delete", "dialog");
  await p.waitFor(() => !/Lecture 1\.pdf/.test(document.querySelector(".downloads").innerText), { timeout: 15000 });
  await press(p, "Forget my data…", "#main");
  await press(p, "Forget my data", "dialog");
  await p.waitFor(...mainHas("Connect the app to Canvas"));
  assert.deepEqual(await p.eval(async () => (await api("/api/courses")).courses), []);
});

step("connect with an address as people type or paste it", async ({ p, fake }) => {
  await p.waitFor(...mainHas("Connect the app to Canvas"));
  await p.eval(() => { document.querySelector(".setup-address").open = true; });
  await p.waitFor(...mainHas("If your browser asks whether EasyCanvas may access your data on that site, choose Allow"));
  const stubbed = await p.eval(() => {  // the browser's own question can't be answered in Chrome: note it, and say no
    const real = (globalThis.browser ?? chrome).permissions, request = real.request;
    window.wanted = [];
    const stub = async (x) => { window.wanted.push(...x.origins); return false; };
    window.askAgain = () => { Object.defineProperty(real, "request", { value: request, configurable: true, writable: true }); };
    try { Object.defineProperty(real, "request", { value: stub, configurable: true, writable: true }); } catch { /* checked below */ }
    return real.request === stub;
  });
  if (stubbed) {
    await p.type("#setup-address", "canvas.kth.se/courses/123", { clear: true });
    await press(p, "Connect");
    await p.waitFor(...mainHas("The app can't reach canvas.kth.se unless you allow it"));
    assert.deepEqual(await p.eval(() => wanted), ["https://canvas.kth.se/*"]);
    await p.eval(() => askAgain());
  }
  await p.type("#setup-address", `${fake.url}/courses/1/modules?x=1#here`, { clear: true });
  await press(p, "Connect");
  await synced(p);
  await p.waitFor(...has("Linear Algebra"));
  if (!stubbed) return "(without canvas.kth.se: this browser doesn't let the test replace permissions.request)";
});

// refusals a normal sync gets, and what Firefox's own PDF viewer says when it's closed early
const USUAL = /status of 40[134]|offsetParent is not set/;

async function run(name) {
  const dir = testCopy(), tmp = fs.mkdtempSync(path.join(os.tmpdir(), "easycanvas-app-"));
  const fake = await startFakeCanvas({ extras: true });
  const start = () => launch(name, { extension: dir });
  const b = await start().catch((e) => { console.log(`${name} didn't start (${e.message}): once more`); return start(); }); // Firefox, now and then
  let failed = 0;
  try {
    const t = { b, fake, tmp, p: await b.waitForPage("index.html") }; // the extension opens the app when it's installed
    await t.p.setSize(1440, 900);
    t.shot = async (what) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await t.p.screenshot(path.join(shots, `${name}-${what}.png`)); } };
    for (const [i, [what, body, expected]] of steps.entries()) {
      if (only && i && !new RegExp(only).test(what)) continue;
      const from = Date.now(), before = t.p.errors().length;
      try {
        const note = await body(t);
        await t.p.eval("1"); // Firefox: collects the console
        const errors = t.p.errors().slice(before).filter((m) => !USUAL.test(m.text) && !expected?.test(m.text));
        assert.deepEqual(errors, [], "nothing in the console");
        console.log(`ok   ${name}: ${what} (${Date.now() - from} ms)${note ? ` ${note}` : ""}`);
      } catch (e) {
        failed++;
        console.log(`FAIL ${name}: ${what}\n     ${e.stack.split("\n").slice(0, 8).join("\n     ")}`);
        console.log(`     page: ${await t.p.eval(() => `${location.hash} | ${document.getElementById("main").innerText.slice(0, 300)}`).catch((x) => x.message)}`);
        for (const m of t.p.errors().slice(before)) console.log(`     console: ${m.text.slice(0, 300)}`);
        await t.shot(`FAIL-${i}`).catch(() => {});
        if (!i) break; // nothing works without a connection
        await t.p.eval(() => { document.querySelectorAll("dialog").forEach((d) => d.remove()); }).catch(() => {});
      }
    }
  } finally {
    await b.close();
    await fake.close();
    for (const d of [dir, tmp]) fs.rmSync(d, { recursive: true, force: true });
  }
  return failed;
}

let failed = 0;
for (const name of names) {
  if (!available(name)) { console.log(`skip ${name}: not installed`); continue; }
  failed += await run(name);
}
console.log(failed ? `${failed} failed` : "all ok");
process.exit(failed ? 1 : 0);
