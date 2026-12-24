// AI help for one course at a time: find which task each file belongs to (a port of canvas-app/ai_files.py).
//
// Teachers often put files in odd places: the instructions for "Inlämningsuppgift 4" in a module called "Week 2", or in
// a folder nobody looks in. For a course the user has pointed the AI at (and only then), the user can press "Find where
// files belong": the app sends the course's task names and file names (with where each sits in the course) to the AI
// service set up in Settings, and stores the links the AI is fairly sure about. Task pages then show those files under
// "Material for this task", marked as AI suggestions with the AI's reason, and each can be removed. A removed link
// stays removed when the AI is asked again.
//
// Rules:
// - The AI only ever sees courses in the opt-in list (ai_config's "courses"). Nothing runs in the background: a run
//   starts only when the user presses the button.
// - Before the first run for a course, the page shows the exact text that will be sent, and the user agrees. By default
//   only names are sent; the first lines of each task's description only if the user ticks that.
// - Never grades or anything of the Canvas login. The files themselves only for courses where the user also turned on
//   "Let the AI read files you've downloaded" (a second, separate opt-in, "read_files"): then the text of files the user
//   already downloaded from that course goes along with their names, here and in "Rank with AI". Nothing is downloaded
//   for it.
// - Building a question and waiting for the answer take a while, and the user can press Stop or change the settings
//   meanwhile. So a run looks again right before it sends each part and right before it saves (see CourseRun).
import * as ai from "./ai.js";
import * as content from "./content.js";
import { AIError, AIFilesError, SignInError, ZipNamesError } from "./errors.js";
import * as filetext from "./filetext.js";
import { strip } from "./html.js";
import { charCount, cut } from "./pdftext.js";
import { sharedClient } from "./textclient.js";
import * as zipnames from "./zipnames.js";

const { isInt, optedIn, readsFiles } = ai;
export { optedIn, readsFiles };

const MAX_TASKS = 80; // tasks sent per course (nearestTasks picks them when there are more)
const MAX_FILES = 200; // files per question; bigger courses are asked in several parts
const MAX_CHARS = 12000; // characters of file lines per question
const MAX_DESC = 300; // characters of a task's description, when the user agrees to send them
const MAX_FILE_TEXT = 600; // characters of a downloaded file's text per file, when the user lets the AI read files
const MIN_SCORE = 5; // the AI's "maybe" and up are kept (they show under "Maybe related"); below is dropped
export const SURE = 8; // from here the AI is sure: the file goes in the task's main list, and gets a tab
const SURE_POINTS = 60; // where it goes there, in the rules' points: after what the task links to (relevance.LINKED)
export const NO_REASON = "The AI thinks this belongs here.";
const ZIP_RETRY = 3 * 86400; // a zip that couldn't be looked inside is tried again after this
const ZIPS_AT_ONCE = 4;

export const SYSTEM =
  "You help a university student whose teachers often put course files in odd places. You get the " +
  "course's tasks (assignments, labs, quizzes, projects) and its files, each with where it sits in the " +
  "course. Find files that are clearly material for one specific task: its instructions, a template, " +
  "data or code to start from, the lab PM, a hand-out it refers to. Answer with JSON only, no other text: " +
  '{"links": [{"task": "t1", "file": "f1", "score": 8, "reason": "one short sentence"}]}. ' +
  "score: 10 = certainly belongs to this task, 5 = maybe. Include only links scoring 5 or more. A file " +
  "may belong to more than one task. Leave out general course material (lecture slides, the syllabus, " +
  "old exams) unless a task is clearly about it. Use only ids from the lists. Write each reason in " +
  "English, under 20 words.";

const STOPPED = "You stopped the AI on this course, so its answer wasn't used.";
const CHANGED = "The AI settings were changed while this was running, so nothing more was sent. Try again.";
export const NOT_ON = "The AI isn't set to work on this course.";
export const NO_COURSE = "This course isn't in the app. Sync, then try again.";
export const NO_PROVIDER = "Set up an AI provider in Settings first.";

// ---------- which courses the AI may work on ----------
const set = (list, courseId, on) =>
  [...new Set([...list.filter((c) => isInt(c) && c !== courseId), ...(on ? [courseId] : [])])].sort((a, b) => a - b);

/** Turns the AI on or off for a course. Off also ends file reading and drops the AI's required / optional labels. */
export function setOptedIn(cache, courseId, on) {
  return ai.updateConfig(cache, (cfg) => {
    cfg.courses = set(cfg.courses, courseId, on);
    if (!on) cfg.read_files = set(cfg.read_files, courseId, false); // turning it on again starts without file reading
  }, async () => { if (!on) await cache.clearAiObligation(courseId); });
}

export function setReadsFiles(cache, courseId, on) {
  return ai.updateConfig(cache, (cfg) => { cfg.read_files = set(cfg.read_files, courseId, on); });
}

/** Map(file id -> text) of the files you downloaded from a course (empty unless you let the AI read them). `wanted`:
 * which of the names to read. */
export async function fileTexts(cache, files, courseId, limit = MAX_FILE_TEXT, wanted = () => true) {
  const out = new Map();
  if (!files || !readsFiles(cache, courseId)) return out;
  const mine = [...cache.downloads().values()].sort((a, b) => a.file_id - b.file_id)
    .filter((d) => d.course_id === courseId && filetext.readable(d.name) && wanted(d.name || ""));
  for (const d of mine) {
    if (!readsFiles(cache, courseId)) return new Map(); // turned off meanwhile
    let text = "";
    try { text = await files.text(d.file_id, limit); } catch { /* it goes by its name then */ }
    if (text) out.set(d.file_id, text);
  }
  return out;
}

// ---------- the names inside zip files ----------
export const zipVersion = (f) => `${f.size}|${f.modified_at || f.updated_at}`;

/** Reads the names inside the course's zip files that aren't known yet (or changed): from the copy you downloaded, or
 * else by asking Canvas for only the zip's table of contents (zipnames.peek). Only called when the user starts an AI
 * run on an opted-in course. Returns how many zips there were to look at. */
export async function lookInsideZips(cache, files, courseId, onProgress = null) {
  if (!files) return 0;
  const known = cache.zipVersions();
  const todo = cache.courseGraph(courseId).files.filter((f) => {
    if (!f.name.toLowerCase().endsWith(".zip") || f.locked) return false;
    const [version, checked, ok] = known.get(f.id) || [null, 0, false];
    return version !== zipVersion(f) || !(ok || ai.nowSeconds() - checked < ZIP_RETRY);
  });
  let api = null, done = 0;
  const names = async (f) => {
    const blob = await files.localBlob(f.id).catch(() => null);
    if (blob) return sharedClient().names(blob);
    api ??= files.makeApi();
    const meta = await files._meta(api, f.id, courseId);
    if (!meta?.url || meta.locked_for_user) throw new ZipNamesError("locked");
    return zipnames.peek((start, length) => api.readRange(meta.url, start, length), meta.size);
  };
  const on = () => optedIn(cache).has(courseId);
  const waiting = [...todo];
  const work = async () => {
    for (let f; on() && (f = waiting.shift());) {
      // a broken zip, a locked file, a network error: null, and tried again another day
      const found = await names(f).catch((e) => {
        if (e instanceof SignInError) throw e; // says nothing about the zip
        return null;
      });
      if (!on()) return;
      await cache.saveZipNames(f.id, found, zipVersion(f));
      onProgress?.(++done, todo.length);
    }
  };
  await Promise.all(Array.from({ length: ZIPS_AT_ONCE }, work));
  return todo.length;
}

// ---------- the user's agreement to what's sent ----------
function agreement(cache, courseId, more) {
  const files = readsFiles(cache, courseId) ? "|files" : "";
  // v2: the names inside zip files were added to what's sent, so earlier agreements are asked again
  return `${ai.hostOf(ai.loadConfig(cache).base_url)}|${courseId}|${more ? "descriptions" : "names"}${files}|v2`;
}

export const hasAgreed = (cache, key) => ai.loadConfig(cache).course_agreed.includes(key);

/** Remembers that the user agreed. key: which text to which service (agreement() here and in ai_obligation.js). */
export function saveAgreement(cache, key) {
  return ai.updateConfig(cache, (cfg) => {
    if (!cfg.course_agreed.includes(key)) cfg.course_agreed.push(key);
  });
}

export const agreed = (cache, courseId, more) => hasAgreed(cache, agreement(cache, courseId, more));

export function privacyNote(cache, more, files = false) {
  const extra = more ? " and the first lines of each task's description" : "";
  const tail = files
    ? ", and the start of the text of each file you downloaded from this course (PDF, Word, PowerPoint, " +
      "Excel, text and code files, and the list of what's in zip files). Your Canvas login and grades are never sent."
    : ". Your Canvas login, your grades and your files themselves are never sent.";
  return `Finding where this course's files belong ${ai.whereTo(ai.loadConfig(cache).base_url)}: the course's name, its ` +
    `task names (with kind, due date and module)${extra}, and its file names (with their module and folder, and for zip ` +
    `files the names of the files inside)${tail}`;
}

// ---------- the question ----------
/** At most `limit` of a course's tasks: those still to come (soonest first), then those with no date, then the ones
 * that were due most recently. In the order they came in, so the question stays the same from day to day. */
export function nearestTasks(tasks, limit, now = null) {
  if (tasks.length <= limit) return [...tasks];
  now ??= `${new Date().toISOString().slice(0, 19)}Z`;
  const due = (t) => t.due_at || "";
  const byDue = (a, b) => ai.compareText(due(a), due(b));
  const coming = tasks.filter((t) => due(t) >= now).sort(byDue);
  const undated = tasks.filter((t) => !due(t));
  const past = tasks.filter((t) => due(t) && due(t) < now).sort((a, b) => byDue(b, a));
  const keep = new Set([...coming, ...undated, ...past].slice(0, limit).map((t) => t.id));
  return tasks.filter((t) => keep.has(t.id));
}

/** "file:7" / "task:11" -> the names of the modules it's in. */
function places(graph, tasks) {
  const modules = new Map(graph.modules.map((m) => [m.id, m.name]));
  const taskOf = new Map();
  for (const t of tasks) {
    if (t.quiz_id) taskOf.set(`Quiz:${t.quiz_id}`, t.id);
    if (t.discussion_id) taskOf.set(`Discussion:${t.discussion_id}`, t.id);
    taskOf.set(`Assignment:${t.id}`, t.id);
  }
  const where = new Map();
  for (const it of graph.items) {
    const name = modules.get(it.module_id), item = `${it.type}:${it.content_id}`;
    if (!name || (it.type !== "File" && !taskOf.has(item))) continue;
    const key = it.type === "File" ? `file:${it.content_id}` : `task:${taskOf.get(item)}`;
    if (!where.has(key)) where.set(key, []);
    if (!where.get(key).includes(name)) where.get(key).push(name);
  }
  return where;
}

/** [[prompt text, Map("t1" -> task id), Map("f1" -> file id)], ...], one per part of a big course. */
export function buildPrompts(courseName, graph, tasks, more = false, texts = null) {
  const where = places(graph, tasks);
  const module = (key) => (where.has(key) ? [`module: ${where.get(key).slice(0, 2).join("; ")}`] : []);

  const tids = new Map(), taskLines = [];
  const noDate = (t) => Number((t.due_at ?? null) === null);
  const inOrder = nearestTasks(tasks, MAX_TASKS).sort((a, b) => noDate(a) - noDate(b) ||
    ai.compareText(a.due_at || "", b.due_at || "") || ai.compareText(a.name, b.name));
  for (const t of inOrder) {
    const tid = `t${tids.size + 1}`;
    tids.set(tid, t.id);
    const bits = [tid, t.kind || "assignment", t.name];
    if (t.due_at) bits.push(`due ${cut(t.due_at, 10)}`);
    bits.push(...module(`task:${t.id}`));
    const desc = more ? content.text(t.description || "") : "";
    if (desc) bits.push(`description: ${ai.shorten(desc, MAX_DESC)}`);
    taskLines.push(ai.line(bits));
  }
  if (!tids.size) return [];

  const lower = (s) => (s || "").toLowerCase();
  const files = [...graph.files].sort((a, b) => ai.compareText(lower(a.folder), lower(b.folder)) ||
    ai.compareText(lower(a.name), lower(b.name)));
  const parts = [];
  let chars = 0;
  for (const f of files) {
    const bits = [f.name, ...module(`file:${f.id}`)];
    if (f.folder) bits.push(`folder: ${f.folder}`);
    if (f.zip_names?.length) bits.push(`contains: ${zipnames.summary(f.zip_names)}`);
    if (texts?.get(f.id)) bits.push(`text: ${texts.get(f.id)}`);
    const text = ai.line(bits), size = charCount(text);
    if (!parts.length || parts.at(-1).length >= MAX_FILES || chars + size > MAX_CHARS) {
      parts.push([]);
      chars = 0;
    }
    parts.at(-1).push([f.id, text]);
    chars += size;
  }
  return parts.map((part) => [
    `Course: ${courseName}\n\nTasks:\n${taskLines.join("\n")}\n\nFiles:\n` +
      part.map(([, text], n) => `f${n + 1} | ${text}`).join("\n"),
    tids, new Map(part.map(([id], n) => [`f${n + 1}`, id])),
  ]);
}

/** [[[task id, file id, score, reason], ...], whole] from the AI's answer; unknown ids are ignored. whole:
 * ai.readRows. */
export function parseLinks(text, tids, fids) {
  const [data, whole] = ai.readRows(text, ["links", "results"], "file");
  const out = new Map();
  for (const row of data) {
    const tid = strip(ai.asText(row.task)), fid = strip(ai.asText(row.file)), score = ai.asScore(row.score);
    const key = `${tid}|${fid}`;
    if (!tids.has(tid) || !fids.has(fid) || out.has(key) || score === null) continue;
    out.set(key, [tids.get(tid), fids.get(fid), score, cut(ai.squeeze(ai.asText(row.reason)), 200)]);
  }
  return [[...out.values()], whole];
}

// ---------- running it ----------
/** One AI run on a course, here and in ai_obligation.js: what may go to the AI, and what may be saved. agreementNow():
 * the agreement it needs (which text, to which service). It must be there, and stay the same for the whole run. */
export class CourseRun {
  constructor(cache, courseId, agreementNow) {
    Object.assign(this, { cache, courseId, agreementNow });
    if (!optedIn(cache).has(courseId)) throw new AIFilesError(NOT_ON); // the one place every run passes
    this.agreement = agreementNow();
  }

  stillOn() {
    if (!optedIn(this.cache).has(this.courseId)) throw new AIFilesError(STOPPED);
  }

  /** {...parsed answer, model, cached}: the saved answer to this question, or the AI's (parse(text) -> [object, whole];
   * only whole answers are saved). */
  async ask(what, system, prompt, fresh, client, parse) {
    let key;
    // checked and sent in one go, after any change that's just being saved (Stop, other settings)
    const { saved, asking } = await ai.locked(this.cache, () => {
      this.stillOn();
      key = ai.answerKey(what, ai.loadConfig(this.cache), system, prompt);
      const old = fresh ? null : this.cache.aiAnswer(key, ai.ANSWER_TTL);
      if (old) return { saved: old };
      if (this.agreementNow() !== this.agreement || !hasAgreed(this.cache, this.agreement)) {
        throw new AIFilesError(CHANGED);
      }
      return { asking: client().chat(system, prompt, 4000) };
    });
    if (saved) return { ...saved, cached: true };
    const [text, model] = await asking;
    const [answer, whole] = parse(text);
    await this.save(async () => { if (whole) await this.cache.saveAiAnswer(key, { ...answer, model }); });
    return { ...answer, model, cached: false };
  }

  /** Saves something of the run, unless the user pressed Stop. */
  save(job) {
    return ai.locked(this.cache, () => {
      this.stillOn();
      return job();
    });
  }
}

export class Placer {
  /** files: the Files object: downloaded copies, and Canvas for looking inside zips. */
  constructor(cache, files = null) {
    Object.assign(this, { cache, files });
    this.busy = false;
    this.progress = new Map(); // course id -> {done, total, started_at} while a run is going (for the page's bar)
    this.client = () => ai.client(cache); // (the tests put another one here)
  }

  async inputs(courseId, more) {
    const { cache } = this;
    const course = cache.courses().find((c) => c.id === courseId);
    if (!course) throw new AIFilesError(NO_COURSE);
    await lookInsideZips(cache, this.files, courseId, (done, total) => {
      const p = this.progress.get(courseId);
      if (p) p.label = `Looking inside zip files: ${done} of ${total}`;
    });
    const texts = await fileTexts(cache, this.files, courseId);
    const graph = cache.courseGraph(courseId);
    const tasks = cache.aiCourseTasks(courseId).map(({ raw, ...t }) => (more ? { ...t, description: raw?.description } : t));
    return [buildPrompts(course.name, graph, tasks, more, texts), graph];
  }

  /** Exactly what a run would send, for the page to show before the first run. */
  async preview(courseId, more = false) {
    if (!optedIn(this.cache).has(courseId)) throw new AIFilesError(NOT_ON);
    const [prompts] = await this.inputs(courseId, more);
    return { system: SYSTEM, prompts: prompts.map(([p]) => p), agreed: agreed(this.cache, courseId, more),
             note: privacyNote(this.cache, more, readsFiles(this.cache, courseId)) };
  }

  /** Asks the AI about one opted-in course and stores the links. Returns what happened. */
  async run(courseId, more = false, fresh = false) {
    const { cache } = this;
    const run = new CourseRun(cache, courseId, () => agreement(cache, courseId, more));
    if (this.busy) throw new AIError("The AI is already working on a course. Wait for it to finish.");
    this.busy = true;
    const start = ai.nowSeconds(), found = [];
    let model, cached = true, prompts, graph;
    try {
      this.progress.set(courseId, { done: 0, total: 1, started_at: start });
      [prompts, graph] = await this.inputs(courseId, more); // first looks inside new zip files (shown on the bar)
      run.stillOn();
      if (!prompts.length) throw new AIFilesError("This course has no tasks or no files, so there's nothing to connect.");
      this.progress.set(courseId, { done: 0, total: prompts.length, started_at: start });
      for (const [prompt, tids, fids] of prompts) {
        const answer = await run.ask("files", SYSTEM, prompt, fresh, this.client, (text) => {
          const [links, whole] = parseLinks(text, tids, fids);
          return [{ links }, whole];
        });
        found.push(...answer.links);
        model = answer.model;
        cached &&= answer.cached;
        this.progress.get(courseId).done++;
      }
    } finally {
      this.progress.delete(courseId);
      this.busy = false;
    }
    const tasks = new Set(graph.tasks.map((t) => t.id)), files = new Set(graph.files.map((f) => f.id));
    const keep = found.filter(([t, f, score]) => score >= MIN_SCORE && tasks.has(t) && files.has(f));
    const info = { at: ai.nowSeconds(), model, seconds: ai.since(start), cached, links: keep.length,
                   parts: prompts.length, more };
    await run.save(async () => {
      await cache.saveAiLinks(courseId, keep, model);
      await cache.setState(`ai_files:${courseId}`, info);
    });
    return info;
  }
}

export function status(cache, courseId, placer = null) {
  const { ready, provider } = ai.publicSettings(cache);
  const on = optedIn(cache).has(courseId);
  const running = placer?.progress.get(courseId);
  return { ready, provider, opted_in: on, reads_files: readsFiles(cache, courseId),
           last_run: on ? cache.getState(`ai_files:${courseId}`) : null, links: on ? cache.aiLinks(courseId).length : 0,
           running: running ? { ...running, seconds: Math.round(ai.nowSeconds() - running.started_at) } : null };
}

// ---------- the links on task pages ----------
/** Puts the AI's links for a task into its material lists (only for opted-in courses). Files the AI is sure about (SURE)
 * go in the main list; of the others, one the rules already list gets the AI's reason, and the rest go in material.ai.
 * downloads: Map(file id -> row). */
export function addToMaterial(cache, task, material, downloads) {
  material.ai = [];
  const isFile = (c) => c.type === "file";
  const listed = new Map([...material.main, ...material.maybe].filter(isFile).map((c) => [c.id, c]));
  const inMain = new Set(material.main.filter(isFile).map((c) => c.id));
  for (const ln of linksFor(cache, task).sort((a, b) => b.score - a.score)) {
    const row = listed.get(ln.file_id) || { type: "file", id: ln.file_id, name: ln.name, locked: Boolean(ln.locked),
                                            downloaded: downloads.has(ln.file_id), score: 0, reasons: [] };
    row.ai_link = ln.reason || NO_REASON;
    if (ln.score >= SURE && !inMain.has(ln.file_id)) {
      row.score = Math.max(row.score, SURE_POINTS);
      material.maybe = material.maybe.filter((c) => c !== row);
      material.main.push(row);
    } else if (!listed.has(ln.file_id)) {
      material.ai.push(row);
    }
  }
  material.main.sort((a, b) => b.score - a.score); // keeps the rules' order between equals
}

/** The AI's links for one task, without removed ones (none when the course isn't opted in). */
export function linksFor(cache, task) {
  if (!optedIn(cache).has(task.course_id)) return [];
  return cache.aiLinks(task.course_id).filter((ln) => ln.task_id === task.id);
}

// ---------- routes (registered in app.js) ----------
export const bad = (error) => [400, { error }];
export const conflict = (error) => [409, { error }];
/** The course in ?id=, or null. */
export const courseIn = (query) => (/^\d+$/.test(query.get("id") ?? "") ? Number(query.get("id")) : null);

/** The answer of a route that builds a question or asks the AI. */
export async function answer(Expected, run) {
  try {
    return [200, await run()];
  } catch (e) {
    if (e instanceof Expected || e instanceof AIFilesError) return conflict(e.message);
    if (e instanceof AIError) return [502, { error: e.message }];
    throw e;
  }
}

/** Why a run can't start (an answer for the page), or null. The user's agreement is saved here if they just gave it.
 * key(), note(): what they agree to, now. */
export async function refusal(cache, courseId, agree, key, note) {
  if (!optedIn(cache).has(courseId)) return conflict(NOT_ON);
  if (!ai.publicSettings(cache).ready) return conflict(NO_PROVIDER);
  if (!hasAgreed(cache, key()) && agree) await saveAgreement(cache, key());
  // looked up again: what's sent, or where to, may have changed while that was saved
  return hasAgreed(cache, key()) ? null : [409, { needs_agreement: true, note: note() }];
}

export const GET = {
  "/api/ai/course": async (app, query) => {
    const courseId = courseIn(query);
    return courseId === null ? bad("need id") : [200, status(app.cache, courseId, app.placer)];
  },
  "/api/ai/course/preview": (app, query) => answer(AIFilesError, () =>
    app.placer.preview(courseIn(query) ?? -1, query.get("more") === "1")),
};

export const POST = {
  "/api/ai/course": async (app, query, body) => {
    const { cache } = app, { course_id: courseId, on } = body || {};
    if (!isInt(courseId) || typeof on !== "boolean") return bad("need course_id and on (true or false)");
    if (on && !ai.publicSettings(cache).ready) return conflict(NO_PROVIDER);
    if (on && !cache.courses().some((c) => c.id === courseId)) return [404, { error: "This course isn't in the app." }];
    await setOptedIn(cache, courseId, on);
    return [200, status(cache, courseId)];
  },
  // Turn "Let the AI read files you've downloaded" on or off for a course. On needs confirm: true.
  "/api/ai/course/read-files": async (app, query, body) => {
    const { cache } = app, { course_id: courseId, on, confirm } = body || {};
    if (!isInt(courseId) || typeof on !== "boolean") return bad("need course_id and on (true or false)");
    if (on && !optedIn(cache).has(courseId)) return conflict("Let the AI work on this course first.");
    if (on && confirm !== true) return bad("need confirm: true");
    await setReadsFiles(cache, courseId, on);
    return [200, status(cache, courseId)];
  },
  "/api/ai/course/run": async (app, query, body) => {
    const { cache } = app, courseId = body?.course_id, more = body?.more === true;
    if (!isInt(courseId)) return bad("need course_id");
    const refused = await refusal(cache, courseId, body.agree === true, () => agreement(cache, courseId, more),
                                  () => privacyNote(cache, more, readsFiles(cache, courseId)));
    return refused || answer(AIFilesError, async () => {
      const run = await app.placer.run(courseId, more, body.fresh === true);
      return { ...status(cache, courseId), run };
    });
  },
  "/api/ai/link/remove": async (app, query, body) => {
    const { task_id: taskId, file_id: fileId } = body || {};
    if (!isInt(taskId) || !isInt(fileId)) return bad("need task_id and file_id");
    await app.cache.removeAiLink(taskId, fileId);
    return [200, { ok: true }];
  },
};
