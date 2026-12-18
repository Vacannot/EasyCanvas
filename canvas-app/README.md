# Canvas study app

A fast local view of your Canvas courses in your browser. See [../GOAL.md](../GOAL.md) for what it's for.

**What works so far:**
- **Sync.** Your courses are synced into a local cache: their tasks (assignments, quizzes, graded
  discussions …, with your status and grade), modules, pages, files (name, size, date, folder: not the
  files themselves) and announcements. Sync runs once when the app starts and whenever you press **Sync**.
  After the first time it takes about 15 seconds: only what may have changed is fetched again.
- **Upcoming.** Every open task across your current courses: overdue or missing first, then the next 7
  days, later, and tasks with no due date. Above them, files Canvas has updated since you downloaded them;
  below them, the last 14 days of announcements. You can hide tasks and courses that don't apply to you
  (only in the app, never in Canvas).
- **Task page.** The description, rubric, your hand-in, grade and teacher comments, and **material for this
  task**: the files and pages that belong to it, each with the reason it was picked (linked from the task,
  same part of the module, matching name …).
- **Read in the app.** Pages, task descriptions and announcements are shown in the app, with pictures and
  equations. Links between them stay in the app.
- **Download on request.** Press Download on a file to fetch it into `data\files\`. PDFs, pictures and
  text files show in the app; anything else opens from its folder. When Canvas has a newer version, the
  file is marked "updated"; fetching it keeps your old copy next to it.
- **Search everything.** The box at the top (or press `/`) searches task descriptions, page text, file and
  folder names, modules and announcements in all your courses at once, as you type. Arrow keys and Enter
  open a result; "This course only" narrows it down.
- **Grades.** Every task with your score, and the course total where the course shows it (Canvas's own
  number, counting only graded tasks).
- **Course pages.** The same tabs for every course: Tasks, Modules, Pages, Files and Announcements.
  Many Chalmers courses hide the Files area and the Pages list; the app then lists the files and pages
  linked from the course's modules.
- **Finished courses** (folded away in the list) are those Canvas calls finished, those whose end date has
  passed, and those whose term started more than a year ago. They're fetched once, not on every sync.

## Get started

You need **Python 3.9 or newer** (free, from https://www.python.org/downloads/; on Windows tick
**Add python.exe to PATH** while installing). Nothing else to install.

1. Get the whole `EasyCanvas` folder onto your computer and unzip it if it came as a zip. Keep its folders
   together: the app uses `canvas-downloader` next to it.
2. Open `canvas-app` and double-click **`start.bat`** (Windows) or **`start.command`** (Mac; the first time,
   right-click it and choose Open, because it's downloaded from the internet). A window opens: keep it open
   while you use the app. Your browser opens the app.
3. The app asks for a Canvas **access token** and shows how to make one (Canvas → Account → Settings →
   New access token). Paste it and press Connect.
4. The first sync fetches all your courses: a few minutes. Your current courses show up as they arrive.
   After that, opening the app is instant, and a sync takes about 20 seconds.

When the token expires, the app asks for a new one. **Settings** (top right) has "Forget my data", which
removes the token and everything the app saved on your computer.

Double-clicking `start.bat` again while the app is running just opens the page. To stop the app, close
its window (or press Ctrl+C in it).

### From a terminal

```powershell
python app.py
```

Options: `--no-browser`, `--no-sync`, `--port 8766`. Settings that can also come from environment
variables are listed at the top of `settings.py`.

## Files

| File | |
|---|---|
| `app.py` | starts the local web server; the page's API (`/api/…`) and downloaded files (`/files/<id>/view`, `/files/<id>/image`) |
| `sync.py` | fetches courses, tasks, your submissions, modules, pages (with their text), files and announcements from Canvas; decides what a task is, its kind and its status, and which courses are finished |
| `content.py` | makes Canvas HTML safe to show, and finds what it links to |
| `relevance.py` | the rules for "material for this task" |
| `files.py` | downloads, pictures inside pages, "show in folder" |
| `eval_relevance.py` | measures the suggestions against your own answers |
| `test_live.py` | read-only check that the Canvas endpoints still answer as the app expects (uses your token) |
| `cache.py` | the SQLite cache (`data\cache.sqlite3`) |
| `settings.py` | settings (environment variables), the token, the setup screen's sign-in and "forget my data" |
| `start.bat`, `start.command` | double-click start for Windows and Mac (checks for Python first) |
| `web\` | the page: plain HTML, CSS and JavaScript, no build step |
| `test_app.py` | offline tests with a fake Canvas: `python test_app.py` |

## Privacy and safety

- The page is only reachable from this computer (127.0.0.1). Requests that come from other web sites are
  refused.
- Your token stays on this computer and is only ever sent to Canvas.
- Nothing is changed in Canvas: the app only reads.
- Canvas content is cleaned before it's shown, and shown in frames where scripts can't run. Downloaded
  files are never run by the app.
- `data\` holds your cached course data, your downloads (`data\files\`) and pictures from pages
  (`data\images\`). Delete it to start over.
