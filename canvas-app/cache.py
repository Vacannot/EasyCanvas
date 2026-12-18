"""The local cache: an SQLite file with the structure of your courses, so the app never waits for Canvas.

Each sync replaces a course's rows in one transaction, so the app always shows a complete earlier state or
a complete new one, never half of each.
"""
import contextlib
import json
import sqlite3
import time

SCHEMA = """
CREATE TABLE IF NOT EXISTS courses (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    code        TEXT,
    term        TEXT,
    term_start  TEXT,
    finished    INTEGER NOT NULL DEFAULT 0,
    html_url    TEXT,
    raw         TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
    id              INTEGER PRIMARY KEY,   -- the Canvas assignment id (quizzes and graded discussions have one too)
    course_id       INTEGER NOT NULL,
    name            TEXT NOT NULL,
    kind            TEXT NOT NULL,         -- assignment, quiz, discussion, external
    due_at          TEXT,                  -- UTC, ISO 8601, as Canvas gives it
    unlock_at       TEXT,
    lock_at         TEXT,
    points          REAL,
    hand_in         TEXT,                  -- JSON list of Canvas submission types
    status          TEXT NOT NULL,         -- see tasks.status()
    late            INTEGER NOT NULL DEFAULT 0,
    score           REAL,
    grade           TEXT,
    submitted_at    TEXT,
    locked          INTEGER NOT NULL DEFAULT 0,
    quiz_id         INTEGER,
    discussion_id   INTEGER,
    html_url        TEXT,
    position        INTEGER,
    raw             TEXT
);
CREATE INDEX IF NOT EXISTS tasks_by_course ON tasks (course_id);
CREATE INDEX IF NOT EXISTS tasks_by_due ON tasks (due_at);
CREATE TABLE IF NOT EXISTS modules (
    id          INTEGER PRIMARY KEY,
    course_id   INTEGER NOT NULL,
    name        TEXT NOT NULL,
    position    INTEGER,
    unlock_at   TEXT,
    state       TEXT                    -- your progress, if the course tracks it
);
CREATE INDEX IF NOT EXISTS modules_by_course ON modules (course_id);
CREATE TABLE IF NOT EXISTS module_items (
    id            INTEGER PRIMARY KEY,
    course_id     INTEGER NOT NULL,
    module_id     INTEGER NOT NULL,
    position      INTEGER,
    indent        INTEGER NOT NULL DEFAULT 0,
    title         TEXT NOT NULL,
    type          TEXT NOT NULL,        -- File, Page, Assignment, Quiz, Discussion, ExternalUrl, ExternalTool, SubHeader
    content_id    INTEGER,              -- file, assignment, quiz or discussion id
    page_url      TEXT,                 -- for pages
    html_url      TEXT,
    external_url  TEXT,
    due_at        TEXT,
    points        REAL,
    locked        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS module_items_by_course ON module_items (course_id);
CREATE TABLE IF NOT EXISTS pages (
    course_id   INTEGER NOT NULL,
    url         TEXT NOT NULL,          -- the page's name in its Canvas address
    page_id     INTEGER,
    title       TEXT NOT NULL,
    updated_at  TEXT,
    front_page  INTEGER NOT NULL DEFAULT 0,
    html_url    TEXT,
    locked      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (course_id, url)
);
CREATE TABLE IF NOT EXISTS files (
    id            INTEGER PRIMARY KEY,
    course_id     INTEGER NOT NULL,
    folder_id     INTEGER,
    folder        TEXT,                 -- path inside the course's Files area, "" at the top
    name          TEXT NOT NULL,
    size          INTEGER,
    content_type  TEXT,
    created_at    TEXT,
    updated_at    TEXT,
    modified_at   TEXT,
    locked        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS files_by_course ON files (course_id);
CREATE TABLE IF NOT EXISTS announcements (
    id          INTEGER PRIMARY KEY,
    course_id   INTEGER NOT NULL,
    title       TEXT NOT NULL,
    posted_at   TEXT,
    author      TEXT,
    excerpt     TEXT,                   -- plain text, short
    message     TEXT,                   -- Canvas HTML, never shown as HTML until it's made safe
    html_url    TEXT
);
CREATE INDEX IF NOT EXISTS announcements_by_course ON announcements (course_id);
CREATE INDEX IF NOT EXISTS announcements_by_date ON announcements (posted_at);
CREATE TABLE IF NOT EXISTS course_sync (
    course_id     INTEGER PRIMARY KEY,
    synced_at     REAL,
    error         TEXT,
    sync_version  INTEGER,              -- sync.SYNC_VERSION of the last good sync
    notes         TEXT                  -- JSON list: parts of the course closed to students
);
CREATE TABLE IF NOT EXISTS state (
    key     TEXT PRIMARY KEY,
    value   TEXT
);
"""


# tables with rows per course, replaced together on each sync of the course
COURSE_TABLES = ("tasks", "modules", "module_items", "pages", "files", "announcements")


class Cache:
    def __init__(self, path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript(SCHEMA)
            # cache files made by an older version of the app: add the newer columns
            have = {r["name"] for r in db.execute("PRAGMA table_info(course_sync)")}
            for col, kind in (("sync_version", "INTEGER"), ("notes", "TEXT")):
                if col not in have:
                    db.execute(f"ALTER TABLE course_sync ADD COLUMN {col} {kind}")

    @contextlib.contextmanager
    def connect(self):
        """A short-lived connection, one per use (the web server answers on several threads). Commits on
        success, rolls back on error, and always closes."""
        db = sqlite3.connect(str(self.path), timeout=30)
        try:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA journal_mode=WAL")
            with db:
                yield db
        finally:
            db.close()

    # ---------- state ----------
    def get_state(self, key, default=None):
        with self.connect() as db:
            row = db.execute("SELECT value FROM state WHERE key = ?", (key,)).fetchone()
        return json.loads(row["value"]) if row else default

    def set_state(self, key, value):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", (key, json.dumps(value)))

    # ---------- writing (sync) ----------
    def replace_courses(self, courses):
        """courses: dicts with the columns of the courses table. Courses no longer listed are removed with
        their tasks."""
        with self.connect() as db:
            keep = [c["id"] for c in courses]
            marks = ",".join("?" * len(keep)) or "NULL"
            for table in COURSE_TABLES:
                db.execute(f"DELETE FROM {table} WHERE course_id NOT IN ({marks})", keep)
            db.execute(f"DELETE FROM course_sync WHERE course_id NOT IN ({marks})", keep)
            db.execute(f"DELETE FROM courses WHERE id NOT IN ({marks})", keep)
            db.executemany(
                "INSERT OR REPLACE INTO courses (id, name, code, term, term_start, finished, html_url, raw) "
                "VALUES (:id, :name, :code, :term, :term_start, :finished, :html_url, :raw)", courses)

    def replace_course_data(self, course_id, data, version):
        """Replace everything stored about one course, in one transaction. data: the dict sync.fetch_course
        returns (lists of rows per table, and notes)."""
        with self.connect() as db:
            for table in COURSE_TABLES:
                db.execute(f"DELETE FROM {table} WHERE course_id = ?", (course_id,))
            for table in COURSE_TABLES:
                rows = data.get(table) or []
                if rows:
                    cols = list(rows[0])
                    db.executemany(f"INSERT OR REPLACE INTO {table} ({', '.join(cols)}) "
                                   f"VALUES ({', '.join(':' + c for c in cols)})", rows)
            db.execute("INSERT OR REPLACE INTO course_sync (course_id, synced_at, error, sync_version, notes) "
                       "VALUES (?, ?, NULL, ?, ?)",
                       (course_id, time.time(), version, json.dumps(data.get("notes") or [])))

    def course_failed(self, course_id, error):
        """Keep the course's earlier rows, and remember why this sync of it failed."""
        with self.connect() as db:
            db.execute("INSERT INTO course_sync (course_id, synced_at, error) VALUES (?, NULL, ?) "
                       "ON CONFLICT (course_id) DO UPDATE SET error = excluded.error", (course_id, error))

    # ---------- reading (web page) ----------
    def courses(self):
        with self.connect() as db:
            rows = db.execute(
                "SELECT c.id, c.name, c.code, c.term, c.finished, c.html_url, s.synced_at, s.error, "
                "  s.sync_version, s.notes, "
                "  (SELECT COUNT(*) FROM tasks t WHERE t.course_id = c.id) AS task_count, "
                "  (SELECT COUNT(*) FROM tasks t WHERE t.course_id = c.id AND t.status IN ('todo', 'missing')) "
                "     AS open_count "
                "FROM courses c LEFT JOIN course_sync s ON s.course_id = c.id "
                "ORDER BY c.finished, c.term_start DESC, c.name").fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["notes"] = json.loads(d["notes"] or "[]")
            out.append(d)
        return out

    def tasks(self, course_id=None):
        query = ("SELECT t.id, t.course_id, c.name AS course_name, c.code AS course_code, t.name, t.kind, "
                 "t.due_at, t.unlock_at, t.lock_at, t.points, t.hand_in, t.status, t.late, t.score, t.grade, "
                 "t.submitted_at, t.locked, t.quiz_id, t.discussion_id, t.html_url "
                 "FROM tasks t JOIN courses c ON c.id = t.course_id")
        args = ()
        if course_id is not None:
            query += " WHERE t.course_id = ?"
            args = (course_id,)
        query += " ORDER BY t.due_at IS NULL, t.due_at, t.position, t.name"
        with self.connect() as db:
            rows = db.execute(query, args).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["hand_in"] = json.loads(d["hand_in"] or "[]")
            d["late"], d["locked"] = bool(d["late"]), bool(d["locked"])
            out.append(d)
        return out

    def material(self, course_id):
        """A course's modules (each with its items), pages, files and announcements."""
        with self.connect() as db:
            q = lambda sql: [dict(r) for r in db.execute(sql, (course_id,)).fetchall()]  # noqa: E731
            modules = q("SELECT id, name, position, unlock_at, state FROM modules WHERE course_id = ? "
                        "ORDER BY position IS NULL, position, id")
            items = q("SELECT id, module_id, position, indent, title, type, content_id, page_url, html_url, "
                      "external_url, due_at, points, locked FROM module_items WHERE course_id = ? "
                      "ORDER BY position IS NULL, position, id")
            pages = q("SELECT url, title, updated_at, front_page, html_url, locked FROM pages "
                      "WHERE course_id = ? ORDER BY front_page DESC, title COLLATE NOCASE")
            files = q("SELECT id, folder, name, size, content_type, created_at, updated_at, modified_at, locked "
                      "FROM files WHERE course_id = ? ORDER BY folder COLLATE NOCASE, name COLLATE NOCASE")
            anns = q("SELECT id, title, posted_at, author, excerpt, html_url FROM announcements "
                     "WHERE course_id = ? ORDER BY posted_at DESC")
        by_module = {m["id"]: m for m in modules}
        for m in modules:
            m["items"] = []
        for it in items:
            it["locked"] = bool(it["locked"])
            if it["module_id"] in by_module:
                by_module[it["module_id"]]["items"].append(it)
        for row in pages + files:
            row["locked"] = bool(row["locked"])
        for p in pages:
            p["front_page"] = bool(p["front_page"])
        return {"modules": modules, "pages": pages, "files": files, "announcements": anns}

    def announcements(self, since=None, limit=50):
        """Announcements of courses that aren't finished, newest first."""
        query = ("SELECT a.id, a.course_id, c.name AS course_name, c.code AS course_code, a.title, a.posted_at, "
                 "a.author, a.excerpt, a.html_url FROM announcements a JOIN courses c ON c.id = a.course_id "
                 "WHERE c.finished = 0")
        args = []
        if since:
            query += " AND a.posted_at >= ?"
            args.append(since)
        query += " ORDER BY a.posted_at DESC LIMIT ?"
        args.append(limit)
        with self.connect() as db:
            return [dict(r) for r in db.execute(query, args).fetchall()]
