// AI help for one course: which tasks are required, optional or a bonus, going by what the course says (a port of
// canvas-app/ai_obligation.py).
//
// The rules in obligation.js only see names. What really counts is usually written in the syllabus or the course PM:
// "nio obligatoriska inlämningsuppgifter, en frivillig dugga", "duggorna är inte obligatoriska men kan ge upp till
// 5 bonuspoäng". For a course the user pointed the AI at (ai_files.optedIn) and only when they press "Find which tasks
// are required", the app sends:
// - the sentences that talk about requirements (obligatory, bonus, pass, examination …), with the sentence before and
//   after, from the course's syllabus, its pages that look like a course PM ("Kurs-PM", "Course information",
//   "Examination" …), and, only if the user also let the AI read downloaded files for this course, downloaded files
//   that look like a course PM;
// - the task list (name, kind, the teacher's group for it, points, pass/fail).
// The AI answers with a label and the exact words it went by. An answer is kept only if those words really are in the
// text that was sent (so it can't make up a rule), and the task page shows them as evidence.
//
// Your own choice still wins; the AI's (with a quote) comes before the name rules. Answers are kept across syncs and
// removed when the user stops the AI on the course. Before the first run the page shows exactly what is sent.
import * as ai from "./ai.js";
import * as aiFiles from "./ai_files.js";
import * as content from "./content.js";
import { AIError, AIObligationError } from "./errors.js";
import { SPACE, strip } from "./html.js";
import * as obligation from "./obligation.js";
import { charCount, cut } from "./pdftext.js";

const { optedIn, readsFiles } = aiFiles;
const MAX_SOURCE = 5000; // characters of excerpts per source
const MAX_TEXT = 14000; // characters of excerpts per question
const MAX_TASKS = 120;
const MAX_FILE_READ = 60000; // characters read from a downloaded course PM before picking its sentences
const LONG = 400; // a "sentence" longer than this is cut to the words around the matched one

// Python's \s and \b (JavaScript's \b takes å, ä and ö for the end of a word)
const GAP = `[${SPACE}-]*`, END = "(?![\\p{L}\\p{N}_])";
const PM_TITLE = new RegExp(`kurs${GAP}pm|course${GAP}(?:pm|memo|information|info|overview)|syllabus|kursplan|` +
  "examination|examinationsform|betyg|grading|kursinformation|om kursen|about the course|välkommen|welcome", "iu");
const KEY = new RegExp("obligatori|mandatory|compulsory|required|requirement|krav|måste|must" + END + "|frivillig|" +
  "optional|voluntary|bonus|godkän|passing|pass" + END + "|examination|betyg|grade" + END + "|grading|redovis|" +
  "inte nödvändig|not necessary|valfri", "iu");
const SENTENCE_END = new RegExp(`(?<=[.!?:;])[${SPACE}]+|\\n+`, "u");

export const SYSTEM =
  "You help a university student see which of a course's tasks they have to do. You get excerpts from the " +
  "course's own texts (syllabus, course PM) and the list of its tasks. For each task the texts clearly say " +
  "something about, decide: required (must be done or passed to pass the course), optional (not needed to " +
  "pass: practice, voluntary, only needed in a special case) or bonus (optional, but gives bonus points). " +
  "Answer with JSON only, no other text: " +
  '{"tasks": [{"task": "t1", "label": "required", "quote": "exact words from the excerpts"}]}. ' +
  "quote: copy, word for word, the shortest part of the excerpts (under 25 words) that shows it; it must be in " +
  'the excerpts exactly. A sentence about a group of tasks ("all labs", "the quizzes", "inlämningsuppgifterna") ' +
  "applies to each task in that group. Leave out tasks the excerpts don't clearly cover: don't guess from the " +
  "names alone. Use only task ids from the list.";

// ---------- the question ----------
/** The sentences of a text that talk about requirements, each with the sentence before and after, in order. */
export function excerpts(text, limit = MAX_SOURCE) {
  const sentences = (text || "").split(SENTENCE_END).filter((s) => strip(s));
  const keep = new Set();
  sentences.forEach((s, i) => { if (KEY.test(s)) keep.add(i - 1).add(i).add(i + 1); });
  const out = [];
  let size = 0, last = null;
  for (const [i, sentence] of sentences.entries()) {
    if (!keep.has(i)) continue;
    let s = ai.squeeze(sentence);
    if (charCount(s) > LONG) { // a timetable or list with no full stops: only the words around the match
      const m = KEY.exec(s);
      if (!m) continue;
      const at = charCount(s.slice(0, m.index));
      s = `…${[...s].slice(Math.max(0, at - LONG / 2), at + LONG / 2).join("")}…`;
    }
    const piece = last === null || last === i - 1 ? s : `… ${s}`;
    if (size + charCount(piece) > limit) break;
    out.push(piece);
    size += charCount(piece) + 1;
    last = i;
  }
  return out.join(" ");
}

/** [[name, excerpt text], ...] for one course: syllabus, PM-like pages, and (if allowed) downloaded PM files. */
export async function sources(cache, courseId, files = null) {
  const found = [];
  const syllabus = cache.syllabus(courseId);
  if (syllabus) found.push(["Syllabus", excerpts(content.text(syllabus))]);
  for (const [title, body] of cache.pagesWithTitles(courseId, PM_TITLE)) {
    found.push([`Page “${title}”`, excerpts(content.text(body))]);
  }
  const texts = await aiFiles.fileTexts(cache, files, courseId, MAX_FILE_READ, (name) => PM_TITLE.test(name));
  for (const [id, text] of texts) found.push([`File “${cache.file(id)?.download?.name}”`, excerpts(text)]);
  const kept = [];
  let total = 0;
  for (const [name, all] of found) {
    if (!all) continue;
    const text = cut(all, MAX_TEXT - total);
    if (!text) break;
    kept.push([name, text]);
    total += charCount(text);
  }
  return kept;
}

/** A number as Python's "%g" writes it: 7.5, 10, 1e+06. */
export function formatPoints(x) {
  const [digits, exponent] = x.toExponential(5).split("e");
  if (exponent >= -4 && exponent < 6) return String(Number(x.toPrecision(6)));
  return `${Number(digits)}e${exponent[0]}${exponent.slice(1).padStart(2, "0")}`;
}

const TASKS = "\n\nTasks:\n";

/** [prompt, Map("t1" -> task id)]. */
export function buildPrompt(courseName, srcs, tasks) {
  const tids = new Map(), lines = [];
  for (const t of aiFiles.nearestTasks(tasks, MAX_TASKS)) {
    const tid = `t${tids.size + 1}`;
    tids.set(tid, t.id);
    const bits = [tid, t.name, t.kind || "assignment"];
    if (t.group_name) bits.push(`group: ${t.group_name}`);
    if (t.grading_type === "pass_fail") bits.push("pass/fail");
    else if (t.points) bits.push(`${formatPoints(t.points)} points`);
    lines.push(bits.map(ai.squeeze).join(" | "));
  }
  const text = srcs.map(([name, body]) => `[${name}]\n${body}`).join("\n\n");
  return [`Course: ${courseName}\n\nExcerpts from the course's texts:\n${text}${TASKS}${lines.join("\n")}`, tids];
}

const norm = (s) => (s || "").toLowerCase().replace(/[^\p{L}\p{N}_]+/gu, " ").trim();

/** [[[task id, label, quote], ...], whole] from the AI's answer. Unknown ids, other labels, and quotes that aren't in the
 * text that was sent are dropped. whole: ai.readRows. */
export function parse(text, tids, sent) {
  const [data, whole] = ai.readRows(text, ["tasks", "results"], "task");
  const haystack = norm(sent), out = new Map();
  for (const row of data) {
    const tid = strip(ai.asText(row.task)), label = strip(ai.asText(row.label)).toLowerCase();
    const quote = cut(ai.squeeze(ai.asText(row.quote)), 300), q = norm(quote);
    if (!tids.has(tid) || out.has(tid) || !obligation.LABELS.includes(label)) continue;
    if (charCount(q) < 8 || !haystack.includes(q)) continue;
    out.set(tid, [tids.get(tid), label, quote]);
  }
  return [[...out.values()], whole];
}

// ---------- the user's agreement (separate from "Find where files belong": different text is sent) ----------
function agreement(cache, courseId) {
  const files = readsFiles(cache, courseId) ? "|files" : "";
  return `obligation|${ai.hostOf(ai.loadConfig(cache).base_url)}|${courseId}${files}|v1`;
}

export const agreed = (cache, courseId) => aiFiles.hasAgreed(cache, agreement(cache, courseId));

export function privacyNote(cache, files = false) {
  const more = files ? ", and from the downloaded files of this course that look like a course PM" : "";
  return `Finding which tasks are required ${ai.whereTo(ai.loadConfig(cache).base_url)}: the course's name, its task names ` +
    "(with kind, the teacher's group, points or pass/fail), and the sentences about requirements from its syllabus and " +
    `pages that look like a course PM${more}. Your Canvas login and grades are never sent.`;
}

// ---------- running it ----------
export class Classifier {
  constructor(cache, files = null) {
    Object.assign(this, { cache, files });
    this.busy = false;
    this.running = new Map(); // course id -> started_at
    this.client = () => ai.client(cache); // (the tests put another one here)
  }

  async inputs(courseId) {
    const { cache } = this;
    const course = cache.courses().find((c) => c.id === courseId);
    if (!course) throw new AIObligationError(aiFiles.NO_COURSE);
    const srcs = await sources(cache, courseId, this.files);
    const tasks = cache.tasks(courseId);
    if (!tasks.length) throw new AIObligationError("This course has no tasks.");
    if (!srcs.length) {
      throw new AIObligationError("This course's syllabus and pages don't say anything about what's required, so there's " +
        "nothing for the AI to go by. If you've downloaded the course PM, let the AI read files " +
        "you've downloaded, then try again.");
    }
    return [...buildPrompt(course.name, srcs, tasks), srcs.map(([name]) => name)];
  }

  /** Exactly what a run would send, for the page to show before the first run. */
  async preview(courseId) {
    const { cache } = this;
    if (!optedIn(cache).has(courseId)) throw new AIObligationError(aiFiles.NOT_ON);
    const [prompt] = await this.inputs(courseId);
    return { system: SYSTEM, prompts: [prompt], note: privacyNote(cache, readsFiles(cache, courseId)),
             agreed: agreed(cache, courseId) };
  }

  /** Asks the AI about one opted-in course and stores its labels. Returns what happened. */
  async run(courseId, fresh = false) {
    const { cache } = this;
    const run = new aiFiles.CourseRun(cache, courseId, () => agreement(cache, courseId));
    if (this.busy) throw new AIError("The AI is already working out which tasks are required. Wait for it to finish.");
    this.busy = true;
    const start = ai.nowSeconds();
    let answer, names;
    try {
      this.running.set(courseId, start);
      let prompt, tids;
      [prompt, tids, names] = await this.inputs(courseId);
      answer = await run.ask("obligation", SYSTEM, prompt, fresh, this.client, (text) => {
        const [found, whole] = parse(text, tids, prompt.split(TASKS)[0]);
        return [{ found }, whole];
      });
    } finally {
      this.running.delete(courseId);
      this.busy = false;
    }
    const { model, cached } = answer;
    const known = new Set(cache.tasks(courseId).map((t) => t.id));
    const found = answer.found.filter(([id]) => known.has(id));
    const info = { at: ai.nowSeconds(), model, seconds: ai.since(start), cached, tasks: found.length, sources: names };
    await run.save(async () => {
      await cache.saveAiObligation(courseId, found, model, names.join(", "));
      await cache.setState(`ai_obligation:${courseId}`, info);
    });
    return info;
  }
}

export function status(cache, courseId, classifier = null) {
  const started = classifier?.running.get(courseId);
  return { last_run: optedIn(cache).has(courseId) ? cache.getState(`ai_obligation:${courseId}`) : null,
           running: started ? { seconds: Math.round(ai.nowSeconds() - started) } : null };
}

// ---------- routes (registered in app.js) ----------
export const GET = {
  "/api/ai/obligation": async (app, query) => {
    const courseId = aiFiles.courseIn(query);
    return courseId === null ? aiFiles.bad("need id") : [200, status(app.cache, courseId, app.classifier)];
  },
  "/api/ai/obligation/preview": (app, query) => aiFiles.answer(AIObligationError, () =>
    app.classifier.preview(aiFiles.courseIn(query) ?? -1)),
};

export const POST = {
  "/api/ai/obligation/run": async (app, query, body) => {
    const { cache } = app, courseId = body?.course_id;
    if (!ai.isInt(courseId)) return aiFiles.bad("need course_id");
    const refused = await aiFiles.refusal(cache, courseId, body.agree === true, () => agreement(cache, courseId),
                                          () => privacyNote(cache, readsFiles(cache, courseId)));
    return refused || aiFiles.answer(AIObligationError, async () => {
      const run = await app.classifier.run(courseId, body.fresh === true);
      return { ...status(cache, courseId), run };
    });
  },
};
