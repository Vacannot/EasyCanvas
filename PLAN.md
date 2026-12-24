# Plan: from today's app to a finished product

This plan turns [GOAL.md](GOAL.md) into work. It's split into five tiers by how crucial each part is to the
goal:

| Tier | What it is | Without it… |
|---|---|---|
| **1** | The core promise: tasks first, with the material that belongs to each task, readable in the app | the app is just a faster Canvas task list |
| **2** | Classmates can install it, it's quick, and you can find anything | it only works for one person, and finding things is still hard |
| **3** | The rest of the scope in GOAL.md | parts of Canvas students use are missing |
| **4** | Optional AI ranking | suggestions are rule-based only (which is fine) |
| **5** | Polish and later ideas | nothing important is missing |

Work through the tiers in order. Inside a tier, steps are listed in the order they're best built: later
steps use earlier ones. Each step ends with **Done when**: what has to be true, and checked against real
Canvas, before it counts as finished.

The rules in [AGENTS.md](AGENTS.md) apply to every step: standard library only (unless the user agrees to
a package), the page reads only the cache, sync runs only at start and on Sync, read-only in Canvas except
groups and taking quizzes, the token never leaves Canvas requests, offline tests for everything new, and plain English.

## Waiting on you (on hold, added 2026-12-18)

Things only you can do. The app works without them, but these steps aren't finished until they're done.

- [ ] **Relevance answers (1.4).** Open `canvas-app/data/relevance_labels.json`. For each of the 15 tasks,
  keep only the names in `"right"` that really belong to the task and add any that are missing. Then run
  `python canvas-app\eval_relevance.py` and pass the output on, so the rules can be tuned.
- [ ] **A classmate's first start (2.1).** Zip the `EasyCanvas` folder (or push it somewhere they can
  download it) and have a classmate go from download to their own courses without help. Note where they
  get stuck. Ideally one of them uses a Mac (`start.command`), which hasn't been tried yet.
- [ ] **The Windows installer.** Download the ZIP from GitHub into a new folder, double-click
  `Install EasyCanvas.bat`, say yes to "start when I log in", then open EasyCanvas from the Start menu. Check:
  it opens in its own window, it's there after logging out and in, Settings → Quit stops it, and Windows
  Settings → Apps → EasyCanvas → Uninstall removes it (say no to removing your data). Also good for a classmate.
- [ ] **Grades check (2.4).** Compare the app's Grades page with Canvas's Grades page for two courses.
- [ ] **AI ranking with a real key (4.1).** Make a free account at openrouter.ai, create a key, paste it in
  the app's Settings → AI ranking (provider OpenRouter, model `openrouter/free`), press "Save and test",
  then press "Rank with AI" on two or three tasks. Tell me if the order or the reasons look wrong.
  (Or, with no key at all: provider "Claude Code", which uses your Claude subscription.)
- [ ] **AI on one course with a real AI.** With an AI set up, open a course where files are in odd places,
  press "Let AI work on this course", then "Find where files belong" (read the text it will send first). Check a
  few task pages: are the "Suggested by AI" files right? Remove the wrong ones and tell me how many there were.
- [ ] **Join and leave a group (3.2).** None of your current courses has a group you can sign up for
  yourself (they're all "teachers choose"). When one does, open the course's Groups tab, press Join…,
  check in Canvas that you're in, then Leave… and check again. (The app asks before each change.)
- [ ] **Bug button in your own browser (added 2026-12-19).** Open the app in Chrome or Edge, press **Bug**,
  choose this tab in the sharing prompt, and check the screenshot looks right. Write a test description and
  press "Open on GitHub…", paste with Ctrl+V on GitHub, and check the issue looks right (you can close it
  afterwards). The built-in preview browser can't take screenshots, so this part is untried.
- [ ] **Required / optional badges (added 2026-12-19).** Look through Upcoming and your courses: are the
  Required? / Optional? / Bonus? guesses right? Tell me the wrong ones (or patterns), so the rules in
  `obligation.py` can be tuned. Fix single tasks yourself with "Counts as" on the task page. Once your AI key is set
  up again: on one course, press **Find which tasks are required** and check the labels and quotes it gives.
- [ ] **Hand in for real (added 2026-12-19).** On an assignment where a test hand-in does no harm (a practice
  one, or one with unlimited attempts that you'll hand in properly anyway), press **Hand in…**, add a small file
  (or text), press Hand in, and check in Canvas that it arrived with the right file and attempt number.
- [ ] **What's new after a real sync (added 2026-12-19).** Tick Settings → What's new → notification, press Sync
  after something changed in Canvas (a grade, an announcement), and check the box on Upcoming lists it and a
  Windows notification appears (without any console window flashing).
- [x] **Take a real quiz in the app (added 2026-12-19; done the same day).** Pick a practice quiz with unlimited attempts that
  shows all questions at once (the app sends one-question-at-a-time quizzes to Canvas). Press "Start an
  attempt…", answer a few questions, reload the page to check your answers are kept, then "Turn in…".
  Check the attempt and score in Canvas. Tell me which question kinds looked wrong.

## The browser extension (from 2026-12-23)

The user chose to turn the study app into a browser extension, Firefox first. `canvas-extension/` has everything in tiers 1–4
below except command-line AI tools, the Recycle Bin and the app's own updater. How it works: `canvas-extension/DESIGN.md`.

- [x] Port the backend to JavaScript, and compare it with the Python app on made-up and real data
- [x] Connect the page; one backend for several tabs; import from the Python app
- [x] Go through the whole app in real Firefox and Chrome against a fake Canvas
- [x] Independent review, and everything it confirmed fixed (2026-12-24)
- [ ] **You: try it on your real Canvas** (`canvas-extension/README.md`, "Try it"). First only reading: connect, sync, open tasks,
  files and pages, and compare with the Python app.
- [ ] **You: one harmless change on real Canvas**, best a practice quiz with unlimited attempts (if it has an
  essay question, write `a<b` and two lines, and check in Canvas that both are there). Canvas's code suggests that it
  accepts changes from an extension, but nobody has tried it. If it's refused, DESIGN.md has the fallback.
- [ ] Decide how classmates get it: Firefox needs Mozilla to sign an add-on before it can stay installed (an unlisted one is
  enough); Chrome and Edge have their own stores. A listing needs a privacy text. Chalmers hasn't been asked what it thinks.
- [x] Say in the README that the extension is the way to use EasyCanvas (2026-12-24)
- [ ] When classmates can install the extension: stop offering the Windows installer

## Where we were (2026-12-18, before tier 1)

- Sync to a local SQLite cache: courses, tasks (status, grade, raw assignment JSON including
  `description` and `rubric`), modules with items, pages (titles), file details and announcements.
  About 1 minute the first time and about 37 s after that for 9 current courses.
- Page: Upcoming (tasks and recent announcements), and a page per course with tabs for Tasks, Modules,
  Pages, Files and Announcements. Links go to Canvas for anything the app can't show yet.
- 23 offline tests pass; checked against Chalmers Canvas and in the browser.

What we know about real Canvas that shapes this plan (details in AGENTS.md):

- **Chalmers courses keep their material in modules.** The Files area and the Pages list are usually
  closed, but single files and single pages can still be fetched.
- **Task descriptions and rubrics are already in the cache.** Your submission comments and rubric
  scores take one request per course (`courses/:id/students/submissions?student_ids[]=self`).
- **SQLite full-text search (FTS5) works** on Python 3.12 and 3.9 on this machine.

---

## Tier 1: the core promise

> **Status (2026-12-18): built.** Every step below is in the app, tested offline and checked against real
> Canvas. Still open: the hand-checked answers for 1.4 (`python eval_relevance.py --draft`, then you edit
> `data/relevance_labels.json`).

GOAL.md's main point is to *show a student what they need for the task in front of them, and nothing
else.* Tier 1 is everything that needs.

### 1.1 Show Canvas content safely

Task descriptions, pages and announcements are HTML written by teachers. Showing that HTML is the base for
everything else in tier 1.

- Clean the HTML on the server with an allowlist sanitiser built on `html.parser`:
  - **Kept:** text, headings, lists, tables, links, images, `<code>`, `<pre>` and math markup.
  - **Dropped:** scripts, styles, event attributes (`on…`), `javascript:` links, iframes and forms.
  - **Links:** links to other Canvas items (pages, files, assignments) are rewritten to the app's own
    views, so you stay in the app. Other links open in a new tab.
- Show the result inside a **sandboxed iframe** (`srcdoc`, no `allow-scripts`). The page also gets a
  `Content-Security-Policy` header. That way, if the sanitiser misses something, it still can't run.
- **Pictures:**
  - Equation pictures (`/equation_images/…`) are public and can be shown as they are; their alt text is
    the LaTeX.
  - Pictures stored as Canvas files need your sign-in. Serve them through the local server
    (`/files/<id>/raw`), which downloads each one once into `data/` (see 1.5).
- Videos (Kaltura and others) become a labelled link to Canvas.

**Done when:** a course page with tables, equations, pictures and a video looks right in the app, and a
test page with `<script>`, `onerror=` and `javascript:` shows nothing harmful (tests cover each case).

### 1.2 Task detail page

The app's main screen. Route `#/task/<id>`, reached from Upcoming, a course's Tasks tab or a module item.

- **Header:** name, course, kind, due date and time (and how long until then), points, how it's handed in,
  attempts allowed, whether it's locked (with Canvas's reason) and a link to Canvas.
- **Description**, using 1.1.
- **Rubric:** the criteria, ratings and points from the cached `rubric`.
- **Your work:** status, date handed in, late or not, score and grade, the files you handed in (names and
  links), your rubric scores, and teacher comments with their attachments.
  - New sync data: `students/submissions?student_ids[]=self&include[]=submission_comments&include[]=rubric_assessment`,
    one request per course, stored in a `submissions` table.
- **Quizzes:** show the quiz's details (time limit, attempts, your best score) where Canvas gives them.
  Results in detail are tier 3.
- **Space for "Material for this task"**, filled by 1.4.

**Done when:** every task in your current courses opens a detail page without errors, and for three real
graded tasks the page shows the same description, rubric, grade and comments as Canvas.

### 1.3 Sync page content

Rules (1.4) and search (2.3) need the text of pages, and reading pages in the app is half the point.

- During sync, fetch the body of each page with `courses/:id/pages/:url`, and store it, cleaned, in
  `pages.body`.
- **Keep it fast:** fetch a body only when the page is new or its `updated_at` changed. For pages known
  only from modules (no `updated_at` yet), the first fetch records it.
- **Also keep** the text of task descriptions and announcements, cleaned (they're already in the cache).
- **Record the links** found in each body in a `links` table: from (page, task or announcement) → to
  (file, page, task or outside address). This is what 1.4 uses.
- Add a page view (`#/course/<id>/page/<url>`) and make the Pages tab and module items open it.

**Done when:** every page linked from your current courses' modules opens in the app, a second sync
fetches only changed pages (a test checks this), and sync time stays under about a minute for current
courses.

### 1.4 Rule-based "material for this task"

The feature that solves problem 3 in GOAL.md. For a task, find the files and pages that belong to it, rank
them, and say *why* each was picked.

Rules, strongest first:

1. **Linked from the task:** the description links to it (from the `links` table).
2. **Linked one step away:** a page the task links to links to it (for example "Information om
   laborationerna" → "Laborations-PM.pdf").
3. **Same module:** the task appears in a module, and the material sits in that module, especially
   under the same sub-heading or indent.
4. **Matching names:** shared numbers and words between the task name and the material name, after
   cleaning them up (case, å/ä/ö, words like "inl.", "uppg.", "lab", "lösningar"). For example
   "Inl. uppg. 3" ↔ "Uppgift 3.pdf", or "Dugga 5" ↔ "Dugga5-lösningar.pdf".
5. **Same week:** material from a module or page dated in the task's week, or the week before.

- Each rule adds a weighted score. Weak matches alone (a name or a week, nothing else) are shown under
  "Maybe related", so the main list stays short.
- Show the result on the task page as a short list: name, type, why ("linked from the task", "same
  module: Laborationer"), and buttons to open it in the app or download it.
- Put the rules in their own module (`relevance.py`) with no database or web code, so they can be tested
  on their own and the AI ranking (tier 4) can reuse the candidate list.
- **Check quality on real data:** pick about 15 tasks from your current courses, write down by hand which
  material is right for each, and keep that as a fixture (titles only, no course content) in a test that
  reports how many right items appear in the top 5.

**Done when:** for most of the 15 hand-checked tasks, the right material is in the top 5 and nothing
clearly unrelated is in the main list.

### 1.5 Download files on request and show them in the app

GOAL.md: list everything, fetch only what you choose, and show it nicely.

- Add a **Download** button on file rows (Files tab, module items, task material).
  - The server asks Canvas for the file's details at that moment, to get a fresh download link (links
    expire, so they're never stored).
  - It saves the file to `data/files/<course id>/<file id>-<safe name>`.
  - Downloads go in a `downloads` table (file id, path, size, Canvas `updated_at`/`modified_at` when
    fetched, date fetched).
  - Use `canvas_api.Canvas.download`. Requests to download are POSTs with the `X-Canvas-App` header.
- **Show the file in the app** (`#/file/<id>`), served by the local server from `data/`:
  - **PDF:** the browser's own PDF viewer.
  - **Pictures, plain text and code** (including MATLAB `.m`): shown directly.
  - **Other types:** an "Open with your computer's app" button (opens the file or its folder through
    the server) until tier 3 adds Office files.
- **Safety:**
  - File names are cleaned (the downloader has `safe_name`) and paths can't leave `data/files`.
  - Downloaded files are served with `Content-Disposition` and `X-Content-Type-Options: nosniff`, and
    HTML files are never shown as web pages, so a teacher's `.html` file can't run in the app.
- The Files tab shows which files are downloaded, and you can filter it to "Downloaded".

**Done when:** you can download a PDF, a picture and a `.docx` from a course whose Files area is closed;
the PDF and picture show in the app; restarting the app keeps them; and tests cover file names that try
to escape the folder.

### 1.6 Never overwrite, mark "updated"

- On sync, compare each downloaded file's Canvas `updated_at`/`modified_at` and size with the values
  stored when it was fetched. If they differ, mark it **updated** in the Files tab, on module items, in
  task material and in a short "Updated files" list on Upcoming.
- **Fetch the new version** only when you press the button, and never write over the old file.
  **Decision needed from the user:** keep the old copy (as `name (old 2026-12-18).pdf`) or replace it once
  the new one has downloaded. Until they decide, keep it, since keeping is the safer choice.

**Done when:** a test where Canvas reports a newer file marks it updated, leaves the local file as it was,
and fetching the new version keeps (or replaces, depending on the decision) the old one.

### 1.7 Make Upcoming honest

Upcoming is the first screen, so it must not list things you can't do.

- **External-tool tasks** (Möbius) that are locked and past due stop showing as overdue "to do". Show them
  as "closed" instead, since Canvas never records a hand-in for them.
- **"Hide this task"** for tasks that will never apply to you (teacher test items, "(IGNORE)" courses).
  The choice is stored locally only, never in Canvas, and there's a "Show hidden" option to see them
  again.
- **"Hide this course"** in the course list, for the same reason.
- Each task card links to its detail page (1.2) instead of Canvas.

**Done when:** Upcoming for your real account lists only tasks that you can still do or that need your
attention.

**End of tier 1:** you open the app, pick a task, read its description and the right lecture notes and
PMs, and open them, all without going to Canvas. At that point the core of the goal is met.

---

## Tier 2: usable by classmates, fast, and searchable

> **Status (2026-12-18): built.** Setup screen, start scripts and "Forget my data"; normal sync 12–17 s (was
> 22–56 s); search; grades; live check (86/86 ok), plain error messages, old cache files. Still open: trying
> the first start on a classmate's computer, and on a Mac (the code covers it, but it hasn't been run there).

### 2.1 First start for classmates

- If no token is saved, the page shows a **setup screen** instead of an error:
  - a short guide to making a token in Canvas (Account → Settings → New access token);
  - a field to paste it, which the server checks with `users/self` and saves to `.canvas_token`
    (POST with the header; the token never goes back to the page or into logs);
  - the Canvas address, for students at other schools.
- If the token expires, the page shows the same screen with a clear message.
- **A double-click start:** `start.bat` (Windows) and `start.command` (Mac). It checks that Python 3.9+ is
  installed and says where to get it if not.
- A **"Get started" section** in the README written for a classmate, not a developer: download, start,
  paste token, done.
- A **"Forget my data" button** that removes the token file and `data/`, after asking.

**Done when:** a classmate on a fresh Windows computer with only Python installed gets from download to
their own courses in under 5 minutes, without help.

### 2.2 Faster sync

- Within a course, fetch module-linked files and page bodies **a few at a time** (each thread with its own
  client), still within Canvas's rate limits. The client already retries on 429.
- Skip a file's details request when its module item hasn't changed and the last fetch was recent.
  Updated-file checks for *downloaded* files always run.
- Show progress on the page per stage: "Syncing EMI084: files 12/40".
- Show each course's last sync time and errors in its header.

**Done when:** a sync of current courses takes under 20 s, and a test checks that downloaded files are
still checked for updates.

### 2.3 Search across everything

Solves problem 2 in GOAL.md ("you never know where to look").

- An FTS5 table over task names and descriptions, page titles and bodies, file names and folders,
  module and item names, and announcement text. It's rebuilt for a course whenever that course is synced
  (in the same transaction).
- A search box in the header, with results grouped by type, the course, the matching words highlighted,
  and a "this course only" filter.
- Typing gives instant results (it's local), and the arrow keys and Enter open a result.

**Done when:** searching "Laborations-PM", "dugga 2023" or a word only found inside a page's text finds
it in under 100 ms.

### 2.4 Grades overview

- `#/grades` shows, for each current course, the tasks with your score or grade, points possible, and
  status. Canvas's course total is shown where the course lets students see it (`enrollments` with
  `include[]=total_scores`). Finished courses are folded away.

**Done when:** the numbers match Canvas's Grades page for two real courses.

### 2.5 Robustness

- **Opt-in live check:** `python test_live.py` runs read-only against real Canvas with your token and
  checks that the endpoints we use still return what we expect. It's not part of the offline tests.
- **Old cache files:** add each new column with the same `ALTER TABLE` pattern, and keep a test that opens
  a cache made by an older version.
- **Sync errors in plain words:** which course and which part failed, and what to do about it.
- **Run on Mac and Linux too:** paths, the start script, opening files with the computer's apps.

**Done when:** the live check passes, and the app runs on a Mac as well as on Windows.

**End of tier 2:** a few classmates use it every day without asking you for help.

---

## Tier 3: the rest of the scope

> **Status (2026-12-18): all four steps done.** Checked against real Canvas and in the browser:
> - 3.1: 62 quizzes, 166 discussions (163 with threads) and 23 syllabi synced; a normal sync is still
>   7–20 s.
> - 3.2: groups with their members; the people list on request (EMI084: 112 people). Join and leave work
>   against a fake Canvas, but none of your current groups can be joined, so they're untried on real
>   Canvas (in "Waiting on you").
> - 3.3: Office files and zips with the standard library only (decision 3). Real course files render in
>   0.01–0.02 s; Excel dates show as dates.
> - 3.4: every picture in finished-course pages now shows; teachers' own pictures are fetched through
>   their page link. The only ones missing are files Canvas locks for students. Canvas's equation
>   pictures carry MathML, so all 276 formulas in your pages are drawn by the browser, offline. Raw
>   LaTeX almost never occurs, so KaTeX isn't needed (decision 4).

### 3.1 Syllabus, quizzes and discussions

- **Syllabus tab:** `courses/:id?include[]=syllabus_body`, shown with 1.1.
- **Quizzes:** details and your results.
  - Classic quizzes: `quizzes/:id` and `quizzes/:id/submissions`.
  - New Quizzes (an external tool) give little through the API, so link to Canvas for those.
- **Discussions:** a Discussions tab listing discussions (`discussion_topics`). Open one to read the
  prompt and the thread (`discussion_topics/:id/view`), shown with 1.1. Graded discussions also appear
  as tasks, as now. Reading only.

### 3.2 Groups and people

- **People tab:** the course's people (`courses/:id/users`, names and roles only, plus avatars if shown),
  searchable.
- **Groups:** your groups and the groups you can join (`users/self/groups`, `courses/:id/groups`,
  `group_categories`), with their members.
- **Join / Leave:** the only writes to Canvas.
  - Join is `POST groups/:id/memberships`, and Leave is `DELETE groups/:id/memberships/self`.
  - Each is behind its own POST route with the header, plus a confirmation in the page.
  - The Canvas client gets `post` and `delete` methods, used only by these two.
  - After a change, that course's groups are synced again.
  - Tests check that no other code path can send a write to Canvas.

**Done when:** you can join and leave a self-signup group in a real course, and the change shows in
Canvas.

### 3.3 Office files and archives in the app

GOAL.md says downloaded Word, PowerPoint and Excel files should show nicely. `canvas-mcp` already reads
these, but with packages (PyMuPDF, BeautifulSoup, markdownify).

- **Decision needed from the user:** allow those packages (simplest, best results), or write
  standard-library readers.
  - Without packages it can be done: `.docx`, `.pptx` and `.xlsx` are zip files with XML inside, which
    `zipfile` and `xml.etree` can read.
  - The cost is text and tables only, no layout. Pictures inside the files would need extra work.
- With either choice:
  - Word shows as a page; PowerPoint as one card per slide (text, notes, pictures); Excel as tables
    (one per sheet, first few hundred rows).
  - `.zip` files show their file list, and you can open a file inside.
  - Readers run on the server, and their output goes through 1.1's sanitiser.

**Done when:** a real lecture `.pptx`, a lab `.docx` and an `.xlsx` from your courses show readably.

### 3.4 Pictures and math everywhere

- **Pictures:** every Canvas picture in pages, descriptions, announcements and discussions shows through
  the 1.1 route, including ones in finished courses.
- **Math:** formulas written as LaTeX (not as pictures) are rendered.
  - Doing this offline needs a math library such as KaTeX, copied into `web/`. **Ask the user** before
    adding it.
  - Otherwise, show the LaTeX source in a readable code style.

**End of tier 3:** everything students use in Canvas, as GOAL.md's scope lists it, is in the app.

---

## Tier 4: optional AI ranking

> **Status (2026-12-18): 4.1 and 4.2 done.** Decision 5: OpenRouter first. `ai.py` has three backends:
> every OpenAI-compatible service (OpenRouter, OpenAI, Ollama, LM Studio), Anthropic's Messages API
> (default `claude-haiku-5-5`, effort low, refusal fallbacks on for the models that take them), and command-line tools (Claude Code, Codex,
> agy). Claude Code and agy were tried for real on a made-up task (4.5 s and 10 s, sensible order);
> Codex isn't installed here, so it's untried.
> Default model `openrouter/free` (OpenRouter picks a free model); "List the free models" shows the
> current ones. Settings with Test, keys per host, a note and a question before the first use, cached
> answers, plain error messages. Tested against fake services and in the browser with a stand-in; the
> key-based services **not yet with a real key** (in "Waiting on you"). Ollama: same backend as
> OpenRouter, untried because it isn't installed here.

The rules from 1.4 always work. AI only reorders their candidates and may add a sentence on why. It runs
when you press "Rank with AI" on a task, never in the background.

### 4.1 One interface, three kinds of provider

- **`ai.py`:** `rank(task, candidates) -> [(candidate id, score, reason)]`, with these backends:
  - **OpenAI-compatible APIs** (OpenRouter, OpenAI, Ollama, LM Studio): one backend, configured with
    a base URL, key and model. Uses `urllib`.
  - **Anthropic's Messages API:** its own small backend, with the key in the `x-api-key` header.
    Before writing it, check the current API docs for the request format and model names.
  - **Command-line tools** (Claude Code `claude -p`, Codex `codex exec`, `agy`): run with
    `subprocess`, the prompt on stdin and JSON read from stdout, with a time limit. Arguments are passed
    as a list, never through a shell.
- **The prompt:** the task's name, description text (shortened) and up to about 40 candidates (name,
  type, module, a line of text each). It asks for JSON with ids from the list only. Answers with unknown
  ids are ignored.
- **Cache answers** by task and a hash of the candidate list, so the same question isn't asked twice.

### 4.2 Settings and privacy

- An **AI settings screen:** choose the provider, then fill in the base URL, model and key (or the tool
  to run). There's a **Test** button.
- **Keys** are saved in their own file next to the token, with the same rule: never logged and never sent
  to the page.
- **A clear note** before the first use: which text is sent to which provider (task and material names
  and excerpts, never the Canvas token or files).
- **If the AI fails or is slow,** the rule-based list stays, with a short message.

**Done when:** ranking works with one free OpenRouter model, a local Ollama model, Anthropic's API and
Claude Code; turning AI off changes nothing else; and the tests use fake providers.

---

## Tier 5: polish and later

- **Layout:** ~~narrow window / phone-sized layout, keyboard shortcuts, light and dark themes~~ **done
  2026-12-18** (course list becomes a "Courses" drawer under 760 px; shortcuts `/ u g [ ] Esc`, listed in
  Settings; Appearance setting: system / light / dark). Still open: opening it from a phone on the same
  network, which needs a deliberate "allow my other devices" setting (the server only answers 127.0.0.1).
- **Desktop app:** a small window around the page (for example a webview launcher) so it feels like an
  app. That likely needs a package, so ask first.
- ~~**Hand in work** (GOAL.md: "may come later"): upload a file to an assignment. It's a write to Canvas, so
  it needs the user's go-ahead and the same safeguards as Join/Leave.~~ Done 2026-12-19 (`handin.py`: text, link
  or files, after a confirmation). Not yet tried for real (in "Waiting on you").
- ~~**Offline reading:** "Download all material for this task" with one click (still a choice, not bulk
  sync).~~ Done 2026-12-19: "Download all material…" on the task page, after a window listing the files.
- **Other schools:** test against another Canvas (term dates and closed areas may differ; `is_finished`
  and the module fallbacks should hold up).
- **Clean code:** **done 2026-12-18**: `web/app.js` split into `web/js/*.js` (one per area, no build step),
  `rows.py` out of `sync.py`, `server.py` out of `app.py`.
- **Accessibility:** **first pass done 2026-12-18**: visible focus rings, a skip link, the tab title follows
  the view, focus moves to the new view after a link. Not yet checked with a real screen reader or a
  contrast tool.

---

## Decisions the user needs to make

| # | Question | Needed by | Suggested default |
|---|---|---|---|
| 1 | When fetching a new version of a downloaded file, keep the old copy? | **Decided 2026-12-18: keep it**, renamed `<name> (old <date>)` | — |
| 2 | Is "term started over a year ago = finished" right? | now (already used) | Yes, with "hide course" (1.7) for exceptions |
| 3 | Allow packages (PyMuPDF etc.) for Office/PDF readers, or standard library only? | 3.3 | **Standard library, done in 3.3.** Revisit only for old .doc/.ppt files or PDF text |
| 4 | Copy a math library (KaTeX) into `web/`? | 3.4 | **Not needed:** Canvas's formulas come with MathML, which browsers draw themselves |
| 5 | Which AI provider do you want working first? | 4.1 | **Decided 2026-12-18: an OpenRouter free model** (done) |
| 6 | Should Upcoming include exams and other calendar events? GOAL.md leaves out the calendar *view*, but exam dates matter. | after tier 1 | Ask |
| 7 | Phone app: (1) installable web app served by your PC over Tailscale with pairing, (2) stand-alone store app (Capacitor, sync rewritten in JS), or (3) shared server (ruled out: tokens on a server)? | later: **on hold by the user, 2026-12-19** | (1), then (2) if classmates without a PC want it |
| 9 | How should people run the app, if not as a Chrome window without tabs? | **Decided 2026-12-23: a browser extension**, Firefox first (`canvas-extension/`) | — |
| 8 | Let the AI read file contents (GitHub issue #1)? Only downloaded files; PDF text needs a package; breaks the "files are never sent" promise without a new opt-in | **Decided 2026-12-19: yes**, downloaded files only, with its own opt-in per course; PDF text with a built-in reader (no package) | — |

## How we'll know the goal is met

- **Fast:** after the first sync, every screen opens instantly (under 100 ms from the local server), and
  a normal sync finishes in under 20 s.
- **One layout:** every course, whatever its teacher did in Canvas, shows the same tabs, and the material
  is findable even when Canvas hides the Files area or Pages list.
- **Tasks first:** for the hand-checked tasks (1.4), the right material is in the top 5, and you can read
  it in the app.
- **Download on request, never overwritten:** proven by tests and by using it for a study period.
- **For classmates:** at least two classmates use it on their own computers with their own tokens.
