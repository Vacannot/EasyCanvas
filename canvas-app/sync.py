"""Sync: fetch the structure of your courses from Canvas into the local cache.

Runs once when the app starts and whenever you press Sync. Courses are fetched a few at a time; one course
failing (closed to students, network hiccup) keeps its earlier rows and doesn't stop the others.

Each course's tasks, modules (with their items), pages, files and announcements are stored together in one
transaction. Finished courses don't change, so they are fetched only the first time (and again when a new
version of the app syncs more than before: see SYNC_VERSION).

Teachers can close parts of a course to students (the Files area, often). Canvas then answers 403 or 404;
that part is left empty and the course page says why. Any other error fails the whole course, which keeps
its earlier rows.
"""
import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

from html.parser import HTMLParser

from settings import CanvasError, SetupError, SignInError

log = logging.getLogger("canvas-app.sync")

WORKERS = 3  # parallel course fetches: fast, but polite to Canvas's rate limit

# Raise this when a sync starts fetching more of each course, so finished courses get fetched once more.
# 1: tasks. 2: modules, pages, files, announcements.
SYNC_VERSION = 2

EXCERPT_CHARS = 300  # announcement preview, as plain text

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


def module_rows(course_id, modules):
    mods, items = [], []
    for m in modules:
        mods.append({
            "id": m["id"], "course_id": course_id, "name": m.get("name") or "Module",
            "position": m.get("position"), "unlock_at": m.get("unlock_at"),
            "state": m.get("state"),  # your progress: locked, unlocked, started, completed (if tracked)
        })
        for it in m.get("items") or []:
            details = it.get("content_details") or {}
            items.append({
                "id": it["id"], "course_id": course_id, "module_id": m["id"],
                "position": it.get("position"), "indent": it.get("indent") or 0,
                "title": it.get("title") or "", "type": it.get("type") or "",
                "content_id": it.get("content_id"), "page_url": it.get("page_url"),
                "html_url": it.get("html_url"), "external_url": it.get("external_url"),
                "due_at": details.get("due_at"), "points": details.get("points_possible"),
                "locked": int(bool(details.get("locked_for_user"))),
            })
    return mods, items


def page_row(course_id, p):
    return {
        "course_id": course_id, "url": p["url"], "page_id": p.get("page_id"),
        "title": p.get("title") or p["url"], "updated_at": p.get("updated_at"),
        "front_page": int(bool(p.get("front_page"))), "html_url": p.get("html_url"),
        "locked": int(bool(p.get("locked_for_user"))),
    }


def file_row(course_id, f, folders):
    # The file's download url is left out: the app fetches files only when you ask (later).
    return {
        "id": f["id"], "course_id": course_id, "folder_id": f.get("folder_id"),
        "folder": folders.get(f.get("folder_id"), ""),
        "name": f.get("display_name") or f.get("filename") or f"File {f['id']}",
        "size": f.get("size"), "content_type": f.get("content-type") or f.get("content_type"),
        "created_at": f.get("created_at"), "updated_at": f.get("updated_at"),
        "modified_at": f.get("modified_at"),
        "locked": int(bool(f.get("locked_for_user") or f.get("locked") or f.get("hidden_for_user"))),
    }


def announcement_row(course_id, a):
    text = html_text(a.get("message"))
    if len(text) > EXCERPT_CHARS:
        text = text[:EXCERPT_CHARS].rstrip() + "…"
    author = a.get("author") or {}
    return {
        "id": a["id"], "course_id": course_id, "title": a.get("title") or "Untitled",
        "posted_at": a.get("posted_at") or a.get("delayed_post_at") or a.get("created_at"),
        "author": author.get("display_name") or a.get("user_name"),
        "excerpt": text, "message": a.get("message") or "", "html_url": a.get("html_url"),
    }


class _Text(HTMLParser):
    """Plain text of Canvas HTML: block tags become spaces, inline tags (<b>, <a>) don't; scripts and styles
    are dropped."""
    BLOCK = {"p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "td", "th", "table",
             "blockquote", "pre", "hr", "section", "article", "img"}
    SKIP = {"script", "style"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.skipping = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skipping += 1
        elif tag in self.BLOCK:
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self.skipping = max(0, self.skipping - 1)
        elif tag in self.BLOCK:
            self.parts.append(" ")

    def handle_data(self, data):
        if not self.skipping:
            self.parts.append(data)


def html_text(html):
    parser = _Text()
    parser.feed(html or "")
    parser.close()
    return " ".join("".join(parser.parts).split())


class Closed(Exception):
    """Canvas won't show this part of the course to students (403/404)."""


def _area(api, path, params=None):
    try:
        return api.get_all(path, params)
    except CanvasError as e:
        if e.status in (403, 404):
            raise Closed(e.status) from e
        raise


def fetch_course(api, course_id):
    """Everything the app keeps about one course, plus notes on the parts that are closed to students."""
    out = {"notes": []}

    def closed(area, e):
        out["notes"].append(f"{area} closed to students in Canvas ({e}).")

    out["tasks"] = fetch_tasks(api, course_id)

    try:
        modules = _area(api, f"courses/{course_id}/modules", {"include[]": ["items", "content_details"]})
        for m in modules:  # big modules come without their items: fetch those separately
            if m.get("items") is None or len(m["items"]) < (m.get("items_count") or 0):
                m["items"] = _area(api, f"courses/{course_id}/modules/{m['id']}/items",
                                   {"include[]": ["content_details"]})
    except Closed as e:
        closed("Modules", e)
        modules = []
    out["modules"], out["module_items"] = module_rows(course_id, modules)

    items = out["module_items"]

    # Pages: the Pages list, plus pages linked from modules (many courses hide the list but use modules)
    try:
        pages = _area(api, f"courses/{course_id}/pages", {"sort": "title"})
    except Closed:
        out["notes"].append("The Pages list is hidden in this course; pages linked from modules are shown.")
        pages = []
    out["pages"] = [page_row(course_id, p) for p in pages if p.get("url")]
    have = {p["url"] for p in out["pages"]}
    for it in items:
        if it["type"] == "Page" and it["page_url"] and it["page_url"] not in have:
            have.add(it["page_url"])
            out["pages"].append(page_row(course_id, {"url": it["page_url"], "title": it["title"],
                                                     "html_url": it["html_url"], "locked_for_user": it["locked"]}))

    # Files: the Files area, plus files linked from modules. When the Files area is closed, Canvas still
    # answers for each linked file on its own, so those are fetched one by one.
    folders = {}
    try:
        for f in _area(api, f"courses/{course_id}/folders"):
            folders[f["id"]] = "/".join((f.get("full_name") or "").split("/")[1:])  # drop "course files"
    except Closed:
        pass  # files are still listed, just without folder names
    try:
        files = _area(api, f"courses/{course_id}/files", {"sort": "name"})
    except Closed:
        out["notes"].append("The Files area is closed in this course; files linked from modules are shown.")
        files = []
    out["files"] = [file_row(course_id, f, folders) for f in files]
    have = {f["id"] for f in out["files"]}
    for it in items:
        fid = it["content_id"]
        if it["type"] != "File" or not fid or fid in have:
            continue
        have.add(fid)
        try:
            meta = api.get(f"courses/{course_id}/files/{fid}")
        except CanvasError as e:
            if e.status not in (401, 403, 404):
                raise
            meta = {"id": fid, "display_name": it["title"], "locked_for_user": True}  # hidden or removed
        out["files"].append(file_row(course_id, meta, folders))

    try:
        anns = _area(api, f"courses/{course_id}/discussion_topics", {"only_announcements": "true"})
    except Closed as e:
        closed("Announcements", e)
        anns = []
    out["announcements"] = [announcement_row(course_id, a) for a in anns]
    return out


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
            todo = [c["id"] for c in courses if not (c["finished"] and synced[c["id"]]["synced_at"]
                                                     and (synced[c["id"]]["sync_version"] or 0) >= SYNC_VERSION)]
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
            self.cache.replace_course_data(course_id, fetch_course(self.make_api(), course_id), SYNC_VERSION)
        except SignInError:
            raise
        except Exception as e:
            log.warning("course %s: %s", course_id, e)
            self.cache.course_failed(course_id, str(e))
            with self._lock:
                self._status["failed"] += 1
        with self._lock:
            self._status["done"] += 1
