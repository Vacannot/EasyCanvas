import assert from "node:assert/strict";
import { test } from "node:test";
import { LABELS, decide, guess } from "../extension/backend/obligation.js";
import { differing, noPython, noRealData, python } from "./parity.js";

// Guesses on names like the ones in real Chalmers courses
const label = (name, group = null, quizType = null) => guess({ name }, group, quizType)?.label ?? null;

const NAMES = {
  "Dugga-bonus": "bonus", "Bonusuppgift 2": "bonus",
  "Träningskopia av Dugga_1": "optional", "Practice exam": "optional", "Frivillig uppgift": "optional",
  "Ej obligatorisk inlämning": "optional", "Inte obligatorisk: extra": "optional",
  "Ersättningsuppgift för missad Biblioteksintro": "optional",
  "Compensation task for missed peer review session": "optional",
  "Omprövning av rättning / Review of grading": "optional", "Studentbarometern": "optional",
  "Obligatorisk inlämning 1": "required", "Mandatory quiz": "required",
  "Laboration 1": "required", "Laborationsrapport 2+3": "required", "Lab 2": "required",
  "Närvaro Bibliotek Del 1": "required",
  // not sure: say nothing
  "Dugga_1": null, "Inl. uppg. 1 - filinlämning": null, "Python 1 A": null, "Project Plan": null,
  "Textile Lab": null, // a Chalmers Fuse workshop, not a course lab
};

test("names", () => {
  for (const [name, want] of Object.entries(NAMES)) assert.equal(label(name), want, name);
});

test("group and quiz type", () => {
  assert.equal(label("Dugga_1", "Övningsduggor"), "optional");
  assert.equal(label("Rapport", "Laborationsrapporter"), "required");
  assert.equal(label("Dugga_1", "Duggor"), null);
  assert.equal(label("Quiz 3", null, "practice_quiz"), "optional");
  assert.equal(label("Dugga-bonus", "Laborationer"), "bonus"); // the task's own name first
});

test("your choice wins", () => {
  const d = decide({ name: "Laboration 1" }, null, null, "optional");
  assert.deepEqual([d.label, d.source], ["optional", "you"]);
  assert.equal(decide({ name: "Laboration 1" }, null, null, "nonsense").source, "rules");
  assert.equal(decide({ name: "Dugga_1" }), null);
  const ai = { label: "bonus", quote: "ger bonuspoäng", sources: "Syllabus" };
  assert.equal(decide({ name: "Laboration 1" }, null, null, null, ai).source, "ai");
  assert.equal(decide({ name: "Laboration 1" }, null, null, "required", ai).source, "you");
});

test("the same as Python", { skip: noPython }, () => {
  const names = [...Object.keys(NAMES), "", null, "MANDATORY", "ÖVNINGSTENTA 3", "övningstenta", "Självtest", "Xbonus",
    "åbonus", "1bonus", "_bonus",
    "bonus_å", "Bonusåäö x", "non-mandatory", "not  strikt obligatorisk", "inte\u00a0strikt\u00a0obligatoriska",
      "self-test", "selftest 2", "self test",
    "Extra  uppgift", "extra\tuppgifter", "make-up assignment", "makeup task 3", "re-exam", "reexamination",
      "omtentamen", "Course evaluation",
    "survey", "surveys", "Labb2", "lab٣", "Lab 2b", "Labbrapport", "labredovisning", "lab report 1", "attendance",
      "tentamen", "tentan", "exam",
    "exams", "examination", "examen", "examinationer", "pre-exam", "exam.", "examå", "practise", "mockup", "valfria",
      "voluntary", "\u017furvey",
    "tra\u0308ning", "Labb \u2028 7", "lab²", "“Lab 1”"];
  const cases = names.flatMap((name) => [[name, null, null], [name, "Duggor", "practice_quiz"], [name, "Laborationer",
    null], ["x", name, "assignment"]]);
  const ais = [null, {}, { label: "nonsense" }, ...LABELS.flatMap((l) => ["", null, "PM, Syllabus"].map((sources) =>
    ({ label: l, quote: "“q”", sources })))];
  const theirs = python(`
import obligation
out = {"cases": [obligation.decide({"name": n}, g, q) for n, g, q in data["cases"]], "labels": list(obligation.LABELS),
       "ai": [obligation.decide({"name": "Lab 1"}, None, None, m, a) for a in data["ais"] for m in (None, "bonus",
         "nonsense")]}`, { cases, ais });
  assert.deepEqual(LABELS, theirs.labels);
  cases.forEach(([n, g, q], i) => assert.deepEqual(decide({ name: n }, g, q), theirs.cases[i], JSON.stringify([n, g,
    q])));
  assert.deepEqual(ais.flatMap((a) => [null, "bonus", "nonsense"].map((m) => decide({ name: "Lab 1" }, null, null, m,
    a))), theirs.ai);
});

test("every real task: the same as Python", { skip: noRealData }, (t) => {
  // Private: only counts and ids may be shown.
  const real = python(`
import cache, obligation
db = real_db()
tasks = [dict(r) for r in db.execute("SELECT t.id, t.name, " + cache._OBLIGATION_COLUMNS + "FROM tasks t " +
  cache._OBLIGATION_JOINS)]
def found(d):
    return {"label": d["ai_label"], "quote": d["ai_quote"], "sources": d["ai_sources"]} if d["ai_label"] else None
out = {"tasks": tasks, "found": [found(d) for d in tasks],
       "badges": [cache._with_obligation(dict(d))["obligation"] for d in tasks],
       "rules": [obligation.decide(d, d["group_name"], d["quiz_type"]) for d in tasks]}`);
  const ids = real.tasks.map((d) => d.id);
  assert.deepEqual(differing(real.tasks.map((d) => decide(d, d.group_name, d.quiz_type)), real.rules, ids), []);
  assert.deepEqual(differing(real.tasks.map((d, i) => decide(d, d.group_name, d.quiz_type, d.my_obligation,
    real.found[i])), real.badges, ids), []);
  t.diagnostic(`${ids.length} real tasks, ${real.rules.filter(Boolean).length} with a guess: no differences`);
});
