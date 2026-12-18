"""Sync: fetch the structure of your courses from Canvas into the local cache.

Runs once when the app starts and whenever you press Sync. Courses are fetched a few at a time; one course
failing (closed to students, network hiccup) keeps its earlier rows and doesn't stop the others.

Finished (concluded) courses don't change, so their tasks are fetched only the first time.
"""
import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

from settings import CanvasError, SetupError, SignInError

log = logging.getLogger("canvas-app.sync")

WORKERS = 3  # parallel course fetches: fast, but polite to Canvas's rate limit

# Canvas submission types that mean "not something you're graded on"
_NOT_A_TASK = {"not_graded", "wiki_page"}
# graded, but not handed in through Canvas (on paper, in class)
_NOT_IN_CANVAS = {"on_paper", "none"}


# A course counts as finished when its term started longer ago than this. Some schools (Chalmers) keep old
# enrollments active and set term end dates years after the term, so Canvas alone never calls them finished.
FINISHED_AFTER = timedelta(days=365)


def _when(text):
    """A Canvas date ("2026-10-19T00:00:00Z", or just "2026-10-19") as a UTC datetime, or None."""
    if not text:
        return None
    try:
        d = datetime.fromisoformat(text[:19]) if "T" in text else datetime.fromisoformat(text[:10])
    except ValueError:
        return None
    return d.replace(tzinfo=timezone.utc) if d.tzinfo is None else d


def is_finished(c, now=None):
    """Canvas says the course is concluded, its own end date has passed, or its term began over a year ago."""
    now = now or datetime.now(timezone.utc)
    if c.get("workflow_state") == "completed" or c.get("concluded"):
        return True
    end = _when(c.get("end_at"))
    if end and end < now:
        return True
    term = c.get("term") or {}
    start = _when(term.get("start_at")) or _when(c.get("start_at"))
    return bool(start and now - start > FINISHED_AFTER)


# ---------- turning Canvas data into rows ----------
def course_row(c, finished):
    term = c.get("term") or {}
    return {
        "id": c["id"],
        "name": c.get("name") or f"Course {c['id']}",
        "code": c.get("course_code"),
        "term": term.get("name"),
        "term_start": term.get("start_at") or c.get("start_at"),
        "finished": int(finished),
        "html_url": c.get("html_url"),
        "raw": json.dumps(c),
    }


def is_task(a):
    """A task is something you hand in or are graded on."""
    types = set(a.get("submission_types") or [])
    if types & _NOT_A_TASK or a.get("grading_type") == "not_graded":
        return False
    return a.get("published", True)


def kind(a):
    types = set(a.get("submission_types") or [])
    if a.get("is_quiz_lti_assignment") or a.get("quiz_id") or "online_quiz" in types:
        return "quiz"
    if "discussion_topic" in types or (a.get("discussion_topic") or {}).get("id"):
        return "discussion"
    if "external_tool" in types:
        return "external"
    return "assignment"


def status(a):
    """Your status on a task: excused, graded, submitted, missing, offline (graded, but not handed in through
    Canvas) or todo."""
    sub = a.get("submission") or {}
    state = sub.get("workflow_state")
    if sub.get("excused"):
        return "excused"
    if sub.get("grade") is not None or sub.get("score") is not None or state == "graded":
        return "graded"
    if sub.get("submitted_at") or state in ("submitted", "pending_review"):
        return "submitted"
    if sub.get("missing"):
        return "missing"
    if set(a.get("submission_types") or []) & _NOT_IN_CANVAS:
        return "offline"
    return "todo"


def task_row(course_id, a, position):
    sub = a.get("submission") or {}
    return {
        "id": a["id"],
        "course_id": course_id,
        "name": a.get("name") or "Untitled",
        "kind": kind(a),
        "due_at": a.get("due_at"),
        "unlock_at": a.get("unlock_at"),
        "lock_at": a.get("lock_at"),
        "points": a.get("points_possible"),
        "hand_in": json.dumps(a.get("submission_types") or []),
        "status": status(a),
        "late": int(bool(sub.get("late"))),
        "score": sub.get("score"),
        "grade": sub.get("grade"),
        "submitted_at": sub.get("submitted_at"),
        "locked": int(bool(a.get("locked_for_user"))),
        "quiz_id": a.get("quiz_id"),
        "discussion_id": (a.get("discussion_topic") or {}).get("id"),
        "html_url": a.get("html_url"),
        "position": position,
        "raw": json.dumps(a),
    }


# ---------- fetching ----------
def fetch_courses(api):
    """Your current courses, then the finished ones; courses whose dates hide them from you are left out."""
    current = [c for c in api.get_all("courses", {"include[]": ["term"]}) if c.get("name")]
    seen = {c["id"] for c in current}
    try:
        finished = api.get_all("courses", {"include[]": ["term"], "enrollment_state": "completed"})
    except CanvasError as e:
        log.warning("could not list finished courses: %s", e)
        finished = []
    finished = [c for c in finished if c.get("name") and c["id"] not in seen]
    return [course_row(c, is_finished(c)) for c in current] + [course_row(c, True) for c in finished]


def fetch_tasks(api, course_id):
    assignments = api.get_all(f"courses/{course_id}/assignments",
                              {"include[]": ["submission"], "order_by": "position"})
    return [task_row(course_id, a, i) for i, a in enumerate(assignments) if is_task(a)]


class Syncer:
    """Runs one sync at a time in the background and reports how far it got."""

    def __init__(self, cache, make_api):
        self.cache = cache
        self.make_api = make_api  # () -> Canvas client; a new one per worker thread
        self._lock = threading.Lock()
        self._status = {"running": False, "done": 0, "total": 0, "error": None, "failed": 0,
                        "started_at": None, "finished_at": cache.get_state("last_sync")}

    def status(self):
        with self._lock:
            return dict(self._status)

    def _set(self, **changes):
        with self._lock:
            self._status.update(changes)

    def start(self):
        """Start a sync in the background. Returns False if one is already running."""
        with self._lock:
            if self._status["running"]:
                return False
            self._status.update(running=True, done=0, total=0, error=None, failed=0, started_at=time.time())
        threading.Thread(target=self.run, name="sync", daemon=True).start()
        return True

    def run(self):
        """The sync itself (start() runs it on a thread; tests call it directly)."""
        with self._lock:
            self._status.update(running=True, started_at=self._status["started_at"] or time.time())
        try:
            api = self.make_api()
            courses = fetch_courses(api)
            self.cache.replace_courses(courses)
            synced = {c["id"]: c for c in self.cache.courses()}
            todo = [c["id"] for c in courses if not (c["finished"] and synced[c["id"]]["synced_at"])]
            self._set(total=len(todo))
            with ThreadPoolExecutor(WORKERS) as pool:
                for _ in pool.map(self._sync_course, todo):
                    pass
            finished_at = time.time()
            self.cache.set_state("last_sync", finished_at)
            self._set(finished_at=finished_at)
        except SignInError:
            self._set(error="Canvas did not accept your token: it has probably expired. Make a new one in "
                            "Canvas (Account > Settings > New access token) and save it again.")
        except SetupError as e:
            self._set(error=str(e))
        except CanvasError as e:
            self._set(error=f"Canvas returned an error: {e}")
        except Exception as e:  # keep the app running; say what went wrong
            log.exception("sync failed")
            self._set(error=f"Sync failed unexpectedly ({type(e).__name__}: {e})")
        finally:
            self._set(running=False)

    def _sync_course(self, course_id):
        try:
            self.cache.replace_tasks(course_id, fetch_tasks(self.make_api(), course_id))
        except SignInError:
            raise
        except Exception as e:
            log.warning("course %s: %s", course_id, e)
            self.cache.course_failed(course_id, str(e))
            with self._lock:
                self._status["failed"] += 1
        with self._lock:
            self._status["done"] += 1
