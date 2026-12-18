# Notes for AI agents

Read this first, then [GOAL.md](GOAL.md) (what we're building and why). **Keep the Status section below up
to date** at the end of every session: what you did, what's next, and any decisions the user made.

## The project

Three folders, side by side (they import each other by relative path, so don't move them):

| Folder | What | State |
|---|---|---|
| `canvas-app/` | **The new product**: a fast local study app (Python backend + browser page) | being built |
| `canvas-downloader/` | Downloads a whole Canvas course to disk. Its `canvas_api.py` (`Canvas` client) is shared by the other two | done, stable |
| `canvas-mcp/` | Read-only MCP server that lets the Claude desktop app read Canvas. Has the file readers (PDF, Word, PowerPoint, Excel, MATLAB, zip) and the page-to-Markdown conversion (`html_to_markdown`) we want to reuse | done, stable |

`SETUP.md` is the user guide for the Claude server. Each folder has its own README.

## How canvas-app works

- `python app.py` starts a local web server on 127.0.0.1:8765, syncs once, and opens the browser.
- `sync.py` fetches data from Canvas into the SQLite cache (`cache.py`, file `data/cache.sqlite3`). The page
  reads **only** the cache through `/api/...`, never Canvas directly. That's what makes it fast.
- `web/` is a plain HTML/CSS/JS page (no framework, no build step). It switches views with the URL hash
  (`#/`, `#/course/<id>`).
- `settings.py` holds the settings (environment variables) and reads the token (`%USERPROFILE%\.canvas_token`).

## Rules and decisions (from the user)

- **A task** is anything a student hands in or is graded on: assignments, quizzes, graded discussions,
  external tools. Never things students create for themselves in Canvas.
- **Sync** runs once when the app starts and when the user presses Sync. No other background syncing.
- **Files are never downloaded in bulk.** The app lists them; the user chooses what to fetch.
- **Downloaded files are never overwritten.** A newer version in Canvas is marked "updated" and the user
  decides. (Still open: whether to keep the old copy when they fetch the new one. Ask the user.)
- **Read-only in Canvas**, except joining and leaving groups. Handing in work might come later.
- **Scope:** everything students use. Not the inbox, the calendar view, or teacher/admin features.
  Groups and people pages are in.
- **AI is optional.** Relevance is decided by rules first, with AI ranking as an extra. The AI could be an
  OpenAI-compatible API (OpenRouter, OpenAI, Ollama, LM Studio), Anthropic's API, or a command-line tool
  (Claude Code, Codex, `agy`).
- **Users:** the user and a few classmates at Chalmers, each with their own token. Default
  `CANVAS_BASE_URL` is https://canvas.chalmers.se.

## Conventions

- **canvas-app uses only Python's standard library** (Python 3.9+) so classmates can run it without
  installing anything. If you want a package, ask the user first. Reusing code from `canvas-mcp` that needs
  PyMuPDF etc. is an open decision.
- **The token must never appear** in logs, API responses or error messages. The local server only accepts
  Host `127.0.0.1`/`localhost`. Requests that change something (POST) must carry the header
  `X-Canvas-App: 1`.
- Canvas data goes into the cache in one transaction per course. If a course fails, keep its old rows and
  record the error.
- Write user-facing text in plain English.

## Testing

- `cd canvas-app; python test_app.py` runs offline tests with a fake Canvas and the real server. Add tests
  for anything new.
- On this machine, `python` is 3.12; `py -3.9` checks the oldest version we support.
- In the agent sandbox, the tests' HTTP requests have to skip the proxy (`ProxyHandler({})`). A server
  started in the sandbox can't be opened in the user's browser.
- `canvas-mcp` tests: `.venv\Scripts\python.exe test_server.py --offline` (needs its `.venv`; not created
  on this machine yet).
- A token is saved on this machine (`%USERPROFILE%\.canvas_token`), so live syncs work. To try the page,
  use the `canvas-app` entry in `.claude/launch.json` (built-in browser preview, `--no-sync`).

## What real Canvas (Chalmers) is like

Learned from the first live sync (26 courses, 2026-12-18). Keep the fake Canvas in `test_app.py` close to this.

- Old enrollments stay `active` for years, and term `end_at` is set about two years after the term starts.
  Canvas alone never calls an old course finished, so `sync.is_finished` also goes by dates.
- Most courses hide the **Files area** (`courses/:id/files` gives 403) and the **Pages list** (404). The
  material is in **modules**. `folders` and single files (`courses/:id/files/:file_id`) still work, but
  `folders/:id/files` doesn't. So the sync fetches each module-linked file on its own. That's most of the
  sync time (about 37 s for 9 current courses).
- Module items include only the file's name, not its size or dates.
- External-tool tasks (Möbius) never get a submission state in Canvas, so they stay "to do" after their
  due date, even when they're locked.
- Other endpoints that worked in the old `previous-work` project and may be useful later:
  `users/self/missing_submissions`, `planner/items`, `announcements?context_codes[]=course_N` (across
  courses), `users/self/activity_stream/summary`.

## Status

_Last updated: 2026-12-18_

**Done**
- GOAL.md written with the user.
- canvas-app:
  - syncs courses, tasks (with your status and grade), modules with items, pages, file details and
    announcements, in one transaction per course. Parts closed to students are noted on the course page;
    files and pages linked from modules are listed instead;
  - finished courses are worked out from dates too (see above), fetched once, and fetched again once when
    `sync.SYNC_VERSION` goes up;
  - **Upcoming** view with recent announcements; course page with tabs Tasks / Modules / Pages / Files /
    Announcements; Sync button with status;
  - 23 offline tests pass on Python 3.12 and 3.9;
  - checked against real Canvas and in the browser (2026-12-18). That check found and fixed a bug where
    lists showed as "[object HTMLElement]".
- Git repository set up (branch `main`, no remote yet).
- `previous-work/` looked through: nothing worth copying (the useful endpoints are listed above). It's
  ignored by git. The user still has to say whether to delete it for good (moving it to the Recycle Bin
  didn't work from the agent sandbox). Everything in it is on GitHub (`Vacannot/canvas-adapter`), except
  its `.env`, whose token was copied to `.canvas_token`.

**Decisions made by the agent (check with the user if in doubt)**
- A course counts as finished when its term started more than 365 days ago (`sync.FINISHED_AFTER`).
- Announcement HTML is stored but not sent to the page; the page shows a plain-text excerpt. Showing HTML
  safely comes with the task detail page.
- File download URLs are not stored (they carry a `verifier`); file names link to the file in Canvas until
  downloads exist.

**Next, easiest first**
1. Task detail page: description (convert to Markdown/HTML safely), rubric, your submission and feedback.
   The same safe-HTML step can show announcements and pages in full.
2. Groups and people pages, with Join/Leave (the only writes; the client will need to send POST requests
   for these two only).
3. Rule-based "relevant files for this task": files the task links to, same module or week, matching names.
   Modules are cached now, so "same module" is a join on `module_items`.
4. Download a file on request into `data/`, show it in the app, and mark files Canvas has updated
   (compare `files.updated_at`/`modified_at` with the downloaded copy).
5. Optional AI ranking: one shared interface over the providers listed above.
6. Possibly faster sync: fetch module-linked files a few at a time within a course, or skip files whose
   module item hasn't changed.
