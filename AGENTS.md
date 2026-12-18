# Notes for AI agents

Read this first, then [GOAL.md](GOAL.md) (what we're building and why) and [PLAN.md](PLAN.md) (the
steps to get there, in tiers 1–5 by how crucial they are). **Keep the Status section below up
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
  `folders/:id/files` doesn't. So the sync fetches each module-linked file on its own (4 at a time).
- Single pages (`courses/:id/pages/:url`) work even when the Pages list is hidden.
- The course list has no `html_url`; the app builds `<base>/courses/<id>`.
- Pictures in pages are often SVG, and their links carry a `verifier` (stripped by the app).
- Module items include only the file's name, not its size or dates.
- External-tool tasks (Möbius) never get a submission state in Canvas. When they're locked and past due
  the app calls them "closed".
- Other endpoints that worked in the old `previous-work` project and may be useful later:
  `users/self/missing_submissions`, `planner/items`, `announcements?context_codes[]=course_N` (across
  courses), `users/self/activity_stream/summary`.

## Status

_Last updated: 2026-12-18_

**Done**
- GOAL.md written with the user. PLAN.md (tiers 1–5) written.
- **Tier 1 of PLAN.md, all steps (2026-12-18):**
  - 1.1 `content.py`: allowlist cleaner for Canvas HTML and link parser. The page shows cleaned HTML in
    sandboxed `srcdoc` frames (no scripts), under a strict page security policy. Canvas pictures go through
    `/files/<id>/image` (cached in `data/images/`, SVG allowed, served with `sandbox`).
  - 1.2 Task page `#/task/<id>`: description, rubric with your scores, your hand-in, grade and teacher
    comments (one `students/submissions` request per course).
  - 1.3 Page text synced (only when new or changed; module-only pages are refreshed after 12 h) and a page
    view `#/course/<id>/page/<url>`. Links from tasks, pages and announcements go in the `links` table.
    Items inside a course are fetched 4 at a time: a normal sync is about 22 s.
  - 1.4 `relevance.py`: rule-based "material for this task" with reasons, tuned on real courses.
    `eval_relevance.py` measures it against the user's own answers (`data/relevance_labels.json`).
  - 1.5 / 1.6 `files.py`: download on request into `data/files/`, shown in the app (PDF, pictures, text),
    "Show in folder". Updated files are marked; fetching the new version keeps the old copy, renamed.
  - 1.7 Locked, past-due external-tool tasks show as "closed". Tasks and courses can be hidden (only in
    the app).
  - 45 offline tests pass on Python 3.12 and 3.9. Checked against real Canvas and in the browser.
- Git repository set up (branch `main`, no remote yet).
- `previous-work/` (the older canvas-adapter project) looked through and deleted on 2026-12-18 with the
  user's OK. Its code is on GitHub (`Vacannot/canvas-adapter`); its token is in `.canvas_token`.

**Decisions made by the agent (check with the user if in doubt)**
- A course counts as finished when its term started more than 365 days ago (`sync.FINISHED_AFTER`).
- PLAN.md decision 1 isn't made yet, so the safer default is used: fetching a new version of a file
  **keeps** the old copy (`<name> (old <date>)`).
- File download URLs are never stored (they carry a `verifier`); a fresh one is asked for at each download.
- Pictures inside pages are fetched when a page is shown (into `data/images/`). They don't count as your
  downloads.
- "Show in folder" only opens the folder: the app never runs a downloaded file.
- Requests marked `Sec-Fetch-Site: cross-site` are refused for `/api/` and `/files/`.

**Next**
1. The user fills in `data/relevance_labels.json` (`python eval_relevance.py --draft` made it) so the rules
   can be measured against real answers, then tune `relevance.py` on the result.
2. Tier 2 of [PLAN.md](PLAN.md), starting with 2.1 (first start for classmates). Tick off steps here as
   they're done, and keep PLAN.md's "Decisions the user needs to make" table up to date.
