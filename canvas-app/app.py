"""Canvas study app: a fast local view of your Canvas courses, in your browser.

    python app.py              start, sync once, and open the page
    python app.py --no-browser start without opening the browser
    python app.py --no-sync    start without syncing (use what's already cached)

The page is only reachable from this computer (127.0.0.1). Your Canvas token stays on this computer and is
only ever sent to Canvas.
"""
import sys

if sys.version_info < (3, 9):
    sys.exit("The Canvas study app needs Python 3.9 or newer. Get it from https://www.python.org/downloads/")

import argparse  # noqa: E402  (after the version check, so old Pythons get a clear message)
import html
import io
import json
import logging
import mimetypes
import os
import re
import threading
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

import ai
import content
import office
import relevance
import settings
from cache import Cache
from files import FileError, Files, view_kind
from groups import GroupError, Groups
from settings import SetupError
from sync import Syncer

log = logging.getLogger("canvas-app")

MAX_BODY = 64 * 1024  # POST bodies are small JSON

# The page may load only its own scripts. Pictures may come from Canvas (equations) and https sites. Canvas
# content is shown in sandboxed frames made from srcdoc, which inherit this policy too.
PAGE_POLICY = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
               "img-src 'self' https: data:; frame-src 'self'; object-src 'none'; base-uri 'none'; "
               "form-action 'none'; frame-ancestors 'self'")


def _int(query, name):
    value = query.get(name, [""])[0]
    return int(value) if value.isdigit() else None


class App:
    def __init__(self, cache, syncer, port, files=None, base_url=None, groups=None):
        self.cache, self.syncer, self.port = cache, syncer, port
        self.files = files
        self.groups = groups
        self.ranker = ai.Ranker(cache)
        self.base_url = base_url or settings.BASE_URL

    # ---------- Canvas HTML ----------
    def resolver(self):
        """Points Canvas links in cleaned HTML at the app's own views (see content.clean)."""
        cache = self.cache
        known_courses = {c["id"] for c in cache.courses()}

        def resolve(info, use):
            kind = info["kind"]
            if kind == "module_item":
                it = cache.module_item(info["id"])
                if not it:
                    return None
                if it["type"] == "File":
                    info = {"kind": "file", "course_id": it["course_id"], "id": it["content_id"]}
                elif it["type"] == "Page":
                    info = {"kind": "page", "course_id": it["course_id"], "url": it["page_url"]}
                elif it["type"] in ("Assignment", "Quiz", "Discussion"):
                    info = {"kind": it["type"].lower(), "course_id": it["course_id"], "id": it["content_id"]}
                else:
                    return None
                kind = info["kind"]
            if kind == "file":
                if use == "image":
                    if info.get("source") and self.files:
                        self.files.remember_source(info["id"], info["source"])
                    course = f"?course={info['course_id']}" if info.get("course_id") else ""
                    return f"/files/{info['id']}/image{course}"
                return f"/#/file/{info['id']}"
            if use == "image":
                return None
            if kind == "page" and info.get("course_id") in known_courses:
                return f"/#/course/{info['course_id']}/page/{quote(info['url'], safe='')}"
            if kind in ("assignment", "quiz", "discussion"):
                task = cache.find_task(kind, info["id"])
                if task:
                    return f"/#/task/{task}"
                if kind == "quiz" and cache.quiz(info["id"]):
                    return f"/#/quiz/{info['id']}"
                if kind == "discussion" and cache.discussion(info["id"]):
                    return f"/#/discussion/{info['id']}"
            return None
        return resolve

    def clean(self, body):
        return content.clean(body, self.base_url, self.resolver())

    # ---------- GET: each returns (status, JSON-able body) ----------
    def api_status(self, query, body=None):
        sync_status = self.syncer.status()
        source = settings.token_source()
        # "missing" from the last sync is out of date once a token is saved; "expired" stays until a new sync
        need = "missing" if source is None else ("expired" if sync_status.get("needs_token") == "expired" else None)
        return HTTPStatus.OK, {"sync": sync_status, "base_url": self.base_url,
                               "setup": {"needed": need, "token_from_env": source == "env",
                                         "address_from_env": bool(os.environ.get("CANVAS_BASE_URL"))}}

    def api_search(self, query, body=None):
        text = query.get("q", [""])[0][:200]
        return HTTPStatus.OK, {"q": text, "results": self.cache.search(text, _int(query, "course_id"))}

    def api_setup(self, query, body=None):
        """Check a pasted token with Canvas and save it. The token is never sent back or logged."""
        body = body or {}
        if settings.token_source() == "env":
            return HTTPStatus.CONFLICT, {"error": "The token comes from the CANVAS_TOKEN environment variable, "
                                                  "so it can't be changed here."}
        address = os.environ.get("CANVAS_BASE_URL") or body.get("base_url") or settings.DEFAULT_BASE_URL
        try:
            name = settings.sign_in(address, body.get("token"))
        except SetupError as e:
            return HTTPStatus.BAD_REQUEST, {"error": str(e)}
        self.base_url = self.syncer.base_url = settings.BASE_URL
        self.syncer.start()
        return HTTPStatus.OK, {"ok": True, "name": name, "base_url": self.base_url}

    def api_forget(self, query, body=None):
        """Remove the saved token and the data folder (the page asks first)."""
        if (body or {}).get("confirm") is not True:
            return HTTPStatus.BAD_REQUEST, {"error": "send confirm: true"}
        if self.syncer.status()["running"]:
            return HTTPStatus.CONFLICT, {"error": "A sync is running. Wait for it to finish, then try again."}
        problems = settings.forget()
        self.cache.__init__(self.cache.path)  # an empty cache, ready for the next sign-in
        self.syncer.reset()
        self.base_url = self.syncer.base_url = settings.BASE_URL
        return HTTPStatus.OK, {"ok": not problems, "problems": problems}

    def api_courses(self, query, body=None):
        return HTTPStatus.OK, {"courses": self.cache.courses()}

    def api_tasks(self, query, body=None):
        course = query.get("course_id", [None])[0]
        if course is not None and not course.isdigit():
            return HTTPStatus.BAD_REQUEST, {"error": "course_id must be a number"}
        return HTTPStatus.OK, {"tasks": self.cache.tasks(int(course) if course else None)}

    def api_material(self, query, body=None):
        course = _int(query, "course_id")
        if course is None:
            return HTTPStatus.BAD_REQUEST, {"error": "course_id must be a number"}
        return HTTPStatus.OK, self.cache.material(course)

    def api_announcements(self, query, body=None):
        limit = query.get("limit", ["50"])[0]
        if not limit.isdigit():
            return HTTPStatus.BAD_REQUEST, {"error": "limit must be a number"}
        since = query.get("since", [None])[0]
        return HTTPStatus.OK, {"announcements": self.cache.announcements(since, min(int(limit), 500))}

    def api_announcement(self, query, body=None):
        ann_id = _int(query, "id")
        with self.cache.connect() as db:
            row = db.execute("SELECT * FROM announcements WHERE id = ?", (ann_id,)).fetchone()
        if not row:
            return HTTPStatus.NOT_FOUND, {"error": "No such announcement."}
        out = {k: row[k] for k in ("id", "course_id", "title", "posted_at", "author", "html_url")}
        out["html"] = self.clean(row["message"])
        return HTTPStatus.OK, out

    def api_page(self, query, body=None):
        course, url = _int(query, "course_id"), query.get("url", [""])[0]
        page = self.cache.page(course, url) if course is not None and url else None
        if not page:
            return HTTPStatus.NOT_FOUND, {"error": "This page isn't in the app. Sync, then try again."}
        out = {k: page[k] for k in ("course_id", "course_name", "url", "title", "updated_at", "html_url")}
        out["locked"] = bool(page["locked"])
        out["fetched"] = page["body"] is not None
        out["html"] = self.clean(page["body"] or "")
        return HTTPStatus.OK, out

    def api_groups(self, query, body=None):
        return HTTPStatus.OK, {"groups": self.cache.groups(_int(query, "course_id"))}

    def api_people(self, query, body=None):
        course = _int(query, "course_id")
        if course is None:
            return HTTPStatus.BAD_REQUEST, {"error": "course_id must be a number"}
        people, fetched_at = self.cache.people(course)
        return HTTPStatus.OK, {"people": people, "fetched_at": fetched_at}

    def api_fetch_people(self, query, body=None):
        course = (body or {}).get("course_id")
        if not isinstance(course, int) or not self.groups:
            return HTTPStatus.BAD_REQUEST, {"error": "course_id must be a number"}
        try:
            count = self.groups.fetch_people(course)
        except GroupError as e:
            return HTTPStatus.CONFLICT, {"error": str(e)}
        return HTTPStatus.OK, {"count": count}

    def api_group(self, query, body=None):
        """Join or leave a group: one of the two changes the app makes in Canvas. The page asks first."""
        body = body or {}
        group_id, act = body.get("group_id"), body.get("action")
        if not isinstance(group_id, int) or act not in ("join", "leave") or body.get("confirm") is not True:
            return HTTPStatus.BAD_REQUEST, {"error": "need group_id, action (join or leave) and confirm: true"}
        if not self.groups:
            return HTTPStatus.BAD_REQUEST, {"error": "groups are not available"}
        try:
            group = self.groups.join(group_id) if act == "join" else self.groups.leave(group_id)
        except GroupError as e:
            return HTTPStatus.CONFLICT, {"error": str(e)}
        return HTTPStatus.OK, {"ok": True, "group": group}

    # ---------- AI ranking (optional) ----------
    def api_ai(self, query, body=None):
        return HTTPStatus.OK, ai.public_settings()

    def api_ai_save(self, query, body=None):
        body = body or {}
        try:
            ai.save_config(body.get("provider"), body.get("base_url"), body.get("model"),
                           key=body.get("key"), forget_key=body.get("forget_key") is True)
        except ai.AIError as e:
            return HTTPStatus.BAD_REQUEST, {"error": str(e)}
        return HTTPStatus.OK, ai.public_settings()

    def api_ai_test(self, query, body=None):
        try:
            model, seconds = ai.test()
        except ai.AIError as e:
            return HTTPStatus.BAD_GATEWAY, {"error": str(e)}
        return HTTPStatus.OK, {"ok": True, "model": model, "seconds": seconds}

    def api_ai_models(self, query, body=None):
        """The models the chosen service offers (OpenRouter's list needs no key)."""
        cfg = ai.load_config()
        provider = query.get("provider", [cfg["provider"]])[0]
        preset = ai.PROVIDERS.get(provider) or {}
        base = query.get("base_url", [None])[0] or (cfg["base_url"] if provider == cfg["provider"] else "") \
            or preset.get("base_url")
        try:
            models = ai.Client(base, "", ai.key_for(base), timeout=30).models()
        except ai.AIError as e:
            return HTTPStatus.BAD_GATEWAY, {"error": str(e)}
        return HTTPStatus.OK, {"models": models[:400]}

    def _ai_candidates(self, task):
        """The rules' candidates for a task, with module names and a line of page text for the AI."""
        graph = self.cache.course_graph(task["course_id"])
        material = relevance.suggest(task, graph, wide=True)
        modules = {m["id"]: m["name"] for m in graph["modules"]}
        where = {}
        for it in graph["items"]:
            key = ("file", it["content_id"]) if it["type"] == "File" else ("page", it["page_url"]) if it["type"] == "Page" else None
            if key and modules.get(it["module_id"]):
                where.setdefault(key, [])
                if modules[it["module_id"]] not in where[key]:
                    where[key].append(modules[it["module_id"]])
        cands = material["all"][:ai.MAX_CANDIDATES]
        bodies = self.cache.page_bodies(task["course_id"], [c["url"] for c in cands if c["type"] == "page"])
        downloads = self.cache.downloads()
        for c in cands:
            key = ("file", c["id"]) if c["type"] == "file" else ("page", c["url"])
            c["modules"] = where.get(key, [])
            if c["type"] == "page":
                text = " ".join(content.text(bodies.get(c["url"], "")).split())
                c["excerpt"] = text[:ai.MAX_EXCERPT] + ("…" if len(text) > ai.MAX_EXCERPT else "")
            else:
                c["downloaded"] = c["id"] in downloads
        return cands

    def api_rank(self, query, body=None):
        """Rank a task's material with the AI the user set up. The rules' lists stay if this fails."""
        body = body or {}
        task = self.cache.task(body.get("task_id") if isinstance(body.get("task_id"), int) else -1)
        if not task:
            return HTTPStatus.NOT_FOUND, {"error": "This task isn't in the app. Sync, then try again."}
        settings_now = ai.public_settings()
        if not settings_now["ready"]:
            return HTTPStatus.CONFLICT, {"error": "Set up AI ranking in Settings first."}
        if not settings_now["agreed"]:
            if body.get("agree") is not True:
                return HTTPStatus.CONFLICT, {"needs_agreement": True, "note": settings_now["note"]}
            ai.agree(settings_now["base_url"])
        raw = json.loads(task["raw"] or "{}")
        try:
            material, info = self.ranker.rank(dict(task), raw.get("description") or "", self._ai_candidates(task),
                                              relevance.MAIN, fresh=body.get("fresh") is True)
        except ai.AIError as e:
            return HTTPStatus.BAD_GATEWAY, {"error": str(e)}
        return HTTPStatus.OK, {"material": material, **info}

    def _downloaded(self, query):
        file_id = _int(query, "id")
        path = self.files.local_path(file_id) if self.files and file_id is not None else None
        return path

    def api_file_render(self, query, body=None):
        """A downloaded Word, PowerPoint or Excel file (or one inside a downloaded zip) as cleaned HTML."""
        path = self._downloaded(query)
        if not path:
            return HTTPStatus.NOT_FOUND, {"error": "This file isn't downloaded."}
        index = _int(query, "entry")
        try:
            if index is None:
                out = office.render(path)
            else:
                name, data = office.zip_read(path, index)
                out = office.render(io.BytesIO(data), name)
        except office.OfficeError as e:
            return HTTPStatus.CONFLICT, {"error": str(e)}
        return HTTPStatus.OK, {"html": self.clean(out)}

    def api_file_zip(self, query, body=None):
        path = self._downloaded(query)
        if not path:
            return HTTPStatus.NOT_FOUND, {"error": "This file isn't downloaded."}
        try:
            entries = office.zip_entries(path)
        except office.OfficeError as e:
            return HTTPStatus.CONFLICT, {"error": str(e)}
        for e in entries:
            e["kind"] = view_kind(e["name"])
        return HTTPStatus.OK, {"entries": entries}

    def api_syllabus(self, query, body=None):
        course = _int(query, "course_id")
        html = self.cache.syllabus(course) if course is not None else None
        return HTTPStatus.OK, {"course_id": course, "html": self.clean(html or "")}

    def quiz_out(self, q):
        keep = ("id", "course_id", "course_name", "title", "quiz_type", "due_at", "unlock_at", "lock_at", "time_limit",
                "allowed_attempts", "question_count", "points", "assignment_id", "html_url")
        out = {k: q.get(k) for k in keep}
        out.update(locked=bool(q["locked"]), results=json.loads(q["results"] or "[]"),
                   description=self.clean(q["description"] or ""))
        return out

    def api_quiz(self, query, body=None):
        q = self.cache.quiz(_int(query, "id") or -1)
        if not q:
            return HTTPStatus.NOT_FOUND, {"error": "This quiz isn't in the app. Sync, then try again."}
        out = self.quiz_out(q)
        out["task_id"] = q["assignment_id"] if q["assignment_id"] and self.cache.task(q["assignment_id"]) else None
        return HTTPStatus.OK, out

    def thread_html(self, view):
        """A discussion thread as one cleaned HTML document: each reply with its author and date."""
        data = json.loads(view) if view else {}
        names = {p.get("id"): p.get("display_name") for p in data.get("participants") or []}

        def entry(e, depth):
            if e.get("deleted"):
                body = '<p class="deleted">(deleted)</p>'
            else:
                body = self.clean(e.get("message") or "")
            who = html.escape(names.get(e.get("user_id")) or "Someone")
            when = html.escape((e.get("created_at") or "")[:16].replace("T", " "))
            replies = "".join(entry(r, depth + 1) for r in e.get("replies") or [])
            return (f'<div class="entry"><p class="who"><b>{who}</b> <span>{when}</span></p>{body}'
                    + (f'<div class="replies">{replies}</div>' if replies else "") + "</div>")
        return "".join(entry(e, 0) for e in data.get("view") or [])

    def api_discussion(self, query, body=None):
        d = self.cache.discussion(_int(query, "id") or -1)
        if not d:
            return HTTPStatus.NOT_FOUND, {"error": "This discussion isn't in the app. Sync, then try again."}
        keep = ("id", "course_id", "course_name", "title", "author", "posted_at", "last_reply_at", "reply_count",
                "unread_count", "assignment_id", "html_url")
        out = {k: d[k] for k in keep}
        out.update(locked=bool(d["locked"]), message=self.clean(d["message"] or ""),
                   thread_hidden=d["view"] == "" and d["reply_count"] > 0,
                   thread=self.thread_html(d["view"]) if d["view"] else "",
                   task_id=d["assignment_id"] if d["assignment_id"] and self.cache.task(d["assignment_id"]) else None)
        return HTTPStatus.OK, out

    def api_task(self, query, body=None):
        task = self.cache.task(_int(query, "id") or -1)
        if not task:
            return HTTPStatus.NOT_FOUND, {"error": "This task isn't in the app. Sync, then try again."}
        raw = json.loads(task["raw"] or "{}")
        sub = json.loads(task["submission_raw"] or "null") or raw.get("submission") or {}
        keep = ("id", "course_id", "course_name", "course_code", "name", "kind", "due_at", "unlock_at", "lock_at",
                "points", "status", "score", "grade", "submitted_at", "html_url", "quiz_id", "discussion_id")
        out = {k: task[k] for k in keep}
        out.update(hand_in=json.loads(task["hand_in"] or "[]"), late=bool(task["late"]), locked=bool(task["locked"]),
                   allowed_attempts=raw.get("allowed_attempts"), grading_type=raw.get("grading_type"),
                   lock_explanation=content.text(raw.get("lock_explanation")) or None,
                   hidden=task["id"] in self.cache.hidden()["tasks"])
        out["description"] = self.clean(raw.get("description") or "")
        out["rubric"] = [{
            "id": c.get("id"), "description": c.get("description") or "", "long_description": c.get("long_description") or "",
            "points": c.get("points"),
            "ratings": [{"id": r.get("id"), "description": r.get("description") or "", "points": r.get("points"),
                         "long_description": r.get("long_description") or ""} for r in c.get("ratings") or []],
        } for c in raw.get("rubric") or []]
        quiz = self.cache.quiz_for_task(task["id"])  # a graded quiz is also a task
        out["quiz"] = self.quiz_out(quiz) if quiz else None
        if task["kind"] == "discussion" and task["discussion_id"] and self.cache.discussion(task["discussion_id"]):
            out["discussion_view"] = task["discussion_id"]
        assessment = sub.get("rubric_assessment") or {}
        out["submission"] = {
            "state": sub.get("workflow_state"), "submitted_at": sub.get("submitted_at"), "late": bool(sub.get("late")),
            "missing": bool(sub.get("missing")), "excused": bool(sub.get("excused")), "attempt": sub.get("attempt"),
            "score": sub.get("score"), "grade": sub.get("grade"), "graded_at": sub.get("graded_at"),
            "type": sub.get("submission_type"), "url": sub.get("url") if sub.get("submission_type") == "online_url" else None,
            "body": self.clean(sub.get("body") or "") if sub.get("body") else None,
            "files": [{"name": a.get("display_name") or a.get("filename"), "size": a.get("size")}
                      for a in sub.get("attachments") or []],
            "comments": [{"author": c.get("author_name"), "created_at": c.get("created_at"), "comment": c.get("comment") or "",
                          "files": [a.get("display_name") or a.get("filename") for a in c.get("attachments") or []]}
                         for c in sub.get("submission_comments") or []],
            "rubric": {cid: {"points": v.get("points"), "rating_id": v.get("rating_id"), "comments": v.get("comments") or ""}
                       for cid, v in assessment.items()},
            "canvas_url": f"{task['html_url']}/submissions/{sub['user_id']}" if task["html_url"] and sub.get("user_id") else None,
        }
        out["material"] = relevance.suggest(task, self.cache.course_graph(task["course_id"]))
        out["ai_ready"] = ai.public_settings()["ready"]
        downloads = self.cache.downloads()
        for c in out["material"]["main"] + out["material"]["maybe"]:
            if c["type"] == "file":
                c["downloaded"] = c["id"] in downloads
        return HTTPStatus.OK, out

    def api_file(self, query, body=None):
        f = self.cache.file(_int(query, "id") or -1)
        if not f:
            return HTTPStatus.NOT_FOUND, {"error": "This file isn't in the app's list."}
        dl = f.get("download")
        local = self.files.local_path(f["id"]) if self.files and dl else None
        keep = ("id", "course_id", "course_name", "name", "folder", "size", "content_type", "created_at",
                "updated_at", "modified_at", "updated")
        out = {k: f.get(k) for k in keep}
        out["locked"] = bool(f.get("locked"))
        out["canvas_url"] = f"{f['course_url']}/files/{f['id']}" if f.get("course_url") else None
        out["download"] = None if not dl else {
            "fetched_at": dl["fetched_at"], "size": dl["size"], "present": bool(local),
            "kind": view_kind(dl["name"]), "old_copies": len(json.loads(dl["old_copies"] or "[]")),
        }
        return HTTPStatus.OK, out

    def api_updated(self, query, body=None):
        return HTTPStatus.OK, {"files": self.cache.updated_files()}

    def api_hidden(self, query, body=None):
        return HTTPStatus.OK, self.cache.hidden()

    # ---------- POST ----------
    def api_sync(self, query, body=None):
        started = self.syncer.start()
        return HTTPStatus.ACCEPTED, {"started": started, "sync": self.syncer.status()}

    def api_download(self, query, body=None):
        file_id = (body or {}).get("file_id")
        if not isinstance(file_id, int) or not self.files:
            return HTTPStatus.BAD_REQUEST, {"error": "file_id must be a number"}
        try:
            self.files.download(file_id)
        except FileError as e:
            return HTTPStatus.CONFLICT, {"error": str(e)}
        except settings.SignInError:
            return HTTPStatus.UNAUTHORIZED, {"error": "Canvas did not accept your token: make a new one and save it."}
        except settings.CanvasError as e:
            return HTTPStatus.BAD_GATEWAY, {"error": f"Canvas returned an error: {e}"}
        return self.api_file({"id": [str(file_id)]})

    def api_reveal(self, query, body=None):
        file_id = (body or {}).get("file_id")
        if not isinstance(file_id, int) or not self.files:
            return HTTPStatus.BAD_REQUEST, {"error": "file_id must be a number"}
        try:
            self.files.reveal(file_id)
        except FileError as e:
            return HTTPStatus.CONFLICT, {"error": str(e)}
        return HTTPStatus.OK, {"ok": True}

    def api_hide(self, query, body=None):
        body = body or {}
        kind, item_id, hide = body.get("kind"), body.get("id"), body.get("hidden", True)
        if kind not in ("task", "course") or not isinstance(item_id, int) or not isinstance(hide, bool):
            return HTTPStatus.BAD_REQUEST, {"error": "need kind (task or course), id and hidden (true or false)"}
        self.cache.set_hidden(kind, item_id, hide)
        return HTTPStatus.OK, self.cache.hidden()

    GET = {"/api/status": api_status, "/api/courses": api_courses, "/api/tasks": api_tasks,
           "/api/material": api_material, "/api/announcements": api_announcements,
           "/api/announcement": api_announcement, "/api/page": api_page, "/api/task": api_task,
           "/api/file": api_file, "/api/updated": api_updated, "/api/hidden": api_hidden,
           "/api/search": api_search, "/api/syllabus": api_syllabus, "/api/quiz": api_quiz,
           "/api/discussion": api_discussion, "/api/groups": api_groups, "/api/people": api_people,
           "/api/file/render": api_file_render, "/api/file/zip": api_file_zip, "/api/ai": api_ai,
           "/api/ai/models": api_ai_models}
    POST = {"/api/sync": api_sync, "/api/download": api_download, "/api/reveal": api_reveal, "/api/hide": api_hide,
            "/api/setup": api_setup, "/api/forget": api_forget, "/api/group": api_group,
            "/api/people/fetch": api_fetch_people, "/api/ai": api_ai_save, "/api/ai/test": api_ai_test,
            "/api/rank": api_rank}


_FILE_ROUTE = re.compile(r"^/files/(\d+)/(view|image|zip/(\d+))$")


def make_handler(app):
    class Handler(BaseHTTPRequestHandler):
        server_version = "canvas-app"

        def log_message(self, fmt, *args):  # quiet: only errors are logged
            pass

        def _send(self, status, body, ctype="application/json; charset=utf-8", headers=None):
            data = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(data)

        def _guard(self, allow_navigation=False):
            """Only this computer's own page may use the app: refuse other Host names (DNS rebinding), and
            requests that other web sites make the browser send (they're marked Sec-Fetch-Site: cross-site)."""
            if self.headers.get("Host", "") not in (f"127.0.0.1:{app.port}", f"localhost:{app.port}"):
                self._send(HTTPStatus.FORBIDDEN, {"error": "wrong host"})
                return False
            site = self.headers.get("Sec-Fetch-Site", "")
            navigating = self.headers.get("Sec-Fetch-Mode", "") == "navigate"
            if site == "cross-site" and not (allow_navigation and navigating):
                self._send(HTTPStatus.FORBIDDEN, {"error": "requests from other sites are refused"})
                return False
            return True

        def _api(self, routes, body=None):
            url = urlparse(self.path)
            handler = routes.get(url.path)
            if handler is None:
                self._send(HTTPStatus.NOT_FOUND, {"error": "not found"})
                return
            try:
                status, out = handler(app, parse_qs(url.query), body)
            except Exception as e:
                log.exception("%s failed", url.path)
                status, out = HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"{type(e).__name__}: {e}"}
            self._send(status, out)

        def do_GET(self):
            path = urlparse(self.path).path
            if path.startswith(("/api/", "/files/")):
                if not self._guard():
                    return
                if path.startswith("/api/"):
                    self._api(app.GET)
                else:
                    self._file(path)
            else:
                if self._guard(allow_navigation=True):
                    self._static(path)

        def do_POST(self):
            if not self._guard():
                return
            # Other web sites can't set custom headers on requests to us, so this stops them from
            # making the app do things (cross-site request forgery).
            if self.headers.get("X-Canvas-App") != "1":
                self._send(HTTPStatus.FORBIDDEN, {"error": "missing X-Canvas-App header"})
                return
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                self._send(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "request too large"})
                return
            body = None
            if length:
                try:
                    body = json.loads(self.rfile.read(length).decode("utf-8"))
                except (ValueError, UnicodeDecodeError):
                    self._send(HTTPStatus.BAD_REQUEST, {"error": "the request body must be JSON"})
                    return
            self._api(app.POST, body)

        def _file(self, path):
            m = _FILE_ROUTE.match(path)
            if not m or not app.files:
                self._send(HTTPStatus.NOT_FOUND, b"Not found", "text/plain; charset=utf-8")
                return
            file_id, what = int(m.group(1)), m.group(2)
            try:
                if what == "image":
                    course = _int(parse_qs(urlparse(self.path).query), "course")
                    found = app.files.picture(file_id, course)
                    if not found:
                        self._send(HTTPStatus.NOT_FOUND, b"No picture", "text/plain; charset=utf-8")
                        return
                    target, ctype = found
                    self._send(HTTPStatus.OK, target.read_bytes(), ctype,
                               {"Content-Security-Policy": "sandbox", "Cache-Control": "private, max-age=86400"})
                    return
                target = app.files.local_path(file_id)
            except (FileError, settings.CanvasError) as e:
                self._send(HTTPStatus.NOT_FOUND, str(e).encode("utf-8"), "text/plain; charset=utf-8")
                return
            except settings.SignInError:
                self._send(HTTPStatus.UNAUTHORIZED, b"Canvas did not accept your token.", "text/plain; charset=utf-8")
                return
            if not target:
                self._send(HTTPStatus.NOT_FOUND, b"This file isn't downloaded.", "text/plain; charset=utf-8")
                return
            if m.group(3) is not None:  # a file inside a downloaded zip
                try:
                    inner, data = office.zip_read(target, int(m.group(3)))
                except office.OfficeError as e:
                    self._send(HTTPStatus.NOT_FOUND, str(e).encode("utf-8"), "text/plain; charset=utf-8")
                    return
                self._serve(inner, data)
            else:
                self._serve(target.name.split("-", 1)[-1], target.read_bytes())

        def _serve(self, filename, data):
            """A downloaded file (or one from inside a zip), served so that nothing in it can run."""
            kind = view_kind(filename)
            name = quote(filename)
            if kind == "pdf":
                ctype, disposition, extra = "application/pdf", "inline", {}
            elif kind == "image":
                ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
                disposition, extra = "inline", {"Content-Security-Policy": "sandbox"}
            elif kind == "text":
                # shown as plain text, never as a web page: a teacher's .html or .svg can't run here
                ctype, disposition, extra = "text/plain; charset=utf-8", "inline", {"Content-Security-Policy": "sandbox"}
            else:
                ctype, disposition = "application/octet-stream", "attachment"
                extra = {"Content-Security-Policy": "sandbox"}
            extra["Content-Disposition"] = f"{disposition}; filename*=UTF-8''{name}"
            self._send(HTTPStatus.OK, data, ctype, extra)

        def _static(self, path):
            name = "index.html" if path in ("", "/") else path.lstrip("/")
            target = (settings.WEB_DIR / name).resolve()
            if settings.WEB_DIR.resolve() not in target.parents or not target.is_file():
                self._send(HTTPStatus.NOT_FOUND, b"Not found", "text/plain; charset=utf-8")
                return
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript",):
                ctype += "; charset=utf-8"
            headers = {"Content-Security-Policy": PAGE_POLICY} if ctype.startswith("text/html") else None
            self._send(HTTPStatus.OK, target.read_bytes(), ctype, headers)

    return Handler


def make_server(app):
    server = ThreadingHTTPServer(("127.0.0.1", app.port), make_handler(app))
    app.port = server.server_address[1]  # the real port, when asked for port 0 (any free port)
    return server


def already_running(port):
    """Is this app already answering on the port? (Then a second start just opens the page.)"""
    import urllib.request
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://127.0.0.1:{port}/api/status", timeout=3) as resp:
            return "sync" in json.loads(resp.read())
    except Exception:
        return False


def main(argv=None):
    parser = argparse.ArgumentParser(description="Canvas study app")
    parser.add_argument("--port", type=int, default=settings.PORT)
    parser.add_argument("--no-browser", action="store_true", help="don't open the browser")
    parser.add_argument("--no-sync", action="store_true", help="don't sync on start")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(name)s: %(message)s")
    mimetypes.add_type("application/javascript", ".js")  # Windows' registry sometimes says text/plain

    cache = Cache(settings.DB_PATH)
    syncer = Syncer(cache, settings.canvas, settings.BASE_URL)
    files = Files(cache, settings.canvas, settings.DATA_DIR)
    app = App(cache, syncer, args.port, files, settings.BASE_URL, Groups(cache, settings.canvas))
    url = f"http://127.0.0.1:{args.port}/"
    try:
        server = make_server(app)
    except OSError as e:
        if already_running(args.port):
            print(f"The app is already running: {url}")
            if not args.no_browser:
                webbrowser.open(url)
            return
        sys.exit(f"Could not start on port {args.port} ({e}). Another program is using it: "
                 f"try --port {args.port + 1}.")
    print(f"Canvas study app: {url}  (keep this window open; Ctrl+C or closing it stops the app)")
    if settings.token_source() is None:
        print("No Canvas token yet: the page will show you how to connect.")
    if not args.no_sync:
        syncer.start()
    if not args.no_browser:
        threading.Timer(0.5, webbrowser.open, (url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
