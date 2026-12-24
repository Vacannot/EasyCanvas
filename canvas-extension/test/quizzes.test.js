// quizzes.js: taking a quiz. Ported from QuizTests in canvas-app/test_app.py (the routes of test_api_needs_confirmation
// are
// app.js's; that only `true` itself confirms is checked here).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Canvas } from "../extension/backend/canvas.js";
import * as content from "../extension/backend/content.js";
import { CanvasError, QuizError, SignInError } from "../extension/backend/errors.js";
import { checkAnswer, fromSubmissionData, Quizzes, whyNotHere } from "../extension/backend/quizzes.js";
import { BASE, canvasData, FakeApi, signIn } from "./fakeapi.js";
import { QUIZ_QUESTIONS, QUIZ_TOKEN, startFakeCanvas } from "./fakecanvas.js";
import { noPython, python } from "./parity.js";
import { sampleCache } from "./sample.js";

/** FakeQuizCanvas of test_app.py: quizzes 41 (all questions at once) and 42 (one question at a time). */
class QuizApi extends FakeApi {
  constructor() {
    super(canvasData());
    this.saved = {};
    Object.assign(this.data, {
      "quiz_submissions/900/questions": () => ({ quiz_submission_questions: QUIZ_QUESTIONS.map((q) =>
        (this.subs.some((s) => s.id === 900 && s.workflow_state === "complete")
          ? { ...q, answer: null, correct: q.id === 1 }
          : { ...q, answer: this.saved[q.id] ?? null })) }),
      "courses/1/quizzes/41/submissions/900/time": { end_at: "2026-12-19T12:30:00Z", time_left: 1800 },
    });
  }

  get subs() { return this.data["courses/1/quizzes/41/submissions"].quiz_submissions; }

  async send(method, path, data = null, jsonBody = null) {
    this.writes.push([method, path, data, jsonBody]);
    const open = this.subs.find((s) => s.workflow_state === "untaken");
    if (path === "courses/1/quizzes/41/submissions") {
      if (open) throw new CanvasError(409, "x", "already started");
      const sub = { id: 900, user_id: 5, attempt: 3, workflow_state: "untaken", validation_token: QUIZ_TOKEN,
        end_at: "2026-12-19T12:30:00Z" };
      this.subs.push(sub);
      return { quiz_submissions: [structuredClone(sub)] };
    }
    if (!open) throw new CanvasError(400, "x", "already complete");
    const body = data || jsonBody;
    if (body.validation_token !== open.validation_token || body.attempt !== open.attempt) throw new CanvasError(403, "x", "invalid token");
    if (path === "quiz_submissions/900/questions") {
      for (const q of jsonBody.quiz_questions) this.saved[q.id] = q.answer;
      return { quiz_submission_questions: [] };
    }
    assert.equal(path, "courses/1/quizzes/41/submissions/900/complete");
    Object.assign(open, { workflow_state: "complete", score: 3, kept_score: 4, finished_at: "2026-12-19T12:10:00Z" });
    return { quiz_submissions: [{ ...open, quiz_points_possible: 5, result_url: "https://canvas.example/r" }] };
  }
}

async function setup(t, api = new QuizApi()) {
  const said = [];
  for (const name of ["log", "info", "warn", "error"]) t.mock.method(console, name, (...args) =>
    said.push(args.join(" ")));
  const cache = await sampleCache();
  await signIn(cache);
  const quizzes = new Quizzes(cache, () => api);
  quizzes.clean = (html) => content.clean(html, BASE);
  return { cache, api, quizzes, said };
}
const starts = (api) => api.writes.filter((w) => w[1].endsWith("/submissions")).length;
const lost = (path) => Object.assign(new CanvasError("network error", `${BASE}/api/v1/${path}`,
  "the connection failed"), { unsure: true });
const FINISHED = "This attempt is already finished in Canvas: it was turned in, or its time ran out.";
const SECRET = new RegExp(`${QUIZ_TOKEN}|validation_token|weight|exact`);
const ANSWERS = [{ id: 1, answer: 11 }, { id: 2, answer: [21] }, { id: 3, answer: { color1: "red" } },
  { id: 4, answer: { sky: 41 } },
  { id: 5, answer: [{ answer_id: 51, match_id: 501 }] }, { id: 6, answer: "3.14" }, { id: 7, answer: "Because" }];

test("take a quiz", async (t) => {
  const { cache, api, quizzes, said } = await setup(t);
  const s = await quizzes.status(41);
  assert.deepEqual([s.can_take_here, s.reason, s.in_progress, s.attempts_left, s.question_count],
    [true, null, false, null, 8]);
  for (const confirm of [undefined, false, "yes", 1]) {
    await assert.rejects(quizzes.start(41, confirm), { name: "QuizError",
      message: "Starting an attempt needs your confirmation." });
  }
  assert.deepEqual(api.writes, []);
  const a = await quizzes.start(41, true);
  assert.deepEqual([a.quiz_id, a.attempt, a.time_left], [41, 3, 1800]);
  assert.doesNotMatch(JSON.stringify(a), SECRET, "the attempt's key and the right answers never reach the page");
  const q = new Map(a.questions.map((x) => [x.id, x]));
  assert.doesNotMatch(q.get(1).html, /script/);
  assert.deepEqual(q.get(1).choices.map((c) => c.text), ["4", "5"]);
  assert.deepEqual(q.get(3).blanks, [{ id: "color1" }]);
  assert.deepEqual(q.get(4).blanks[0].options.map((o) => o.text), ["blue", "green"]);
  assert.deepEqual(q.get(5).matches, [{ id: 501, text: "Stockholm" }]);
  assert.equal(q.get(8).answerable, false);
  // a second start picks up the open attempt instead of starting another
  quizzes.forget(41);
  const again = await quizzes.status(41);
  assert.deepEqual([again.in_progress, again.attempt], [true, 3]);
  assert.doesNotMatch(JSON.stringify(again), SECRET);
  assert.equal((await quizzes.start(41)).attempt, 3, "resuming needs no confirmation");
  assert.equal(starts(api), 1);
  // answers in Canvas's shapes
  assert.equal((await quizzes.answer(41, 3, ANSWERS)).saved, 7);
  assert.deepEqual(api.saved[5], [{ answer_id: 51, match_id: 501 }]);
  assert.equal((await quizzes.attempt(41)).questions[0].answer, 11, "saved answers come back");
  const writes = api.writes.length;
  for (const bad of [{ x: { y: 1 } }, [{ answer_id: "1" }], "x".repeat(20000), true]) {
    await assert.rejects(quizzes.answer(41, 3, [{ id: 1, answer: bad }]), QuizError);
  }
  for (const bad of [null, [], "x", [{ answer: 1 }], [null], [{ id: "1", answer: 1 }],
    Array(201).fill({ id: 1, answer: 1 })]) {
    await assert.rejects(quizzes.answer(41, 3, bad), QuizError);
  }
  // turning in
  await assert.rejects(quizzes.turnIn(41, 3), { message: "Turning in needs your confirmation." });
  await assert.rejects(quizzes.turnIn(41, 3, "yes"), QuizError);
  assert.equal(api.writes.length, writes, "nothing sent");
  const r = await quizzes.turnIn(41, 3, true);
  assert.deepEqual([r.score, r.points, r.workflow_state], [3, 5, "complete"]);
  assert.equal(cache.quiz(41).results.filter((x) => x.attempt === 3).length, 1, "results updated in the app");
  // your answers were kept at turn-in, and Canvas's right/wrong added
  const asked = api.calls.length, review = await quizzes.review(41, 3);
  assert.equal(api.calls.length, asked, "kept here");
  const by = new Map(review.questions.map((x) => [x.id, x]));
  assert.deepEqual([review.source, review.attempt], ["app", 3]);
  assert.deepEqual([by.get(1).answer, by.get(1).correct], [11, true]);
  assert.deepEqual([by.get(3).answer, by.get(3).correct], [{ color1: "red" }, false]);
  await assert.rejects(quizzes.answer(41, 3, [{ id: 1, answer: 12 }]),
    { message: FINISHED, finished: true });
  assert.doesNotMatch(JSON.stringify([r, review, cache.quiz(41), await cache.store.loadAll()]), SECRET,
    "nor is it stored");
  assert.doesNotMatch(said.join("\n"), SECRET);
});

test("the same thing twice at once is sent once", async (t) => {
  const { api, quizzes } = await setup(t);
  const [a, b] = await Promise.all([quizzes.start(41, true), quizzes.start(41, true)]);
  assert.deepEqual([a.attempt, b.attempt, starts(api)], [3, 3, 1]);
  const [x, y] = await Promise.all([quizzes.turnIn(41, 3, true), quizzes.turnIn(41, 3, true)]);
  assert.deepEqual([x.score, y.score], [3, 3]);
  assert.equal(api.writes.filter((w) => w[1].endsWith("/complete")).length, 1);
});

test("an attempt that opened meanwhile, or whose answer got lost, is picked up", async (t) => {
  for (const error of [new CanvasError(409, "x", "a quiz submission already exists"), lost("x"),
    new CanvasError(502, "x")]) {
    const { api, quizzes } = await setup(t);
    const send = api.send;
    api.send = async (...args) => { await send.apply(api, args); throw error; };
    assert.equal((await quizzes.start(41, true)).attempt, 3);
    assert.equal(api.writes.length, 1, "sent once");
    t.mock.restoreAll();
  }
  const { api, quizzes } = await setup(t);
  api.send = async () => { throw lost("x"); };
  await assert.rejects(quizzes.start(41, true), /^QuizError: Canvas didn't answer, so it isn't known/);
});

test("turning in: what is said when something goes wrong", async (t) => {
  const { cache, api, quizzes, said } = await setup(t);
  await quizzes.start(41, true);
  const send = api.send;
  api.send = async () => { throw lost("courses/1/quizzes/41/submissions/900/complete"); };
  await assert.rejects(quizzes.turnIn(41, 3, true), { name: "QuizError",
    message: "Canvas didn't answer, so it's not known whether the quiz was turned in. Check it in Canvas." });
  api.send = async () => { throw new CanvasError(403, "x"); };
  await assert.rejects(quizzes.turnIn(41, 3, true),
    { message: "Canvas didn't let you turn in the quiz (error 403). Take the quiz in Canvas instead." });
  // signed out before it's sent: nothing is sent
  const questions = api.data["quiz_submissions/900/questions"];
  api.data["quiz_submissions/900/questions"] = new SignInError("out");
  api.send = async () => assert.fail("sent");
  await assert.rejects(quizzes.turnIn(41, 3, true), SignInError);
  // after Canvas took it nothing may look as if it didn't
  api.data["quiz_submissions/900/questions"] = questions;
  api.send = async (...args) => {
    const out = await send.apply(api, args);
    api.data["courses/1/quizzes/41/submissions"] = api.data["quiz_submissions/900/questions"] = new SignInError(QUIZ_TOKEN);
    return out;
  };
  assert.equal((await quizzes.turnIn(41, 3, true)).score, 3);
  const review = cache.quizReview(41, 3);
  assert.deepEqual([review.questions.length, review.questions[0].correct], [8, null],
    "your answers are kept without right and wrong");
  assert.ok(said.length);
  assert.doesNotMatch(said.join("\n"), SECRET);
});

test("finished meanwhile: the attempt is asked for again", async (t) => {
  const { api, quizzes } = await setup(t);
  await quizzes.start(41, true);
  api.subs.at(-1).workflow_state = "complete";
  await assert.rejects(quizzes.answer(41, 3, [{ id: 1, answer: 11 }]), { message: FINISHED, finished: true });
  await assert.rejects(quizzes.answer(41, 3, [{ id: 1, answer: 11 }]), { message: FINISHED, finished: true });
});

test("answers and turning in are for one attempt: a newer one isn't touched", async (t) => {
  const { api, quizzes } = await setup(t);
  await quizzes.start(41, true);
  // attempt 3 ended in Canvas, and 4 is open; first with the app still holding attempt 3's key, then knowing about 4
  Object.assign(api.subs.at(-1), { attempt: 4, validation_token: "NEW" }); // Canvas has one row per quiz, with the latest attempt
  const over = { name: "QuizError", message: FINISHED, finished: true };
  await assert.rejects(quizzes.answer(41, 3, [{ id: 1, answer: 11 }]), over);
  await assert.rejects(quizzes.time(41, 3), over);
  assert.ok(api.writes.slice(1).every((w) => (w[2] || w[3]).attempt === 3), "nothing for attempt 4");
  assert.equal((await quizzes.start(41)).attempt, 4);
  const writes = api.writes.length;
  await assert.rejects(quizzes.answer(41, 3, [{ id: 1, answer: 11 }]), over);
  await assert.rejects(quizzes.turnIn(41, 3, true), over);
  assert.equal(api.writes.length, writes, "nothing is sent");
  assert.deepEqual([api.saved, api.subs.at(-1).workflow_state], [{}, "untaken"]);
});

test("the time left is Canvas's, asked for anew", async (t) => {
  const { api, quizzes } = await setup(t);
  await quizzes.start(41, true);
  assert.deepEqual(await quizzes.time(41, 3), { attempt: 3, time_left: 1800 });
  api.data["courses/1/quizzes/41/submissions/900/time"] = { time_left: 0 };
  assert.equal((await quizzes.time(41, 3)).time_left, 0);
  api.data["courses/1/quizzes/41/submissions/900/time"] = new CanvasError("network error", "https://x/courses/1");
  await assert.rejects(quizzes.time(41, 3),
    { message: "Couldn't check the time left: Canvas didn't answer. Check your internet connection." });
  api.subs.at(-1).workflow_state = "complete";
  await assert.rejects(quizzes.time(41, 3), { message: FINISHED, finished: true });
});

test("what Canvas refuses: a finished attempt, an answer it doesn't take, or trouble", async (t) => {
  const { api, quizzes } = await setup(t);
  await quizzes.start(41, true);
  const url = `${BASE}/api/v1/courses/1/quizzes/41/submissions/900/complete`, { send } = QuizApi.prototype;
  const answer = () => quizzes.answer(41, 3, [{ id: 1, answer: 11 }]);
  let error = new CanvasError(400, url, "must be a number");
  api.send = async () => { throw error; };
  await assert.rejects(answer(), { message: "Couldn't save your answer: Canvas answered with an error (400).", refused: true });
  await assert.rejects(quizzes.turnIn(41, 3, true), { message: "Couldn't turn in the quiz: Canvas answered with an error (400)." });
  await assert.rejects(quizzes.answer(41, 3, [{ id: 1, answer: true }]), { refused: true });
  for (const [e, said] of [[new CanvasError(429, url), "Canvas had a problem (error 429). Try again in a while."],
    [Object.assign(new CanvasError(502, url), { unsure: true }), "Canvas had a problem (error 502). Try again in a while."],
    [lost(url), "Canvas didn't answer. Check your internet connection."]]) {
    error = e;
    const told = await answer().catch((x) => x);
    assert.deepEqual([told.message, told.finished, told.refused], [`Couldn't save your answer: ${said}`, undefined, undefined]);
  }
  api.send = send;
  assert.equal((await answer()).saved, 1, "and later it works");
  // turned in, but the answer got lost: Canvas is asked, and it counts as turned in, with your answers kept
  api.send = async (...args) => { await send.apply(api, args); throw lost(url); };
  const r = await quizzes.turnIn(41, 3, true);
  assert.deepEqual([r.attempt, r.score], [3, 3]);
  assert.equal((await quizzes.review(41, 3)).questions[0].answer, 11);
  await assert.rejects(quizzes.turnIn(41, 3, true), { message: FINISHED, finished: true });
});

test("somebody else is signed in: no attempt is started, picked up or stored", async (t) => {
  const { cache, api, quizzes } = await setup(t);
  const results = JSON.stringify(cache.quiz(41).results);
  const wrong = /^SetupError: You're signed in to Canvas as Bo, but the app holds Ada's courses, so /;
  api.data["users/self"] = { id: 99, name: "Bo Ek", short_name: "Bo" };
  api.subs.length = 0;
  await assert.rejects(quizzes.start(41, true), wrong, "Bo has no attempts yet");
  api.subs.push({ id: 901, user_id: 99, attempt: 1, workflow_state: "untaken", validation_token: QUIZ_TOKEN });
  for (const work of [() => quizzes.start(41, true), () => quizzes.status(41), () => quizzes.answer(41, 1, [{ id: 1, answer: 1 }]),
    () => quizzes.turnIn(41, 1, true), () => quizzes.time(41, 1), () => quizzes.review(41, 1), () => quizzes.refreshResults(41)]) {
    await assert.rejects(work(), wrong);
  }
  api.data["users/self"] = new CanvasError("network error", "x");
  api.subs.length = 0;
  await assert.rejects(quizzes.start(41, true), /^SetupError: Canvas didn't say who is signed in \(no answer\), so no attempt was started/);
  assert.deepEqual([api.writes, JSON.stringify(cache.quiz(41).results)], [[], results]);
  // a teacher's list has everybody's attempts: only your own count
  api.data["users/self"] = canvasData()["users/self"];
  api.subs.push({ id: 901, user_id: 99, attempt: 1, workflow_state: "untaken", validation_token: QUIZ_TOKEN });
  assert.equal((await quizzes.status(41)).in_progress, false);
});

test("quizzes taken in Canvas", async (t) => {
  const { api, quizzes } = await setup(t);
  const s = await quizzes.status(42);
  assert.equal(s.can_take_here, false);
  assert.match(s.reason, /one question at a time/);
  await assert.rejects(quizzes.start(42, true), /only allows on its own site\. Take it in Canvas instead\.$/);
  assert.deepEqual(api.writes, []);
  await assert.rejects(quizzes.status(999), { message: "This quiz isn't in the app. Sync, then try again." });
  api.data["courses/1/quizzes/41"] = new CanvasError(401, "x",
    "Cannot receive one question at a time questions in the API");
  await assert.rejects(quizzes.status(41), { message: "This quiz shows one question at a time, which Canvas only allows on its own site." });
  api.data["courses/1/quizzes/41"] = new SignInError("out");
  await assert.rejects(quizzes.status(41), SignInError);
  api.data["courses/1/quizzes/41"] = { id: 41, allowed_attempts: 3 };
  assert.equal((await quizzes.status(41)).attempts_left, 1, "attempt 2 is the latest one the app knows");
  api.subs.push({ id: 900, attempt: 3, workflow_state: "untaken" });
  await assert.rejects(quizzes.attempt(41), /Canvas didn't hand over the attempt/);
});

test("review from Canvas's history", async (t) => {
  const { cache, api, quizzes } = await setup(t);
  api.data["courses/1/quizzes/42/submissions"] = { quiz_submissions: [{ id: 950, attempt: 1,
    workflow_state: "complete" }] };
  api.data["quiz_submissions/950/questions"] = new CanvasError(401, "x", "Cannot receive one question at a time");
  api.data["courses/1/assignments/12/submissions/self"] = { submission_history: [
    { attempt: 1, submission_data: [{ question_id: 7, correct: "partial", points: 0.5, answer_21: "1",
      answer_22: "0" }] }] };
  const review = await quizzes.review(42, 1), [q] = review.questions;
  assert.deepEqual([q.id, q.correct, q.earned, q.html, review.attempt], [7, "partial", 0.5, "", 1]);
  assert.equal(cache.quizReview(42, 1).source, "canvas", "kept for next time");
  await assert.rejects(quizzes.review(42, 2), { message: "Canvas doesn't show the answers for this attempt. Look in Canvas instead." });
  api.data["courses/1/quizzes/42/submissions"] = new CanvasError(500, "x");
  assert.equal((await quizzes.review(42, 1)).questions.length, 1, "the kept one, when Canvas has a problem");
  await assert.rejects(quizzes.review(42, 2), QuizError);
  api.data["courses/1/quizzes/42/submissions"] = { quiz_submissions: [{ id: 951, attempt: 2,
    workflow_state: "untaken" }] };
  await assert.rejects(quizzes.review(42, 2), { message: "This attempt isn't finished yet." });
  assert.deepEqual(api.writes, [], "looking back changes nothing");
});

test("over HTTP, with the browser's login", async (t) => {
  const fake = await startFakeCanvas();
  t.after(() => fake.close());
  const cookies = (await fetch(`${fake.url}/login/fake`)).headers.getSetCookie().map((c) => c.split(";")[0]);
  const csrf = decodeURIComponent(cookies.find((c) => c.startsWith("_csrf_token=")).slice(12));
  let lose = null; // Canvas does the next change to an address with this in it, but its answer never arrives
  const browser = async (url, options = {}) => {
    const answer = await fetch(url, { ...options,
      headers: { ...options.headers, ...(options.credentials === "include" ? { Cookie: cookies.join("; ") } : {}) } });
    if (!lose || options.method !== "POST" || !url.includes(lose)) return answer;
    lose = null;
    throw new TypeError("Failed to fetch");
  };
  const api = new Canvas(fake.url, { fetch: browser, csrf: async () => csrf, sleep: async () => {} });
  const { cache, quizzes, said } = await setup(t, api);
  const seen = [];
  const run = async (work) => { try { const r = await work; seen.push(r); return r;
    } catch (e) { seen.push(`${e.name} ${e.message}`); throw e; } };
  const sent = (end) => fake.state.changes().filter((c) => c.endsWith(end)).length;
  lose = "/submissions";
  assert.equal((await run(quizzes.start(41, true))).attempt, 3);
  assert.equal(sent("quizzes/41/submissions"), 1);
  await run(quizzes.answer(41, 3, ANSWERS));
  assert.deepEqual(fake.state.saved[4], { sky: 41 });
  assert.equal(typeof fake.state.requests.at(-1).body.attempt, "number", "sent as JSON");
  fake.state.fail("/questions", "drop");
  await assert.rejects(run(quizzes.answer(41, 3, [{ id: 7, answer: "Again" }])), QuizError);
  assert.equal(sent("900/questions"), 2, "sent once each");
  fake.state.fail("/complete", "drop");
  await assert.rejects(run(quizzes.turnIn(41, 3, true)), /not known whether the quiz was turned in/);
  assert.equal(sent("/complete"), 1);
  lose = "/questions";
  await assert.rejects(run(quizzes.answer(41, 3, [{ id: 7, answer: "Third" }])), QuizError);
  assert.equal(fake.state.saved[7], "Third");
  const r = await run(quizzes.turnIn(41, 3, true)); // it wasn't: the attempt is still open
  assert.deepEqual([r.score, r.points], [3, 5]);
  const review = await run(quizzes.review(41, 3));
  assert.deepEqual(review.questions.slice(0, 2).map((q) => [q.answer, q.correct]), [[11, true], [[21], false]]);
  fake.state.logout();
  await assert.rejects(run(quizzes.status(41)), SignInError);
  await assert.rejects(run(quizzes.start(41, true)), SignInError);
  for (const text of [JSON.stringify(seen), said.join("\n"), JSON.stringify(await cache.store.loadAll())]) {
    assert.doesNotMatch(text, SECRET);
    assert.ok(!text.includes(csrf));
  }
});

// ---------- the same as Python ----------
test("questions, reasons and answers are Python's", { skip: noPython }, async () => {
  const quizList = [{}, { locked_for_user: true }, { locked_for_user: true,
    lock_explanation: "<p>Locked until <b>May</b></p>" }, { locked_for_user: true, lock_explanation: "<br>" },
    { one_question_at_a_time: true }, { require_lockdown_browser: true },
      { require_lockdown_browser_for_results: true }, { access_code: "x" }, { ip_filter: "10." },
    { question_types: ["file_upload_question", "hot_spot"] }, { question_types: ["hot_spot"] },
      { question_types: ["essay_question"] }, { question_types: null }];
  const questions = [...QUIZ_QUESTIONS,
    { id: 20, answer: 5, flagged: true, quiz_question: { id: 99, question_name: "N",
      question_type: "true_false_question", answers: [{ id: 1, html: "<b>x<sup>2</sup></b>", weight: 100 },
      { id: 2, answer_text: "no", html: "plain" }, { html: "<i>only html</i>" }] } },
    { id: 21, question_type: "matching_question", matches: [], answers: [{ id: 1, left: "a", right: "b", match_id: 7 },
      { id: 2, answer_match_left: "c", answer_match_right: "d", match_id: 8 }, { id: 3, left: "e" }] },
    { id: 22, question_type: "fill_in_multiple_blanks_question", question_text: "[a] [b c] [a] [d] [] [e]",
      answers: [{ blank_id: "d", text: "secret" }, { blank_id: null }] },
    { id: 23, question_type: "multiple_dropdowns_question", question_text: "[z]", answers: null },
      { id: 24, question_type: "hot_spot", answers: [{ id: 1, text: "x" }] },
    { id: 25, question_type: "short_answer_question", answers: [{ id: 1, text: "secret" }] }, { id: 26 }];
  const kinds = ["multiple_choice_question", "true_false_question", "multiple_answers_question",
    "fill_in_multiple_blanks_question", "multiple_dropdowns_question",
    "matching_question", "short_answer_question", "essay_question", "numerical_question", "calculated_question",
      "hot_spot"];
  const given = [{ answer_id: "11", answer_21: "1", answer_22: "0", answer_x: 1, answer_for_color1: "red",
    answer_id_for_sky: "41", answer_id_for_b: null, answer_51: "501", answer_52: "", text: "<p>B</p>" },
    {}, { answer_id: 11, text: "", answer_5: null }, { answer_id: "x1", answer_id_for_sky: "", text: 3 }];
  const answers = [null, "x", "", 1, -2.5, true, false, [], [1, 2], [1, "2"], [true], [1.5], { a: "b", c: 1 }, {},
    { a: null }, { a: [1] }, [{ answer_id: 1, match_id: 2 }],
    [{ answer_id: 1 }], [{ answer_id: 1, match_id: 2, x: 3 }], [{ answer_id: 1, match_id: "2" }],
      [{ answer_id: 1, match_id: 2 }, 5], "x".repeat(16384), "x".repeat(16385), "å".repeat(8193), Array(101).fill(1)];
  const theirs = python(`
import settings, quizzes
q = quizzes.Quizzes(None, None, lambda html: "<" + html + ">")
def check(a):
    try:
        return ["ok", quizzes._check_answer(a)]
    except quizzes.QuizError as e:
        return ["no", str(e)]
out = [[quizzes.why_not_here(x) for x in data[0]], [q._question(x) for x in data[1]],
       [[quizzes._from_submission_data({"type": k}, d) for d in data[3]] for k in data[2]], [check(a) for a in data[4]]]`,
    [quizList, questions, kinds, given, answers]);
  const quizzes = new Quizzes(null, null);
  quizzes.clean = (html) => `<${html}>`;
  const check = (a) => { try { return ["ok", checkAnswer(a)]; } catch (e) { return ["no", e.message]; } };
  assert.deepEqual(quizList.map(whyNotHere), theirs[0]);
  assert.deepEqual(questions.map((q) => quizzes._question(q)), theirs[1]);
  assert.deepEqual(kinds.map((type) => given.map((d) => fromSubmissionData({ type }, d))), theirs[2]);
  assert.deepEqual(answers.map(check), theirs[3]);
});
