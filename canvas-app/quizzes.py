"""Taking a classic Canvas quiz in the app: start (or resume) an attempt, save answers, turn it in.

Besides joining and leaving groups (groups.py), this is the only thing the app changes in Canvas (decided with
the user on 2026-12-19). test_app.py checks that `send(` appears only in these two files.

- The attempt's validation_token (Canvas's key for saving answers) stays here, in memory. It never goes to the
  page; after a restart it's asked for again (Canvas returns it with your attempt).
- Quizzes Canvas won't hand to the API, or that need something the app can't do, are refused with a plain
  reason and taken in Canvas instead: one question at a time (Canvas: "Cannot receive one question at a time
  questions in the API"), lockdown browser, access codes, IP filters, file-upload questions.
- Starting an attempt and turning it in each need confirm=True from the page, which asks you first.
- Answers and turning in are for one attempt, by its number. The page may show one that has ended meanwhile (another
  tab, Canvas itself) while a newer one is open, which must not be touched.
"""
import json
import logging
import re
import threading
import time

import content
from settings import CanvasError

log = logging.getLogger("canvas-app.quizzes")

# question types the app can show and answer; others are taken in Canvas
ANSWERABLE = {"multiple_choice_question", "true_false_question", "short_answer_question", "essay_question",
              "fill_in_multiple_blanks_question", "multiple_answers_question", "multiple_dropdowns_question",
              "matching_question", "numerical_question", "calculated_question", "text_only_question"}
MAX_TEXT = 16 * 1024  # Canvas's limit for a text answer
_BLANK = re.compile(r"\[([^\[\]\s]{1,60})\]")


FINISHED = "This attempt is already finished in Canvas: it was turned in, or its time ran out."


class QuizError(Exception):
    """Something the user should be told, in plain words. mark, for the page: "finished" (the attempt is over),
    "refused" (Canvas doesn't take this answer) or "unsure" (nobody knows whether the change went through)."""
    def __init__(self, message, mark=None):
        super().__init__(message)
        self.mark = mark


def _why(e):
    """What went wrong with a quiz, after "Couldn't ...:". (sync.plain_error is about fetching courses.)"""
    if e.status == 429 or (isinstance(e.status, int) and e.status >= 500):
        return f"Canvas had a problem (error {e.status}). Try again in a while."
    if isinstance(e.status, int):
        return f"Canvas answered with an error ({e.status})."
    if e.status == "network error":
        return "Canvas didn't answer. Check your internet connection."
    return "Canvas didn't give a clear answer."


def _unanswered(e):
    """No answer, or one that doesn't tell whether Canvas did it."""
    return not isinstance(e.status, int) or e.status >= 500


def why_not_here(quiz):
    """Why this quiz must be taken in Canvas (from Canvas's quiz object), or None if the app can do it."""
    if quiz.get("locked_for_user"):
        return quiz.get("lock_explanation") and content.text(quiz["lock_explanation"]) or "This quiz is locked."
    if quiz.get("one_question_at_a_time"):
        return "This quiz shows one question at a time, which Canvas only allows on its own site."
    if quiz.get("require_lockdown_browser") or quiz.get("require_lockdown_browser_for_results"):
        return "This quiz needs the lockdown browser."
    if quiz.get("access_code"):
        return "This quiz needs an access code."
    if quiz.get("ip_filter"):
        return "This quiz can only be taken from certain networks."
    if "file_upload_question" in (quiz.get("question_types") or []):
        return "This quiz asks you to upload files."
    unknown = set(quiz.get("question_types") or []) - ANSWERABLE
    if unknown:
        return "This quiz has a kind of question the app can't show yet."
    return None


def _first(reply):
    """The quiz submission in Canvas's {"quiz_submissions": [...]} answer."""
    subs = reply.get("quiz_submissions") if isinstance(reply, dict) else None
    return subs[0] if subs else None


class Quizzes:
    def __init__(self, cache, make_api, clean):
        """clean(html): the app's own cleaning of Canvas HTML (links resolved, pictures through the app)."""
        self.cache, self.make_api, self.clean = cache, make_api, clean
        self._attempts = {}  # quiz id: {"id", "attempt", "token", "course_id"}
        self._lock = threading.Lock()

    # ---------- reading ----------
    def _quiz(self, quiz_id):
        row = self.cache.quiz(quiz_id)
        if not row:
            raise QuizError("This quiz isn't in the app. Sync, then try again.")
        return row

    def _canvas_error(self, e, what):
        log.warning("quiz %s: %s", what, e)
        if e.status == 403:
            return QuizError(f"Canvas didn't let you {what} (error 403). Take the quiz in Canvas instead.")
        if e.status == 401 and "one question at a time" in str(e).lower():
            return QuizError("This quiz shows one question at a time, which Canvas only allows on its own site.")
        return QuizError(f"Couldn't {what}: {_why(e)}")

    def _in_progress(self, api, row):
        """Your unfinished attempt in Canvas, if there is one (also after the app was restarted)."""
        subs = api.get(f"courses/{row['course_id']}/quizzes/{row['id']}/submissions").get("quiz_submissions") or []
        open_ = [s for s in subs if s.get("workflow_state") == "untaken"]
        return open_[-1] if open_ else None

    def _remember(self, row, sub):
        if not sub.get("validation_token"):
            raise QuizError("Canvas didn't hand over the attempt. Take the quiz in Canvas instead.")
        state = {"id": sub["id"], "attempt": sub["attempt"], "token": sub["validation_token"],
                 "course_id": row["course_id"]}
        with self._lock:
            self._attempts[row["id"]] = state
        return state

    def status(self, quiz_id):
        """Can it be taken here, and is an attempt open? Asks Canvas (a quiz's settings can change)."""
        row = self._quiz(quiz_id)
        api = self.make_api()
        try:
            quiz = api.get(f"courses/{row['course_id']}/quizzes/{quiz_id}")
            sub = None if why_not_here(quiz) else self._in_progress(api, row)
        except CanvasError as e:
            raise self._canvas_error(e, "check the quiz") from None
        attempts_used = max([r.get("attempt") or 0 for r in json_list(row.get("results"))] or [0])
        allowed = quiz.get("allowed_attempts")
        return {
            "can_take_here": why_not_here(quiz) is None, "reason": why_not_here(quiz),
            "in_progress": bool(sub), "attempt": sub["attempt"] if sub else None,
            "end_at": sub.get("end_at") if sub else None,
            "attempts_left": None if allowed in (None, -1) else max(allowed - attempts_used, 0),
            "time_limit": quiz.get("time_limit"), "question_count": quiz.get("question_count"),
            "hide_results": quiz.get("hide_results"),
        }

    # ---------- changing (each sent once, never retried) ----------
    def start(self, quiz_id, confirm=False):
        """Starts an attempt, or picks up the one already open. Returns the attempt (see attempt())."""
        row = self._quiz(quiz_id)
        api = self.make_api()
        sub, sending = None, False
        try:
            quiz = api.get(f"courses/{row['course_id']}/quizzes/{quiz_id}")
            reason = why_not_here(quiz)
            if reason:
                raise QuizError(reason + " Take it in Canvas instead.")
            sub = self._in_progress(api, row)
            if not sub:
                if not confirm:
                    raise QuizError("Starting an attempt needs your confirmation.")
                sending = True
                sub = _first(api.send("POST", f"courses/{row['course_id']}/quizzes/{quiz_id}/submissions", {}))
                if not sub:
                    raise QuizError("Canvas didn't start the attempt. Try again, or take the quiz in Canvas.")
        except CanvasError as e:
            # an attempt opened meanwhile (in Canvas, another window), or this one did and only the answer got lost:
            # pick it up
            if sending and (e.status == 409 or _unanswered(e)):
                try:
                    sub = self._in_progress(api, row)
                except CanvasError:
                    sub = None
            if not sub:
                raise self._canvas_error(e, "start the quiz") from None
        self._remember(row, sub)
        return self.attempt(quiz_id)

    def _state(self, quiz_id, attempt=None):
        """The open attempt. With a number: that attempt, or an error if it's over."""
        with self._lock:
            state = self._attempts.get(quiz_id)
        if state and attempt in (None, state["attempt"]):
            return state
        row = self._quiz(quiz_id)
        try:
            sub = self._in_progress(self.make_api(), row)
        except CanvasError as e:
            raise self._canvas_error(e, "find your attempt") from None
        if attempt is not None and (not sub or sub["attempt"] != attempt):
            raise QuizError(FINISHED, "finished")
        if not sub:
            raise QuizError("No attempt is open for this quiz. Start one first.")
        return self._remember(row, sub)

    def _still_open(self, quiz_id, attempt):
        """Is this attempt still open? Asks Canvas, which also gives a new key for it."""
        self.forget(quiz_id)
        try:
            self._state(quiz_id, attempt)
            return True
        except QuizError as e:
            if e.mark == "finished":
                return False
            raise

    def _refused(self, e, quiz_id, attempt, what):
        """The error to tell when Canvas refused (4xx) an answer or a turn-in: the attempt is over, or it's something
        else."""
        error = self._canvas_error(e, what)
        if _unanswered(e) or e.status == 429:
            return error
        try:
            if not self._still_open(quiz_id, attempt):
                return QuizError(FINISHED, "finished")
            error.mark = "refused"
        except QuizError:
            pass  # not known
        return error

    def time_left(self, quiz_id, attempt):
        """The time an open attempt has left in seconds, by Canvas's clock (None: no limit). Always asked for anew."""
        row = self._quiz(quiz_id)
        api = self.make_api()
        try:
            sub = self._in_progress(api, row)
            if not sub or sub["attempt"] != attempt:
                raise QuizError(FINISHED, "finished")
            timing = api.get(f"courses/{row['course_id']}/quizzes/{quiz_id}/submissions/{sub['id']}/time")
        except CanvasError as e:
            raise self._canvas_error(e, "check the time left") from None
        return {"attempt": attempt, "time_left": timing.get("time_left")}

    def attempt(self, quiz_id):
        """The open attempt's questions, your saved answers and the time left (nothing secret)."""
        state = self._state(quiz_id)
        api = self.make_api()
        try:
            items = api.get(f"quiz_submissions/{state['id']}/questions",
                            {"include[]": ["quiz_question"]}).get("quiz_submission_questions") or []
            timing = api.get(f"courses/{state['course_id']}/quizzes/{quiz_id}/submissions/{state['id']}/time")
        except CanvasError as e:
            raise self._canvas_error(e, "load the questions") from None
        return {"quiz_id": quiz_id, "attempt": state["attempt"], "end_at": timing.get("end_at"),
                "time_left": timing.get("time_left"), "questions": [self._question(q) for q in items]}

    def answer(self, quiz_id, attempt, answers):
        """Saves answers in Canvas: [{"id": question id, "answer": ...}], in the shapes Canvas expects."""
        if not isinstance(answers, list) or not answers or len(answers) > 200:
            raise QuizError("Nothing to save.")
        clean = []
        for a in answers:
            if not isinstance(a, dict) or not isinstance(a.get("id"), int):
                raise QuizError("An answer is missing its question.")
            clean.append({"id": a["id"], "answer": _check_answer(a.get("answer"))})
        state = self._state(quiz_id, attempt)
        try:
            self.make_api().send("POST", f"quiz_submissions/{state['id']}/questions", json_body={
                "attempt": state["attempt"], "validation_token": state["token"], "quiz_questions": clean})
        except CanvasError as e:
            raise self._refused(e, quiz_id, attempt, "save your answer") from None
        return {"saved": len(clean), "at": time.time()}

    def turn_in(self, quiz_id, attempt, confirm=False):
        """Hands the attempt in. Returns your score where the quiz shows it."""
        if not confirm:
            raise QuizError("Turning in needs your confirmation.")
        state = self._state(quiz_id, attempt)
        api = self.make_api()
        # Canvas doesn't hand back your answers once an attempt is finished, so keep them now
        try:
            snapshot = [self._question(q) for q in self._raw_questions(api, state["id"])]
        except CanvasError as e:
            log.warning("quiz %s: couldn't keep the answers: %s", quiz_id, e)
            snapshot = None
        path = f"courses/{state['course_id']}/quizzes/{quiz_id}/submissions/{state['id']}/complete"
        sub = {}
        try:
            sub = _first(api.send("POST", path, {"attempt": state["attempt"], "validation_token": state["token"]})) or {}
        except CanvasError as e:
            if not _unanswered(e):
                raise self._refused(e, quiz_id, attempt, "turn in the quiz") from None
            log.warning("quiz %s: no answer to turning in: %s", quiz_id, e)
            try:  # perhaps only the answer got lost: if the attempt is over now, it was turned in
                turned_in = not self._still_open(quiz_id, attempt)
            except QuizError:
                turned_in = False
            if not turned_in:
                raise QuizError("Canvas didn't answer, so it's not known whether the quiz was turned in. Check it in "
                                "Canvas.", "unsure") from None
        finally:
            self.forget(quiz_id)
        # It's turned in: whatever goes wrong from here on must not look as if it wasn't
        try:
            self.refresh_results(quiz_id, api)
            if not sub.get("attempt"):  # Canvas's answer got lost: the results say the same
                results = json_list(self._quiz(quiz_id).get("results"))
                sub = next((r for r in results if r.get("attempt") == attempt), {})
            if snapshot is not None:
                self._save_review(quiz_id, state["attempt"], snapshot, "app", api, state["id"])
        except Exception as e:
            log.warning("quiz %s: turned in, but couldn't update the results (%s)", quiz_id, type(e).__name__)
        return {"attempt": state["attempt"], "score": sub.get("score"), "kept_score": sub.get("kept_score"),
                "points": sub.get("quiz_points_possible"), "workflow_state": sub.get("workflow_state"),
                "result_url": sub.get("result_url")}

    # ---------- looking back at a finished attempt ----------
    def _raw_questions(self, api, submission_id):
        return api.get(f"quiz_submissions/{submission_id}/questions",
                       {"include[]": ["quiz_question"]}).get("quiz_submission_questions") or []

    def _verdicts(self, api, row, attempt, submission_id):
        """{question id: {"correct", "points", "answer"}} from what Canvas tells a student about a finished
        attempt: right/wrong for the latest attempt's questions, and for graded quizzes the submission history
        (every attempt: your answers, right/wrong and points; no question texts)."""
        out = {}
        if submission_id:
            try:
                for q in self._raw_questions(api, submission_id):
                    out[q["id"]] = {"correct": q.get("correct"), "item": q}
            except CanvasError as e:
                log.info("quiz %s: finished questions not shown: %s", row["id"], e)
        if row.get("assignment_id"):
            try:
                sub = api.get(f"courses/{row['course_id']}/assignments/{row['assignment_id']}/submissions/self",
                              {"include[]": ["submission_history"]})
                for h in sub.get("submission_history") or []:
                    if h.get("attempt") == attempt:
                        for d in h.get("submission_data") or []:
                            v = out.setdefault(d.get("question_id"), {})
                            v.update(correct=d.get("correct"), points=d.get("points"), data=d)
            except CanvasError as e:
                log.info("quiz %s: submission history not shown: %s", row["id"], e)
        return out

    def _save_review(self, quiz_id, attempt, questions, source, api, submission_id):
        row = self._quiz(quiz_id)
        verdicts = self._verdicts(api, row, attempt, submission_id)
        for q in questions:
            v = verdicts.get(q["id"]) or {}
            q["correct"], q["earned"] = v.get("correct"), v.get("points")
        review = {"questions": questions, "source": source}
        self.cache.save_quiz_review(quiz_id, attempt, review, time.time())
        return review

    def review(self, quiz_id, attempt):
        """Your answers in a finished attempt, with right/wrong and points where Canvas tells. Attempts taken in
        the app were kept when turned in; others are put together from what Canvas still gives."""
        row = self._quiz(quiz_id)
        kept = self.cache.quiz_review(quiz_id, attempt)
        if kept and kept.get("source") == "app":
            return dict(kept, attempt=attempt)
        api = self.make_api()
        try:
            subs = api.get(f"courses/{row['course_id']}/quizzes/{quiz_id}/submissions").get("quiz_submissions") or []
        except CanvasError as e:
            if kept:
                return dict(kept, attempt=attempt)
            raise self._canvas_error(e, "load the attempt") from None
        latest = max(subs, key=lambda s: s.get("attempt") or 0) if subs else None
        if latest and latest.get("attempt") == attempt and latest.get("workflow_state") == "untaken":
            raise QuizError("This attempt isn't finished yet.")
        submission_id = latest["id"] if latest and latest.get("attempt") == attempt else None
        verdicts = self._verdicts(api, row, attempt, submission_id)
        if not verdicts:
            if kept:
                return dict(kept, attempt=attempt)
            raise QuizError("Canvas doesn't show the answers for this attempt. Look in Canvas instead.")
        questions = []
        for qid, v in verdicts.items():
            q = self._question(v["item"]) if v.get("item") else {
                "id": qid, "type": "", "name": "", "html": "", "points": None, "answerable": False}
            if v.get("data") is not None:
                q["answer"] = _from_submission_data(q, v["data"])
            q["correct"], q["earned"] = v.get("correct"), v.get("points")
            questions.append(q)
        review = {"questions": questions, "source": "canvas"}
        self.cache.save_quiz_review(quiz_id, attempt, review, time.time())
        return dict(review, attempt=attempt)

    def forget(self, quiz_id):
        with self._lock:
            self._attempts.pop(quiz_id, None)

    def refresh_results(self, quiz_id, api=None):
        row = self._quiz(quiz_id)
        api = api or self.make_api()
        try:
            subs = api.get(f"courses/{row['course_id']}/quizzes/{quiz_id}/submissions").get("quiz_submissions") or []
        except CanvasError as e:
            log.warning("quiz %s results: %s", quiz_id, e)
            return
        keep = ("attempt", "score", "kept_score", "finished_at", "workflow_state", "time_spent")
        self.cache.save_quiz_results(quiz_id, [{k: s.get(k) for k in keep} for s in subs], time.time())

    # ---------- questions, for the page ----------
    def _question(self, item):
        q = dict(item.get("quiz_question") or {}, **{k: v for k, v in item.items() if k != "quiz_question"})
        kind = q.get("question_type") or ""
        answers = q.get("answers") or []
        out = {"id": q["id"], "type": kind, "name": q.get("question_name") or "", "points": q.get("points_possible"),
               "html": self.clean(q.get("question_text") or ""), "answer": q.get("answer"),
               "flagged": bool(q.get("flagged")), "answerable": kind in ANSWERABLE and kind != "text_only_question"}

        def label(a):
            html = a.get("html") or ""
            text = a.get("text") or a.get("answer_text") or a.get("left") or a.get("answer_match_left") or ""
            return {"id": a.get("id"), "text": text or content.text(html),
                    "html": self.clean(html) if html and re.search(r"<(img|math|sup|sub|table)", html, re.I) else None}

        if kind in ("multiple_choice_question", "true_false_question", "multiple_answers_question"):
            out["choices"] = [label(a) for a in answers]
        elif kind == "matching_question":
            out["choices"] = [label(a) for a in answers]
            matches = q.get("matches") or [{"match_id": a.get("match_id"), "text": a.get("right") or a.get("answer_match_right")}
                                           for a in answers if a.get("match_id")]
            out["matches"] = [{"id": m.get("match_id"), "text": m.get("text") or ""} for m in matches]
        elif kind in ("fill_in_multiple_blanks_question", "multiple_dropdowns_question"):
            blanks = []
            for a in answers:
                if a.get("blank_id") and a["blank_id"] not in blanks:
                    blanks.append(a["blank_id"])
            for name in _BLANK.findall(q.get("question_text") or ""):
                if name not in blanks:
                    blanks.append(name)
            if kind == "multiple_dropdowns_question":
                out["blanks"] = [{"id": b, "options": [label(a) for a in answers if a.get("blank_id") == b]} for b in blanks]
            else:
                out["blanks"] = [{"id": b} for b in blanks]
        return out


def _from_submission_data(q, d):
    """Your answer from Canvas's submission history, in the same shapes the page uses for taking the quiz."""
    kind = q.get("type")
    if kind in ("multiple_choice_question", "true_false_question"):
        return _num(d.get("answer_id"))
    if kind == "multiple_answers_question":
        return [_num(k[7:]) for k, v in d.items() if k.startswith("answer_") and str(v) == "1"]
    if kind == "fill_in_multiple_blanks_question":
        return {k[len("answer_for_"):]: v for k, v in d.items() if k.startswith("answer_for_")}
    if kind == "multiple_dropdowns_question":
        return {k[len("answer_id_for_"):]: _num(v) for k, v in d.items() if k.startswith("answer_id_for_")}
    if kind == "matching_question":
        return [{"answer_id": _num(k[7:]), "match_id": _num(v)} for k, v in d.items()
                if k.startswith("answer_") and v not in (None, "")]
    if kind in ("short_answer_question", "essay_question", "numerical_question", "calculated_question"):
        return d.get("text") or None
    return None


def _num(x):
    try:
        return int(x)
    except (TypeError, ValueError):
        return x


def json_list(text):
    try:
        value = json.loads(text or "[]")
    except ValueError:
        return []
    return value if isinstance(value, list) else []


def _check_answer(a):
    """Only the shapes Canvas takes (text, a number, ids, {blank: text or id}, [{answer_id, match_id}])."""
    def small(x):
        if isinstance(x, str):
            if len(x.encode("utf-8")) > MAX_TEXT:
                raise QuizError("That answer is too long for Canvas.", "refused")
            return True
        return isinstance(x, (int, float)) and not isinstance(x, bool)
    if a is None or small(a):
        return a
    if isinstance(a, list) and len(a) <= 100:
        if all(isinstance(x, int) and not isinstance(x, bool) for x in a):
            return a
        if all(isinstance(x, dict) and set(x) == {"answer_id", "match_id"} and all(isinstance(v, int) for v in x.values())
               for x in a):
            return a
    if isinstance(a, dict) and len(a) <= 100 and all(isinstance(k, str) and small(v) for k, v in a.items()):
        return a
    raise QuizError("That answer isn't in a form Canvas takes.", "refused")
