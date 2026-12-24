"use strict";
// quiz.js: Taking a classic quiz in the app (the server's quizzes.py talks to Canvas). Starting an attempt and
// turning it in are confirmed first; answers are saved in Canvas as you go.

// When an open attempt's time runs out, for showing the date only (renderAttempt has the clock). Canvas gives untimed
// attempts an end years away.
function realEnd(endAt, timeLimit) {
  if (!endAt) return null;
  const end = new Date(endAt).getTime();
  return timeLimit || end - Date.now() < 24 * 3600 * 1000 ? end : null;
}

// The "Take the quiz" box on a quiz's page: asks the server whether the quiz can be taken here.
function quizTakeSection(q) {
  const box = el("section", { class: "quiz-take" }, el("h2", {}, "Take the quiz"), el("p", { class: "muted" }, "Checking with Canvas…"));
  (async () => {
    let s;
    try { s = await api(`/api/quiz/status?id=${q.id}`); } catch (e) {
      fill(box, el("h2", {}, "Take the quiz"), el("p", { class: "error" }, e.message), el("p", {}, outLink(q.html_url, "Take it in Canvas")));
      return;
    }
    if (!s.can_take_here) {
      fill(box, el("h2", {}, "Take the quiz"), el("p", {}, s.reason, " ", outLink(q.html_url, "Take it in Canvas")));
      return;
    }
    if (s.in_progress) {
      fill(box, el("h2", {}, "Take the quiz"),
        el("p", {}, `Your attempt ${s.attempt} is open${realEnd(s.end_at, s.time_limit) ? `: time runs out ${fmtDate(s.end_at)}` : ""}. Your answers so far are saved in Canvas.`),
        el("p", {}, action("Continue the attempt", () => openAttempt(q, box, false, s), "primary")));
      return;
    }
    if (s.attempts_left === 0) {
      fill(box, el("h2", {}, "Take the quiz"), el("p", { class: "muted" }, "You have no attempts left."));
      return;
    }
    const facts = [
      s.question_count ? `${s.question_count} question${s.question_count > 1 ? "s" : ""}` : null,
      s.time_limit ? `${s.time_limit} minutes` : "no time limit",
      s.attempts_left === null ? "as many attempts as you like" : `${s.attempts_left} attempt${s.attempts_left > 1 ? "s" : ""} left`,
    ].filter(Boolean).join(" · ");
    fill(box, el("h2", {}, "Take the quiz"),
      el("p", {}, facts, "."),
      el("p", {}, action("Start an attempt…", () => openAttempt(q, box, true, s), "primary")));
  })();
  return box;
}

async function openAttempt(q, box, isNew, s) {
  if (isNew) {
    const lines = [`Start an attempt at “${q.title}” in Canvas?`, ""];
    lines.push(s.attempts_left === null ? "It counts as an attempt in Canvas." : `It uses one of your ${s.attempts_left} remaining attempts, even if you don't turn it in.`);
    if (s.time_limit) lines.push(`The ${s.time_limit}-minute timer starts now and keeps running if you leave the page.`);
    if (!await ask(lines.join("\n"), { ok: "Start the attempt" })) return;
  }
  const attempt = await post("/api/quiz/start", { quiz_id: q.id, confirm: isNew });
  renderAttempt(q, attempt, box, s.time_limit);
}

// What the page has for one question's answer, in the shape Canvas takes (null: nothing yet).
function readAnswer(form, question) {
  const name = `q${question.id}`;
  const val = (sel) => form.querySelector(sel);
  switch (question.type) {
    case "multiple_choice_question": case "true_false_question": {
      const picked = val(`input[name="${name}"]:checked`);
      return picked ? Number(picked.value) : null;
    }
    case "multiple_answers_question":
      return [...form.querySelectorAll(`input[name="${name}"]:checked`)].map((x) => Number(x.value));
    case "short_answer_question": case "essay_question":
      return val(`[name="${name}"]`).value;
    case "numerical_question": case "calculated_question": {
      const text = val(`[name="${name}"]`).value.trim().replace(",", ".");  // 3,5 is 3.5
      return text === "" ? null : text;
    }
    case "fill_in_multiple_blanks_question": case "multiple_dropdowns_question": {
      const out = {};
      for (const b of question.blanks) {
        const v = val(`[name="${name}-${CSS.escape(b.id)}"]`).value;
        if (v !== "") out[b.id] = question.type === "multiple_dropdowns_question" ? Number(v) : v;
      }
      return out;
    }
    case "matching_question":
      return question.choices.map((c) => ({ answer_id: c.id, match_id: Number(val(`[name="${name}-${c.id}"]`).value) }))
        .filter((m) => m.match_id);
    default:
      return null;
  }
}

function answered(question, answer) {
  if (answer === null || answer === undefined || answer === "") return false;
  if (Array.isArray(answer)) return answer.length > 0;
  if (typeof answer === "object") return Object.keys(answer).length > 0;
  return true;
}

function choiceLabel(c) {
  return c.html ? contentFrame(c.html) : el("span", {}, c.text);
}

// The controls for one question, filled in with the answer saved in Canvas.
function questionControls(question) {
  const name = `q${question.id}`, saved = question.answer;
  const same = (a, b) => a !== null && a !== undefined && String(a) === String(b);
  switch (question.type) {
    case "multiple_choice_question": case "true_false_question":
    case "multiple_answers_question": {
      const multi = question.type === "multiple_answers_question";
      return el("div", { class: "choices", role: multi ? "group" : "radiogroup" }, question.choices.map((c) =>
        el("label", { class: "choice" },
          el("input", { type: multi ? "checkbox" : "radio", name, value: c.id,
                        checked: multi ? (Array.isArray(saved) && saved.some((x) => same(x, c.id))) : same(saved, c.id) }),
          choiceLabel(c))));
    }
    case "short_answer_question":
      return el("input", { class: "quiz-text", name, value: saved ?? "", "aria-label": "Your answer", autocomplete: "off" });
    case "essay_question": {
      const t = el("textarea", { class: "quiz-essay", name, rows: 8, "aria-label": "Your answer" });
      t.value = saved ? content_text(saved) : "";
      return t;
    }
    case "numerical_question": case "calculated_question":
      return el("input", { class: "quiz-number", name, inputmode: "decimal", value: saved ?? "", "aria-label": "Your answer (a number)", autocomplete: "off" });
    case "fill_in_multiple_blanks_question":
      return el("div", { class: "blanks" }, question.blanks.map((b) => el("label", {},
        el("span", { class: "muted" }, `[${b.id}] `),
        el("input", { class: "quiz-text", name: `${name}-${b.id}`, value: (saved && saved[b.id]) ?? "", autocomplete: "off" }))));
    case "multiple_dropdowns_question":
      return el("div", { class: "blanks" }, question.blanks.map((b) => el("label", {},
        el("span", { class: "muted" }, `[${b.id}] `),
        el("select", { name: `${name}-${b.id}` }, el("option", { value: "" }, "Choose…"),
          b.options.map((o) => el("option", { value: o.id, selected: saved && same(saved[b.id], o.id) }, o.text))))));
    case "matching_question": {
      const pick = (c) => (Array.isArray(saved) ? saved.find((m) => same(m.answer_id, c.id)) : null)?.match_id;
      return el("div", { class: "matching" }, question.choices.map((c) => el("label", { class: "match-row" },
        choiceLabel(c),
        el("select", { name: `${name}-${c.id}` }, el("option", { value: "" }, "Choose…"),
          question.matches.map((m) => el("option", { value: m.id, selected: same(pick(c), m.id) }, m.text))))));
    }
    default:
      return null;
  }
}

// Canvas keeps essay answers as HTML. The box shows them as plain text …
function content_text(html) {
  const doc = new DOMParser().parseFromString(String(html), "text/html");
  for (const x of doc.querySelectorAll("br")) x.replaceWith("\n");
  for (const x of doc.querySelectorAll("p, div, li, pre")) {
    if (x.nextSibling && !/^\s*\n/.test(x.nextSibling.textContent)) x.after("\n");
  }
  return (doc.body.textContent || "").replaceAll("\u00a0", " ");
}

// … and sends them as HTML: as plain text, "a<b" would lose what comes after it, and the lines would run together.
function forCanvas(question, answer) {
  if (question.type !== "essay_question" || !answer) return answer;
  return answer.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replace(/ (?= )/g, "&nbsp;").replaceAll("\n", "<br>");
}

// Like api() and post() in core.js, but the error also has the answer's status and what it says about the attempt.
async function quizCall(path, body = null) {
  let resp;
  try {
    resp = await fetch(path, body && { method: "POST", headers: { "X-Canvas-App": "1", "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch { throw new Error("The app doesn't answer. Is it still running?"); }
  const out = await resp.json().catch(() => ({}));
  if (!resp.ok) throw Object.assign(new Error(out.error || `HTTP ${resp.status}`), { status: resp.status, body: out });
  return out;
}

// What can go wrong while you take a quiz must not cost you an answer:
// - An answer that couldn't be saved is tried again by itself, less and less often, also when you've left the quiz's view
//   (its form stays in quizForms, and comes back when you do).
// - The time left is Canvas's, counted by performance.now(): this computer's clock may be wrong. Before anything is
//   turned in because the time is over, Canvas is asked whether it really is.
// - Every request names the attempt. When it's over (another tab, Canvas itself) the form is locked, and says which
//   answers Canvas didn't get.
const quizForms = new Map(); // "quiz attempt" -> { unsaved(), save(), show(box, timeLeft), wake() }
const RETRY_FIRST = 5000, RETRY_MAX = 60000; // ms

window.addEventListener("beforeunload", (e) => {
  for (const f of quizForms.values()) if (f.unsaved()) { f.save(); e.preventDefault(); }
});
window.addEventListener("online", () => { for (const f of quizForms.values()) f.save(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") for (const f of quizForms.values()) f.wake();
});

function renderAttempt(q, attempt, box, timeLimit) {
  const n = attempt.attempt, questions = attempt.questions;
  const kept = quizForms.get(`${q.id} ${n}`);
  if (kept?.unsaved()) { kept.show(box, attempt.time_left); return; }  // it has answers Canvas doesn't
  const form = el("form", { class: "quiz-form", onsubmit: (e) => e.preventDefault() });
  const status = el("span", { class: "quiz-status muted", role: "status" });
  const clock = el("span", { class: "quiz-clock" });
  const trouble = el("div", { role: "alert" });  // why it wasn't turned in, and what you can do
  const dirty = new Set(), sending = new Set();  // question ids: not saved, being saved
  const has = new Map();  // question id -> the answer Canvas has, as JSON; not there: not known
  const mine = (id) => JSON.stringify(readAnswer(form, byId(id)));
  const counted = questions.filter((x) => x.answerable);
  let timer = null, saving = Promise.resolve(), problem = null, wait = RETRY_FIRST;
  let finished = false, turning = false, told = false;

  const shown = () => document.contains(form);
  const byId = (id) => questions.find((x) => x.id === id);
  const names = () => {
    const at = questions.flatMap((x, i) => (dirty.has(x.id) ? [i + 1] : []));
    return at.length === 1 ? `question ${at[0]}` : `questions ${at.slice(0, -1).join(", ")} and ${at.at(-1)}`;
  };
  const say = (text, bad = false) => {
    if (status.textContent !== text) status.textContent = text;
    status.className = `quiz-status ${bad ? "error" : "muted"}`;
  };
  // for when the form is out of sight: the answers themselves, as far as they're text
  const unsavedTexts = () => questions.filter((x) => dirty.has(x.id)).map((x) => [x, readAnswer(form, x)])
    .filter(([, answer]) => typeof answer === "string" && answer).map(([x, answer]) => `Question ${questions.indexOf(x) + 1}: ${answer}`);

  // ---------- saving ----------
  const saveNow = async () => {
    clearTimeout(timer);
    if (finished || turning || !dirty.size) return;
    if (!problem) say("Saving…");
    // after a failure one by one: Canvas may refuse them all because of one
    const batches = problem ? [...dirty].map((id) => [id]) : [[...dirty]];
    problem = null;
    for (const ids of batches) {
      const answers = ids.map((id) => ({ id, answer: readAnswer(form, byId(id)) }));
      let failure = null;
      ids.forEach((id) => { dirty.delete(id); sending.add(id); });  // changed again meanwhile: dirty again
      try {
        await quizCall("/api/quiz/answer", { quiz_id: q.id, attempt: n,
          answers: answers.map((a) => ({ id: a.id, answer: forCanvas(byId(a.id), a.answer) })) });
      } catch (e) {
        failure = problem = e;
        ids.forEach((id) => { dirty.add(id); has.delete(id); });
      }
      if (!failure) for (const { id, answer } of answers) has.set(id, JSON.stringify(answer));
      ids.forEach((id) => sending.delete(id));
      if (failure?.body?.finished) { ended(failure.message); return; }
      if (failure && !failure.body?.refused) break;  // no connection …: the others would fail too
    }
    if (!problem) {
      wait = RETRY_FIRST;
      fill(trouble);
      say(`Saved in Canvas at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`);
      return;
    }
    say(`Not saved in Canvas yet: ${names()}. ${problem.message} The app keeps trying.`, true);
    timer = setTimeout(save, wait);
    wait = Math.min(wait * 2, RETRY_MAX);
    if (!shown() && !told) {
      told = true;
      tell(`Your last answers to “${q.title}” aren't saved in Canvas yet\n\n${problem.message}\n\nThe app keeps trying while it's open. Go back to the quiz to see them.`);
    }
  };
  const save = () => (saving = saving.then(saveNow));
  const changed = (id) => {
    if (finished) return;
    // leaving a box says "changed" once more, also for what's saved already
    if (!sending.has(id) && has.get(id) === mine(id)) { dirty.delete(id); return; }
    dirty.add(id);
    clearTimeout(timer);
    timer = setTimeout(save, 700);
  };

  // ---------- the end ----------
  const lock = () => {
    finished = true;
    for (const t of [timer, clockTimer, askTimer]) clearTimeout(t);
    for (const x of form.querySelectorAll("input, textarea, select")) {
      if (x.matches("textarea, .quiz-text, .quiz-number")) x.readOnly = true;  // can still be selected and copied
      else x.disabled = true;
    }
  };
  // the last lines of a finished attempt: what Canvas didn't get stays on the page
  const after = () => {
    const review = el("div");
    return [
      dirty.size ? el("p", { class: "error" }, `Canvas didn't get your last answer to ${names()}. What you wrote is still shown below.`) : null,
      el("p", { class: "toolbar" }, button("See your answers", () => renderReview(q, n, review), "primary"),
        button("Back to the quiz", () => route())),
      review, dirty.size ? form : null];
  };
  // over without this page having done it: turned in in another tab or in Canvas, or its time ran out
  const ended = (message) => {
    const seen = shown(), texts = unsavedTexts();
    lock();
    fill(box, el("h2", {}, `Attempt ${n}`), el("p", { class: "note", role: "alert" }, message), after());
    if (!seen && dirty.size) tell([`Some answers to “${q.title}” weren't saved in Canvas`, message, `Canvas didn't get your last answer to ${names()}.`, ...texts].join("\n\n"));
  };

  // auto: the time is over (checkTime has asked Canvas). without: also without the answers that couldn't be saved.
  const turnIn = async (auto, without = false) => {
    if (finished || turning) return;
    await save();
    if (auto && dirty.size) await save();  // once more, one by one
    if (finished || turning) return;
    if (!auto) {
      if (dirty.size && !without) {
        fill(trouble, el("p", { class: "error" }, `Your last answers couldn't be saved in Canvas, so nothing was turned in. Not saved: ${names()}.`),
          el("div", { class: "toolbar" }, action("Try again", () => turnIn(false), "primary"),
            action("Turn in without them…", () => turnIn(false, true))));
        return;
      }
      const missing = counted.filter((x) => !answered(x, readAnswer(form, x))).length;
      const lines = [dirty.size ? "Turn in without your last answers?" : "Turn in this attempt?"];
      if (dirty.size) lines.push(`Canvas doesn't have your last answer to ${names()}, so it won't count.`);
      lines.push("You can't change your answers after that.");
      if (missing) lines.push(`${missing} question${missing > 1 ? "s are" : " is"} not answered.`);
      if (!await ask(lines.join("\n\n"), dirty.size ? { ok: "Turn in without them", danger: true } : { ok: "Turn in" })) return;
      if (finished || turning) return;  // the time ran out while you were asked
    }
    turning = form.inert = true;  // nothing is written that Canvas couldn't get any more
    await saving;  // one that was under way
    let r;
    try {
      if (finished) return;
      r = await quizCall("/api/quiz/turn-in", { quiz_id: q.id, attempt: n, confirm: true });
    } catch (e) {
      if (e.body?.finished) { ended(e.message); return; }
      say(e.status && !e.body?.unsure ? `Not turned in: ${e.message}` : e.message, true);
      if (dirty.size) timer = setTimeout(save, wait);
      if (end !== null) askLater();
      return;
    } finally {
      turning = form.inert = false;
    }
    lock();
    const score = r.score !== null && r.score !== undefined
      ? `Your score: ${num(r.score)}${r.points ? ` / ${num(r.points)}` : ""}.` : "Canvas will show the score when the quiz allows it.";
    fill(trouble);
    fill(box, el("h2", {}, "Turned in"),
      el("p", {}, auto ? "Time ran out, so your saved answers were turned in. " : "", score), after());
  };

  // ---------- the clock ----------
  let end = null;  // when the time is over, by performance.now(); null: no deadline worth showing
  let clockTimer = null, askTimer = null, askWait = RETRY_FIRST, asking = false, askedAt = Date.now(), last = null;

  const setTime = (left) => {
    // Canvas gives untimed attempts an end years away
    const real = left !== null && left !== undefined && (Boolean(timeLimit) || left < 24 * 3600);
    end = real ? performance.now() + left * 1000 : null;
    askedAt = Date.now();
    last = null;
    clearTimeout(clockTimer);
    if (real) tick(); else clock.textContent = "";
  };
  const tick = () => {
    clearTimeout(clockTimer);
    if (finished || !shown()) return;
    const now = performance.now(), wall = Date.now();
    // performance.now() may stand still while a laptop sleeps
    const slept = last !== null && Math.abs((wall - last.wall) - (now - last.now)) > 5000;
    last = { now, wall };
    const left = Math.max(0, Math.round((end - now) / 1000));
    const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), sec = String(left % 60).padStart(2, "0");
    clock.textContent = `Time left ${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${sec}`;
    clock.classList.toggle("overdue", left < 60);
    if (left > 0) clockTimer = setTimeout(tick, 1000);
    if (left === 0 || slept) checkTime();
  };
  const askLater = () => {
    clearTimeout(askTimer);
    askTimer = setTimeout(checkTime, askWait);
    askWait = Math.min(askWait * 2, RETRY_MAX);
  };
  // How long there is left, by Canvas. Only when that is nothing are your answers turned in.
  const checkTime = async () => {
    clearTimeout(askTimer);
    if (finished || turning || asking || !shown()) return;
    asking = true;
    try {
      const { time_left: left } = await quizCall(`/api/quiz/time?id=${q.id}&attempt=${n}`);
      if (finished || turning) return;
      if (left === null || left > 0) { askWait = RETRY_FIRST; setTime(left && Math.ceil(left)); } else {
        await turnIn(true);
        if (!finished && !turning) askLater();
      }
    } catch (e) {
      if (finished) return;
      if (e.body?.finished) { ended(e.message); return; }
      if (end !== null && performance.now() >= end) clock.textContent = `Your time seems to be over, but Canvas couldn't be asked: ${e.message}`;
      askLater();
    } finally {
      asking = false;
    }
  };

  // ---------- the form ----------
  questions.forEach((question, i) => {
    const controls = questionControls(question);
    const card = el("fieldset", { class: "question" },
      el("legend", {}, `Question ${i + 1}`, question.points ? el("span", { class: "muted" }, ` · ${num(question.points)} pt${question.points === 1 ? "" : "s"}`) : null),
      contentFrame(question.html, ""),
      controls || (question.type === "text_only_question" ? null : el("p", { class: "muted" }, "This kind of question can't be answered in the app.")));
    card.addEventListener("input", () => changed(question.id));
    card.addEventListener("change", () => changed(question.id));
    form.append(card);
    if (controls) has.set(question.id, mine(question.id));
  });

  const bar = el("div", { class: "quiz-bar" }, clock, status, action("Turn in…", () => turnIn(false), "primary"));
  const foot = el("div", { class: "toolbar" }, action("Turn in…", () => turnIn(false), "primary"), el("span", { class: "muted" }, "Your answers are saved in Canvas as you go."));
  const show = (into, left) => {
    box = into;
    told = false;
    fill(box, el("h2", {}, `Attempt ${n}`), bar, trouble, form, foot);
    setTime(left);
    form.querySelector("input, textarea, select")?.focus({ preventScroll: true });
  };
  for (const [key, f] of quizForms) if (!f.unsaved()) quizForms.delete(key);
  quizForms.set(`${q.id} ${n}`, {
    save, unsaved: () => !finished && dirty.size + sending.size > 0,
    show: (into, left) => { show(into, left); save(); },
    wake: () => { if (end !== null && Math.abs(Date.now() - askedAt) > 30000) checkTime(); },  // back from another tab, or from sleep
  });
  show(box, attempt.time_left);
}

// ---------- looking back at a finished attempt ----------
const VERDICT = { true: ["right", "Right"], false: ["wrong", "Wrong"], partial: ["partial", "Partly right"] };

async function renderReview(q, attempt, into) {
  fill(into, el("p", { class: "muted" }, `Loading attempt ${attempt}…`));
  let r;
  try { r = await api(`/api/quiz/review?id=${q.id}&attempt=${attempt}`); } catch (e) {
    fill(into, el("p", { class: "error" }, e.message, " ", outLink(q.html_url, "Open in Canvas")));
    return;
  }
  const qs = r.questions;
  const known = (x) => x.correct !== null && x.correct !== undefined;
  const right = qs.filter((x) => x.correct === true).length;
  const notes = [];
  if (qs.some(known)) notes.push(`${right} of ${qs.filter(known).length} right.`);
  const noTexts = qs.every((x) => !x.html);
  const noAnswers = r.source === "canvas" && !qs.some((x) => answered(x, x.answer));
  if (noAnswers && !noTexts)
    notes.push("The app keeps your answers only for attempts turned in from it, and Canvas doesn't give them back, only whether each was right.");
  if (noTexts) notes.push("Canvas doesn't give the questions of this quiz to apps, only your points for each.");
  else if (qs.some((x) => !x.html)) notes.push("Canvas didn't give the text of some questions.");
  notes.push("Canvas doesn't share the correct answers with apps; Canvas itself shows them if the quiz allows it.");
  fill(into,
    el("div", { class: "quiz-review" },
      el("h3", {}, `Attempt ${attempt}: your answers`),
      el("p", { class: "muted" }, notes.join(" "), " ", outLink(q.html_url, "Open in Canvas")),
      noTexts ? dataTable(`Attempt ${attempt}`, ["Question", "Result", ["Points", "num"]], qs.map((x, i) => {
        const [cls, text] = VERDICT[String(x.correct)] || [];
        return el("tr", {}, el("td", {}, `Question ${i + 1}`),
          el("td", {}, text ? el("span", { class: `verdict ${cls}` }, text) : "–"),
          el("td", { class: "num" }, x.earned !== null && x.earned !== undefined ? num(x.earned) : "–"));
      }))
        : qs.map((question, i) => reviewQuestion(question, i, noAnswers)),
      el("p", {}, button("Close", () => fill(into)))));
  into.scrollIntoView({ behavior: "smooth", block: "start" });
}

function reviewQuestion(question, i, noAnswers) {
  const [cls, text] = VERDICT[String(question.correct)] || [];
  const pts = question.earned !== null && question.earned !== undefined
    ? `${num(question.earned)}${question.points ? ` / ${num(question.points)}` : ""} pt` : question.points ? `${num(question.points)} pt` : null;
  const controls = question.html || question.choices || question.blanks ? questionControls(question) : null;
  if (controls) controls.querySelectorAll("input, select, textarea").forEach((x) => { x.disabled = true; });
  const plain = question.type && !controls && answered(question, question.answer)
    ? el("p", {}, "Your answer: ", el("strong", {}, question.type === "essay_question" ? content_text(question.answer) : String(question.answer))) : null;
  return el("fieldset", { class: `question reviewed ${cls || ""}` },
    el("legend", {}, `Question ${i + 1}`, pts ? el("span", { class: "muted" }, ` · ${pts}`) : null,
      text ? el("span", { class: `verdict ${cls}` }, text) : null),
    question.html ? contentFrame(question.html, "") : el("p", { class: "muted" }, "(Canvas doesn't give this question's text.)"),
    controls, plain,
    !noAnswers && question.type && question.type !== "text_only_question" && !answered(question, question.answer)
      ? el("p", { class: "muted" }, "No answer recorded.") : null);
}
