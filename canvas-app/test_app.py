"""Offline tests for the Canvas study app: a fake Canvas, a temporary cache and the real web server.

    python test_app.py
"""
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

import app as app_module
import sync
from cache import Cache
from settings import CanvasError, SignInError
from sync import Syncer


def assignment(id, name, types=("online_upload",), due=None, sub=None, **extra):
    a = {"id": id, "name": name, "submission_types": list(types), "due_at": due, "points_possible": 10,
         "published": True, "html_url": f"https://canvas.example/courses/1/assignments/{id}",
         "submission": sub or {"workflow_state": "unsubmitted"}}
    a.update(extra)
    return a


class FakeCanvas:
    """Answers get_all like canvas_api.Canvas, from a dict of path -> list (or an exception to raise)."""

    def __init__(self, data):
        self.data = data
        self.calls = []

    def get(self, path, params=None):
        self.calls.append(path)
        value = self.data.get(path)
        if value is None:
            raise CanvasError(404, "https://canvas.example/api/v1/" + path, "not found")
        if isinstance(value, Exception):
            raise value
        return value

    def get_all(self, path, params=None):
        key = path + ("?completed" if (params or {}).get("enrollment_state") == "completed" else "")
        self.calls.append(key)
        value = self.data.get(key, [])
        if isinstance(value, Exception):
            raise value
        return value


def canvas_data():
    return {
        "courses": [
            {"id": 1, "name": "Linear Algebra", "course_code": "MVE001", "term": {"name": "HT26", "start_at": "2026-09-01"}},
            {"id": 2, "name": "Physics", "course_code": "FFY002", "term": {"name": "HT26", "start_at": "2026-09-01"}},
            {"id": 9, "access_restricted_by_date": True},  # no name: hidden from students by date
        ],
        "courses?completed": [
            {"id": 3, "name": "Old Course", "course_code": "OLD003", "term": {"name": "VT25", "start_at": "2025-01-15"}},
            {"id": 1, "name": "Linear Algebra"},  # also current: listed once
        ],
        "courses/1/assignments": [
            assignment(11, "Hand-in 1", due="2026-12-20T22:59:00Z"),
            assignment(12, "Quiz 1", types=("online_quiz",), quiz_id=120,
                       sub={"workflow_state": "graded", "score": 8, "grade": "8", "submitted_at": "2026-12-01T10:00:00Z"}),
            assignment(13, "Reading", types=("not_graded",)),
            assignment(14, "Seminar", types=("discussion_topic",), discussion_topic={"id": 140},
                       sub={"workflow_state": "submitted", "submitted_at": "2026-12-02T10:00:00Z", "late": True}),
            assignment(15, "Exam", types=("on_paper",)),
            assignment(16, "Lab", sub={"workflow_state": "unsubmitted", "missing": True}, due="2026-11-01T10:00:00Z"),
            assignment(17, "Excused", sub={"excused": True}),
            assignment(18, "Mobius", types=("external_tool",)),
            assignment(19, "Draft", published=False),
        ],
        "courses/2/assignments": CanvasError(403, "https://canvas.example/api/v1/courses/2/assignments", "closed"),
        "courses/3/assignments": [assignment(31, "Old hand-in", sub={"workflow_state": "graded", "grade": "Pass"})],
        "courses/1/modules": [
            {"id": 501, "name": "Week 1", "position": 1, "items_count": 5, "items": [
                {"id": 601, "position": 1, "title": "Lecture 1 slides", "type": "File", "content_id": 701},
                {"id": 604, "position": 3, "title": "Exercises.pdf", "type": "File", "content_id": 703},
                {"id": 605, "position": 4, "title": "Old notes.pdf", "type": "File", "content_id": 704},
                {"id": 606, "position": 5, "title": "Lab rules", "type": "Page", "page_url": "lab-rules"},
                {"id": 602, "position": 2, "title": "Hand-in 1", "type": "Assignment", "content_id": 11,
                 "content_details": {"due_at": "2026-12-20T22:59:00Z", "points_possible": 10}},
            ]},
            {"id": 502, "name": "Week 2", "position": 2, "items_count": 1},  # big module: items come separately
        ],
        "courses/1/modules/502/items": [
            {"id": 603, "position": 1, "title": "Reading guide", "type": "Page", "page_url": "reading-guide",
             "content_details": {"locked_for_user": True}},
        ],
        "courses/1/pages": [
            {"url": "reading-guide", "page_id": 801, "title": "Reading guide", "updated_at": "2026-11-01T10:00:00Z"},
            {"url": "start", "page_id": 802, "title": "Start here", "front_page": True},
        ],
        "courses/1/folders": [
            {"id": 901, "full_name": "course files"},
            {"id": 902, "full_name": "course files/Lectures"},
        ],
        "courses/1/files": [
            {"id": 701, "folder_id": 902, "display_name": "Lecture 1.pdf", "size": 123456,
             "content-type": "application/pdf", "updated_at": "2026-09-02T08:00:00Z",
             "url": "https://canvas.example/files/701/download?download_frd=1&verifier=SECRET"},
            {"id": 702, "folder_id": 901, "display_name": "Syllabus.pdf", "size": 2000},
        ],
        "courses/1/files/703": {"id": 703, "folder_id": 902, "display_name": "Exercises.pdf", "size": 999,
                                "updated_at": "2026-10-01T08:00:00Z"},
        "courses/1/discussion_topics": [
            {"id": 1001, "title": "Welcome", "posted_at": "2026-09-01T08:00:00Z",
             "author": {"display_name": "Teacher"}, "message": "<p>Hello <b>class</b>!</p>" + "x" * 500},
        ],
    }


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache = Cache(Path(self.tmp.name) / "cache.sqlite3")
        self.fake = FakeCanvas(canvas_data())
        self.syncer = Syncer(self.cache, lambda: self.fake)

    def tearDown(self):
        self.tmp.cleanup()

    def test_courses(self):
        self.syncer.run()
        courses = {c["id"]: c for c in self.cache.courses()}
        self.assertEqual(set(courses), {1, 2, 3})
        self.assertFalse(courses[1]["finished"])
        self.assertTrue(courses[3]["finished"])
        self.assertEqual([c["id"] for c in self.cache.courses()][-1], 3, "finished courses come last")

    def test_old_active_courses_count_as_finished(self):
        # Chalmers keeps old enrollments active and ends terms years later: go by the dates instead
        from datetime import datetime, timezone
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        old = {"term": {"start_at": "2020-01-06T00:00:00Z", "end_at": "2027-06-29T22:00:00Z"}}
        this_term = {"term": {"start_at": "2026-10-19T00:00:00Z", "end_at": "2029-01-16T00:00:00Z"}}
        ended = {"end_at": "2026-11-01T00:00:00Z", "term": {"start_at": "2026-08-17T00:00:00Z"}}
        self.assertTrue(sync.is_finished(old, now))
        self.assertFalse(sync.is_finished(this_term, now))
        self.assertTrue(sync.is_finished(ended, now))
        self.assertFalse(sync.is_finished({"term": {"name": "Default term"}}, now), "no dates: stays current")
        self.assertTrue(sync.is_finished({"workflow_state": "completed"}, now))

    def test_tasks_kinds_and_status(self):
        self.syncer.run()
        tasks = {t["id"]: t for t in self.cache.tasks(1)}
        self.assertNotIn(13, tasks, "ungraded items are not tasks")
        self.assertNotIn(19, tasks, "unpublished items are not tasks")
        expect = {11: ("assignment", "todo"), 12: ("quiz", "graded"), 14: ("discussion", "submitted"),
                  15: ("assignment", "offline"), 16: ("assignment", "missing"), 17: ("assignment", "excused"),
                  18: ("external", "todo")}
        self.assertEqual({i: (t["kind"], t["status"]) for i, t in tasks.items()}, expect)
        self.assertEqual(tasks[12]["score"], 8)
        self.assertEqual(tasks[12]["quiz_id"], 120)
        self.assertEqual(tasks[14]["discussion_id"], 140)
        self.assertTrue(tasks[14]["late"])
        self.assertEqual(tasks[11]["hand_in"], ["online_upload"])
        ordered = [t["id"] for t in self.cache.tasks(1)]
        self.assertEqual(ordered[:2], [16, 11], "dated tasks first, earliest first")

    def test_course_material(self):
        self.syncer.run()
        m = self.cache.material(1)
        self.assertEqual([x["name"] for x in m["modules"]], ["Week 1", "Week 2"])
        self.assertEqual([i["title"] for i in m["modules"][0]["items"]],
                         ["Lecture 1 slides", "Hand-in 1", "Exercises.pdf", "Old notes.pdf", "Lab rules"])
        self.assertEqual(m["modules"][0]["items"][1]["due_at"], "2026-12-20T22:59:00Z")
        week2 = m["modules"][1]["items"]
        self.assertEqual([i["page_url"] for i in week2], ["reading-guide"], "big module's items fetched")
        self.assertTrue(week2[0]["locked"])
        self.assertEqual([p["title"] for p in m["pages"]], ["Start here", "Lab rules", "Reading guide"],
                         "front page first; pages only linked from modules too")
        files = {f["name"]: f for f in m["files"]}
        self.assertEqual(set(files), {"Lecture 1.pdf", "Syllabus.pdf", "Exercises.pdf", "Old notes.pdf"})
        self.assertEqual(files["Exercises.pdf"]["size"], 999, "module file fetched on its own")
        self.assertEqual(files["Exercises.pdf"]["folder"], "Lectures")
        self.assertTrue(files["Old notes.pdf"]["locked"], "a file Canvas won't show is listed as locked")
        self.assertNotIn("courses/1/files/701", self.fake.calls, "files already listed aren't fetched again")
        self.assertEqual(files["Lecture 1.pdf"]["folder"], "Lectures")
        self.assertEqual(files["Syllabus.pdf"]["folder"], "")
        self.assertEqual(files["Lecture 1.pdf"]["content_type"], "application/pdf")
        ann = m["announcements"][0]
        self.assertEqual(ann["author"], "Teacher")
        self.assertTrue(ann["excerpt"].startswith("Hello class!"))
        self.assertLessEqual(len(ann["excerpt"]), sync.EXCERPT_CHARS + 1)
        self.assertEqual([c for c in self.cache.courses() if c["id"] == 1][0]["notes"], [])

    def test_html_text(self):
        self.assertEqual(sync.html_text("<p>One <b>bold</b>!</p><p>Two</p><script>x()</script>&amp; more"),
                         "One bold! Two & more")
        self.assertEqual(sync.html_text(None), "")

    def test_closed_area_is_noted_and_the_rest_kept(self):
        self.fake.data["courses/1/files"] = CanvasError(403, "https://canvas.example/api/v1/courses/1/files")
        self.fake.data["courses/1/folders"] = CanvasError(403, "https://canvas.example/api/v1/courses/1/folders")
        self.syncer.run()
        course = [c for c in self.cache.courses() if c["id"] == 1][0]
        self.assertIsNone(course["error"])
        self.assertTrue(any("Files" in n for n in course["notes"]))
        m = self.cache.material(1)
        self.assertEqual(sorted(f["name"] for f in m["files"]), ["Exercises.pdf", "Lecture 1 slides", "Old notes.pdf"],
                         "files linked from modules are still listed")
        self.assertEqual(len(m["modules"]), 2)

    def test_area_error_keeps_earlier_material(self):
        self.syncer.run()
        self.fake.data["courses/1/pages"] = CanvasError(500, "https://canvas.example/api/v1/courses/1/pages")
        self.syncer.run()
        course = [c for c in self.cache.courses() if c["id"] == 1][0]
        self.assertIn("500", course["error"])
        m = self.cache.material(1)
        self.assertEqual(len(m["pages"]), 3)
        self.assertEqual(len(m["files"]), 4)

    def test_finished_course_refetched_when_sync_grows(self):
        self.syncer.run()
        with self.cache.connect() as db:  # as if synced by the older app, which only fetched tasks
            db.execute("UPDATE course_sync SET sync_version = 1 WHERE course_id = 3")
        self.syncer.run()
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/3/assignments"), 2)
        self.assertEqual(self.fake.calls.count("courses/3/modules"), 2)

    def test_old_cache_file_gets_new_columns(self):
        import sqlite3
        path = Path(self.tmp.name) / "old.sqlite3"
        db = sqlite3.connect(str(path))
        db.execute("CREATE TABLE course_sync (course_id INTEGER PRIMARY KEY, synced_at REAL, error TEXT)")
        db.execute("INSERT INTO course_sync VALUES (3, 1.0, NULL)")
        db.commit()
        db.close()
        old = Cache(path)
        with old.connect() as conn:
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(course_sync)")}
        self.assertTrue({"sync_version", "notes"} <= cols)

    def test_one_course_failing_keeps_the_rest(self):
        self.syncer.run()
        status = self.syncer.status()
        self.assertIsNone(status["error"])
        self.assertEqual(status["failed"], 1)
        self.assertEqual(status["done"], status["total"])
        courses = {c["id"]: c for c in self.cache.courses()}
        self.assertIn("403", courses[2]["error"])
        self.assertIsNone(courses[1]["error"])

    def test_failed_course_keeps_earlier_tasks(self):
        self.fake.data["courses/2/assignments"] = [assignment(21, "Lab report")]
        self.syncer.run()
        self.fake.data["courses/2/assignments"] = CanvasError("network error", "x")
        self.syncer.run()
        self.assertEqual([t["id"] for t in self.cache.tasks(2)], [21])
        self.assertTrue({c["id"]: c for c in self.cache.courses()}[2]["error"])

    def test_finished_courses_fetched_once(self):
        self.syncer.run()
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/3/assignments"), 1)
        self.assertEqual(self.fake.calls.count("courses/1/assignments"), 2)

    def test_removed_course_disappears(self):
        self.syncer.run()
        self.fake.data["courses"] = self.fake.data["courses"][1:]
        self.fake.data["courses?completed"] = self.fake.data["courses?completed"][:1]
        self.syncer.run()
        self.assertNotIn(1, {c["id"] for c in self.cache.courses()})
        self.assertEqual(self.cache.tasks(1), [])

    def test_expired_token(self):
        self.fake.data["courses"] = SignInError("expired")
        self.syncer.run()
        status = self.syncer.status()
        self.assertIn("token", status["error"])
        self.assertFalse(status["running"])

    def test_last_sync_remembered(self):
        self.syncer.run()
        again = Syncer(self.cache, lambda: self.fake)
        self.assertIsNotNone(again.status()["finished_at"])


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.cache = Cache(Path(cls.tmp.name) / "cache.sqlite3")
        cls.syncer = Syncer(cls.cache, lambda: FakeCanvas(canvas_data()))
        cls.syncer.run()
        cls.app = app_module.App(cls.cache, cls.syncer, 0)
        cls.server = app_module.make_server(cls.app)
        cls.base = f"http://127.0.0.1:{cls.app.port}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def request(self, path, method="GET", headers=None):
        req = urllib.request.Request(self.base + path, method=method, headers=headers or {})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # straight to 127.0.0.1
        try:
            with opener.open(req, timeout=10) as resp:
                return resp.status, resp.headers, resp.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read()

    def test_page_and_assets(self):
        for path, ctype in (("/", "text/html"), ("/app.js", "javascript"), ("/style.css", "text/css")):
            status, headers, body = self.request(path)
            self.assertEqual(status, 200, path)
            self.assertIn(ctype, headers["Content-Type"])
            self.assertTrue(body)

    def test_no_files_outside_web(self):
        for path in ("/../app.py", "/%2e%2e/app.py", "/nope.html"):
            self.assertEqual(self.request(path)[0], 404, path)

    def test_courses_and_tasks(self):
        status, _, body = self.request("/api/courses")
        self.assertEqual(status, 200)
        self.assertEqual(len(json.loads(body)["courses"]), 3)
        tasks = json.loads(self.request("/api/tasks")[2])["tasks"]
        self.assertEqual({t["course_id"] for t in tasks}, {1, 3})
        one = json.loads(self.request("/api/tasks?course_id=3")[2])["tasks"]
        self.assertEqual([t["id"] for t in one], [31])
        self.assertEqual(self.request("/api/tasks?course_id=x")[0], 400)

    def test_material(self):
        status, _, body = self.request("/api/material?course_id=1")
        self.assertEqual(status, 200)
        m = json.loads(body)
        self.assertEqual(len(m["modules"]), 2)
        self.assertEqual(len(m["files"]), 4)
        self.assertNotIn(b"verifier", body, "file download links stay out of the API")
        self.assertNotIn(b"<b>", body, "announcement HTML isn't sent to the page yet")
        self.assertEqual(self.request("/api/material")[0], 400)
        self.assertEqual(json.loads(self.request("/api/material?course_id=999")[2])["modules"], [])

    def test_announcements(self):
        anns = json.loads(self.request("/api/announcements")[2])["announcements"]
        self.assertEqual([a["title"] for a in anns], ["Welcome"])
        self.assertEqual(anns[0]["course_code"], "MVE001")
        self.assertEqual(json.loads(self.request("/api/announcements?since=2027-01-01")[2])["announcements"], [])
        self.assertEqual(self.request("/api/announcements?limit=x")[0], 400)

    def test_status(self):
        body = json.loads(self.request("/api/status")[2])
        self.assertFalse(body["sync"]["running"])
        self.assertIn("base_url", body)

    def test_sync_needs_header(self):
        self.assertEqual(self.request("/api/sync", "POST")[0], 403)
        status, _, body = self.request("/api/sync", "POST", {"X-Canvas-App": "1"})
        self.assertEqual(status, 202)
        self.assertIn("started", json.loads(body))

    def test_other_host_refused(self):
        self.assertEqual(self.request("/api/courses", headers={"Host": "evil.example"})[0], 403)


if __name__ == "__main__":
    import logging
    logging.disable(logging.WARNING)  # the expected per-course failures would clutter the output
    unittest.main(verbosity=2)
