"""The local cache: an SQLite file with the structure of your courses, so the app never waits for Canvas.

Each sync replaces a course's rows in one transaction, so the app always shows a complete earlier state or
a complete new one, never half of each.
"""
import contextlib
import json
import re
import sqlite3
import time

import changes
import content

SCHEMA = """
CREATE TABLE IF NOT EXISTS courses (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    code        TEXT,
    term        TEXT,
    term_start  TEXT,
    finished    INTEGER NOT NULL DEFAULT 0,
    html_url    TEXT,
    raw         TEXT,
    total_score REAL,                   -- your course total in %, as Canvas works it out (graded tasks only)
    total_grade TEXT,
    total_hidden INTEGER NOT NULL DEFAULT 0  -- the course doesn't show students their total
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
CREATE TABLE IF NOT EXISTS quiz_reviews (
    quiz_id     INTEGER NOT NULL,       -- kept across syncs (Canvas doesn't give finished attempts' answers back)
    attempt     INTEGER NOT NULL,
    review      TEXT NOT NULL,          -- JSON: {"questions": [...], "source"}: your answers, right/wrong, points
    saved_at    REAL NOT NULL,
    PRIMARY KEY (quiz_id, attempt)
);
CREATE TABLE IF NOT EXISTS ai_answers (
    key         TEXT PRIMARY KEY,       -- hash of the settings, the question and the candidate list
    answer      TEXT NOT NULL,          -- JSON: {"ranking": [[id, score, reason]], "model"}
    created_at  REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_links (    -- files the AI connected to tasks (ai_files.py), kept across syncs
    course_id   INTEGER NOT NULL,
    task_id     INTEGER NOT NULL,
    file_id     INTEGER NOT NULL,
    score       REAL NOT NULL,
    reason      TEXT,
    model       TEXT,
    created_at  REAL NOT NULL,
    removed     INTEGER NOT NULL DEFAULT 0, -- the user said it's wrong: stays out when the AI is asked again
    PRIMARY KEY (task_id, file_id)
);

CREATE TABLE IF NOT EXISTS zip_contents ( -- names of the files inside zips (zipnames.py), kept across syncs
    file_id     INTEGER PRIMARY KEY,
    names       TEXT,                   -- JSON list; NULL when it couldn't be read
    version     TEXT,                   -- the file's size and dates when read: read again when they change
    checked_at  REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS pages (
    course_id   INTEGER NOT NULL,
    url         TEXT NOT NULL,          -- the page's name in its Canvas address
    page_id     INTEGER,
    title       TEXT NOT NULL,
    updated_at  TEXT,
    front_page  INTEGER NOT NULL DEFAULT 0,
    html_url    TEXT,
    locked      INTEGER NOT NULL DEFAULT 0,
    body        TEXT,                   -- Canvas HTML, cleaned only when shown (content.clean)
    fetched_at  REAL,                   -- when body was fetched
    PRIMARY KEY (course_id, url)
);
CREATE TABLE IF NOT EXISTS course_info (
    course_id   INTEGER PRIMARY KEY,
    syllabus    TEXT                    -- Canvas HTML
);
CREATE TABLE IF NOT EXISTS quizzes (
    id               INTEGER PRIMARY KEY,  -- classic quizzes (practice quizzes and surveys too)
    course_id        INTEGER NOT NULL,
    title            TEXT NOT NULL,
    quiz_type        TEXT,                 -- assignment, practice_quiz, graded_survey, survey
    description      TEXT,                 -- Canvas HTML
    due_at           TEXT,
    unlock_at        TEXT,
    lock_at          TEXT,
    time_limit       INTEGER,              -- minutes
    allowed_attempts INTEGER,              -- -1: as many as you like
    question_count   INTEGER,
    points           REAL,
    assignment_id    INTEGER,              -- the task, for graded quizzes
    locked           INTEGER NOT NULL DEFAULT 0,
    html_url         TEXT,
    position         INTEGER,
    results          TEXT,                 -- JSON: your attempts
    results_at       REAL
);
CREATE INDEX IF NOT EXISTS quizzes_by_course ON quizzes (course_id);
CREATE TABLE IF NOT EXISTS discussions (
    id             INTEGER PRIMARY KEY,
    course_id      INTEGER NOT NULL,
    title          TEXT NOT NULL,
    message        TEXT,                   -- the prompt, Canvas HTML
    author         TEXT,
    posted_at      TEXT,
    last_reply_at  TEXT,
    reply_count    INTEGER NOT NULL DEFAULT 0,
    unread_count   INTEGER NOT NULL DEFAULT 0,
    assignment_id  INTEGER,                -- the task, for graded discussions
    locked         INTEGER NOT NULL DEFAULT 0,
    pinned         INTEGER NOT NULL DEFAULT 0,
    html_url       TEXT,
    view           TEXT,                   -- JSON: the thread (participants and replies); "" if Canvas won't show it
    view_key       TEXT                    -- reply count and last reply, to tell when the thread changed
);
CREATE INDEX IF NOT EXISTS discussions_by_course ON discussions (course_id);
CREATE TABLE IF NOT EXISTS groups (
    id             INTEGER PRIMARY KEY,
    course_id      INTEGER NOT NULL,
    name           TEXT NOT NULL,
    members_count  INTEGER NOT NULL DEFAULT 0,
    max_membership INTEGER,
    join_level     TEXT,                    -- parent_context_auto_join: anyone may join; invitation_only …
    category_id    INTEGER,
    mine           INTEGER NOT NULL DEFAULT 0,
    joinable       INTEGER NOT NULL DEFAULT 0,
    members        TEXT                     -- JSON list of names (only for your groups)
);
CREATE INDEX IF NOT EXISTS groups_by_course ON groups (course_id);
CREATE TABLE IF NOT EXISTS people (
    course_id     INTEGER NOT NULL,         -- fetched only when you ask (the lists are long and slow)
    user_id       INTEGER NOT NULL,
    name          TEXT NOT NULL,
    sortable_name TEXT,
    roles         TEXT,                     -- JSON list: Student, Teacher, TA …
    PRIMARY KEY (course_id, user_id)
);
CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(
    kind UNINDEXED, course_id UNINDEXED, ref UNINDEXED, url UNINDEXED,  -- what a hit is, and where it opens
    title, body, place,                                                  -- what's searched
    tokenize = 'unicode61 remove_diacritics 2'                           -- "lab" finds "Läb", "ovning" finds "övning"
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
    locked        INTEGER NOT NULL DEFAULT 0,
    fetched_at    REAL                  -- when these details were last asked for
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
CREATE TABLE IF NOT EXISTS submissions (
    assignment_id  INTEGER PRIMARY KEY,  -- your submission for this task, with comments and rubric scores
    course_id      INTEGER NOT NULL,
    raw            TEXT                  -- Canvas JSON; never sent to the page as it is (it has file links)
);
CREATE INDEX IF NOT EXISTS submissions_by_course ON submissions (course_id);
CREATE TABLE IF NOT EXISTS links (       -- what task descriptions, pages and announcements link to
    course_id   INTEGER NOT NULL,
    from_type   TEXT NOT NULL,          -- task, page, announcement
    from_id     TEXT NOT NULL,          -- task id, page url or announcement id
    to_type     TEXT NOT NULL,          -- file, page, assignment, quiz, discussion, module_item, url
    to_id       TEXT NOT NULL,
    as_image    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS links_by_course ON links (course_id);
CREATE TABLE IF NOT EXISTS course_sync (
    course_id     INTEGER PRIMARY KEY,
    synced_at     REAL,
    error         TEXT,
    sync_version  INTEGER,              -- sync.SYNC_VERSION of the last good sync
    notes         TEXT                  -- JSON list: parts of the course closed to students
);
-- Your own things: never replaced by a sync.
CREATE TABLE IF NOT EXISTS downloads (
    file_id      INTEGER PRIMARY KEY,
    course_id    INTEGER,
    name         TEXT NOT NULL,
    path         TEXT NOT NULL,         -- inside the data folder
    size         INTEGER,
    updated_at   TEXT,                  -- Canvas's dates for the version you have
    modified_at  TEXT,
    fetched_at   REAL NOT NULL,
    old_copies   TEXT                   -- JSON list of earlier versions kept next to it
);
CREATE TABLE IF NOT EXISTS images (     -- pictures shown inside pages (a cache, not your downloads)
    file_id       INTEGER PRIMARY KEY,
    path          TEXT NOT NULL,
    content_type  TEXT,
    fetched_at    REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS hidden (     -- tasks and courses you chose to hide (only in the app)
    kind  TEXT NOT NULL,                -- task, course
    id    INTEGER NOT NULL,
    PRIMARY KEY (kind, id)
);
CREATE TABLE IF NOT EXISTS course_nicknames (  -- your own short names for courses (only in the app; kept across syncs)
    course_id  INTEGER PRIMARY KEY,
    name       TEXT NOT NULL
);
-- search inside files: the text of your downloads (filesearch.py). Not a course table, so a sync never wipes it.
CREATE VIRTUAL TABLE IF NOT EXISTS file_search USING fts5(
    body,                                   -- rowid = the file's id
    tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS file_search_done (  -- which version of each download file_search has read
    file_id  INTEGER PRIMARY KEY,
    version  TEXT NOT NULL,                 -- see download_version
    chars    INTEGER NOT NULL               -- how much text it had (0: none we can read)
);
CREATE TABLE IF NOT EXISTS changes (    -- what syncs found changed in Canvas (changes.py), kept across syncs
    id          INTEGER PRIMARY KEY,
    course_id   INTEGER NOT NULL,
    kind        TEXT NOT NULL,          -- grade, comment, announcement, file_updated, file_new, task, due
    item_id     TEXT NOT NULL,          -- task, announcement or file id
    title       TEXT NOT NULL,
    info        TEXT,                   -- JSON: details per kind (old and new due date, score …)
    at          REAL NOT NULL,          -- when the sync found it
    seen        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS changes_by_seen ON changes (seen, at);
CREATE TABLE IF NOT EXISTS assignment_groups (  -- the teacher's groups of tasks (for required / optional)
    id         INTEGER PRIMARY KEY,
    course_id  INTEGER NOT NULL,
    name       TEXT NOT NULL,
    position   INTEGER
);
CREATE TABLE IF NOT EXISTS task_obligation (  -- your own required / optional / bonus, kept across syncs
    task_id    INTEGER PRIMARY KEY,
    label      TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_obligation (    -- the AI's required / optional / bonus (ai_obligation.py), kept across syncs
    task_id    INTEGER PRIMARY KEY,
    course_id  INTEGER NOT NULL,
    label      TEXT NOT NULL,
    quote      TEXT NOT NULL,                 -- the course text's own words it went by
    sources    TEXT,                          -- what was read ("Syllabus, Page “Kurs-PM”")
    model      TEXT,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS state (
    key     TEXT PRIMARY KEY,
    value   TEXT
);
"""


# tables with rows per course, replaced together on each sync of the course
COURSE_TABLES = ("tasks", "modules", "module_items", "pages", "files", "announcements", "submissions", "links",
                 "course_info", "quizzes", "discussions", "groups", "assignment_groups")

# columns added after the first version: (table, column, type), added to older cache files on start
_NEWER_COLUMNS = (("course_sync", "sync_version", "INTEGER"), ("course_sync", "notes", "TEXT"),
                  ("pages", "body", "TEXT"), ("pages", "fetched_at", "REAL"),
                  ("files", "fetched_at", "REAL"), ("courses", "total_score", "REAL"),
                  ("courses", "total_grade", "TEXT"), ("courses", "total_hidden", "INTEGER NOT NULL DEFAULT 0"))


# ---------- search ----------
def _index_course(db, course_id):
    """Rebuild one course's part of the search index from what's stored (inside the sync's transaction)."""
    db.execute("DELETE FROM search WHERE course_id = ?", (course_id,))
    modules = {r[0]: r[1] for r in db.execute("SELECT id, name FROM modules WHERE course_id = ?", (course_id,))}
    places = {}  # ("File", id) or ("Page", url) -> module names and item titles that point to it
    rows = []
    for it in db.execute("SELECT * FROM module_items WHERE course_id = ?", (course_id,)).fetchall():
        key = ("Page", it["page_url"]) if it["type"] == "Page" else (it["type"], it["content_id"])
        places.setdefault(key, []).extend([modules.get(it["module_id"], ""), it["title"]])
        if it["type"] in ("ExternalUrl", "ExternalTool") and not it["content_id"]:
            rows.append(("link", it["id"], it["external_url"] or it["html_url"], it["title"], "",
                         modules.get(it["module_id"], "")))

    def place(key, *extra):
        return " · ".join(dict.fromkeys(x for x in (*extra, *places.get(key, [])) if x))

    for mid, name in modules.items():
        rows.append(("module", mid, None, name, "", ""))
    for t in db.execute("SELECT id, name, kind, json_extract(raw, '$.description') AS d FROM tasks "
                        "WHERE course_id = ?", (course_id,)):
        key = ({"quiz": "Quiz", "discussion": "Discussion"}.get(t["kind"], "Assignment"), t["id"])
        rows.append(("task", t["id"], None, t["name"], content.text(t["d"]), place(key)))
    for p in db.execute("SELECT url, title, body FROM pages WHERE course_id = ?", (course_id,)):
        rows.append(("page", p["url"], None, p["title"], content.text(p["body"]), place(("Page", p["url"]))))
    for f in db.execute("SELECT id, name, folder FROM files WHERE course_id = ?", (course_id,)):
        rows.append(("file", f["id"], None, f["name"], "", place(("File", f["id"]), f["folder"])))
    for a in db.execute("SELECT id, title, message FROM announcements WHERE course_id = ?", (course_id,)):
        rows.append(("announcement", a["id"], None, a["title"], content.text(a["message"]), ""))
    for q in db.execute("SELECT id, title, description, assignment_id FROM quizzes WHERE course_id = ?", (course_id,)):
        if not q["assignment_id"]:  # graded quizzes are found as tasks already
            rows.append(("quiz", q["id"], None, q["title"], content.text(q["description"]), ""))
    for d in db.execute("SELECT id, title, message, view FROM discussions WHERE course_id = ?", (course_id,)):
        replies = " ".join(content.text(e.get("message")) for e in _thread_entries(d["view"]))
        rows.append(("discussion", d["id"], None, d["title"], f"{content.text(d['message'])} {replies}".strip(), ""))
    for (syllabus,) in db.execute("SELECT syllabus FROM course_info WHERE course_id = ? AND syllabus != ''", (course_id,)):
        rows.append(("syllabus", course_id, None, "Syllabus", content.text(syllabus), ""))
    db.executemany("INSERT INTO search (kind, course_id, ref, url, title, body, place) VALUES (?, ?, ?, ?, ?, ?, ?)",
                   [(kind, course_id, str(ref), url, title, body, where) for kind, ref, url, title, body, where in rows])


def _thread_entries(view):
    """Every reply in a stored discussion thread, nested ones too."""
    try:
        todo = list((json.loads(view) or {}).get("view") or []) if view else []
    except ValueError:
        return []
    out = []
    while todo:
        e = todo.pop(0)
        out.append(e)
        todo.extend(e.get("replies") or [])
    return out


def search_query(text):
    """What you typed, as an FTS5 query: every word must match the start of a word ("dugga" finds
    "Dugga1_2023.pdf", "övning" finds "övningar")."""
    words = re.findall(r"\w+", text.lower())[:12]
    return " ".join(f'"{w}"*' for w in words) or None


# Required / optional / bonus (obligation.py): what a task's row needs for the rules, and your own choice
_OBLIGATION_COLUMNS = ("ag.name AS group_name, qz.quiz_type AS quiz_type, ob.label AS my_obligation, "
                       "json_extract(t.raw, '$.grading_type') AS grading_type, "
                       "ao.label AS ai_label, ao.quote AS ai_quote, ao.sources AS ai_sources ")
_OBLIGATION_JOINS = ("LEFT JOIN assignment_groups ag ON ag.id = json_extract(t.raw, '$.assignment_group_id') "
                     "LEFT JOIN quizzes qz ON qz.id = t.quiz_id "
                     "LEFT JOIN task_obligation ob ON ob.task_id = t.id "
                     "LEFT JOIN ai_obligation ao ON ao.task_id = t.id ")


def _with_obligation(d):
    import obligation
    found = None
    if d.get("ai_label"):
        found = {"label": d["ai_label"], "quote": d["ai_quote"], "sources": d["ai_sources"]}
    for k in ("ai_label", "ai_quote", "ai_sources"):
        d.pop(k, None)
    d["obligation"] = obligation.decide(d, d.get("group_name"), d.pop("quiz_type", None), d.pop("my_obligation", None),
                                        found)
    return d


def download_version(dl):
    """Which copy of a download this is (a new version or a fresh download changes it), for file_search_done."""
    return f"{dl['path']}|{dl['size']}|{dl['fetched_at']}"


# Marks around matching words in titles and snippets (the page turns them into highlights, as text)
HIT_START, HIT_END = "\x02", "\x03"


class Cache:
    def __init__(self, path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript(SCHEMA)
            # cache files made by an older version of the app: add the newer columns
            for table, col, kind in _NEWER_COLUMNS:
                have = {r["name"] for r in db.execute(f"PRAGMA table_info({table})")}
                if col not in have:
                    db.execute(f"ALTER TABLE {table} ADD COLUMN {col} {kind}")
            # courses as the page shows them: your own name where you gave one (made again each start, so it has
            # every column of courses, newer ones included)
            cols = [r["name"] for r in db.execute("PRAGMA table_info(courses)") if r["name"] != "name"]
            db.execute("DROP VIEW IF EXISTS named_courses")
            db.execute("CREATE VIEW named_courses AS SELECT " + ", ".join(f"c.{c}" for c in cols) +
                       ", COALESCE(n.name, c.name) AS name, c.name AS canvas_name, n.name AS nickname "
                       "FROM courses c LEFT JOIN course_nicknames n ON n.course_id = c.id")
            # cache files from before search existed: build the index once
            if not db.execute("SELECT 1 FROM search LIMIT 1").fetchone():
                for (course_id,) in db.execute("SELECT DISTINCT course_id FROM tasks UNION "
                                               "SELECT DISTINCT course_id FROM pages").fetchall():
                    _index_course(db, course_id)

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
            for table in COURSE_TABLES + ("people",):
                db.execute(f"DELETE FROM {table} WHERE course_id NOT IN ({marks})", keep)
            db.execute(f"DELETE FROM course_sync WHERE course_id NOT IN ({marks})", keep)
            db.execute(f"DELETE FROM courses WHERE id NOT IN ({marks})", keep)
            db.executemany(
                "INSERT OR REPLACE INTO courses (id, name, code, term, term_start, finished, html_url, raw, "
                "  total_score, total_grade, total_hidden) VALUES (:id, :name, :code, :term, :term_start, :finished, "
                "  :html_url, :raw, :total_score, :total_grade, :total_hidden)", courses)

    def replace_course_data(self, course_id, data, version):
        """Replace everything stored about one course, in one transaction. data: the dict sync.fetch_course
        returns (lists of rows per table, and notes)."""
        with self.connect() as db:
            changes.record(db, course_id, data)  # what's new since the last sync, before the old rows go
            for table in COURSE_TABLES:
                db.execute(f"DELETE FROM {table} WHERE course_id = ?", (course_id,))
            for table in COURSE_TABLES:
                rows = data.get(table) or []
                if rows:
                    cols = list(rows[0])
                    db.executemany(f"INSERT OR REPLACE INTO {table} ({', '.join(cols)}) "
                                   f"VALUES ({', '.join(':' + c for c in cols)})", rows)
            _index_course(db, course_id)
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
                "SELECT c.id, c.name, c.canvas_name, c.nickname, c.code, c.term, c.finished, c.html_url, c.total_score, c.total_grade, "
                "  c.total_hidden, s.synced_at, s.error, "
                "  s.sync_version, s.notes, "
                "  (SELECT COUNT(*) FROM tasks t WHERE t.course_id = c.id) AS task_count, "
                "  (SELECT COUNT(*) FROM tasks t WHERE t.course_id = c.id AND t.status IN ('todo', 'missing')) "
                "     AS open_count "
                "FROM named_courses c LEFT JOIN course_sync s ON s.course_id = c.id "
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
                 "t.submitted_at, t.locked, t.quiz_id, t.discussion_id, t.html_url, " + _OBLIGATION_COLUMNS +
                 "FROM tasks t JOIN named_courses c ON c.id = t.course_id " + _OBLIGATION_JOINS)
        args = ()
        if course_id is not None:
            query += " WHERE t.course_id = ?"
            args = (course_id,)
        query += " ORDER BY t.due_at IS NULL, t.due_at, t.position, t.name"
        with self.connect() as db:
            rows = db.execute(query, args).fetchall()
        out = []
        for r in rows:
            d = _with_obligation(dict(r))
            d["hand_in"] = json.loads(d["hand_in"] or "[]")
            d["late"], d["locked"] = bool(d["late"]), bool(d["locked"])
            out.append(d)
        return out

    def set_obligation(self, task_id, label):
        """Your own required / optional / bonus for a task (None: back to the rules' guess). Kept across syncs."""
        with self.connect() as db:
            if label is None:
                db.execute("DELETE FROM task_obligation WHERE task_id = ?", (task_id,))
            else:
                db.execute("INSERT OR REPLACE INTO task_obligation (task_id, label) VALUES (?, ?)", (task_id, label))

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
            quizzes = q("SELECT id, title, quiz_type, due_at, unlock_at, lock_at, time_limit, allowed_attempts, "
                        "question_count, points, assignment_id, locked, results FROM quizzes WHERE course_id = ? "
                        "ORDER BY position")
            discussions = q("SELECT id, title, author, posted_at, last_reply_at, reply_count, unread_count, "
                            "assignment_id, locked, pinned FROM discussions WHERE course_id = ? "
                            "ORDER BY pinned DESC, COALESCE(last_reply_at, posted_at) DESC")
            has_syllabus = bool(db.execute("SELECT 1 FROM course_info WHERE course_id = ? AND syllabus != ''",
                                           (course_id,)).fetchone())
        by_module = {m["id"]: m for m in modules}
        for m in modules:
            m["items"] = []
        for it in items:
            it["locked"] = bool(it["locked"])
            if it["module_id"] in by_module:
                by_module[it["module_id"]]["items"].append(it)
        downloads = self.downloads()
        for f in files:
            dl = downloads.get(f["id"])
            f["downloaded"] = bool(dl)
            f["updated"] = bool(dl and is_updated(f, dl))
        for row in pages + files:
            row["locked"] = bool(row["locked"])
        for p in pages:
            p["front_page"] = bool(p["front_page"])
        for q in quizzes:
            q["locked"] = bool(q["locked"])
            q["results"] = json.loads(q["results"] or "[]")
        for d in discussions:
            d["locked"], d["pinned"] = bool(d["locked"]), bool(d["pinned"])
        return {"modules": modules, "pages": pages, "files": files, "announcements": anns, "quizzes": quizzes,
                "discussions": discussions, "has_syllabus": has_syllabus, "groups": self.groups(course_id)}

    def announcements(self, since=None, limit=50):
        """Announcements of courses that aren't finished, newest first."""
        query = ("SELECT a.id, a.course_id, c.name AS course_name, c.code AS course_code, a.title, a.posted_at, "
                 "a.author, a.excerpt, a.html_url FROM announcements a JOIN named_courses c ON c.id = a.course_id "
                 "WHERE c.finished = 0")
        args = []
        if since:
            query += " AND a.posted_at >= ?"
            args.append(since)
        query += " ORDER BY a.posted_at DESC LIMIT ?"
        args.append(limit)
        with self.connect() as db:
            return [dict(r) for r in db.execute(query, args).fetchall()]

    # ---------- single items ----------
    def page_versions(self, course_id):
        """{url: {"updated_at", "body", "fetched_at"}} for a course's pages, so sync can skip unchanged text."""
        with self.connect() as db:
            rows = db.execute("SELECT url, updated_at, body, fetched_at FROM pages WHERE course_id = ?",
                              (course_id,)).fetchall()
        return {r["url"]: dict(r) for r in rows}

    def search(self, text, course_id=None, limit=50):
        """Everything matching what you typed, best first: current courses before finished ones."""
        query = search_query(text)
        if not query:
            return []
        sql = ("SELECT s.kind, s.course_id, s.ref, s.url, c.name AS course_name, c.code AS course_code, "
               "  c.finished, highlight(search, 4, ?, ?) AS title, snippet(search, 5, ?, ?, '…', 14) AS snippet, "
               "  snippet(search, 6, ?, ?, '…', 10) AS place "
               "FROM search s JOIN named_courses c ON c.id = s.course_id "
               "WHERE search MATCH ? " + ("AND s.course_id = ? " if course_id else "") +
               "ORDER BY c.finished, bm25(search, 0, 0, 0, 0, 10.0, 1.0, 3.0) LIMIT ?")
        marks = (HIT_START, HIT_END) * 3
        params = (*marks, query, *((course_id,) if course_id else ()), limit)
        with self.connect() as db:
            try:
                rows = db.execute(sql, params).fetchall()
            except sqlite3.OperationalError:  # a query FTS5 can't read: nothing found
                return []
        return [dict(r) for r in rows] + self.search_files(query, course_id)

    # ---------- search inside files (filesearch.py fills it) ----------
    def search_files(self, query, course_id=None, limit=15):
        """Downloads whose text matches an FTS5 query (from search_query), best first: kind "filetext"."""
        sql = ("SELECT 'filetext' AS kind, d.course_id, CAST(d.file_id AS TEXT) AS ref, NULL AS url, "
               "  c.name AS course_name, c.code AS course_code, c.finished, d.name AS title, "
               "  snippet(file_search, 0, ?, ?, '…', 16) AS snippet, '' AS place "
               "FROM file_search s JOIN downloads d ON d.file_id = s.rowid JOIN named_courses c ON c.id = d.course_id "
               "WHERE file_search MATCH ? " + ("AND d.course_id = ? " if course_id else "") +
               "ORDER BY c.finished, bm25(file_search) LIMIT ?")
        params = (HIT_START, HIT_END, query, *((course_id,) if course_id else ()), limit)
        with self.connect() as db:
            try:
                return [dict(r) for r in db.execute(sql, params).fetchall()]
            except sqlite3.OperationalError:
                return []

    def file_text_todo(self):
        """Downloads whose current version isn't in file_search yet (and forgets text of downloads that are gone)."""
        with self.connect() as db:
            db.execute("DELETE FROM file_search WHERE rowid NOT IN (SELECT file_id FROM downloads)")
            db.execute("DELETE FROM file_search_done WHERE file_id NOT IN (SELECT file_id FROM downloads)")
            done = {r[0]: r[1] for r in db.execute("SELECT file_id, version FROM file_search_done")}
            rows = [dict(r) for r in db.execute("SELECT * FROM downloads ORDER BY fetched_at DESC")]
        return [r for r in rows if done.get(r["file_id"]) != download_version(r)]

    def save_file_text(self, file_id, version, text):
        """Store a download's text for searching, unless the download changed or went away meanwhile."""
        with self.connect() as db:
            row = db.execute("SELECT * FROM downloads WHERE file_id = ?", (file_id,)).fetchone()
            if not row or download_version(dict(row)) != version:
                return False
            db.execute("DELETE FROM file_search WHERE rowid = ?", (file_id,))
            if text:
                db.execute("INSERT INTO file_search (rowid, body) VALUES (?, ?)", (file_id, text))
            db.execute("INSERT OR REPLACE INTO file_search_done (file_id, version, chars) VALUES (?, ?, ?)",
                       (file_id, version, len(text)))
        return True

    def course_names(self):
        """{course id: short name} (the course code when there is one), for sync progress."""
        with self.connect() as db:
            return {r["id"]: r["nickname"] or r["code"] or r["name"]
                    for r in db.execute("SELECT id, name, code, nickname FROM named_courses")}

    def file_versions(self, course_id):
        """{file id: row} for a course's files, and the ids you've downloaded, so sync can skip asking Canvas
        about files it knows (downloaded files are always checked for a newer version)."""
        with self.connect() as db:
            rows = db.execute("SELECT * FROM files WHERE course_id = ?", (course_id,)).fetchall()
            downloaded = {r[0] for r in db.execute("SELECT file_id FROM downloads WHERE course_id = ?", (course_id,))}
        return {r["id"]: dict(r) for r in rows}, downloaded

    def quiz_versions(self, course_id):
        """{quiz id: {"results", "results_at"}}, so sync can skip results it fetched recently."""
        with self.connect() as db:
            return {r["id"]: dict(r) for r in db.execute(
                "SELECT id, results, results_at FROM quizzes WHERE course_id = ?", (course_id,))}

    def discussion_versions(self, course_id):
        """{discussion id: {"view", "view_key"}}, so sync fetches a thread only when it changed."""
        with self.connect() as db:
            return {r["id"]: dict(r) for r in db.execute(
                "SELECT id, view, view_key FROM discussions WHERE course_id = ?", (course_id,))}

    def groups(self, course_id=None):
        """Groups of one course, or yours in every course; yours first."""
        where, args = ("g.course_id = ?", (course_id,)) if course_id else ("g.mine = 1", ())
        with self.connect() as db:
            rows = db.execute(f"SELECT g.*, c.name AS course_name FROM groups g JOIN named_courses c ON c.id = g.course_id "
                              f"WHERE {where} ORDER BY g.mine DESC, c.finished, g.name COLLATE NOCASE", args).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d.update(mine=bool(d["mine"]), joinable=bool(d["joinable"]), members=json.loads(d["members"] or "[]"))
            out.append(d)
        return out

    def group(self, group_id):
        with self.connect() as db:
            row = db.execute("SELECT * FROM groups WHERE id = ?", (group_id,)).fetchone()
        return dict(row) if row else None

    def replace_groups(self, course_id, rows):
        """After joining or leaving: one course's groups, in one transaction."""
        with self.connect() as db:
            db.execute("DELETE FROM groups WHERE course_id = ?", (course_id,))
            if rows:
                cols = list(rows[0])
                db.executemany(f"INSERT OR REPLACE INTO groups ({', '.join(cols)}) "
                               f"VALUES ({', '.join(':' + c for c in cols)})", rows)

    def people(self, course_id):
        with self.connect() as db:
            rows = db.execute("SELECT user_id, name, sortable_name, roles FROM people WHERE course_id = ? "
                              "ORDER BY sortable_name COLLATE NOCASE", (course_id,)).fetchall()
            fetched = db.execute("SELECT value FROM state WHERE key = ?", (f"people:{course_id}",)).fetchone()
        return [dict(r, roles=json.loads(r["roles"] or "[]")) for r in rows], (float(fetched[0]) if fetched else None)

    def replace_people(self, course_id, rows):
        with self.connect() as db:
            db.execute("DELETE FROM people WHERE course_id = ?", (course_id,))
            db.executemany("INSERT OR REPLACE INTO people (course_id, user_id, name, sortable_name, roles) "
                           "VALUES (:course_id, :user_id, :name, :sortable_name, :roles)", rows)
            db.execute("INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)", (f"people:{course_id}", str(time.time())))

    def syllabus(self, course_id):
        with self.connect() as db:
            row = db.execute("SELECT syllabus FROM course_info WHERE course_id = ?", (course_id,)).fetchone()
        return row["syllabus"] if row else None

    def quiz(self, quiz_id):
        with self.connect() as db:
            row = db.execute("SELECT q.*, c.name AS course_name FROM quizzes q JOIN named_courses c ON c.id = q.course_id "
                             "WHERE q.id = ?", (quiz_id,)).fetchone()
        return dict(row) if row else None

    def save_quiz_results(self, quiz_id, results, when):
        """After you turn in a quiz in the app: your attempts, as Canvas now has them."""
        with self.connect() as db:
            db.execute("UPDATE quizzes SET results = ?, results_at = ? WHERE id = ?", (json.dumps(results), when, quiz_id))

    def quiz_review(self, quiz_id, attempt):
        with self.connect() as db:
            row = db.execute("SELECT review FROM quiz_reviews WHERE quiz_id = ? AND attempt = ?", (quiz_id, attempt)).fetchone()
        return json.loads(row["review"]) if row else None

    def quiz_review_attempts(self, quiz_id):
        with self.connect() as db:
            return [r["attempt"] for r in db.execute("SELECT attempt FROM quiz_reviews WHERE quiz_id = ?", (quiz_id,))]

    def save_quiz_review(self, quiz_id, attempt, review, when):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO quiz_reviews (quiz_id, attempt, review, saved_at) VALUES (?, ?, ?, ?)",
                       (quiz_id, attempt, json.dumps(review), when))

    def quiz_for_task(self, assignment_id):
        with self.connect() as db:
            row = db.execute("SELECT id FROM quizzes WHERE assignment_id = ?", (assignment_id,)).fetchone()
        return self.quiz(row["id"]) if row else None

    def discussion(self, discussion_id):
        with self.connect() as db:
            row = db.execute("SELECT d.*, c.name AS course_name FROM discussions d JOIN named_courses c "
                             "ON c.id = d.course_id WHERE d.id = ?", (discussion_id,)).fetchone()
        return dict(row) if row else None

    def page(self, course_id, url):
        with self.connect() as db:
            row = db.execute("SELECT p.*, c.name AS course_name FROM pages p JOIN named_courses c ON c.id = p.course_id "
                             "WHERE p.course_id = ? AND p.url = ?", (course_id, url)).fetchone()
        return dict(row) if row else None

    def task(self, task_id):
        """A task with its Canvas JSON (raw) and your submission's JSON (submission_raw)."""
        with self.connect() as db:
            row = db.execute(
                "SELECT t.*, c.name AS course_name, c.code AS course_code, c.html_url AS course_url, "
                "  s.raw AS submission_raw, " + _OBLIGATION_COLUMNS +
                "FROM tasks t JOIN named_courses c ON c.id = t.course_id " + _OBLIGATION_JOINS +
                "LEFT JOIN submissions s ON s.assignment_id = t.id WHERE t.id = ?", (task_id,)).fetchone()
        return _with_obligation(dict(row)) if row else None

    def find_task(self, kind, item_id):
        """The task id for an assignment, quiz or discussion id, or None."""
        column = {"assignment": "id", "quiz": "quiz_id", "discussion": "discussion_id"}[kind]
        with self.connect() as db:
            row = db.execute(f"SELECT id FROM tasks WHERE {column} = ?", (item_id,)).fetchone()
        return row["id"] if row else None

    def module_item(self, item_id):
        with self.connect() as db:
            row = db.execute("SELECT * FROM module_items WHERE id = ?", (item_id,)).fetchone()
        return dict(row) if row else None

    def file(self, file_id):
        """A file's Canvas details, with what you've downloaded of it (downloaded, updated)."""
        with self.connect() as db:
            row = db.execute(
                "SELECT f.*, c.name AS course_name, c.html_url AS course_url FROM files f "
                "LEFT JOIN named_courses c ON c.id = f.course_id WHERE f.id = ?", (file_id,)).fetchone()
            dl = db.execute("SELECT * FROM downloads WHERE file_id = ?", (file_id,)).fetchone()
        if not row and not dl:
            return None
        out = dict(row) if row else {"id": file_id, "name": dl["name"], "course_id": dl["course_id"]}
        out["download"] = dict(dl) if dl else None
        out["updated"] = bool(row and dl and is_updated(dict(row), dict(dl)))
        return out

    # ---------- downloads and pictures ----------
    def downloads(self):
        with self.connect() as db:
            return {r["file_id"]: dict(r) for r in db.execute("SELECT * FROM downloads").fetchall()}

    def save_handin(self, course_id, a):
        """After handing in (handin.py): the task's status from Canvas's fresh answer, without waiting for a sync.
        Your submission keeps its comments and rubric scores; only the hand-in fields are updated."""
        import rows
        with self.connect() as db:
            old = db.execute("SELECT position FROM tasks WHERE id = ?", (a["id"],)).fetchone()
            if not old:
                return
            row = rows.task_row(course_id, a, old[0])
            cols = ("status", "late", "score", "grade", "submitted_at", "locked", "raw")
            db.execute(f"UPDATE tasks SET {', '.join(c + ' = ?' for c in cols)} WHERE id = ?",
                       (*[row[c] for c in cols], a["id"]))
            sub = a.get("submission")
            if sub:
                prev = db.execute("SELECT raw FROM submissions WHERE assignment_id = ?", (a["id"],)).fetchone()
                merged = json.loads(prev[0]) if prev and prev[0] else {}
                merged.update({k: v for k, v in sub.items() if k not in ("submission_comments", "rubric_assessment")})
                db.execute("INSERT OR REPLACE INTO submissions (assignment_id, course_id, raw) VALUES (?, ?, ?)",
                           (a["id"], course_id, json.dumps(merged)))

    def delete_download(self, file_id):
        with self.connect() as db:
            db.execute("DELETE FROM downloads WHERE file_id = ?", (file_id,))
            db.execute("DELETE FROM file_search WHERE rowid = ?", (file_id,))  # its text isn't found any more
            db.execute("DELETE FROM file_search_done WHERE file_id = ?", (file_id,))

    def save_download(self, row):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO downloads (file_id, course_id, name, path, size, updated_at, "
                       "modified_at, fetched_at, old_copies) VALUES (:file_id, :course_id, :name, :path, :size, "
                       ":updated_at, :modified_at, :fetched_at, :old_copies)", row)

    def updated_files(self):
        """Files you downloaded that Canvas now has a newer version of."""
        with self.connect() as db:
            rows = db.execute(
                "SELECT f.*, d.size AS d_size, d.updated_at AS d_updated_at, d.modified_at AS d_modified_at, "
                "  c.name AS course_name, c.code AS course_code "
                "FROM downloads d JOIN files f ON f.id = d.file_id JOIN named_courses c ON c.id = f.course_id").fetchall()
        out = []
        for r in rows:
            r = dict(r)
            dl = {"size": r.pop("d_size"), "updated_at": r.pop("d_updated_at"), "modified_at": r.pop("d_modified_at")}
            if is_updated(r, dl):
                r["locked"] = bool(r["locked"])
                out.append(r)
        return out

    def image(self, file_id):
        with self.connect() as db:
            row = db.execute("SELECT * FROM images WHERE file_id = ?", (file_id,)).fetchone()
        return dict(row) if row else None

    def save_image(self, file_id, path, content_type):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO images (file_id, path, content_type, fetched_at) VALUES (?, ?, ?, ?)",
                       (file_id, path, content_type, time.time()))

    # ---------- your own course names ----------
    def set_nickname(self, course_id, name):
        """Give a course your own name in the app (None or "" goes back to Canvas's name)."""
        with self.connect() as db:
            if name:
                db.execute("INSERT OR REPLACE INTO course_nicknames (course_id, name) VALUES (?, ?)", (course_id, name))
            else:
                db.execute("DELETE FROM course_nicknames WHERE course_id = ?", (course_id,))

    # ---------- hidden tasks and courses ----------
    def hidden(self):
        with self.connect() as db:
            rows = db.execute("SELECT kind, id FROM hidden").fetchall()
        return {"tasks": sorted(r["id"] for r in rows if r["kind"] == "task"),
                "courses": sorted(r["id"] for r in rows if r["kind"] == "course")}

    def set_hidden(self, kind, item_id, hide):
        with self.connect() as db:
            if hide:
                db.execute("INSERT OR IGNORE INTO hidden (kind, id) VALUES (?, ?)", (kind, item_id))
            else:
                db.execute("DELETE FROM hidden WHERE kind = ? AND id = ?", (kind, item_id))

    # ---------- for the "material for this task" rules ----------
    def ai_answer(self, key, max_age):
        with self.connect() as db:
            row = db.execute("SELECT answer, created_at FROM ai_answers WHERE key = ?", (key,)).fetchone()
        if row and time.time() - row["created_at"] < max_age:
            return json.loads(row["answer"])
        return None

    def save_ai_answer(self, key, answer):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO ai_answers (key, answer, created_at) VALUES (?, ?, ?)",
                       (key, json.dumps(answer), time.time()))
            db.execute("DELETE FROM ai_answers WHERE created_at < ?", (time.time() - 90 * 86400,))

    # ---------- files the AI connected to tasks (ai_files.py) ----------
    def ai_course_tasks(self, course_id):
        with self.connect() as db:
            return [dict(r) for r in db.execute(
                "SELECT id, name, kind, due_at, quiz_id, discussion_id, raw FROM tasks WHERE course_id = ?", (course_id,))]

    def zip_versions(self):
        """{file id: (version, checked_at, read ok)} for zips already looked inside."""
        with self.connect() as db:
            return {r["file_id"]: (r["version"], r["checked_at"], r["names"] is not None)
                    for r in db.execute("SELECT file_id, version, checked_at, names FROM zip_contents")}

    def save_zip_names(self, file_id, names, version):
        with self.connect() as db:
            db.execute("INSERT OR REPLACE INTO zip_contents (file_id, names, version, checked_at) VALUES (?, ?, ?, ?)",
                       (file_id, None if names is None else json.dumps(names), version, time.time()))

    def save_ai_links(self, course_id, links, model):
        """Replace a course's AI links with [(task id, file id, score, reason)]. Links the user removed stay
        removed."""
        now = time.time()
        with self.connect() as db:
            db.execute("DELETE FROM ai_links WHERE course_id = ? AND removed = 0", (course_id,))
            db.executemany("INSERT OR IGNORE INTO ai_links (course_id, task_id, file_id, score, reason, model, created_at) "
                           "VALUES (?, ?, ?, ?, ?, ?, ?)",
                           [(course_id, t, f, s, r, model, now) for t, f, s, r in links])

    def ai_links(self, course_id):
        """A course's AI links that weren't removed, with the file's name (files no longer listed are left out)."""
        with self.connect() as db:
            return [dict(r) for r in db.execute(
                "SELECT l.task_id, l.file_id, l.score, l.reason, l.model, f.name, f.locked FROM ai_links l "
                "JOIN files f ON f.id = l.file_id WHERE l.course_id = ? AND l.removed = 0 "
                "ORDER BY l.task_id, l.score DESC", (course_id,))]

    def remove_ai_link(self, task_id, file_id):
        with self.connect() as db:
            db.execute("UPDATE ai_links SET removed = 1 WHERE task_id = ? AND file_id = ?", (task_id, file_id))

    # ---------- the AI's required / optional / bonus (ai_obligation.py) ----------
    def save_ai_obligation(self, course_id, found, model, sources):
        """Replace a course's AI labels with [(task id, label, quote)]."""
        now = time.time()
        with self.connect() as db:
            db.execute("DELETE FROM ai_obligation WHERE course_id = ?", (course_id,))
            db.executemany("INSERT OR REPLACE INTO ai_obligation (task_id, course_id, label, quote, sources, model, created_at) "
                           "VALUES (?, ?, ?, ?, ?, ?, ?)", [(t, course_id, lb, q, sources, model, now) for t, lb, q in found])

    def clear_ai_obligation(self, course_id):
        with self.connect() as db:
            db.execute("DELETE FROM ai_obligation WHERE course_id = ?", (course_id,))

    def pages_with_titles(self, course_id, pattern):
        """[(title, body HTML)] of a course's pages whose title matches a regex (those with text only)."""
        with self.connect() as db:
            rows = db.execute("SELECT title, body FROM pages WHERE course_id = ? AND body IS NOT NULL AND body != '' "
                              "ORDER BY title", (course_id,)).fetchall()
        return [(r["title"], r["body"]) for r in rows if pattern.search(r["title"] or "")]

    def page_bodies(self, course_id, urls):
        """{page url: body HTML} for some pages of a course."""
        urls = list(urls)
        if not urls:
            return {}
        with self.connect() as db:
            marks = ",".join("?" * len(urls))
            rows = db.execute(f"SELECT url, body FROM pages WHERE course_id = ? AND url IN ({marks})",
                              (course_id, *urls)).fetchall()
        return {r["url"]: r["body"] or "" for r in rows}

    def course_graph(self, course_id):
        """Everything relevance.py needs about one course: files, pages, modules with items, and links."""
        with self.connect() as db:
            q = lambda sql: [dict(r) for r in db.execute(sql, (course_id,)).fetchall()]  # noqa: E731
            return {
                "files": [dict(f, zip_names=json.loads(f.pop("zip_names")) if f.get("zip_names") else [])
                          for f in q("SELECT f.id, f.name, f.folder, f.size, f.content_type, f.created_at, f.updated_at, "
                                     "f.modified_at, f.locked, z.names AS zip_names FROM files f "
                                     "LEFT JOIN zip_contents z ON z.file_id = f.id WHERE f.course_id = ?")],
                "pages": q("SELECT url, title, updated_at, locked FROM pages WHERE course_id = ?"),
                "modules": q("SELECT id, name, position, unlock_at FROM modules WHERE course_id = ? "
                             "ORDER BY position IS NULL, position, id"),
                "items": q("SELECT id, module_id, position, indent, title, type, content_id, page_url, due_at "
                           "FROM module_items WHERE course_id = ? ORDER BY module_id, position IS NULL, position, id"),
                "links": q("SELECT from_type, from_id, to_type, to_id, as_image FROM links WHERE course_id = ?"),
                "tasks": q("SELECT id, name, due_at, quiz_id, discussion_id FROM tasks WHERE course_id = ?"),
            }


def is_updated(f, dl):
    """Whether Canvas has a newer version of a downloaded file: its content date or size changed. (Its other
    date also changes when a file is only renamed or moved, so it's used only when there's no content date.)"""
    if f.get("size") is None:  # Canvas no longer shows the file: nothing to compare
        return False
    if f.get("size") != dl.get("size"):
        return True
    if f.get("modified_at") and dl.get("modified_at"):
        return f["modified_at"] != dl["modified_at"]
    return bool(f.get("updated_at") and dl.get("updated_at") and f["updated_at"] != dl["updated_at"])
