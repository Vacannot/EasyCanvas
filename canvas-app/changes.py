"""What's new since you last looked: what each sync found changed in Canvas, for the box on the home page.

Each sync replaces a course's rows (cache.replace_course_data). Just before that, in the same transaction,
record() compares the rows the cache has with the new ones and keeps the differences in the table `changes`,
which syncs never wipe:

    grade         a new grade or a changed score on a task
    comment       new comments from someone else on your submission
    announcement  a new announcement
    file_updated  a file you downloaded that the teacher changed (it shows "updated" from then on)
    file_new      a new file in a module
    task          a new task
    due           a task whose due date moved (from when to when)

Nothing is recorded for a course's first good sync (everything would be "new"), and parts that are empty in
the cache (closed to students before, or listed for the first time by a newer app version) don't count as new
either. Changes older than KEEP_DAYS are pruned, seen or not.

Optional: a notification from the system after a sync finds something new (a setting, off by default).
"""
import json
import logging
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from http import HTTPStatus

import cache as cache_module  # cache imports this module too: use cache_module.is_updated at call time

log = logging.getLogger("canvas-app.changes")

KEEP_DAYS = 30
ANNOUNCEMENT_SLACK = 7 * 86400  # an announcement counts as new only if posted at most this long before the last sync
TASK_KINDS = ("task", "due", "grade", "comment")
NOTIFY_KEY = "notify_changes"  # in the cache's state table: show a system notification after a sync (off by default)


def _iso(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _comments(raw):
    """{comment key: comment} for the comments on a stored submission that someone else wrote."""
    try:
        sub = json.loads(raw or "null") or {}
    except ValueError:
        return {}
    me = sub.get("user_id")
    out = {}
    for c in sub.get("submission_comments") or []:
        if me is not None and c.get("author_id") == me:
            continue  # your own comment
        key = str(c.get("id") or f"{c.get('created_at')}|{c.get('comment')}")
        out[key] = c
    return out


def detect(db, course_id, data, last_sync):
    """The differences between what the cache has for a course and the new rows in data: a list of
    (kind, item_id, title, info). last_sync: when the course was last synced (seconds)."""
    found = []
    old_tasks = {r["id"]: dict(r) for r in db.execute(
        "SELECT id, name, due_at, score, grade FROM tasks WHERE course_id = ?", (course_id,))}
    for t in data.get("tasks") or []:
        old = old_tasks.get(t["id"])
        if old is None:
            found.append(("task", t["id"], t["name"], {"due_at": t["due_at"], "kind": t["kind"]}))
            continue
        if (old["due_at"] or None) != (t["due_at"] or None):
            found.append(("due", t["id"], t["name"], {"from": old["due_at"], "to": t["due_at"]}))
        graded = t["score"] is not None or t["grade"] not in (None, "")
        if graded and (old["score"], old["grade"]) != (t["score"], t["grade"]):
            found.append(("grade", t["id"], t["name"], {"score": t["score"], "grade": t["grade"], "points": t["points"],
                                                        "old_score": old["score"], "old_grade": old["grade"]}))

    # comments on your submissions (only if the cache had your submissions: the list may have been closed)
    old_subs = {r["assignment_id"]: r["raw"] for r in db.execute(
        "SELECT assignment_id, raw FROM submissions WHERE course_id = ?", (course_id,))}
    if old_subs:
        names = {t["id"]: t["name"] for t in data.get("tasks") or []}
        for s in data.get("submissions") or []:
            before = _comments(old_subs.get(s["assignment_id"]))
            new = [c for k, c in _comments(s["raw"]).items() if k not in before]
            if new and s["assignment_id"] in old_tasks:
                last = new[-1]
                text = " ".join((last.get("comment") or "").split())
                found.append(("comment", s["assignment_id"], names.get(s["assignment_id"], "Task"),
                              {"count": len(new), "author": last.get("author_name"),
                               "text": text[:140] + ("…" if len(text) > 140 else "")}))

    # announcements: new ones, posted around or after the last sync (not old ones that only now became visible)
    old_anns = {r[0] for r in db.execute("SELECT id FROM announcements WHERE course_id = ?", (course_id,))}
    since = _iso(last_sync - ANNOUNCEMENT_SLACK)
    for a in data.get("announcements") or []:
        recent = a["posted_at"] >= since if a["posted_at"] else bool(old_anns)
        if a["id"] not in old_anns and recent:
            found.append(("announcement", a["id"], a["title"], {"author": a["author"], "posted_at": a["posted_at"]}))

    # files you downloaded that the teacher changed since the last sync
    old_files = {r["id"]: dict(r) for r in db.execute("SELECT * FROM files WHERE course_id = ?", (course_id,))}
    downloads = {r["file_id"]: dict(r) for r in db.execute(
        "SELECT file_id, size, updated_at, modified_at FROM downloads WHERE course_id = ?", (course_id,))}
    new_files = {f["id"]: f for f in data.get("files") or []}
    for fid, dl in downloads.items():
        f, old = new_files.get(fid), old_files.get(fid)
        if f and old and cache_module.is_updated(f, dl) and not cache_module.is_updated(old, dl):
            found.append(("file_updated", fid, f["name"], {}))

    # new files in modules (a file already in some module, moved to another, isn't new)
    old_items = db.execute("SELECT id, type, content_id FROM module_items WHERE course_id = ?", (course_id,)).fetchall()
    if old_items:
        old_ids = {r["id"] for r in old_items}
        old_file_ids = {r["content_id"] for r in old_items if r["type"] == "File"}
        modules = {m["id"]: m["name"] for m in data.get("modules") or []}
        seen = set()
        for it in data.get("module_items") or []:
            fid = it["content_id"]
            if (it["type"] == "File" and fid and it["id"] not in old_ids and fid not in old_file_ids
                    and fid not in seen):
                seen.add(fid)
                name = (new_files.get(fid) or {}).get("name") or it["title"]
                found.append(("file_new", fid, name, {"module": modules.get(it["module_id"])}))
    return found


def record(db, course_id, data, now=None):
    """Inside the sync's transaction, before the course's rows are replaced: keep what changed. Returns how
    many changes were recorded."""
    now = now or time.time()
    db.execute("DELETE FROM changes WHERE at < ?", (now - KEEP_DAYS * 86400,))
    row = db.execute("SELECT synced_at FROM course_sync WHERE course_id = ?", (course_id,)).fetchone()
    if not row or not row["synced_at"]:
        return 0  # the course's first good sync: everything would be new
    found = detect(db, course_id, data, row["synced_at"])
    for kind, item_id, title, info in found:
        prev = db.execute("SELECT id, info FROM changes WHERE course_id = ? AND kind = ? AND item_id = ? AND seen = 0",
                          (course_id, kind, str(item_id))).fetchone()
        if prev:  # one line per thing: merge with the change you haven't seen yet
            before = json.loads(prev["info"] or "{}")
            db.execute("DELETE FROM changes WHERE id = ?", (prev["id"],))
            if kind == "due":
                info["from"] = before.get("from")
                if (info["from"] or None) == (info["to"] or None):
                    continue  # moved back to where it was
            elif kind == "comment":
                info["count"] += before.get("count") or 0
            elif kind == "grade":
                info["old_score"], info["old_grade"] = before.get("old_score"), before.get("old_grade")
        db.execute("INSERT INTO changes (course_id, kind, item_id, title, info, at, seen) VALUES (?, ?, ?, ?, ?, ?, 0)",
                   (course_id, kind, str(item_id), title, json.dumps(info), now))
    return len(found)


# ---------- reading (web page) ----------
def unseen(cache):
    """The changes you haven't marked as seen, newest first, leaving out hidden courses and tasks."""
    with cache.connect() as db:
        rows = db.execute(
            "SELECT ch.id, ch.course_id, c.name AS course_name, c.code AS course_code, ch.kind, ch.item_id, ch.title, "
            "  ch.info, ch.at FROM changes ch JOIN named_courses c ON c.id = ch.course_id "
            "WHERE ch.seen = 0 AND ch.course_id NOT IN (SELECT id FROM hidden WHERE kind = 'course') "
            "ORDER BY ch.at DESC, ch.id DESC").fetchall()
        hidden_tasks = {r[0] for r in db.execute("SELECT id FROM hidden WHERE kind = 'task'")}
    out = []
    for r in rows:
        d = dict(r, info=json.loads(r["info"] or "{}"))
        if d["kind"] in TASK_KINDS and d["item_id"].isdigit() and int(d["item_id"]) in hidden_tasks:
            continue
        out.append(d)
    return out


def mark_seen(cache, ids):
    with cache.connect() as db:
        db.executemany("UPDATE changes SET seen = 1 WHERE id = ?", [(i,) for i in ids])


def count_since(cache, since):
    """{kind: count} of the unseen changes recorded since a time (one sync's finds), hidden ones left out."""
    out = {}
    for c in unseen(cache):
        if c["at"] >= since:
            out[c["kind"]] = out.get(c["kind"], 0) + 1
    return out


# ---------- a notification from the system (optional) ----------
_WORDS = (("grade", "new grade", "new grades"), ("comment", "new comment", "new comments"),
          ("announcement", "announcement", "announcements"), ("file_updated", "updated file", "updated files"),
          ("file_new", "new file", "new files"), ("task", "new task", "new tasks"),
          ("due", "moved due date", "moved due dates"))


def summary(counts):
    """{kind: count} as words: "2 new grades, 1 announcement"."""
    return ", ".join(f"{counts[k]} {one if counts[k] == 1 else many}" for k, one, many in _WORDS if counts.get(k))


_TOAST = r"""
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null
$t = [Security.SecurityElement]::Escape($env:EASYCANVAS_TITLE)
$b = [Security.SecurityElement]::Escape($env:EASYCANVAS_TEXT)
$x = New-Object Windows.Data.Xml.Dom.XmlDocument
$x.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$t</text><text>$b</text></binding></visual></toast>")
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show((New-Object Windows.UI.Notifications.ToastNotification $x))
"""


def notify(title, text, run=subprocess.run):
    """Show a notification from the system. The texts go through environment variables (Windows) or
    arguments, never into a command line. Returns False if this system has no simple way to do it."""
    try:
        if os.name == "nt":
            ps = shutil.which("powershell.exe") or shutil.which("powershell")
            if not ps:
                return False
            done = run([ps, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
                 "-Command", "-"], input=_TOAST, text=True, capture_output=True, timeout=30,
                env=dict(os.environ, EASYCANVAS_TITLE=title, EASYCANVAS_TEXT=text),
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))  # a console window must never flash
        elif sys.platform == "darwin":
            done = run(["osascript", "-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
                 "-e", "end run", title, text], capture_output=True, timeout=30)
        elif shutil.which("notify-send"):
            done = run(["notify-send", "--app-name=EasyCanvas", title, text], capture_output=True, timeout=30)
        else:
            return False
        if getattr(done, "returncode", 0):
            log.warning("could not show a notification: %s", (getattr(done, "stderr", "") or "")[:300])
            return False
        return True
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("could not show a notification: %s", e)
        return False


def after_sync(cache, started_at, run=subprocess.run):
    """Called when a sync finishes: a notification, if you switched them on and the sync found something."""
    if not cache.get_state(NOTIFY_KEY, False):
        return False
    counts = count_since(cache, started_at)
    if not counts:
        return False
    return notify("EasyCanvas: what's new", summary(counts) + ".", run)


# ---------- routes (registered in app.App) ----------
def api_changes(app, query, body=None):
    return HTTPStatus.OK, {"changes": unseen(app.cache), "notify": bool(app.cache.get_state(NOTIFY_KEY, False))}


def api_seen(app, query, body=None):
    ids = (body or {}).get("ids")
    if not isinstance(ids, list) or not all(isinstance(i, int) and not isinstance(i, bool) for i in ids):
        return HTTPStatus.BAD_REQUEST, {"error": "need ids (a list of numbers)"}
    mark_seen(app.cache, ids)
    return HTTPStatus.OK, {"ok": True}


def api_notify(app, query, body=None):
    on = (body or {}).get("on")
    if not isinstance(on, bool):
        return HTTPStatus.BAD_REQUEST, {"error": "need on (true or false)"}
    app.cache.set_state(NOTIFY_KEY, on)
    return HTTPStatus.OK, {"notify": on}


GET = {"/api/changes": api_changes}
POST = {"/api/changes/seen": api_seen, "/api/changes/notify": api_notify}
