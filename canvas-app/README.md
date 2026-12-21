# Canvas study app

A fast local view of your Canvas courses in your browser. See [../GOAL.md](../GOAL.md) for what it's for.

**What works so far:**
- **Sync.** Your courses are synced into a local cache: their tasks (assignments, quizzes, graded
  discussions …, with your status and grade), modules, pages, files (name, size, date, folder: not the
  files themselves), announcements, the syllabus, quizzes, discussions and groups. Sync runs once when the app starts and whenever you press **Sync**.
  After the first time it takes about 15 seconds: only what may have changed is fetched again.
- **Everything side by side.** Your courses, the task list, the task and its documents are on one screen. The task list
  stays beside every page: overdue, the next 7 days, later, and tasks with no due date. Tasks overdue for over two
  weeks and finished ones are folded away at the bottom. Open a course and the list shows only its tasks. You can
  hide tasks and courses that don't apply to you (only in the app, never in Canvas).
- **Swap between documents.** On a task, its files and pages are tabs at the right. Swapping keeps your place in each
  one, and links in the task's text open there too. "More room" makes that side bigger. Keys: `[` and `]` for the
  previous or next document, `j` and `k` for the next or previous task. In a small window, files open as their own page.
- **Upcoming.** The one task to do next, with the documents it needs. Then **New since you last looked**: new grades and
  teacher comments, new announcements, new or updated files, new tasks and moved deadlines, found by the
  syncs; "Mark as seen" clears it. Settings → What's new can also show a notification after a sync. Then
  files Canvas has changed since you downloaded them, and the last 14 days of announcements.
- **Task page.** The description, rubric, your hand-in, grade and teacher comments, and **material for this
  task**: the files and pages that belong to it, each with the reason it was picked (linked from the task,
  same part of the module, matching name …). **Download all material…** fetches the task's files in one go,
  for reading offline, after a window where you see and pick the files and the total size.
  Tasks get a **Required / Optional / Bonus** badge where the app can tell (from the task's name and the teacher's
  group for it, e.g. "Övningsduggor"; a "?" means it's the app's guess). Change it on the task page; Upcoming can
  hide optional and bonus tasks. On a course the AI works on, **Find which tasks are required** lets it read the
  syllabus and course PM; each label then shows the course's own words it went by.
  **Hand in…** hands in text, a link or files (the kinds and file types the assignment takes); the app checks
  with Canvas first (locked, attempts left, late) and shows exactly what goes in before anything is sent.
- **Read in the app.** Pages, task descriptions, announcements, the syllabus, quizzes (with your results)
  and discussions (with all replies) are shown in the app, with pictures and formulas. Links between
  them stay in the app. Formulas are drawn by your browser, so they're sharp and work offline.
- **Download on request.** Press Download on a file to fetch it into `data\files\`. PDFs, pictures and
  text files show in the app, and so do Word, PowerPoint (slides with notes) and Excel files and what's
  inside zip files (text, headings, lists, tables and pictures, not the exact layout); anything else
  opens from its folder. When Canvas has a newer version, the
  file is marked "updated"; fetching it keeps your old copy next to it.
  **Delete…** on a file (or Settings → **Downloaded files**, to pick several, biggest first) moves your copy
  and its old copies to the Recycle Bin (Trash on a Mac); the file stays in the app and can be downloaded again.
- **Search everything.** The box at the top (or press `/`) searches task descriptions, page text, file and
  folder names, modules and announcements in all your courses at once, as you type, and the text inside the
  files you've downloaded ("Inside your files"; scanned PDFs have no text). Arrow keys and Enter
  open a result; "This course only" narrows it down.
- **Grades.** Every task with your score, and the course total where the course shows it (Canvas's own
  number, counting only graded tasks).
- **Course pages.** The same tabs for every course: Overview, Modules, Pages, Files, Announcements and
  People, plus Syllabus, Quizzes, Discussions and Groups when the course has them.
  Many Chalmers courses hide the Files area and the Pages list; the app then lists the files and pages
  linked from the course's modules.
- **Finished courses** (folded away in the list) are those Canvas calls finished, those whose end date has
  passed, and those whose term started more than a year ago. They're fetched once, not on every sync.
- **Your colours.** Settings → **Appearance**: light or dark, six ready-made colour themes, and a colour picker for every
  colour in the app (the light and dark looks each have their own). It warns you when text gets hard to read, and you can
  undo one colour or all of them. Saved in your browser, on this computer only.
- **AI ranking (optional, off unless you turn it on).** In Settings, choose the AI you already have:
  OpenRouter (a free account and its free models are enough), Anthropic's API, OpenAI, Ollama or
  LM Studio on your own computer (each with your own key, where it needs one), or a command-line tool you're
  signed in to: Claude Code, Codex or agy (no key: it uses your subscription). A task's page then has **Rank with AI**: the AI puts the rules' material in order and
  says why. The first time, the app tells you exactly what will be sent. Answers are saved, so asking
  again costs nothing; if the AI fails, the rules' list stays.
- **AI on a course (optional, one course at a time).** With an AI set up, each course page has **Let AI
  work on this course**. The AI never touches a course you haven't turned it on for. On a course where
  it's on, **Find where files belong** asks the AI which files are really the material for which task
  (teachers often put the instructions for "Inlämningsuppgift 4" in some other module or folder). Before
  the first run you see exactly what will be sent: the course's task names and file names with their
  module and folder, and the first lines of each task's description only if you tick that. The files it
  finds show on the task's page under "Material for this task", marked **Suggested by AI** with the AI's
  reason: the ones it's sure about in the main list, the others under "Maybe related". "Rank with AI" uses them too.
  **Remove** takes away a wrong one for good. **Stop using AI here** turns it off for the course again.
  Below it, **Read files you've downloaded** (a second choice, off until you confirm it) also sends
  the start of the text of the files you downloaded from that course (PDF, Word, PowerPoint, Excel, text
  and code, and what's inside zip files), both for "Find where files belong" and for "Rank with AI" on that
  course's tasks. It finds more that way, for example when the lab instructions say which zip you need.
  Files you haven't downloaded are never read. Scanned PDFs have no text to read.
  For zip files, the app also looks at the names of the files inside (for example `lab2/filter.m`), both in its
  own rules and for the AI. For zips you haven't downloaded it asks Canvas for only the zip's table of contents
  (its last few KB), and only when you start an AI search on that course.
- **Taking quizzes.** Classic quizzes that show all questions at once can be taken in the app: start an
  attempt, answer (saved in Canvas as you go, with a timer if the quiz has one), turn in, see your score.
  **See answers** on any finished attempt shows your answers with right/wrong and points, as far as Canvas
  tells apps (it never gives the correct answers).
  Quizzes that need Canvas itself (one question at a time, lockdown browser, access code) say so and link there.
- **Updates and bug reports.** The button next to Settings shows when a newer version is on GitHub and
  installs it with one press (then the app restarts). **Bug** takes a screenshot of the page (the browser
  asks which tab to share: pick this one), asks what went wrong, and opens a prefilled GitHub issue.
- **Groups and people.** Your groups with their members, and the groups you could join. **Join** and
  **Leave** change your groups in Canvas, and the app asks you first. The people list is
  fetched when you ask for it (long lists take a while).

## Get started

**On Windows, the easiest way:** double-click `Install EasyCanvas.bat` in the main `EasyCanvas` folder. It installs
Python if needed, copies the app to `%LOCALAPPDATA%\Programs\EasyCanvas` (a git clone is used where it is),
adds Start-menu and desktop shortcuts that open the app in its own window (`launch.py`: Edge or Chrome without
tabs), and can start it in the background at log-in. It's listed under Windows Settings → Apps for uninstalling
(`uninstall.py`, which asks before removing your token and data). Your data is never touched by installing again.

Without installing, you need **Python 3.9 or newer** (free, from https://www.python.org/downloads/; on Windows tick
**Add python.exe to PATH** while installing). Nothing else to install.

1. Get the whole `EasyCanvas` folder from https://github.com/Vacannot/EasyCanvas: press **Code → Download
   ZIP** there (or [download it directly](https://github.com/Vacannot/EasyCanvas/archive/refs/heads/main.zip))
   and unzip it. Keep its folders together: the app uses `canvas-downloader` next to it.
2. Open `canvas-app` and double-click **`start.bat`** (Windows) or **`start.command`** (Mac; the first time,
   right-click it and choose Open, because it's downloaded from the internet). On **Linux**, run
   `bash start.command` in a terminal: see [LINUX.md](LINUX.md) for a step-by-step guide. A window opens:
   keep it open while you use the app. Your browser opens the app.
3. The app asks for a Canvas **access token** and shows how to make one (Canvas → Account → Settings →
   New access token). Paste it and press Connect.
4. The first sync fetches all your courses: a few minutes. Your current courses show up as they arrive.
   After that, opening the app is instant, and a sync takes about 20 seconds.

When the token expires, the app asks for a new one. **Settings** (top right) has "Forget my data", which
removes the token and everything the app saved on your computer.

Double-clicking `start.bat` again while the app is running just opens the page. To stop the app, close
its window (or press Ctrl+C in it), or use Settings → Quit EasyCanvas (the only way when it runs in the background).

After the app updates itself it restarts, and skips the start-up sync if the last sync is less than a day old
(unless the new version needs data the old one didn't fetch).

### From a terminal

```powershell
python app.py
```

Options: `--no-browser`, `--no-sync`, `--port 8766`. Settings that can also come from environment
variables are listed at the top of `settings.py`.

## Files

| File | |
|---|---|
| `app.py` | starts the app; the page's API (`/api/…`): what each address answers |
| `server.py` | the local web server: who may connect, POST rules, serving the page and downloaded files (`/files/<id>/view`, `/image`, `/zip/<n>`) |
| `sync.py` | fetches everything from Canvas into the cache, a few courses at a time |
| `rows.py` | turns Canvas's answers into the cache's rows: what a task is, its kind and status, which courses are finished |
| `content.py` | makes Canvas HTML safe to show, and finds what it links to |
| `relevance.py` | the rules for "material for this task" |
| `files.py` | downloads, pictures inside pages, "show in folder" |
| `office.py` | shows Word, PowerPoint and Excel files and zip contents (standard library only) |
| `ai.py` | optional AI ranking: settings, keys (one per service, next to your token), the three kinds of provider (OpenAI-compatible, Anthropic, command-line tools) |
| `ai_files.py` | the AI on one course: which courses it may work on (and whether it may read your downloaded files), "Find where files belong", the links it found |
| `zipnames.py` | the names inside a zip: from a downloaded copy, or from just the end of the file in Canvas |
| `pdftext.py`, `filetext.py` | text from downloaded files for the AI: a PDF reader with the standard library only, and Office, text, code and zip listings |
| `groups.py` | joining and leaving groups; the people list |
| `updates.py` | checking GitHub for a newer version and installing it |
| `quizzes.py` | taking a quiz: start or resume an attempt, save answers, turn in |
| `eval_relevance.py` | measures the suggestions against your own answers |
| `test_live.py` | read-only check that the Canvas endpoints still answer as the app expects (uses your token) |
| `cache.py` | the SQLite cache (`data\cache.sqlite3`) |
| `settings.py` | settings (environment variables), the token, the setup screen's sign-in and "forget my data" |
| `start.bat`, `start.command` | double-click start for Windows and Mac (checks for Python first) |
| `install.py`, `uninstall.py` | Windows install for this user (shortcuts, start at log-in, Settings → Apps entry) and its removal; started by `Install EasyCanvas.bat` |
| `launch.py` | what the shortcuts run: starts the app in the background if needed (output in `data\app.log`) and opens it in its own window |
| `web\` | the page: plain HTML, CSS and JavaScript, no build step. `web\js\` has one script per area (`core.js` shared helpers … `main.js` routing and start-up), loaded in order by `index.html` |
| `test_app.py` | offline tests with a fake Canvas: `python test_app.py` |

## Privacy and safety

- The page is only reachable from this computer (127.0.0.1). Requests that come from other web sites are
  refused.
- Your token stays on this computer and is only ever sent to Canvas.
- AI is off until you turn it on. Your AI key is saved next to the token, only for the service you saved
  it for, and is never shown on the page. Ranking sends task and material names and short excerpts (never
  your token or grades) to the service you chose, and asks you before the first time. The text of your
  downloaded files goes along only for courses where you turned on reading files. "Find where
  files belong" works only on courses you turned the AI on for, and shows you the exact text first. A
  command-line tool runs with its tools off (or read-only), in an empty folder, without your token in its
  environment.
- The app only reads from Canvas, except when you join or leave a group or take a quiz. It asks before
  joining, leaving, starting an attempt and turning in. That code lives in `groups.py` and `quizzes.py`
  alone, and a test checks that no other file can change anything. An attempt's key from Canvas stays in
  the app's memory and never reaches the page.
- Updates come only from this project's GitHub repository (the exact version that was checked). They never
  touch `data*\`, your token or anything outside the app's own files, and a git clone with changes of its
  own isn't updated. The check at start sends nothing about you.
- Bug reports go to GitHub only when you press Create there yourself. GitHub issues are public: the dialog
  shows the screenshot first and lets you leave it out.
- Canvas content is cleaned before it's shown, and shown in frames where scripts can't run. Downloaded
  files are never run by the app.
- `data\` holds your cached course data, your downloads (`data\files\`) and pictures from pages
  (`data\images\`). Delete it to start over.
