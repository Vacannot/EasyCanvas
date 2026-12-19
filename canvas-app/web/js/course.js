"use strict";
// course.js: A course and its tabs, quizzes, discussions, groups, people and pages.

// ---------- course ----------
function announcementCard(a, withCourse) {
  const full = el("div", { class: "full" });
  let open = false;
  const toggleFull = async (e) => {
    open = !open;
    e.target.textContent = open ? "Show less" : "Read all";
    if (!open) { full.replaceChildren(); return; }
    try {
      const body = await api(`/api/announcement?id=${a.id}`);
      if (open) full.replaceChildren(contentFrame(body.html));
    } catch (err) {
      full.replaceChildren(el("p", { class: "error" }, err.message));
    }
  };
  return el("div", { class: "task announcement" },
    el("div", {},
      el("div", { class: "name" }, a.title),
      el("div", { class: "meta" },
        withCourse ? el("span", {}, a.course_code || a.course_name) : null,
        el("span", { title: a.posted_at || "" }, a.posted_at ? `${fmtDate(a.posted_at)} (${relative(a.posted_at)})` : ""),
        a.author ? el("span", {}, a.author) : null,
        el("a", { href: "#", onclick: (e) => { e.preventDefault(); toggleFull(e); } }, "Read all"),
        outLink(a.html_url, "Canvas")),
      a.excerpt ? el("div", { class: "excerpt" }, a.excerpt) : null,
      full));
}

function renderTasksTab(tasks) {
  const visible = tasks.filter((t) => state.showHidden || !hiddenTask(t.id));
  const open = visible.filter((t) => OPEN.has(t.status));
  const done = visible.filter((t) => !OPEN.has(t.status));
  return [group("To do", open, false),
          group("Handed in, graded or not in Canvas", done, false),
          tasks.length ? null : el("p", { class: "empty" }, "No graded tasks in this course.")];
}

function itemLink(it, courseId) {
  if (it.type === "File" && it.content_id) return el("a", { href: `#/file/${it.content_id}` }, it.title);
  if (it.type === "Page" && it.page_url) return el("a", { href: pageUrl(courseId, it.page_url) }, it.title);
  const task = taskFor(it);
  if (task) return el("a", { href: `#/task/${task.id}` }, it.title);
  return outLink(it.type === "ExternalUrl" ? it.external_url : it.html_url, it.title);
}

function renderModulesTab(m, course) {
  if (!m.modules.length) return el("p", { class: "empty" }, "No modules in this course.");
  const files = new Map(m.files.map((f) => [f.id, f]));
  return m.modules.map((mod) => el("section", { class: "module" },
    el("h2", {}, mod.name, mod.unlock_at && new Date(mod.unlock_at) > Date.now()
      ? el("span", { class: "muted" }, ` · opens ${fmtDay(mod.unlock_at)}`) : null),
    mod.items.length ? el("ul", { class: "items" }, mod.items.map((it) => {
      const f = it.type === "File" ? files.get(it.content_id) : null;
      return it.type === "SubHeader"
        ? el("li", { class: "subheader", style: `padding-left:${0.9 + it.indent * 1.2}rem` }, it.title)
        : el("li", { style: `padding-left:${0.9 + it.indent * 1.2}rem` },
            el("span", { class: "kind" }, ITEM_TEXT[it.type] || it.type),
            itemLink(it, course.id),
            it.due_at ? el("span", { class: "muted" }, ` · due ${fmtDate(it.due_at)}`) : null,
            it.locked ? el("span", { class: "muted" }, " · locked") : null,
            f && f.updated ? el("span", { class: "badge s-updated" }, "updated") : f && f.downloaded ? el("span", { class: "muted" }, " · downloaded") : null);
    })) : el("p", { class: "empty" }, "Empty module.")));
}

function renderPagesTab(m, course) {
  if (!m.pages.length) return el("p", { class: "empty" }, "No pages in this course.");
  return el("ul", { class: "items" }, m.pages.map((p) => el("li", {},
    el("a", { href: pageUrl(course.id, p.url) }, p.title),
    p.front_page ? el("span", { class: "muted" }, " · front page") : null,
    p.updated_at ? el("span", { class: "muted" }, ` · updated ${fmtDay(p.updated_at)}`) : null,
    p.locked ? el("span", { class: "muted" }, " · locked") : null)));
}

function fileRow(f, withFolder) {
  return el("tr", { class: f.locked ? "muted" : null },
    el("td", {}, el("a", { href: `#/file/${f.id}` }, f.name),
       f.updated ? el("span", { class: "badge s-updated" }, "updated") : null),
    withFolder ? el("td", { class: "muted nowrap" }, f.folder || "Top folder") : null,
    el("td", { class: "num" }, f.downloaded ? "downloaded" : ""),
    el("td", { class: "num" }, fmtSize(f.size)),
    el("td", { class: "num", title: f.updated_at || "" }, fmtDay(f.modified_at || f.updated_at)));
}

function renderFilesTab(m, course) {
  if (!m.files.length) return el("p", { class: "empty" }, "No files in this course.");
  const onlyDownloaded = state.onlyDownloaded;
  const shown = onlyDownloaded ? m.files.filter((f) => f.downloaded) : m.files;
  // files a teacher has locked can't be opened yet: kept out of the way, in a closed drawer at the top
  const locked = shown.filter((f) => f.locked);
  const files = shown.filter((f) => !f.locked);
  const byFolder = new Map();
  for (const f of files) {
    const key = f.folder || "";
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(f);
  }
  const count = m.files.filter((f) => f.downloaded).length;
  return [
    el("div", { class: "toolbar" }, toggle(`Only downloaded (${count})`, "onlyDownloaded")),
    locked.length ? el("details", { class: "locked-files" },
      el("summary", {}, `Locked files (${locked.length})`, el("span", { class: "muted" }, " · Canvas doesn't let you open these yet")),
      scrollBox("Locked files", el("table", { class: "files" }, el("tbody", {}, locked.map((f) => fileRow(f, true)))))) : null,
    shown.length ? null : el("p", { class: "empty" }, "No downloaded files in this course yet."),
    shown.length && !files.length ? el("p", { class: "empty" }, "Every file here is locked for now.") : null,
    [...byFolder].map(([folder, list]) => el("section", {},
      el("h2", {}, folder || "Top folder", el("span", { class: "muted" }, ` (${list.length})`)),
      scrollBox(`Files in ${folder || "the top folder"}`, el("table", { class: "files" }, el("tbody", {}, list.map((f) => fileRow(f, false))))))),
  ];
}

function quizLink(q) {
  return q.assignment_id && state.tasks.some((t) => t.id === q.assignment_id) ? `#/task/${q.assignment_id}` : `#/quiz/${q.id}`;
}

function bestResult(q) {
  const scores = q.results.map((r) => r.kept_score ?? r.score).filter((x) => x !== null && x !== undefined);
  if (!scores.length) return null;
  return `${num(Math.max(...scores))}${q.points ? ` / ${num(q.points)}` : ""}`;
}

function quizFacts(q) {
  return [
    el("span", {}, QUIZ_TYPE_TEXT[q.quiz_type] || "Quiz"),
    q.question_count ? el("span", {}, `${q.question_count} question${q.question_count > 1 ? "s" : ""}`) : null,
    q.time_limit ? el("span", {}, `${q.time_limit} min`) : null,
    q.allowed_attempts === -1 ? el("span", {}, "unlimited attempts")
      : q.allowed_attempts > 0 ? el("span", {}, `${q.allowed_attempts} attempt${q.allowed_attempts > 1 ? "s" : ""}`) : null,
    q.due_at ? el("span", {}, `due ${fmtDate(q.due_at)}`) : null,
    q.locked ? el("span", {}, "locked") : null,
  ];
}

function renderQuizzesTab(m) {
  if (!m.quizzes.length) return el("p", { class: "empty" }, "No quizzes in this course.");
  return el("div", {}, m.quizzes.map((q) => el("div", { class: "task" },
    el("div", {},
      el("div", { class: "name" }, el("a", { href: quizLink(q) }, q.title)),
      el("div", { class: "meta" }, quizFacts(q))),
    el("div", { class: "right" }, bestResult(q) ? el("div", {}, bestResult(q))
      : q.results.length ? el("div", { class: "muted" }, "done") : el("div", { class: "muted" }, "not tried")))));
}

function quizResults(q) {
  if (!q.results.length) return el("p", { class: "empty" }, "You haven't taken this quiz (as of the last sync).");
  const review = el("div", { class: "quiz-review-slot" });
  const finished = (r) => r.attempt && (r.workflow_state === "complete" || r.workflow_state === "pending_review");
  const table = el("table", { class: "grades-table" },
    el("thead", {}, el("tr", {}, el("th", {}, "Attempt"), el("th", {}, "Finished"), el("th", { class: "num" }, "Score"),
      el("th", {}, el("span", { class: "visually-hidden" }, "Answers")))),
    el("tbody", {}, q.results.map((r) => el("tr", {},
      el("td", {}, r.attempt ?? "–"),
      el("td", { class: "muted" }, r.finished_at ? fmtDate(r.finished_at) : r.workflow_state === "untaken" ? "not finished" : "–"),
      el("td", { class: "num" }, r.score !== null && r.score !== undefined
        ? `${num(r.score)}${q.points ? ` / ${num(q.points)}` : ""}` : "–"),
      el("td", {}, finished(r) ? button("See answers", () => renderReview(q, r.attempt, review)) : null)))));
  return el("div", {}, scrollBox("Your results", table), review);
}

async function renderQuiz(id) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let q;
  try { q = await api(`/api/quiz?id=${id}`); } catch (e) { fill(main(), el("p", { class: "error" }, e.message)); return; }
  if (location.hash !== `#/quiz/${id}`) return;
  renderCourses(q.course_id);
  fill(main(),
    el("div", { class: "crumbs" }, el("a", { href: `#/course/${q.course_id}/quizzes` }, q.course_name)),
    el("h1", {}, q.title),
    el("div", { class: "facts" }, quizFacts(q), q.points ? el("span", {}, `${num(q.points)} points`) : null),
    el("div", { class: "toolbar" }, outLink(q.html_url, "Open in Canvas"),
       q.task_id ? el("a", { href: `#/task/${q.task_id}` }, "Open as a task") : null),
    el("section", {}, el("h2", {}, "Your results"), quizResults(q)),
    quizTakeSection(q),
    el("section", {}, el("h2", {}, "Instructions"), contentFrame(q.description, "This quiz has no instructions.")));
}

function renderDiscussionsTab(m) {
  if (!m.discussions.length) return el("p", { class: "empty" }, "No discussions in this course.");
  return el("div", {}, m.discussions.map((d) => el("div", { class: "task" },
    el("div", {},
      el("div", { class: "name" }, el("a", { href: `#/discussion/${d.id}` }, d.title)),
      el("div", { class: "meta" },
        d.pinned ? el("span", {}, "pinned") : null,
        d.author ? el("span", {}, d.author) : null,
        el("span", {}, `${d.reply_count} repl${d.reply_count === 1 ? "y" : "ies"}`),
        d.last_reply_at ? el("span", {}, `last ${fmtDay(d.last_reply_at)}`) : d.posted_at ? el("span", {}, fmtDay(d.posted_at)) : null,
        d.assignment_id ? el("span", {}, "graded") : null)),
    el("div", { class: "right" }, d.unread_count ? el("span", { class: "badge" }, `${d.unread_count} unread`) : null))));
}

async function renderDiscussion(id) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let d;
  try { d = await api(`/api/discussion?id=${id}`); } catch (e) { fill(main(), el("p", { class: "error" }, e.message)); return; }
  if (location.hash !== `#/discussion/${id}`) return;
  renderCourses(d.course_id);
  fill(main(),
    el("div", { class: "crumbs" }, el("a", { href: `#/course/${d.course_id}/discussions` }, d.course_name)),
    el("h1", {}, d.title),
    el("div", { class: "facts" },
      d.author ? el("span", {}, d.author) : null,
      d.posted_at ? el("span", {}, fmtDate(d.posted_at)) : null,
      el("span", {}, `${d.reply_count} repl${d.reply_count === 1 ? "y" : "ies"}`)),
    el("div", { class: "toolbar" }, outLink(d.html_url, "Reply in Canvas"),
       d.task_id ? el("a", { href: `#/task/${d.task_id}` }, "Open as a task") : null),
    contentFrame(d.message, "No prompt."),
    el("section", {}, el("h2", {}, "Replies"),
      d.thread_hidden ? el("p", { class: "note" }, "Canvas shows the replies only after you've posted yourself. Reply in Canvas, then sync.")
        : contentFrame(d.thread, "No replies yet.")));
}

function groupCard(g, courseId) {
  const size = `${g.members_count}${g.max_membership ? ` of ${g.max_membership}` : ""} member${g.members_count === 1 ? "" : "s"}`;
  const change = async (act) => {
    const verb = act === "join" ? "Join" : "Leave";
    if (!await ask(`${verb} “${g.name}” in Canvas?\n\nThis changes your group membership in Canvas itself, and the teachers and the group can see it.`, { ok: verb })) return;
    await post("/api/group", { group_id: g.id, action: act, confirm: true });
    delete state.material[courseId];
    route();
  };
  return el("div", { class: "task" },
    el("div", {},
      el("div", { class: "name" }, g.name, g.mine ? el("span", { class: "badge s-graded" }, "your group") : null),
      el("div", { class: "meta" }, el("span", {}, size),
        g.join_level === "invitation_only" && !g.mine ? el("span", {}, "teachers choose the members") : null),
      g.mine && g.members.length ? el("div", { class: "members muted" }, g.members.join(", ")) : null),
    el("div", { class: "right" },
      g.mine && g.join_level !== "invitation_only" ? action("Leave…", () => change("leave")) : null,
      g.joinable ? action("Join…", () => change("join"), "primary") : null));
}

function renderGroupsTab(m, course) {
  if (!m.groups.length) return el("p", { class: "empty" }, "No groups in this course.");
  const mine = m.groups.filter((g) => g.mine);
  const others = m.groups.filter((g) => !g.mine);
  return el("div", {},
    el("p", { class: "muted" }, "Joining and leaving groups is the only thing the app changes in Canvas. It asks you first."),
    mine.length ? el("section", {}, el("h2", {}, "Your groups"), mine.map((g) => groupCard(g, course.id))) : null,
    others.length ? el("section", {}, el("h2", {}, mine.length ? "Other groups" : "Groups"), others.map((g) => groupCard(g, course.id))) : null);
}

async function renderPeopleTab(id) {
  const want = location.hash;
  const r = await api(`/api/people?course_id=${id}`);
  if (location.hash !== want) return;
  const box = el("div", {});
  const fetchButton = action(r.fetched_at ? "Fetch again" : "Fetch the people list", async () => {
    await post("/api/people/fetch", { course_id: id });
    if (location.hash === want) renderPeopleTab(id);
  }, r.fetched_at ? null : "primary");
  const filter = el("input", { type: "search", class: "people-filter", placeholder: "Filter by name or role",
                               "aria-label": "Filter people" });
  const order = { Teacher: 0, TA: 1, "Course designer": 2 };
  const people = [...r.people].sort((a, b) => Math.min(...a.roles.map((x) => order[x] ?? 9)) - Math.min(...b.roles.map((x) => order[x] ?? 9)));
  const list = el("ul", { class: "people" });
  const show = () => {
    const q = filter.value.trim().toLowerCase();
    const hits = people.filter((p) => !q || p.name.toLowerCase().includes(q) || p.roles.join(" ").toLowerCase().includes(q));
    fill(list, hits.slice(0, 500).map((p) => el("li", {}, el("span", {}, p.name),
      el("span", { class: "muted" }, p.roles.filter((x) => x !== "Student").join(", ")))),
      hits.length > 500 ? el("li", { class: "muted" }, `… and ${hits.length - 500} more: filter to narrow it down`) : null);
  };
  filter.addEventListener("input", show);
  show();
  fill(box,
    r.fetched_at
      ? el("p", { class: "muted" }, `${r.people.length} people, fetched ${relativeTime(r.fetched_at)}. `, fetchButton)
      : el("p", {}, "The people list isn't fetched with every sync, because long lists take a while (up to half a minute). ", fetchButton),
    r.people.length ? filter : null, r.people.length ? list : null);
  const old = main().querySelector(".people-box");
  if (old) old.replaceWith(el("div", { class: "people-box" }, box));
  else { main().lastChild?.remove(); main().append(el("div", { class: "people-box" }, box)); }
}

function renderNewsTab(m) {
  if (!m.announcements.length) return el("p", { class: "empty" }, "No announcements in this course.");
  return m.announcements.map((a) => announcementCard(a, false));
}

async function courseMaterial(id) {
  if (!state.material[id]) state.material[id] = await api(`/api/material?course_id=${id}`);
  return state.material[id];
}

function courseTabs(id, tab) {
  const m = state.material[id];
  const shown = TABS.filter(([key]) => key === tab || !OPTIONAL_TABS[key] || (m && OPTIONAL_TABS[key](m)));
  return el("div", { class: "tabs" }, shown.map(([key, label]) =>
    el("a", { href: `#/course/${id}/${key}`, class: key === tab ? "active" : null }, label)));
}

async function renderCourse(id, tab) {
  const course = state.courses.find((c) => c.id === id);
  if (!course) {
    fill(main(), el("p", { class: "empty" }, "Course not found."));
    return;
  }
  const hidden = hiddenCourse(id);
  const head = [
    el("h1", {}, course.name),
    course.nickname ? el("p", { class: "muted canvas-name" }, `In Canvas: ${course.canvas_name}`) : null,
    el("div", { class: "toolbar muted" },
      course.term ? el("span", {}, course.term) : null,
      outLink(course.html_url, "Open in Canvas"),
      button("Rename…", () => renameCourse(course)),
      button(hidden ? "Show this course again" : "Hide this course", () => setHidden("course", id, !hidden)),
      course.synced_at ? el("span", { title: new Date(course.synced_at * 1000).toLocaleString() },
                            `Synced ${relativeTime(course.synced_at)}`) : el("span", {}, "Not synced yet"),
      course.error ? el("span", { class: "error" }, `Last sync failed: ${course.error}`) : null),
    aiCourseControl(id),
    courseTabs(id, tab),
  ];
  if (tab === "tasks") {
    fill(main(), head, renderTasksTab(state.tasks.filter((t) => t.course_id === id)));
    if (!state.material[id]) { // learn which optional tabs this course has, then show them
      const want = location.hash;
      courseMaterial(id).then(() => {
        if (location.hash === want) main().querySelector(".tabs")?.replaceWith(courseTabs(id, tab));
      }).catch(() => {});
    }
    return;
  }
  if (tab === "people") {
    await courseMaterial(id).catch(() => {});
    fill(main(), head.slice(0, -1), courseTabs(id, tab), el("p", { class: "muted" }, "Loading…"));
    renderPeopleTab(id);
    return;
  }
  if (tab === "syllabus") {
    fill(main(), head, el("p", { class: "muted" }, "Loading…"));
    const want = location.hash;
    const r = await api(`/api/syllabus?course_id=${id}`);
    if (location.hash !== want) return;
    await courseMaterial(id).catch(() => {});
    fill(main(), head.slice(0, -1), courseTabs(id, tab), contentFrame(r.html, "This course has no syllabus in Canvas."));
    return;
  }
  const want = location.hash;
  if (!state.material[id]) fill(main(), head, el("p", { class: "muted" }, "Loading…"));
  let m;
  try {
    m = await courseMaterial(id);
  } catch (e) {
    fill(main(), head, el("p", { class: "error" }, `Could not load: ${e.message}`));
    return;
  }
  if (location.hash !== want) return; // the user moved on meanwhile
  const notes = (course.notes || []).filter((n) => (tab === "files" && n.includes("Files")) ||
                                                   (tab === "pages" && n.includes("Pages")));
  const body = { modules: renderModulesTab, pages: renderPagesTab, files: renderFilesTab, news: renderNewsTab,
                 quizzes: renderQuizzesTab, discussions: renderDiscussionsTab, groups: renderGroupsTab }[tab](m, course);
  fill(main(), head.slice(0, -1), courseTabs(id, tab), notes.map((n) => el("p", { class: "note" }, n)), body);
}

async function renderPage(courseId, url) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let p;
  try {
    p = await api(`/api/page?course_id=${courseId}&url=${encodeURIComponent(url)}`);
  } catch (e) {
    fill(main(), el("p", { class: "error" }, e.message));
    return;
  }
  fill(main(),
    el("div", { class: "crumbs" }, el("a", { href: `#/course/${courseId}/pages` }, p.course_name)),
    el("h1", {}, p.title),
    el("div", { class: "toolbar muted" },
      p.updated_at ? el("span", {}, `Updated ${fmtDay(p.updated_at)}`) : null,
      outLink(p.html_url, "Open in Canvas")),
    p.locked ? el("p", { class: "note" }, "This page is locked in Canvas.") : null,
    p.fetched ? contentFrame(p.html, "This page is empty.") : el("p", { class: "empty" }, "This page's text isn't synced yet. Press Sync."));
}

// ---------- AI work on one course (ai_files.py) ----------
// Shown only when an AI provider is set up. The AI works only on courses the user turns it on for, and only
// when they press "Find where files belong". Before the first run the exact text to be sent is shown.
function aiCourseControl(courseId) {
  const box = el("div", { class: "ai-course" });
  const refresh = () => api(`/api/ai/course?id=${courseId}`).then(show).catch(() => {});
  const show = (s) => {
    if (!s.ready) { box.replaceChildren(); return; }
    if (!s.opted_in) {
      fill(box, action("Let AI work on this course", async () => show(await post("/api/ai/course", { course_id: courseId, on: true }))),
        el("span", { class: "muted" }, " It can then look for files that belong to tasks but were put somewhere else. Nothing is sent until you ask."));
      return;
    }
    if (s.running) {  // the AI is at work (maybe started before you came to this page): show how far, ask again in a second
      const { done, total, seconds, label } = s.running;
      const bar = el("progress", { max: total, "aria-label": "How far the AI has got" });
      if (total > 1) bar.value = done;  // one part: the bar just moves until the answer comes
      fill(box, el("div", { class: "ai-progress" }, bar,
        el("span", { class: "muted", role: "status" },
          `${label || `Asking the AI${total > 1 ? `: part ${Math.min(done + 1, total)} of ${total}` : ""}`} · ${seconds} s`)));
      setTimeout(() => { if (box.isConnected) refresh(); }, 1000);
      return;
    }
    const last = s.last_run;
    fill(box,
      el("span", {}, "AI works on this course. "),
      last ? el("span", { class: "muted" }, `${s.links} file${s.links === 1 ? "" : "s"} connected to tasks, by ${last.model} ${relativeTime(last.at)}. `)
           : el("span", { class: "muted" }, "Not run yet. "),
      action(last ? "Look again" : "Find where files belong", () => aiCourseRun(courseId, show, refresh, box, !!(last && last.more), !!last)),
      action("Stop", async () => show(await post("/api/ai/course", { course_id: courseId, on: false })), "link"),
      aiObligationLine(courseId),  // obligation.js
      aiReadFilesLine(courseId, s, show));
  };
  refresh();
  return box;
}

// The second opt-in: let the AI read the text of files you downloaded from this course (off until you say so).
function aiReadFilesLine(courseId, s, show) {
  const set = async (on) => {
    if (on && !await ask("Let the AI read the files you've downloaded from this course?\n\n" +
        "When you press “Find where files belong” here, or “Rank with AI” on one of this course's tasks, the app will " +
        "also send the start of the text of each file you've downloaded from this course (PDF, Word, PowerPoint, " +
        "Excel, text and code files, and the list of what's in zip files) to the AI service you set up.\n\n" +
        "Files you haven't downloaded are never read, and nothing is downloaded for this. Course files can contain " +
        "things you'd rather not share. You can turn this off at any time.\n\n" +
        "Before the next run you'll see exactly what will be sent.", { ok: "Let it read them" })) return;
    show(await post("/api/ai/course/read-files", { course_id: courseId, on, confirm: on }));
  };
  return el("p", { class: "small ai-read-files" }, s.reads_files
    ? [el("span", {}, "The AI also reads the text of files you've downloaded from this course. "),
       action("Stop reading files", () => set(false), "link")]
    : [el("span", { class: "muted" }, "The AI sees file names only. "),
       action("Let it read files you've downloaded…", () => set(true), "link"),
       el("span", { class: "muted" }, " It finds more that way, for example when the instructions say which files you need.")]);
}

async function aiCourseRun(courseId, show, refresh, box, more, fresh) {
  const send = (extra) => {
    const run = fetch("/api/ai/course/run", { method: "POST", headers: { "X-Canvas-App": "1", "Content-Type": "application/json" },
                                             body: JSON.stringify({ course_id: courseId, more, fresh, ...extra }) });
    setTimeout(refresh, 400);  // the progress bar takes over while the AI works
    return run.then(async (resp) => ({ resp, body: await resp.json().catch(() => ({})) }));
  };
  const failed = async (message) => {
    await refresh();
    box.append(el("p", { class: "error" }, message));
  };
  let { resp, body } = await send({});
  if (body.needs_agreement) {
    const choice = await aiPreviewDialog(courseId, more);
    if (!choice) return;
    more = choice.more;
    ({ resp, body } = await send({ more: choice.more, agree: true }));
  }
  if (!resp.ok) { await failed(body.error || `HTTP ${resp.status}`); return; }
  show(body);
}

// Shows exactly what will be sent; resolves to { more } when the user agrees, or null.
// opts (for other AI runs on a course): { url: preview address, send: button text } — then without the checkbox.
function aiPreviewDialog(courseId, more, opts = {}) {
  return new Promise((resolve) => {
    const note = el("p", {});
    const text = el("pre", { class: "ai-preview-text", tabindex: "0" }, "Loading…");
    const load = async () => {
      try {
        const p = await api(opts.url || `/api/ai/course/preview?id=${courseId}&more=${box.checked ? 1 : 0}`);
        note.textContent = p.note;
        text.textContent = [`Instructions to the AI:\n${p.system}`,
          ...p.prompts.map((t, i) => (p.prompts.length > 1 ? `Question ${i + 1} of ${p.prompts.length}:\n` : "Question:\n") + t)].join("\n\n");
      } catch (e) {
        text.textContent = e.message;
      }
    };
    const box = el("input", { type: "checkbox", checked: more, onchange: load });
    const dlg = el("dialog", { class: "ai-preview", "aria-label": "What will be sent to the AI" },
      el("h2", {}, "What will be sent to the AI"),
      note,
      opts.url ? null : el("label", {}, box, " Also send the first lines of each task's description (helps the AI, but sends more)"),
      text,
      el("div", { class: "toolbar" },
        button(opts.send || "Send and find where files belong", () => { dlg.close(); resolve({ more: box.checked }); }),
        button("Cancel", () => { dlg.close(); resolve(null); }, "link")));
    dlg.addEventListener("cancel", () => resolve(null));
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    load();
  });
}

// Your own name for a course, only in the app (Canvas keeps its name; syncing doesn't undo yours).
function renameCourse(course) {
  const dialog = el("dialog", { class: "rename-dialog", "aria-labelledby": "rename-title" });
  const input = el("input", { type: "text", id: "rename-name", maxlength: 80, value: course.nickname || course.name,
                              autocomplete: "off" });
  const msg = el("p", { class: "error", role: "alert" });
  const save = async (name) => {
    try {
      await post("/api/rename", { course_id: course.id, name });
    } catch (e) { msg.textContent = e.message; return; }
    dialog.close();
    await load();  // the new name everywhere: menu, task lists, search
  };
  const form = el("form", { method: "dialog" },
    el("h2", { id: "rename-title" }, "Rename this course"),
    el("p", { class: "muted" }, "The new name is only used in this app. Canvas, your teachers and classmates still see the course's own name."),
    el("label", { for: "rename-name" }, "Name"), input,
    el("p", { class: "muted small" }, `Canvas calls it: ${course.canvas_name || course.name}`),
    msg,
    el("div", { class: "toolbar" },
      el("button", { type: "submit", class: "primary" }, "Save"),
      course.nickname ? button("Use Canvas's name", () => save("")) : null,
      button("Cancel", () => dialog.close())));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) { msg.textContent = "Type a name, or press “Use Canvas's name”."; return; }
    save(name === (course.canvas_name || course.name) ? "" : name);
  });
  dialog.append(form);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  input.select();
}
