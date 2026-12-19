# EasyCanvas

Tools that make Canvas (Chalmers first) quicker to study with. The main one is a **study app** that shows
your Canvas courses in your browser: instant to open, the same layout for every course, and for each task
the files and pages that belong to it.

Everything runs on your own computer with your own Canvas access token. Nothing is sent anywhere except to
Canvas itself (and, only if you turn it on, to the AI service you choose).

## Download

- **Download ZIP:** https://github.com/Vacannot/EasyCanvas/archive/refs/heads/main.zip
  (unzip it and keep the folders inside together)
- **Or with Git:** `git clone https://github.com/Vacannot/EasyCanvas.git`

You need **Python 3.9 or newer** (free, from https://www.python.org/downloads/). Nothing else to install.

## Get started with the study app

1. Open the `canvas-app` folder.
2. Start it:
   - **Windows:** double-click `start.bat`.
   - **Mac:** double-click `start.command` (the first time, right-click it and choose Open).
   - **Linux:** run `bash start.command` in a terminal. Step by step: [canvas-app/LINUX.md](canvas-app/LINUX.md).
3. Your browser opens the app. It shows how to make a Canvas access token (Canvas → Account → Settings →
   New access token). Paste it and press Connect.
4. The first sync takes a few minutes. After that the app opens instantly and a sync takes about 20 seconds.

Keep the window that opened in step 2 open while you use the app. More in
[canvas-app/README.md](canvas-app/README.md).

## What's in here

| Folder | What it is |
|---|---|
| [`canvas-app`](canvas-app/README.md) | **The study app**: upcoming tasks across your courses, each task with its material, pages and files readable in the app, search across everything, grades. Optional AI ranking. |
| [`canvas-downloader`](canvas-downloader/README.md) | Saves a whole Canvas course to your computer (files, pages, assignments, recordings), organised like the course, for reading offline. |
| [`canvas-mcp`](canvas-mcp/README.md) | Lets the Claude desktop app read your Canvas courses (read-only). Setup: [canvas-mcp/SETUP.md](canvas-mcp/SETUP.md). |

The study app and the Claude server use the Canvas code in `canvas-downloader`, so keep the three folders
side by side.

## Your data and Canvas

- The app only **reads** Canvas. The exceptions are joining and leaving groups, and taking quizzes (starting
  an attempt, saving your answers, turning it in). It asks you before joining, leaving, starting and turning in.
- Your token is saved in your home folder (`.canvas_token`), never in this folder. The app's cache and your
  downloaded files stay in `canvas-app/data/` on your computer. **Settings → Forget my data** removes it all.
- Files are downloaded only when you choose to, and a downloaded file is never overwritten.
- When it starts, the app asks GitHub whether there's a newer version (nothing about you is sent). The
  button next to Settings then says **Update available**; pressing it installs the update and restarts the
  app. Your data, token and downloads are kept. A git clone is updated with a git pull, and only when it
  has no changes of its own.
- The **Bug** button opens a new GitHub issue with your description, the page address and the app version,
  and copies a screenshot (plus any pictures you add, joined into one) for you to paste. Issues are public, so leave the screenshot out if it shows
  grades or names. You need a free GitHub account to send it.

## For developers

[GOAL.md](GOAL.md) says what we're building and why, [PLAN.md](PLAN.md) the steps to get there, and
[AGENTS.md](AGENTS.md) the rules and current status. The study app uses only Python's standard library;
`cd canvas-app; python test_app.py` runs its tests.
