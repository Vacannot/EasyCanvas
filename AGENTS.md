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
- No live Canvas test has been run yet: there's no token saved on this machine.

## Status

_Last updated: 2026-12-18_

**Done**
- GOAL.md written with the user.
- canvas-app first version:
  - syncs courses (current and finished) and tasks with the student's status and grade;
  - **Upcoming** view, a page per course, Sync button with status;
  - 14 offline tests pass on Python 3.12 and 3.9.

**Not yet checked**
- Against real Canvas.
- How the page looks in a browser.

**Next, easiest first**
1. Sync more of each course's structure: modules (with items), pages (titles), file lists (name, size,
   date, folder), announcements. Add cache tables, and use the same per-course transaction pattern.
2. Task detail page: description (convert to Markdown/HTML safely), rubric, your submission and feedback.
3. Groups and people pages, with Join/Leave (the only writes; the client will need to send POST requests
   for these two only).
4. Rule-based "relevant files for this task": files the task links to, same module or week, matching names.
5. Download a file on request into `data/`, show it in the app, and mark files Canvas has updated.
6. Optional AI ranking: one shared interface over the providers listed above.
