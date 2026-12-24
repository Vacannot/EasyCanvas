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
  return row({ title: a.title, cls: "announcement",
    meta: [
      withCourse ? el("span", {}, a.course_code || a.course_name) : null,
      el("span", { title: a.posted_at || "" }, a.posted_at ? `${fmtDate(a.posted_at)} (${relative(a.posted_at)})` : ""),
      a.author ? el("span", {}, a.author) : null,
      outLink(a.html_url, "Canvas")],
    body: [a.excerpt ? el("div", { class: "excerpt" }, a.excerpt) : null,
           button("Read all", toggleFull, "link"), full] });
}

function itemLink(it, courseId) {
  if (it.type === "File" && it.content_id) return el("a", { href: `#/file/${it.content_id}` }, it.title);
  if (it.type === "Page" && it.page_url) return el("a", { href: pageUrl(courseId, it.page_url) }, it.title);
  const task = taskFor(it);
  if (task) return el("a", { href: `#/task/${task.id}` }, it.title);
  return outLink(it.type === "ExternalUrl" ? it.external_url : it.html_url, it.title);
}

function renderModulesTab(m, course) {
  if (!m.modules.length) return empty("No modules in this course.");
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
  if (!m.pages.length) return empty("No pages in this course.");
  return rows(m.pages.map((p) => row({ title: p.title, href: pageUrl(course.id, p.url),
    meta: [p.front_page ? el("span", {}, "front page") : null,
           p.updated_at ? el("span", {}, `updated ${fmtDay(p.updated_at)}`) : null,
           p.locked ? el("span", {}, "locked") : null] })));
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
  if (!m.files.length) return empty("No files in this course.");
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
    locked.length ? disclosure([`Locked files (${locked.length})`, el("span", { class: "muted" }, " Canvas doesn't let you open these yet")],
      { key: `locked:${course.id}`, cls: "locked-files" }, dataTable("Locked files", null, locked.map((f) => fileRow(f, true)), "files")) : null,
    shown.length ? null : empty("No downloaded files in this course yet."),
    shown.length && !files.length ? empty("Every file here is locked for now.") : null,
    [...byFolder].map(([folder, list]) => section([folder || "Top folder", el("span", { class: "muted" }, ` (${list.length})`)],
      dataTable(`Files in ${folder || "the top folder"}`, null, list.map((f) => fileRow(f, false)), "files"))),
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
  if (!m.quizzes.length) return empty("No quizzes in this course.");
  return rows(m.quizzes.map((q) => row({ title: q.title, href: quizLink(q), meta: quizFacts(q),
    right: bestResult(q) || el("span", { class: "muted" }, q.results.length ? "done" : "not tried") })));
}

function quizResults(q) {
  if (!q.results.length) return el("p", { class: "empty" }, "You haven't taken this quiz (as of the last sync).");
  const review = el("div", { class: "quiz-review-slot" });
  const finished = (r) => r.attempt && (r.workflow_state === "complete" || r.workflow_state === "pending_review");
  const table = dataTable("Your results", ["Attempt", "Finished", ["Score", "num"], el("span", { class: "visually-hidden" }, "Answers")],
    q.results.map((r) => el("tr", {},
      el("td", {}, r.attempt ?? "–"),
      el("td", { class: "muted" }, r.finished_at ? fmtDate(r.finished_at) : r.workflow_state === "untaken" ? "not finished" : "–"),
      el("td", { class: "num" }, r.score !== null && r.score !== undefined
        ? `${num(r.score)}${q.points ? ` / ${num(q.points)}` : ""}` : "–"),
      el("td", {}, finished(r) ? button("See answers", () => renderReview(q, r.attempt, review)) : null))));
  return el("div", {}, table, review);
}

async function renderQuiz(id) {
  fill(main(), loading());
  let q;
  try { q = await api(`/api/quiz?id=${id}`); } catch (e) { fill(main(), failed(e.message)); return; }
  if (location.hash !== `#/quiz/${id}`) return;
  renderCourses(q.course_id);
  fill(main(),
    viewHead({
      crumb: { href: `#/course/${q.course_id}/quizzes`, text: q.course_name },
      title: q.title,
      facts: [quizFacts(q), q.points ? el("span", {}, `${num(q.points)} points`) : null],
      actions: [outLink(q.html_url, "Open in Canvas"), q.task_id ? el("a", { href: `#/task/${q.task_id}` }, "Open as a task") : null],
    }),
    section("Your results", quizResults(q)),
    quizTakeSection(q),
    section("Instructions", contentFrame(q.description, "This quiz has no instructions.")));
}

function renderDiscussionsTab(m) {
  if (!m.discussions.length) return empty("No discussions in this course.");
  return rows(m.discussions.map((d) => row({ title: d.title, href: `#/discussion/${d.id}`,
    meta: [
      d.pinned ? el("span", {}, "pinned") : null,
      d.author ? el("span", {}, d.author) : null,
      el("span", {}, plural(d.reply_count, "reply", "replies")),
      d.last_reply_at ? el("span", {}, `last ${fmtDay(d.last_reply_at)}`) : d.posted_at ? el("span", {}, fmtDay(d.posted_at)) : null,
      d.assignment_id ? el("span", {}, "graded") : null],
    right: d.unread_count ? el("span", { class: "badge s-todo" }, `${d.unread_count} unread`) : null })));
}

async function renderDiscussion(id) {
  fill(main(), loading());
  let d;
  try { d = await api(`/api/discussion?id=${id}`); } catch (e) { fill(main(), failed(e.message)); return; }
  if (location.hash !== `#/discussion/${id}`) return;
  renderCourses(d.course_id);
  fill(main(),
    viewHead({
      crumb: { href: `#/course/${d.course_id}/discussions`, text: d.course_name },
      title: d.title,
      facts: [d.author ? el("span", {}, d.author) : null, d.posted_at ? el("span", {}, fmtDate(d.posted_at)) : null,
              el("span", {}, plural(d.reply_count, "reply", "replies"))],
      actions: [outLink(d.html_url, "Reply in Canvas"), d.task_id ? el("a", { href: `#/task/${d.task_id}` }, "Open as a task") : null],
    }),
    contentFrame(d.message, "No prompt."),
    section("Replies",
      d.thread_hidden ? el("p", { class: "note" }, "Canvas shows the replies only after you've posted yourself. Reply in Canvas, then sync.")
        : contentFrame(d.thread, "No replies yet.")));
}

function groupCard(g, courseId) {
  const size = `${g.members_count}${g.max_membership ? ` of ${g.max_membership}` : ""} member${g.members_count === 1 ? "" : "s"}`;
  const change = async (act) => {
    const verb = act === "join" ? "Join" : "Leave";
    if (!await ask(`${verb} “${g.name}” in Canvas as ${state.status.account}?\n\nThis changes your group membership in Canvas itself, and the teachers and the group can see it.`, { ok: verb })) return;
    await post("/api/group", { group_id: g.id, action: act, confirm: true });
    delete state.material[courseId];
    route();
  };
  return row({ title: g.name, badge: g.mine ? el("span", { class: "badge s-graded" }, "your group") : null,
    meta: [el("span", {}, size), g.join_level === "invitation_only" && !g.mine ? el("span", {}, "teachers choose the members") : null],
    body: g.mine && g.members.length ? el("div", { class: "members muted" }, g.members.join(", ")) : null,
    right: [g.mine && g.join_level !== "invitation_only" ? action("Leave…", () => change("leave")) : null,
            g.joinable ? action("Join…", () => change("join"), "primary") : null] });
}

function renderGroupsTab(m, course) {
  if (!m.groups.length) return empty("No groups in this course.");
  const mine = m.groups.filter((g) => g.mine);
  const others = m.groups.filter((g) => !g.mine);
  return el("div", {},
    el("p", { class: "muted" }, "Joining or leaving a group changes it in Canvas itself. The app asks you first."),
    mine.length ? section("Your groups", rows(mine.map((g) => groupCard(g, course.id)))) : null,
    others.length ? section(mine.length ? "Other groups" : "Groups", rows(others.map((g) => groupCard(g, course.id)))) : null);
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
  fill(main().querySelector(".course-body"), box);
}

function renderNewsTab(m) {
  if (!m.announcements.length) return empty("No announcements in this course.");
  return rows(m.announcements.map((a) => announcementCard(a, false)));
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

// A course: its top and tabs stay the same on every tab; only .course-body changes.
async function renderCourse(id, tab) {
  const course = state.courses.find((c) => c.id === id);
  if (!course) { fill(main(), empty("Course not found.")); return; }
  const hidden = hiddenCourse(id), want = location.hash;
  const body = el("div", { class: "course-body" }, loading());
  fill(main(),
    viewHead({
      title: course.name, sub: course.nickname ? `In Canvas: ${course.canvas_name}` : null,
      facts: [course.term ? el("span", {}, course.term) : null,
        course.synced_at ? el("span", { title: new Date(course.synced_at * 1000).toLocaleString() }, `Synced ${relativeTime(course.synced_at)}`)
          : el("span", {}, "Not synced yet"),
        course.error ? el("span", { class: "error" }, `Last sync failed: ${course.error}`) : null],
      actions: tab === "tasks" ? [outLink(course.html_url, "Open in Canvas"),
        button("Rename…", () => renameCourse(course), "quiet"),
        button(hidden ? "Show this course again" : "Hide this course", () => setHidden("course", id, !hidden), "quiet")] : null,
    }),
    courseTabs(id, tab), body);
  const here = () => location.hash === want && body.isConnected;  // false: the user moved on meanwhile
  if (tab === "tasks") fill(body, aiCourseControl(id), overview(id));  // ai.js, home.js; the tasks are in the list beside it
  let m;
  try {
    m = await courseMaterial(id);
  } catch (e) {
    if (here() && tab !== "tasks") fill(body, failed(`Could not load: ${e.message}`));
    return;
  }
  if (!here()) return;
  main().querySelector(".tabs").replaceWith(courseTabs(id, tab));  // now it's known which tabs this course has
  if (tab === "tasks") return;
  if (tab === "people") { renderPeopleTab(id); return; }
  if (tab === "syllabus") {
    const r = await api(`/api/syllabus?course_id=${id}`).catch((e) => ({ error: e.message }));
    if (here()) fill(body, r.error ? failed(r.error) : contentFrame(r.html, "This course has no syllabus in Canvas."));
    return;
  }
  const notes = (course.notes || []).filter((n) => (tab === "files" && n.includes("Files")) ||
                                                   (tab === "pages" && n.includes("Pages")));
  const draw = { modules: renderModulesTab, pages: renderPagesTab, files: renderFilesTab, news: renderNewsTab,
                 quizzes: renderQuizzesTab, discussions: renderDiscussionsTab, groups: renderGroupsTab }[tab];
  fill(body, notes.map((n) => el("p", { class: "note" }, n)), draw(m, course));
}

// into: a panel in the document pane (docs.js), or nothing for the page's own view
async function renderPage(courseId, url, into) {
  const box = into || main(), want = location.hash;
  fill(box, loading());
  let p;
  try {
    p = await api(`/api/page?course_id=${courseId}&url=${encodeURIComponent(url)}`);
  } catch (e) {
    fill(box, failed(e.message));
    return;
  }
  if (into ? !into.isConnected : location.hash !== want) return;
  if (into) nameDoc({ type: "page", course_id: courseId, url }, p.title);
  fill(box,
    viewHead({
      crumb: into ? null : { href: `#/course/${courseId}/pages`, text: p.course_name },
      title: p.title, level: into ? "h2" : "h1",
      facts: [p.updated_at ? el("span", {}, `Updated ${fmtDay(p.updated_at)}`) : null, outLink(p.html_url, "Open in Canvas")],
    }),
    p.locked ? el("p", { class: "note" }, "This page is locked in Canvas.") : null,
    p.fetched ? contentFrame(p.html, "This page is empty.") : empty("This page's text isn't synced yet. Press Sync."));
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
