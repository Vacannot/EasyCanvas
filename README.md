# EasyCanvas

A browser extension that makes Canvas (Chalmers first) quicker to study with. It shows your Canvas courses in a normal
browser tab: instant to open, the same layout for every course, and for each task the files and pages that belong to it.
For Firefox (the main target), Chrome and Edge.

Upcoming tasks across your courses, material readable in the app, search across everything, grades, quizzes, discussions,
groups and hand-ins. Optional AI help with finding the right material.

Everything runs in your own browser with the Canvas login it already has. Nothing is sent anywhere except to Canvas itself
(and, only if you turn it on, to the AI service you choose).

## Get started

It's new. It has been tested in Firefox and Chrome against a stand-in for Canvas, but not yet on the real one, and it isn't in
the add-on stores yet, so you load it from a folder:

1. [Download the ZIP](https://github.com/Vacannot/EasyCanvas/archive/refs/heads/main.zip) and unzip it, or
   `git clone https://github.com/Vacannot/EasyCanvas.git`.
2. Follow "Try it" in [canvas-extension/README.md](canvas-extension/README.md).

## Your data and Canvas

- The app only **reads** Canvas. The exceptions are joining and leaving groups, taking quizzes (starting an attempt, saving your
  answers, turning it in) and handing in assignments. It asks you before joining, leaving, starting, turning in and handing in.
- Everything it saves stays in your browser's storage for the extension. **Settings → Forget my data** removes it all.
- Files are downloaded only when you choose to, and a downloaded file is never overwritten.
- The **Bug** button opens a new GitHub issue with your description, the page address and the app version, and copies a
  screenshot for you to paste. Issues are public, so leave the screenshot out if it shows grades or names. You need a free
  GitHub account to send it.

## The earlier Python app

EasyCanvas used to be a Python program. It was removed from here on 2026-12-24; the last version is
[commit f85e602](https://github.com/Vacannot/EasyCanvas/tree/f85e602). To take your things with you: in that version, Settings →
*Export for the extension*; then in the extension, Settings → *Choose the export file*.

## For developers

[GOAL.md](GOAL.md) says what we're building and why, [PLAN.md](PLAN.md) what's left to do, [AGENTS.md](AGENTS.md) the rules and
current status, and [canvas-extension/DESIGN.md](canvas-extension/DESIGN.md) how the extension works.
