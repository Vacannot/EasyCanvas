# Notes for AI agents

Read this first, then [GOAL.md](GOAL.md) (what we're building and why) and [PLAN.md](PLAN.md) (the
steps to get there, in tiers 1–5 by how crucial they are). **Keep the Status section below up
to date** at the end of every session: what you did, what's next, and any decisions the user made.

## The project

Four folders, side by side (the Python ones import each other by relative path, so don't move them):

| Folder | What | State |
|---|---|---|
| `canvas-extension/` | **The product from now on** (decided by the user 2026-12-23): the study app as a browser extension, Firefox first, also Chrome/Edge. No Python, no token | being built |
| `canvas-app/` | The study app as a Python backend + browser page. Works; the reference the extension is ported from | in use, only fixes |
| `canvas-downloader/` | Downloads a whole Canvas course to disk. Its `canvas_api.py` (`Canvas` client) is shared by the other two | done, stable |
| `canvas-mcp/` | Read-only MCP server that lets the Claude desktop app read Canvas. Has the file readers (PDF, Word, PowerPoint, Excel, MATLAB, zip) and the page-to-Markdown conversion (`html_to_markdown`) we want to reuse | done, stable |

Each folder has its own README; user guides sit next to it (`canvas-mcp/SETUP.md` for the Claude server,
`canvas-app/LINUX.md` for the study app on Linux).

## How canvas-extension works

Read [canvas-extension/DESIGN.md](canvas-extension/DESIGN.md) before changing it. In short:

- `extension/` is what the browser loads: plain JavaScript, no packages, no build step, one manifest for all browsers.
  `js/` is the page (from `canvas-app/web/js`), `backend/` holds ES modules ported from the Python files of the same name.
- The page calls `api("/api/...")` as before, but it reaches `backend/app.js` in the same tab, not a server. With several tabs,
  one runs the backend and the others ask it (`bridge.js`).
- It uses the browser's Canvas login (session cookie). Changes need the `_csrf_token` cookie's value in a header. The login
  belongs to whoever is signed in to Canvas, so **every change first checks that it's the person the app is for**.
- Data is in IndexedDB, all rows in memory while a tab is open; downloads are Blobs. `StoreError` means the browser can't save.
- Tests: `node --test test/` in `canvas-extension` (many compare with the Python originals), and `node test/e2e/app.mjs`, which
  goes through the whole app in real Firefox and Chrome against a fake Canvas. Run both after every change.
  It uses the user's installed browsers with throwaway profiles. Starting Firefox also installs an update it has waiting
  (this happened on 2026-12-23), so `test/browsers.js` refuses then: don't override it.

## How canvas-app works

- `python app.py` starts a local web server on 127.0.0.1:8765, syncs once, and opens the browser.
- `sync.py` fetches data from Canvas into the SQLite cache (`cache.py`, file `data/cache.sqlite3`). The page
  reads **only** the cache through `/api/...`, never Canvas directly. That's what makes it fast.
- `web/` is a plain HTML/CSS/JS page (no framework, no build step). It switches views with the URL hash
  (`#/`, `#/course/<id>`). The script is split into `web/js/*.js`, classic scripts sharing one global scope,
  loaded in order by `index.html` (`core.js` first, `main.js` last, which starts everything).
- The page has four panes ("Workbench", chosen by the user 2026-12-21): menu (`#rail`), task list (`list.js`), the page
  (`#main`), documents (`docs.js`). Build views from the blocks in `ui.js` (`viewHead`, `section`, `row`, `rows`,
  `dataTable`, `disclosure`, `statusBadge`), not from new markup, and take colours only from `tokens.css`.
- A new colour goes in three places: `tokens.css` (light, and dark twice), `COLOURS` in `theme.js` (its name in Settings) and
  the "workbench" theme in `PRESETS` there. Tests fail if they differ or if a style sheet has a colour of its own.
- `app.py` is the API, `server.py` the HTTP server and its safety checks; `sync.py` does the requests and
  `rows.py` turns Canvas's answers into rows.
- `settings.py` holds the settings (environment variables) and reads the token (`%USERPROFILE%\.canvas_token`).
  With no token (or an expired one) the page shows a setup screen that checks a pasted token with Canvas
  and saves it; the Canvas address it saves goes to `data/settings.json`.
- Search is an FTS5 table (`search` in `cache.py`), rebuilt per course inside the sync's transaction.

## Rules and decisions (from the user)

- **A task** is anything a student hands in or is graded on: assignments, quizzes, graded discussions,
  external tools. Never things students create for themselves in Canvas.
- **Sync** runs once when the app starts and when the user presses Sync. No other background syncing.
  (The update check also asks GitHub once at start and when the user presses the update button; nothing else.)
- **Files are never downloaded in bulk.** The app lists them; the user chooses what to fetch. Two exceptions
  (allowed by the user on 2026-12-19): on an AI run, the last ~64 KB of each zip in that course, to read the names
  inside (nothing of the zip is saved); and "Download all material…" on ONE task page, only after a window that lists
  the files with checkboxes and the total size. Never a whole course, never automatically.
- **Downloaded files are never overwritten.** A newer version in Canvas is marked "updated" and the user
  decides. When they fetch the new version, the old copy is kept next to it, renamed `<name> (old <date>)`
  (decided 2026-12-18).
- **Read-only in Canvas**, except joining and leaving groups (`groups.py`) and taking classic quizzes
  (`quizzes.py`: start an attempt, save answers, turn in; allowed by the user on 2026-12-19), and handing in
  assignments (`handin.py`: text, a link or files; allowed by the user on 2026-12-19). All ask before any change
  that uses an attempt, hands something in or changes membership.
- **Scope:** everything students use. Not the inbox, the calendar view, or teacher/admin features.
  Groups and people pages are in.
- **AI is optional.** Relevance is decided by rules first, with AI ranking as an extra. The AI could be an
  OpenAI-compatible API (OpenRouter, OpenAI, Ollama, LM Studio), Anthropic's API, or a command-line tool
  (Claude Code, Codex, `agy`).
- **A browser extension, Firefox first** (decided 2026-12-23; "we are moving over to this completely", 2026-12-24): the user doesn't want the app to be a Chrome window without tabs.
  Keep as much of canvas-app's functionality as possible. The rules above hold there too, with the Canvas login in place of
  the token. Don't add new features to canvas-app; fix serious bugs in both.
- **Users:** the user and a few classmates at Chalmers, each with their own token (canvas-app) or Canvas login (extension). Default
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
- `test_app.py` points `CANVAS_TOKEN_FILE` and `CANVAS_APP_DATA` at a temporary folder before importing
  anything (2026-12-19: the "Forget my data" test had deleted the user's real `~/.canvas_ai_keys` on every run,
  because `AI_KEY_FILE` is derived from the token path at import). Keep it that way; `SandboxTests` checks it.
- On this machine, `python` is 3.12; `py -3.9` checks the oldest version we support.
- In the agent sandbox, the tests' HTTP requests have to skip the proxy (`ProxyHandler({})`). A server
  started in the sandbox can't be opened in the user's browser.
- `canvas-mcp` tests: `.venv\Scripts\python.exe test_server.py --offline` (needs its `.venv`; not created
  on this machine yet).
- A token is saved on this machine (`%USERPROFILE%\.canvas_token`), so live syncs work. To try the page,
  use the `canvas-app` entry in `.claude/launch.json` (built-in browser preview, `--no-sync`).
  `canvas-app-fresh` (port 8766) starts with an empty profile in `canvas-app/data-fresh/` (gitignored) to try
  the first start and "Forget my data" without touching the real token and data.
- `python test_live.py [--all]` checks the real Canvas endpoints, read-only. Run it after Canvas updates.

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
- Canvas answers in about 1 s per request (sometimes much slower), and answers occasionally stall mid-way:
  `canvas_api` now retries those. Per-file detail requests were most of a sync, so known files are asked
  about again only every 3 days (`sync.FILE_REFRESH`), downloaded ones on every sync.
- Students get 403 from `group_categories` but can list `courses/:id/groups` and `users/self/groups`. All
  current groups are `invitation_only` (teacher-assigned). `courses/:id/users` works but is slow for big
  courses (1,588 people, 38 s), so it's fetched only on request.
- Equation pictures carry MathML in `x-canvaslms-safe-mathml`. Files a teacher has locked give the API
  `locked_for_user` and their preview link returns a 595-byte lock icon.
- Course totals: `courses?include[]=total_scores` gives `computed_current_score` in the enrollment; courses
  with `hide_final_grades` give nothing (several Chalmers courses do).
- Quizzes: the quiz-submissions list includes your attempt's `validation_token` (needed to save answers and
  turn in; the app keeps it in memory only). Quizzes with `one_question_at_a_time` give 401 "Cannot receive one
  question at a time questions in the API", so they're taken in Canvas. A finished attempt's questions can give
  401 "Cannot view questions due to quiz settings". Checked read-only; no real attempt started yet.
- External-tool tasks (Möbius) never get a submission state in Canvas. When they're locked and past due
  the app calls them "closed".
- Other endpoints that worked in the old `previous-work` project and may be useful later:
  `users/self/missing_submissions`, `planner/items`, `announcements?context_codes[]=course_N` (across
  courses), `users/self/activity_stream/summary`.

## Status

_Last updated: 2026-12-23_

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
  - Checked against real Canvas and in the browser.
- **Tier 2 of PLAN.md, all steps (2026-12-18):**
  - 2.1 Setup screen (paste a token, checked with `users/self`; Canvas address for other schools), shown
    again when the token expires. `start.bat` / `start.command`, which check for Python 3.9+. Settings page
    with "Forget my data". A second start just opens the page. README "Get started" for classmates.
  - 2.2 Each course's lists fetched in parallel; known files skipped (see above). Normal sync 12–17 s. The
    page shows progress per course and stage, fills in during the first sync, and shows each course's sync
    time. First full sync of 26 courses: about 2.5 minutes.
  - 2.3 Search (header box, `/`), with highlights, grouped by type, "this course only", arrow keys. 1–6 ms.
  - 2.4 `#/grades`: scores per task and Canvas's course total where shown.
  - 2.5 `test_live.py` (86/86 ok), plain-language sync errors, a test that opens an old cache file,
    `canvas_api` retries answers that are cut off. Mac/Linux handled in code, not tried on a Mac.
  - 56 offline tests pass on Python 3.12 and 3.9.
- **Tier 3 of PLAN.md, all steps (2026-12-18):**
  - 3.1 Syllabus, classic quizzes (results refreshed every 12 h), discussions with threads (fetched again
    only when the reply count or last reply changes). Tabs show only when a course has them. All searchable.
  - 3.2 Groups (yours with members; joinable ones) and an on-request People tab. Join/Leave go through
    `canvas_api.send` from `groups.py` only, behind a confirmation; a test fails if any other file calls
    `.send(` or `urlopen`.
  - 3.3 `office.py`: .docx/.pptx/.xlsx to HTML with zipfile + ElementTree (pictures as data: addresses,
    size limits against zip bombs), then `content.clean`. Zip contents listed and opened one by one
    (`/files/<id>/zip/<n>`, served like any download).
  - 3.4 Equation pictures are replaced by their `x-canvaslms-safe-mathml` (cleaned by the same allowlist).
    Teachers' own pictures (`users/N/files/M/preview?verifier=…`) give 403 in the API; `Files.remember_source`
    keeps the page's link in memory and fetches from Canvas through it. The verifier never reaches the page.
  - 68 offline tests pass on Python 3.12 and 3.9.
- **Tier 4.1, first provider (2026-12-18):** `ai.py` with one OpenAI-compatible backend (OpenRouter default,
  model `openrouter/free`; OpenAI, Ollama, LM Studio, custom). Settings section, "Rank with AI" on the task
  page, answers cached in `ai_answers`. Keys in `settings.AI_KEY_FILE` (`.canvas_ai_keys` next to the token,
  `{host: key}`), sent only to their own host, never to the page; `forget()` removes them. 73 tests pass on
  3.12 and 3.9 (fake AI service in `test_app.py`). Not yet tried with a real key.
- **Tier 4 rest (2026-12-18):** `AnthropicClient` (raw HTTP per the current docs: `x-api-key`,
  `anthropic-version: 2026-10-21`, no `temperature`, `output_config.effort: low`, `fallbacks: "default"` +
  beta `server-side-fallback-2026-07-01` on models that take it; retries without effort on a 400 about it)
  and `CLIClient` (Claude Code `-p --output-format json --tools "" --no-session-persistence`, prompt on
  stdin; agy `--output-format json --mode plan`, prompt as `-p=…` (refused if agy is a .bat/.cmd); Codex
  `exec --sandbox read-only -`, untried). Runs in an empty temp folder, `CANVAS_TOKEN`/`CANVAS_AI_KEY` removed
  from its environment. 75 tests pass.
- **Clean-up and UI (2026-12-18):** `web/app.js` split into `web/js/` (core, tasks, course, files, settings,
  grades, search, main; plus `theme.js` in `<head>`), `rows.py` (Canvas answer → row) out of `sync.py`,
  `server.py` (HTTP server, safety checks) out of `app.py`. UI: narrow/phone layout with a "Courses" drawer,
  focus rings, skip link, tab title per view, shortcuts (`/ u g [ ] Esc`), Appearance setting (system/light/
  dark, saved in the browser's localStorage; content frames get the same `data-theme`). 75 tests pass.
- **Linux (2026-12-19):** `canvas-app/LINUX.md` guide; "Show in folder" gives a plain message with the
  folder when `xdg-open` is missing (minimal systems, WSL). Not yet tried on a real Linux machine.
- **Linked files and side panel (2026-12-19):** the sync also fetches files linked from task descriptions,
  pages, announcements and discussions (not only module files; `SYNC_VERSION` 6). About 430 files were
  missing before. A file link the app still can't list opens in Canvas. On windows ≥ 1100 px, file links
  open in a panel on the right (`openBeside` in `files.js`; links inside Canvas text frames too), with
  "Open as page" and Close/Esc.
- **Taking quizzes (2026-12-19):** `quizzes.py` (status, start or resume, questions, save answers, turn in),
  `/api/quiz/status|attempt` (GET) and `/api/quiz/start|answer|turn-in` (POST, confirm: true for start and turn
  in), `web/js/quiz.js` (form per question type, autosave, timer, confirm dialogs). `canvas_api.send` got a
  `json_body` option. Also fixed: short Canvas texts no longer get a 150 px frame. 80 tests pass on 3.12 and 3.9.
  Tried by the user on a real practice quiz (works).
- **Quiz answers in the app (2026-12-19):** "See answers" on each finished attempt (`/api/quiz/review`). At turn-in the
  app keeps the questions and your answers (table `quiz_reviews`, kept across syncs), because Canvas gives a finished
  attempt's questions with `correct` but `answer: null`. Attempts not turned in from the app are rebuilt from what
  Canvas still gives: the latest attempt's questions with right/wrong, and for graded quizzes the submission history
  (`assignments/:id/submissions/self?include[]=submission_history` → `submission_data`: your answers, points and
  right/wrong per question for every attempt, but no texts). Canvas never gives students' apps the correct answers.
- **Updates and bug reports (2026-12-19):** `updates.py` + header button next to Settings ("Up to date" /
  "Update available"). Check: GitHub API `commits/main`, then `compare/<mine>...<latest>` for what's new. Install:
  git clone → `git fetch` + `merge --ff-only` (refused with local changes or another branch); otherwise the ZIP of
  that commit from codeload, copied over the program files (never `canvas-app/data*`, `.git`, `.venv`), with
  `.installed-version` / `.installed-files` (gitignored) recording what was installed. Then the app restarts
  itself (POSIX `execv`, Windows a new process in the same console) with only options every version knows.
  Tried for real: an install from GitHub into a scratch copy, and the whole restart cycle in the browser.
  **Bug** button (`web/js/feedback.js`): screenshot via `getDisplayMedia` (the browser asks; the built-in preview
  browser refuses, so that path showed "no screenshot"), description required, opens
  `github.com/<repo>/issues/new?title=…&body=…` and copies the screenshot to the clipboard for Ctrl+V (the user
  chose a prefilled page over tokens or a relay). The repo comes from `CANVAS_APP_REPO` (default Vacannot/EasyCanvas).
- **AI on one course (2026-12-19, merged into main):** `ai_files.py`. With a provider set up, a course page
  has "Let AI work on this course" / "Stop" (opt-in list `courses` in `data/ai.json`; `ai.load_config` keeps that key).
  "Find where files belong" (on request only) sends the course's task names (kind, due date, module) and file names
  (module, folder) to the AI, in parts of up to 200 files / 12,000 characters; task descriptions (first 300 characters)
  only if the user ticks that in the preview dialog. Before the first run per course (and per names/descriptions
  choice and provider) the page shows the exact text (`/api/ai/course/preview`) and the user agrees (`course_agreed`).
  Links scoring ≥ 6 go in the cache table `ai_links` (kept across syncs); the task page shows them under "Material
  for this task" ("Suggested by AI: reason", on a rules' entry or at the top of the "Maybe related" drawer, which is open by
  default and says that AI guesses appear there; the course box shows a progress bar from `running` in
  `/api/ai/course` while a run lasts) with
  Remove (`removed = 1`, stays out on later runs). Links show only while the course is opted in. Every run checks the
  opt-in in `Placer.run`; a test makes sure a not-opted-in course never reaches the fake AI. Routes are registered from
  `ai_files.GET/POST` into `App`. 85 tests pass on 3.12 and 3.9. Tried in the browser on a copy of the real cache
  (button, preview, a stored link, Remove); not yet run against a real AI.
- **Windows install (2026-12-19):** `Install EasyCanvas.bat` (repo root; finds Python 3.9+, else offers
  `winget install Python.Python.3.12 --scope user`) runs `canvas-app/install.py`: a ZIP copy goes to
  `%LOCALAPPDATA%\Programs\EasyCanvas` (data never copied over), a git clone is used in place. Shortcuts (made via
  PowerShell WScript.Shell) run `pythonw launch.py`, which starts `app.py --no-browser` in the background if
  needed (output to `data/app.log`) and opens Edge/Chrome `--app=` (no tabs). Optional Startup-folder shortcut
  `launch.py --background` (the user chose this over a real Windows service, and a .bat over a built Setup.exe).
  HKCU Uninstall key for Settings → Apps; `uninstall.py` removes what `.install.json` lists, keeps data unless asked,
  never deletes a git clone. Settings → "Quit EasyCanvas" (`POST /api/quit`, confirm). After an update restart
  (`CANVAS_APP_JUST_UPDATED=1`), no sync if the last one is under a day old and no current course has an older
  `SYNC_VERSION` (the user: only after updates, not every start). Tested with scratch folders, not a real install.
- **Rename a course (2026-12-19):** "Rename…" on the course page; the name lives in `course_nicknames` (kept across
  syncs) and the view `named_courses` (rebuilt at each start) gives every read query `name` = your name or Canvas's,
  plus `canvas_name` and `nickname`. `POST /api/rename` ("" goes back to Canvas's name). Only in the app.
- **GitHub issue #1 (2026-12-19), AI missed files in the lab's folder:** `relevance.py` rule 3c gives files in the same
  Canvas folder as a file scoring ≥ MAIN 15 points (≤ 8 files) or 10 (≤ 20); the top level and bigger folders give
  nothing (25 of 217 real tasks gain suggestions, nearly all in "maybe"). This also puts them among "Rank with AI"'s
  candidates, which only ever sees what the rules found. AI candidate lines now include `folder:`. `ai_files.MIN_SCORE`
  5 (the AI's "maybe" is kept; it shows in the Maybe related drawer).
- **AI reads downloaded files (2026-12-19, asked by the user, with its own opt-in):** per course, after "Let AI work
  on this course", "Let it read files you've downloaded…" (confirm dialog; `POST /api/ai/course/read-files` needs
  confirm: true; `read_files` in `data/ai.json`; Stop clears it). Then `ai_files.file_texts` adds `text:` (600 chars)
  to downloaded files' lines in "Find where files belong" (the agreement key gets `|files`, so the preview is shown
  again), and `app._ai_candidates` gives downloaded candidates an 800-char excerpt in "Rank with AI". Only files
  already downloaded; nothing is fetched. `pdftext.py` is a standard-library PDF reader (the user chose this over a
  package): ToUnicode tables, Flate, object streams, form XObjects; text from 100 of 120 PDFs on this machine (the
  rest scans/drawings, 1 password-protected, 4 over 40 MB). `filetext.py`: PDF, Office (via office.py), text/code,
  zip listings, remembered per file version.
- **Names inside zips (2026-12-19, the user allowed peeking on AI runs):** `zipnames.py` reads a zip's table of
  contents from its end: `canvas_api.read_range` sends `Range: bytes=-65536` (a 1.3 GB zip took 66 KB, one
  request; refuses a non-206 answer) plus one more request when the table is bigger. Done only inside
  `ai_files.look_inside_zips`, called from `Placer._inputs` (the preview and "Find where files belong"/"Look
  again" on an opted-in course); downloaded zips are read locally. Names go in `zip_contents` (kept across syncs,
  read again when the file's size/date changes, failures retried after 3 days). Used by `relevance.py` ("Files
  inside match", up to 20 points, only when the zip's own name doesn't match) and sent to the AI as `contains:`
  (course search and Rank with AI). The course agreement key got `|v2`, so the preview is shown again.
  Also: `server.Server.handle_error` drops tracebacks for connections the page closed (BrokenPipe on Linux).
- **Deleting downloads (2026-12-19):** "Delete…" on a downloaded file's page and Settings → "Downloaded files" (all
  downloads, biggest first, checkboxes, "Delete selected"). `Files.delete` removes the copy and its kept old copies
  (paths checked to stay inside the data folder) and the `downloads` row; the file stays listed and can be fetched
  again. `files.move_to_trash`: Windows Recycle Bin (`SHFileOperationW` with undo, via ctypes), Mac Finder (osascript),
  Linux `gio trash`; else a plain delete (the page says so). `GET /api/downloads`, `POST /api/download/delete`
  (`file_ids`, confirm: true). Tests set `CANVAS_APP_NO_TRASH=1` so they never fill the real Recycle Bin.
- **The app's own pop-ups (2026-12-19, asked by the user):** browsers let a user switch off `confirm()`/`alert()`
  for a site, which would leave the app unable to ask before group, quiz, AI, update, delete or forget actions. `core.js`
  has `ask(text, {ok, danger})` (resolves true/false; Esc and a click outside are Cancel; with `danger` the OK button is
  red and Cancel has the focus) and `tell(text)`, both a `<dialog class="app-dialog">`; the text's first paragraph is
  the heading. `PageTests.test_no_browser_popups` fails if `confirm`/`alert`/`prompt` comes back in `web/js`.
- **No flashing console windows (2026-12-19, reported by the user):** the page asks `/api/update` on every load, and in a
  git clone `Updater.current()` ran git twice; from the windowless app (pythonw) each run opened a console for a moment.
  Git now runs with `CREATE_NO_WINDOW` and stdin closed, and the version is looked up once per start (forgotten after an
  install). Anything new that starts a program from the app needs `creationflags=CREATE_NO_WINDOW` on Windows too
  (`ai.py` and `launch.py` already do).
- **Three features built by parallel agents, merged 2026-12-19** (each in its own worktree; merge conflicts were only
  two tables before `state` in `cache.py` and the end of `style.css`):
  - **Search inside downloaded files:** `filesearch.py` puts the text of downloaded files (from `filetext.py`, up to
    200,000 characters each) into its own FTS5 table `file_search` (rowid = file id), which a sync never touches.
    `file_search_done` records which version (`cache.download_version`: path|size|fetched_at) was read, so each file is
    read once per version (scans: 0 characters, not retried). One background thread reads after each download
    (`Files.download` → `text_index.kick()`) and once at start; deleting a download removes its text in the same
    transaction. `Cache.search` adds up to 15 `filetext` hits ("Inside your files", highlighted snippet, opens
    `#/file/<id>`, honours "this course only"). Tests set `CANVAS_APP_INDEX_INLINE=1` (read at once, no thread).
  - **What's new since you last looked:** `changes.py`. Inside each course's sync transaction (`cache.replace_course_data`
    → `changes.record`) old rows are compared with the new ones: new grades/changed scores, new comments from others on
    your submission, new announcements (posted ≤ 7 days before the sync), downloads that became "updated", new module
    files, new tasks, moved due dates (from → to). Table `changes` (kept across syncs; unseen changes of one thing are
    merged; pruned after 30 days). Nothing is recorded on a course's first good sync, nor for areas that were empty in
    the cache. Upcoming shows a "What's new" box by course (nicknames, hidden courses/tasks left out) with "Mark as
    seen" (`GET /api/changes`, `POST /api/changes/seen {ids}`). Optional system notification after a sync that found
    something (Settings → What's new, off by default, `POST /api/changes/notify`, state key `notify_changes`): Windows
    PowerShell toast (`CREATE_NO_WINDOW`, texts in environment variables, not on a command line), `osascript` on Mac,
    `notify-send` on Linux; run on its own thread from `Syncer.after_sync`. The toast was sent once (exit 0) but not
    seen on screen.
  - **Download all material for a task:** "Download all material…" on a task page opens a window with the task's files
    (main list ticked, "Maybe related" incl. AI suggestions unticked), sizes and the total; locked and up-to-date files
    are skipped ("updated in Canvas" files can be fetched; the old copy is kept). `GET /api/task/files?id=`,
    `POST /api/task/download {task_id, file_ids, confirm: true}`: refuses the whole request if any id isn't in that
    task's material (`App._task_files`, the same lists as the task page), at most 40, one file after another through
    `Files.download`, a result per file (a failure doesn't stop the rest). The page sends one id per request (progress,
    Stop). PLAN.md tier 5 "Offline reading" is done.
  - 130 tests pass on 3.12 and 3.9. Tried together in the browser on a copy of the real data (a pretend moved deadline
    in What's new, a search hit inside two real PDFs, the download window opened and cancelled).
- **Handing in (2026-12-19, asked by the user):** `handin.py`, a "Hand in" section on assignment task pages that take
  text (`online_text_entry`), a link (`online_url`) or files (`online_upload`). Pressing "Hand in…" asks Canvas for the
  assignment live (`include[]=submission&include[]=can_submit`): allowed kinds, `allowed_extensions`, attempts left,
  locked (with Canvas's explanation), late, group assignment; `submit()` asks again just before sending and refuses
  anything Canvas would refuse. Picked files go raw to `POST /api/handin/file?task_id=` (special-cased in `server.py`,
  name in `X-File-Name`, up to 500 MB, 10 per hand-in) into `data/handin/<token>/` (made-safe names; emptied on start,
  after handing in, on Remove/Cancel, after a day). Files use Canvas's three steps: `POST …/submissions/self/files`
  (with the token) → `canvas_api.upload_file` (multipart, file last, streamed; **never the token or cookies**, https
  only, no redirects followed) → confirm the `Location` with `api.get` **only if it is on the Canvas host**. Then
  `POST …/submissions` (`submission[submission_type]`, `[body]` as escaped `<p>` HTML, `[url]`, `[file_ids][]`,
  optional `comment[text_comment]`), and `cache.save_handin` updates the task's status/submission without a sync.
  `GET /api/handin?task_id=`, `POST /api/handin` (confirm: true), `POST /api/handin/remove`. The test that only
  groups/quizzes/handin may `.send(` now also covers `.upload_file(` (handin.py: 2 sends). Tried in the browser on a
  real assignment up to the confirmation (cancelled); **no real hand-in made yet**.
- **Required / optional / bonus (2026-12-19, asked by the user; rules + your own choice, AI layer not built yet):**
  Canvas has no such flag and Chalmers' assignment-group weights are all 0 (grades live in Ladok). The sync now also
  fetches `courses/:id/assignment_groups` (table `assignment_groups`, per course); `obligation.py` guesses from the
  task's name, then its group's name ("Dugga-bonus" → bonus; "Träningskopia", "Övningsduggor", practice quizzes,
  "Ersättningsuppgift", "Omprövning", surveys → optional; "obligatorisk", "Laboration", "Labb 2", "Laborationsrapport",
  "Närvaro", exams → required; a bare "… Lab" is not, as Chalmers Fuse workshops are named that way). Description
  text is NOT used (required labs say "inte strikt obligatoriska" about sub-tasks). Unsure → no badge. On the user's
  real data: 41 required, 22 optional, 2 bonus, 152 no guess. Your own choice is in `task_obligation` (kept across
  syncs, only in the app; `POST /api/obligation {task_id, label|null}`) and always wins. Every task row from
  `cache.tasks()`/`cache.task()` carries `obligation` ({label, reason, source: rules/you} or null). Page:
  `web/js/obligation.js` (badge with "?" for a guess, "Counts as" menu on the task page, "Hide optional and bonus" on
  Upcoming, remembered in localStorage).
- **AI layer for required / optional (2026-12-19):** `ai_obligation.py`. On a course in the AI opt-in list, the AI box
  has "Find which tasks are required" (own agreement key `obligation|…|v1`, preview via `aiPreviewDialog(…, {url, send})`).
  It sends only the *sentences about requirements* (regex `KEY`: obligatori, mandatory, bonus, godkänd, måste,
  examination … plus the sentence before and after; over-long "sentences" such as timetables cut to 400 chars around
  the match; 5,000 chars per source, 14,000 in all) from the syllabus, pages titled like a course PM (`PM_TITLE`), and,
  only with "read files" on, downloaded files named like one; plus the task list (name, kind, group, points or
  pass/fail). The AI answers `{task, label, quote}`; an answer is **kept only if the quote is in the text sent**
  (normalised, `parse`). Stored in `ai_obligation` (kept across syncs, removed by Stop). Order: your choice → AI (with
  its quote, shown on the task page) → name rules. On the user's real syllabi the excerpts carry the deciding sentences
  (EMI084 "nio obligatoriska inlämningsuppgifter, en frivillig dugga"; TMV157 "måste redovisa alla laborationer",
  duggor "inte obligatoriska men kan ge upp till 5 bonuspoäng"). Tried in the browser with a stand-in AI service on
  127.0.0.1; **not yet run against a real AI**.
- **New look: "Workbench" (2026-12-21, chosen by the user from four mockups, with a small focus section):** four panes that
  scroll by themselves. Menu | task list | page | documents. New files: `ui.js` (shared blocks), `list.js` (task list; tasks
  overdue for over two weeks, and finished ones, are folded away; `state.scope` = the course whose tasks it shows),
  `docs.js` (document pane), `home.js` (focus card + overview, used by Upcoming and by a course's Overview tab, which
  replaced its Tasks tab), `tokens.css` (all colours, light and dark, also imported by `content.css`).
  On a task the pane has "All material" (the list with reasons) and a tab for each of the 6 best matches; other documents get
  a tab when opened. Opened documents stay loaded (at most 6) so swapping keeps your place, and each task remembers its
  last one. Links to files and, on a task, to Canvas pages open in the pane. "More room" gives the pane the menu's and
  the list's room. Keys: `j`/`k` next/previous task, `[`/`]` previous/next document (or course tab), Esc back to the list.
  Under 1300 px the menu is a drawer; under 1000 px it's one column, the material is in the task page and files open
  as pages. Setup, settings, grades, quizzes, discussions, groups, people, search and dialogs use the same blocks. System
  font (no web font: nothing is fetched). Checked in the browser on a copy of the real data with stand-in PDFs, light and
  dark, 1440/1150/390 px wide. Not tried: a real quiz attempt or a real hand-in in the new look, Safari, Firefox.
- **Colours in Settings (2026-12-21, asked by the user):** Settings → Appearance (`appearance.js`) has six ready-made themes
  (Workbench, Ocean, Forest, Plum, Sepia, High contrast; each light and dark) and a colour picker for all 17 colours,
  separately for the light and the dark look. Saved in localStorage `colours` ({preset, light, dark}; only `#rrggbb` values
  of known names are used). `theme.js` turns it into a `<style id="colours">` on the page and in every Canvas text frame,
  before the first paint. It warns when text gets under 4.5:1, and then the Appearance section itself keeps the theme's own
  colours, so you can always undo. The browser's PDF viewer has its own colours, which the app can't change.
- **AI more prominent (2026-12-21, asked by the user):** all AI page code is in `web/js/ai.js`. The AI box is first on a course's
  Overview, one row per job (connect files, required or optional, read downloaded files). "Rank with AI" is the main
  button above a task's material and in the document bar; the answer also orders the document tabs and is kept while
  the app is open (`aiRanks`). An AI error on a course now stays on screen (the progress timer used to wipe it).
- **AI review and fixes (2026-12-21, asked by the user; `AIReviewTests`):**
  - `ai.load_config` must list every key in `data/ai.json`, or saving drops it (`read_files` was lost that way).
  - Saved answers: `ai.answer_key` includes the provider (the command-line tools shared answers before).
  - All three questions read answers with `ai.read_rows`: an empty list is an answer, a bare list works, and of an answer cut
    off half-way the complete rows are used but the answer isn't saved. Ranking may use 4,000 tokens (was 1,500).
  - The OpenAI client asks again with `max_completion_tokens`, or without `temperature`, when a model says it refuses them.
  - A dropped connection is an `AIError` in plain words.
  - Courses over the task limit send what's still to come, then undated, then most recently due (`ai_files.nearest_tasks`).
  - Stop: runs check the opt-in again before each part and, under `ai_files.saving`, before storing anything.
  - Links from "Find where files belong": score >= `ai_files.SURE` (8) go in the task's main list (so they get a tab), the rest
    stay under "Maybe related". They're candidates in "Rank with AI" and are never lost by it.
  - 2026-12-22: with no provider, a course's Overview shows a "Set up AI" line that links to Settings. Anthropic's default
    model is `claude-haiku-5-5` (was Opus 5.5; a model already saved stays). **Still not run against a real AI.**
- **Quizzes work** (tested by the user, said 2026-12-22). A real hand-in is still untried.
- **Exam dates (looked into 2026-12-19, not built):** in the user's Canvas, calendar events have no exams (21 events:
  labs, drop-ins); Chalmers digital exams show up as their own "course" named with the date (e.g. "TMV157 0112
  Ordinarie tentamen (2026-10-29, 14:00)"); page and announcement texts mention exams, but mostly old ones (past
  papers "Tentamen 2020-06-03"). Proposed: exam "courses" (reliable), a rules scan of syllabus/announcements for future
  dates near exam words shown as "possible exam date" with its source, the AI as an optional check, and adding an
  exam date by hand. Chalmers' own exam schedule (outside Canvas) not looked into yet.
- **The browser extension (2026-12-23, branch `browser-extension`, pushed 2026-12-24):** the whole study app ported to
  `canvas-extension/`. Tried from start to finish in real Firefox and Chrome against a fake Canvas, **never on the real Canvas**.
  A review found 30 problems plus two more (two critical: changes sent as whoever is signed in, and an old quiz tab turning in a
  newer attempt). All fixed 2026-12-24, with browser tests for the serious ones. The quiz fixes are in canvas-app too: requests
  name the attempt, the time left is Canvas's (`GET /api/quiz/time`), unsaved answers are retried and never left out unasked, and
  essays are sent as HTML (Canvas reads them as HTML, so "a<b" lost text before).
  - Known gaps: in Chrome/Edge a link in a PDF can only be asked about ("Leave site?"), not blocked. An export doesn't say whose it
    is. `test_app.py` now and then fails with WinError 10053 (the server refuses a POST before reading its body).
  - Lost compared with canvas-app: command-line AI tools, the Recycle Bin (deletes are for good), the app's own updater.
  - canvas-app got `export.py` (Settings → Export for the extension: a zip without token or keys; `GET /api/export`), which the
    extension imports. Also fixed in both: a sync that ended while you were writing a hand-in threw the text away.
  - Unknown: whether the real Canvas accepts changes with an extension's `Origin` header. **Ask the user before trying any
    change on their account.** DESIGN.md has the fallback.
- Git repository: branch `main`, published 2026-12-19 to the **public** repo
  https://github.com/Vacannot/EasyCanvas (`origin`, HTTPS). Everything committed is public: never commit tokens,
  keys or anything from `data/`.
- `previous-work/` (the older canvas-adapter project) looked through and deleted on 2026-12-18 with the
  user's OK. Its code is on GitHub (`Vacannot/canvas-adapter`); its token is in `.canvas_token`.

**Decisions made by the agent (check with the user if in doubt)**
- A course counts as finished when its term started more than 365 days ago (`sync.FINISHED_AFTER`).
- File download URLs are never stored (they carry a `verifier`); a fresh one is asked for at each download.
- Pictures inside pages are fetched when a page is shown (into `data/images/`). They don't count as your
  downloads.
- "Show in folder" only opens the folder: the app never runs a downloaded file.
- Requests marked `Sec-Fetch-Site: cross-site` are refused for `/api/` and `/files/`.
- AI: candidates are the rules' list (`relevance.suggest(..., wide=True)["all"]`, up to 40); the AI orders
  them. Main list = AI score ≥ 6, maybe = 3–5; anything the rules were sure about (score ≥ MAIN) stays in
  "maybe" at worst. OpenRouter models that don't output only text are left out of the model list.
- Office files are rendered with the standard library (decision 3) and math uses MathML, not KaTeX
  (decision 4 no longer needed). Old .doc/.ppt/.xls files aren't shown in the app.
- Group pages show "Join…" only for groups Canvas marks self-signup and not full; leaving is offered only for
  groups that aren't teacher-assigned.
- Quizzes the app refuses (taken in Canvas instead): one question at a time, lockdown browser, access code,
  IP filter, file-upload questions, locked. Answers are saved ~0.7 s after each change; when the timer reaches
  zero the page turns in the saved answers. Correct answers / weights are never sent to the page.

**Next**
0. The extension: the user tries it on real Canvas (PLAN.md, "The browser extension").
PLAN.md's **"Waiting on you"** list holds the checks only the user can do (put on hold by the user on
2026-12-18). Keep it current: add to it, tick things off, and remind the user at the end of a session.
1. (On hold) The user fills in `data/relevance_labels.json` (`python eval_relevance.py --draft` made it) so the rules
   can be measured against real answers, then tune `relevance.py` on the result. Until it's edited, the
   score is 100% by construction: check the file's date before trusting a score.
2. (On hold) A classmate tries the first start on their own computer (and someone on a Mac), per PLAN.md 2.1's
   "Done when". Fix what they trip over.
3. The rest of tier 5 of [PLAN.md](PLAN.md): desktop window, hand-in, another school's Canvas, a screen-reader/contrast check. Ask the user which matter most.
   Keep PLAN.md's "Decisions the user needs to make" table up to date.
