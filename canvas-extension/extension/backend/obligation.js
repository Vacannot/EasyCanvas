// Is a task required, optional or a bonus? Canvas has no such flag, so this is a guess from rules, with the reason
// shown; when the rules aren't sure they say nothing. Your own choice (table task_obligation) always wins. A port of
// canvas-app/obligation.py.
//
// Signals, strongest first (learned from real Chalmers courses, 2026-12-19):
// - the task's or its assignment group's name: "Dugga-bonus", "Bonusuppgift" -> bonus; "Övningsduggor",
//   "Träningskopia av …", "practice", "frivillig", "optional" -> optional; "obligatorisk", "mandatory" -> required
//   ("ej obligatorisk" / "not mandatory" -> optional);
// - practice quizzes (Canvas's quiz type) -> optional;
// - labs, lab reports, attendance and exams -> required (Chalmers labs are nearly always a required part).
// Words in task descriptions are NOT used: "uppgifter inom parentes är inte strikt obligatoriska" or "extra
// uppgifter för mer utmaning" appear in required labs. Group weights are 0 at Chalmers (grades are kept in Ladok).
import { SPACE } from "./html.js";

export const LABELS = ["required", "optional", "bonus"];

/** A pattern that starts at the start of a word (also after "-", as in "Dugga-bonus"), in any case. \w, \d and \s mean
 * what they do in Python: å, ä and ö are letters. */
function pattern(source) {
  const python = source.replaceAll("\\w", "[\\p{L}\\p{N}_]").replaceAll("\\d", "\\p{Nd}")
    .replaceAll("[\\s-]", `[${SPACE}\\-]`).replaceAll("\\s", `[${SPACE}]`);
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${python})`, "iu");
}
const W = String.raw;

const BONUS = pattern(W`bonus\w*`);
const NOT_REQUIRED = pattern(
  W`(?:ej|inte|icke|not|non)[\s-]+(?:strikt\s+)?(?:obligatori\w*|mandatory|compulsory|required)`);
const OPTIONAL = pattern(W`frivillig\w*|valfri\w*|optional|voluntary|practi[cs]e\w*|mock|träning\w*|` +
  W`övningsdugg\w*|övningstent\w*|övningsprov\w*|övningsquiz\w*|provtent\w*|` +
  W`extrauppgift\w*|extra\s+uppgift\w*|extra\s+assignment\w*|self[\s-]?test\w*|självtest\w*`);
const REQUIRED = pattern(W`obligatori\w*|mandatory|compulsory|required`);
// only if something happened to you: a missed session, a grade you want reviewed; or a survey
const IF_NEEDED = pattern(W`ersättningsuppgift\w*|kompensationsuppgift\w*|compensation\s+task\w*|` +
  W`make[\s-]?up\s+(?:task|assignment)\w*|omprövning\w*|review\s+of\s+grad\w*|omtentamen|re[\s-]?exam\w*`);
const SURVEY = pattern(W`studentbarometer\w*|kursutvärdering\w*|course\s+evaluation\w*|survey`);
// Swedish "Laboration", "Labb 2", "Lab 1", lab reports; NOT a bare "Lab" ("Textile Lab" at Chalmers Fuse is a workshop)
const LAB = pattern(W`laboration\w*|labb?\s*\d+\w*|labb?rapport\w*|labb?redovisning\w*|lab\s+report\w*|` +
  W`närvaro\w*|attendance|tentamen|tenta|exam(?:ination)?(?!\w)`);

/** {label, reason} (what in the name decided it) from one name, or null. */
function fromName(text, where) {
  if (!text) return null;
  for (const [label, words] of [["bonus", BONUS], ["optional", NOT_REQUIRED], ["optional", OPTIONAL],
                                ["required", REQUIRED]]) {
    const m = words.exec(text);
    if (m) return { label, reason: `${where} “${text}” says “${m[0]}”.` };
  }
  return null;
}

/** {label, reason} or null. task: a task row or Canvas's assignment (only its name is used). */
export function guess(task, groupName = null, quizType = null) {
  const name = task.name || "";
  const named = fromName(name, "The name") || fromName(groupName, "Its group in Canvas");
  if (named) return named;
  let m = IF_NEEDED.exec(name);
  if (m) return { label: "optional", reason: `The name says “${m[0]}”: only needed in that case.` };
  m = SURVEY.exec(name);
  if (m) return { label: "optional", reason: `The name says “${m[0]}”: a survey, not part of the grade.` };
  if (quizType === "practice_quiz") return { label: "optional", reason: "Canvas marks it as a practice quiz." };
  for (const [text, where] of [[name, "The name"], [groupName, "Its group in Canvas"]]) {
    if (LAB.test(text || "")) {
      return {
        label: "required",
        reason: `${where} “${text}” looks like a lab, attendance or an exam, which are usually required.`,
      };
    }
  }
  return null;
}

/** The badge to show: your own choice if you made one, else the AI's (which quotes the course's own text), else
 * the rules' guess. Adds source: you / ai / rules. ai: {label, quote, sources} from ai_obligation.js. */
export function decide(task, groupName = null, quizType = null, mine = null, ai = null) {
  if (LABELS.includes(mine)) return { label: mine, reason: "You set this.", source: "you" };
  if (ai && LABELS.includes(ai.label)) {
    const where = ai.sources ? ` (${ai.sources})` : "";
    const reason = `The AI read the course's texts${where}: “${ai.quote}”`;
    return { label: ai.label, reason, quote: ai.quote, source: "ai" };
  }
  const g = guess(task, groupName, quizType);
  return g ? { ...g, source: "rules" } : null;
}
