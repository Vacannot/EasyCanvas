# Canvas study app

A fast local view of your Canvas courses in your browser. See [../GOAL.md](../GOAL.md) for what it's for.

**What works so far:**
- **Sync.** Your courses are synced into a local cache: their tasks (assignments, quizzes, graded
  discussions …, with your status and grade), modules, pages, files (name, size, date, folder: not the
  files themselves) and announcements. Sync runs once when the app starts and whenever you press **Sync**.
- **Upcoming.** Every open task across your current courses: overdue or missing first, then the next 7
  days, later, and tasks with no due date. Below them, the last 14 days of announcements.
- **Course pages.** The same tabs for every course: Tasks, Modules, Pages, Files and Announcements.
  Many Chalmers courses hide the Files area and the Pages list; the app then lists the files and pages
  linked from the course's modules.
- **Finished courses** (folded away in the list) are those Canvas calls finished, those whose end date has
  passed, and those whose term started more than a year ago. They're fetched once, not on every sync.

It needs only Python 3.9 or newer: no packages to install. It uses the Canvas client in
`..\canvas-downloader`, so keep the two folders next to each other.

## Start

1. Save a Canvas token once, if you haven't already. Follow steps 5 and 6 in [../SETUP.md](../SETUP.md),
   or put the token in `%USERPROFILE%\.canvas_token`.
2. Start the app:

   ```powershell
   python app.py
   ```

   It opens http://127.0.0.1:8765/ in your browser. The first sync takes a while (about a minute for 26
   courses); after that the page reads
   the local cache and is instant. Press Ctrl+C in the window to stop the app.

Options: `--no-browser`, `--no-sync`, `--port 8766`.

## Files

| File | |
|---|---|
| `app.py` | starts the local web server; the page's API (`/api/status`, `/api/courses`, `/api/tasks`, `/api/material?course_id=`, `/api/announcements`, `POST /api/sync`) |
| `sync.py` | fetches courses, tasks, modules, pages, files and announcements from Canvas; decides what a task is, its kind and its status, and which courses are finished |
| `cache.py` | the SQLite cache (`data\cache.sqlite3`) |
| `settings.py` | settings (environment variables) and the token |
| `web\` | the page: plain HTML, CSS and JavaScript, no build step |
| `test_app.py` | offline tests with a fake Canvas: `python test_app.py` |

## Privacy and safety

- The page is only reachable from this computer (127.0.0.1). Requests that come from other web sites are
  refused.
- Your token stays on this computer and is only ever sent to Canvas.
- Nothing is changed in Canvas: the app only reads.
- `data\` holds your cached course data. Delete it to start over.
