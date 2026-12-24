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
import subprocess
import threading
import webbrowser
from http import HTTPStatus
from pathlib import Path
from urllib.parse import quote

import ai
import ai_files
import ai_obligation
import changes
import content
import filetext
import obligation
import zipnames
import office
import relevance
import settings
from cache import Cache
from files import FileError, Files, view_kind
from groups import GroupError, Groups
from handin import HandIn, HandInError
from quizzes import QuizError, Quizzes
from updates import UpdateError, Updater
from server import _int, make_server
from settings import SetupError
import sync
from sync import Syncer

log = logging.getLogger("canvas-app")


class App:
    def __init__(self, cache, syncer, port, files=None, base_url=None, groups=None, quizzes=None, updater=None,
                 handin=None):
        self.cache, self.syncer, self.port = cache, syncer, port
        self.files = files
        self.handin = handin
        self.groups = groups
        self.quizzes = quizzes
        self.updater = updater
        self.restart_requested = False
        self.on_restart = None  # set by main(): stops the server so it can start again
        self.on_quit = None     # set by main(): stops the server (the app may run with no window to close)
        if quizzes:
            quizzes.clean = self.clean  # question texts are cleaned like every other Canvas text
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
                # a file the app doesn't list (hidden from students, another course's) opens in Canvas instead
                return f"/#/file/{info['id']}" if cache.file(info["id"]) else None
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

    # ---------- taking a quiz: the other change the app makes in Canvas (quizzes.py) ----------
    def _quiz_call(self, run):
        if not self.quizzes:
            return HTTPStatus.BAD_REQUEST, {"error": "quizzes are not available"}
        try:
            return HTTPStatus.OK, run()
        except QuizError as e:
            return HTTPStatus.CONFLICT, dict({"error": str(e)}, **({e.mark: True} if e.mark else {}))
        except settings.SignInError:
            return HTTPStatus.CONFLICT, {"error": "Canvas no longer accepts your token. Press Sync to put in a new one."}

    def api_quiz_status(self, query, body=None):
        return self._quiz_call(lambda: self.quizzes.status(_int(query, "id") or -1))

    def api_quiz_attempt(self, query, body=None):
        return self._quiz_call(lambda: self.quizzes.attempt(_int(query, "id") or -1))

    def api_quiz_time(self, query, body=None):
        return self._quiz_call(lambda: self.quizzes.time_left(_int(query, "id") or -1, _int(query, "attempt") or -1))

    def api_quiz_review(self, query, body=None):
        return self._quiz_call(lambda: self.quizzes.review(_int(query, "id") or -1, _int(query, "attempt") or -1))

    def api_quiz_start(self, query, body=None):
        body = body or {}
        if not isinstance(body.get("quiz_id"), int):
            return HTTPStatus.BAD_REQUEST, {"error": "need quiz_id"}
        return self._quiz_call(lambda: self.quizzes.start(body["quiz_id"], confirm=body.get("confirm") is True))

    # attempt: the one the page shows. Another one may be open by now, and must not get its answers or be turned in.
    def api_quiz_answer(self, query, body=None):
        body = body or {}
        if type(body.get("quiz_id")) is not int or type(body.get("attempt")) is not int:
            return HTTPStatus.BAD_REQUEST, {"error": "need quiz_id and attempt"}
        return self._quiz_call(lambda: self.quizzes.answer(body["quiz_id"], body["attempt"], body.get("answers")))

    def api_quiz_turn_in(self, query, body=None):
        body = body or {}
        if type(body.get("quiz_id")) is not int or type(body.get("attempt")) is not int:
            return HTTPStatus.BAD_REQUEST, {"error": "need quiz_id and attempt"}
        return self._quiz_call(lambda: self.quizzes.turn_in(body["quiz_id"], body["attempt"],
                                                            confirm=body.get("confirm") is True))

    # ---------- updating from GitHub (updates.py) ----------
    def api_update(self, query, body=None):
        if not self.updater:
            return HTTPStatus.OK, {"disabled": True}
        return HTTPStatus.OK, self.updater.status()

    def api_update_check(self, query, body=None):
        if not self.updater:
            return HTTPStatus.BAD_REQUEST, {"error": "updates are not available"}
        return HTTPStatus.OK, self.updater.check()

    def api_update_install(self, query, body=None):
        if not self.updater:
            return HTTPStatus.BAD_REQUEST, {"error": "updates are not available"}
        if (body or {}).get("confirm") is not True:
            return HTTPStatus.BAD_REQUEST, {"error": "need confirm: true"}
        if self.syncer and self.syncer.status().get("running"):
            return HTTPStatus.CONFLICT, {"error": "A sync is running. Update when it's done."}
        try:
            version = self.updater.install()
        except UpdateError as e:
            return HTTPStatus.CONFLICT, {"error": str(e)}
        self.restart_requested = True
        if self.on_restart:
            self.on_restart()
        return HTTPStatus.OK, {"ok": True, "current": version}

    def api_quit(self, query, body=None):
        """Stop the app (from Settings): when it runs in the background there's no window to close."""
        if (body or {}).get("confirm") is not True:
            return HTTPStatus.BAD_REQUEST, {"error": "need confirm: true"}
        if self.on_quit:
            self.on_quit()
        return HTTPStatus.OK, {"ok": True}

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
            models = ai.make_client(provider, base, "", ai.key_for(base), timeout=30).models()
        except ai.AIError as e:
            return HTTPStatus.BAD_GATEWAY, {"error": str(e)}
        return HTTPStatus.OK, {"models": models[:400]}

    def _ai_candidates(self, task):
        """The rules' candidates for a task, with module names and a line of page text for the AI."""
        graph = self.cache.course_graph(task["course_id"])
        material = relevance.suggest(task, graph, wide=True)
        modules = {m["id"]: m["name"] for m in graph["modules"]}
        folders = {f["id"]: f.get("folder") or "" for f in graph["files"]}
        inside = {f["id"]: f["zip_names"] for f in graph["files"] if f.get("zip_names")}
        where = {}
        for it in graph["items"]:
            key = ("file", it["content_id"]) if it["type"] == "File" else ("page", it["page_url"]) if it["type"] == "Page" else None
            if key and modules.get(it["module_id"]):
                where.setdefault(key, [])
                if modules[it["module_id"]] not in where[key]:
                    where[key].append(modules[it["module_id"]])
        # files the AI linked to this task before (ai_files.py) take part, also when the rules don't know them
        links = {ln["file_id"]: ln for ln in ai_files.links_for(self.cache, task)}
        known = {c["id"] for c in material["all"][:ai.MAX_CANDIDATES] if c["type"] == "file"}
        extra = [{"type": "file", "id": i, "name": ln["name"], "score": 0, "reasons": [], "locked": bool(ln["locked"])}
                 for i, ln in links.items() if i not in known][:ai.MAX_CANDIDATES // 2]
        cands = material["all"][:ai.MAX_CANDIDATES - len(extra)] + extra
        for c in cands:
            if c["type"] == "file" and c["id"] in links:
                c["ai_link"] = links[c["id"]]["reason"] or ai_files.NO_REASON
        bodies = self.cache.page_bodies(task["course_id"], [c["url"] for c in cands if c["type"] == "page"])
        downloads = self.cache.downloads()
        reads = bool(self.files) and ai_files.reads_files(task["course_id"])
        for c in cands:
            key = ("file", c["id"]) if c["type"] == "file" else ("page", c["url"])
            c["modules"] = where.get(key, [])
            if c["type"] == "page":
                text = " ".join(content.text(bodies.get(c["url"], "")).split())
                c["excerpt"] = text[:ai.MAX_EXCERPT] + ("…" if len(text) > ai.MAX_EXCERPT else "")
            else:
                c["downloaded"] = c["id"] in downloads
                if folders.get(c["id"]):
                    c["folder"] = folders[c["id"]]
                if inside.get(c["id"]):
                    c["contains"] = zipnames.summary(inside[c["id"]])
                if reads and c["downloaded"] and filetext.readable(c["name"]):  # only with the course's file opt-in
                    try:
                        path = self.files.local_path(c["id"])
                    except FileError:  # a damaged download: rank it by its name
                        path = None
                    text = filetext.text(path, c["name"], ai.MAX_FILE_EXCERPT) if path else ""
                    if text:
                        c["excerpt"] = text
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
            ai.agree()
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
        out["obligation"], out["group_name"] = task["obligation"], task["group_name"]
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
        out["material"] = self._task_material(task)
        out["ai_ready"] = ai.public_settings()["ready"]
        return HTTPStatus.OK, out

    def _task_material(self, task, graph=None):
        """A task's "Material for this task" lists, as the task page shows them."""
        material = relevance.suggest(task, graph or self.cache.course_graph(task["course_id"]))
        downloads = self.cache.downloads()
        for c in material["main"] + material["maybe"]:
            if c["type"] == "file":
                c["downloaded"] = c["id"] in downloads
        ai_files.add_to_material(self.cache, task, material, downloads)  # only for opted-in courses
        return material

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

    def api_downloads(self, query, body=None):
        """Everything you downloaded, biggest first, for Settings > Downloaded files."""
        names = self.cache.course_names()
        rows = []
        for d in self.cache.downloads().values():
            try:
                present = bool(self.files and self.files.local_path(d["file_id"]))
            except FileError:
                present = False
            rows.append({"file_id": d["file_id"], "name": d["name"], "course_id": d["course_id"],
                         "course": names.get(d["course_id"]), "size": d["size"], "fetched_at": d["fetched_at"],
                         "old_copies": len(json.loads(d["old_copies"] or "[]")), "present": present})
        rows.sort(key=lambda r: (-(r["size"] or 0), r["name"].lower()))
        return HTTPStatus.OK, {"files": rows}

    def api_delete_downloads(self, query, body=None):
        """Remove your downloaded copies (to the Recycle Bin where there is one). Needs confirm: true."""
        body = body or {}
        ids = body.get("file_ids")
        if not isinstance(ids, list) or not ids or not all(isinstance(i, int) for i in ids) or not self.files:
            return HTTPStatus.BAD_REQUEST, {"error": "need file_ids (a list of numbers)"}
        if body.get("confirm") is not True:
            return HTTPStatus.BAD_REQUEST, {"error": "need confirm: true"}
        removed, trashed, problems = 0, True, []
        for file_id in ids:
            try:
                out = self.files.delete(file_id)
            except (FileError, OSError) as e:
                problems.append(str(e))
                continue
            removed += out["removed"]
            trashed = trashed and out["trashed"]
        return HTTPStatus.OK, {"removed": removed, "trashed": trashed and removed > 0, "problems": problems}

    def api_reveal(self, query, body=None):
        file_id = (body or {}).get("file_id")
        if not isinstance(file_id, int) or not self.files:
            return HTTPStatus.BAD_REQUEST, {"error": "file_id must be a number"}
        try:
            self.files.reveal(file_id)
        except FileError as e:
            return HTTPStatus.CONFLICT, {"error": str(e)}
        return HTTPStatus.OK, {"ok": True}

    def api_rename(self, query, body=None):
        """Your own name for a course, only in the app ("" goes back to Canvas's name)."""
        body = body or {}
        course_id, name = body.get("course_id"), body.get("name")
        if not isinstance(course_id, int) or not isinstance(name, str):
            return HTTPStatus.BAD_REQUEST, {"error": "need course_id and name"}
        name = " ".join(name.split())
        if len(name) > 80:
            return HTTPStatus.BAD_REQUEST, {"error": "Keep the name under 80 characters."}
        if course_id not in self.cache.course_names():
            return HTTPStatus.NOT_FOUND, {"error": "No such course."}
        self.cache.set_nickname(course_id, name or None)
        return HTTPStatus.OK, {"ok": True, "name": name or None}

    def api_obligation(self, query, body=None):
        """Your own required / optional / bonus for a task, only in the app (label null: back to the rules)."""
        body = body or {}
        task_id, label = body.get("task_id"), body.get("label")
        if not isinstance(task_id, int) or (label is not None and label not in obligation.LABELS):
            return HTTPStatus.BAD_REQUEST, {"error": "need task_id and label (required, optional, bonus or null)"}
        if not self.cache.task(task_id):
            return HTTPStatus.NOT_FOUND, {"error": "This task isn't in the app. Sync, then try again."}
        self.cache.set_obligation(task_id, label)
        return HTTPStatus.OK, {"ok": True, "obligation": self.cache.task(task_id)["obligation"]}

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
           "/api/file": api_file, "/api/updated": api_updated, "/api/downloads": api_downloads, "/api/hidden": api_hidden,
           "/api/search": api_search, "/api/syllabus": api_syllabus, "/api/quiz": api_quiz,
           "/api/discussion": api_discussion, "/api/groups": api_groups, "/api/people": api_people,
           "/api/file/render": api_file_render, "/api/file/zip": api_file_zip, "/api/ai": api_ai,
           "/api/ai/models": api_ai_models, "/api/quiz/status": api_quiz_status,
           "/api/quiz/attempt": api_quiz_attempt, "/api/quiz/time": api_quiz_time,
           "/api/quiz/review": api_quiz_review, "/api/update": api_update}
    POST = {"/api/sync": api_sync, "/api/download": api_download, "/api/reveal": api_reveal, "/api/download/delete": api_delete_downloads, "/api/hide": api_hide, "/api/rename": api_rename, "/api/obligation": api_obligation,
            "/api/setup": api_setup, "/api/forget": api_forget, "/api/group": api_group,
            "/api/people/fetch": api_fetch_people, "/api/ai": api_ai_save, "/api/ai/test": api_ai_test,
            "/api/rank": api_rank, "/api/quiz/start": api_quiz_start, "/api/quiz/answer": api_quiz_answer,
            "/api/quiz/turn-in": api_quiz_turn_in, "/api/update/check": api_update_check,
            "/api/update/install": api_update_install, "/api/quit": api_quit}
    GET.update(ai_files.GET)    # the per-course AI work (ai_files.py)
    POST.update(ai_files.POST)
    GET.update(ai_obligation.GET)    # the AI's required / optional / bonus (ai_obligation.py)
    POST.update(ai_obligation.POST)
    GET.update(changes.GET)     # what's new since you last looked (changes.py)
    POST.update(changes.POST)

    # ---------- "Download all material…" on a task page ----------
    # The one bulk download the user allows (2026-12-19): files listed for ONE task, picked by the user in a
    # confirmation that shows the list and the total size. Never a whole course, never on its own.
    TASK_DOWNLOAD_MAX = 40

    def _task_files(self, task):
        """The files a task's material lists show, {file_id: entry}, the main list first. Entry: id, name, size,
        main (in the main list, else "Maybe related"), state: "new", "updated" (newer in Canvas), "have"
        (downloaded, up to date) or "locked"."""
        graph = self.cache.course_graph(task["course_id"])
        material = self._task_material(task, graph)
        sizes = {f["id"]: f["size"] for f in graph["files"]}
        out = {}
        for group, main in ((material["main"], True), (material["maybe"] + material.get("ai", []), False)):
            for c in group:
                if c["type"] != "file" or c["id"] in out:
                    continue
                f = self.cache.file(c["id"]) or {}
                dl = f.get("download")
                try:
                    present = bool(dl and self.files and self.files.local_path(c["id"]))
                except FileError:
                    present = False
                if c.get("locked") or f.get("locked"):
                    state = "locked"
                elif present and f.get("updated"):
                    state = "updated"
                elif present:
                    state = "have"
                else:
                    state = "new"
                out[c["id"]] = {"id": c["id"], "name": c["name"], "size": sizes.get(c["id"]), "main": main,
                                "state": state, "ai": bool(c.get("ai_link"))}
        return out

    def api_task_files(self, query, body=None):
        """What "Download all material…" offers for a task (GET ?id=)."""
        task = self.cache.task(_int(query, "id") or -1)
        if not task:
            return HTTPStatus.NOT_FOUND, {"error": "This task isn't in the app. Sync, then try again."}
        return HTTPStatus.OK, {"task_id": task["id"], "max": self.TASK_DOWNLOAD_MAX,
                               "files": list(self._task_files(task).values())}

    def api_task_download(self, query, body=None):
        """Download files from one task's material: {task_id, file_ids, confirm: true}. Every id must be listed
        for that task, or nothing is fetched. One file after the other (Files.download takes one at a time);
        the page sends one id per request, which gives it progress and a Stop button. A file that fails doesn't
        stop the rest."""
        body = body or {}
        task_id, ids = body.get("task_id"), body.get("file_ids")
        if not isinstance(task_id, int) or not isinstance(ids, list) or not ids \
                or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids) or not self.files:
            return HTTPStatus.BAD_REQUEST, {"error": "need task_id and file_ids (a list of numbers)"}
        if body.get("confirm") is not True:
            return HTTPStatus.BAD_REQUEST, {"error": "need confirm: true"}
        if len(ids) > self.TASK_DOWNLOAD_MAX:
            return HTTPStatus.BAD_REQUEST, {"error": f"At most {self.TASK_DOWNLOAD_MAX} files at a time."}
        task = self.cache.task(task_id)
        if not task:
            return HTTPStatus.NOT_FOUND, {"error": "This task isn't in the app. Sync, then try again."}
        listed = self._task_files(task)
        stray = [i for i in ids if i not in listed]
        if stray:
            return HTTPStatus.BAD_REQUEST, {"error": "Some of these files aren't in this task's material, so nothing "
                                                     "was downloaded."}
        results = []
        for file_id in dict.fromkeys(ids):  # each once, in the page's order
            entry = listed[file_id]
            res = {"file_id": file_id, "name": entry["name"], "ok": False, "skipped": None, "error": None}
            if entry["state"] == "locked":
                res["skipped"] = "locked"
            elif entry["state"] == "have":
                res["skipped"] = "already downloaded"
            else:
                try:
                    self.files.download(file_id)
                    res["ok"] = True
                except FileError as e:
                    res["error"] = str(e)
                except settings.SignInError:
                    return HTTPStatus.UNAUTHORIZED, {"error": "Canvas did not accept your token: make a new one and "
                                                              "save it.", "results": results}
                except settings.CanvasError as e:
                    res["error"] = f"Canvas returned an error: {e}"
                except OSError as e:
                    res["error"] = f"Couldn't save the file: {e.strerror or e}"
            results.append(res)
        return HTTPStatus.OK, {"results": results, "downloaded": sum(r["ok"] for r in results)}

    GET["/api/task/files"] = api_task_files
    POST["/api/task/download"] = api_task_download

    # ---------- handing in (handin.py) ----------
    def _handin_call(self, run):
        if not self.handin:
            return HTTPStatus.BAD_REQUEST, {"error": "handing in is not available"}
        try:
            return HTTPStatus.OK, run()
        except HandInError as e:
            return HTTPStatus.CONFLICT, {"error": str(e)}
        except settings.SignInError:
            return HTTPStatus.UNAUTHORIZED, {"error": "Canvas did not accept your token: make a new one and save it."}
        except settings.CanvasError as e:
            return HTTPStatus.BAD_GATEWAY, {"error": f"Canvas refused: {e}. Nothing more was sent; check the task "
                                                     "in Canvas."}

    def api_handin_options(self, query, body=None):
        """What this assignment takes, asked from Canvas now (GET ?task_id=)."""
        return self._handin_call(lambda: self.handin.options(_int(query, "task_id") or -1))

    def api_handin_file(self, task_id, name, stream, length):
        """A file you picked, sent raw by the page (server.py streams it here)."""
        return self._handin_call(lambda: self.handin.add_file(task_id, name, stream, length))

    def api_handin_remove(self, query, body=None):
        token = (body or {}).get("token")
        if not isinstance(token, str):
            return HTTPStatus.BAD_REQUEST, {"error": "need token"}
        return self._handin_call(lambda: self.handin.remove_file(token) or {"ok": True})

    def api_handin(self, query, body=None):
        """Hand in: {task_id, kind: text|url|files, text, url, files: [tokens], comment, confirm: true}."""
        body = body or {}
        task_id, files = body.get("task_id"), body.get("files") or []
        if not isinstance(task_id, int) or not isinstance(files, list) or not all(isinstance(t, str) for t in files):
            return HTTPStatus.BAD_REQUEST, {"error": "need task_id (and files as a list of tokens)"}
        if body.get("confirm") is not True:
            return HTTPStatus.BAD_REQUEST, {"error": "need confirm: true"}
        out = self._handin_call(lambda: self.handin.submit(
            task_id, body.get("kind"), text=body.get("text"), url=body.get("url"), files=files,
            comment=body.get("comment"), confirm=True))
        return out

    GET["/api/handin"] = api_handin_options
    POST["/api/handin"] = api_handin
    POST["/api/handin/remove"] = api_handin_remove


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
    if sys.stdout is None or sys.stderr is None:  # started without a console window (pythonw): write to a log file
        settings.DATA_DIR.mkdir(parents=True, exist_ok=True)
        log_file = open(settings.DATA_DIR / "app.log", "a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stdout or log_file
        sys.stderr = sys.stderr or log_file
    just_updated = os.environ.pop("CANVAS_APP_JUST_UPDATED", None) == "1"
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(name)s: %(message)s")
    mimetypes.add_type("application/javascript", ".js")  # Windows' registry sometimes says text/plain

    cache = Cache(settings.DB_PATH)
    syncer = Syncer(cache, settings.canvas, settings.BASE_URL)
    # a notification about what the sync found (if switched on in Settings), off the sync's thread
    syncer.after_sync = lambda since: threading.Thread(target=changes.after_sync, args=(cache, since),
                                                       name="notify", daemon=True).start()
    files = Files(cache, settings.canvas, settings.DATA_DIR)
    app = App(cache, syncer, args.port, files, settings.BASE_URL, Groups(cache, settings.canvas),
              Quizzes(cache, settings.canvas, None), Updater(),
              HandIn(cache, settings.canvas, settings.DATA_DIR))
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
    if sys.stdout.isatty():
        print(f"Canvas study app: {url}  (keep this window open; Ctrl+C or closing it stops the app)")
    else:
        print(f"Canvas study app: {url}  (running in the background; Settings > Quit EasyCanvas stops it)")
    if settings.token_source() is None:
        print("No Canvas token yet: the page will show you how to connect.")
    app.on_restart = lambda: threading.Timer(0.8, server.shutdown).start()
    app.on_quit = lambda: threading.Timer(0.5, server.shutdown).start()
    if not os.environ.get("CANVAS_APP_NO_UPDATE_CHECK"):
        app.updater.check_in_background()  # asks GitHub once; nothing personal is sent
    files.text_index.kick()  # search inside files: read downloads not indexed yet, in the background
    if args.no_sync:
        pass
    elif just_updated and not sync.sync_needed_after_update(cache):
        print("Just updated, and the last sync is less than a day old: not syncing now (press Sync for fresh data).")
    else:
        syncer.start()
    if not args.no_browser:
        threading.Timer(0.5, webbrowser.open, (url,)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    if app.restart_requested:
        _restart(args)


def _restart(args):
    """Starts the updated app in this same window. The port is already free (the server was closed), and only
    options every version knows are passed, so this also works if the new version is older or simpler."""
    argv = [sys.executable, str(Path(__file__).resolve()), "--port", str(args.port), "--no-browser"]
    if args.no_sync:
        argv.append("--no-sync")
    print("Updated. Starting the new version...", flush=True)
    env = dict(os.environ, CANVAS_APP_JUST_UPDATED="1")  # an environment variable, so older versions just ignore it
    if os.name == "nt":
        subprocess.Popen(argv, cwd=str(Path(__file__).resolve().parent), env=env)  # shares this console window
    else:
        os.execve(sys.executable, argv, env)  # replaces this process, same terminal


if __name__ == "__main__":
    main()
