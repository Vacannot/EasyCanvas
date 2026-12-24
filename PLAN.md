# Plan: what's left

[GOAL.md](GOAL.md) says what we're building. Its first four tiers (tasks with their material, search and grades, the rest of what
students use in Canvas, optional AI) are built and in the extension. The step-by-step plan for them is in the git history
(`PLAN.md` at commit `f85e602`). The rules in [AGENTS.md](AGENTS.md) apply to everything here.

## Waiting on you

Things only you can do. Tell me what looked wrong.

- [ ] **Try the extension on your real Canvas** (`canvas-extension/README.md`, "Try it"). First only reading: connect, sync, open
  tasks, files and pages, and compare with Canvas (also the Grades page, for two courses).
- [ ] **One harmless change on real Canvas**, best a practice quiz with unlimited attempts (if it has an essay question, write
  `a<b` and two lines, and check in Canvas that both are there). Canvas's code suggests that it accepts changes from an
  extension, but nobody has tried it. If it's refused, DESIGN.md has the fallback.
- [ ] **Hand in for real**, on an assignment where a test does no harm. Check in Canvas that the right file and attempt arrived.
- [ ] **Join and leave a group**, when a course has one you can sign up for yourself.
- [ ] **AI with a real key.** Settings → AI (OpenRouter with `openrouter/free` costs nothing). Press "Rank with AI" on two or
  three tasks; on one course, "Find where files belong" and "Find which tasks are required" (read what it will send first).
- [ ] **Required / optional guesses.** Look through Upcoming: which Required? / Optional? / Bonus? badges are wrong?
- [ ] **What's new** after a real sync: does the box on Upcoming list what changed, and does the notification appear?
- [ ] **The Bug button** in your own browser: does the screenshot look right on GitHub?
- [ ] **A classmate's first start**, from download to their own courses without help. Ideally one of them on a Mac.

## Getting it to classmates

- [ ] Decide how: Firefox needs Mozilla to sign an add-on before it can stay installed (an unlisted one is enough); Chrome and
  Edge have their own stores. A listing needs a privacy text. Chalmers hasn't been asked what it thinks.

## Later

- **Exam dates.** Canvas's calendar has none. Chalmers digital exams show up as their own "course" named with the date, which is
  reliable; a rules scan of syllabus and announcements could add "possible exam date" with its source, and you could add one
  by hand. Chalmers' own exam schedule hasn't been looked into.
- **Material rules measured on real answers:** you note for about 15 tasks which files really belong, and `relevance.js` is tuned on it.
- **Other schools:** test against another Canvas (term dates and closed areas may differ).
- **Accessibility:** focus rings, a skip link and tab titles are done; not checked with a real screen reader.
- **Untried:** Edge, Mac, Linux, Firefox for Android.

## Decisions

| Question | Answer |
|---|---|
| When fetching a new version of a downloaded file, keep the old copy? | 2026-12-18: yes, renamed `<name> (old <date>)` |
| Is "term started over a year ago = finished" right? | In use; "hide course" for exceptions |
| Which AI provider first? | 2026-12-18: an OpenRouter free model |
| Let the AI read file contents? | 2026-12-19: yes, downloaded files only, with its own opt-in per course |
| Phone app? | 2026-12-19: on hold. A shared server is ruled out (it would hold everyone's Canvas access) |
| How should people run the app? | 2026-12-23: a browser extension, Firefox first. 2026-12-24: the only way; the Python code was removed |
| Should Upcoming include exams (see Later)? | Open |

## How we'll know the goal is met

- **Fast:** after the first sync, every screen opens instantly (under 100 ms), and
  a normal sync finishes in under 20 s.
- **One layout:** every course, whatever its teacher did in Canvas, shows the same tabs, and the material
  is findable even when Canvas hides the Files area or Pages list.
- **Tasks first:** for hand-checked tasks, the right material is in the top 5, and you can read
  it in the app.
- **Download on request, never overwritten:** proven by tests and by using it for a study period.
- **For classmates:** at least two classmates use it on their own computers with their own Canvas login.
