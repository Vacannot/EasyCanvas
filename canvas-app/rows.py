"""Turning Canvas's answers into the cache's rows: what a task is, its kind and status, which courses
are finished, and one function per kind of row. No requests here (sync.py does those)."""
import json
from datetime import datetime, timedelta, timezone

import content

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
