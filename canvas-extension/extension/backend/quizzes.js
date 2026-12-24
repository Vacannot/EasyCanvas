// quizzes.js: taking a classic Canvas quiz in the app: start (or resume) an attempt, save answers, turn it in.
//
// - The attempt's validation_token (Canvas's key for saving answers) stays here, in memory. It never goes to the page;
//   after a restart it's asked for again (Canvas returns it with your attempt).
// - Quizzes Canvas won't hand to the API, or that need something the app can't do, are refused with a plain reason and
//   taken in Canvas instead: one question at a time (Canvas: "Cannot receive one question at a time questions in the
//   API"), lockdown browser, access codes, IP filters, file-upload questions.
// - Starting an attempt and turning it in each need confirm = true from the page, which asks you first.
// - Answers and turning in are for one attempt, by its number. The page may show one that has ended meanwhile (another
//   tab, Canvas itself) while a newer one is open, which must not be touched.
// - Whose attempt it is: Canvas is asked who is signed in before an attempt starts (identity.js), and an attempt of
//   somebody else is never picked up. An answer or a turn-in carries the attempt's own key, so it needs no question.
import * as content from "./content.js";
import { CanvasError, QuizError, SignInError } from "./errors.js";
import { checkPerson, isMine } from "./identity.js";
import { plainError } from "./sync.js";

// question types the app can show and answer; others are taken in Canvas
const ANSWERABLE = new Set(["multiple_choice_question", "true_false_question", "short_answer_question",
  "essay_question", "fill_in_multiple_blanks_question", "multiple_answers_question", "multiple_dropdowns_question",
  "matching_question", "numerical_question", "calculated_question", "text_only_question"]);
const MAX_TEXT = 16 * 1024; // Canvas's limit for a text answer
const BLANK = /\[([^[\]\s]{1,60})\]/g;
const ONE_AT_A_TIME = "This quiz shows one question at a time, which Canvas only allows on its own site.";
const FINISHED = "This attempt is already finished in Canvas: it was turned in, or its time ran out.";
const RESULT = ["attempt", "score", "kept_score", "finished_at", "workflow_state", "time_spent"];

const now = () => Date.now() / 1000;
const isInt = Number.isInteger;
// never Canvas's text
const log = (quizId, what, e) => console.warn(`quiz ${quizId}: ${what} (${e.name} ${e.status ?? ""})`);
/** No answer, or one that doesn't tell whether Canvas did it. */
const unanswered = (e) => Boolean(e.unsure) || !isInt(e.status) || e.status >= 500 || e.status === 0;

/** What went wrong with a quiz, after "Couldn't …:". (plainError in sync.js is about fetching courses.) */
function why({ status }) {
  if (status === 429 || status >= 500) return `Canvas had a problem (error ${status}). Try again in a while.`;
  if (isInt(status)) return `Canvas answered with an error (${status}).`;
  return status === "network error" ? "Canvas didn't answer. Check your internet connection."
    : "Canvas didn't give a clear answer.";
}

/** A QuizError with a mark for the page. finished: the attempt is over. refused: Canvas doesn't take this answer.
 * unsure: nobody knows whether the change went through. */
const marked = (mark, message) => Object.assign(new QuizError(message), { [mark]: true });

/** Why this quiz must be taken in Canvas (from Canvas's quiz object), or null if the app can do it. */
export function whyNotHere(quiz) {
  if (quiz.locked_for_user) return content.text(quiz.lock_explanation) || "This quiz is locked.";
  if (quiz.one_question_at_a_time) return ONE_AT_A_TIME;
  if (quiz.require_lockdown_browser || quiz.require_lockdown_browser_for_results) {
    return "This quiz needs the lockdown browser.";
  }
  if (quiz.access_code) return "This quiz needs an access code.";
  if (quiz.ip_filter) return "This quiz can only be taken from certain networks.";
  const types = quiz.question_types || [];
  if (types.includes("file_upload_question")) return "This quiz asks you to upload files.";
  return types.some((t) => !ANSWERABLE.has(t)) ? "This quiz has a kind of question the app can't show yet." : null;
}

/** The quiz submission in Canvas's {"quiz_submissions": [...]} answer. */
const first = (reply) => reply?.quiz_submissions?.[0] || null;

export class Quizzes {
  constructor(cache, makeApi) {
    this.cache = cache;
    this.makeApi = makeApi;
    // App puts its own here, which knows the app's links
    this.clean = (html) => content.clean(html, "https://canvas.invalid");
    this._attempts = new Map(); // quiz id -> {id, attempt, token, course_id}
    this._running = new Map(); // "start 7", "turn in 7" -> its promise
  }

  /** The same thing asked for twice at once (two tabs, the timer and the button) is done once. */
  _once(name, work) {
    if (!this._running.has(name)) this._running.set(name, work().finally(() => this._running.delete(name)));
    return this._running.get(name);
  }

  // ---------- reading ----------
  _quiz(quizId) {
    const row = this.cache.quiz(quizId);
    if (!row) throw new QuizError("This quiz isn't in the app. Sync, then try again.");
    return row;
  }

  /** The error to tell for one from Canvas. Others (signed out) stay as they are. */
  _error(e, quizId, what) {
    if (!(e instanceof CanvasError)) return e;
    log(quizId, what, e);
    if (e.status === 403) {
      return new QuizError(`Canvas didn't let you ${what} (error 403). Take the quiz in Canvas instead.`);
    }
    if (e.status === 401 && /one question at a time/i.test(e.message)) return new QuizError(ONE_AT_A_TIME);
    return new QuizError(`Couldn't ${what}: ${why(e)}`);
  }

  /** Your attempts at a quiz, never somebody else's. */
  async _submissions(api, row) {
    const subs = (await api.get(`courses/${row.course_id}/quizzes/${row.id}/submissions`))?.quiz_submissions || [];
    if (subs.every((s) => isMine(this.cache, s))) return subs;
    await checkPerson(this.cache, api);
    return subs.filter((s) => isMine(this.cache, s)); // it is you: teachers get everybody's
  }

  /** Your unfinished attempt in Canvas, if there is one (also after the app was restarted). */
  async _inProgress(api, row) {
    return (await this._submissions(api, row)).filter((s) => s.workflow_state === "untaken").at(-1) || null;
  }

  _remember(row, sub) {
    if (!isMine(this.cache, sub)) throw new QuizError("Somebody else was signed in to Canvas just now. Try again.");
    if (!sub.validation_token) {
      throw new QuizError("Canvas didn't hand over the attempt. Take the quiz in Canvas instead.");
    }
    const state = { id: sub.id, attempt: sub.attempt, token: sub.validation_token, course_id: row.course_id };
    this._attempts.set(row.id, state);
    return state;
  }

  forget(quizId) { this._attempts.delete(quizId); }

  /** Can it be taken here, and is an attempt open? Asks Canvas (a quiz's settings can change). */
  async status(quizId) {
    const row = this._quiz(quizId);
    const api = this.makeApi();
    let quiz, sub, reason;
    try {
      quiz = await api.get(`courses/${row.course_id}/quizzes/${quizId}`);
      reason = whyNotHere(quiz);
      sub = reason ? null : await this._inProgress(api, row);
    } catch (e) {
      throw this._error(e, quizId, "check the quiz");
    }
    const used = Math.max(0, ...(row.results || []).map((r) => r.attempt || 0));
    const allowed = quiz.allowed_attempts ?? null;
    return {
      can_take_here: reason === null, reason, in_progress: Boolean(sub), attempt: sub ? sub.attempt : null,
      end_at: sub?.end_at ?? null,
      attempts_left: allowed === null || allowed === -1 ? null : Math.max(allowed - used, 0),
      time_limit: quiz.time_limit ?? null, question_count: quiz.question_count ?? null,
      hide_results: quiz.hide_results ?? null,
    };
  }

  // ---------- changing (each sent once, never retried) ----------
  /** Starts an attempt, or picks up the one already open. Returns the attempt (see attempt()). */
  start(quizId, confirm = false) {
    return this._once(`start ${quizId} ${confirm === true}`, () => this._start(quizId, confirm));
  }

  async _start(quizId, confirm) {
    const row = this._quiz(quizId);
    const api = this.makeApi();
    let sub = null, sending = false;
    try {
      const reason = whyNotHere(await api.get(`courses/${row.course_id}/quizzes/${quizId}`));
      if (reason) throw new QuizError(`${reason} Take it in Canvas instead.`);
      sub = await this._inProgress(api, row);
      if (!sub) {
        if (confirm !== true) throw new QuizError("Starting an attempt needs your confirmation.");
        await checkPerson(this.cache, api, "no attempt was started");
        sending = true;
        sub = first(await api.send("POST", `courses/${row.course_id}/quizzes/${quizId}/submissions`, {}));
        if (!sub) throw new QuizError("Canvas didn't start the attempt. Try again, or take the quiz in Canvas.");
      }
    } catch (e) {
      // An attempt opened meanwhile (in Canvas, another window), or this one did and only the answer got lost:
      // pick it up
      if (sending && e instanceof CanvasError && (e.status === 409 || unanswered(e))) {
        sub = await this._inProgress(api, row).catch(() => null);
      }
      if (!sub) throw e.unsure ? new QuizError(plainError(e)) : this._error(e, quizId, "start the quiz");
    }
    this._remember(row, sub);
    return this.attempt(quizId);
  }

  /** The open attempt. With a number: that attempt, or an error if it's over. */
  async _state(quizId, attempt = null) {
    const known = this._attempts.get(quizId);
    if (known && (attempt === null || known.attempt === attempt)) return known;
    const row = this._quiz(quizId);
    let sub;
    try {
      sub = await this._inProgress(this.makeApi(), row);
    } catch (e) {
      throw this._error(e, quizId, "find your attempt");
    }
    if (attempt !== null && sub?.attempt !== attempt) throw marked("finished", FINISHED);
    if (!sub) throw new QuizError("No attempt is open for this quiz. Start one first.");
    return this._remember(row, sub);
  }

  /** Is this attempt still open? Asks Canvas, which also gives a new key for it. */
  async _stillOpen(quizId, attempt) {
    this.forget(quizId);
    try {
      await this._state(quizId, attempt);
      return true;
    } catch (e) {
      if (e.finished) return false;
      throw e;
    }
  }

  /** The error to tell when Canvas refused (4xx) an answer or a turn-in: the attempt is over, or it's something else. */
  async _refused(e, quizId, attempt, what) {
    if (!(e instanceof CanvasError) || unanswered(e) || e.status === 429) return this._error(e, quizId, what);
    try {
      return await this._stillOpen(quizId, attempt)
        ? Object.assign(this._error(e, quizId, what), { refused: true }) : marked("finished", FINISHED);
    } catch (problem) {
      if (!(problem instanceof QuizError)) return problem; // signed out, or somebody else signed in: that's why
    }
    return this._error(e, quizId, what);
  }

  /** The time an open attempt has left in seconds, by Canvas's clock (null: no limit). Always asked for anew. */
  async time(quizId, attempt) {
    const row = this._quiz(quizId), api = this.makeApi();
    try {
      const sub = await this._inProgress(api, row);
      if (sub?.attempt !== attempt) throw marked("finished", FINISHED);
      const timing = await api.get(`courses/${row.course_id}/quizzes/${quizId}/submissions/${sub.id}/time`);
      return { attempt, time_left: timing?.time_left ?? null };
    } catch (e) {
      throw this._error(e, quizId, "check the time left");
    }
  }

  /** The open attempt's questions, your saved answers and the time left (nothing secret). */
  async attempt(quizId) {
    const state = await this._state(quizId);
    const api = this.makeApi();
    try {
      const items = await this._rawQuestions(api, state.id);
      const timing = await api.get(`courses/${state.course_id}/quizzes/${quizId}/submissions/${state.id}/time`);
      return { quiz_id: quizId, attempt: state.attempt, end_at: timing.end_at ?? null,
        time_left: timing.time_left ?? null,
               questions: items.map((q) => this._question(q)) };
    } catch (e) {
      throw this._error(e, quizId, "load the questions");
    }
  }

  /** Saves answers in Canvas: [{id: question id, answer: ...}], in the shapes Canvas expects. */
  async answer(quizId, attempt, answers) {
    if (!Array.isArray(answers) || !answers.length || answers.length > 200) throw new QuizError("Nothing to save.");
    const checked = answers.map((a) => {
      if (!isInt(a?.id)) throw new QuizError("An answer is missing its question.");
      return { id: a.id, answer: checkAnswer(a.answer ?? null) };
    });
    const state = await this._state(quizId, attempt);
    try {
      await this.makeApi().send("POST", `quiz_submissions/${state.id}/questions`, null,
        { attempt: state.attempt, validation_token: state.token, quiz_questions: checked });
    } catch (e) {
      throw await this._refused(e, quizId, attempt, "save your answer");
    }
    return { saved: checked.length, at: now() };
  }

  /** Hands the attempt in. Returns your score where the quiz shows it. */
  async turnIn(quizId, attempt, confirm = false) {
    if (confirm !== true) throw new QuizError("Turning in needs your confirmation.");
    return this._once(`turn in ${quizId} ${attempt}`, () => this._turnIn(quizId, attempt));
  }

  async _turnIn(quizId, attempt) {
    const state = await this._state(quizId, attempt);
    const api = this.makeApi();
    // Canvas doesn't hand back your answers once an attempt is finished, so keep them now
    let snapshot = null;
    try {
      snapshot = (await this._rawQuestions(api, state.id)).map((q) => this._question(q));
    } catch (e) {
      if (e instanceof SignInError) throw e; // nothing was sent. Anything else must not stop you when time runs out
      log(quizId, "couldn't keep the answers", e);
    }
    let sub = {};
    try {
      const path = `courses/${state.course_id}/quizzes/${quizId}/submissions/${state.id}/complete`;
      sub = first(await api.send("POST", path, { attempt: state.attempt, validation_token: state.token })) || {};
    } catch (e) {
      if (!(e instanceof CanvasError) || !unanswered(e)) throw await this._refused(e, quizId, attempt, "turn in the quiz");
      log(quizId, "no answer to turning in", e);
      // perhaps only the answer got lost: if the attempt is over now, it was turned in
      if (await this._stillOpen(quizId, attempt).catch(() => true)) {
        throw marked("unsure", "Canvas didn't answer, so it's not known whether the quiz was turned in. Check it in " +
          "Canvas.");
      }
    } finally {
      this.forget(quizId);
    }
    // It's turned in: whatever goes wrong from here on must not look as if it wasn't
    try {
      await this.refreshResults(quizId, api);
      // Canvas's answer got lost: the results say the same
      if (!sub.attempt) sub = this._quiz(quizId).results?.find((r) => r.attempt === attempt) || {};
    } catch (e) { log(quizId, "couldn't update the results", e); }
    try {
      if (snapshot) await this._saveReview(quizId, state.attempt, snapshot, api, state.id);
    } catch (e) { log(quizId, "couldn't keep the answers", e); }
    return { attempt: state.attempt, score: sub.score ?? null, kept_score: sub.kept_score ?? null,
      points: sub.quiz_points_possible ?? null,
      workflow_state: sub.workflow_state ?? null, result_url: sub.result_url ?? null };
  }

  // ---------- looking back at a finished attempt ----------
  async _rawQuestions(api, submissionId) {
    return (await api.get(`quiz_submissions/${submissionId}/questions`,
      { "include[]": ["quiz_question"] }))?.quiz_submission_questions || [];
  }

  /** Map(question id -> {correct, points, item, data}) from what Canvas tells a student about a finished attempt:
   * right/wrong for the latest attempt's questions, and for graded quizzes the submission history (every attempt: your
   * answers, right/wrong and points; no question texts). */
  async _verdicts(api, row, attempt, submissionId) {
    const out = new Map();
    const ask = async (what, work) => {
      try {
        await work();
      } catch (e) {
        if (!(e instanceof CanvasError)) throw e;
        log(row.id, `${what} not shown`, e);
      }
    };
    if (submissionId) {
      await ask("finished questions", async () => {
        for (const q of await this._rawQuestions(api, submissionId)) out.set(q.id, { correct: q.correct, item: q });
      });
    }
    if (row.assignment_id) {
      await ask("submission history", async () => {
        const sub = await api.get(`courses/${row.course_id}/assignments/${row.assignment_id}/submissions/self`,
          { "include[]": ["submission_history"] });
        if (!isMine(this.cache, sub)) await checkPerson(this.cache, api);
        for (const h of (sub?.submission_history || []).filter((x) => x.attempt === attempt)) {
          for (const d of h.submission_data || []) {
            out.set(d.question_id, { ...out.get(d.question_id), correct: d.correct, points: d.points, data: d });
          }
        }
      });
    }
    return out;
  }

  async _saveReview(quizId, attempt, questions, api, submissionId) {
    let verdicts = new Map();
    try {
      verdicts = await this._verdicts(api, this._quiz(quizId), attempt, submissionId);
    } catch (e) { log(quizId, "right and wrong not shown", e); } // your answers are kept all the same
    for (const q of questions) {
      const v = verdicts.get(q.id);
      Object.assign(q, { correct: v?.correct ?? null, earned: v?.points ?? null });
    }
    await this.cache.saveQuizReview(quizId, attempt, { questions, source: "app" }, now());
  }

  /** Your answers in a finished attempt, with right/wrong and points where Canvas tells. Attempts taken in the app were
   * kept when turned in; others are put together from what Canvas still gives. */
  async review(quizId, attempt) {
    const row = this._quiz(quizId);
    const kept = this.cache.quizReview(quizId, attempt);
    if (kept?.source === "app") return { ...kept, attempt };
    const api = this.makeApi();
    let subs;
    try {
      subs = await this._submissions(api, row);
    } catch (e) {
      if (kept && e instanceof CanvasError) return { ...kept, attempt };
      throw this._error(e, quizId, "load the attempt");
    }
    const latest = subs.reduce((best, s) => (!best || (s.attempt || 0) > (best.attempt || 0) ? s : best), null);
    const isLatest = latest?.attempt === attempt;
    if (isLatest && latest.workflow_state === "untaken") throw new QuizError("This attempt isn't finished yet.");
    const verdicts = await this._verdicts(api, row, attempt, isLatest ? latest.id : null);
    if (!verdicts.size) {
      if (kept) return { ...kept, attempt };
      throw new QuizError("Canvas doesn't show the answers for this attempt. Look in Canvas instead.");
    }
    const questions = [...verdicts].map(([id, v]) => {
      const q = v.item ? this._question(v.item) : { id, type: "", name: "", html: "", points: null, answerable: false };
      if (v.data) q.answer = fromSubmissionData(q, v.data);
      return Object.assign(q, { correct: v.correct ?? null, earned: v.points ?? null });
    });
    const review = { questions, source: "canvas" };
    await this.cache.saveQuizReview(quizId, attempt, review, now());
    return { ...review, attempt };
  }

  async refreshResults(quizId, api = this.makeApi()) {
    let subs;
    try {
      subs = await this._submissions(api, this._quiz(quizId));
    } catch (e) {
      if (!(e instanceof CanvasError)) throw e;
      log(quizId, "couldn't load the results", e);
      return;
    }
    await this.cache.saveQuizResults(quizId, subs.map((s) => Object.fromEntries(RESULT.map((k) => [k, s[k] ?? null]))),
      now());
  }

  // ---------- questions, for the page ----------
  /** Only what the page needs: never an answer's weight, its exact value or the texts that count as right. */
  _question(item) {
    const { quiz_question: inner, ...own } = item;
    const q = { ...inner, ...own };
    const kind = q.question_type || "", answers = q.answers || [];
    const out = { id: q.id, type: kind, name: q.question_name || "", points: q.points_possible ?? null,
      html: this.clean(q.question_text || ""),
      answer: q.answer ?? null, flagged: Boolean(q.flagged),
      answerable: ANSWERABLE.has(kind) && kind !== "text_only_question" };
    const label = (a) => {
      const html = a.html || "";
      return { id: a.id ?? null, text: a.text || a.answer_text || a.left || a.answer_match_left || content.text(html),
               html: /<(img|math|sup|sub|table)/i.test(html) ? this.clean(html) : null };
    };
    if (["multiple_choice_question", "true_false_question", "multiple_answers_question"].includes(kind)) {
      out.choices = answers.map(label);
    } else if (kind === "matching_question") {
      out.choices = answers.map(label);
      const matches = q.matches?.length ? q.matches
        : answers.filter((a) => a.match_id).map((a) =>
          ({ match_id: a.match_id, text: a.right || a.answer_match_right }));
      out.matches = matches.map((m) => ({ id: m.match_id ?? null, text: m.text || "" }));
    } else if (["fill_in_multiple_blanks_question", "multiple_dropdowns_question"].includes(kind)) {
      const blanks = new Set(answers.map((a) => a.blank_id).filter(Boolean));
      for (const [, name] of (q.question_text || "").matchAll(BLANK)) blanks.add(name);
      out.blanks = [...blanks].map((id) => (kind !== "multiple_dropdowns_question" ? { id }
        : { id, options: answers.filter((a) => a.blank_id === id).map(label) }));
    }
    return out;
  }
}

/** Your answer from Canvas's submission history, in the same shapes the page uses for taking the quiz. */
export function fromSubmissionData(q, d) {
  const after = (prefix) => Object.entries(d).filter(([k]) => k.startsWith(prefix)).map(([k, v]) =>
    [k.slice(prefix.length), v]);
  switch (q.type) {
    case "multiple_choice_question": case "true_false_question": return num(d.answer_id ?? null);
    case "multiple_answers_question": return after("answer_").filter(([, v]) => String(v) === "1").map(([k]) => num(k));
    case "fill_in_multiple_blanks_question": return Object.fromEntries(after("answer_for_"));
    case "multiple_dropdowns_question": return Object.fromEntries(after("answer_id_for_").map(([k, v]) => [k, num(v)]));
    case "matching_question":
      return after("answer_").filter(([, v]) => v !== null && v !== "").map(([k, v]) =>
        ({ answer_id: num(k), match_id: num(v) }));
    case "short_answer_question": case "essay_question": case "numerical_question": case "calculated_question":
      return d.text || null;
    default: return null;
  }
}

/** Canvas gives ids as text here: "21" -> 21. Anything else stays as it is. */
const num = (x) => (typeof x === "string" && /^\s*[+-]?\d+\s*$/.test(x) ? Number(x) : x);

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/** Only the shapes Canvas takes (text, a number, ids, {blank: text or id}, [{answer_id, match_id}]). */
export function checkAnswer(a) {
  const small = (x) => {
    if (typeof x !== "string") return Number.isFinite(x);
    if (new TextEncoder().encode(x).length > MAX_TEXT) throw marked("refused", "That answer is too long for Canvas.");
    return true;
  };
  const isMatch = (x) => isObject(x) && Object.keys(x).sort().join() === "answer_id,match_id" &&
    isInt(x.answer_id) && isInt(x.match_id);
  if (a === null || small(a)) return a;
  if (Array.isArray(a) && a.length <= 100 && (a.every(isInt) || a.every(isMatch))) return a;
  if (isObject(a) && Object.keys(a).length <= 100 && Object.values(a).every(small)) return a;
  throw marked("refused", "That answer isn't in a form Canvas takes.");
}
