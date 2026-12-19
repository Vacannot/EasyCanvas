"""Handing in an assignment from the app: text, a link, or files (decided with the user on 2026-12-19).

Besides joining and leaving groups (groups.py) and taking quizzes (quizzes.py), this is the only thing the app
changes in Canvas. test_app.py checks that `send(` and `upload_file(` appear only in these files.

- Before every hand-in the assignment is asked for again (live, not from the cache): what kinds Canvas allows,
  which file types, attempts left, whether it's locked. Anything Canvas would refuse is refused here first, in
  plain words.
- The page shows exactly what will be handed in and needs confirm=True (it asks you first).
- Files: the page sends each file you pick to this app (POST /api/handin/file), which keeps it in a temporary
  folder (data/handin/) until you hand in or remove it. Then Canvas's three steps: ask for an upload address
  (with the token), send the file there (WITHOUT the token: often another server), confirm (with the token,
  only on Canvas itself). The temporary copies are deleted afterwards, and on every start.
"""
import html
import logging
import mimetypes
import os
import re
import secrets
import shutil
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

import content
import rows
from settings import CanvasError

log = logging.getLogger("canvas-app.handin")

KINDS = {"text": "online_text_entry", "url": "online_url", "files": "online_upload"}
MAX_FILE = 500 * 1024 * 1024   # per file
MAX_FILES = 10                 # per hand-in
MAX_TEXT = 512 * 1024          # characters of text
MAX_COMMENT = 8 * 1024
KEEP_FOR = 24 * 3600           # picked files not handed in are dropped after a day


class HandInError(Exception):
    """Something the user should be told, in plain words."""


def _ext(name):
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


def text_to_html(text):
    """What you typed, as the simple HTML Canvas stores: paragraphs at blank lines, line breaks kept."""
    paras = [p for p in re.split(r"\n\s*\n", text.replace("\r\n", "\n").strip()) if p.strip()]
    return "".join("<p>" + html.escape(p).replace("\n", "<br>") + "</p>" for p in paras)


class HandIn:
    def __init__(self, cache, make_api, data_dir):
        self.cache, self.make_api = cache, make_api
        self.folder = Path(data_dir) / "handin"
        self._picked = {}  # token -> {"path", "name", "size", "task_id", "at"}
        self._lock = threading.Lock()
        shutil.rmtree(self.folder, ignore_errors=True)  # left from an earlier run

    # ---------- what can be handed in ----------
    def _assignment(self, api, task):
        return api.get(f"courses/{task['course_id']}/assignments/{task['id']}",
                       {"include[]": ["submission", "can_submit"]})

    def _task(self, task_id):
        task = self.cache.task(task_id)
        if not task:
            raise HandInError("This task isn't in the app. Sync, then try again.")
        return task

    @staticmethod
    def describe(a, now=None):
        """What the page needs to know to offer a hand-in, from Canvas's assignment (asked for live)."""
        sub = a.get("submission") or {}
        kinds = [k for k, t in KINDS.items() if t in (a.get("submission_types") or [])]
        allowed = a.get("allowed_attempts")
        used = sub.get("attempt") or 0
        left = None if allowed in (None, -1) else max(0, allowed - used)
        reason = None
        if a.get("locked_for_user"):
            reason = content.text(a.get("lock_explanation") or "") or "This assignment is locked."
        elif not kinds:
            reason = "This assignment isn't handed in through Canvas, or only in a way the app can't do yet."
        elif left == 0:
            reason = "You've used all your attempts."
        elif a.get("can_submit") is False:
            reason = "Canvas says you can't hand this in now."
        due = rows._when(a.get("due_at"))
        late = bool(due and due < (now or datetime.now(timezone.utc)))
        return {
            "kinds": kinds,
            "extensions": [e.lower().lstrip(".") for e in (a.get("allowed_extensions") or [])],
            "attempts_left": left,
            "attempt": used,
            "submitted_at": sub.get("submitted_at"),
            "submitted_type": sub.get("submission_type"),
            "due_at": a.get("due_at"),
            "late": late,
            "group": bool(a.get("group_category_id")),
            "why_not": reason,
            "max_file": MAX_FILE, "max_files": MAX_FILES,
        }

    def options(self, task_id):
        task = self._task(task_id)
        return self.describe(self._assignment(self.make_api(), task))

    # ---------- files you pick, kept here until you hand in ----------
    def add_file(self, task_id, name, stream, length):
        """Keep a file the page sent (read from stream, exactly length bytes). Returns {token, name, size}."""
        self._task(task_id)
        name = os.path.basename((name or "").replace("\\", "/")).strip()
        name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name)[:200] or "file"
        if length <= 0:
            raise HandInError("This file is empty.")
        if length > MAX_FILE:
            raise HandInError(f"This file is too big for the app (over {MAX_FILE // (1024 * 1024)} MB). Hand it in "
                              "on Canvas instead.")
        self._expire()
        token = secrets.token_hex(12)
        path = self.folder / token / name
        path.parent.mkdir(parents=True, exist_ok=True)
        left = length
        with open(path, "wb") as f:
            while left:
                chunk = stream.read(min(left, 1 << 20))
                if not chunk:
                    break
                f.write(chunk)
                left -= len(chunk)
        if left:
            shutil.rmtree(path.parent, ignore_errors=True)
            raise HandInError("The file didn't arrive whole. Try again.")
        with self._lock:
            self._picked[token] = {"path": path, "name": name, "size": length, "task_id": task_id, "at": time.time()}
        return {"token": token, "name": name, "size": length}

    def remove_file(self, token):
        with self._lock:
            entry = self._picked.pop(token, None)
        if entry:
            shutil.rmtree(entry["path"].parent, ignore_errors=True)

    def _expire(self):
        old = time.time() - KEEP_FOR
        with self._lock:
            gone = [t for t, e in self._picked.items() if e["at"] < old]
        for token in gone:
            self.remove_file(token)

    # ---------- handing in ----------
    def submit(self, task_id, kind, text=None, url=None, files=(), comment=None, confirm=False):
        """Hand in. Returns {"attempt", "submitted_at", "late", "kind", "files": [names]}."""
        if not confirm:
            raise HandInError("Handing in needs your confirmation.")
        if kind not in KINDS:
            raise HandInError("Choose text, a link or files.")
        comment = (comment or "").strip()
        if len(comment) > MAX_COMMENT:
            raise HandInError("The comment is too long.")
        task = self._task(task_id)
        api = self.make_api()
        a = self._assignment(api, task)
        info = self.describe(a)
        if info["why_not"]:
            raise HandInError(info["why_not"])
        if kind not in info["kinds"]:
            raise HandInError("This assignment doesn't take that kind of hand-in.")
        data = {"submission[submission_type]": KINDS[kind]}
        picked = []
        if kind == "text":
            text = (text or "").strip()
            if not text:
                raise HandInError("Write something to hand in.")
            if len(text) > MAX_TEXT:
                raise HandInError("The text is too long for the app. Hand it in on Canvas instead.")
            data["submission[body]"] = text_to_html(text)
        elif kind == "url":
            url = (url or "").strip()
            if urlparse(url).scheme not in ("http", "https") or not urlparse(url).netloc:
                raise HandInError("Give a full link that starts with https:// (or http://).")
            data["submission[url]"] = url
        else:
            with self._lock:
                picked = [self._picked.get(t) for t in (files or [])]
            if not picked or None in picked:
                raise HandInError("Pick the files again: some of them aren't here any more.")
            if any(p["task_id"] != task_id for p in picked):
                raise HandInError("Some of these files were picked for another task.")
            if len(picked) > MAX_FILES:
                raise HandInError(f"At most {MAX_FILES} files at a time.")
            wrong = [p["name"] for p in picked if info["extensions"] and _ext(p["name"]) not in info["extensions"]]
            if wrong:
                raise HandInError(f"This assignment only takes {', '.join('.' + e for e in info['extensions'])} files: "
                                  f"{', '.join(wrong)} can't be handed in.")
            data["submission[file_ids][]"] = [self._upload(api, task, p) for p in picked]
        if comment:
            data["comment[text_comment]"] = comment
        base = f"courses/{task['course_id']}/assignments/{task['id']}"
        api.send("POST", f"{base}/submissions", data)
        for token in files or []:
            self.remove_file(token)
        # what Canvas now has, into the cache, so the app shows "submitted" without a sync
        try:
            fresh = self._assignment(api, task)
            self.cache.save_handin(task["course_id"], fresh)
            sub = fresh.get("submission") or {}
        except CanvasError as e:
            log.warning("handed in, but reading the result failed: %s", e)
            sub = {}
        return {"attempt": sub.get("attempt"), "submitted_at": sub.get("submitted_at"), "late": bool(sub.get("late")),
                "kind": kind, "files": [p["name"] for p in picked]}

    def _upload(self, api, task, p):
        """Canvas's three upload steps for one file; returns its file id."""
        base = f"courses/{task['course_id']}/assignments/{task['id']}"
        ctype = mimetypes.guess_type(p["name"])[0] or "application/octet-stream"
        ticket = api.send("POST", f"{base}/submissions/self/files",
                          {"name": p["name"], "size": str(p["size"]), "content_type": ctype})
        if not isinstance(ticket, dict) or not ticket.get("upload_url"):
            raise HandInError(f"Canvas didn't accept “{p['name']}” for uploading.")
        code, location, answer = api.upload_file(ticket["upload_url"], ticket.get("upload_params") or {},
                                                 p["name"], str(p["path"]), ctype)
        if isinstance(answer, dict) and answer.get("id") and code == 201:
            return int(answer["id"])
        if location:
            if urlparse(location).netloc.lower() != api.host:
                raise HandInError(f"Canvas's upload of “{p['name']}” ended somewhere unexpected, so it wasn't confirmed.")
            done = api.get(location)  # the token goes only to Canvas itself (canvas_api checks the host)
            if isinstance(done, dict) and done.get("id"):
                return int(done["id"])
        raise HandInError(f"Canvas didn't confirm the upload of “{p['name']}”. Nothing was handed in.")
