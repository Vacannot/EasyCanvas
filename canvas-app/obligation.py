"""Is a task required, optional or a bonus? Canvas has no such flag, so this is a guess from rules, with the reason
shown; when the rules aren't sure they say nothing. Your own choice (table task_obligation) always wins.

Signals, strongest first (learned from the user's Chalmers courses, 2026-12-19):
- the task's or its assignment group's name: "Dugga-bonus", "Bonusuppgift" → bonus; "Övningsduggor",
  "Träningskopia av …", "practice", "frivillig", "optional" → optional; "obligatorisk", "mandatory" → required
  ("ej obligatorisk" / "not mandatory" → optional);
- practice quizzes (Canvas's quiz type) → optional;
- labs, lab reports, attendance and exams → required (Chalmers labs are nearly always a required part).
Words in task descriptions are NOT used: "uppgifter inom parentes är inte strikt obligatoriska" or "extra
uppgifter för mer utmaning" appear in required labs. Group weights are 0 at Chalmers (grades are kept in Ladok).
"""
import re

LABELS = ("required", "optional", "bonus")

_W = r"(?<![\w])"  # start of a word (also after "-" or "_", as in "Dugga-bonus")
BONUS = re.compile(_W + r"bonus\w*", re.I)
NOT_REQUIRED = re.compile(_W + r"(?:ej|inte|icke|not|non)[\s-]+(?:strikt\s+)?(?:obligatori\w*|mandatory|compulsory|required)", re.I)
OPTIONAL = re.compile(_W + r"(?:frivillig\w*|valfri\w*|optional|voluntary|practi[cs]e\w*|mock|träning\w*|"
                      r"övningsdugg\w*|övningstent\w*|övningsprov\w*|övningsquiz\w*|provtent\w*|"
                      r"extrauppgift\w*|extra\s+uppgift\w*|extra\s+assignment\w*|self[\s-]?test\w*|självtest\w*)", re.I)
REQUIRED = re.compile(_W + r"(?:obligatori\w*|mandatory|compulsory|required)", re.I)
# only if something happened to you: a missed session, a grade you want reviewed; or a survey
IF_NEEDED = re.compile(_W + r"(?:ersättningsuppgift\w*|kompensationsuppgift\w*|compensation\s+task\w*|"
                       r"make[\s-]?up\s+(?:task|assignment)\w*|omprövning\w*|review\s+of\s+grad\w*|omtentamen|"
                       r"re[\s-]?exam\w*)", re.I)
SURVEY = re.compile(_W + r"(?:studentbarometer\w*|kursutvärdering\w*|course\s+evaluation\w*|survey)", re.I)
# Swedish "Laboration", "Labb 2", "Lab 1", lab reports; NOT a bare "Lab" ("Textile Lab" at Chalmers Fuse is a workshop)
LAB = re.compile(_W + r"(?:laboration\w*|labb?\s*\d+\w*|labb?rapport\w*|labb?redovisning\w*|lab\s+report\w*|"
                 r"närvaro\w*|attendance|tentamen|tenta|exam(?:ination)?\b)", re.I)


def _named(text, where):
    """(label, what in the name decided it) from one name, or None."""
    if not text:
        return None
    for label, pattern in (("bonus", BONUS), ("optional", NOT_REQUIRED), ("optional", OPTIONAL),
                           ("required", REQUIRED)):
        m = pattern.search(text)
        if m:
            return label, f"{where} “{text}” says “{m.group(0)}”"
    return None


def guess(task, group_name=None, quiz_type=None):
    """{"label", "reason"} or None. task: a task row (name, kind) or Canvas's assignment (name)."""
    name = task.get("name") or ""
    for found in (_named(name, "The name"), _named(group_name, "Its group in Canvas")):
        if found:
            return {"label": found[0], "reason": found[1] + "."}
    m = IF_NEEDED.search(name)
    if m:
        return {"label": "optional", "reason": f"The name says “{m.group(0)}”: only needed in that case."}
    m = SURVEY.search(name)
    if m:
        return {"label": "optional", "reason": f"The name says “{m.group(0)}”: a survey, not part of the grade."}
    if quiz_type == "practice_quiz":
        return {"label": "optional", "reason": "Canvas marks it as a practice quiz."}
    for text, where in ((name, "The name"), (group_name, "Its group in Canvas")):
        m = LAB.search(text or "")
        if m:
            return {"label": "required",
                    "reason": f"{where} “{text}” looks like a lab, attendance or an exam, which are usually required."}
    return None


def decide(task, group_name=None, quiz_type=None, mine=None, ai=None):
    """The badge to show: your own choice if you made one, else the AI's (which quotes the course's own text), else
    the rules' guess. Adds "source": you / ai / rules. ai: {"label", "quote", "sources"} from ai_obligation.py."""
    if mine in LABELS:
        return {"label": mine, "reason": "You set this.", "source": "you"}
    if ai and ai.get("label") in LABELS:
        where = f" ({ai['sources']})" if ai.get("sources") else ""
        return {"label": ai["label"], "reason": f"The AI read the course's texts{where}: “{ai['quote']}”",
                "quote": ai["quote"], "source": "ai"}
    g = guess(task, group_name, quiz_type)
    return dict(g, source="rules") if g else None
