"""Offline tests for the Canvas study app: a fake Canvas, a temporary cache and the real web server.

    python test_app.py
"""
import json
import os
import re
import sys
import tempfile
import time
import threading
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from unittest import mock

# The tests must never touch your real token, AI keys or data: point every path at a throwaway folder before the
# app's modules read them (a "Forget my data" test once deleted the real AI key file this way).
_SANDBOX = Path(tempfile.mkdtemp(prefix="canvas-app-tests-"))
os.environ["CANVAS_TOKEN_FILE"] = str(_SANDBOX / ".canvas_token")
os.environ["CANVAS_APP_DATA"] = str(_SANDBOX / "data")
for _name in ("CANVAS_TOKEN", "CANVAS_AI_KEY", "CANVAS_BASE_URL"):
    os.environ.pop(_name, None)
os.environ["CANVAS_APP_NO_UPDATE_CHECK"] = "1"
os.environ["CANVAS_APP_NO_TRASH"] = "1"  # deleted downloads are removed outright, not put in your Recycle Bin
os.environ["CANVAS_APP_INDEX_INLINE"] = "1"  # downloads' text is read for search right away, not in a thread

import app as app_module
import content
import office
import relevance
import settings
import sync
from cache import Cache, is_updated
from files import FileError, Files
from settings import CanvasError, SignInError
from sync import Syncer

BASE = "https://canvas.example"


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
        self.writes = []  # changes the app asked Canvas to make

    def get(self, path, params=None):
        self.calls.append(path)
        value = self.data.get(path)
        if value is None:
            raise CanvasError(404, "https://canvas.example/api/v1/" + path, "not found")
        if isinstance(value, Exception):
            raise value
        return value

    def get_all(self, path, params=None):
        params = params or {}
        key = path + ("?completed" if params.get("enrollment_state") == "completed" else "")
        if path.endswith("discussion_topics") and "only_announcements" not in params:
            key = path + "?discussions"  # the same address lists discussions without the parameter
        self.calls.append(key)
        value = self.data.get(key, [])
        if isinstance(value, Exception):
            raise value
        return value

    def send(self, method, path, data=None):
        self.writes.append((method, path, data))
        mine = self.data.setdefault("users/self/groups", [])
        gid = int(path.split("/")[1])
        if method == "POST":
            group = next(g for g in self.data["courses/1/groups"] if g["id"] == gid)
            mine.append(dict(group, members_count=group["members_count"] + 1))
            self.data[f"groups/{gid}/users"] = [{"name": "Me"}]
        else:
            mine[:] = [g for g in mine if g["id"] != gid]
        return {}

    def read_range(self, url, start, length):
        """Like canvas_api.Canvas.read_range: part of a file, never more than asked for."""
        data = self.data["downloads"][url]
        self.calls.append(f"range {url} {start} {length}")
        part = data[start:] if start < 0 else data[start:start + length]
        return part[:length], len(data)

    def download(self, url, dest, size=None):
        self.calls.append("download " + url)
        Path(dest).parent.mkdir(parents=True, exist_ok=True)
        Path(dest).write_bytes(self.data["downloads"][url])
        return "downloaded"


def canvas_data():
    return {
        "courses": [
            {"id": 1, "name": "Linear Algebra", "course_code": "MVE001", "term": {"name": "HT26", "start_at": "2026-09-01"},
             "enrollments": [{"type": "student", "computed_current_score": 87.5, "computed_current_grade": "4"}]},
            {"id": 2, "name": "Physics", "course_code": "FFY002", "term": {"name": "HT26", "start_at": "2026-09-01"},
             "hide_final_grades": True, "enrollments": [{"type": "student"}]},
            {"id": 9, "access_restricted_by_date": True},  # no name: hidden from students by date
        ],
        "courses?completed": [
            {"id": 3, "name": "Old Course", "course_code": "OLD003", "term": {"name": "VT25", "start_at": "2025-01-15"}},
            {"id": 1, "name": "Linear Algebra"},  # also current: listed once
        ],
        "courses/1/assignments": [
            assignment(11, "Hand-in 1", due="2026-12-20T22:59:00Z",
                       description='<p>Read <a href="/courses/1/pages/reading-guide">the guide</a> and the '
                                   '<a href="https://canvas.example/courses/1/files/701/download">slides</a>.</p>'
                                   '<script>alert(1)</script><img src="x" onerror="alert(2)">',
                       rubric=[{"id": "c1", "description": "Correctness", "points": 5,
                                "ratings": [{"id": "r1", "description": "Full marks", "points": 5},
                                            {"id": "r2", "description": "Some errors", "points": 3}]}]),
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
        "courses/1": {"id": 1, "syllabus_body": '<h2>Grading</h2><p>See <a href="/courses/1/quizzes/41">the warm-up</a>.</p>'},
        "courses/1/quizzes": [
            {"id": 41, "title": "Warm-up quiz", "quiz_type": "practice_quiz", "question_count": 5, "allowed_attempts": -1,
             "points_possible": 5, "description": "<p>Practice on vectors</p>"},
            {"id": 42, "title": "Graded quiz", "quiz_type": "assignment", "assignment_id": 11, "time_limit": 30,
             "points_possible": 10},
        ],
        "courses/1/quizzes/41/submissions": {"quiz_submissions": [
            {"attempt": 2, "user_id": 5, "score": 4, "kept_score": 4, "finished_at": "2026-11-02T10:00:00Z", "workflow_state": "complete"}]},
        "courses/1/discussion_topics?discussions": [
            {"id": 61, "title": "Questions about vectors", "message": "<p>Ask here</p>", "author": {"display_name": "Teacher"},
             "discussion_subentry_count": 2, "last_reply_at": "2026-11-03T09:00:00Z", "unread_count": 1},
            {"id": 62, "title": "Post first", "message": "<p>Introduce yourself</p>", "discussion_subentry_count": 4},
        ],
        "courses/1/discussion_topics/61/view": {
            "participants": [{"id": 5, "display_name": "Ada <script>"}, {"id": 6, "display_name": "Bo"}],
            "view": [{"id": 1, "user_id": 5, "message": "<p>What is a basis?</p>", "created_at": "2026-11-02T08:00:00Z",
                      "replies": [{"id": 2, "user_id": 6, "message": "<p>A spanning set, independent.</p>",
                                   "created_at": "2026-11-03T09:00:00Z"}]}]},
        "courses/1/discussion_topics/62/view": CanvasError(403, "x", "post first"),
        "users/self/groups": [{"id": 71, "name": "Lab group 3", "course_id": 1, "members_count": 2,
                               "join_level": "invitation_only"}],
        "groups/71/users": [{"name": "Bo"}, {"name": "Ada"}],
        "courses/1/groups": [
            {"id": 71, "name": "Lab group 3", "members_count": 2, "join_level": "invitation_only"},
            {"id": 72, "name": "Project team A", "course_id": 1, "members_count": 1, "max_membership": 4,
             "join_level": "parent_context_auto_join"},
            {"id": 73, "name": "Project team B", "members_count": 4, "max_membership": 4,
             "join_level": "parent_context_auto_join"},
        ],
        "courses/1/users": [
            {"id": 5, "name": "Ada Lovelace", "sortable_name": "Lovelace, Ada", "enrollments": [{"type": "StudentEnrollment"}]},
            {"id": 6, "name": "Teach Er", "sortable_name": "Er, Teach", "enrollments": [{"type": "TeacherEnrollment"}]},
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
            {"id": 701, "folder_id": 902, "display_name": "Lecture 1.pdf", "size": 5,
             "content-type": "application/pdf", "updated_at": "2026-09-02T08:00:00Z", "modified_at": "2026-09-02T08:00:00Z",
             "url": "https://canvas.example/files/701/download?download_frd=1&verifier=SECRET"},
            {"id": 702, "folder_id": 901, "display_name": "Syllabus.pdf", "size": 2000},
        ],
        "courses/1/files/703": {"id": 703, "folder_id": 902, "display_name": "Exercises.pdf", "size": 999,
                                "updated_at": "2026-10-01T08:00:00Z"},
        "courses/1/pages/reading-guide": {"url": "reading-guide", "title": "Reading guide", "updated_at": "2026-11-01T10:00:00Z",
                                          "body": '<p>See <a href="/courses/1/files/702">the syllabus</a>.</p>'},
        "courses/1/pages/start": {"url": "start", "title": "Start here", "body": "<h2>Welcome</h2>", "front_page": True},
        "courses/1/pages/lab-rules": {"url": "lab-rules", "title": "Lab rules", "updated_at": "2026-09-05T10:00:00Z",
                                      "body": '<p>Rules</p><img src="/courses/1/files/705/preview" alt="lab photo">'},
        "courses/1/students/submissions": [
            {"assignment_id": 11, "user_id": 5, "workflow_state": "graded", "score": 7, "grade": "7",
             "submitted_at": "2026-12-19T10:00:00Z", "submission_type": "online_upload", "attempt": 1,
             "attachments": [{"display_name": "answer.pdf", "size": 100,
                              "url": "https://canvas.example/files/9/download?verifier=SUBMISSION"}],
             "submission_comments": [{"author_name": "Teacher", "comment": "Good work", "created_at": "2026-12-20T10:00:00Z",
                                      "attachments": [{"display_name": "notes.pdf"}]}],
             "rubric_assessment": {"c1": {"points": 3, "rating_id": "r2", "comments": "Check step 2"}}},
            {"assignment_id": 13, "user_id": 5, "workflow_state": "unsubmitted"},  # not a task: left out
        ],
        "courses/1/files/701": {"id": 701, "display_name": "Lecture 1.pdf", "size": 5, "updated_at": "2026-09-02T08:00:00Z",
                                "modified_at": "2026-09-02T08:00:00Z",
                                "url": "https://canvas.example/files/701/download?verifier=V1"},
        "courses/1/files/702": {"id": 702, "display_name": "Syllabus.pdf", "size": 2000, "locked_for_user": True},
        "courses/1/files/705": {"id": 705, "display_name": "photo.png", "size": 4, "content-type": "image/png",
                                "url": "https://canvas.example/files/705/download?verifier=P"},
        "courses/1/files/706": {"id": 706, "display_name": "diagram.svg", "size": 30, "content-type": "image/svg+xml",
                                "url": "https://canvas.example/files/706/download?verifier=S"},
        "downloads": {"https://canvas.example/files/706/download?verifier=S": b"<svg><script>alert(1)</script></svg>","https://canvas.example/files/701/download?verifier=V1": b"%PDF1",
                      "https://canvas.example/files/701/download?verifier=V2": b"%PDF2!",
                      "https://canvas.example/files/705/download?verifier=P": b"\x89PNG"},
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
        self.syncer = Syncer(self.cache, lambda: self.fake, BASE)

    def tearDown(self):
        self.tmp.cleanup()

    def test_courses(self):
        self.syncer.run()
        courses = {c["id"]: c for c in self.cache.courses()}
        self.assertEqual(set(courses), {1, 2, 3})
        self.assertFalse(courses[1]["finished"])
        self.assertTrue(courses[3]["finished"])
        self.assertEqual([c["id"] for c in self.cache.courses()][-1], 3, "finished courses come last")
        self.assertEqual(courses[1]["html_url"], "https://canvas.example/courses/1")
        self.assertEqual((courses[1]["total_score"], courses[1]["total_grade"], courses[1]["total_hidden"]), (87.5, "4", 0))
        self.assertEqual((courses[2]["total_score"], courses[2]["total_hidden"]), (None, 1), "the course hides its total")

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
        self.assertEqual(content.text("<p>One <b>bold</b>!</p><p>Two</p><script>x()</script>&amp; more"),
                         "One bold! Two & more")
        self.assertEqual(content.text(None), "")

    def test_closed_area_is_noted_and_the_rest_kept(self):
        self.fake.data["courses/1/files"] = CanvasError(403, "https://canvas.example/api/v1/courses/1/files")
        self.fake.data["courses/1/folders"] = CanvasError(403, "https://canvas.example/api/v1/courses/1/folders")
        self.syncer.run()
        course = [c for c in self.cache.courses() if c["id"] == 1][0]
        self.assertIsNone(course["error"])
        self.assertTrue(any("Files" in n for n in course["notes"]))
        m = self.cache.material(1)
        self.assertEqual(sorted(f["name"] for f in m["files"]),
                         ["Exercises.pdf", "Lecture 1.pdf", "Old notes.pdf", "Syllabus.pdf"],
                         "files linked from modules, and from texts (Syllabus.pdf: only a page links it), are listed")
        self.assertEqual(len(m["modules"]), 2)

    def test_files_linked_only_from_texts(self):
        # most Chalmers courses close the Files area; a task description can link a file no module has
        self.fake.data["courses/1/files"] = CanvasError(403, "x", "closed")
        self.fake.data["courses/1/assignments"][0]["description"] += (
            '<a href="https://canvas.example/courses/1/files/708?verifier=X&wrap=1">sheet</a>'
            '<a href="/courses/1/files/799">removed</a> <a href="/courses/9/files/800">other course</a>')
        self.fake.data["courses/1/files/708"] = {"id": 708, "display_name": "Sheet 4.pdf", "size": 10,
                                                 "url": "https://canvas.example/files/708/download?verifier=Q"}
        self.syncer.run()
        self.assertEqual(self.cache.file(708)["name"], "Sheet 4.pdf")
        self.assertIsNone(self.cache.file(799), "a link to a file that's gone isn't listed")
        self.assertNotIn("courses/1/files/800", self.fake.calls, "another course's file is that course's business")
        self.assertNotIn("courses/1/files/705", self.fake.calls, "pictures are fetched when shown, not listed")
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/1/files/708"), 1, "known and recent: kept from the cache")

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

    def test_page_text_links_and_submissions(self):
        self.syncer.run()
        page = self.cache.page(1, "reading-guide")
        self.assertIn("the syllabus", page["body"])
        graph = self.cache.course_graph(1)
        links = {(l["from_type"], l["from_id"], l["to_type"], l["to_id"]) for l in graph["links"]}
        self.assertIn(("task", "11", "page", "reading-guide"), links)
        self.assertIn(("task", "11", "file", "701"), links)
        self.assertIn(("page", "reading-guide", "file", "702"), links)
        self.assertIn(("page", "lab-rules", "file", "705"), links)
        task = self.cache.task(11)
        self.assertEqual(json.loads(task["submission_raw"])["submission_comments"][0]["comment"], "Good work")
        self.assertIsNone(self.cache.task(13))

    def test_unchanged_pages_not_fetched_again(self):
        self.syncer.run()
        first = self.fake.calls.count("courses/1/pages/reading-guide")
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/1/pages/reading-guide"), first, "unchanged: kept")
        self.assertEqual(self.fake.calls.count("courses/1/pages/lab-rules"), first, "module page fetched recently: kept")
        self.fake.data["courses/1/pages"][0]["updated_at"] = "2026-12-01T10:00:00Z"  # changed in Canvas
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/1/pages/reading-guide"), first + 1)

    def test_module_pages_refreshed_after_a_while(self):
        self.syncer.run()
        with self.cache.connect() as db:
            db.execute("UPDATE pages SET fetched_at = fetched_at - 13 * 3600 WHERE url = 'lab-rules'")
        before = self.fake.calls.count("courses/1/pages/lab-rules")
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/1/pages/lab-rules"), before + 1)

    def test_known_files_not_asked_about_again(self):
        self.fake.data["courses/1/files"] = CanvasError(403, "x", "closed")  # like most Chalmers courses
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/1/files/703"), 1)
        self.cache.save_download({"file_id": 701, "course_id": 1, "name": "Lecture 1.pdf", "path": "x", "size": 5,
                                  "updated_at": None, "modified_at": None, "fetched_at": 0, "old_copies": "[]"})
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/1/files/703"), 1, "known and recent: kept from the cache")
        self.assertEqual(self.fake.calls.count("courses/1/files/701"), 2, "downloaded: always checked for updates")
        self.assertEqual(self.cache.file(703)["name"], "Exercises.pdf")
        self.assertEqual(self.cache.file(703)["folder"], "Lectures")
        self.assertTrue(self.cache.file(704)["locked"], "a hidden file stays hidden")
        # a newer version of the downloaded file is noticed on the next sync
        self.fake.data["courses/1/files/701"] = dict(self.fake.data["courses/1/files/701"], size=6)
        self.syncer.run()
        self.assertEqual([f["id"] for f in self.cache.updated_files()], [701])
        with self.cache.connect() as db:  # after a few days, known files are asked about again
            db.execute("UPDATE files SET fetched_at = fetched_at - 4 * 86400")
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/1/files/703"), 2)

    def test_progress(self):
        self.fake.data["courses/1/files"] = CanvasError(403, "x", "closed")
        seen = []
        sync.fetch_course(self.fake, 1, BASE, progress=lambda stage, done=0, total=0: seen.append((stage, done, total)))
        stages = [x[0] for x in seen]
        self.assertEqual(sorted(set(stages), key=stages.index), ["course lists", "pages", "quizzes", "discussions", "groups", "files"])
        self.assertIn(("files", 4, 4), seen, "701, 703 and 704 (modules) and 702 (a page) asked about one by one")
        self.syncer.run()
        self.assertEqual(self.syncer.status()["now"], [], "nothing left in progress")

    def test_plain_errors(self):
        e = CanvasError(503, "https://canvas.example/api/v1/courses/1/assignments?per_page=100", "busy")
        self.assertEqual(sync.plain_error(e), "Couldn't fetch its tasks: Canvas had a problem (error 503). "
                                              "Press Sync again in a while.")
        self.assertIn("internet connection", sync.plain_error(
            CanvasError("network error", "https://canvas.example/api/v1/courses/1/modules")))
        self.assertIn("its modules", sync.plain_error(
            CanvasError("network error", "https://canvas.example/api/v1/courses/1/modules")))
        self.assertIn("unexpected", sync.plain_error(KeyError("x")))
        self.fake.data["courses/1/assignments"] = CanvasError(500, "https://canvas.example/api/v1/courses/1/assignments")
        self.syncer.run()
        course = {c["id"]: c for c in self.cache.courses()}[1]
        self.assertTrue(course["error"].startswith("Couldn't fetch its tasks: Canvas had a problem (error 500)."))
        self.assertNotIn("canvas.example", course["error"])

    def test_old_cache_file(self):
        """A cache made by the first version of the app opens, gets the newer columns, and syncs."""
        import sqlite3
        path = Path(self.tmp.name) / "old.sqlite3"
        db = sqlite3.connect(str(path))
        db.executescript("""
            CREATE TABLE courses (id INTEGER PRIMARY KEY, name TEXT NOT NULL, code TEXT, term TEXT, term_start TEXT,
                                  finished INTEGER NOT NULL DEFAULT 0, html_url TEXT, raw TEXT);
            CREATE TABLE pages (course_id INTEGER NOT NULL, url TEXT NOT NULL, page_id INTEGER, title TEXT NOT NULL,
                                updated_at TEXT, front_page INTEGER NOT NULL DEFAULT 0, html_url TEXT,
                                locked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (course_id, url));
            CREATE TABLE files (id INTEGER PRIMARY KEY, course_id INTEGER NOT NULL, folder_id INTEGER, folder TEXT,
                                name TEXT NOT NULL, size INTEGER, content_type TEXT, created_at TEXT, updated_at TEXT,
                                modified_at TEXT, locked INTEGER NOT NULL DEFAULT 0);
            INSERT INTO courses (id, name, finished) VALUES (1, 'Linear Algebra', 0);
            INSERT INTO pages (course_id, url, title) VALUES (1, 'start', 'Start here');
        """)
        db.commit()
        db.close()
        old = Cache(path)
        self.assertEqual(old.courses()[0]["total_hidden"], 0)
        Syncer(old, lambda: self.fake, BASE).run()
        self.assertTrue(old.page(1, "lab-rules")["body"])
        self.assertTrue(old.search("rules"))

    def test_search(self):
        self.syncer.run()
        hits = self.cache.search("rules")
        self.assertEqual([(h["kind"], h["ref"]) for h in hits][:1], [("page", "lab-rules")])
        self.assertIn("\x02Rules\x03", hits[0]["snippet"] + hits[0]["title"], "matching words are marked")
        self.assertEqual([h["ref"] for h in self.cache.search("lecture slides")], ["701"],
                         "found by the module item's title too")
        self.assertIn("701", [h["ref"] for h in self.cache.search("lectu")], "an unfinished word")
        self.assertEqual(self.cache.search("week")[0]["kind"], "module", "a name match ranks above a place match")
        self.assertEqual(self.cache.search('"; DROP TABLE tasks; --'), [], "odd input is just words")
        self.assertEqual(self.cache.search(""), [])
        self.assertTrue(self.cache.search("rules", course_id=1))
        self.assertEqual(self.cache.search("rules", course_id=3), [])
        # a course synced again replaces its part of the index
        self.fake.data["courses/1/pages/lab-rules"]["body"] = "<p>Safety first</p>"
        with self.cache.connect() as db:
            db.execute("UPDATE pages SET fetched_at = 0 WHERE url = 'lab-rules'")
        self.syncer.run()
        self.assertEqual([h["ref"] for h in self.cache.search("safety")], ["lab-rules"])
        self.assertNotIn("lab-rules", [h["ref"] for h in self.cache.search("rules") if h["kind"] == "page"
                                       and "Rules" in h["snippet"]])

    def test_search_index_built_for_an_old_cache(self):
        self.syncer.run()
        with self.cache.connect() as db:
            db.execute("DELETE FROM search")
        self.assertTrue(Cache(self.cache.path).search("rules"), "built when the cache is opened")

    def test_syllabus_quizzes_discussions(self):
        self.syncer.run()
        self.assertIn("Grading", self.cache.syllabus(1))
        m = self.cache.material(1)
        self.assertTrue(m["has_syllabus"])
        self.assertEqual([q["title"] for q in m["quizzes"]], ["Warm-up quiz", "Graded quiz"])
        self.assertEqual(m["quizzes"][0]["results"][0]["kept_score"], 4)
        self.assertEqual(self.cache.quiz_for_task(11)["id"], 42)
        self.assertEqual([d["title"] for d in m["discussions"]], ["Questions about vectors", "Post first"])
        self.assertEqual(self.cache.discussion(62)["view"], "", "Canvas hides replies until you post")
        self.assertTrue(self.cache.search("basis"), "replies are searchable")
        self.assertEqual(self.cache.search("syllabus grading")[0]["kind"], "syllabus")
        # the next sync asks only for what may have changed
        before = (self.fake.calls.count("courses/1/discussion_topics/61/view"),
                  self.fake.calls.count("courses/1/quizzes/41/submissions"))
        self.syncer.run()
        self.assertEqual((self.fake.calls.count("courses/1/discussion_topics/61/view"),
                          self.fake.calls.count("courses/1/quizzes/41/submissions")), before)
        self.fake.data["courses/1/discussion_topics?discussions"][0]["discussion_subentry_count"] = 3  # a new reply
        self.syncer.run()
        self.assertEqual(self.fake.calls.count("courses/1/discussion_topics/61/view"), before[0] + 1)

    def test_groups(self):
        self.syncer.run()
        groups = {g["id"]: g for g in self.cache.groups(1)}
        self.assertTrue(groups[71]["mine"])
        self.assertEqual(groups[71]["members"], ["Ada", "Bo"])
        self.assertTrue(groups[72]["joinable"])
        self.assertFalse(groups[73]["joinable"], "full")
        self.assertFalse(groups[71]["joinable"], "teachers choose")
        self.assertEqual(self.fake.writes, [], "a sync never changes anything in Canvas")

    def test_no_other_code_sends_changes(self):
        """Joining and leaving groups (groups.py), taking quizzes (quizzes.py) and handing in (handin.py) are the
        only changes the app may make in Canvas."""
        here = Path(__file__).parent
        for path in here.glob("*.py"):
            if path.name in ("test_app.py", "groups.py", "quizzes.py", "handin.py"):
                continue
            text = path.read_text(encoding="utf-8")
            self.assertNotIn(".send(", text, f"{path.name} must not send changes to Canvas")
            self.assertNotIn(".upload_file(", text, f"{path.name} must not upload to Canvas")
            self.assertNotIn("urlopen", text, f"{path.name} must use the Canvas client")
        sends = Path(here / "groups.py").read_text(encoding="utf-8").count(".send(")
        self.assertEqual(sends, 2, "join and leave only")
        sends = Path(here / "quizzes.py").read_text(encoding="utf-8").count(".send(")
        self.assertEqual(sends, 3, "start an attempt, save answers, turn in")
        sends = Path(here / "handin.py").read_text(encoding="utf-8").count(".send(")
        self.assertEqual(sends, 2, "ask for an upload address, hand in")

    def test_closed_external_tool(self):
        from datetime import datetime, timezone
        now = datetime(2026, 12, 18, tzinfo=timezone.utc)
        mobius = {"submission_types": ["external_tool"], "locked_for_user": True, "due_at": "2026-12-01T22:59:00Z"}
        self.assertEqual(sync.status(mobius, now), "closed")
        self.assertEqual(sync.status(dict(mobius, locked_for_user=False), now), "todo", "still open in Canvas")
        self.assertEqual(sync.status(dict(mobius, due_at="2027-01-01T00:00:00Z"), now), "todo", "not due yet")
        self.assertEqual(sync.status(dict(mobius, submission={"score": 1}), now), "graded")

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


class ContentTests(unittest.TestCase):
    def resolve(self, info, use):
        if info["kind"] == "file":
            return f"/files/{info['id']}/image" if use == "image" else f"/#/file/{info['id']}"
        if info["kind"] == "page" and use == "link":
            return f"/#/course/{info['course_id']}/page/{info['url']}"
        return None

    def clean(self, body):
        return content.clean(body, BASE, self.resolve)

    def test_dangerous_things_removed(self):
        out = self.clean('<p onclick="x()">Hi<script>alert(1)</script></p><style>p{}</style>'
                         '<a href="javascript:alert(1)">bad</a><img src="x" onerror="alert(2)">'
                         '<form action="/x"><input name="q"></form><object data="x"></object>'
                         '<svg><script>alert(3)</script></svg><a href="data:text/html,hi">data</a>')
        for bad in ("script", "onclick", "onerror", "javascript", "<style", "<form", "<input", "<object", "<svg", "data:text"):
            self.assertNotIn(bad, out)
        self.assertIn("<p>Hi</p>", out)

    def test_links_point_into_the_app(self):
        out = self.clean('<a href="/courses/1/files/7/download?wrap=1">notes</a> '
                         '<a href="https://canvas.example/courses/1/pages/intro">intro</a> '
                         '<a href="/courses/1/assignments/5">task</a> <a href="https://example.org/x">site</a>')
        self.assertIn('href="/#/file/7" target="_top"', out)
        self.assertIn('href="/#/course/1/page/intro" target="_top"', out)
        self.assertIn('href="https://canvas.example/courses/1/assignments/5" target="_blank"', out, "unknown: to Canvas")
        self.assertIn('href="https://example.org/x" target="_blank" rel="noopener noreferrer"', out)

    def test_pictures_and_videos(self):
        out = self.clean('<img src="/courses/1/files/8/preview" alt="graph">'
                         '<img src="/equation_images/x%5E2" alt="x^2">'
                         '<img src="/users/3/files/9/preview" alt="other">'
                         '<img src="http://plain.example/a.png" alt="insecure">'
                         '<iframe src="https://play.chalmers.se/embed/1" title="Lecture 3"></iframe>')
        self.assertIn('src="/files/8/image"', out)
        self.assertIn('src="https://canvas.example/equation_images/x%5E2"', out)
        self.assertIn('src="/files/9/image"', out)
        self.assertIn("[insecure]", out, "a picture that can't be shown keeps its description")
        self.assertIn("Lecture 3 (opens in a new tab)", out)
        self.assertNotIn("<iframe", out)

    def test_styles_and_broken_html(self):
        out = self.clean('<p style="color:red; text-align:center; background:url(x)">a<b>b<i>c</p><table><tr><td>1')
        self.assertIn('style="text-align: center"', out)
        self.assertNotIn("color", out)
        self.assertNotIn("url(", out)
        self.assertEqual(out.count("<b>"), out.count("</b>"))
        self.assertTrue(out.endswith("</table>"))

    def test_links_found(self):
        found = content.links('<a href="/courses/1/files/7">a</a><img src="/courses/1/files/8/preview">'
                              '<a href="/courses/1/pages/intro#part">b</a><a href="/courses/1/quizzes/4">c</a>'
                              '<a href="/courses/1/files?preview=9">d</a><a href="/courses/1/files/7/download">again</a>'
                              '<a href="/courses/1/modules/items/55">e</a><a href="https://example.org">f</a>', BASE)
        kinds = [(f["kind"], f.get("id") or f.get("url"), f["as"]) for f in found]
        self.assertEqual(kinds, [("file", 7, "link"), ("file", 8, "image"), ("page", "intro", "link"),
                                 ("quiz", 4, "link"), ("file", 9, "link"), ("module_item", 55, "link"),
                                 ("url", "https://example.org", "link")])


class RelevanceTests(unittest.TestCase):
    def graph(self):
        files = [{"id": i, "name": n, "folder": "", "size": 1, "content_type": "", "created_at": None,
                  "updated_at": None, "modified_at": None, "locked": 0}
                 for i, n in [(1, "Uppgift 3.pdf"), (2, "Uppgift 2.pdf"), (3, "Lab-PM.pdf"), (4, "Formelblad.pdf"),
                              (5, "Random.pdf"), (6, "Uppgift 3.pdf"), (7, "Brandsäkerhet regler.pdf")]]
        pages = [{"url": "info", "title": "Information om inlämningar", "updated_at": None, "locked": 0},
                 {"url": "guide", "title": "Guide", "updated_at": None, "locked": 0}]
        items = [  # module 1: two parts; the task sits in the second
            {"id": 10, "module_id": 1, "position": 1, "indent": 0, "title": "Intro", "type": "SubHeader", "content_id": None, "page_url": None, "due_at": None},
            {"id": 11, "module_id": 1, "position": 2, "indent": 0, "title": "Random", "type": "File", "content_id": 5, "page_url": None, "due_at": None},
            {"id": 12, "module_id": 1, "position": 3, "indent": 0, "title": "Hand-ins", "type": "SubHeader", "content_id": None, "page_url": None, "due_at": None},
            {"id": 13, "module_id": 1, "position": 4, "indent": 0, "title": "Inl. uppg. 3", "type": "Assignment", "content_id": 100, "page_url": None, "due_at": None},
            {"id": 14, "module_id": 1, "position": 5, "indent": 0, "title": "Formelblad", "type": "File", "content_id": 4, "page_url": None, "due_at": None},
            {"id": 15, "module_id": 2, "position": 1, "indent": 0, "title": "Guide", "type": "Page", "content_id": None, "page_url": "guide", "due_at": None},
            {"id": 16, "module_id": 2, "position": 2, "indent": 0, "title": "Lab-PM", "type": "File", "content_id": 3, "page_url": None, "due_at": None},
        ]
        links = [{"from_type": "task", "from_id": "100", "to_type": "page", "to_id": "info", "as_image": 0},
                 {"from_type": "page", "from_id": "info", "to_type": "file", "to_id": "1", "as_image": 0},
                 {"from_type": "task", "from_id": "100", "to_type": "page", "to_id": "guide", "as_image": 0}]
        return {"files": files, "pages": pages, "items": items, "links": links,
                "modules": [{"id": 1, "name": "Week 3", "position": 1, "unlock_at": None},
                            {"id": 2, "name": "Labs", "position": 2, "unlock_at": None}], "tasks": []}

    def test_rules(self):
        task = {"id": 100, "name": "Inl. uppg. 3", "due_at": None, "quiz_id": None, "discussion_id": None}
        out = relevance.suggest(task, self.graph())
        main = {(c["type"], c.get("id") or c.get("url")): c for c in out["main"]}
        self.assertIn("Linked from the task", main[("page", "info")]["reasons"])
        self.assertTrue(any("which the task links to" in r for r in main[("file", 1)]["reasons"]), "one step away")
        self.assertTrue(any("Same part of module" in r for r in main[("file", 4)]["reasons"]))
        self.assertTrue(any("Next to “Guide”" in r for r in main[("file", 3)]["reasons"]))
        self.assertNotIn(("file", 5), main, "other part of the module, no other reason")
        self.assertNotIn(("file", 2), main, "wrong number")
        self.assertNotIn(("file", 6), main, "same name as file 1: shown once")
        self.assertEqual(out["main"][0]["url"], "info", "strongest first")

    def test_names(self):
        self.assertEqual(relevance.tokens("Inl. uppg. 3 - Möbius"), ({"uppg", "mobius"}, {3}, set()))
        self.assertEqual(relevance.tokens("Dugga2023-lösningar.pdf"), ({"dugga", "losn"}, set(), {2023}))
        task = {"id": 200, "name": "Test i brandsäkerhet", "due_at": None, "quiz_id": None, "discussion_id": None}
        g = self.graph()
        g["files"].append({"id": 8, "name": "Säkerhet.pdf", "folder": "", "size": 1, "content_type": "",
                           "created_at": None, "updated_at": None, "modified_at": None, "locked": 0})
        out = relevance.suggest(task, g)
        names = {c["name"]: c for c in out["main"] + out["maybe"]}
        self.assertIn("Säkerhet.pdf", names, "Swedish compound words match")
        self.assertIn("“Säkerhet”", names["Säkerhet.pdf"]["reasons"][0], "reasons quote the name as written")


    def test_same_folder(self):
        """GitHub issue 1: the lab's zips sit in the same Canvas folder as the lab instructions, with no other clue."""
        task = {"id": 100, "name": "Inl. uppg. 3", "due_at": None, "quiz_id": None, "discussion_id": None}
        g = self.graph()
        def file(i, name, folder):
            return {"id": i, "name": name, "folder": folder, "size": 1, "content_type": "", "created_at": None,
                    "updated_at": None, "modified_at": None, "locked": 0}
        g["files"][0]["folder"] = "02 Lab"  # "Uppgift 3.pdf", found through the linked page
        g["files"] += [file(20, "MatlabAndSimulink.zip", "02 Lab"), file(21, "ReportsTemplates.zip", "02 Lab")]
        g["files"] += [file(30 + i, f"Other {i}.pdf", "Big folder") for i in range(25)]
        g["files"][1]["folder"] = "Big folder"
        out = relevance.suggest(task, g, wide=True)
        maybe = {c["name"]: c for c in out["maybe"]}
        self.assertIn("MatlabAndSimulink.zip", maybe)
        self.assertIn("“02 Lab”", maybe["ReportsTemplates.zip"]["reasons"][0])
        self.assertFalse(any(c["name"].startswith("Other") for c in out["all"]), "big folders say nothing")
        g["files"][0]["folder"] = ""
        self.assertNotIn("MatlabAndSimulink.zip", {c["name"] for c in relevance.suggest(task, g, wide=True)["all"]},
                         "nor does the top level")

    def test_ai_sees_the_folder(self):
        import ai
        prompt, _ = ai.build_prompt({"name": "Lab 2"}, "", [{"type": "file", "name": "x.zip", "folder": "02 Lab",
                                                              "reasons": [], "score": 15}])
        self.assertIn("folder: 02 Lab", prompt)

def make_pdf(content, compress=False, cmap=None, font_type="Type1"):
    """A small real PDF with one page whose content stream is `content` (bytes). cmap: a ToUnicode table."""
    import zlib
    def stream(data):
        if compress:
            data = zlib.compress(data)
            return b"<< /Length %d /Filter /FlateDecode >>\nstream\n" % len(data) + data + b"\nendstream"
        return b"<< /Length %d >>\nstream\n" % len(data) + data + b"\nendstream"
    font = b"<< /Type /Font /Subtype /" + font_type.encode() + b" /BaseFont /Helvetica"
    font += (b" /ToUnicode 6 0 R >>" if cmap else b" /Encoding /WinAnsiEncoding >>")
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> "
            b"/Contents 4 0 R >>", stream(content), font]
    if cmap:
        objs.append(stream(cmap))
    out = b"%PDF-1.4\n"
    for n, body in enumerate(objs, 1):
        out += b"%d 0 obj\n" % n + body + b"\nendobj\n"
    return out + b"trailer\n<< /Root 1 0 R >>\n%%EOF\n"


class PdfTextTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def write(self, data, name="x.pdf"):
        path = Path(self.tmp.name) / name
        path.write_bytes(data)
        return path

    def test_plain_text(self):
        import pdftext
        pdf = make_pdf(rb"BT /F1 12 Tf 72 700 Td (Lab 2: Receptsok) Tj 0 -14 Td [(Use the files in) -250 "
                       rb"(ReportsTemplates.zip)] TJ T* (Due \(soon\)) Tj ET")
        self.assertEqual(pdftext.text(self.write(pdf)),
                         "Lab 2: Receptsok\nUse the files in ReportsTemplates.zip\nDue (soon)")

    def test_compressed_with_font_table(self):
        """Word and LaTeX: compressed streams, two-byte codes and a ToUnicode table (here for å, ä, ö)."""
        import pdftext
        cmap = (b"/CIDInit /ProcSet findresource begin 1 begincodespacerange <0000> <FFFF> endcodespacerange "
                b"3 beginbfchar <0001> <00E5> <0002> <00E4> <0003> <00F6> endbfchar "
                b"1 beginbfrange <0010> <0012> <0041> endbfrange endcmap")
        pdf = make_pdf(b"BT /F1 1 Tf 12 0 0 12 72 700 Tm <0010001100120001> Tj 12 0 0 12 72 686 Tm <00020003> Tj ET",
                       compress=True, cmap=cmap, font_type="Type0")
        self.assertEqual(pdftext.text(self.write(pdf)), "ABCå\näö")

    def test_not_a_pdf_and_scans(self):
        import pdftext, filetext
        with self.assertRaises(pdftext.PDFError):
            pdftext.text(self.write(b"hello", "fake.pdf"))
        self.assertEqual(filetext.text(self.write(b"hello", "fake2.pdf"), "fake2.pdf"), "", "unreadable: no text")
        self.assertEqual(pdftext.text(self.write(make_pdf(b"q 100 0 0 100 0 0 cm Q"))), "", "a page with no text")

    def test_other_kinds(self):
        import filetext, zipfile
        z = Path(self.tmp.name) / "lab.zip"
        with zipfile.ZipFile(z, "w") as f:
            f.writestr("lab/model.slx", "x")
            f.writestr("lab/run.m", "y")
        self.assertEqual(filetext.text(z, "lab.zip"), "Files in this zip: lab/model.slx; lab/run.m")
        self.assertEqual(filetext.text(self.write("x = 1;  % å\n\nplot(x)".encode(), "a.m"), "a.m"), "x = 1; % å plot(x)")
        self.assertEqual(filetext.text(self.write(b"\x00", "a.exe"), "a.exe"), "")
        self.assertEqual(len(filetext.text(self.write(b"word " * 5000, "long.txt"), "long.txt", 100)), 100)



def zip_of_names(names, comment=b""):
    import io, zipfile
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for n in names:
            z.writestr(n, os.urandom(2000))  # random: doesn't compress, so the table sits far from the start
        z.comment = comment
    return buf.getvalue()


class ZipNamesTests(unittest.TestCase):
    def reader(self, data):
        reads = []
        def read_range(start, n):
            reads.append(n)
            part = data[start:] if start < 0 else data[start:start + n]
            return part[:n], len(data)
        return read_range, reads

    def test_names_from_the_end_only(self):
        import zipnames
        names = [f"lab2/part{i}/run.m" for i in range(60)] + ["lab2/", "ReportsTemplates/rapport.docx", "Rä.txt"]
        data = zip_of_names(names)
        read_range, reads = self.reader(data)
        self.assertGreater(len(data), zipnames.TAIL, "a zip bigger than what's read")
        got = zipnames.peek(read_range)
        self.assertEqual(got, [n for n in names if not n.endswith("/")])
        self.assertEqual(reads, [zipnames.TAIL], "one request, for the end only")

    def test_big_table_of_contents(self):
        """A table of contents longer than the first read: one more request for exactly the table."""
        import zipnames
        names = [f"folder-with-a-long-name-{i:04}/" + "x" * 120 + f"{i}.txt" for i in range(450)]
        data = zip_of_names(names)
        read_range, reads = self.reader(data)
        self.assertEqual(len(zipnames.peek(read_range)), zipnames.MAX_NAMES)
        self.assertEqual(len(reads), 2)
        self.assertLess(sum(reads), 200_000)

    def test_not_a_zip(self):
        import zipnames
        with self.assertRaises(zipnames.ZipNamesError):
            zipnames.peek(self.reader(b"just some text" * 100)[0])
        self.assertEqual(zipnames.summary(["a.m", "b.m", "c.m"], 10), "a.m; b.m; … and 1 more")

    def test_rules_use_the_names_inside(self):
        task = {"id": 100, "name": "Laboration 2: filter design", "due_at": None, "quiz_id": None, "discussion_id": None}
        g = RelevanceTests.graph(None)
        g["files"].append({"id": 40, "name": "material.zip", "folder": "", "size": 1, "content_type": "",
                           "created_at": None, "updated_at": None, "modified_at": None, "locked": 0,
                           "zip_names": ["laboration2/filterdesign.m", "laboration2/data.csv"]})
        out = relevance.suggest(task, g, wide=True)
        z = next(c for c in out["all"] if c.get("id") == 40)
        self.assertTrue(z["reasons"][0].startswith("Files inside match: "), z)
        g["files"][-1]["zip_names"] = ["src/main.m"]
        self.assertFalse(any(c.get("id") == 40 for c in relevance.suggest(task, g, wide=True)["all"]))

class FileTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache = Cache(Path(self.tmp.name) / "cache.sqlite3")
        self.fake = FakeCanvas(canvas_data())
        Syncer(self.cache, lambda: self.fake, BASE).run()
        self.data = Path(self.tmp.name) / "data"
        self.files = Files(self.cache, lambda: self.fake, self.data)

    def tearDown(self):
        self.tmp.cleanup()

    def test_download_and_never_overwrite(self):
        f = self.files.download(701)
        path = self.files.local_path(701)
        self.assertEqual(path.read_bytes(), b"%PDF1")
        self.assertTrue(str(path).startswith(str(self.data.resolve())))
        self.assertFalse(f["updated"])
        self.files.download(701)  # same version: nothing fetched
        self.assertEqual(self.fake.calls.count("download https://canvas.example/files/701/download?verifier=V1"), 1)
        # Canvas gets a new version: sync marks it updated, the local file stays as it was
        self.fake.data["courses/1/files"][0].update(size=6, modified_at="2026-12-10T08:00:00Z")
        Syncer(self.cache, lambda: self.fake, BASE).run()
        self.assertTrue(self.cache.file(701)["updated"])
        self.assertEqual([x["id"] for x in self.cache.updated_files()], [701])
        self.assertEqual(path.read_bytes(), b"%PDF1", "never replaced behind your back")
        # fetching the new version keeps the old copy
        self.fake.data["courses/1/files/701"].update(size=6, modified_at="2026-12-10T08:00:00Z",
                                                     url="https://canvas.example/files/701/download?verifier=V2")
        f = self.files.download(701)
        self.assertEqual(self.files.local_path(701).read_bytes(), b"%PDF2!")
        old = json.loads(f["download"]["old_copies"])
        self.assertEqual(len(old), 1)
        self.assertEqual((self.data / old[0]).read_bytes(), b"%PDF1")
        self.assertIn("(old ", old[0])
        self.assertFalse(f["updated"])

    def test_delete_download_with_its_old_copies(self):
        self.files.download(701)
        self.fake.data["courses/1/files"][0].update(size=6, modified_at="2026-12-10T08:00:00Z")
        Syncer(self.cache, lambda: self.fake, BASE).run()
        self.fake.data["courses/1/files/701"].update(size=6, modified_at="2026-12-10T08:00:00Z",
                                                     url="https://canvas.example/files/701/download?verifier=V2")
        f = self.files.download(701)
        paths = [self.files.local_path(701)] + [self.data / r for r in json.loads(f["download"]["old_copies"])]
        self.assertTrue(all(x.exists() for x in paths))
        self.assertEqual(self.files.delete(701), {"removed": 2, "trashed": False})  # the tests skip the bin
        self.assertFalse(any(x.exists() for x in paths))
        self.assertIsNone(self.cache.file(701)["download"], "not downloaded any more")
        self.assertIsNotNone(self.cache.file(701), "still in the app's list")
        with self.assertRaises(FileError):
            self.files.delete(701)
        self.files.download(701)  # and it can be downloaded again
        self.assertEqual(self.files.local_path(701).read_bytes(), b"%PDF2!")

    def test_delete_never_leaves_the_data_folder(self):
        self.files.download(701)
        outside = Path(self.tmp.name) / "precious.txt"
        outside.write_text("keep me")
        with self.cache.connect() as db:
            db.execute("UPDATE downloads SET old_copies = ? WHERE file_id = 701", (json.dumps(["../precious.txt"]),))
        with self.assertRaises(FileError):
            self.files.delete(701)
        self.assertEqual(outside.read_text(), "keep me")

    # ---------- search inside files ----------
    def file_hits(self, text, **kw):
        return [(h["ref"], h["title"]) for h in self.cache.search(text, **kw) if h["kind"] == "filetext"]

    def test_search_inside_downloads(self):
        self.fake.data["downloads"]["https://canvas.example/files/701/download?verifier=V1"] = make_pdf(
            rb"BT /F1 12 Tf 72 700 Td (Eigenvalues of a symmetric matrix are real) Tj ET")
        # a file that isn't downloaded: its text is never read or found
        self.fake.data["courses/1/files/703"]["url"] = "https://canvas.example/files/703/download?verifier=E"
        self.fake.data["downloads"]["https://canvas.example/files/703/download?verifier=E"] = make_pdf(
            rb"BT /F1 12 Tf 72 700 Td (Gramschmidt symmetric) Tj ET")
        self.assertEqual(self.file_hits("eigenvalues"), [], "nothing before the download")
        self.files.download(701)
        hits = [h for h in self.cache.search("eigenval symmetric") if h["kind"] == "filetext"]
        self.assertEqual([(h["ref"], h["title"], h["course_id"]) for h in hits], [("701", "Lecture 1.pdf", 1)])
        self.assertIn("\x02Eigenvalues\x03", hits[0]["snippet"], "matching words are marked")
        self.assertEqual(self.file_hits("gramschmidt"), [], "not downloaded: never found")
        self.assertNotIn("download https://canvas.example/files/703/download?verifier=E", self.fake.calls)
        # "this course only"
        self.assertEqual(len(self.file_hits("eigenvalues", course_id=1)), 1)
        self.assertEqual(self.file_hits("eigenvalues", course_id=2), [])
        # a sync rebuilds the course's search rows, but your files' text stays
        Syncer(self.cache, lambda: self.fake, BASE).run()
        self.assertEqual(len(self.file_hits("eigenvalues")), 1, "still found after a sync")
        # a new version replaces the old text
        self.fake.data["courses/1/files"][0].update(size=6, modified_at="2026-12-10T08:00:00Z")
        Syncer(self.cache, lambda: self.fake, BASE).run()
        self.fake.data["courses/1/files/701"].update(size=6, modified_at="2026-12-10T08:00:00Z",
                                                     url="https://canvas.example/files/701/download?verifier=V2")
        self.fake.data["downloads"]["https://canvas.example/files/701/download?verifier=V2"] = make_pdf(
            rb"BT /F1 12 Tf 72 700 Td (Determinants and volume) Tj ET")
        self.files.download(701)
        self.assertEqual(len(self.file_hits("determinants")), 1)
        self.assertEqual(self.file_hits("eigenvalues"), [], "the old version's text is gone")
        # deleting the download takes its text away
        self.files.delete(701)
        self.assertEqual(self.file_hits("determinants"), [])
        with self.cache.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM file_search").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM file_search_done").fetchone()[0], 0)

    def test_existing_downloads_are_read_once_per_version(self):
        """Downloads from before this feature: read by catch_up (at start, in the background), once per version."""
        rel = Path("files") / "1" / "701-notes.txt"
        (self.data / rel).parent.mkdir(parents=True, exist_ok=True)
        (self.data / rel).write_text("Kirchhoff's laws for the lab", encoding="utf-8")
        self.cache.save_download({"file_id": 701, "course_id": 1, "name": "notes.txt", "path": str(rel), "size": 28,
                                  "updated_at": None, "modified_at": None, "fetched_at": 1.0, "old_copies": "[]"})
        self.assertEqual(self.file_hits("kirchhoff"), [])
        self.assertEqual(self.files.text_index.catch_up(), 1)
        self.assertEqual(self.file_hits("kirchhoff"), [("701", "notes.txt")])
        self.assertEqual(self.files.text_index.catch_up(), 0, "already read: not read again")

    def test_files_read_in_a_background_thread(self):
        self.fake.data["downloads"]["https://canvas.example/files/701/download?verifier=V1"] = make_pdf(
            rb"BT /F1 12 Tf 72 700 Td (Orthogonal projections) Tj ET")
        self.files.text_index.inline = False
        self.files.download(701)
        for _ in range(100):
            if self.file_hits("orthogonal"):
                break
            time.sleep(0.05)
        self.assertEqual(len(self.file_hits("orthogonal")), 1)
        with self.files.text_index._run:  # wait for the thread to finish before the folder is removed
            pass

    def test_locked_and_unknown_files(self):
        with self.assertRaises(FileError):
            self.files.download(702)  # locked in Canvas
        with self.assertRaises(FileError):
            self.files.download(999)  # not in the list

    def test_names_stay_inside_the_data_folder(self):
        self.fake.data["courses/1/files/701"]["display_name"] = "..\\..\\evil/../../x.pdf"
        self.files.download(701)
        path = self.files.local_path(701)
        self.assertIn(self.data.resolve(), path.parents)
        with self.assertRaises(FileError):
            self.files._abs("../outside.txt")

    def test_pictures(self):
        path, ctype = self.files.picture(705, 1)
        self.assertEqual(ctype, "image/png")
        self.assertEqual(path.read_bytes(), b"\x89PNG")
        self.files.picture(705, 1)
        self.assertEqual(self.fake.calls.count("download https://canvas.example/files/705/download?verifier=P"), 1, "cached")
        self.assertIsNone(self.files.picture(701, 1), "not a picture")
        path, ctype = self.files.picture(706, 1)
        self.assertEqual((path.suffix, ctype), (".svg", "image/svg+xml"))

    def test_show_in_folder_per_system(self):
        self.files.download(701)
        path = self.files.local_path(701)
        for platform, first in (("win32", "explorer"), ("darwin", "open"), ("linux", "xdg-open")):
            with mock.patch("files.sys.platform", platform), mock.patch("files.subprocess.Popen") as popen:
                self.files.reveal(701)
            self.assertEqual(popen.call_args[0][0][0], first)
        self.assertEqual(popen.call_args[0][0][1], str(path.parent), "Linux opens the folder")
        # a Linux without xdg-open (minimal systems, WSL): a plain message with the folder, not a crash
        with mock.patch("files.sys.platform", "linux"), \
                mock.patch("files.subprocess.Popen", side_effect=FileNotFoundError("xdg-open")):
            with self.assertRaises(FileError) as e:
                self.files.reveal(701)
        self.assertIn(str(path.parent), str(e.exception))

    def test_is_updated(self):
        self.assertTrue(is_updated({"size": 2, "modified_at": "a"}, {"size": 1, "modified_at": "a"}))
        self.assertTrue(is_updated({"size": 1, "modified_at": "b"}, {"size": 1, "modified_at": "a"}))
        self.assertFalse(is_updated({"size": 1, "modified_at": "a", "updated_at": "z"}, {"size": 1, "modified_at": "a", "updated_at": "y"}),
                         "renamed or moved only")
        self.assertFalse(is_updated({"size": None}, {"size": 1}), "no longer visible: nothing to compare")


class ServerBase(unittest.TestCase):
    """A synced fake course and the real server, shared by the tests of one class."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.cache = Cache(Path(cls.tmp.name) / "cache.sqlite3")
        cls.fake = FakeCanvas(canvas_data())
        cls.syncer = Syncer(cls.cache, lambda: cls.fake, BASE)
        cls.syncer.run()
        cls.files = Files(cls.cache, lambda: cls.fake, Path(cls.tmp.name) / "data")
        from groups import Groups
        cls.app = app_module.App(cls.cache, cls.syncer, 0, cls.files, BASE, Groups(cls.cache, lambda: cls.fake))
        cls.server = app_module.make_server(cls.app)
        cls.base = f"http://127.0.0.1:{cls.app.port}"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.tmp.cleanup()

    def post(self, path, body):
        status, _, raw = self.request(path, "POST", {"X-Canvas-App": "1", "Content-Type": "application/json"},
                                      json.dumps(body).encode())
        return status, json.loads(raw)

    def request(self, path, method="GET", headers=None, data=None):
        req = urllib.request.Request(self.base + path, method=method, headers=headers or {}, data=data)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # straight to 127.0.0.1
        try:
            with opener.open(req, timeout=10) as resp:
                return resp.status, resp.headers, resp.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read()



class ServerTests(ServerBase):
    def test_page_and_assets(self):
        for path, ctype in (("/", "text/html"), ("/js/core.js", "javascript"), ("/js/main.js", "javascript"), ("/style.css", "text/css")):
            status, headers, body = self.request(path)
            self.assertEqual(status, 200, path)
            self.assertIn(ctype, headers["Content-Type"])
            self.assertTrue(body)

    def test_no_files_outside_web(self):
        for path in ("/../app.py", "/%2e%2e/app.py", "/nope.html"):
            self.assertEqual(self.request(path)[0], 404, path)

    def test_quiz_discussion_syllabus_api(self):
        q = json.loads(self.request("/api/quiz?id=41")[2])
        self.assertEqual((q["title"], q["results"][0]["score"]), ("Warm-up quiz", 4))
        self.assertIn("Practice on vectors", q["description"])
        d = json.loads(self.request("/api/discussion?id=61")[2])
        self.assertIn("What is a basis?", d["thread"])
        self.assertIn("Ada &lt;script&gt;", d["thread"], "names are escaped")
        self.assertNotIn("<script", d["thread"])
        self.assertTrue(json.loads(self.request("/api/discussion?id=62")[2])["thread_hidden"])
        syl = json.loads(self.request("/api/syllabus?course_id=1")[2])["html"]
        self.assertIn('href="/#/quiz/41"', syl, "links to a quiz open it in the app")
        task = json.loads(self.request("/api/task?id=11")[2])
        self.assertEqual(task["quiz"]["id"], 42)
        self.assertEqual(self.request("/api/quiz?id=999")[0], 404)

    def test_join_and_leave_group(self):
        self.assertEqual(self.request("/api/group", "POST", {"X-Canvas-App": "1"})[0], 400, "nothing asked")
        status, out = self.post("/api/group", {"group_id": 72, "action": "join"})
        self.assertEqual(status, 400, "the page must confirm")
        status, out = self.post("/api/group", {"group_id": 73, "action": "join", "confirm": True})
        self.assertEqual(status, 409, "a full group")
        self.assertEqual(self.fake.writes, [])
        status, out = self.post("/api/group", {"group_id": 72, "action": "join", "confirm": True})
        self.assertEqual((status, out["group"]["mine"]), (200, 1))
        self.assertEqual(self.fake.writes, [("POST", "groups/72/memberships", {"user_id": "self"})])
        status, out = self.post("/api/group", {"group_id": 72, "action": "leave", "confirm": True})
        self.assertEqual((status, out["group"]["mine"]), (200, 0))
        self.assertEqual(self.fake.writes[-1], ("DELETE", "groups/72/memberships/self", None))
        self.assertEqual(self.post("/api/group", {"group_id": 72, "action": "leave", "confirm": True})[0], 409,
                         "not in it any more")

    def test_people(self):
        self.assertIsNone(json.loads(self.request("/api/people?course_id=1")[2])["fetched_at"])
        status, out = self.post("/api/people/fetch", {"course_id": 1})
        self.assertEqual((status, out["count"]), (200, 2))
        people = json.loads(self.request("/api/people?course_id=1")[2])
        self.assertEqual([(p["name"], p["roles"]) for p in people["people"]],
                         [("Teach Er", ["Teacher"]), ("Ada Lovelace", ["Student"])])
        self.assertTrue(people["fetched_at"])

    def test_office_and_zip_views(self):
        folder = Path(self.tmp.name) / "data" / "files" / "1"
        folder.mkdir(parents=True, exist_ok=True)
        make_pptx(folder / "703-Lecture.pptx")
        inner = Path(self.tmp.name) / "inner.docx"
        make_zip(folder / "704-Lab.zip", {"Lab/lab.docx": make_docx(inner).read_bytes(),
                                          "Lab/page.html": "<script>alert(1)</script>"})
        for fid, name in ((703, "703-Lecture.pptx"), (704, "704-Lab.zip")):
            self.cache.save_download({"file_id": fid, "course_id": 1, "name": name, "path": f"files/1/{name}",
                                      "size": 1, "updated_at": None, "modified_at": None, "fetched_at": 0,
                                      "old_copies": "[]"})
        html_out = json.loads(self.request("/api/file/render?id=703")[2])["html"]
        self.assertIn("Bode plots", html_out)
        entries = json.loads(self.request("/api/file/zip?id=704")[2])["entries"]
        self.assertEqual([(e["name"], e["kind"]) for e in entries], [("Lab/lab.docx", "office"), ("Lab/page.html", "text")])
        self.assertIn("Lab 2: Filters", json.loads(self.request("/api/file/render?id=704&entry=0")[2])["html"])
        status, headers, body = self.request("/files/704/zip/1")
        self.assertEqual((status, headers["Content-Type"]), (200, "text/plain; charset=utf-8"), "a web page inside a zip can't run")
        self.assertEqual(headers["Content-Security-Policy"], "sandbox")
        self.assertEqual(self.request("/files/704/zip/9")[0], 404)

    def test_search_api(self):
        out = json.loads(self.request("/api/search?q=lecture")[2])
        self.assertIn("701", [r["ref"] for r in out["results"]])
        self.assertEqual(json.loads(self.request("/api/search?q=")[2])["results"], [])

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

    def test_other_sites_refused(self):
        self.assertEqual(self.request("/api/courses", headers={"Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.request("/files/701/view", headers={"Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.request("/api/courses", headers={"Sec-Fetch-Site": "same-origin"})[0], 200)
        # opening the app from a link elsewhere is fine; its data isn't
        self.assertEqual(self.request("/", headers={"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate"})[0], 200)

    def test_page_security_policy(self):
        _, headers, _ = self.request("/")
        policy = headers["Content-Security-Policy"]
        self.assertIn("script-src 'self'", policy)
        self.assertNotIn("unsafe-eval", policy)

    def test_task_detail(self):
        status, _, body = self.request("/api/task?id=11")
        self.assertEqual(status, 200)
        t = json.loads(body)
        self.assertIn("the guide", t["description"])
        self.assertNotIn("script", t["description"])
        self.assertNotIn("onerror", t["description"])
        self.assertIn('href="/#/course/1/page/reading-guide"', t["description"])
        self.assertIn('href="/#/file/701"', t["description"], "a listed file opens in the app")
        resolve = self.app.resolver()
        self.assertEqual(resolve({"kind": "file", "course_id": 1, "id": 702}, "link"), "/#/file/702")
        self.assertIsNone(resolve({"kind": "file", "course_id": 1, "id": 999}, "link"),
                          "a file the app doesn't list keeps its Canvas link")
        self.assertEqual(t["rubric"][0]["ratings"][1]["description"], "Some errors")
        self.assertEqual(t["submission"]["rubric"]["c1"]["rating_id"], "r2")
        self.assertEqual(t["submission"]["files"], [{"name": "answer.pdf", "size": 100}])
        self.assertEqual(t["submission"]["comments"][0]["files"], ["notes.pdf"])
        self.assertNotIn(b"verifier", body, "no file links from Canvas")
        names = [c["name"] for c in t["material"]["main"]]
        self.assertEqual(set(names[:2]), {"Reading guide", "Lecture 1.pdf"}, "linked from the task first")
        self.assertIn("Syllabus.pdf", names, "one step away")
        self.assertEqual(self.request("/api/task?id=999")[0], 404)

    def test_page(self):
        p = json.loads(self.request("/api/page?course_id=1&url=lab-rules")[2])
        self.assertIn('src="/files/705/image?course=1"', p["html"])
        self.assertEqual(self.request("/api/page?course_id=1&url=nope")[0], 404)

    def test_download_view_and_hide(self):
        self.assertEqual(self.request("/files/701/view")[0], 404, "not downloaded yet")
        req = urllib.request.Request(self.base + "/api/download", data=b'{"file_id": 701}', method="POST",
                                     headers={"X-Canvas-App": "1", "Content-Type": "application/json"})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=10) as resp:
            info = json.loads(resp.read())
        self.assertTrue(info["download"]["present"])
        self.assertEqual(info["download"]["kind"], "pdf")
        status, headers, body = self.request("/files/701/view")
        self.assertEqual((status, body), (200, b"%PDF1"))
        self.assertEqual(headers["Content-Type"], "application/pdf")
        self.assertIn("inline", headers["Content-Disposition"])
        status, headers, body = self.request("/files/705/image?course=1")
        self.assertEqual((status, headers["Content-Type"]), (200, "image/png"))
        self.assertEqual(headers["Content-Security-Policy"], "sandbox")
        status, headers, _ = self.request("/files/706/image?course=1")
        self.assertEqual((status, headers["Content-Security-Policy"]), (200, "sandbox"), "an SVG opened on its own can't run")
        # hide a task, then show it again
        req = urllib.request.Request(self.base + "/api/hide", data=b'{"kind": "task", "id": 16, "hidden": true}',
                                     method="POST", headers={"X-Canvas-App": "1"})
        with opener.open(req, timeout=10) as resp:
            self.assertEqual(json.loads(resp.read())["tasks"], [16])
        req = urllib.request.Request(self.base + "/api/hide", data=b'{"kind": "task", "id": 16, "hidden": false}',
                                     method="POST", headers={"X-Canvas-App": "1"})
        with opener.open(req, timeout=10) as resp:
            self.assertEqual(json.loads(resp.read())["tasks"], [])

    def test_text_files_never_run(self):
        self.cache.save_download({"file_id": 702, "course_id": 1, "name": "page.html", "path": "files/1/702-page.html",
                                  "size": 10, "updated_at": None, "modified_at": None, "fetched_at": 1.0, "old_copies": "[]"})
        target = Path(self.tmp.name) / "data" / "files" / "1" / "702-page.html"
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("<script>alert(1)</script>")
        status, headers, _ = self.request("/files/702/view")
        self.assertEqual(status, 200)
        self.assertTrue(headers["Content-Type"].startswith("text/plain"))
        self.assertEqual(headers["Content-Security-Policy"], "sandbox")


# ---------- small Office files, built the way Word, PowerPoint and Excel store them ----------
PNG = bytes.fromhex("89504e470d0a1a0a0000000d4948445200000001000000010806000000"
                    "1f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082")
W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' \
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' \
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' \
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' \
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
RELS = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"'


def make_zip(path, parts):
    import zipfile
    with zipfile.ZipFile(path, "w") as z:
        for name, data in parts.items():
            z.writestr(name, data)
    return path


def make_docx(path):
    return make_zip(path, {
        "word/document.xml": f"""<w:document {W}><w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Lab 2: Filters</w:t></w:r></w:p>
            <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Prepare</w:t></w:r><w:r><w:t xml:space="preserve"> before &lt;script&gt; the lab.</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Read chapter 7</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Bring a USB stick</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>R</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1 kOhm</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
            <w:p><w:r><w:drawing><a:blip r:embed="rId5"/></w:drawing></w:r></w:p>
            </w:body></w:document>""",
        "word/_rels/document.xml.rels": f'<Relationships {RELS}><Relationship Id="rId5" Target="media/image1.png"/></Relationships>',
        "word/media/image1.png": PNG,
    })


def make_pptx(path):
    def slide(title, bullets):
        paras = "".join(f'<a:p><a:pPr lvl="{lvl}"/><a:r><a:t>{t}</a:t></a:r></a:p>' for lvl, t in bullets)
        return (f'<p:sld {P}><p:cSld><p:spTree>'
                f'<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>{title}</a:t></a:r></a:p></p:txBody></p:sp>'
                f'<p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody>{paras}</p:txBody></p:sp>'
                f'</p:spTree></p:cSld></p:sld>')
    return make_zip(path, {
        "ppt/presentation.xml": f'<p:presentation {P}><p:sldIdLst><p:sldId r:id="rId2"/><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>',
        "ppt/_rels/presentation.xml.rels": f'<Relationships {RELS}><Relationship Id="rId1" Target="slides/slide2.xml"/>'
                                            f'<Relationship Id="rId2" Target="slides/slide1.xml"/></Relationships>',
        "ppt/slides/slide1.xml": slide("Bode plots", [(0, "Magnitude"), (1, "in dB")]),
        "ppt/slides/slide2.xml": slide("Summary", [(0, "Poles and zeros")]),
        "ppt/slides/_rels/slide1.xml.rels": f'<Relationships {RELS}><Relationship Id="rId9" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
        "ppt/notesSlides/notesSlide1.xml": f'<p:notes {P}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>'
                                           f'<p:txBody><a:p><a:r><a:t>Remember the log scale</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
    })


def make_xlsx(path):
    S = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' \
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    return make_zip(path, {
        "xl/workbook.xml": f'<workbook {S}><sheets><sheet name="Measurements" r:id="rId1"/></sheets></workbook>',
        "xl/_rels/workbook.xml.rels": f'<Relationships {RELS}><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
        "xl/sharedStrings.xml": f'<sst {S}><si><t>f (Hz)</t></si><si><t>Gain</t></si></sst>',
        "xl/worksheets/sheet1.xml": f'<worksheet {S}><sheetData>'
                                    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
                                    '<row r="2"><c r="A2"><v>100</v></c><c r="C2"><v>0.30000000000000004</v></c></row>'
                                    '<row r="3"><c r="A3" s="1"><v>46343.8</v></c><c r="B3" s="2"><v>46000</v></c></row>'
                                    '</sheetData></worksheet>',
        "xl/styles.xml": f'<styleSheet {S}><numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/></numFmts>'
                         '<cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    })


class FormulaTests(unittest.TestCase):
    def test_equation_pictures_become_mathml(self):
        img = ('<p>Speed <img class="equation_image" title="v_1" src="https://canvas.example.edu/equation_images/v_1?scale=1" '
               'alt="LaTeX: v_1" data-equation-content="v_1" x-canvaslms-safe-mathml="&lt;math xmlns=&quot;'
               'http://www.w3.org/1998/Math/MathML&quot;&gt;&lt;msub&gt;&lt;mi&gt;v&lt;/mi&gt;&lt;mn&gt;1&lt;/mn&gt;'
               '&lt;/msub&gt;&lt;script&gt;x&lt;/script&gt;&lt;/math&gt;"> here</p>')
        out = content.clean(img, BASE)
        self.assertEqual(out, "<p>Speed <math><msub><mi>v</mi><mn>1</mn></msub></math> here</p>")
        bare = '<img class="equation_image" src="javascript:x" alt="LaTeX: \\frac{a}{b} &lt; 1">'
        self.assertEqual(content.clean(bare, BASE), '<code class="latex">\\frac{a}{b} &lt; 1</code>', "no usable picture")
        self.assertIn("<math", content.clean('<math display="block"><mi>x</mi></math>', BASE))


class OfficeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_word(self):
        out = office.render(make_docx(self.dir / "lab.docx"))
        self.assertIn("<h2>Lab 2: Filters</h2>", out)
        self.assertIn("<strong>Prepare</strong>", out)
        self.assertIn("&lt;script&gt;", out, "text is escaped")
        self.assertIn("<ul><li>Read chapter 7</li><li>Bring a USB stick</li></ul>", out)
        self.assertIn("<td>1 kOhm</td>", out)
        self.assertIn('src="data:image/png;base64,', out)
        cleaned = content.clean(out, BASE, None)
        self.assertIn("data:image/png;base64,", cleaned, "the picture survives cleaning")

    def test_powerpoint(self):
        out = office.render(make_pptx(self.dir / "f3.pptx"))
        self.assertLess(out.index("Bode plots"), out.index("Summary"), "slides in the presentation's order")
        self.assertIn("<h6>Slide 1</h6><h3>Bode plots</h3>", out)
        self.assertIn('<li style="margin-left: 1.2em">in dB</li>', out)
        self.assertIn("<aside><b>Notes</b><p>Remember the log scale</p></aside>", out)

    def test_excel(self):
        out = office.render(make_xlsx(self.dir / "data.xlsx"))
        self.assertIn("<h3>Measurements</h3>", out)
        self.assertIn("<tr><td>f (Hz)</td><td>Gain</td></tr>", out)
        self.assertIn("<tr><td>100</td><td></td><td>0.3</td></tr>", out)
        self.assertIn("<tr><td>2026-11-17 19:12</td><td>2025-12-09</td></tr>", out, "dates shown as dates")

    def test_zip_and_damaged_files(self):
        z = make_zip(self.dir / "lab.zip", {"lab/readme.txt": "hello", "lab/": "", "lab/data.xlsx": b"x"})
        entries = office.zip_entries(z)
        self.assertEqual([e["name"] for e in entries], ["lab/readme.txt", "lab/data.xlsx"])
        self.assertEqual(office.zip_read(z, entries[0]["index"]), ("readme.txt", b"hello"))
        with self.assertRaises(office.OfficeError):
            office.zip_read(z, 99)
        bad = self.dir / "bad.docx"
        bad.write_bytes(b"not a zip")
        with self.assertRaises(office.OfficeError):
            office.render(bad)


# ---------- AI ranking, against a fake OpenAI-compatible service ----------
class FakeAI:
    """A tiny chat-completions service on 127.0.0.1 that records what it's sent."""

    def __init__(self):
        import http.server
        fake = self
        self.requests, self.reply, self.status, self.error = [], "", 200, ""
        self.then_status, self.stop_reason = 200, "end_turn"  # status after one error; Anthropic's stop reason
        self.drop, self.refuse = False, {}  # {setting: what the service says about it}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _answer(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                fake.requests.append(("GET", self.path, dict(self.headers), None))
                if self.headers.get("anthropic-version"):  # Anthropic's list
                    self._answer(200, {"data": [{"id": "claude-opus-5-5", "type": "model"}], "has_more": False})
                    return
                self._answer(200, {"data": [{"id": "big/paid", "pricing": {"prompt": "0.001", "completion": "0.002"}},
                                            {"id": "small/model:free", "pricing": {"prompt": "0", "completion": "0"}},
                                            {"id": "music/maker:free", "architecture": {"output_modalities": ["text", "audio"]}}]})

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fake.requests.append(("POST", self.path, dict(self.headers), body))
                if fake.drop:  # hangs up without an answer
                    self.close_connection = True
                    return
                refused = next((k for k in fake.refuse if k in body), None)
                if refused:  # a model that doesn't take one of the settings
                    self._answer(400, {"error": {"message": f"Unsupported parameter: '{refused}'. {fake.refuse[refused]}"}})
                    return
                if fake.status != 200:
                    self._answer(fake.status, {"error": {"message": fake.error}})
                    fake.status = fake.then_status
                    return
                if self.path == "/v1/messages":  # Anthropic's Messages API
                    self._answer(200, {"model": body["model"], "stop_reason": fake.stop_reason,
                                       "content": [{"type": "thinking", "thinking": ""},
                                                   {"type": "text", "text": fake.reply}]})
                    return
                self._answer(200, {"model": "small/model:free",
                                   "choices": [{"message": {"content": fake.reply}, "finish_reason": "stop"}]})

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}/v1"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class AITests(ServerBase):
    KEY = "sk-or-test-0123456789"

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.ai = FakeAI()
        import ai as ai_module
        cls.ai_module = ai_module

    @classmethod
    def tearDownClass(cls):
        cls.ai.close()
        super().tearDownClass()

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        d = Path(self.dir.name)
        self.patches = [mock.patch.object(settings, "AI_CONFIG_FILE", d / "data" / "ai.json"),
                        mock.patch.object(settings, "AI_KEY_FILE", d / ".canvas_ai_keys"),
                        mock.patch.dict(os.environ, {k: v for k, v in os.environ.items() if k != "CANVAS_AI_KEY"}, clear=True)]
        for p in self.patches:
            p.start()
        self.ai.requests.clear()
        self.ai.status, self.ai.error, self.ai.then_status, self.ai.stop_reason = 200, "", 200, "end_turn"

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.dir.cleanup()

    def setup_fake(self, key=KEY):
        status, out = self.post("/api/ai", {"provider": "custom", "base_url": self.ai.url, "model": "small/model:free",
                                            "key": key})
        self.assertEqual(status, 200, out)
        return out

    def task_with_material(self):
        for t in self.cache.tasks():
            graph = self.cache.course_graph(t["course_id"])
            if len(relevance.suggest(dict(t), graph, wide=True)["all"]) >= 2:
                return t
        self.fail("no task with material in the fixture")

    def test_off_by_default_and_rules_unchanged(self):
        s = json.loads(self.request("/api/ai")[2])
        self.assertEqual((s["provider"], s["ready"], s["has_key"]), ("off", False, False))
        t = self.task_with_material()
        task = json.loads(self.request(f"/api/task?id={t['id']}")[2])
        self.assertFalse(task["ai_ready"])
        self.assertNotIn("ai_score", json.dumps(task["material"]), "with AI off, the rules' lists as before")
        self.assertEqual(self.post("/api/rank", {"task_id": t["id"]})[0], 409)
        self.assertEqual(self.ai.requests, [])

    def test_settings_keep_keys_private(self):
        out = self.setup_fake()
        self.assertTrue(out["has_key"] and out["ready"])
        self.assertNotIn(self.KEY, json.dumps(out))
        self.assertNotIn(self.KEY, self.request("/api/ai")[2].decode())
        self.assertNotIn(self.KEY, settings.AI_CONFIG_FILE.read_text())
        self.assertEqual(json.loads(settings.AI_KEY_FILE.read_text()), {self.ai.url.split("/")[2]: self.KEY})
        # a key belongs to its host: moving to another address doesn't take the key along
        status, out = self.post("/api/ai", {"provider": "custom", "base_url": "https://example.org/v1", "model": "m"})
        self.assertFalse(out["has_key"])
        self.assertEqual(self.post("/api/ai", {"provider": "custom", "base_url": "http://example.org/v1", "model": "m"})[0],
                         400, "plain http only on this computer")
        self.assertEqual(self.post("/api/ai", {"provider": "openrouter", "model": "a model"})[0], 400)
        status, out = self.post("/api/ai", {"provider": "openrouter"})
        self.assertEqual((out["base_url"], out["model"], out["ready"]), ("https://openrouter.ai/api/v1", "openrouter/free", False))

    def test_rank(self):
        self.setup_fake()
        t = self.task_with_material()
        prompt_ids = self.ai_module.build_prompt(dict(t), "", self.app._ai_candidates(self.cache.task(t["id"])))[1]
        last = sorted(prompt_ids)[-1]
        self.ai.reply = ('```json\n{"ranking": [{"id": "%s", "score": 9, "reason": "The lab instructions."}, '
                         '{"id": "c99", "score": 10, "reason": "made up"}, {"id": "c1", "score": 1, "reason": "x"}]}\n```' % last)
        status, out = self.post("/api/rank", {"task_id": t["id"]})
        self.assertEqual((status, out.get("needs_agreement")), (409, True), "asks before the first use")
        self.assertIn("stays on this computer", out["note"])
        self.assertEqual(self.ai.requests, [])
        status, out = self.post("/api/rank", {"task_id": t["id"], "agree": True})
        self.assertEqual(status, 200, out)
        self.assertEqual(out["material"]["main"][0]["ai_reason"], "The lab instructions.")
        self.assertEqual(len(out["material"]["main"]), 1, "the made-up id is ignored")
        self.assertEqual((out["model"], out["cached"]), ("small/model:free", False))
        method, path, headers, body = self.ai.requests[0]
        self.assertEqual((method, path, headers["Authorization"]), ("POST", "/v1/chat/completions", f"Bearer {self.KEY}"))
        self.assertIn(t["name"], body["messages"][1]["content"])
        # the same question again: the saved answer, no new request
        status, out = self.post("/api/rank", {"task_id": t["id"]})
        self.assertEqual((status, out["cached"], len(self.ai.requests)), (200, True, 1))
        # failures: a plain message, never the key
        self.ai.status, self.ai.error = 429, f"Rate limit for key {self.KEY}"
        status, out = self.post("/api/rank", {"task_id": t["id"], "fresh": True})
        self.assertEqual(status, 502)
        self.assertIn("too many requests", out["error"])
        self.assertNotIn(self.KEY, out["error"])
        self.ai.status, self.ai.reply = 200, "Sorry, I can't help with that."
        status, out = self.post("/api/rank", {"task_id": t["id"], "fresh": True})
        self.assertEqual(status, 502)
        self.assertIn("couldn't be read", out["error"])

    def test_test_button_and_models(self):
        self.setup_fake()
        self.ai.reply = '{"ok": true}'
        status, out = self.post("/api/ai/test", {})
        self.assertEqual((status, out["model"]), (200, "small/model:free"))
        status, out = self.request(f"/api/ai/models?provider=custom&base_url={self.ai.url}")[0:3:2]
        models = json.loads(out)["models"]
        self.assertEqual(models[0], {"id": "small/model:free", "free": True})
        self.assertEqual(models[1]["free"], False)
        self.assertEqual(len(models), 2, "models that don't write text are left out")

    def test_anthropic(self):
        root = self.ai.url[:-3]  # the fake's address without /v1
        status, out = self.post("/api/ai", {"provider": "anthropic", "base_url": root, "key": self.KEY})
        self.assertEqual((status, out["model"], out["ready"]), (200, "claude-haiku-5-5", True))
        self.ai.reply = '{"ok": true}'
        status, out = self.post("/api/ai/test", {})
        self.assertEqual((status, out["model"]), (200, "claude-haiku-5-5"), out)
        body = self.ai.requests[-1][3]
        self.assertEqual(body["output_config"], {"effort": "low"})
        self.assertNotIn("fallbacks", body, "the default model doesn't take them")
        # a model that takes refusal fallbacks
        self.post("/api/ai", {"provider": "anthropic", "base_url": root, "model": "claude-opus-5-5"})
        status, out = self.post("/api/ai/test", {})
        self.assertEqual((status, out["model"]), (200, "claude-opus-5-5"), out)
        method, path, headers, body = self.ai.requests[-1]
        headers = {k.lower(): v for k, v in headers.items()}
        self.assertEqual((path, headers["x-api-key"], headers["anthropic-version"]), ("/v1/messages", self.KEY, "2026-10-21"))
        self.assertNotIn("authorization", headers)
        self.assertEqual(headers["anthropic-beta"], "server-side-fallback-2026-07-01")
        self.assertEqual((body["fallbacks"], body["output_config"], body["system"]), ("default", {"effort": "low"}, "Answer with JSON only."))
        self.assertNotIn("temperature", body, "this API version rejects it")
        # an older model without effort: asked again without it
        self.post("/api/ai", {"provider": "anthropic", "base_url": root, "model": "claude-haiku-4-5"})
        self.ai.status, self.ai.error = 400, "effort is not supported on this model"
        status, out = self.post("/api/ai/test", {})
        self.assertEqual(status, 200, out)
        self.assertNotIn("output_config", self.ai.requests[-1][3])
        self.assertNotIn("fallbacks", self.ai.requests[-1][3])
        self.ai.stop_reason = "refusal"
        status, out = self.post("/api/ai/test", {})
        self.assertEqual(status, 502)
        self.assertIn("declined", out["error"])
        self.ai.stop_reason, self.ai.status, self.ai.error = "end_turn", 400, "Your credit balance is too low"
        self.assertIn("no credit left", self.post("/api/ai/test", {})[1]["error"])
        models = json.loads(self.request(f"/api/ai/models?provider=anthropic&base_url={root}")[2])["models"]
        self.assertEqual(models, [{"id": "claude-opus-5-5", "free": False}])

    def test_command_line_tools(self):
        ai = self.ai_module
        seen = {}

        def fake_run(args, **kw):
            seen.update(args=args, **kw)
            seen["folder_empty"] = not os.listdir(kw["cwd"])
            out = json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": '{"ok": true}',
                              "modelUsage": {"claude-opus-5-5": {}}})
            return mock.Mock(returncode=0, stdout=out, stderr="")

        with mock.patch.object(ai, "tool_path", lambda tool: f"C:/tools/{tool}.exe"), \
                mock.patch.object(ai.subprocess, "run", fake_run), \
                mock.patch.dict(os.environ, {"CANVAS_TOKEN": "1234~secret", "CANVAS_AI_KEY": "k"}):
            status, out = self.post("/api/ai", {"provider": "claude-code", "model": ""})
            self.assertEqual((status, out["ready"], out["base_url"]), (200, True, ""))
            self.assertTrue(out["providers"]["claude-code"]["installed"])
            text, model = ai.client().chat("SYSTEM", "USER")
            self.assertEqual((text, model), ('{"ok": true}', "claude-opus-5-5"))
            self.assertEqual(seen["args"], ["C:/tools/claude.exe", "-p", "--output-format", "json", "--tools", "",
                                            "--no-session-persistence"])
            self.assertEqual(seen["input"], "SYSTEM\n\nUSER")
            self.assertTrue(seen["folder_empty"], "runs in an empty folder")
            self.assertNotIn("CANVAS_TOKEN", seen["env"])
            self.assertNotIn("CANVAS_AI_KEY", seen["env"])
            self.assertFalse(seen.get("shell"), "never through a shell")
            self.assertIn("is given to Claude Code", json.loads(self.request("/api/ai")[2])["note"])
        args, stdin = None, None
        with mock.patch.object(ai, "tool_path", lambda tool: f"/usr/bin/{tool}"):
            args, stdin = ai._cli_args("agy", "gemini-x", "PROMPT")
            self.assertEqual((args[-1], stdin), ("-p=PROMPT", None))
            self.assertIn("plan", args)
            args, stdin = ai._cli_args("codex", "", "PROMPT")
            self.assertEqual((args[1], args[-1], stdin), ("exec", "-", "PROMPT"))
            with self.assertRaises(ai.AIError):
                ai._cli_args("claude", "bad model; rm", "x")
        with mock.patch.object(ai, "tool_path", lambda tool: "C:/npm/agy.cmd"):
            with self.assertRaises(ai.AIError):
                ai._cli_args("agy", "", "prompt with \" & stuff")
        with mock.patch.object(ai, "tool_path", lambda tool: None):
            self.assertFalse(self.post("/api/ai", {"provider": "codex"})[1]["ready"], "not installed")
        self.assertEqual(ai._cli_answer("agy", '{"status": "SUCCESS", "response": "hi"}'), ("hi", "agy"))
        with self.assertRaises(ai.AIError):
            ai._cli_answer("claude", '{"is_error": true, "result": "Not logged in"}')

    def test_parse_and_merge(self):
        ai = self.ai_module
        ids = {"c1": {"type": "file", "id": 1, "name": "a", "score": 100, "reasons": []},
               "c2": {"type": "page", "url": "b", "name": "b", "score": 12, "reasons": []},
               "c3": {"type": "page", "url": "c", "name": "c", "score": 11, "reasons": []}}
        ranking, whole = ai.parse_ranking('[{"id": "c2", "score": "8", "reason": "  the   PM "}, {"id": "c3", "score": 2}]', ids)
        self.assertEqual((ranking, whole), ([("c2", 8.0, "the PM"), ("c3", 2.0, "")], True))
        merged = ai.merge(list(ids.values()), ids, ranking, relevance.MAIN)
        self.assertEqual([c["name"] for c in merged["main"]], ["b"])
        self.assertEqual([c["name"] for c in merged["maybe"]], ["a"], "a sure rule hit stays; a low one goes")
        with self.assertRaises(ai.AIError):
            ai.parse_ranking("no json here", ids)
        source = Path(ai.__file__).read_text(encoding="utf-8")
        self.assertNotIn("read_token", source, "the AI code never touches the Canvas token")
        self.assertNotIn("settings.canvas", source)


class AICourseTests(ServerBase):
    """The AI works only on courses the user points it at (ai_files.py)."""
    KEY = AITests.KEY

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.ai = FakeAI()
        # a second course with a task and a file, which the AI must never see unless it's opted in
        with cls.cache.connect() as db:
            db.execute("INSERT INTO tasks (id, course_id, name, kind, status) VALUES (2101, 2, 'Secret physics lab', "
                       "'assignment', 'todo')")
            db.execute("INSERT INTO files (id, course_id, name) VALUES (8101, 2, 'Secret physics notes.pdf')")

    @classmethod
    def tearDownClass(cls):
        cls.ai.close()
        super().tearDownClass()

    def setUp(self):
        AITests.setUp(self)
        with self.cache.connect() as db:
            db.execute("DELETE FROM ai_links")
            db.execute("DELETE FROM ai_answers")

    def tearDown(self):
        AITests.tearDown(self)

    def setup_fake(self):
        return AITests.setup_fake(self)

    def status(self, course_id):
        return json.loads(self.request(f"/api/ai/course?id={course_id}")[2])

    def preview(self, course_id, more=False):
        status, _, raw = self.request(f"/api/ai/course/preview?id={course_id}&more={1 if more else 0}")
        return status, json.loads(raw)

    def sent(self):
        return " ".join(json.dumps(r[3]) for r in self.ai.requests if r[0] == "POST")

    def download_pdf(self, course_id, words):
        """Pretend you downloaded one of a course's files: a real PDF containing `words`."""
        f = next(f for f in self.cache.course_graph(course_id)["files"] if not f["locked"])
        name = f["name"] if f["name"].lower().endswith(".pdf") else f["name"] + ".pdf"
        with self.cache.connect() as db:
            db.execute("UPDATE files SET name = ? WHERE id = ?", (name, f["id"]))
        rel = f"files/{f['id']}-{name}"
        path = self.files.data_dir / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(make_pdf(b"BT /F1 12 Tf 72 700 Td (" + words.encode() + b") Tj ET"))
        self.cache.save_download({"file_id": f["id"], "course_id": course_id, "name": name, "path": rel, "size": 1,
                                  "updated_at": None, "modified_at": None, "fetched_at": time.time(), "old_copies": "[]"})
        def forget():
            with self.cache.connect() as db:
                db.execute("DELETE FROM downloads WHERE file_id = ?", (f["id"],))
        self.addCleanup(forget)
        return f["id"], name

    def test_reading_files_is_a_separate_opt_in(self):
        self.setup_fake()
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        file_id, name = self.download_pdf(1, "Use MatlabAndSimulink.zip for part 2")
        self.assertFalse(self.status(1)["reads_files"], "off until you turn it on")
        self.assertNotIn("MatlabAndSimulink", self.preview(1)[1]["prompts"][0], "names only")
        self.assertIn("files themselves are never sent", self.preview(1)[1]["note"])
        self.assertEqual(self.post("/api/ai/course/read-files", {"course_id": 1, "on": True})[0], 400, "must confirm")
        self.assertEqual(self.post("/api/ai/course/read-files", {"course_id": 2, "on": True, "confirm": True})[0], 409,
                         "only on a course the AI works on")
        status, out = self.post("/api/ai/course/read-files", {"course_id": 1, "on": True, "confirm": True})
        self.assertEqual((status, out["reads_files"]), (200, True))
        prev = self.preview(1)[1]
        self.assertIn(f"{name} | ", prev["prompts"][0])
        self.assertIn("text: Use MatlabAndSimulink.zip for part 2", prev["prompts"][0])
        self.assertIn("the start of the text of each file you downloaded", prev["note"])
        self.assertFalse(prev["agreed"])
        # agreeing to names only earlier doesn't cover file text: the page must show the preview again
        status, out = self.post("/api/ai/course/run", {"course_id": 1})
        self.assertEqual((status, out.get("needs_agreement")), (409, True))
        self.ai.reply = '{"links": []}'
        self.assertEqual(self.post("/api/ai/course/run", {"course_id": 1, "agree": True})[0], 200)
        self.assertIn("MatlabAndSimulink", self.sent())
        # "Rank with AI" on a task in this course gets the downloaded file's text as well
        task = self.cache.tasks(1)[0]
        only_this = {"main": [], "maybe": [], "all": [{"type": "file", "id": file_id, "name": name, "score": 30,
                                                       "reasons": ["test"], "locked": False}]}
        with mock.patch.object(relevance, "suggest", lambda *a, **k: json.loads(json.dumps(only_this))):
            cands = self.app._ai_candidates(dict(self.cache.task(task["id"])))
            self.assertIn("MatlabAndSimulink", cands[0].get("excerpt", ""))
        # Stop turns it off too, so turning the AI on again later starts with names only
        self.post("/api/ai/course", {"course_id": 1, "on": False})
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        self.assertFalse(self.status(1)["reads_files"])
        self.assertNotIn("MatlabAndSimulink", self.preview(1)[1]["prompts"][0])
        with mock.patch.object(relevance, "suggest", lambda *a, **k: json.loads(json.dumps(only_this))):
            self.assertNotIn("excerpt", self.app._ai_candidates(dict(self.cache.task(task["id"])))[0])

    def test_peeks_inside_zips_on_a_run(self):
        """The names inside a zip nobody downloaded reach the AI; only the zip's end is fetched, once."""
        self.setup_fake()
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        data = zip_of_names(["lab2/MatlabAndSimulink/model.slx", "lab2/ReportsTemplates/report.docx"])
        url = "https://canvas.example/files/8201/download?verifier=v"
        with self.cache.connect() as db:
            db.execute("INSERT INTO files (id, course_id, name, size, locked) VALUES (8201, 1, 'Lab stuff.zip', ?, 0)",
                       (len(data),))
        self.fake.data["courses/1/files/8201"] = {"id": 8201, "url": url, "size": len(data)}
        self.fake.data.setdefault("downloads", {})[url] = data
        def cleanup():
            with self.cache.connect() as db:
                db.execute("DELETE FROM files WHERE id = 8201")
                db.execute("DELETE FROM zip_contents WHERE file_id = 8201")
        self.addCleanup(cleanup)
        prompt = self.preview(1)[1]["prompts"][0]  # the preview already shows them
        self.assertIn("Lab stuff.zip | contains: lab2/MatlabAndSimulink/model.slx; lab2/ReportsTemplates/report.docx", prompt)
        self.assertIn("names of the files inside", self.preview(1)[1]["note"])
        ranges = [c for c in self.fake.calls if c.startswith("range")]
        self.assertEqual(len(ranges), 1)
        self.assertFalse(any(c.startswith("download") for c in self.fake.calls), "never the whole file")
        self.ai.reply = '{"links": []}'
        self.assertEqual(self.post("/api/ai/course/run", {"course_id": 1, "agree": True})[0], 200)
        self.assertIn("MatlabAndSimulink", self.sent())
        self.assertEqual(len([c for c in self.fake.calls if c.startswith("range")]), 1, "known now: not asked again")
        # nothing is peeked for a course the AI doesn't work on, or without a run
        self.assertEqual(self.preview(2)[0], 409)

    def test_button_only_with_a_provider(self):
        self.assertEqual(self.status(1), {"ready": False, "provider": "off", "opted_in": False, "reads_files": False,
                                          "last_run": None, "links": 0, "running": None})
        self.assertEqual(self.post("/api/ai/course", {"course_id": 1, "on": True})[0], 409, "no provider: can't turn it on")
        self.setup_fake()
        self.assertEqual((self.status(1)["ready"], self.status(1)["opted_in"]), (True, False), "off until the user says")
        status, out = self.post("/api/ai/course", {"course_id": 1, "on": True})
        self.assertEqual((status, out["opted_in"]), (200, True))
        self.setup_fake()  # saving the AI settings again keeps the course list
        self.assertTrue(self.status(1)["opted_in"])
        self.assertFalse(self.status(2)["opted_in"], "only the course it was turned on for")
        self.assertEqual(self.post("/api/ai/course", {"course_id": 99, "on": True})[0], 404)
        self.assertEqual(self.ai.requests, [], "turning it on sends nothing")

    def test_only_opted_in_courses_reach_the_ai(self):
        self.setup_fake()
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        self.ai.reply = '{"links": []}'
        # course 2 was never opted in: refused before anything is built or sent, even with agree
        for body in ({"course_id": 2}, {"course_id": 2, "agree": True}, {"course_id": 2, "agree": True, "more": True}):
            status, out = self.post("/api/ai/course/run", body)
            self.assertEqual(status, 409)
            self.assertIn("isn't set to work on this course", out["error"])
        self.assertEqual(self.preview(2)[0], 409)
        self.assertEqual(self.ai.requests, [])
        # course 1: asks first, and the preview shows exactly what will be sent (names only by default)
        status, out = self.post("/api/ai/course/run", {"course_id": 1})
        self.assertEqual((status, out.get("needs_agreement")), (409, True))
        self.assertIn("stays on this computer", out["note"])
        self.assertEqual(self.ai.requests, [])
        status, p = self.preview(1)
        self.assertEqual(status, 200)
        self.assertFalse(p["agreed"])
        self.assertIn("Lecture 1.pdf", p["prompts"][0])
        self.assertNotIn("description:", p["prompts"][0], "descriptions only if the user agrees to more")
        self.assertIn("description:", self.preview(1, more=True)[1]["prompts"][0])
        status, out = self.post("/api/ai/course/run", {"course_id": 1, "agree": True})
        self.assertEqual(status, 200, out)
        self.assertEqual(len(self.ai.requests), 1)
        body = self.ai.requests[0][3]
        self.assertEqual(body["messages"][1]["content"], p["prompts"][0], "sent exactly what the preview showed")
        self.assertNotIn("Secret physics", self.sent(), "nothing from a course that isn't opted in")
        self.assertNotIn("Practice on vectors", self.sent())
        self.assertTrue(self.preview(1)[1]["agreed"])
        # agreeing to names doesn't cover descriptions
        self.assertTrue(self.post("/api/ai/course/run", {"course_id": 1, "more": True})[1].get("needs_agreement"))
        # Stop: no more runs for the course
        self.post("/api/ai/course", {"course_id": 1, "on": False})
        self.assertEqual(self.post("/api/ai/course/run", {"course_id": 1, "agree": True})[0], 409)
        self.assertEqual(len(self.ai.requests), 1)

    def test_links_on_task_pages(self):
        import re as re_module
        self.setup_fake()
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        prompt = self.preview(1)[1]["prompts"][0]
        tasks = dict(re_module.findall(r"^(t\d+) \| \w+ \| ([^|\n]+?)(?: \||$)", prompt, re_module.M))
        files = dict(re_module.findall(r"^(f\d+) \| ([^|\n]+?)(?: \||$)", prompt, re_module.M))
        tid = next(iter(tasks))
        task = next(t for t in self.cache.tasks(1) if t["name"] == tasks[tid])
        page = json.loads(self.request(f"/api/task?id={task['id']}")[2])
        listed = {c["id"] for c in page["material"]["main"] + page["material"]["maybe"] if c["type"] == "file"}
        self.assertEqual(page["material"]["ai"], [], "nothing before a run")
        names = {f["id"]: f["name"] for f in self.cache.course_graph(1)["files"]}
        fid, file_id = next((k, i) for k, n in files.items() for i, m in names.items() if m == n and i not in listed)
        other = next(k for k in files if k != fid)
        self.ai.reply = json.dumps({"links": [
            {"task": tid, "file": fid, "score": 7, "reason": "The instructions, filed under the wrong week."},
            {"task": tid, "file": other, "score": 4, "reason": "unsure"},      # too unsure: not kept
            {"task": "t99", "file": fid, "score": 10, "reason": "made up"},    # unknown ids: ignored
            {"task": tid, "file": "f999", "score": 10, "reason": "made up"}]})
        status, out = self.post("/api/ai/course/run", {"course_id": 1, "agree": True})
        self.assertEqual((status, out["links"], out["run"]["links"]), (200, 1, 1), out)
        page = json.loads(self.request(f"/api/task?id={task['id']}")[2])
        self.assertEqual([(c["id"], c["ai_link"]) for c in page["material"]["ai"]],
                         [(file_id, "The instructions, filed under the wrong week.")])
        # kept across syncs and restarts: it's in the cache, outside the per-course sync tables
        self.assertEqual(len(self.cache.ai_links(1)), 1)
        # a wrong link is removed, and stays removed when the AI is asked again
        self.assertEqual(self.post("/api/ai/link/remove", {"task_id": task["id"], "file_id": file_id})[0], 200)
        self.assertEqual(json.loads(self.request(f"/api/task?id={task['id']}")[2])["material"]["ai"], [])
        status, out = self.post("/api/ai/course/run", {"course_id": 1, "fresh": True})
        self.assertEqual((status, out["links"], len(self.ai.requests)), (200, 0, 2))
        # Stop hides the course's links
        with self.cache.connect() as db:
            db.execute("UPDATE ai_links SET removed = 0")
        self.assertEqual(len(json.loads(self.request(f"/api/task?id={task['id']}")[2])["material"]["ai"]), 1)
        self.post("/api/ai/course", {"course_id": 1, "on": False})
        self.assertEqual(json.loads(self.request(f"/api/task?id={task['id']}")[2])["material"]["ai"], [])
        self.assertEqual(self.status(1)["links"], 0)

    def test_progress_while_the_ai_works(self):
        """The course status says how far a run has got, for the page's progress bar."""
        import ai
        self.setup_fake()
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        seen = []

        class SlowAI:
            def chat(inner, system, prompt, max_tokens):
                seen.append(self.status(1)["running"])  # asked over HTTP while the run is going
                return json.dumps({"links": []}), "fake-model"
        real = ai.client
        ai.client = lambda: SlowAI()
        try:
            status, out = self.post("/api/ai/course/run", {"course_id": 1, "agree": True, "fresh": True})
        finally:
            ai.client = real
        self.assertEqual(status, 200, out)
        self.assertEqual([(r["done"], r["total"]) for r in seen], [(0, 1)])
        self.assertIn("seconds", seen[0])
        self.assertIsNone(self.status(1)["running"], "gone when the run ends")

    def test_big_course_in_parts(self):
        import ai_files
        graph = {"modules": [], "items": [], "files": [{"id": i, "name": f"file {i:04d}.pdf", "folder": ""} for i in range(450)]}
        prompts = ai_files.build_prompts("C", graph, [{"id": 1, "name": "Lab 1", "kind": "assignment"}])
        self.assertEqual(len(prompts), 3, "at most MAX_FILES files per question")
        self.assertTrue(all("Lab 1" in p for p, _, _ in prompts), "every part has all the tasks")
        self.assertEqual(sum(len(f) for _, _, f in prompts), 450)
        self.assertEqual(ai_files.build_prompts("C", graph, []), [], "no tasks: nothing to ask")
        source = Path(ai_files.__file__).read_text(encoding="utf-8")
        self.assertNotIn("read_token", source)
        self.assertNotIn("settings.canvas", source)


class AIReviewTests(ServerBase):
    """The bugs found when the AI code was looked through on 2026-12-21, and ranking with the links the AI found."""
    KEY = AITests.KEY

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.ai = FakeAI()

    @classmethod
    def tearDownClass(cls):
        cls.ai.close()
        super().tearDownClass()

    def setUp(self):
        AICourseTests.setUp(self)
        self.ai.drop, self.ai.refuse = False, {}
        AITests.setup_fake(self)

    def tearDown(self):
        AITests.tearDown(self)

    def material(self, task_id):
        return json.loads(self.request(f"/api/task?id={task_id}")[2])["material"]

    def test_saving_keeps_reading_files_on(self):
        import ai
        import ai_files
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        self.post("/api/ai/course/read-files", {"course_id": 1, "on": True, "confirm": True})
        AITests.setup_fake(self)  # Save in Settings
        self.assertTrue(ai_files.reads_files(1))
        ai.agree()                # agreeing to rank
        self.assertTrue(ai_files.reads_files(1))

    def test_each_provider_has_its_own_saved_answers(self):
        import ai
        rows = [{"type": "file", "id": 1, "name": "a.pdf", "score": 30, "reasons": []}]
        models = []
        for provider in ("claude-code", "codex", "claude-code"):
            ai.save_config(provider, model="")
            tool = mock.Mock()
            tool.chat.return_value = ('{"ranking": [{"id": "c1", "score": 9, "reason": "x"}]}', provider)
            with mock.patch.object(ai, "client", lambda: tool):
                _, info = ai.Ranker(self.cache).rank({"name": "T"}, "", [dict(r) for r in rows], relevance.MAIN)
            models.append((info["model"], info["cached"]))
        self.assertEqual(models, [("claude-code", False), ("codex", False), ("claude-code", True)])

    def test_reading_answers(self):
        import ai
        import ai_files
        ids = {"c1": {}, "c2": {}}
        one = '{"id": "c1", "score": 9, "reason": "see [1] {x}"}'
        c1 = ("c1", 9.0, "see [1] {x}")
        for text, want in {
            '{"ranking": []}': ([], True),                                       # nothing fits: an answer, not an error
            "[]": ([], True),
            f"[{one}]": ([c1], True),                                            # a bare list with one row
            f'Here [as asked]:\n```json\n{{"ranking": [{one}]}}\n```\nDone {{ok}}.': ([c1], True),
            f'{{"ranking": [{one}, {{"id": "c2", "sco': ([c1], False),           # cut off: the complete rows are used
        }.items():
            self.assertEqual(ai.parse_ranking(text, ids), want, text)
        for text in ("no json", '{"ok": true}', "see [1]", '{"ranking": [{"id": "c9", "score": 9}]}'):
            with self.assertRaises(ai.AIError, msg=text):
                ai.parse_ranking(text, ids)
        self.assertEqual(ai_files.parse_links('[{"task": "t1", "file": "f1", "score": 9}]', {"t1": 1}, {"f1": 2}), ([(1, 2, 9.0, "")], True))

    def test_nothing_fits_is_shown_as_an_answer(self):
        t = AITests.task_with_material(self)
        self.ai.reply = '{"ranking": []}'
        status, out = self.post("/api/rank", {"task_id": t["id"], "agree": True})
        self.assertEqual((status, out["material"]["main"]), (200, []), out)

    def test_cut_off_answers_are_not_saved(self):
        t = AITests.task_with_material(self)
        self.ai.reply = '{"ranking": [{"id": "c1", "score": 9, "reason": "x"}, {"id": "c2", "sc'
        for _ in range(2):
            status, out = self.post("/api/rank", {"task_id": t["id"], "agree": True})
            self.assertEqual((status, out["cached"], len(out["material"]["main"])), (200, False, 1), out)

    def test_models_that_refuse_settings(self):
        self.ai.reply = '{"ok": true}'
        self.ai.refuse = {"max_tokens": "Use 'max_completion_tokens' instead.", "temperature": "Only the default is supported."}
        status, out = self.post("/api/ai/test", {})
        self.assertEqual(status, 200, out)
        body = self.ai.requests[-1][3]
        self.assertNotIn("temperature", body)
        self.assertGreater(body["max_completion_tokens"], 0)
        self.assertEqual(len(self.ai.requests), 3)
        self.ai.refuse = {"model": "No such model."}  # any other refusal: the message, and no endless asking
        self.assertEqual(self.post("/api/ai/test", {})[0], 502)
        self.assertEqual(len(self.ai.requests), 4)

    def test_dropped_connection(self):
        self.ai.drop = True
        status, out = self.post("/api/ai/test", {})
        self.assertEqual(status, 502, out)
        self.assertIn("closed the connection", out["error"])

    def test_big_courses_send_the_tasks_that_matter(self):
        import ai_files
        tasks = [{"id": i, "name": f"T{i}", "due_at": f"2026-{1 + i // 10:02}-{10 + i % 10}T00:00:00Z"} for i in range(100)]
        tasks.append({"id": 100, "name": "No date", "due_at": None})
        kept = [t["id"] for t in ai_files.nearest_tasks(tasks, 30, now="2026-10-01T00:00:00Z")]
        # 90-99 are still to come and 100 has no date; then the ones due most recently, back to 71
        self.assertEqual(kept, list(range(71, 101)), "in the order they came in")
        self.assertEqual(ai_files.nearest_tasks(tasks[:5], 30), tasks[:5])

    def test_stop_while_the_ai_works(self):
        """Pressing Stop during a run: its answer isn't stored, and the parts that are left aren't sent."""
        import ai
        with self.cache.connect() as db:
            db.execute("UPDATE course_info SET syllabus = '<p>All labs are mandatory to pass the course.</p>' WHERE course_id = 1")
        asked = []

        class SlowAI:
            def chat(inner, system, prompt, max_tokens):
                asked.append(prompt)
                self.post("/api/ai/course", {"course_id": 1, "on": False})
                if "Files:" in prompt:
                    return '{"links": [{"task": "t1", "file": "f1", "score": 9, "reason": "x"}]}', "m"
                return '{"tasks": [{"task": "t1", "label": "required", "quote": "All labs are mandatory"}]}', "m"
        for path in ("/api/ai/course/run", "/api/ai/obligation/run"):
            self.post("/api/ai/course", {"course_id": 1, "on": True})
            with mock.patch.object(ai, "client", lambda: SlowAI()):
                status, out = self.post(path, {"course_id": 1, "agree": True})
            self.assertEqual(status, 409, out)
            self.assertIn("You stopped the AI", out["error"])
        self.assertEqual(len(asked), 2)
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        self.assertEqual(self.cache.ai_links(1), [])
        self.assertFalse([t for t in self.cache.tasks(1) if (t["obligation"] or {}).get("source") == "ai"])

    def test_ranking_uses_the_links_the_ai_found(self):
        import ai
        task = AITests.task_with_material(self)
        course = task["course_id"]
        known = {c["id"] for c in relevance.suggest(dict(task), self.cache.course_graph(course), wide=True)["all"] if c["type"] == "file"}
        new = [9001, 9002]
        with self.cache.connect() as db:
            for i in new:
                db.execute("INSERT INTO files (id, course_id, name, locked) VALUES (?, ?, ?, 0)", (i, course, f"Zebra {i}.bin"))
        self.addCleanup(lambda: self._drop_files(new))
        self.assertFalse(known & set(new))
        self.cache.save_ai_links(course, [(task["id"], 9001, 9, "The data for it"), (task["id"], 9002, 6, "Maybe the template")], "m")
        self.assertEqual(self.material(task["id"])["ai"], [], "only on a course the AI works on")
        self.post("/api/ai/course", {"course_id": course, "on": True})
        m = self.material(task["id"])
        self.assertIn(9001, [c.get("id") for c in m["main"]], "a sure match is in the main list")
        self.assertEqual([c["id"] for c in m["ai"]], [9002], "an unsure one stays under Maybe related")
        # both take part in the ranking, and are never lost by it
        cands = self.app._ai_candidates(self.cache.task(task["id"]))
        prompt, ids = ai.build_prompt(dict(task), "", cands)
        self.assertIn("linked it to this task: The data for it", prompt)
        cid = {c.get("id"): k for k, c in ids.items()}
        self.ai.reply = json.dumps({"ranking": [{"id": cid[9002], "score": 10, "reason": "Best"}]})
        status, out = self.post("/api/rank", {"task_id": task["id"], "agree": True})
        self.assertEqual(status, 200, out)
        self.assertEqual([c.get("id") for c in out["material"]["main"]], [9002])
        self.assertIn(9001, [c.get("id") for c in out["material"]["maybe"]])

    def _drop_files(self, ids):
        with self.cache.connect() as db:
            db.executemany("DELETE FROM files WHERE id = ?", [(i,) for i in ids])


GOOD_TOKEN = "1234~" + "a" * 60


class FakeQuizCanvas(FakeCanvas):
    """FakeCanvas, plus taking quizzes 41 (all questions at once) and 42 (one question at a time)."""
    TOKEN = "TOKEN-SECRET-123"

    def __init__(self, data):
        super().__init__(data)
        self.data["courses/1/quizzes/41"] = {"id": 41, "one_question_at_a_time": False, "allowed_attempts": -1,
                                             "question_count": 8, "time_limit": None, "question_types": [
                                                 "multiple_choice_question", "essay_question"]}
        self.data["courses/1/quizzes/42"] = {"id": 42, "one_question_at_a_time": True, "cant_go_back": True}
        self.saved = {}

    def _subs(self):
        return self.data["courses/1/quizzes/41/submissions"]["quiz_submissions"]

    def get(self, path, params=None):
        if path == "quiz_submissions/900/questions":
            self.calls.append(path)
            if any(x.get("id") == 900 and x["workflow_state"] == "complete" for x in self._subs()):
                # like real Canvas: a finished attempt says right/wrong but no longer gives your answers
                return {"quiz_submission_questions": [dict(q, answer=None, correct=q["id"] == 1) for q in QUIZ_QUESTIONS]}
            return {"quiz_submission_questions": [dict(q, answer=self.saved.get(q["id"])) for q in QUIZ_QUESTIONS]}
        if path == "courses/1/quizzes/41/submissions/900/time":
            self.calls.append(path)
            return {"end_at": "2026-12-19T12:30:00Z", "time_left": 1800}
        return super().get(path, params)

    def send(self, method, path, data=None, json_body=None):
        if not path.startswith(("courses/1/quizzes", "quiz_submissions")):
            return super().send(method, path, data)
        self.writes.append((method, path, data or json_body))
        open_ = [x for x in self._subs() if x["workflow_state"] == "untaken"]
        if path == "courses/1/quizzes/41/submissions":
            if open_:
                raise CanvasError(409, "x", "already started")
            sub = {"id": 900, "attempt": 3, "workflow_state": "untaken", "validation_token": self.TOKEN,
                   "end_at": "2026-12-19T12:30:00Z"}
            self._subs().append(sub)
            return {"quiz_submissions": [sub]}
        if not open_:
            raise CanvasError(400, "x", "already complete")
        body = data or json_body
        if body.get("validation_token") != open_[0]["validation_token"] or body.get("attempt") != open_[0]["attempt"]:
            raise CanvasError(403, "x", "invalid token")
        if path == "quiz_submissions/900/questions":
            for q in json_body["quiz_questions"]:
                self.saved[q["id"]] = q["answer"]
            return {"quiz_submission_questions": []}
        if path == "courses/1/quizzes/41/submissions/900/complete":
            open_[0].update(workflow_state="complete", score=3, kept_score=4, finished_at="2026-12-19T12:10:00Z")
            return {"quiz_submissions": [dict(open_[0], quiz_points_possible=5, result_url="https://canvas.example/r")]}
        raise AssertionError(path)


# what Canvas's questions list looks like (with answer weights, which must never reach the page)
QUIZ_QUESTIONS = [
    {"id": 1, "question_type": "multiple_choice_question", "question_text": "<p>2 + 2?</p><script>x()</script>",
     "points_possible": 1, "answers": [{"id": 11, "text": "4", "weight": 100}, {"id": 12, "text": "5", "weight": 0}]},
    {"id": 2, "question_type": "multiple_answers_question", "question_text": "<p>Primes?</p>",
     "answers": [{"id": 21, "text": "2", "weight": 100}, {"id": 22, "text": "4", "weight": 0}]},
    {"id": 3, "question_type": "fill_in_multiple_blanks_question", "question_text": "<p>Roses are [color1]</p>",
     "answers": [{"id": 31, "text": "red", "blank_id": "color1", "weight": 100}]},
    {"id": 4, "question_type": "multiple_dropdowns_question", "question_text": "<p>Sky is [sky]</p>",
     "answers": [{"id": 41, "text": "blue", "blank_id": "sky"}, {"id": 42, "text": "green", "blank_id": "sky"}]},
    {"id": 5, "question_type": "matching_question", "question_text": "<p>Match</p>",
     "answers": [{"id": 51, "text": "Sweden"}], "matches": [{"match_id": 501, "text": "Stockholm"}]},
    {"id": 6, "question_type": "numerical_question", "question_text": "<p>Pi?</p>", "answers": [{"id": 61, "exact": 3.14}]},
    {"id": 7, "question_type": "essay_question", "question_text": "<p>Explain</p>"},
    {"id": 8, "question_type": "text_only_question", "question_text": "<p>Read this first</p>"},
]


class SyncAfterUpdateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cache = Cache(Path(self.tmp.name) / "cache.sqlite3")
        Syncer(self.cache, lambda: FakeCanvas(canvas_data()), BASE).run()

    def test_recent_sync_is_enough(self):
        now = self.cache.get_state("last_sync")
        self.assertFalse(sync.sync_needed_after_update(self.cache, now + 3600), "synced an hour ago")
        self.assertTrue(sync.sync_needed_after_update(self.cache, now + 25 * 3600), "over a day ago")

    def test_new_version_that_syncs_more(self):
        now = self.cache.get_state("last_sync")
        with mock.patch.object(sync, "SYNC_VERSION", sync.SYNC_VERSION + 1):
            self.assertTrue(sync.sync_needed_after_update(self.cache, now + 60))

    def test_never_synced(self):
        empty = Cache(Path(self.tmp.name) / "empty.sqlite3")
        self.assertTrue(sync.sync_needed_after_update(empty))


class ChangesTests(unittest.TestCase):
    """What's new since you last looked (changes.py): differences between one sync and the next."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cache = Cache(Path(self.tmp.name) / "cache.sqlite3")
        self.data = canvas_data()
        self.syncer = Syncer(self.cache, lambda: FakeCanvas(self.data), BASE)

    def kinds(self):
        import changes
        return sorted((c["kind"], c["item_id"]) for c in changes.unseen(self.cache))

    def change_canvas(self):
        from datetime import datetime, timezone
        d = self.data
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        a = {x["id"]: x for x in d["courses/1/assignments"]}
        a[11]["due_at"] = "2026-12-22T22:59:00Z"
        a[16]["submission"] = {"workflow_state": "graded", "score": 9, "grade": "9"}
        d["courses/1/assignments"].append(assignment(20, "Hand-in 2", due="2027-01-10T22:59:00Z"))
        d["courses/1/discussion_topics"].append({"id": 1002, "title": "Room change", "posted_at": now,
                                                 "author": {"display_name": "Teacher"}, "message": "<p>Room B</p>"})
        sub = d["courses/1/students/submissions"][0]
        sub["submission_comments"] = sub["submission_comments"] + [
            {"id": 3, "author_id": 6, "author_name": "Teacher", "comment": "See also task 3", "created_at": now},
            {"id": 4, "author_id": 5, "author_name": "Me", "comment": "Thanks", "created_at": now}]  # your own: not new
        d["courses/1/modules"][0]["items"].append({"id": 607, "position": 6, "title": "Lecture 2", "type": "File",
                                                   "content_id": 707})
        d["courses/1/modules"][0]["items_count"] = 6
        d["courses/1/files/707"] = {"id": 707, "display_name": "Lecture 2.pdf", "size": 10}

    def test_first_sync_records_nothing(self):
        self.syncer.run()
        self.assertEqual(self.kinds(), [])
        self.syncer.run()  # nothing changed in Canvas
        self.assertEqual(self.kinds(), [])

    def test_later_sync_records_what_changed(self):
        import changes
        self.syncer.run()
        self.change_canvas()
        self.syncer.run()
        self.assertEqual(self.kinds(), [("announcement", "1002"), ("comment", "11"), ("due", "11"), ("file_new", "707"),
                                        ("grade", "16"), ("task", "20")])
        by_kind = {c["kind"]: c for c in changes.unseen(self.cache)}
        self.assertEqual(by_kind["due"]["info"], {"from": "2026-12-20T22:59:00Z", "to": "2026-12-22T22:59:00Z"})
        self.assertEqual((by_kind["grade"]["info"]["score"], by_kind["grade"]["info"]["old_score"]), (9, None))
        self.assertEqual((by_kind["comment"]["info"]["count"], by_kind["comment"]["info"]["author"]), (1, "Teacher"))
        self.assertEqual(by_kind["file_new"]["title"], "Lecture 2.pdf")
        self.assertEqual(by_kind["task"]["course_name"], "Linear Algebra")
        self.syncer.run()  # the same again: nothing more
        self.assertEqual(len(self.kinds()), 6)
        # moved again: still one line, from the first date
        next(x for x in self.data["courses/1/assignments"] if x["id"] == 11)["due_at"] = "2026-12-23T22:59:00Z"
        self.syncer.run()
        due = [c for c in changes.unseen(self.cache) if c["kind"] == "due"]
        self.assertEqual([c["info"] for c in due], [{"from": "2026-12-20T22:59:00Z", "to": "2026-12-23T22:59:00Z"}])
        # hidden tasks and courses don't show; your own course name does
        self.cache.set_hidden("task", 20, True)
        self.assertNotIn(("task", "20"), self.kinds())
        self.cache.set_nickname(1, "LinAlg")
        self.assertTrue(all(c["course_name"] == "LinAlg" for c in changes.unseen(self.cache)))
        self.cache.set_hidden("course", 1, True)
        self.assertEqual(self.kinds(), [])
        self.cache.set_hidden("course", 1, False)
        changes.mark_seen(self.cache, [c["id"] for c in changes.unseen(self.cache)])
        self.assertEqual(self.kinds(), [])

    def test_failed_course_records_nothing(self):
        self.syncer.run()
        self.change_canvas()
        self.data["courses/1/modules"] = CanvasError(500, "https://canvas.example/api/v1/courses/1/modules", "broken")
        self.syncer.run()
        self.assertEqual(self.kinds(), [], "the course failed: its old rows stay and nothing is new")
        self.assertEqual({t["id"]: t["due_at"] for t in self.cache.tasks(1)}[11], "2026-12-20T22:59:00Z")
        self.assertNotIn(20, {t["id"] for t in self.cache.tasks(1)})

    def test_area_open_again_is_not_new(self):
        anns = self.data["courses/1/discussion_topics"]
        self.data["courses/1/discussion_topics"] = CanvasError(403, "x", "closed")
        self.syncer.run()
        self.data["courses/1/discussion_topics"] = anns  # an old announcement, visible again
        self.syncer.run()
        self.assertEqual(self.kinds(), [])

    def test_updated_download(self):
        self.syncer.run()
        Files(self.cache, lambda: FakeCanvas(self.data), Path(self.tmp.name) / "data").download(701)
        for f in (self.data["courses/1/files"][0], self.data["courses/1/files/701"]):
            f.update(size=6, modified_at="2026-12-01T08:00:00Z")
        self.syncer.run()
        self.assertEqual(self.kinds(), [("file_updated", "701")])
        self.syncer.run()
        self.assertEqual(self.kinds(), [("file_updated", "701")], "said once")

    def test_notification(self):
        import changes
        import subprocess
        shown = []
        self.syncer.run()
        started = time.time()
        self.change_canvas()
        self.syncer.run()
        with mock.patch.object(changes, "notify", lambda title, text, run=None: shown.append(text) or True):
            self.assertFalse(changes.after_sync(self.cache, started), "off by default")
            self.cache.set_state(changes.NOTIFY_KEY, True)
            self.assertTrue(changes.after_sync(self.cache, started))
            self.assertFalse(changes.after_sync(self.cache, time.time() + 1), "nothing new since then")
        self.assertEqual(shown, ["1 new grade, 1 new comment, 1 announcement, 1 new file, 1 new task, 1 moved due date."])
        if os.name == "nt":  # the Windows notification: no console window, the texts never on a command line
            calls = []
            self.assertTrue(changes.notify("Title <x>", "Text & more", lambda *a, **k: calls.append((a, k))))
            (args,), kw = calls[0]
            self.assertEqual(kw["creationflags"], subprocess.CREATE_NO_WINDOW)
            self.assertEqual((kw["env"]["EASYCANVAS_TITLE"], kw["env"]["EASYCANVAS_TEXT"]), ("Title <x>", "Text & more"))
            self.assertFalse(any("Text" in a for a in args))


class ChangesServerTests(ServerBase):
    def test_routes(self):
        status, _, raw = self.request("/api/changes")
        self.assertEqual((status, json.loads(raw)), (200, {"changes": [], "notify": False}))
        self.assertEqual(self.post("/api/changes/seen", {"ids": ["1"]})[0], 400)
        self.assertEqual(self.post("/api/changes/seen", {"ids": []}), (200, {"ok": True}))
        self.assertEqual(self.post("/api/changes/notify", {"on": True}), (200, {"notify": True}))
        self.assertTrue(json.loads(self.request("/api/changes")[2])["notify"])
        self.assertEqual(self.post("/api/changes/notify", {"on": False}), (200, {"notify": False}))
        self.assertEqual(self.post("/api/changes/notify", {"on": "yes"})[0], 400)


class QuitTests(ServerBase):
    def test_quit_needs_confirmation(self):
        stopped = []
        self.app.on_quit = lambda: stopped.append(True)
        self.assertEqual(self.post("/api/quit", {})[0], 400)
        self.assertEqual(stopped, [])
        self.assertEqual(self.post("/api/quit", {"confirm": True}), (200, {"ok": True}))
        self.assertEqual(stopped, [True])


class RenameTests(ServerBase):
    def get(self, path):
        status, _, raw = self.request(path)
        return json.loads(raw)

    def test_rename_survives_sync_and_shows_everywhere(self):
        course = self.get("/api/courses")["courses"][0]
        cid, canvas_name = course["id"], course["name"]
        self.assertEqual(self.post("/api/rename", {"course_id": cid, "name": "  My   course "}),
                         (200, {"ok": True, "name": "My course"}))
        self.syncer.run()  # a sync rewrites the courses table: the name must stay
        course = next(c for c in self.get("/api/courses")["courses"] if c["id"] == cid)
        self.assertEqual((course["name"], course["canvas_name"], course["nickname"]), ("My course", canvas_name, "My course"))
        tasks = [t for t in self.get("/api/tasks")["tasks"] if t["course_id"] == cid]
        self.assertTrue(tasks and all(t["course_name"] == "My course" for t in tasks))
        self.assertEqual(self.post("/api/rename", {"course_id": cid, "name": ""})[1]["name"], None)
        course = next(c for c in self.get("/api/courses")["courses"] if c["id"] == cid)
        self.assertEqual((course["name"], course["nickname"]), (canvas_name, None))

    def test_bad_requests(self):
        self.assertEqual(self.post("/api/rename", {"course_id": 999999, "name": "x"})[0], 404)
        self.assertEqual(self.post("/api/rename", {"course_id": "1", "name": "x"})[0], 400)
        cid = self.get("/api/courses")["courses"][0]["id"]
        self.assertEqual(self.post("/api/rename", {"course_id": cid, "name": "x" * 81})[0], 400)


class ObligationRuleTests(unittest.TestCase):
    """Required / optional / bonus guesses, on names like the user's real Chalmers courses."""

    def label(self, name, group=None, quiz_type=None):
        import obligation
        g = obligation.guess({"name": name}, group, quiz_type)
        return g and g["label"]

    def test_names(self):
        cases = {
            "Dugga-bonus": "bonus", "Bonusuppgift 2": "bonus",
            "Träningskopia av Dugga_1": "optional", "Practice exam": "optional", "Frivillig uppgift": "optional",
            "Ej obligatorisk inlämning": "optional", "Inte obligatorisk: extra": "optional",
            "Ersättningsuppgift för missad Biblioteksintro": "optional",
            "Compensation task for missed peer review session": "optional",
            "Omprövning av rättning / Review of grading": "optional", "Studentbarometern": "optional",
            "Obligatorisk inlämning 1": "required", "Mandatory quiz": "required",
            "Laboration 1": "required", "Laborationsrapport 2+3": "required", "Lab 2": "required",
            "Närvaro Bibliotek Del 1": "required",
            # not sure: say nothing
            "Dugga_1": None, "Inl. uppg. 1 - filinlämning": None, "Python 1 A": None, "Project Plan": None,
            "Textile Lab": None,  # a Chalmers Fuse workshop, not a course lab
        }
        for name, want in cases.items():
            self.assertEqual(self.label(name), want, name)

    def test_group_and_quiz_type(self):
        self.assertEqual(self.label("Dugga_1", "Övningsduggor"), "optional")
        self.assertEqual(self.label("Rapport", "Laborationsrapporter"), "required")
        self.assertEqual(self.label("Dugga_1", "Duggor"), None)
        self.assertEqual(self.label("Quiz 3", None, "practice_quiz"), "optional")
        self.assertEqual(self.label("Dugga-bonus", "Laborationer"), "bonus")  # the task's own name first

    def test_your_choice_wins(self):
        import obligation
        d = obligation.decide({"name": "Laboration 1"}, mine="optional")
        self.assertEqual((d["label"], d["source"]), ("optional", "you"))
        self.assertEqual(obligation.decide({"name": "Laboration 1"}, mine="nonsense")["source"], "rules")
        self.assertIsNone(obligation.decide({"name": "Dugga_1"}))


class ObligationTests(ServerBase):
    def get(self, path):
        return json.loads(self.request(path)[2])

    def test_groups_synced_and_choice_kept(self):
        self.fake.data["courses/1/assignment_groups"] = [{"id": 5, "name": "Övningsduggor", "position": 1}]
        self.fake.data["courses/1/assignments"][0]["assignment_group_id"] = 5
        self.syncer.run()
        task = next(t for t in self.get("/api/tasks")["tasks"] if t["id"] == 11)
        self.assertEqual(task["obligation"]["label"], "optional")
        self.assertIn("Övningsduggor", task["obligation"]["reason"])
        self.assertEqual(self.get("/api/task?id=11")["obligation"]["source"], "rules")

        status, body = self.post("/api/obligation", {"task_id": 11, "label": "required"})
        self.assertEqual((status, body["obligation"]["label"], body["obligation"]["source"]), (200, "required", "you"))
        self.syncer.run()  # a sync replaces the tasks: your choice stays
        self.assertEqual(self.get("/api/task?id=11")["obligation"]["source"], "you")
        self.assertEqual(self.post("/api/obligation", {"task_id": 11, "label": None})[1]["obligation"]["source"], "rules")
        self.assertEqual(self.fake.writes, [])  # only in the app, never in Canvas

    def test_bad_requests(self):
        self.assertEqual(self.post("/api/obligation", {"task_id": 11, "label": "maybe"})[0], 400)
        self.assertEqual(self.post("/api/obligation", {"task_id": "11", "label": "bonus"})[0], 400)
        self.assertEqual(self.post("/api/obligation", {"task_id": 999999, "label": "bonus"})[0], 404)


class AIObligationUnitTests(unittest.TestCase):
    def test_excerpts_keep_requirement_sentences(self):
        import ai_obligation
        text = ("Välkommen till kursen. Föreläsningar ges på tisdagar. Dessutom finns nio obligatoriska "
                "inlämningsuppgifter, en frivillig dugga, och ett antal quiz. Boken heter Kretsanalys. "
                "Lunch serveras i Kårhuset. Kaffe finns också.\n" + "12 3 5 7 " * 100 + "bonus 9 9 " + "4 4 " * 100)
        out = ai_obligation.excerpts(text)
        self.assertIn("nio obligatoriska inlämningsuppgifter, en frivillig dugga", out)
        self.assertIn("Föreläsningar ges på tisdagar.", out)  # the sentence before, for context
        self.assertNotIn("Lunch", out)
        self.assertIn("bonus", out)
        self.assertLess(len(out), 900)  # a timetable with no full stops is cut to the words around the match

    def test_quotes_must_be_in_the_text(self):
        import ai_obligation
        sent = "Man måste redovisa alla laborationer för att bli godkänd. Duggorna ger bonuspoäng."
        reply = json.dumps({"tasks": [
            {"task": "t1", "label": "required", "quote": "måste  redovisa alla laborationer"},
            {"task": "t2", "label": "bonus", "quote": "Duggorna ger bonuspoäng"},
            {"task": "t3", "label": "optional", "quote": "Övningarna är frivilliga"},  # not in the text: made up
            {"task": "t9", "label": "required", "quote": "måste redovisa alla laborationer"},  # unknown task
            {"task": "t2", "label": "required", "quote": "måste redovisa alla laborationer"},  # second answer for t2
            {"task": "t1", "label": "maybe", "quote": "Duggorna ger bonuspoäng"}]})
        got, _ = ai_obligation.parse(reply, {"t1": 11, "t2": 12, "t3": 13}, sent)
        self.assertEqual([(t, lb) for t, lb, _ in got], [(11, "required"), (12, "bonus")])


class AIObligationTests(ServerBase):
    """The AI reads the course's own texts to label tasks (ai_obligation.py), only on opted-in courses."""
    KEY = AITests.KEY

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.ai = FakeAI()
        with cls.cache.connect() as db:  # another course, which must never reach the AI
            db.execute("INSERT INTO tasks (id, course_id, name, kind, status) VALUES (2101, 2, 'Secret physics lab', "
                       "'assignment', 'todo')")

    @classmethod
    def tearDownClass(cls):
        cls.ai.close()
        super().tearDownClass()

    def setUp(self):
        AICourseTests.setUp(self)
        with self.cache.connect() as db:
            db.execute("DELETE FROM ai_obligation")
            db.execute("DELETE FROM task_obligation")
            db.execute("UPDATE course_info SET syllabus = ? WHERE course_id = 1",
                       ("<p>Kursens upplägg. Inlämningsuppgifterna är obligatoriska och måste vara godkända. "
                        "Boken heter Linjär algebra. Lunch serveras i Kårhuset.</p>",))

    def tearDown(self):
        AITests.tearDown(self)

    def setup_fake(self):
        return AITests.setup_fake(self)

    def run_ai(self, **extra):
        return self.post("/api/ai/obligation/run", {"course_id": 1, **extra})

    def test_only_opted_in_courses(self):
        self.setup_fake()
        self.assertEqual(self.run_ai(agree=True)[0], 409)
        self.assertEqual(self.request("/api/ai/obligation/preview?id=1")[0], 409)
        self.assertFalse([r for r in self.ai.requests if r[0] == "POST"])

    def test_preview_agree_run_and_order(self):
        self.setup_fake()
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        status, body = self.run_ai()
        self.assertEqual((status, body.get("needs_agreement")), (409, True))
        self.assertFalse([r for r in self.ai.requests if r[0] == "POST"])  # nothing sent before you agree
        p = json.loads(self.request("/api/ai/obligation/preview?id=1")[2])
        self.assertIn("Inlämningsuppgifterna är obligatoriska", p["prompts"][0])
        self.assertIn("Hand-in 1", p["prompts"][0])
        self.assertNotIn("Lunch", p["prompts"][0])
        self.assertNotIn("Secret physics", p["prompts"][0])  # another course

        tid = next(k for k, v in [(line.split(" | ")[0], line) for line in p["prompts"][0].splitlines()]
                   if "Hand-in 1" in v)
        self.ai.reply = json.dumps({"tasks": [{"task": tid, "label": "required",
                                               "quote": "Inlämningsuppgifterna är obligatoriska"}]})
        status, body = self.run_ai(agree=True)
        self.assertEqual((status, body["run"]["tasks"], body["run"]["sources"]), (200, 1, ["Syllabus"]), body)
        self.assertNotIn(self.KEY.encode(), json.dumps(body).encode())
        o = json.loads(self.request("/api/task?id=11")[2])["obligation"]
        self.assertEqual((o["label"], o["source"], o["quote"]), ("required", "ai", "Inlämningsuppgifterna är obligatoriska"))

        self.post("/api/obligation", {"task_id": 11, "label": "optional"})  # your choice wins
        self.assertEqual(json.loads(self.request("/api/task?id=11")[2])["obligation"]["source"], "you")
        self.post("/api/obligation", {"task_id": 11, "label": None})
        self.syncer.run()  # kept across syncs
        self.assertEqual(json.loads(self.request("/api/task?id=11")[2])["obligation"]["source"], "ai")
        self.post("/api/ai/course", {"course_id": 1, "on": False})  # Stop: the AI's labels go
        self.assertNotEqual(json.loads(self.request("/api/task?id=11")[2])["obligation"] and
                            json.loads(self.request("/api/task?id=11")[2])["obligation"]["source"], "ai")
        self.assertEqual(self.fake.writes, [])

    def test_nothing_to_read(self):
        self.setup_fake()
        self.post("/api/ai/course", {"course_id": 1, "on": True})
        with self.cache.connect() as db:
            db.execute("UPDATE course_info SET syllabus = '<p>Välkommen!</p>' WHERE course_id = 1")
            db.execute("UPDATE pages SET title = 'Week 1' WHERE course_id = 1")
        status, body = self.run_ai(agree=True)
        self.assertEqual(status, 409)
        self.assertIn("don't say anything about what's required", body["error"])
        self.assertFalse([r for r in self.ai.requests if r[0] == "POST" and r[1].endswith("completions")])


class PageTests(unittest.TestCase):
    def test_no_browser_popups(self):
        """confirm()/alert()/prompt() can be switched off in the browser, which would leave the app unable to ask
        before anything that changes Canvas or deletes files. The page uses its own ask() and tell() instead."""
        import re
        found = []
        for js in sorted((Path(__file__).parent / "web" / "js").glob("*.js")):
            for n, line in enumerate(js.read_text(encoding="utf-8").splitlines(), 1):
                code = line.split("//", 1)[0]
                if re.search(r"(?<![.\w])(window\.)?(confirm|alert|prompt)\s*\(", code):
                    found.append(f"{js.name}:{n}")
        self.assertEqual(found, [], "use ask() / tell() from core.js")

    def test_every_script_is_loaded(self):
        """A script missing from index.html (or loaded in the wrong order) only fails once someone opens that view."""
        web = Path(__file__).parent / "web"
        loaded = re.findall(r'<script src="js/([\w.]+)"', (web / "index.html").read_text(encoding="utf-8"))
        self.assertEqual(sorted(loaded), sorted(p.name for p in (web / "js").glob("*.js")))
        self.assertEqual((loaded[0], loaded[1], loaded[-1]), ("theme.js", "core.js", "main.js"))

    def test_window_widths_agree(self):
        """The widths where the panes change are written in the stylesheet and in the scripts."""
        web = Path(__file__).parent / "web"
        css, docs, main = [(web / p).read_text(encoding="utf-8") for p in ("style.css", "js/docs.js", "js/main.js")]
        self.assertIn("@media (max-width: 999px)", css)
        self.assertIn("(min-width: 1000px)", docs)
        self.assertIn("(max-width: 1299px)", main)

    def test_colours_only_in_tokens(self):
        """Colours come from tokens.css, or the user couldn't change them in Settings."""
        web = Path(__file__).parent / "web"
        for name in ("style.css", "content.css"):
            css = re.sub(r"/\*.*?\*/", "", (web / name).read_text(encoding="utf-8"), flags=re.S)
            found = re.findall(r"#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch)\(|(?<![\w-])(?:white|black)(?![\w-])", css)
            self.assertEqual(found, [], name)
            used = set(re.findall(r"var\(--([\w-]+)", css)) - {"font", "badge"}
            self.assertLessEqual(used, set(self.themes()["workbench"]["light"]), f"{name}: a colour Settings doesn't have")

    def themes(self):
        js = (Path(__file__).parent / "web" / "js" / "theme.js").read_text(encoding="utf-8")
        return json.loads(re.search(r"^const PRESETS = (\{.*?^\});", js, re.S | re.M).group(1))

    def test_default_theme_is_the_one_in_tokens(self):
        css = (Path(__file__).parent / "web" / "tokens.css").read_text(encoding="utf-8")
        light, dark, chosen = [dict(re.findall(r"--([\w-]+): (#[0-9a-f]{6})", block)) for block in re.split(r"@media|:root\[data", css)]
        self.assertEqual(light, self.themes()["workbench"]["light"])
        self.assertEqual(dark, self.themes()["workbench"]["dark"])
        self.assertEqual(chosen, dark, "dark by the computer and dark by choice are the same")

    def test_ready_made_themes_are_readable(self):
        """Every text colour has at least 4.5:1 contrast on what's behind it (the list Settings warns about too)."""
        def light(colour):
            c = [int(colour[i:i + 2], 16) / 255 for i in (1, 3, 5)]
            r, g, b = [x / 12.92 if x <= 0.04045 else ((x + 0.055) / 1.055) ** 2.4 for x in c]
            return 0.2126 * r + 0.7152 * g + 0.0722 * b
        js = (Path(__file__).parent / "web" / "js" / "appearance.js").read_text(encoding="utf-8")
        pairs = json.loads(re.search(r"const READABLE = (\[.*?\]);", js, re.S).group(1))
        themes, bad = self.themes(), []
        for name, theme in themes.items():
            for look in ("light", "dark"):
                c = {**themes["workbench"][look], **theme[look]}
                self.assertEqual(set(c), set(themes["workbench"][look]), name)
                for a, b in pairs:
                    hi, lo = sorted((light(c[a]), light(c[b])), reverse=True)
                    if (hi + 0.05) / (lo + 0.05) < 4.5:
                        bad.append(f"{name} {look}: {a} on {b} {(hi + 0.05) / (lo + 0.05):.2f}")
        self.assertEqual(bad, [])


class ExportTests(ServerBase):
    def test_export_for_the_extension(self):
        import io
        files = self.app.files
        data = files.data_dir / "files" / "1"
        data.mkdir(parents=True, exist_ok=True)
        (data / "701-Lecture 1.pdf").write_bytes(b"%PDF new")
        (data / "701-Lecture 1 (old 2026-12-01).pdf").write_bytes(b"%PDF old")
        self.app.cache.save_download({"file_id": 701, "course_id": 1, "name": "Lecture 1.pdf", "path": "files/1/701-Lecture 1.pdf",
                                      "size": 8, "updated_at": None, "modified_at": None, "fetched_at": 5.0,
                                      "old_copies": json.dumps(["files/1/701-Lecture 1 (old 2026-12-01).pdf"])})
        self.app.cache.set_nickname(1, "Åsas kurs")
        self.app.cache.set_hidden("task", 12, True)
        self.app.cache.set_obligation(11, "bonus")
        self.app.cache.save_quiz_review(5, 1, {"questions": [], "source": "app"}, 6.0)
        self.addCleanup(self.app.cache.set_nickname, 1, None)
        self.addCleanup(self.app.cache.set_hidden, "task", 12, False)
        self.addCleanup(self.app.cache.set_obligation, 11, None)
        self.addCleanup(self.app.cache.delete_download, 701)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://127.0.0.1:{self.app.port}/api/export") as r:
            self.assertEqual(r.headers["Content-Type"], "application/zip")
            z = zipfile.ZipFile(io.BytesIO(r.read()))
        out = json.loads(z.read("export.json"))
        self.assertEqual(out["nicknames"], [{"course_id": 1, "name": "Åsas kurs"}])
        self.assertIn({"kind": "task", "id": 12}, out["hidden"])
        self.assertIn({"task_id": 11, "label": "bonus"}, out["obligations"])
        self.assertEqual(out["quiz_reviews"][0]["review"]["source"], "app")
        d = [d for d in out["downloads"] if d["file_id"] == 701][0]
        self.assertEqual(z.read(d["entry"]), b"%PDF new")
        self.assertEqual(d["old_copies"][0]["name"], "Lecture 1 (old 2026-12-01).pdf")
        self.assertEqual(z.read(d["old_copies"][0]["entry"]), b"%PDF old")


class DeleteDownloadsTests(ServerBase):
    def test_list_and_delete(self):
        self.files.download(701)
        status, _, raw = self.request("/api/downloads")
        rows = json.loads(raw)["files"]
        self.assertEqual([(r["file_id"], r["present"], r["course"]) for r in rows], [(701, True, "MVE001")])
        self.assertEqual(self.post("/api/download/delete", {"file_ids": [701]})[0], 400, "must confirm")
        self.assertEqual(self.post("/api/download/delete", {"file_ids": "701", "confirm": True})[0], 400)
        status, out = self.post("/api/download/delete", {"file_ids": [701, 999], "confirm": True})
        self.assertEqual((status, out["removed"], len(out["problems"])), (200, 1, 1))
        self.assertEqual(json.loads(self.request("/api/downloads")[2])["files"], [])


class HandInCanvas(FakeCanvas):
    """The fake Canvas plays the three upload steps and the hand-in itself (handin.py)."""
    host = "canvas.example"

    def __init__(self, data):
        super().__init__(data)
        self.uploads = []

    def send(self, method, path, data=None, json_body=None):
        self.writes.append((method, path, data))
        if path.endswith("/submissions/self/files"):
            return {"upload_url": "https://uploads.example/bucket", "upload_params": {"key": "k1", "Policy": "p"}}
        if path.endswith("/submissions"):
            a = self.data[path.rsplit("/", 1)[0]]
            sub = a.setdefault("submission", {})
            sub.update(workflow_state="submitted", submitted_at="2026-12-19T12:00:00Z",
                       attempt=(sub.get("attempt") or 0) + 1, submission_type=data["submission[submission_type]"])
            return dict(sub)
        raise AssertionError(f"unexpected send {method} {path}")

    def upload_file(self, upload_url, params, filename, path, content_type="application/octet-stream"):
        self.uploads.append((upload_url, dict(params), filename, Path(path).read_bytes(), content_type))
        fid = 900 + len(self.uploads)
        return 301, f"https://canvas.example/api/v1/files/{fid}/create_success?uuid=u", {}

    def get(self, path, params=None):
        m = re.match(r"https://canvas\.example/api/v1/files/(\d+)/create_success", path)
        if m:
            self.calls.append(path)
            return {"id": int(m.group(1)), "display_name": "x"}
        return super().get(path, params)


class HandInTests(unittest.TestCase):
    def setUp(self):
        from handin import HandIn
        self.tmp = tempfile.TemporaryDirectory()
        self.cache = Cache(Path(self.tmp.name) / "cache.sqlite3")
        data = canvas_data()
        a = dict(next(x for x in data["courses/1/assignments"] if x["id"] == 11))
        a.update(allowed_extensions=["pdf", "txt"], allowed_attempts=3, submission_types=["online_upload", "online_text_entry"],
                 submission={"workflow_state": "unsubmitted", "attempt": 0}, due_at="2099-01-01T00:00:00Z")
        data["courses/1/assignments/11"] = a
        self.fake = HandInCanvas(data)
        Syncer(self.cache, lambda: self.fake, BASE).run()
        self.data = Path(self.tmp.name) / "data"
        self.h = HandIn(self.cache, lambda: self.fake, self.data)

    def tearDown(self):
        self.tmp.cleanup()

    def pick(self, name, body=b"%PDF-1 my report"):
        import io
        return self.h.add_file(11, name, io.BytesIO(body), len(body))["token"]

    def test_options_come_from_canvas_now(self):
        opt = self.h.options(11)
        self.assertEqual((opt["kinds"], opt["extensions"], opt["attempts_left"], opt["why_not"]),
                         (["text", "files"], ["pdf", "txt"], 3, None))
        self.assertIn("courses/1/assignments/11", self.fake.calls, "asked live, not from the cache")
        self.fake.data["courses/1/assignments/11"]["locked_for_user"] = True
        self.fake.data["courses/1/assignments/11"]["lock_explanation"] = "<p>This assignment was locked Dec 1.</p>"
        self.assertEqual(self.h.options(11)["why_not"], "This assignment was locked Dec 1.")

    def test_hand_in_files(self):
        token = self.pick("Report.pdf")
        r = self.h.submit(11, "files", files=[token], comment="Thanks!", confirm=True)
        self.assertEqual((r["attempt"], r["files"]), (1, ["Report.pdf"]))
        url, params, name, body, ctype = self.fake.uploads[0]
        self.assertEqual((url, params, name, body, ctype),
                         ("https://uploads.example/bucket", {"key": "k1", "Policy": "p"}, "Report.pdf", b"%PDF-1 my report",
                          "application/pdf"))
        method, path, data = self.fake.writes[-1]
        self.assertEqual(path, "courses/1/assignments/11/submissions")
        self.assertEqual(data, {"submission[submission_type]": "online_upload", "submission[file_ids][]": [901],
                                "comment[text_comment]": "Thanks!"})
        self.assertEqual(self.fake.writes[0][2], {"name": "Report.pdf", "size": "16", "content_type": "application/pdf"})
        self.assertEqual(self.cache.task(11)["status"], "submitted", "shown as handed in without a sync")
        self.assertFalse(any((self.data / "handin").rglob("*.pdf")), "the temporary copy is gone")

    def test_hand_in_text_and_link(self):
        self.h.submit(11, "text", text="Line one\nline <two>\n\nSecond para", confirm=True)
        self.assertEqual(self.fake.writes[-1][2]["submission[body]"],
                         "<p>Line one<br>line &lt;two&gt;</p><p>Second para</p>")
        from handin import HandInError
        with self.assertRaises(HandInError):  # this assignment doesn't take links
            self.h.submit(11, "url", url="https://example.org/report", confirm=True)

    def test_refusals_send_nothing(self):
        from handin import HandInError
        with self.assertRaises(HandInError):
            self.h.submit(11, "files", files=[self.pick("Report.pdf")], confirm=False)
        with self.assertRaises(HandInError):  # not an allowed file type: refused before any upload
            self.h.submit(11, "files", files=[self.pick("photo.png")], confirm=True)
        with self.assertRaises(HandInError):
            self.h.submit(11, "files", files=["no-such-token"], confirm=True)
        with self.assertRaises(HandInError):
            self.h.submit(11, "text", text="   ", confirm=True)
        self.fake.data["courses/1/assignments/11"]["submission"]["attempt"] = 3  # all attempts used
        with self.assertRaises(HandInError):
            self.h.submit(11, "text", text="late idea", confirm=True)
        self.assertEqual(self.fake.writes, [])
        self.assertEqual(self.fake.uploads, [])

    def test_upload_confirmed_only_on_canvas(self):
        """The upload's last step carries the token, so it's only followed when it points at Canvas itself."""
        from handin import HandInError
        self.fake.upload_file = lambda *a, **k: (301, "https://evil.example/steal", {})
        with self.assertRaises(HandInError):
            self.h.submit(11, "files", files=[self.pick("Report.pdf")], confirm=True)
        self.assertNotIn("https://evil.example/steal", self.fake.calls)
        self.assertFalse(any(w[1].endswith("/submissions") for w in self.fake.writes), "nothing handed in")

    def test_file_names_are_made_safe(self):
        import io
        out = self.h.add_file(11, "..\\..\\evil:name?.pdf", io.BytesIO(b"x"), 1)
        self.assertEqual(out["name"], "evil_name_.pdf")
        self.assertTrue(all(str(p).startswith(str(self.data / "handin")) for p in (self.data / "handin").rglob("*")))

    def test_upload_never_sends_the_token(self):
        """canvas_api.upload_file goes to another server: no Authorization, no cookies, redirects not followed."""
        import canvas_api
        seen = {}

        class Opener:
            def open(self, req, timeout=None):
                seen["headers"] = {k.lower(): v for k, v in req.header_items()}
                seen["body"] = b"".join(req.data)
                return mock.MagicMock(getcode=lambda: 201, read=lambda: b'{"id": 5}', headers={},
                                      __enter__=lambda s: s, __exit__=lambda *a: False)
        api = canvas_api.Canvas("https://canvas.example", token="1234~secret")
        api._opener = Opener()
        f = Path(self.tmp.name) / "r.pdf"
        f.write_bytes(b"PDFDATA")
        code, loc, answer = api.upload_file("https://uploads.example/b", {"key": "k", "acl": "private"}, "r.pdf", str(f),
                                            "application/pdf")
        self.assertEqual((code, answer), (201, {"id": 5}))
        self.assertNotIn("authorization", seen["headers"])
        self.assertNotIn("cookie", seen["headers"])
        body = seen["body"]
        self.assertLess(body.index(b'name="key"'), body.index(b'name="acl"'))
        self.assertLess(body.index(b'name="acl"'), body.index(b'name="file"'), "the file comes last")
        self.assertIn(b"PDFDATA", body)
        with self.assertRaises(ValueError):
            api.upload_file("http://uploads.example/b", {}, "r.pdf", str(f))


class HandInServerTests(ServerBase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        from handin import HandIn
        cls.app.handin = HandIn(cls.cache, lambda: cls.fake, Path(cls.tmp.name) / "data")

    def test_file_route(self):
        status, _, raw = self.request("/api/handin/file?task_id=11", "POST",
                                      {"X-Canvas-App": "1", "X-File-Name": "My%20report.pdf"}, b"hello")
        out = json.loads(raw)
        self.assertEqual((status, out["name"], out["size"]), (200, "My report.pdf", 5))
        status, _, _ = self.request("/api/handin/file?task_id=11", "POST", {"X-File-Name": "a.pdf"}, b"x")
        self.assertEqual(status, 403, "needs the X-Canvas-App header")
        self.assertEqual(self.post("/api/handin/remove", {"token": out["token"]})[0], 200)
        self.assertEqual(self.post("/api/handin", {"task_id": 11, "kind": "text", "text": "hi"})[0], 400, "must confirm")
        self.assertEqual(self.fake.writes, [])


class TaskDownloadAllTests(ServerBase):
    """"Download all material…" on a task page: only that task's files, after a confirmation."""

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.fake.data["courses/1/files/703"]["url"] = "https://canvas.example/files/703/download?verifier=E"
        cls.fake.data["downloads"]["https://canvas.example/files/703/download?verifier=E"] = b"%PDF-ex"

    def offered(self, task_id=11):
        status, _, raw = self.request(f"/api/task/files?id={task_id}")
        self.assertEqual(status, 200)
        return {f["id"]: f for f in json.loads(raw)["files"]}

    def test_download_all(self):
        files = self.offered()
        self.assertEqual([(i, f["main"], f["state"]) for i, f in files.items()],
                         [(701, True, "new"), (702, True, "new"), (703, True, "new"), (704, False, "locked")],
                         "the main list first, then Maybe related; pages aren't offered")
        self.assertEqual(files[702]["size"], 2000)
        status, out = self.post("/api/task/download", {"task_id": 11, "file_ids": [701, 702, 703, 704], "confirm": True})
        self.assertEqual(status, 200)
        res = {r["file_id"]: r for r in out["results"]}
        self.assertTrue(res[701]["ok"])
        self.assertFalse(res[702]["ok"])
        self.assertIn("locked", res[702]["error"], "Canvas refuses this one: said in plain words")
        self.assertTrue(res[703]["ok"], "a failing file doesn't stop the rest")
        self.assertEqual(res[704]["skipped"], "locked")
        self.assertEqual(out["downloaded"], 2)
        self.assertEqual(self.files.local_path(703).read_bytes(), b"%PDF-ex")
        self.assertEqual(self.offered()[701]["state"], "have")
        task = json.loads(self.request("/api/task?id=11")[2])
        self.assertTrue(next(c for c in task["material"]["main"] if c.get("id") == 701)["downloaded"])
        before = self.fake.calls.count("download https://canvas.example/files/701/download?verifier=V1")
        status, out = self.post("/api/task/download", {"task_id": 11, "file_ids": [701], "confirm": True})
        self.assertEqual(out["results"][0]["skipped"], "already downloaded")
        self.assertEqual(self.fake.calls.count("download https://canvas.example/files/701/download?verifier=V1"), before)

    def test_refuses_what_isnt_this_tasks(self):
        calls = len(self.fake.calls)
        ok = {"task_id": 11, "file_ids": [701], "confirm": True}
        self.assertEqual(self.post("/api/task/download", dict(ok, confirm=None))[0], 400, "the page must confirm")
        self.assertEqual(self.post("/api/task/download", dict(ok, file_ids="701"))[0], 400)
        self.assertEqual(self.post("/api/task/download", dict(ok, file_ids=[]))[0], 400)
        self.assertEqual(self.post("/api/task/download", dict(ok, file_ids=[701] * 41))[0], 400, "capped")
        self.assertEqual(self.post("/api/task/download", dict(ok, task_id=999))[0], 404)
        status, out = self.post("/api/task/download", dict(ok, file_ids=[701, 705]))
        self.assertEqual(status, 400, "705 is in the course but not in this task's material")
        self.assertIn("nothing was downloaded", out["error"])
        self.assertEqual(self.post("/api/task/download", dict(ok, task_id=12))[0], 400, "701 isn't task 12's")
        self.assertEqual(self.fake.calls[calls:], [], "nothing asked of Canvas")
        self.assertEqual(self.request("/api/task/download", "POST", {"Content-Type": "application/json"},
                                      json.dumps(ok).encode())[0], 403, "needs the app's header")
        self.assertEqual(self.request("/api/task/files?id=999")[0], 404)


@unittest.skipUnless(os.name == "nt", "the installer is for Windows")
class InstallTests(unittest.TestCase):
    """install.py and uninstall.py on scratch folders: real shortcut files, no registry, no real Start menu."""

    def setUp(self):
        import install
        self.install = install
        self.tmp = Path(tempfile.mkdtemp(prefix="ec-install-"))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.tmp, ignore_errors=True))
        self.folders = {n: self.tmp / n for n in ("start_menu", "startup", "desktop")}
        src = self.tmp / "download"  # like an unpacked ZIP from GitHub
        for rel, text in (("canvas-app/app.py", "app"), ("canvas-app/launch.py", "x"), ("canvas-app/uninstall.py", "u"),
                          ("canvas-downloader/canvas_api.py", "api"), ("canvas-app/data/cache.sqlite3", "NOT MINE"),
                          ("canvas-app/__pycache__/x.pyc", "junk"), ("README.md", "hi")):
            (src / rel).parent.mkdir(parents=True, exist_ok=True)
            (src / rel).write_text(text)
        self.src = src

    def run_install(self, **kw):
        return self.install.install(source=self.src, target=self.tmp / "Programs" / "EasyCanvas", python=sys.executable,
                                    folders=self.folders, registry=False, say=lambda *_: None, **kw)

    def test_install_copy_and_shortcuts(self):
        target = self.tmp / "Programs" / "EasyCanvas"
        (target / "canvas-app" / "data").mkdir(parents=True)
        (target / "canvas-app" / "data" / "cache.sqlite3").write_text("my data")
        rec = self.run_install(desktop=True, at_login=True)
        self.assertEqual((target / "canvas-app" / "app.py").read_text(), "app")
        self.assertEqual((target / "canvas-app" / "data" / "cache.sqlite3").read_text(), "my data", "data kept")
        self.assertFalse((target / "canvas-app" / "__pycache__").exists())
        names = sorted(Path(l).name for l in rec["shortcuts"])
        self.assertEqual(names, ["EasyCanvas (background).lnk", "EasyCanvas.lnk", "EasyCanvas.lnk", "Uninstall EasyCanvas.lnk"])
        for link in rec["shortcuts"]:
            self.assertTrue(Path(link).exists(), link)
        self.assertFalse(rec["in_place"])

        import uninstall
        uninstall.uninstall(root=target, say=lambda *_: None)
        for link in rec["shortcuts"]:
            self.assertFalse(Path(link).exists(), link)
        self.assertEqual((target / "canvas-app" / "data" / "cache.sqlite3").read_text(), "my data", "data kept")
        self.assertFalse((target / "canvas-app" / "app.py").exists())
        self.assertFalse((target / "README.md").exists())

    def test_uninstall_everything(self):
        target = self.tmp / "Programs" / "EasyCanvas"
        self.run_install(desktop=False)
        (target / "canvas-app" / "data").mkdir()
        token = self.tmp / ".canvas_token"
        token.write_text("t")
        import uninstall
        uninstall.uninstall(root=target, remove_data=True, data_paths=(token,), say=lambda *_: None)
        self.assertFalse(target.exists())
        self.assertFalse(token.exists())

    def test_git_clone_is_used_in_place_and_never_deleted(self):
        (self.src / ".git").mkdir()
        rec = self.install.install(source=self.src, python=sys.executable, folders=self.folders, registry=False,
                                   say=lambda *_: None, desktop=False)
        self.assertTrue(rec["in_place"])
        self.assertEqual(Path(rec["root"]), self.src)
        import uninstall
        uninstall.uninstall(root=self.src, say=lambda *_: None)
        self.assertTrue((self.src / "canvas-app" / "app.py").exists())
        self.assertFalse(any(self.folders["start_menu"].iterdir()))


class SandboxTests(unittest.TestCase):
    def test_tests_never_touch_real_files(self):
        home = Path.home().resolve()
        for path in (settings.TOKEN_FILE, settings.AI_KEY_FILE, settings.DATA_DIR, settings.AI_CONFIG_FILE):
            self.assertTrue(str(Path(path).resolve()).startswith(str(_SANDBOX.resolve())), path)
            self.assertNotEqual(Path(path).resolve().parent, home, path)


class UpdateTests(unittest.TestCase):
    """updates.py with a fake GitHub: nothing is fetched from the internet."""
    NEW = "b" * 40
    OLD = "a" * 40

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "EasyCanvas"
        (self.root / "canvas-app" / "data").mkdir(parents=True)
        (self.root / "canvas-app" / "data" / "cache.sqlite3").write_text("mine")
        (self.root / "canvas-app" / "app.py").write_text("old")
        (self.root / "canvas-app" / "gone.py").write_text("removed upstream")
        (self.root / "notes.txt").write_text("the user's own file")
        (self.root / ".installed-files").write_text(json.dumps(["canvas-app/app.py", "canvas-app/gone.py"]))
        (self.root / ".installed-version").write_text(json.dumps({"commit": self.OLD}))
        self.zip_files = {"canvas-app/app.py": "new", "canvas-app/web/js/new.js": "js",
                          "canvas-app/data/cache.sqlite3": "evil overwrite"}
        self.fetched = []

    def tearDown(self):
        self.tmp.cleanup()

    def test_git_runs_hidden_and_once(self):
        """The page asks for the version on every load. From the windowless app each git run used to flash a console
        window, so git runs without one, and the version is looked up once per start."""
        import subprocess
        import updates
        (self.root / ".git").mkdir()
        calls = []

        def fake_run(args, **kw):
            calls.append(kw)
            return mock.Mock(returncode=0, stdout=self.OLD if "rev-parse" in args else "2026-12-19T10:00:00+01:00", stderr="")
        u = updates.Updater(root=self.root, get=lambda *a, **k: b"", run=fake_run)
        with mock.patch.object(updates.shutil, "which", lambda name: "git"):
            for _ in range(5):
                self.assertEqual(u.current()["commit"], self.OLD)
        self.assertEqual(len(calls), 2, "rev-parse and log, once")
        self.assertTrue(all(kw.get("creationflags") == getattr(subprocess, "CREATE_NO_WINDOW", 0) for kw in calls))
        self.assertTrue(all(kw.get("stdin") is subprocess.DEVNULL for kw in calls))

    def zip_bytes(self, files):
        import io, zipfile
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            for name, text in files.items():
                z.writestr(f"EasyCanvas-{self.NEW}/{name}", text)
        return buf.getvalue()

    def fake_get(self, url, limit=0):
        self.fetched.append(url)
        if url.endswith("/commits/main"):
            return json.dumps({"sha": self.NEW, "commit": {"message": "Newest\n\ndetails",
                                                           "committer": {"date": "2026-12-20T10:00:00Z"}}}).encode()
        if "/compare/" in url:
            return json.dumps({"status": "ahead", "ahead_by": 2, "commits": [
                {"commit": {"message": "First change"}}, {"commit": {"message": "Newest"}}]}).encode()
        if url.startswith("https://codeload.github.com/"):
            return self.zip_bytes(self.zip_files)
        raise AssertionError(url)

    def updater(self):
        from updates import Updater
        return Updater(root=self.root, repo="someone/EasyCanvas", get=self.fake_get)

    def test_check_and_install_download(self):
        u = self.updater()
        s = u.check()
        self.assertTrue(s["available"])
        self.assertEqual(s["notes"], ["Newest", "First change"], "newest first")
        self.assertEqual(s["current"]["commit"], self.OLD)
        u.install()
        self.assertIn(f"https://codeload.github.com/someone/EasyCanvas/zip/{self.NEW}", self.fetched, "that exact version")
        self.assertEqual((self.root / "canvas-app/app.py").read_text(), "new")
        self.assertEqual((self.root / "canvas-app/web/js/new.js").read_text(), "js")
        self.assertEqual((self.root / "canvas-app/data/cache.sqlite3").read_text(), "mine", "data is never touched")
        self.assertFalse((self.root / "canvas-app/gone.py").exists(), "removed upstream, installed by us")
        self.assertEqual((self.root / "notes.txt").read_text(), "the user's own file", "not ours: kept")
        self.assertEqual(u.current()["commit"], self.NEW)
        self.assertFalse(u.check()["available"])

    def test_refuses_strange_downloads(self):
        from updates import UpdateError, Updater, fetch
        for bad in ({"../outside.py": "x", "canvas-app/app.py": "new"}, {"canvas-app/other.py": "no app.py"}):
            self.zip_files = bad
            u = self.updater()
            u.check()
            with self.assertRaises(UpdateError):
                u.install()
            self.assertEqual((self.root / "canvas-app/app.py").read_text(), "old", "nothing changed")
        self.assertFalse((self.root.parent / "outside.py").exists())
        with self.assertRaises(UpdateError):
            fetch("https://example.com/evil.zip")  # only GitHub
        with self.assertRaises(UpdateError):
            Updater(root=self.root, get=self.fake_get).install()  # no check yet

    def test_unknown_version_and_unpushed_changes(self):
        (self.root / ".installed-version").unlink()
        self.assertTrue(self.updater().check()["available"], "a download from before updates existed")
        from updates import UpdateError

        def no_compare(url, limit=0):
            if "/compare/" in url:
                raise UpdateError("GitHub answered with error 404.")
            return self.fake_get(url)
        (self.root / ".installed-version").write_text(json.dumps({"commit": "c" * 40}))
        from updates import Updater
        self.assertFalse(Updater(root=self.root, get=no_compare).check()["available"], "GitHub doesn't know it")

    def test_git_copy_with_changes_is_not_updated(self):
        import shutil, subprocess
        if not shutil.which("git"):
            self.skipTest("git not installed")
        run = lambda *a: subprocess.run(["git", "-C", str(self.root), *a], capture_output=True, check=True)
        run("init", "-q", "-b", "main")
        run("-c", "user.name=t", "-c", "user.email=t@t", "add", "canvas-app/app.py")
        run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x")
        (self.root / "canvas-app/app.py").write_text("edited by hand")
        u = self.updater()
        self.assertEqual(u.current()["how"], "git")
        u.check()
        from updates import UpdateError
        with self.assertRaises(UpdateError) as e:
            u.install()
        self.assertIn("changes that aren't committed", str(e.exception))
        self.assertEqual((self.root / "canvas-app/app.py").read_text(), "edited by hand")

    def test_api(self):
        app = app_module.App(None, None, 0, updater=self.updater())
        self.assertEqual(app.api_update_install({}, {})[0], 400, "needs confirm")
        app.api_update_check({})
        restarted = []
        app.on_restart = lambda: restarted.append(1)
        status, body = app.api_update_install({}, {"confirm": True})
        self.assertEqual((status, restarted), (200, [1]))
        self.assertTrue(app.restart_requested)


class QuizTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cache = Cache(Path(self.tmp.name) / "cache.sqlite3")
        self.fake = FakeQuizCanvas(canvas_data())
        Syncer(self.cache, lambda: self.fake, BASE).run()
        from quizzes import Quizzes
        self.app = app_module.App(self.cache, None, 0, None, BASE, None, Quizzes(self.cache, lambda: self.fake, None))
        self.quizzes = self.app.quizzes

    def tearDown(self):
        self.tmp.cleanup()

    def test_take_a_quiz(self):
        from quizzes import QuizError
        s = self.quizzes.status(41)
        self.assertTrue(s["can_take_here"])
        self.assertFalse(s["in_progress"])
        with self.assertRaises(QuizError):
            self.quizzes.start(41)  # not confirmed: nothing sent
        self.assertEqual(self.fake.writes, [])
        a = self.quizzes.start(41, confirm=True)
        self.assertEqual(a["attempt"], 3)
        text = json.dumps(a)
        self.assertNotIn(FakeQuizCanvas.TOKEN, text, "the attempt's key stays on the server")
        self.assertNotIn("weight", text, "which answer is right never reaches the page")
        self.assertNotIn("exact", text)
        self.assertNotIn("script", a["questions"][0]["html"])
        by_id = {q["id"]: q for q in a["questions"]}
        self.assertEqual([c["text"] for c in by_id[1]["choices"]], ["4", "5"])
        self.assertEqual(by_id[3]["blanks"], [{"id": "color1"}])
        self.assertEqual([o["text"] for o in by_id[4]["blanks"][0]["options"]], ["blue", "green"])
        self.assertEqual(by_id[5]["matches"], [{"id": 501, "text": "Stockholm"}])
        self.assertFalse(by_id[8]["answerable"])
        # a second start picks up the open attempt instead of starting another
        self.quizzes.forget(41)
        self.assertTrue(self.quizzes.status(41)["in_progress"])
        self.assertEqual(self.quizzes.start(41)["attempt"], 3, "resuming needs no confirmation")
        self.assertEqual(sum(1 for w in self.fake.writes if w[1].endswith("/submissions")), 1)
        # answers in Canvas's shapes
        self.quizzes.answer(41, 3, [{"id": 1, "answer": 11}, {"id": 2, "answer": [21]}, {"id": 3, "answer": {"color1": "red"}},
                                 {"id": 4, "answer": {"sky": 41}}, {"id": 5, "answer": [{"answer_id": 51, "match_id": 501}]},
                                 {"id": 6, "answer": "3.14"}, {"id": 7, "answer": "Because"}])
        self.assertEqual(self.fake.saved[5], [{"answer_id": 51, "match_id": 501}])
        self.assertEqual(self.quizzes.attempt(41)["questions"][0]["answer"], 11, "saved answers come back")
        for bad in ({"x": {"y": 1}}, [{"answer_id": "1"}], "x" * 20000, True):
            with self.assertRaises(QuizError):
                self.quizzes.answer(41, 3, [{"id": 1, "answer": bad}])
        # turning in
        with self.assertRaises(QuizError):
            self.quizzes.turn_in(41, 3)
        r = self.quizzes.turn_in(41, 3, confirm=True)
        self.assertEqual((r["score"], r["points"]), (3, 5))
        self.assertEqual(self.cache.quiz(41)["results"].count('"attempt": 3'), 1, "results updated in the app")
        # your answers were kept at turn-in, and Canvas's right/wrong added
        review = self.quizzes.review(41, 3)
        by_id = {q["id"]: q for q in review["questions"]}
        self.assertEqual(review["source"], "app")
        self.assertEqual((by_id[1]["answer"], by_id[1]["correct"]), (11, True))
        self.assertEqual((by_id[3]["answer"], by_id[3]["correct"]), ({"color1": "red"}, False))
        self.assertNotIn("weight", json.dumps(review))
        self.assertNotIn(FakeQuizCanvas.TOKEN, json.dumps(review))
        self.assertEqual(self.app.api_quiz_review({"id": ["41"], "attempt": ["3"]})[0], 200)
        with self.assertRaises(QuizError):
            self.quizzes.answer(41, 3, [{"id": 1, "answer": 12}])  # finished: nothing open

    def test_quizzes_taken_in_canvas(self):
        from quizzes import QuizError, why_not_here
        s = self.quizzes.status(42)
        self.assertFalse(s["can_take_here"])
        self.assertIn("one question at a time", s["reason"])
        with self.assertRaises(QuizError):
            self.quizzes.start(42, confirm=True)
        self.assertEqual(self.fake.writes, [], "nothing started")
        self.assertIn("lockdown", why_not_here({"require_lockdown_browser": True}))
        self.assertIn("access code", why_not_here({"access_code": "x"}))
        self.assertIn("upload", why_not_here({"question_types": ["file_upload_question"]}))
        self.assertIn("locked", why_not_here({"locked_for_user": True, "lock_explanation": "<p>This quiz is locked until May</p>"}))
        self.assertIsNone(why_not_here({"question_types": ["essay_question"]}))

    def test_review_from_canvas_history(self):
        """An attempt taken in Canvas: your answers and points from the graded quiz's submission history."""
        self.fake.data["courses/1/quizzes/42/submissions"] = {"quiz_submissions": [
            {"id": 950, "attempt": 1, "workflow_state": "complete"}]}
        self.fake.data["quiz_submissions/950/questions"] = CanvasError(401, "x", "Cannot receive one question at a time")
        self.fake.data["courses/1/assignments/11/submissions/self"] = {"submission_history": [
            {"attempt": 1, "submission_data": [
                {"question_id": 7, "correct": "partial", "points": 0.5, "answer_21": "1", "answer_22": "0"}]}]}
        review = self.quizzes.review(42, 1)
        q = review["questions"][0]
        self.assertEqual((q["id"], q["correct"], q["earned"], q["html"]), (7, "partial", 0.5, ""))
        self.assertEqual(self.cache.quiz_review(42, 1)["source"], "canvas", "kept for next time")
        from quizzes import QuizError, _from_submission_data
        with self.assertRaises(QuizError):
            self.quizzes.review(42, 2)  # Canvas has nothing for it
        shapes = [
            ("multiple_choice_question", {"answer_id": "11"}, 11),
            ("multiple_answers_question", {"answer_21": "1", "answer_22": "0"}, [21]),
            ("fill_in_multiple_blanks_question", {"answer_for_color1": "red"}, {"color1": "red"}),
            ("multiple_dropdowns_question", {"answer_id_for_sky": "41"}, {"sky": 41}),
            ("matching_question", {"answer_51": "501", "answer_52": ""}, [{"answer_id": 51, "match_id": 501}]),
            ("essay_question", {"text": "<p>Because</p>"}, "<p>Because</p>"),
        ]
        for kind, data, want in shapes:
            self.assertEqual(_from_submission_data({"type": kind}, data), want, kind)
        self.assertEqual(self.fake.writes, [], "looking back changes nothing")

    def test_api_needs_confirmation(self):
        status, body = self.app.api_quiz_start({}, {"quiz_id": 41})
        self.assertEqual(status, 409)
        self.assertIn("confirmation", body["error"])
        status, body = self.app.api_quiz_start({}, {"quiz_id": 41, "confirm": True})
        self.assertEqual(status, 200)
        self.assertNotIn(FakeQuizCanvas.TOKEN, json.dumps(body))
        status, body = self.app.api_quiz_turn_in({}, {"quiz_id": 41, "attempt": 3, "confirm": "yes"})
        self.assertEqual(status, 409, "confirm must be true itself")
        self.assertEqual(self.app.api_quiz_answer({}, {"answers": []})[0], 400)

    def test_one_attempt(self):
        """Answers and turning in are for the attempt the page shows: a newer one isn't touched."""
        from quizzes import FINISHED, QuizError
        self.quizzes.start(41, confirm=True)
        # attempt 3 ended in Canvas, and 4 is open; Canvas has one row per quiz, with the latest attempt
        self.fake._subs()[-1].update(attempt=4, validation_token="NEW")
        calls = (lambda: self.quizzes.answer(41, 3, [{"id": 1, "answer": 11}]),
                 lambda: self.quizzes.turn_in(41, 3, confirm=True), lambda: self.quizzes.time_left(41, 3))
        for known in (None, 3, 4):  # what the app still holds: nothing, the old attempt's key, the new one's
            for call in calls:
                self.quizzes.forget(41)
                if known == 3:
                    self.quizzes._attempts[41] = {"id": 900, "attempt": 3, "token": self.fake.TOKEN, "course_id": 1}
                elif known == 4:
                    self.quizzes.start(41)
                with self.assertRaises(QuizError) as e:
                    call()
                self.assertEqual((str(e.exception), e.exception.mark), (FINISHED, "finished"))
        self.assertTrue(all(w[2]["attempt"] == 3 for w in self.fake.writes[1:]), "nothing was sent for attempt 4")
        self.assertEqual((self.fake.saved, self.fake._subs()[-1]["workflow_state"]), ({}, "untaken"))
        for body in ({"quiz_id": 41, "confirm": True}, {"quiz_id": 41, "attempt": "3", "confirm": True},
                     {"quiz_id": 41, "attempt": True, "confirm": True}):
            self.assertEqual(self.app.api_quiz_turn_in({}, body)[0], 400)
            self.assertEqual(self.app.api_quiz_answer({}, dict(body, answers=[{"id": 1, "answer": 1}]))[0], 400)
        status, body = self.app.api_quiz_time({"id": ["41"], "attempt": ["3"]})
        self.assertEqual((status, body), (409, {"error": FINISHED, "finished": True}))
        self.assertEqual(self.app.api_quiz_time({"id": ["41"], "attempt": ["4"]})[1]["time_left"], 1800)

    def test_what_canvas_refuses(self):
        """A finished attempt, an answer Canvas doesn't take and trouble are told apart, and never as a failed fetch."""
        from quizzes import QuizError
        self.quizzes.start(41, confirm=True)
        send, url = self.fake.send, "https://canvas.example/api/v1/courses/1/quizzes/41/submissions/900/complete"

        def told(status, call, after=False):
            def fail(*args, **kwargs):
                if after:
                    send(*args, **kwargs)
                raise CanvasError(status, url)
            self.fake.send = fail
            try:
                with self.assertRaises(QuizError) as e:
                    call()
                return str(e.exception), e.exception.mark
            finally:
                self.fake.send = send

        def answer():
            return self.quizzes.answer(41, 3, [{"id": 1, "answer": 11}])

        def turn_in():
            return self.quizzes.turn_in(41, 3, confirm=True)
        self.assertEqual(told(400, answer), ("Couldn't save your answer: Canvas answered with an error (400).", "refused"))
        self.assertEqual(told(400, turn_in)[0], "Couldn't turn in the quiz: Canvas answered with an error (400).")
        self.assertEqual(told("network error", answer),
                         ("Couldn't save your answer: Canvas didn't answer. Check your internet connection.", None))
        text, mark = told("network error", turn_in)
        self.assertIn("not known whether the quiz was turned in", text)
        self.assertEqual(mark, "unsure")
        with self.assertRaises(QuizError) as e:
            self.quizzes.answer(41, 3, [{"id": 1, "answer": True}])
        self.assertEqual(e.exception.mark, "refused")
        answer()  # and later it works

        # turned in, but the answer got lost: Canvas is asked, and it counts as turned in, with your answers kept
        def lost(*args, **kwargs):
            send(*args, **kwargs)
            raise CanvasError("network error", url)
        self.fake.send = lost
        r = turn_in()
        self.fake.send = send
        self.assertEqual((r["attempt"], r["score"]), (3, 3))
        self.assertEqual(self.quizzes.review(41, 3)["questions"][0]["answer"], 11)
        with self.assertRaises(QuizError) as e:
            turn_in()
        self.assertEqual(e.exception.mark, "finished")

    def test_a_start_whose_answer_got_lost(self):
        send = self.fake.send

        def lost(*args, **kwargs):
            send(*args, **kwargs)
            raise CanvasError("network error", "x")
        self.fake.send = lost
        self.assertEqual(self.quizzes.start(41, confirm=True)["attempt"], 3, "picked up")
        self.assertEqual(len(self.fake.writes), 1)

    def test_the_page(self):
        """What the page must do: name the attempt, count Canvas's time and not this computer's clock."""
        js = (Path(__file__).parent / "web" / "js" / "quiz.js").read_text(encoding="utf-8")
        for path in ("answer", "turn-in"):
            self.assertIn(f'"/api/quiz/{path}", {{ quiz_id: q.id, attempt: n,', js)
        self.assertIn("performance.now() + left * 1000", js)
        self.assertIn("answer: forCanvas(byId(a.id), a.answer)", js)  # essays go to Canvas as HTML
        texts = js + (Path(__file__).parent / "web" / "js" / "course.js").read_text(encoding="utf-8")
        self.assertNotIn("since 19 Dec", texts)
        self.assertNotIn("only thing the app changes", texts)


class FakeSignIn:
    """Stands in for the Canvas client when the setup screen checks a token."""
    def __init__(self, base_url, token, timeout=30):
        self.base_url, self.token = base_url, token

    def get(self, path, params=None):
        assert path == "users/self"
        if self.token != GOOD_TOKEN:
            raise SignInError("HTTP 401")
        return {"name": "Test Student", "short_name": "Test"}


class SetupTests(unittest.TestCase):
    """The setup screen's server side: no token yet, a pasted token, an expired token, "forget my data".
    Every path the app writes to is in a temporary folder."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.token_file, self.data = root / "home" / ".canvas_token", root / "data"
        for patch in (mock.patch.object(settings, "TOKEN_FILE", self.token_file),
                      mock.patch.object(settings, "DATA_DIR", self.data),
                      mock.patch.object(settings, "CONFIG_FILE", self.data / "settings.json"),
                      mock.patch.object(settings, "BASE_URL", settings.DEFAULT_BASE_URL),
                      mock.patch.object(settings, "Canvas", FakeSignIn),
                      mock.patch.dict(os.environ, {k: v for k, v in os.environ.items()
                                                   if k not in ("CANVAS_TOKEN", "CANVAS_BASE_URL")}, clear=True)):
            patch.start()
            self.addCleanup(patch.stop)
        self.cache = Cache(self.data / "cache.sqlite3")
        self.fake = FakeCanvas(canvas_data())
        self.syncer = Syncer(self.cache, lambda: self.fake, settings.BASE_URL)
        self.app = app_module.App(self.cache, self.syncer, 0, Files(self.cache, lambda: self.fake, self.data),
                                  settings.BASE_URL)
        self.server = app_module.make_server(self.app)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def call(self, path, body=None):
        headers = {"X-Canvas-App": "1", "Content-Type": "application/json"} if body is not None else {}
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"http://127.0.0.1:{self.app.port}{path}", data=data, headers=headers,
                                     method="POST" if body is not None else "GET")
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=10) as resp:
                raw = resp.read()
                return resp.status, json.loads(raw), raw
        except urllib.error.HTTPError as e:
            raw = e.read()
            return e.code, json.loads(raw), raw

    def wait_for_sync(self):
        for _ in range(100):
            if not self.syncer.status()["running"]:
                return
            time.sleep(0.05)
        self.fail("sync didn't finish")

    def test_first_start(self):
        self.assertEqual(self.call("/api/status")[1]["setup"]["needed"], "missing")
        status, out, _ = self.call("/api/setup", {"token": "1234~" + "b" * 60})
        self.assertEqual(status, 400)
        self.assertIn("did not accept", out["error"])
        self.assertIn("doesn't look like", self.call("/api/setup", {"token": "abc"})[1]["error"])
        self.assertIn("https", self.call("/api/setup", {"token": GOOD_TOKEN, "base_url": "http://x.se"})[1]["error"])
        self.assertFalse(self.token_file.exists(), "nothing saved after a failed check")

        status, out, raw = self.call("/api/setup", {"token": GOOD_TOKEN, "base_url": "canvas.other.se/"})
        self.assertEqual((status, out["name"], out["base_url"]), (200, "Test", "https://canvas.other.se"))
        self.assertNotIn(GOOD_TOKEN.encode(), raw, "the token is never sent back")
        self.assertEqual(self.token_file.read_text(encoding="utf-8"), GOOD_TOKEN)
        self.assertEqual(json.loads((self.data / "settings.json").read_text())["base_url"], "https://canvas.other.se")
        self.assertEqual(self.syncer.base_url, "https://canvas.other.se")
        self.wait_for_sync()
        self.assertIsNone(self.call("/api/status")[1]["setup"]["needed"])
        self.assertEqual(len(self.cache.courses()), 3, "connecting starts a sync")

    def test_expired_token(self):
        self.token_file.parent.mkdir(parents=True)
        self.token_file.write_text("old-token")

        class Expired:
            def get(self, *a, **k):
                raise SignInError("HTTP 401")
            get_all = get
        self.syncer.make_api = Expired
        self.syncer.run()
        self.assertEqual(self.call("/api/status")[1]["setup"]["needed"], "expired")

    def test_forget_my_data(self):
        self.token_file.parent.mkdir(parents=True)
        self.token_file.write_text(GOOD_TOKEN)
        self.syncer.run()
        (self.data / "files" / "1").mkdir(parents=True)
        (self.data / "files" / "1" / "notes.pdf").write_bytes(b"%PDF")
        self.assertEqual(self.call("/api/forget", {})[0], 400, "the page must confirm")
        status, out, _ = self.call("/api/forget", {"confirm": True})
        self.assertEqual((status, out["ok"]), (200, True))
        self.assertFalse(self.token_file.exists())
        self.assertFalse((self.data / "files").exists())
        self.assertEqual(self.cache.courses(), [], "an empty cache, ready for the next sign-in")
        self.assertEqual(self.call("/api/status")[1]["setup"]["needed"], "missing")

    def test_setup_needs_the_header(self):
        req = urllib.request.Request(f"http://127.0.0.1:{self.app.port}/api/forget", data=b'{"confirm": true}',
                                     method="POST")
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with self.assertRaises(urllib.error.HTTPError) as e:
            opener.open(req, timeout=10)
        self.assertEqual(e.exception.code, 403)
        self.assertTrue(self.data.exists())


if __name__ == "__main__":
    import logging
    logging.disable(logging.WARNING)  # the expected per-course failures would clutter the output
    unittest.main(verbosity=2)
