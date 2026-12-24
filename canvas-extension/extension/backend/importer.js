// importer.js: bring your own things over from the Python app: Settings > "Export for the extension" there writes a zip
// with export.json and the downloaded files (canvas-app/export.py). Only what you made or chose; courses come from a
// sync. Nothing you already have here is replaced. The file is checked like any other input: ids are numbers, texts are
// texts, and HTML is cleaned again, whatever the export says about it.
import { FileError, ImportError, StoreError } from "./errors.js";
import { escapeHTML } from "./html.js";
import * as obligation from "./obligation.js";
import { openZipBlob } from "./zip.js";

const MAX_BYTES = 1.5 * 1024 * 1024 * 1024;
const MAX_JSON = 50 * 1024 * 1024;

const TOO_BIG = "This export is too big for the browser (over 1.5 GB). Delete some downloads in the earlier app and " +
  "export again.";
const KEPT = "What came before it is kept; choose the file again to bring over the rest.";
const NOT_OURS = "This isn't an EasyCanvas export. In the earlier app, choose Settings → Export for the extension.";
const UNREADABLE = "The browser couldn't read this file. It may have been moved or changed, or the computer is low " +
  "on memory.";

const list = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === "object") : []);
const id = (x) => Number.isSafeInteger(x) && x > 0;
const text = (x, max = 500) => typeof x === "string" && x.length > 0 && x.length <= max;
const orNull = (x, type) => (typeof x === type ? x : null);

/** Whether the browser couldn't get at the bytes, as opposed to there being something wrong with them. */
const unreadable = (e) => e instanceof DOMException || e instanceof RangeError; // (no memory: a RangeError)

/** The opened zip and what its export.json says. */
async function open(file) {
  if (file.size > MAX_BYTES) throw new ImportError(TOO_BIG);
  let zip, data;
  try {
    zip = await openZipBlob(file);
    data = JSON.parse(new TextDecoder().decode(await zip.read(zip.find("export.json"), MAX_JSON)));
  } catch (e) {
    throw new ImportError(unreadable(e) ? UNREADABLE : NOT_OURS);
  }
  if (data?.app !== "easycanvas" || data.version !== 1) throw new ImportError(NOT_OURS);
  return { zip, data };
}

// ---------- quiz attempts ----------
/** HTML from the Python app, cleaned as if it came from Canvas. Its links to its own views ("/#/task/1") are pointed at
 * this app's. */
function html(app, value) {
  if (typeof value !== "string") return "";
  // a picture's course would get lost: this is an address of the same picture that says it
  const body = value.replace(/( src=")\/files\/(\d+)\/image\?course=(\d+)"/g, '$1/courses/$3/files/$2"');
  const home = escapeHTML(app.baseUrl) + "/"; // clean() takes "/#/task/1" for an address in Canvas
  return app.clean(body).replace(/<a([^<>]*) href="([^"<>]*)"([^<>]*) target="_blank" rel="noopener noreferrer">/g,
    (link, before, href, after) => (href.startsWith(`${home}#/`)
      ? `<a${before} href="/index.html${href.slice(home.length)}"${after} target="_top">` : link));
}

const words = (x) => orNull(x, "string") ?? "";
const number = (x) => (Number.isFinite(x) ? x : null);
const scalar = (x) => (typeof x === "string" ? x : number(x));

/** Your answer, in one of the shapes the page knows: a text or number, a list of ids or matches, {blank: answer}. */
function answer(x) {
  if (Array.isArray(x)) {
    return x.map((v) => (v && typeof v === "object" ? { answer_id: scalar(v.answer_id), match_id: scalar(v.match_id) }
      : scalar(v)));
  }
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, scalar(v)]));
  return scalar(x);
}

/** A kept attempt, rebuilt from the fields the page uses (Quizzes._question), or null if it has no questions. */
function review(app, r) {
  const questions = list(r?.questions);
  if (!questions.length) return null;
  const label = (c) => ({ id: scalar(c.id), text: words(c.text), html: c.html ? html(app, c.html) : null });
  return {
    source: r.source === "app" ? "app" : "canvas",
    questions: questions.map((q) => {
      const type = words(q.type);
      const out = { id: scalar(q.id), type, name: words(q.name), points: number(q.points), html: html(app, q.html),
        answer: answer(q.answer), flagged: q.flagged === true, answerable: q.answerable === true,
        correct: [true, false, "partial"].includes(q.correct) ? q.correct : null, earned: number(q.earned) };
      if (["multiple_choice_question", "true_false_question", "multiple_answers_question",
        "matching_question"].includes(type)) out.choices = list(q.choices).map(label);
      if (type === "matching_question") {
        out.matches = list(q.matches).map((m) => ({ id: scalar(m.id), text: words(m.text) }));
      }
      if (type === "fill_in_multiple_blanks_question") out.blanks = list(q.blanks).map((b) => ({ id: words(b.id) }));
      if (type === "multiple_dropdowns_question") {
        out.blanks = list(q.blanks).map((b) => ({ id: words(b.id), options: list(b.options).map(label) }));
      }
      return out;
    }),
  };
}

// ---------- all of it ----------
export async function importData(app, file) {
  const { zip, data } = await open(file);
  const { cache } = app;
  const n = { names: 0, hidden: 0, labels: 0, quizzes: 0, files: 0, skipped: 0 };
  for (const r of list(data.nicknames)) {
    if (!id(r.course_id) || !text(r.name, 80) || cache.nickname(r.course_id)) continue;
    await cache.setNickname(r.course_id, r.name);
    n.names++;
  }
  const hidden = cache.hidden();
  for (const r of list(data.hidden)) {
    const there = { task: hidden.tasks, course: hidden.courses }[orNull(r.kind, "string")];
    if (!id(r.id) || !Array.isArray(there) || there.includes(r.id)) continue;
    await cache.setHidden(r.kind, r.id, true);
    n.hidden++;
  }
  for (const r of list(data.obligations)) {
    if (!id(r.task_id) || !obligation.LABELS.includes(r.label) || cache.ownObligation(r.task_id)) continue;
    await cache.setObligation(r.task_id, r.label);
    n.labels++;
  }
  for (const r of list(data.quiz_reviews)) {
    if (!id(r.quiz_id) || !id(r.attempt) || cache.quizReview(r.quiz_id, r.attempt)) continue;
    const kept = review(app, r.review);
    if (!kept) continue;
    await cache.saveQuizReview(r.quiz_id, r.attempt, kept, orNull(r.saved_at, "number") ?? Date.now() / 1000);
    n.quizzes++;
  }
  try {
    await importFiles(app, zip, list(data.downloads), n);
  } finally {
    app.files.textIndex.kick(); // also for those that came before something went wrong
  }
  const count = (k, one, many) => (n[k] ? `${n[k]} ${n[k] === 1 ? one : many}` : null);
  const parts = [count("names", "course name", "course names"),
    count("hidden", "hidden task or course", "hidden tasks and courses"),
    count("labels", "required / optional choice", "required / optional choices"),
    count("quizzes", "quiz attempt", "quiz attempts"),
    count("files", "downloaded file", "downloaded files")].filter(Boolean);
  const summary = parts.length ? `Brought over: ${parts.join(", ")}.` : "There was nothing new to bring over.";
  const left = n.skipped === 1 ? "1 file was" : `${n.skipped} files were`;
  return { ...n, summary: summary + (n.skipped ? ` ${left} left out (already here, or damaged).` : "") };
}

/** The downloaded files, one at a time. Counts them in n. */
async function importFiles(app, zip, downloads, n) {
  const entries = new Map(zip.entries.map((e) => [e.name, e]));
  /** A file in the zip as a Blob, or null if it's missing or damaged. */
  const blobOf = async (name) => {
    const e = entries.get(name);
    try {
      return e ? await zip.blob(e.index, MAX_BYTES) : null;
    } catch (error) {
      if (unreadable(error)) throw new FileError(UNREADABLE);
      return null;
    }
  };
  const have = app.cache.downloads();
  for (const r of downloads) {
    const ok = id(r.file_id) && id(r.course_id) && text(r.name) && text(r.entry) && !have.has(r.file_id);
    const blob = ok ? await blobOf(r.entry) : null;
    if (!blob) { n.skipped++; continue; }
    const old = [];
    for (const o of list(r.old_copies)) {
      const copy = text(o.entry) && text(o.name) ? await blobOf(o.entry) : null; // without it, the newest still counts
      if (copy) old.push({ blob: copy, name: o.name, size: copy.size, fetched_at: orNull(o.fetched_at, "number") });
    }
    const added = await app.files.adopt({ file_id: r.file_id, course_id: r.course_id, name: r.name,
      size: orNull(r.size, "number") ?? blob.size, updated_at: orNull(r.updated_at, "string"),
      modified_at: orNull(r.modified_at, "string"),
      fetched_at: orNull(r.fetched_at, "number") ?? Date.now() / 1000 }, blob, old);
    if (added) n.files++; else n.skipped++;
  }
}

export async function apiImport(app, query, body) {
  if (!(body?.file instanceof Blob)) return [400, { error: "need file" }];
  if (app.syncer.status().running) {
    return [409, { error: "A sync is running. Wait for it to finish, then try again." }];
  }
  try {
    return [200, await importData(app, body.file)];
  } catch (e) {
    if (e instanceof ImportError) return [409, { error: e.message }];
    if (e instanceof FileError || e instanceof StoreError) return [409, { error: `${e.message} ${KEPT}` }];
    throw e;
  }
}
