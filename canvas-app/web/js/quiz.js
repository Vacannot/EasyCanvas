"use strict";
// quiz.js: Taking a classic quiz in the app (the server's quizzes.py talks to Canvas). Starting an attempt and
// turning it in are confirmed first; answers are saved in Canvas as you go, so leaving the page loses nothing.

// Canvas gives untimed attempts an end years away; show a deadline only when it's real.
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

// Essay answers come back from Canvas as HTML; the box shows them as plain text.
function content_text(html) {
  const doc = new DOMParser().parseFromString(String(html), "text/html");
  return doc.body.textContent || "";
}

function renderAttempt(q, attempt, box, timeLimit) {
  const form = el("form", { class: "quiz-form", onsubmit: (e) => e.preventDefault() });
  const status = el("span", { class: "quiz-status muted", role: "status" });
  const clock = el("span", { class: "quiz-clock" });
  const dirty = new Set();
  let timer = null, saving = Promise.resolve(), finished = false;
  const questions = attempt.questions;
  const counted = questions.filter((x) => x.answerable);

  const save = () => {
    if (!dirty.size) return saving;
    const ids = [...dirty];
    dirty.clear();
    const answers = ids.map((id) => {
      const question = questions.find((x) => x.id === id);
      return { id, answer: readAnswer(form, question) };
    });
    status.textContent = "Saving…";
    saving = saving.then(() => post("/api/quiz/answer", { quiz_id: q.id, answers }))
      .then(() => { status.textContent = `Saved in Canvas at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`; status.className = "quiz-status muted"; })
      .catch((e) => { ids.forEach((id) => dirty.add(id)); status.textContent = `Not saved: ${e.message}`; status.className = "quiz-status error"; });
    return saving;
  };
  const changed = (id) => { dirty.add(id); clearTimeout(timer); timer = setTimeout(save, 700); };

  const turnIn = async (auto) => {
    if (finished) return;
    clearTimeout(timer);
    await save();
    if (!auto) {
      const missing = counted.filter((x) => !answered(x, readAnswer(form, x))).length;
      const msg = `Turn in this attempt?\n\nYou can't change your answers after that.${missing ? `\n\n${missing} question${missing > 1 ? "s are" : " is"} not answered.` : ""}`;
      if (!await ask(msg, { ok: "Turn in" })) return;
    }
    finished = true;
    let r;
    try {
      r = await post("/api/quiz/turn-in", { quiz_id: q.id, confirm: true });
    } catch (e) {
      finished = false;
      status.textContent = `Not turned in: ${e.message}`;
      status.className = "quiz-status error";
      return;
    }
    const score = r.score !== null && r.score !== undefined
      ? `Your score: ${num(r.score)}${r.points ? ` / ${num(r.points)}` : ""}.` : "Canvas will show the score when the quiz allows it.";
    const reviewSlot = el("div");
    fill(box, el("h2", {}, "Turned in"),
      el("p", {}, auto ? "Time ran out, so your saved answers were turned in. " : "", score),
      el("p", { class: "toolbar" }, button("See your answers", () => renderReview(q, r.attempt, reviewSlot), "primary"),
        button("Back to the quiz", () => route())),
      reviewSlot);
  };

  questions.forEach((question, i) => {
    const controls = questionControls(question);
    const card = el("fieldset", { class: "question" },
      el("legend", {}, `Question ${i + 1}`, question.points ? el("span", { class: "muted" }, ` · ${num(question.points)} pt${question.points === 1 ? "" : "s"}`) : null),
      contentFrame(question.html, ""),
      controls || (question.type === "text_only_question" ? null : el("p", { class: "muted" }, "This kind of question can't be answered in the app.")));
    card.addEventListener("input", () => changed(question.id));
    card.addEventListener("change", () => changed(question.id));
    form.append(card);
  });

  const bar = el("div", { class: "quiz-bar" }, clock, status, action("Turn in…", () => turnIn(false), "primary"));
  fill(box, el("h2", {}, `Attempt ${attempt.attempt}`), bar, form,
    el("div", { class: "toolbar" }, action("Turn in…", () => turnIn(false), "primary"), el("span", { class: "muted" }, "Your answers are saved in Canvas as you go.")));

  const end = realEnd(attempt.end_at, timeLimit);
  if (end) {
    const tick = () => {
      if (!document.contains(box) || finished) return;
      const left = Math.max(0, Math.round((end - Date.now()) / 1000));
      const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), sec = String(left % 60).padStart(2, "0");
      clock.textContent = `Time left ${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${sec}`;
      clock.classList.toggle("overdue", left < 60);
      if (left === 0) turnIn(true);
      else setTimeout(tick, 1000);
    };
    tick();
  }
  form.querySelector("input, textarea, select")?.focus({ preventScroll: true });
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
    notes.push("The app keeps your answers only for attempts turned in from it (since 19 Dec), and Canvas doesn't give them back, only whether each was right.");
  if (noTexts) notes.push("Canvas doesn't give the questions of this quiz to apps, only your points for each.");
  else if (qs.some((x) => !x.html)) notes.push("Canvas didn't give the text of some questions.");
  notes.push("Canvas doesn't share the correct answers with apps; Canvas itself shows them if the quiz allows it.");
  fill(into,
    el("div", { class: "quiz-review" },
      el("h3", {}, `Attempt ${attempt}: your answers`),
      el("p", { class: "muted" }, notes.join(" "), " ", outLink(q.html_url, "Open in Canvas")),
      noTexts ? scrollBox(`Attempt ${attempt}`, el("table", { class: "grades-table" },
        el("thead", {}, el("tr", {}, el("th", {}, "Question"), el("th", {}, "Result"), el("th", { class: "num" }, "Points"))),
        el("tbody", {}, qs.map((x, i) => {
          const [cls, text] = VERDICT[String(x.correct)] || [];
          return el("tr", {}, el("td", {}, `Question ${i + 1}`),
            el("td", {}, text ? el("span", { class: `verdict ${cls}` }, text) : "–"),
            el("td", { class: "num" }, x.earned !== null && x.earned !== undefined ? num(x.earned) : "–"));
        }))))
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
    ? el("p", {}, "Your answer: ", el("strong", {}, String(question.answer))) : null;
  return el("fieldset", { class: `question reviewed ${cls || ""}` },
    el("legend", {}, `Question ${i + 1}`, pts ? el("span", { class: "muted" }, ` · ${pts}`) : null,
      text ? el("span", { class: `verdict ${cls}` }, text) : null),
    question.html ? contentFrame(question.html, "") : el("p", { class: "muted" }, "(Canvas doesn't give this question's text.)"),
    controls, plain,
    !noAnswers && question.type && question.type !== "text_only_question" && !answered(question, question.answer)
      ? el("p", { class: "muted" }, "No answer recorded.") : null);
}
