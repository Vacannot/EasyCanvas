# Goal

A fast, local study tool on top of Canvas (Chalmers first) that shows a student what they need for the
task in front of them, and nothing else.

## The problems it solves

1. **Canvas is slow.** Every click is a round trip to Canvas.
2. **Every course is organised differently.** Material sits in modules, pages, the Files area, the
   syllabus or announcements, depending on the teacher, so you never know where to look.
3. **It's hard to tell what matters for a task.** You end up opening files and pages that have little or
   nothing to do with what you have to do.

## How

- **Fast after the first start.** The first run syncs the *structure* of your courses (modules,
  assignments, files, pages, announcements, quizzes, discussions, groups, dates) into a local cache. That
  may take a while. After that, everything runs on the cache and is instant.
- **When it syncs.** Once each time the app opens, and whenever you press the sync button. Nothing runs in
  the background otherwise.
- **One layout for every course.** Each course is shown in the same shape (tasks, material,
  announcements …), however it's organised in Canvas.
- **Tasks first.** A task is anything you hand in or are graded on: assignments, quizzes, graded
  discussions and similar. Pick one and the app suggests the files and pages that belong to it:
  1. Rules first: what the task links to, the same module or week, matching names and dates.
  2. AI ranking as an optional extra (see [AI](#ai)).
- **Download on request, not everything.** Files are listed with their metadata. You choose which ones to
  fetch into the app, which then stores them locally and shows them nicely (PDF, slides, Word, Excel, pages
  with math and pictures).
- **Downloaded files are never replaced behind your back.** If a teacher uploads a new version of a file
  you've already downloaded, sync marks it as updated and tells you. Your copy stays as it is until you
  choose to fetch the new one.

## Scope

Everything a student actually uses in Canvas; leave out what students never touch.

- **Included:** tasks with your submission, grade and feedback; upcoming deadlines across courses; grades
  overview; announcements; modules; pages; files; syllabus; quizzes (info and your results); discussions;
  groups and people.
- **Left out:** inbox, calendar view, teacher and admin tools, analytics, ePortfolios, collaborations,
  account settings, and anything students create for themselves in Canvas (personal to-dos, notes).
- **Read-only, with three exceptions:** joining and leaving groups, taking quizzes, and handing in assignments. The app
  asks before each.

## AI

Optional. Every student brings the AI they already have, so the app talks to several kinds of provider:

- **The APIs that most services share:** OpenRouter (including its free models), OpenAI, and local
  servers such as Ollama and LM Studio.
- **Anthropic's own API** (Claude).
- **AI subscriptions people already pay for**, through their command-line tools: Claude Code, Codex,
  Antigravity (`agy`). Only in the Python app: a browser extension can't start programs.

The work is light: ranking a short list of file names and descriptions against one task, so a small or
free model is enough. Without AI, the rule-based suggestions still work.

## Shape

- A **browser extension** (decided 2026-12-23), for Firefox first, and Chrome and Edge. It opens in a normal tab, and uses the
  Canvas login the browser already has: nothing to install besides the extension, and no token.
- Before that, a **localhost web app** with a Python backend (`canvas-app`). It keeps working, and the extension is built from it.
- For me and a few classmates at Chalmers. Each person uses their own Canvas login (and their own AI key), and everything
  stays on their own computer.
- Built on the code that's already here: the downloader's Canvas client (`canvas-downloader`) and the
  file readers and page-to-Markdown conversion in the Claude server (`canvas-mcp`). Both tools stay.
