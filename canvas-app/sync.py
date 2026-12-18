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
from urllib.parse import quote

import content
from settings import CanvasError, NoTokenError, SetupError, SignInError

log = logging.getLogger("canvas-app.sync")

WORKERS = 3  # parallel course fetches: fast, but polite to Canvas's rate limit
ITEM_WORKERS = 4  # inside one course: files and pages fetched at the same time
LIST_WORKERS = 4  # inside one course: its lists (tasks, modules, pages, files …) fetched at the same time

# Raise this when a sync starts fetching more of each course, so finished courses get fetched once more.
# 1: tasks. 2: modules, pages, files, announcements. 3: page text, links, your submissions.
# 4: syllabus, quizzes, discussions. 5: groups.
SYNC_VERSION = 5

# Pages known only from modules have no "last changed" date until they're fetched, so their text is fetched
# again when it's older than this (pages from the Pages list are fetched only when they change).
PAGE_REFRESH = timedelta(hours=12)

# Module-linked files are asked about one by one (the Files area is usually closed), which is most of a sync.
# A file the cache already knows is asked about again only after this long, or on every sync if you've
# downloaded it (so "updated in Canvas" is always right). New files are always asked about.
FILE_REFRESH = timedelta(days=3)

# Your results for each quiz are one request per quiz; they're asked for again after this long.
QUIZ_REFRESH = timedelta(hours=12)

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
def course_total(c):
    """Your course total as Canvas works it out (graded tasks only), or None. "hidden" when the course
    doesn't show students their total."""
    if c.get("hide_final_grades"):
        return {"total_score": None, "total_grade": None, "total_hidden": 1}
    mine = [e for e in c.get("enrollments") or [] if e.get("type") == "student"]
    e = mine[0] if mine else {}
    return {"total_score": e.get("computed_current_score"), "total_grade": e.get("computed_current_grade"),
            "total_hidden": 0}


def course_row(c, finished, base_url=""):
    term = c.get("term") or {}
    return {**course_total(c),
        "id": c["id"],
        "name": c.get("name") or f"Course {c['id']}",
        "code": c.get("course_code"),
        "term": term.get("name"),
        "term_start": term.get("start_at") or c.get("start_at"),
        "finished": int(finished),
        # the course list doesn't include the course's address
        "html_url": c.get("html_url") or (f"{base_url}/courses/{c['id']}" if base_url else None),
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


def status(a, now=None):
    """Your status on a task: excused, graded, submitted, missing, offline (graded, but not handed in through
    Canvas), closed (an external tool, such as Möbius, that's locked and past due: Canvas never learns
    whether you did it) or todo."""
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
    due = _when(a.get("due_at"))
    if kind(a) == "external" and a.get("locked_for_user") and due and due < (now or datetime.now(timezone.utc)):
        return "closed"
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
def fetch_courses(api, base_url=""):
    """Your current courses, then the finished ones; courses whose dates hide them from you are left out."""
    current = [c for c in api.get_all("courses", {"include[]": ["term", "total_scores"]}) if c.get("name")]
    seen = {c["id"] for c in current}
    try:
        finished = api.get_all("courses", {"include[]": ["term", "total_scores"], "enrollment_state": "completed"})
    except CanvasError as e:
        log.warning("could not list finished courses: %s", e)
        finished = []
    finished = [c for c in finished if c.get("name") and c["id"] not in seen]
    return ([course_row(c, is_finished(c), base_url) for c in current]
            + [course_row(c, True, base_url) for c in finished])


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
        "body": None, "fetched_at": None,
    }


def submission_row(course_id, s):
    return {"assignment_id": s["assignment_id"], "course_id": course_id, "raw": json.dumps(s)}


def link_rows(course_id, from_type, from_id, body, base_url):
    rows = []
    for info in content.links(body, base_url):
        if info["kind"] == "url":
            to_id = info["url"]
        elif info["kind"] == "page":
            to_id = info["url"]
        else:
            to_id = str(info["id"])
        rows.append({"course_id": course_id, "from_type": from_type, "from_id": str(from_id),
                     "to_type": info["kind"], "to_id": to_id, "as_image": int(info["as"] == "image")})
    return rows


def file_row(course_id, f, folders, fetched_at=None):
    # The file's download url is left out: it carries a key, and a fresh one is asked for at each download.
    return {
        "id": f["id"], "course_id": course_id, "folder_id": f.get("folder_id"),
        "folder": folders.get(f.get("folder_id"), ""),
        "name": f.get("display_name") or f.get("filename") or f"File {f['id']}",
        "size": f.get("size"), "content_type": f.get("content-type") or f.get("content_type"),
        "created_at": f.get("created_at"), "updated_at": f.get("updated_at"),
        "modified_at": f.get("modified_at"),
        "locked": int(bool(f.get("locked_for_user") or f.get("locked") or f.get("hidden_for_user"))),
        "fetched_at": fetched_at,
    }


FILE_COLUMNS = list(file_row(0, {"id": 0}, {}))


def quiz_row(course_id, q, position):
    return {
        "id": q["id"], "course_id": course_id, "title": q.get("title") or "Untitled quiz",
        "quiz_type": q.get("quiz_type"), "description": q.get("description") or "",
        "due_at": q.get("due_at"), "unlock_at": q.get("unlock_at"), "lock_at": q.get("lock_at"),
        "time_limit": q.get("time_limit"), "allowed_attempts": q.get("allowed_attempts"),
        "question_count": q.get("question_count"), "points": q.get("points_possible"),
        "assignment_id": q.get("assignment_id"), "locked": int(bool(q.get("locked_for_user"))),
        "html_url": q.get("html_url"), "position": position, "results": "[]", "results_at": None,
    }


# Groups anyone in the course may join themselves (the others are set up by teachers)
JOINABLE = ("parent_context_auto_join", "parent_context_request")


def group_rows(course_id, course_groups, my_groups, members):
    """The course's groups, yours marked, with the members of yours. course_groups: Canvas's list for the
    course (None if hidden); my_groups: users/self/groups; members: {group id: [names]}."""
    mine = {g["id"]: g for g in my_groups or [] if g.get("course_id") == course_id}
    groups = {g["id"]: g for g in course_groups or []}
    groups.update({gid: g for gid, g in mine.items() if gid not in groups})
    rows = []
    for g in groups.values():
        full = g.get("max_membership") and (g.get("members_count") or 0) >= g["max_membership"]
        rows.append({
            "id": g["id"], "course_id": course_id, "name": g.get("name") or f"Group {g['id']}",
            "members_count": g.get("members_count") or 0, "max_membership": g.get("max_membership"),
            "join_level": g.get("join_level"), "category_id": g.get("group_category_id"),
            "mine": int(g["id"] in mine),
            "joinable": int(g["id"] not in mine and g.get("join_level") in JOINABLE and not full),
            "members": json.dumps(members.get(g["id"]) or []),
        })
    return rows


def fetch_groups(get_many, course_id, course_groups, my_groups):
    """group_rows, with the members of your groups fetched (a few requests)."""
    mine = [g["id"] for g in my_groups or [] if g.get("course_id") == course_id]
    results = get_many([f"groups/{gid}/users" for gid in mine])
    members = {gid: sorted(u.get("name") or "" for u in r) for gid, r in zip(mine, results)
               if not isinstance(r, CanvasError)}
    return group_rows(course_id, course_groups, my_groups, members)


def discussion_row(course_id, d):
    author = d.get("author") or {}
    return {
        "id": d["id"], "course_id": course_id, "title": d.get("title") or "Untitled discussion",
        "message": d.get("message") or "", "author": author.get("display_name") or d.get("user_name"),
        "posted_at": d.get("posted_at") or d.get("created_at"), "last_reply_at": d.get("last_reply_at"),
        "reply_count": d.get("discussion_subentry_count") or 0, "unread_count": d.get("unread_count") or 0,
        "assignment_id": d.get("assignment_id"), "locked": int(bool(d.get("locked_for_user") or d.get("locked"))),
        "pinned": int(bool(d.get("pinned"))), "html_url": d.get("html_url"),
        "view": None, "view_key": f"{d.get('discussion_subentry_count') or 0}|{d.get('last_reply_at') or ''}",
    }


def announcement_row(course_id, a):
    text = content.text(a.get("message"))
    if len(text) > EXCERPT_CHARS:
        text = text[:EXCERPT_CHARS].rstrip() + "…"
    author = a.get("author") or {}
    return {
        "id": a["id"], "course_id": course_id, "title": a.get("title") or "Untitled",
        "posted_at": a.get("posted_at") or a.get("delayed_post_at") or a.get("created_at"),
        "author": author.get("display_name") or a.get("user_name"),
        "excerpt": text, "message": a.get("message") or "", "html_url": a.get("html_url"),
    }


class Closed(Exception):
    """Canvas won't show this part of the course to students (403/404)."""


def _area(api, path, params=None):
    try:
        return api.get_all(path, params)
    except CanvasError as e:
        if e.status in (403, 404):
            raise Closed(e.status) from e
        raise


def _run_each(api, jobs):
    """Run each job (a function of a Canvas client) one after the other: {name: result, or the error}."""
    out = {}
    for name, job in jobs.items():
        try:
            out[name] = job(api)
        except CanvasError as e:
            out[name] = e
    return out


def _get_each(api, paths, tick=None):
    """api.get for each path, one after the other; an error is returned in place of its result."""
    out = []
    for path in paths:
        try:
            out.append(api.get(path))
        except CanvasError as e:
            out.append(e)
        if tick:
            tick()
    return out


def fetch_course(api, course_id, base_url="", known=None, get_many=None, now=None, progress=None,
                 run_all=None):
    """Everything the app keeps about one course, plus notes on the parts that are closed to students.

    known: what the cache already has ({"pages": {url: {"updated_at", "body", "fetched_at"}}, "files":
    {id: row}, "downloaded": {file ids}}), so page text and file details are fetched only when they may have
    changed. get_many(paths, tick): fetches several single items at once (each
    result, or the CanvasError instead), calling tick() after each; one after the other if not given.
    progress(stage, done, total): told how far it got, for the page ("files 12/40"). run_all(jobs): runs
    {name: function of a Canvas client} at the same time, returning {name: result, or the CanvasError}."""
    known = known or {}
    get_many = get_many or (lambda paths, tick=None: _get_each(api, paths, tick))
    now = now or datetime.now(timezone.utc)
    out = {"notes": []}
    report = progress or (lambda stage, done=0, total=0: None)

    def fetch_each(stage, paths):
        count = [0]

        def tick():
            count[0] += 1
            report(stage, count[0], len(paths))
        report(stage, 0, len(paths))
        return get_many(paths, tick)

    def closed(what, e):
        out["notes"].append(f"{what} closed to students in Canvas ({e}).")

    report("course lists")
    # The course's lists don't depend on each other: ask for them all at once
    def lister(path, params=None):
        return lambda client: client.get_all(path, params)
    lists = (run_all or (lambda jobs: _run_each(api, jobs)))({
        "assignments": lister(f"courses/{course_id}/assignments", {"include[]": ["submission"], "order_by": "position"}),
        "submissions": lister(f"courses/{course_id}/students/submissions",
                              {"student_ids[]": "self", "include[]": ["submission_comments", "rubric_assessment"]}),
        "modules": lister(f"courses/{course_id}/modules", {"include[]": ["items", "content_details"]}),
        "pages": lister(f"courses/{course_id}/pages", {"sort": "title"}),
        "folders": lister(f"courses/{course_id}/folders"),
        "files": lister(f"courses/{course_id}/files", {"sort": "name"}),
        "announcements": lister(f"courses/{course_id}/discussion_topics", {"only_announcements": "true"}),
        "course": lambda client: client.get(f"courses/{course_id}", {"include[]": ["syllabus_body"]}),
        "quizzes": lister(f"courses/{course_id}/quizzes"),
        "discussions": lister(f"courses/{course_id}/discussion_topics", {"order_by": "recent_activity"}),
        "groups": lister(f"courses/{course_id}/groups"),
    })

    def area(name):
        """One of the lists; Closed if Canvas hides it from students."""
        r = lists[name]
        if isinstance(r, CanvasError):
            if r.status in (403, 404):
                raise Closed(r.status) from r
            raise r
        return r

    assignments = lists["assignments"]
    if isinstance(assignments, CanvasError):
        raise assignments  # without its tasks, the course can't be shown: keep the old copy
    out["tasks"] = [task_row(course_id, a, i) for i, a in enumerate(assignments) if is_task(a)]

    try:
        subs = area("submissions")
    except Closed:
        subs = []
    task_ids = {t["id"] for t in out["tasks"]}
    out["submissions"] = [submission_row(course_id, x) for x in subs if x.get("assignment_id") in task_ids]

    try:
        modules = area("modules")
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
        pages = area("pages")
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

    # Page text: kept from the cache unless the page is new or may have changed
    stale = []
    for p in out["pages"]:
        old = (known.get("pages") or {}).get(p["url"])
        if old and old.get("body") is not None:
            listed_unchanged = p["updated_at"] and p["updated_at"] == old.get("updated_at")
            fetched = old.get("fetched_at")
            recent = not p["updated_at"] and fetched and now - datetime.fromtimestamp(fetched, timezone.utc) < PAGE_REFRESH
            if listed_unchanged or recent:
                p.update(body=old["body"], fetched_at=fetched, updated_at=p["updated_at"] or old.get("updated_at"))
                continue
        stale.append(p)
    results = fetch_each("pages", [f"courses/{course_id}/pages/{quote_page(p['url'])}" for p in stale])
    for p, r in zip(stale, results):
        if isinstance(r, CanvasError):
            if r.status not in (401, 403, 404):
                raise r
            p.update(body="", fetched_at=now.timestamp(), locked=1)  # hidden or removed
            continue
        p.update(body=r.get("body") or "", fetched_at=now.timestamp(), updated_at=r.get("updated_at"),
                 title=r.get("title") or p["title"], page_id=r.get("page_id") or p["page_id"],
                 front_page=int(bool(r.get("front_page") or p["front_page"])),
                 locked=int(bool(r.get("locked_for_user"))))

    # Files: the Files area, plus files linked from modules. When the Files area is closed, Canvas still
    # answers for each linked file on its own, so those are fetched one by one.
    folders = {}
    try:
        for f in area("folders"):
            folders[f["id"]] = "/".join((f.get("full_name") or "").split("/")[1:])  # drop "course files"
    except Closed:
        pass  # files are still listed, just without folder names
    try:
        files = area("files")
    except Closed:
        out["notes"].append("The Files area is closed in this course; files linked from modules are shown.")
        files = []
    stamp = now.timestamp()
    out["files"] = [file_row(course_id, f, folders, stamp) for f in files]
    have = {f["id"] for f in out["files"]}
    known_files, downloaded = known.get("files") or {}, known.get("downloaded") or set()
    wanted = []
    for it in items:
        fid = it["content_id"]
        if it["type"] != "File" or not fid or fid in have:
            continue
        have.add(fid)
        old = known_files.get(fid)
        if (old and fid not in downloaded and old.get("fetched_at")
                and now - datetime.fromtimestamp(old["fetched_at"], timezone.utc) < FILE_REFRESH):
            out["files"].append({k: old.get(k) for k in FILE_COLUMNS})  # as the cache has it
            continue
        wanted.append(it)
    results = fetch_each("files", [f"courses/{course_id}/files/{it['content_id']}" for it in wanted])
    for it, meta in zip(wanted, results):
        if isinstance(meta, CanvasError):
            if meta.status not in (401, 403, 404):
                raise meta
            meta = {"id": it["content_id"], "display_name": it["title"], "locked_for_user": True}  # hidden
        out["files"].append(file_row(course_id, meta, folders, stamp))

    try:
        anns = area("announcements")
    except Closed as e:
        closed("Announcements", e)
        anns = []
    out["announcements"] = [announcement_row(course_id, a) for a in anns]

    # Syllabus (most courses have one, some leave it empty)
    info = lists["course"]
    out["course_info"] = [{"course_id": course_id,
                           "syllabus": "" if isinstance(info, CanvasError) else info.get("syllabus_body") or ""}]

    # Quizzes (classic ones: New Quizzes are external tools and only show as tasks), with your results
    try:
        quizzes = area("quizzes")
    except Closed:
        quizzes = []
    known_quizzes = known.get("quizzes") or {}
    out["quizzes"], stale = [], []
    for i, q in enumerate(quizzes):
        row = quiz_row(course_id, q, i)
        old = known_quizzes.get(q["id"])
        if old and old.get("results_at") and now - datetime.fromtimestamp(old["results_at"], timezone.utc) < QUIZ_REFRESH:
            row.update(results=old["results"], results_at=old["results_at"])
        else:
            stale.append(row)
        out["quizzes"].append(row)
    results = fetch_each("quizzes", [f"courses/{course_id}/quizzes/{r['id']}/submissions" for r in stale])
    for row, r in zip(stale, results):
        if isinstance(r, CanvasError):  # locked or closed: no results to show
            row.update(results=(known_quizzes.get(row["id"]) or {}).get("results") or "[]", results_at=now.timestamp())
            continue
        keep = ("attempt", "score", "kept_score", "finished_at", "workflow_state", "time_spent")
        row.update(results=json.dumps([{k: x.get(k) for k in keep} for x in r.get("quiz_submissions") or []]),
                   results_at=now.timestamp())

    # Discussions (not announcements), with their threads; a thread is fetched again only when it changed
    try:
        topics = [d for d in area("discussions") if not d.get("is_announcement")]
    except Closed:
        topics = []
    known_threads = known.get("discussions") or {}
    out["discussions"] = [discussion_row(course_id, d) for d in topics]
    stale = []
    for row in out["discussions"]:
        old = known_threads.get(row["id"])
        if old and old.get("view") is not None and old.get("view_key") == row["view_key"]:
            row["view"] = old["view"]
        else:
            stale.append(row)
    views = fetch_each("discussions", [f"courses/{course_id}/discussion_topics/{r['id']}/view" for r in stale])
    for row, v in zip(stale, views):
        # 403: the course wants you to post before you can read replies
        row["view"] = "" if isinstance(v, CanvasError) else json.dumps(v)

    # Groups: the course's, and yours (known["my_groups"], fetched once per sync for all courses)
    try:
        course_groups = area("groups")
    except Closed:
        course_groups = None
    out["groups"] = fetch_groups(lambda paths: fetch_each("groups", paths), course_id, course_groups,
                                 known.get("my_groups"))

    # What each task description, page and announcement links to (for "material for this task")
    links = []
    for a in assignments:
        if a["id"] in task_ids:
            links += link_rows(course_id, "task", a["id"], a.get("description"), base_url)
    for p in out["pages"]:
        links += link_rows(course_id, "page", p["url"], p["body"], base_url)
    for a in anns:
        links += link_rows(course_id, "announcement", a["id"], a.get("message"), base_url)
    for d in out["discussions"]:
        links += link_rows(course_id, "discussion", d["id"], d["message"], base_url)
    out["links"] = links
    return out


# Which part of a course a Canvas address is about, for error messages
_PARTS = (("students/submissions", "your submissions"), ("assignments", "its tasks"), ("modules", "its modules"),
          ("pages", "its pages"), ("folders", "its files"), ("files", "its files"),
          ("discussion_topics", "its announcements"), ("courses", "your course list"))


def plain_error(e):
    """What went wrong, in words a student can act on (never the address with its details)."""
    if isinstance(e, CanvasError):
        path = getattr(e, "url", "") or ""
        part = next((name for key, name in _PARTS if key in path), "data")
        status = e.status
        if status == "network error":
            return (f"Couldn't fetch {part}: Canvas didn't answer. Check your internet connection and press "
                    "Sync again.")
        if status == 429 or (isinstance(status, int) and status >= 500):
            return f"Couldn't fetch {part}: Canvas had a problem (error {status}). Press Sync again in a while."
        if status in (401, 403):
            return f"Couldn't fetch {part}: Canvas doesn't let you see it (error {status})."
        if status == 404:
            return f"Couldn't fetch {part}: Canvas couldn't find it (error 404). The course may have changed."
        return f"Couldn't fetch {part}: Canvas answered with an error ({status})."
    return (f"Something unexpected went wrong ({type(e).__name__}). Press Sync again; if it keeps happening, "
            "tell whoever gave you the app.")


def quote_page(url):
    return quote(url, safe="")


class Syncer:
    """Runs one sync at a time in the background and reports how far it got."""

    def __init__(self, cache, make_api, base_url=""):
        self.cache = cache
        self.make_api = make_api  # () -> Canvas client; a new one per worker thread
        self.base_url = base_url
        self._local = threading.local()
        self._lock = threading.Lock()
        self._my_groups = []
        self.reset()

    def reset(self):
        """Forget the last sync (after "Forget my data")."""
        self._status = {"running": False, "done": 0, "total": 0, "error": None, "failed": 0, "now": {},
                        "needs_token": None, "started_at": None, "finished_at": self.cache.get_state("last_sync")}

    def status(self):
        with self._lock:
            out = dict(self._status)
            out["now"] = sorted(self._status["now"].values(), key=lambda x: x["course"])  # what's being fetched
            return out

    def _set(self, **changes):
        with self._lock:
            self._status.update(changes)

    def start(self):
        """Start a sync in the background. Returns False if one is already running."""
        with self._lock:
            if self._status["running"]:
                return False
            self._status.update(running=True, done=0, total=0, error=None, failed=0, needs_token=None,
                                started_at=time.time(), now={})
        threading.Thread(target=self.run, name="sync", daemon=True).start()
        return True

    def run(self):
        """The sync itself (start() runs it on a thread; tests call it directly)."""
        with self._lock:
            self._status.update(running=True, started_at=self._status["started_at"] or time.time())
        try:
            api = self.make_api()
            courses = fetch_courses(api, self.base_url)
            try:
                self._my_groups = api.get_all("users/self/groups")
            except CanvasError as e:
                log.warning("could not list your groups: %s", e)
                self._my_groups = []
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
            self._set(error="Canvas no longer accepts your token: it has probably expired. Make a new one and "
                            "paste it on the setup screen.", needs_token="expired")
        except NoTokenError as e:
            self._set(error=str(e), needs_token="missing")
        except SetupError as e:
            self._set(error=str(e))
        except CanvasError as e:
            log.warning("sync: %s", e)
            self._set(error=plain_error(e))
        except Exception as e:  # keep the app running; say what went wrong
            log.exception("sync failed")
            self._set(error=plain_error(e))
        finally:
            self._set(running=False)

    def _api(self):
        """This thread's own Canvas client."""
        if getattr(self._local, "api", None) is None:
            self._local.api = self.make_api()
        return self._local.api

    def _run_all(self, jobs):
        with ThreadPoolExecutor(LIST_WORKERS) as pool:
            futures = {name: pool.submit(self._run_one, job) for name, job in jobs.items()}
            return {name: f.result() for name, f in futures.items()}

    def _run_one(self, job):
        try:
            return job(self._api())
        except CanvasError as e:
            return e

    def _get_one(self, path, tick=None):
        try:
            return self._api().get(path)
        except CanvasError as e:
            return e
        finally:
            if tick:
                tick()

    def _get_many(self, paths, tick=None):
        if len(paths) < 2:
            return [self._get_one(p, tick) for p in paths]
        with ThreadPoolExecutor(ITEM_WORKERS) as pool:
            return list(pool.map(lambda p: self._get_one(p, tick), paths))

    def _sync_course(self, course_id):
        course = self.cache.course_names().get(course_id, str(course_id))

        def progress(stage, done=0, total=0):
            with self._lock:
                self._status["now"][course_id] = {"course": course, "stage": stage, "done": done, "total": total}
        try:
            files, downloaded = self.cache.file_versions(course_id)
            known = {"pages": self.cache.page_versions(course_id), "files": files, "downloaded": downloaded,
                     "quizzes": self.cache.quiz_versions(course_id),
                     "discussions": self.cache.discussion_versions(course_id), "my_groups": self._my_groups}
            data = fetch_course(self._api(), course_id, self.base_url, known, self._get_many,
                                progress=progress, run_all=self._run_all)
            self.cache.replace_course_data(course_id, data, SYNC_VERSION)
        except SignInError:
            raise
        except Exception as e:
            if isinstance(e, CanvasError):
                log.warning("course %s: %s", course_id, e)
            else:
                log.exception("course %s", course_id)
            self.cache.course_failed(course_id, plain_error(e) + " What was fetched before is still shown.")
            with self._lock:
                self._status["failed"] += 1
        with self._lock:
            self._status["done"] += 1
            self._status["now"].pop(course_id, None)
