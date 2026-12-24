# Notes for AI agents

Read this first, then [GOAL.md](GOAL.md) (what we're building and why) and [PLAN.md](PLAN.md) (what's left). **Keep the Status
section below up to date** at the end of every session: what you did, what's next, and any decisions the user made.

## The project

A study app on top of Canvas, as a browser extension for Firefox (first), Chrome and Edge. All of it is in `canvas-extension/`.

## How canvas-extension works

Read [canvas-extension/DESIGN.md](canvas-extension/DESIGN.md) before changing it. In short:

- `extension/` is what the browser loads: plain JavaScript, no packages, no build step, one manifest for all browsers.
  `js/` is the page (classic scripts sharing one global scope, `core.js` first, `main.js` last), `backend/` holds ES modules.
- The page calls `api("/api/...")`, which reaches `backend/app.js` in the same tab, not a server. It reads only what a sync
  has stored, never Canvas directly: that's what makes it fast. With several tabs,
  one runs the backend and the others ask it (`bridge.js`).
- It uses the browser's Canvas login (session cookie). Changes need the `_csrf_token` cookie's value in a header. The login
  belongs to whoever is signed in to Canvas, so **every change first checks that it's the person the app is for**.
- Data is in IndexedDB, all rows in memory while a tab is open; downloads are Blobs. `StoreError` means the browser can't save.
- Tests: `node --test test/` in `canvas-extension` (many compare with answers saved from the Python app, see DESIGN.md), and `node test/e2e/app.mjs`, which
  goes through the whole app in real Firefox and Chrome against a fake Canvas. Run both after every change.
  It uses the user's installed browsers with throwaway profiles. Starting Firefox also installs an update it has waiting
  (this happened on 2026-12-23), so `test/browsers.js` refuses then: don't override it.
- The page has four panes ("Workbench", chosen by the user 2026-12-21): menu (`#rail`), task list (`list.js`), the page
  (`#main`), documents (`docs.js`). Views switch with the URL hash. Build them from the blocks in `ui.js` (`viewHead`, `section`,
  `row`, `rows`, `dataTable`, `disclosure`, `statusBadge`), not from new markup.
- A new colour goes in three places: `tokens.css` (light, and dark twice), `COLOURS` in `theme.js` (its name in Settings) and
  the "workbench" theme in `PRESETS` there. Tests fail if they differ or if a style sheet has a colour of its own.
- Ask and tell with `ask()` and `tell()` from `core.js`, never `confirm`/`alert`: browsers let people switch those off.

## Rules and decisions (from the user)

- **A task** is anything a student hands in or is graded on: assignments, quizzes, graded discussions,
  external tools. Never things students create for themselves in Canvas.
- **Sync** runs once when the app starts and when the user presses Sync. No other background syncing.
- **Files are never downloaded in bulk.** The app lists them; the user chooses what to fetch. Two exceptions
  (allowed by the user on 2026-12-19): on an AI run, the last ~64 KB of each zip in that course, to read the names
  inside (nothing of the zip is saved); and "Download all material…" on ONE task page, only after a window that lists
  the files with checkboxes and the total size. Never a whole course, never automatically.
- **Downloaded files are never overwritten.** A newer version in Canvas is marked "updated" and the user
  decides. When they fetch the new version, the old copy is kept next to it, renamed `<name> (old <date>)`
  (decided 2026-12-18).
- **Read-only in Canvas**, except joining and leaving groups (`groups.js`) and taking classic quizzes
  (`quizzes.js`: start an attempt, save answers, turn in; allowed by the user on 2026-12-19), and handing in
  assignments (`handin.js`: text, a link or files; allowed by the user on 2026-12-19). All ask before any change
  that uses an attempt, hands something in or changes membership.
- **Scope:** everything students use. Not the inbox, the calendar view, or teacher/admin features.
  Groups and people pages are in.
- **AI is optional.** Relevance is decided by rules first, with AI ranking as an extra. The AI can be an
  OpenAI-compatible API (OpenRouter, OpenAI, Ollama, LM Studio) or Anthropic's API. Sending a course's names, and reading
  downloaded files, are separate opt-ins per course.
- **The browser extension is the only way the app is served** (decided 2026-12-23 and 2026-12-24), Firefox first. The Python app,
  the course downloader and the Claude server were removed on 2026-12-24. They're in the git history: `git show f85e602:canvas-app/…`.
- **Users:** only the user so far (2026-12-24); meant for a few classmates at Chalmers too, each with their own Canvas login. Default Canvas address:
  https://canvas.chalmers.se.

## Conventions

- **Plain JavaScript, no packages, no build step.** If you want a package, ask the user first.
- **Never in logs, API responses or error messages:** the csrf value, file verifiers, quiz validation tokens, AI keys.
- Canvas data goes into the cache in one write per course. If a course fails, keep its old rows and record the error.
- Write user-facing text in plain English.
- **The repo is public:** never commit tokens, keys, or anything from a `data/` folder.

## What real Canvas (Chalmers) is like

Learned from the first live sync (26 courses, 2026-12-18). Keep the fakes (`test/fakecanvas.js`,
`test/fakeapi.js`) close to this.

- Old enrollments stay `active` for years, and term `end_at` is set about two years after the term starts.
  Canvas alone never calls an old course finished, so `isFinished` in `rows.js` also goes by dates.
- Most courses hide the **Files area** (`courses/:id/files` gives 403) and the **Pages list** (404). The
  material is in **modules**. `folders` and single files (`courses/:id/files/:file_id`) still work, but
  `folders/:id/files` doesn't. So the sync fetches each module-linked file on its own (4 at a time).
- Single pages (`courses/:id/pages/:url`) work even when the Pages list is hidden.
- The course list has no `html_url`; the app builds `<base>/courses/<id>`.
- Pictures in pages are often SVG, and their links carry a `verifier` (stripped by the app).
- Module items include only the file's name, not its size or dates.
- Canvas answers in about 1 s per request (sometimes much slower), and answers occasionally stall mid-way:
  `canvas.js` retries those. Per-file detail requests were most of a sync, so known files are asked
  about again only every 3 days (`FILE_REFRESH` in `sync.js`), downloaded ones on every sync.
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
  401 "Cannot view questions due to quiz settings". The user has taken a real quiz with the Python app (it worked). Canvas
  never gives students' apps the correct answers, and reads essay answers as HTML.
- External-tool tasks (Möbius) never get a submission state in Canvas. When they're locked and past due
  the app calls them "closed".
- `HTTP 206` ranges work on Canvas's file hosts: the end of a 1.3 GB zip took one 66 KB request.
- There's no "required" flag, and Chalmers' assignment-group weights are all 0 (grades live in Ladok). Hence `obligation.js`.
- Teachers' own pictures (`users/N/files/M/preview?verifier=…`) give 403 in the API; they're fetched through the page's link.
- Calendar events have no exams; digital exams are their own "course" named with the date.
- Other endpoints that worked earlier and may be useful later:
  `users/self/missing_submissions`, `planner/items`, `announcements?context_codes[]=course_N` (across
  courses), `users/self/activity_stream/summary`.

## Status

_Last updated: 2026-12-24_

**Done**
- 2026-12-18 to 2026-12-22: the study app in Python, tiers 1–4 of the plan (tasks with their material, search, grades, quizzes,
  discussions, groups, hand-ins, Office files and PDFs, what's new, required / optional, AI). The commit messages and `AGENTS.md` at
  `f85e602` have the details and the reasons behind the rules.
- 2026-12-23: all of it ported to the extension. Tried from start to finish in real Firefox and Chrome against a fake Canvas,
  **never on the real Canvas**. A review found 32 problems; all fixed 2026-12-24. Merged into `main` the same day.
- 2026-12-24, asked by the user: everything the extension doesn't need was removed (`canvas-app/`, `canvas-mcp/`,
  `canvas-downloader/`, the Windows installer). The tests that ran the Python app now use answers saved from it (`test/expected/`),
  and the ones that read the user's own courses are gone.

**Good to know**
- `canvas-app/data/` may still be on the user's computer (ignored by git): their old app's private data, and an export for the
  extension (`easycanvas-export.zip`). Don't delete it without asking.
- In Chrome/Edge a link in a PDF can only be asked about ("Leave site?"), not blocked. An export doesn't say whose it is.
- Not in the extension: command-line AI tools, the Recycle Bin (deletes are for good), the app's own updater.
- Unknown: whether the real Canvas accepts changes with an extension's `Origin` header. **Ask the user before trying any change on
  their account.** DESIGN.md has the fallback.
- No AI job has run against a real AI service with a key yet.

**Decisions made by the agent (check with the user if in doubt)**
- A course counts as finished when its term started more than 365 days ago.
- File download addresses are never stored (they carry a `verifier`); a fresh one is asked for at each download.
- Pictures inside pages are fetched when a page is shown. They don't count as your downloads.
- AI: the rules' candidates (up to 40) are what the AI orders. Main list = AI score ≥ 6, maybe = 3–5; anything the rules were sure
  about stays in "maybe" at worst.
- Office files become HTML with our own readers, and math uses MathML. Old .doc/.ppt/.xls files aren't shown.
- "Join…" shows only for groups Canvas marks self-signup and not full; leaving only for groups that aren't teacher-assigned.
- Quizzes the app refuses (taken in Canvas instead): one question at a time, lockdown browser, access code, IP filter, file-upload
  questions, locked. When the timer reaches zero the page turns in the saved answers.

**Next**
- The user tries the extension on real Canvas, then decides how classmates get it (PLAN.md, "Waiting on you" and "Getting it to
  classmates"). Keep those lists current and remind the user at the end of a session.
