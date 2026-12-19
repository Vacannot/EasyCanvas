"""AI help for one course: which tasks are required, optional or a bonus, going by what the course says.

The rules in obligation.py only see names. What really counts is usually written in the syllabus or the course PM:
"nio obligatoriska inlämningsuppgifter, en frivillig dugga", "duggorna är inte obligatoriska men kan ge upp till
5 bonuspoäng". For a course the user pointed the AI at (ai_files.opted_in) and only when they press "Find which
tasks are required", the app sends:
- the sentences that talk about requirements (obligatory, bonus, pass, examination …), with the sentence before
  and after, from the course's syllabus, its pages that look like a course PM ("Kurs-PM", "Course information",
  "Examination" …), and, only if the user also let the AI read downloaded files for this course, downloaded files
  that look like a course PM;
- the task list (name, kind, the teacher's group for it, points, pass/fail).
The AI answers with a label and the exact words it went by. An answer is kept only if those words really are in
the text that was sent (so it can't make up a rule), and the task page shows them as evidence.

Your own choice still wins; the AI's (with a quote) comes before the name rules. Answers are kept across syncs
and removed when the user stops the AI on the course. Before the first run the page shows exactly what is sent.
"""
import hashlib
import json
import re
import threading
import time
from http import HTTPStatus

import ai
import ai_files
import content
import filetext
import obligation
import settings
from server import _int

MAX_SOURCE = 5000     # characters of excerpts per source
MAX_TEXT = 14000      # characters of excerpts per question
MAX_TASKS = 120
MAX_FILE_READ = 60000  # characters read from a downloaded course PM before picking its sentences
ANSWER_TTL = 30 * 86400
LONG = 400            # a "sentence" longer than this is cut to the words around the matched one

PM_TITLE = re.compile(r"kurs[\s-]*pm|course[\s-]*(?:pm|memo|information|info|overview)|syllabus|kursplan|"
                      r"examination|examinationsform|betyg|grading|kursinformation|om kursen|about the course|"
                      r"välkommen|welcome", re.I)
KEY = re.compile(r"obligatori|mandatory|compulsory|required|requirement|krav|måste|must\b|frivillig|optional|"
                 r"voluntary|bonus|godkän|passing|pass\b|examination|betyg|grade\b|grading|redovis|"
                 r"inte nödvändig|not necessary|valfri", re.I)

SYSTEM = (
    "You help a university student see which of a course's tasks they have to do. You get excerpts from the "
    "course's own texts (syllabus, course PM) and the list of its tasks. For each task the texts clearly say "
    "something about, decide: required (must be done or passed to pass the course), optional (not needed to "
    "pass: practice, voluntary, only needed in a special case) or bonus (optional, but gives bonus points). "
    "Answer with JSON only, no other text: "
    '{"tasks": [{"task": "t1", "label": "required", "quote": "exact words from the excerpts"}]}. '
    "quote: copy, word for word, the shortest part of the excerpts (under 25 words) that shows it; it must be in "
    "the excerpts exactly. A sentence about a group of tasks (\"all labs\", \"the quizzes\", \"inlämningsuppgifterna\") "
    "applies to each task in that group. Leave out tasks the excerpts don't clearly cover: don't guess from the "
    "names alone. Use only task ids from the list."
)


class Error(Exception):
    pass


def _squeeze(s):
    return " ".join((s or "").split())


def excerpts(text, limit=MAX_SOURCE):
    """The sentences of a text that talk about requirements, each with the sentence before and after, in order."""
    sentences = [s for s in re.split(r"(?<=[.!?:;])\s+|\n+", text or "") if s.strip()]
    keep = set()
    for i, s in enumerate(sentences):
        if KEY.search(s):
            keep.update((i - 1, i, i + 1))
    out, size, last = [], 0, None
    for i in sorted(k for k in keep if 0 <= k < len(sentences)):
        s = _squeeze(sentences[i])
        if len(s) > LONG:  # a timetable or list with no full stops: only the words around the match
            m = KEY.search(s)
            if not m:
                continue
            s = "…" + s[max(0, m.start() - LONG // 2):m.start() + LONG // 2] + "…"
        if not s:
            continue
        piece = s if last == i - 1 or last is None else "… " + s
        if size + len(piece) > limit:
            break
        out.append(piece)
        size += len(piece) + 1
        last = i
    return " ".join(out)


def sources(cache, course_id, local_path=None):
    """[(name, excerpt text)] for one course: syllabus, PM-like pages, and (if allowed) downloaded PM files."""
    out = []
    syllabus = cache.syllabus(course_id)
    if syllabus:
        out.append(("Syllabus", excerpts(content.text(syllabus))))
    for title, body in cache.pages_with_titles(course_id, PM_TITLE):
        out.append((f"Page “{title}”", excerpts(content.text(body))))
    if ai_files.reads_files(course_id) and local_path is not None:
        for d in cache.downloads().values():
            if d.get("course_id") != course_id or not PM_TITLE.search(d.get("name") or "") \
                    or not filetext.readable(d.get("name")):
                continue
            try:
                path = local_path(d["file_id"])
            except Exception:
                path = None
            text = filetext.text(path, d["name"], MAX_FILE_READ) if path else ""
            if text:
                out.append((f"File “{d['name']}”", excerpts(text)))
    total, kept = 0, []
    for name, text in out:
        if not text:
            continue
        text = text[:max(0, MAX_TEXT - total)]
        if not text:
            break
        kept.append((name, text))
        total += len(text)
    return kept


def build_prompt(course_name, srcs, tasks):
    """(prompt, {"t1": task id})."""
    tids, lines = {}, []
    for n, t in enumerate(tasks[:MAX_TASKS], 1):
        tid = f"t{n}"
        tids[tid] = t["id"]
        bits = [tid, t["name"], t.get("kind") or "assignment"]
        if t.get("group_name"):
            bits.append("group: " + t["group_name"])
        if t.get("grading_type") == "pass_fail":
            bits.append("pass/fail")
        elif t.get("points"):
            bits.append(f"{t['points']:g} points")
        lines.append(" | ".join(_squeeze(str(b)) for b in bits))
    text = "\n\n".join(f"[{name}]\n{body}" for name, body in srcs)
    return f"Course: {course_name}\n\nExcerpts from the course's texts:\n{text}\n\nTasks:\n" + "\n".join(lines), tids


def _norm(s):
    return re.sub(r"[^\w]+", " ", (s or "").lower()).strip()


def parse(text, tids, sent):
    """[(task id, label, quote)] from the AI's answer. Unknown ids, other labels, and quotes that aren't in the
    text that was sent are dropped."""
    text = re.sub(r"^```(?:json)?|```$", "", (text or "").strip(), flags=re.M).strip()
    data = None
    for start, end in (("{", "}"), ("[", "]")):
        i, j = text.find(start), text.rfind(end)
        if i != -1 and j > i:
            try:
                data = json.loads(text[i:j + 1])
                break
            except ValueError:
                continue
    if isinstance(data, dict):
        data = data.get("tasks") or data.get("results") or []
    if not isinstance(data, list):
        raise ai.AIError("The AI's answer couldn't be read. Try again, or pick another model.")
    haystack = _norm(sent)
    out, seen = [], set()
    for row in data:
        if not isinstance(row, dict):
            continue
        tid, label = str(row.get("task") or "").strip(), str(row.get("label") or "").strip().lower()
        quote = _squeeze(str(row.get("quote") or ""))[:300]
        q = _norm(quote)
        if tid not in tids or tid in seen or label not in obligation.LABELS or len(q) < 8 or q not in haystack:
            continue
        seen.add(tid)
        out.append((tids[tid], label, quote))
    return out


# ---------- agreement (separate from "Find where files belong": different text is sent) ----------
def _agreement(course_id):
    cfg = ai.load_config()
    files = "|files" if ai_files.reads_files(course_id) else ""
    return f"obligation|{ai._scope(cfg['provider'], cfg['base_url'])}|{course_id}{files}|v1"


def agreed(course_id):
    return _agreement(course_id) in (ai_files._config().get("course_agreed") or [])


def agree(course_id):
    data = ai_files._config()
    have = [a for a in data.get("course_agreed") or [] if isinstance(a, str)]
    key = _agreement(course_id)
    if key not in have:
        data["course_agreed"] = have + [key]
        ai._write_json(settings.AI_CONFIG_FILE, data)


def privacy_note(files=False):
    cfg = ai.load_config()
    preset = ai.PROVIDERS.get(cfg["provider"]) or {}
    if preset.get("kind") == "cli":
        where = f"is given to {preset['label'].split(' (')[0]}, which sends it to the AI service it uses"
    elif ai.urlparse(cfg["base_url"] or "").hostname in ai.LOCAL_HOSTS:
        where = "stays on this computer"
    else:
        where = f"is sent to {ai._host(cfg['base_url']) or 'the AI service'}"
    more = (", and from the downloaded files of this course that look like a course PM" if files else "")
    return (f"Finding which tasks are required {where}: the course's name, its task names (with kind, the teacher's "
            f"group, points or pass/fail), and the sentences about requirements from its syllabus and pages that "
            f"look like a course PM{more}. Your Canvas token and grades are never sent.")


# ---------- running it ----------
class Classifier:
    def __init__(self, cache, files=None):
        self.cache = cache
        self.files = files
        self._busy = threading.Lock()
        self.running = {}  # course id: started_at

    def _inputs(self, course_id):
        course = next((c for c in self.cache.courses() if c["id"] == course_id), None)
        if not course:
            raise Error("This course isn't in the app. Sync, then try again.")
        srcs = sources(self.cache, course_id, self.files.local_path if self.files else None)
        tasks = self.cache.tasks(course_id)
        if not tasks:
            raise Error("This course has no tasks.")
        if not srcs:
            raise Error("This course's syllabus and pages don't say anything about what's required, so there's "
                        "nothing for the AI to go by. If you've downloaded the course PM, let the AI read files "
                        "you've downloaded, then try again.")
        prompt, tids = build_prompt(course["name"], srcs, tasks)
        return prompt, tids, srcs

    def preview(self, course_id):
        if course_id not in ai_files.opted_in():
            raise Error("The AI isn't set to work on this course.")
        prompt, _, _ = self._inputs(course_id)
        return {"system": SYSTEM, "prompts": [prompt], "note": privacy_note(ai_files.reads_files(course_id)),
                "agreed": agreed(course_id)}

    def run(self, course_id, fresh=False):
        if course_id not in ai_files.opted_in():  # the one place every run passes: no opt-in, no AI
            raise Error("The AI isn't set to work on this course.")
        cfg = ai.load_config()
        if not self._busy.acquire(timeout=1):
            raise ai.AIError("The AI is already working out which tasks are required. Wait for it to finish.")
        start = time.time()
        try:
            self.running[course_id] = start
            prompt, tids, srcs = self._inputs(course_id)
            key = hashlib.sha256(json.dumps(["obligation", cfg["base_url"], cfg["model"], SYSTEM, prompt])
                                 .encode("utf-8")).hexdigest()
            saved = None if fresh else self.cache.ai_answer(key, ANSWER_TTL)
            if saved:
                found, model, cached = [tuple(x) for x in saved["found"]], saved["model"], True
            else:
                text, model = ai.client().chat(SYSTEM, prompt, 4000)
                found, cached = parse(text, tids, prompt.split("\n\nTasks:\n")[0]), False
                self.cache.save_ai_answer(key, {"found": found, "model": model})
        finally:
            self.running.pop(course_id, None)
            self._busy.release()
        known = {t["id"] for t in self.cache.tasks(course_id)}
        found = [x for x in found if x[0] in known]
        self.cache.save_ai_obligation(course_id, found, model, ", ".join(n for n, _ in srcs))
        info = {"at": time.time(), "model": model, "seconds": round(time.time() - start, 1), "cached": cached,
                "tasks": len(found), "sources": [n for n, _ in srcs]}
        self.cache.set_state(f"ai_obligation:{course_id}", info)
        return info


def status(cache, course_id, classifier=None):
    on = course_id in ai_files.opted_in()
    started = classifier.running.get(course_id) if classifier else None
    return {"last_run": cache.get_state(f"ai_obligation:{course_id}") if on else None,
            "running": {"seconds": round(time.time() - started)} if started else None}


# ---------- HTTP handlers (registered by app.py) ----------
def _classifier(app):
    if not hasattr(app, "_classifier"):
        app._classifier = Classifier(app.cache, getattr(app, "files", None))
    return app._classifier


def api_status(app, query, body=None):
    course_id = _int(query, "id")
    if course_id is None:
        return HTTPStatus.BAD_REQUEST, {"error": "need id"}
    return HTTPStatus.OK, status(app.cache, course_id, _classifier(app))


def api_preview(app, query, body=None):
    try:
        return HTTPStatus.OK, _classifier(app).preview(_int(query, "id") or -1)
    except Error as e:
        return HTTPStatus.CONFLICT, {"error": str(e)}


def api_run(app, query, body=None):
    body = body or {}
    course_id = body.get("course_id")
    if not isinstance(course_id, int):
        return HTTPStatus.BAD_REQUEST, {"error": "need course_id"}
    if course_id not in ai_files.opted_in():
        return HTTPStatus.CONFLICT, {"error": "The AI isn't set to work on this course."}
    if not ai.public_settings()["ready"]:
        return HTTPStatus.CONFLICT, {"error": "Set up an AI provider in Settings first."}
    if not agreed(course_id):
        if body.get("agree") is not True:
            return HTTPStatus.CONFLICT, {"needs_agreement": True, "note": privacy_note(ai_files.reads_files(course_id))}
        agree(course_id)
    try:
        info = _classifier(app).run(course_id, fresh=body.get("fresh") is True)
    except Error as e:
        return HTTPStatus.CONFLICT, {"error": str(e)}
    except ai.AIError as e:
        return HTTPStatus.BAD_GATEWAY, {"error": str(e)}
    return HTTPStatus.OK, {**status(app.cache, course_id), "run": info}


GET = {"/api/ai/obligation": api_status, "/api/ai/obligation/preview": api_preview}
POST = {"/api/ai/obligation/run": api_run}
