"use strict";
// tasks.js: The course list on the left, Upcoming, and the task page.

// ---------- sidebar ----------
function renderCourses(activeId) {
  const nav = document.getElementById("courses");
  const link = (c) => el("a", { href: `#/course/${c.id}`, class: c.id === activeId ? "active" : null,
                                title: c.error ? `Last sync failed: ${c.error}` : c.name },
    el("span", {}, c.name, c.error ? el("span", { class: "error" }, " ⚠") : null),
    el("span", { class: "count" }, c.open_count || ""));
  const current = state.courses.filter((c) => !c.finished && !hiddenCourse(c.id));
  const finished = state.courses.filter((c) => c.finished && !hiddenCourse(c.id));
  const hidden = state.courses.filter((c) => hiddenCourse(c.id));
  const fold = (title, list) => list.length
    ? el("details", { open: list.some((c) => c.id === activeId) }, el("summary", {}, el("h2", {}, `${title} (${list.length})`)), list.map(link))
    : null;
  fill(nav,
    el("button", { type: "button", class: "drawer-close", onclick: () => setNav(false) }, "Close"),
    el("a", { href: "#/", class: activeId === null ? "active" : null }, el("span", {}, "Upcoming"),
       el("span", { class: "count" }, currentTasks().filter((t) => OPEN.has(t.status)).length || "")),
    el("a", { href: "#/grades", class: activeId === "grades" ? "active" : null }, el("span", {}, "Grades")),
    el("h2", {}, "Courses"),
    current.length ? current.map(link) : el("p", { class: "empty" }, "No courses yet."),
    fold("Finished", finished),
    fold("Hidden", hidden),
  );
}

// ---------- tasks ----------
function taskCard(t, withCourse) {
  const overdue = OPEN.has(t.status) && t.due_at && new Date(t.due_at) < Date.now();
  let result = null;
  if (t.status === "graded") {
    result = t.score !== null && t.points ? `${num(t.score)} / ${num(t.points)}` : (t.grade ?? "");
  } else if (t.points) {
    result = `${num(t.points)} pts`;
  }
  return el("div", { class: `task${hiddenTask(t.id) ? " is-hidden" : ""}` },
    el("div", {},
      el("div", { class: "name" }, el("a", { href: `#/task/${t.id}` }, t.name)),
      el("div", { class: "meta" },
        el("span", {}, KIND_TEXT[t.kind] || t.kind),
        obligationBadge(t),  // obligation.js
        withCourse ? el("span", {}, t.course_code || t.course_name) : null,
        t.due_at ? el("span", { class: overdue ? "overdue" : null, title: t.due_at },
                      `due ${fmtDate(t.due_at)} (${relative(t.due_at)})`) : el("span", {}, "no due date"),
        t.locked ? el("span", {}, "locked") : null,
        t.late ? el("span", { class: "overdue" }, "late") : null,
        hiddenTask(t.id) ? el("span", {}, "hidden") : null)),
    el("div", { class: "right" },
      el("span", { class: `badge s-${t.status}` }, STATUS_TEXT[t.status] || t.status),
      result ? el("div", { class: "muted" }, result) : null));
}

function group(title, tasks, withCourse) {
  if (!tasks.length) return null;
  return el("section", {}, el("h2", {}, `${title} (${tasks.length})`), tasks.map((t) => taskCard(t, withCourse)));
}

function toggle(label, key) {
  return el("label", {},
    el("input", { type: "checkbox", checked: state[key], onchange: (e) => { state[key] = e.target.checked; route(); } }),
    ` ${label}`);
}

function updatedSection() {
  const files = state.updated.filter((f) => !hiddenCourse(f.course_id));
  if (!files.length) return null;
  return el("section", {}, el("h2", {}, `Updated in Canvas since you downloaded them (${files.length})`),
    el("ul", { class: "items" }, files.map((f) => el("li", {},
      el("span", { class: "kind" }, f.course_code || f.course_name),
      el("a", { href: `#/file/${f.id}` }, f.name),
      el("span", { class: "badge s-updated" }, "updated")))));
}

function renderUpcoming() {
  const now = Date.now(), week = now + 7 * 86400000;
  const all = currentTasks();
  const tasks = state.hideOptional ? all.filter((t) => !isOptional(t)) : all;
  const open = tasks.filter((t) => OPEN.has(t.status));
  const overdue = open.filter((t) => t.due_at && new Date(t.due_at) < now);
  const thisWeek = open.filter((t) => t.due_at && new Date(t.due_at) >= now && new Date(t.due_at) < week);
  const later = open.filter((t) => t.due_at && new Date(t.due_at) >= week);
  const undated = open.filter((t) => !t.due_at);
  const done = state.showDone ? tasks.filter((t) => !OPEN.has(t.status))
    .sort((a, b) => (b.due_at || "").localeCompare(a.due_at || "")) : [];
  const anns = state.announcements.filter((a) => !hiddenCourse(a.course_id));
  const sections = [
    whatsNewSection(),  // changes.js
    updatedSection(),
    group("Overdue or missing", overdue, true),
    group("Next 7 days", thisWeek, true),
    group("Later", later, true),
    group("No due date", undated, true),
    group("Done", done, true),
    anns.length ? el("section", {}, el("h2", {}, "Announcements, last 14 days"),
                     anns.map((a) => announcementCard(a, true))) : null,
  ].filter(Boolean);
  const hiddenCount = state.hidden.tasks.length;
  fill(main(),
    el("h1", {}, "Upcoming"),
    el("div", { class: "toolbar" }, toggle("Show handed in and graded", "showDone"),
       hideOptionalToggle(all),
       hiddenCount ? toggle(`Show hidden tasks (${hiddenCount})`, "showHidden") : null),
    sections.length ? sections : el("p", { class: "empty" },
      firstSync() ? "Fetching your courses from Canvas for the first time. They show up here as they arrive…"
        : state.courses.length ? "Nothing to do right now." : "No data yet: press Sync."));
}

function rubricTable(rubric, assessment) {
  if (!rubric.length) return null;
  return el("section", {}, el("h2", {}, "Rubric"),
    scrollBox("Rubric", el("table", { class: "rubric" },
      el("thead", {}, el("tr", {}, el("th", {}, "Criterion"), el("th", {}, "Ratings"), el("th", { class: "num" }, "Points"))),
      el("tbody", {}, rubric.map((c) => {
        const mine = assessment[c.id] || {};
        return el("tr", {},
          el("td", {}, el("div", { class: "name" }, c.description), c.long_description ? el("div", { class: "muted" }, c.long_description) : null,
             mine.comments ? el("div", { class: "comment" }, `Comment: ${mine.comments}`) : null),
          el("td", {}, el("div", { class: "ratings" }, c.ratings.map((r) => el("div", { class: `rating${mine.rating_id && mine.rating_id === r.id ? " chosen" : ""}`, title: r.long_description || "" },
            el("span", {}, r.description), el("span", { class: "muted" }, ` ${num(r.points ?? 0)}`))))),
          el("td", { class: "num" }, mine.points !== undefined && mine.points !== null ? `${num(mine.points)} / ${num(c.points ?? 0)}` : num(c.points ?? 0)));
      })))));
}

function yourWork(t) {
  const s = t.submission;
  const result = t.status === "graded" ? (s.score !== null && t.points ? `${num(s.score)} / ${num(t.points)}` : s.grade) : null;
  const facts = [
    el("span", { class: `badge s-${t.status}` }, STATUS_TEXT[t.status] || t.status),
    s.submitted_at ? el("span", {}, `handed in ${fmtDate(s.submitted_at)}`) : null,
    s.attempt > 1 ? el("span", {}, `attempt ${s.attempt}`) : null,
    s.late ? el("span", { class: "overdue" }, "late") : null,
    result ? el("span", { class: "result" }, `Result: ${result}`) : null,
  ];
  return el("section", {}, el("h2", {}, "Your work"),
    el("div", { class: "facts" }, facts),
    s.files.length ? el("ul", { class: "plain" }, s.files.map((f) => el("li", {}, `📎 ${f.name}`, f.size ? el("span", { class: "muted" }, ` · ${fmtSize(f.size)}`) : null))) : null,
    s.url ? el("p", {}, "Website: ", outLink(s.url, s.url)) : null,
    s.body ? contentFrame(s.body) : null,
    s.canvas_url && (s.files.length || s.comments.length) ? el("p", {}, outLink(s.canvas_url, "Open your submission in Canvas")) : null,
    s.comments.length ? el("div", { class: "comments" }, el("h3", {}, "Comments"), s.comments.map((c) => el("div", { class: "comment-card" },
      el("div", { class: "meta" }, el("b", {}, c.author || ""), ` · ${fmtDate(c.created_at)}`),
      el("div", { class: "comment-text" }, c.comment),
      c.files.length ? el("div", { class: "muted" }, c.files.map((n) => `📎 ${n}`).join("  ")) : null))) : null);
}

function materialRow(c, courseId, taskId) {
  const href = c.type === "file" ? `#/file/${c.id}` : pageUrl(courseId, c.url);
  const li = el("li", {},
    el("div", {}, el("span", { class: "kind" }, c.type === "file" ? "File" : "Page"),
      el("a", { href }, c.name),
      c.locked ? el("span", { class: "muted" }, " · locked") : null,
      c.downloaded ? el("span", { class: "muted" }, " · downloaded") : null),
    c.ai_reason ? el("div", { class: "why ai-why" }, `AI: ${c.ai_reason}`) : null,
    c.ai_link ? el("div", { class: "why ai-why ai-link" }, `Suggested by AI: ${c.ai_link} `,
      action("Remove", async () => {  // a wrong link: gone for good, also when the AI looks again
        await post("/api/ai/link/remove", { task_id: taskId, file_id: c.id });
        const drawer = li.closest("details.maybe");
        if (c.reasons.length) li.querySelector(".ai-link").remove(); else li.remove();
        if (drawer) {  // keep the drawer's count right
          const left = drawer.querySelectorAll("ul.items > li").length;
          drawer.querySelector("summary").textContent = `Maybe related (${left})`;
          if (!left) drawer.querySelector("ul.items")?.replaceWith(el("p", { class: "empty" }, "Nothing here for this task."));
        }
      }, "link")) : null,
    c.reasons.length ? el("div", { class: "why" }, c.reasons.join(" · ")) : null);
  return li;
}

function materialPanel(t, ranked) {
  const m = ranked ? ranked.material : t.material;
  const panel = el("aside", { class: "material" });
  const rerender = (r) => panel.replaceWith(materialPanel(t, r));
  const rankWithAgreement = async (fresh) => {
    const resp = await fetch("/api/rank", { method: "POST", headers: { "X-Canvas-App": "1", "Content-Type": "application/json" },
                                            body: JSON.stringify({ task_id: t.id, fresh }) });
    const body = await resp.json().catch(() => ({}));
    if (body.needs_agreement) {
      if (!await ask(`Rank this task's material with AI?\n\n${body.note}`, { ok: "Rank with AI" })) return;
      rerender(await post("/api/rank", { task_id: t.id, fresh, agree: true }));
      return;
    }
    if (!resp.ok) throw new Error(body.error || `HTTP ${resp.status}`);
    rerender(body);
  };
  let aiBar = null;
  if (ranked) {
    aiBar = el("div", { class: "ai-bar" },
      el("span", { class: "muted" }, `Ranked by ${ranked.model}${ranked.cached ? " (saved answer)" : ` in ${ranked.seconds} s`}. `),
      button("Rules' order", () => rerender(null), "link"),
      action("Ask again", () => rankWithAgreement(true), "link"));
  } else if (t.ai_ready && (t.material.main.length || t.material.maybe.length)) {
    aiBar = el("div", { class: "ai-bar" }, action("Rank with AI", () => rankWithAgreement(false)));
  }
  const anyFile = [...m.main, ...m.maybe, ...(t.material.ai || [])].some((c) => c.type === "file");
  fill(panel,
    el("h2", {}, "Material for this task"),
    aiBar,
    anyFile ? el("div", { class: "dl-all-bar" }, action("Download all material…", () => downloadAllDialog(t))) : null,
    m.main.length ? el("ul", { class: "items" }, m.main.map((c) => materialRow(c, t.course_id, t.id)))
                  : el("p", { class: "empty" }, ranked ? "The AI didn't find anything that clearly belongs to this task." : "Nothing found that clearly belongs to this task."),
    maybeDrawer(t, [...(t.material.ai || []), ...m.maybe]));
  return panel;
}

// "Maybe related": open from the start. The rules' less certain finds, and the files the AI linked to this task
// from elsewhere in the course (first, marked "Suggested by AI").
function maybeDrawer(t, list) {
  return el("details", { class: "maybe", open: "" },
    el("summary", {}, `Maybe related (${list.length})`),
    el("p", { class: "muted small" },
      "Files that might belong to this task but aren't certain. This is also where files the AI guessed belong ",
      "here show up, marked “Suggested by AI”. Check them before you rely on them, and press Remove on a wrong one."),
    list.length ? el("ul", { class: "items" }, list.map((c) => materialRow(c, t.course_id, t.id)))
                : el("p", { class: "empty" }, "Nothing here for this task."));
}

// "Download all material…": the task's files with a checkbox each (main list ticked, "Maybe related" not),
// sizes and a total; then one file per request, with progress and Stop. Locked and up-to-date files are skipped.
async function downloadAllDialog(t) {
  const info = await api(`/api/task/files?id=${t.id}`);
  const dialog = el("dialog", { class: "app-dialog dl-all-dialog", "aria-labelledby": "dl-all-title" });
  const STATE_TEXT = { locked: "locked in Canvas", have: "already downloaded", updated: "newer version in Canvas (your copy is kept)" };
  const rows = info.files.map((f) => {
    const can = f.state === "new" || f.state === "updated";
    const box = el("input", { type: "checkbox", id: `dl-all-${f.id}`, disabled: !can, checked: can && f.main });
    const status = el("span", { class: "dl-all-status muted small" }, STATE_TEXT[f.state] || "");
    const li = el("li", { class: can ? null : "dl-all-skip" },
      box, el("label", { for: `dl-all-${f.id}` }, f.name),
      f.size != null ? el("span", { class: "muted small" }, ` · ${fmtSize(f.size)}`) : null,
      f.ai ? el("span", { class: "muted small" }, " · suggested by AI") : null,
      status);
    return { f, box, status, li };
  });
  const skipped = rows.filter((r) => r.box.disabled);
  const nHave = skipped.filter((r) => r.f.state === "have").length, nLocked = skipped.length - nHave;
  const total = el("p", { class: "dl-all-total" });
  const msg = el("p", { class: "error", role: "alert" });
  const go = button("Download", () => run(), "primary");
  const close = button("Cancel", () => dialog.close());
  const chosen = () => rows.filter((r) => r.box.checked && !r.box.disabled);
  const update = () => {
    const c = chosen();
    const size = c.reduce((s, r) => s + (r.f.size || 0), 0);
    const unknown = c.some((r) => r.f.size == null);
    total.textContent = c.length ? `${c.length} file${c.length > 1 ? "s" : ""}, ${unknown ? "at least " : ""}${fmtSize(size)} in all.`
                                 : "Nothing ticked.";
    if (c.length > info.max) total.textContent += ` At most ${info.max} at a time: untick some.`;
    go.disabled = !c.length || c.length > info.max;
  };
  rows.forEach((r) => r.box.addEventListener("change", update));
  const group = (main) => rows.filter((r) => r.f.main === main).map((r) => r.li);
  const mainRows = group(true), maybeRows = group(false);
  let stop = false;
  const run = async () => {
    const todo = chosen();
    rows.forEach((r) => { r.box.disabled = true; });
    go.remove();
    msg.textContent = "";
    close.textContent = "Stop";
    close.onclick = () => { stop = true; close.disabled = true; close.textContent = "Stopping…"; };
    let ok = 0, failed = 0;
    for (const [i, r] of todo.entries()) {
      if (stop) break;
      total.textContent = `Downloading ${i + 1} of ${todo.length}: ${r.f.name}`;
      r.status.textContent = "downloading…";
      try {
        const out = await post("/api/task/download", { task_id: t.id, file_ids: [r.f.id], confirm: true });
        const res = out.results[0];
        if (res.ok) { ok++; r.status.textContent = "✓ downloaded"; }
        else if (res.skipped) r.status.textContent = `skipped (${res.skipped})`;
        else { failed++; r.status.textContent = `not downloaded: ${res.error}`; r.status.classList.add("error"); }
      } catch (e) {  // the token or the app itself: no point going on
        failed++;
        r.status.textContent = "not downloaded";
        msg.textContent = e.message;
        break;
      }
    }
    total.textContent = `${stop ? "Stopped. " : "Done. "}${ok} downloaded${failed ? `, ${failed} not downloaded` : ""}.`;
    close.disabled = false;
    close.textContent = "Close";
    close.onclick = () => dialog.close();
    close.focus();
    dialog.addEventListener("close", () => { if (ok && location.hash === `#/task/${t.id}`) renderTask(t.id); });
  };
  fill(dialog,
    el("h2", { id: "dl-all-title" }, "Download this task's material?"),
    el("p", { class: "muted" }, "The ticked files are saved on this computer, so you can open them without internet. ",
      "Files from “Maybe related” aren't ticked: tick the ones you want."),
    rows.length ? null : el("p", { class: "empty" }, "This task's material has no files."),
    mainRows.length ? [el("h3", {}, "Material for this task"), el("ul", { class: "dl-all-list" }, mainRows)] : null,
    maybeRows.length ? [el("h3", {}, "Maybe related"), el("ul", { class: "dl-all-list" }, maybeRows)] : null,
    skipped.length ? el("p", { class: "muted small" }, `Skipped: ${[nHave ? `${nHave} already downloaded` : "",
      nLocked ? `${nLocked} locked` : ""].filter(Boolean).join(", ")}.`) : null,
    total, msg,
    el("div", { class: "toolbar" }, go, close));
  update();
  dialog.addEventListener("cancel", (e) => { if (close.textContent !== "Cancel" && close.textContent !== "Close") e.preventDefault(); });
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  (go.disabled ? close : go).focus();
}

async function renderTask(id) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let t;
  try {
    t = await api(`/api/task?id=${id}`);
  } catch (e) {
    fill(main(), el("p", { class: "error" }, e.message));
    return;
  }
  if (location.hash !== `#/task/${id}`) return;
  renderCourses(t.course_id);
  const overdue = OPEN.has(t.status) && t.due_at && new Date(t.due_at) < Date.now();
  const handIn = t.hand_in.map((h) => HAND_IN_TEXT[h] || h.replace(/_/g, " ")).join(", ");
  fill(main(),
    el("div", { class: "crumbs" }, el("a", { href: `#/course/${t.course_id}` }, t.course_name)),
    el("h1", {}, t.name),
    el("div", { class: "facts" },
      el("span", {}, KIND_TEXT[t.kind] || t.kind),
      t.due_at ? el("span", { class: overdue ? "overdue" : null }, `Due ${fmtDate(t.due_at)} (${relative(t.due_at)})`) : el("span", {}, "No due date"),
      t.points ? el("span", {}, `${num(t.points)} points`) : null,
      handIn ? el("span", {}, `Hand in: ${handIn}`) : null,
      t.allowed_attempts && t.allowed_attempts > 0 ? el("span", {}, `${t.allowed_attempts} attempt${t.allowed_attempts > 1 ? "s" : ""}`) : null,
      t.unlock_at && new Date(t.unlock_at) > Date.now() ? el("span", {}, `Opens ${fmtDate(t.unlock_at)}`) : null,
      t.lock_at ? el("span", {}, `Closes ${fmtDate(t.lock_at)}`) : null),
    obligationPicker(t),  // obligation.js
    t.locked && t.lock_explanation ? el("p", { class: "note" }, t.lock_explanation) : null,
    el("div", { class: "toolbar" },
      outLink(t.html_url, "Open in Canvas"),
      button(t.hidden ? "Show this task again" : "Hide this task", () => setHidden("task", t.id, !t.hidden))),
    el("div", { class: "task-layout" },
      el("div", { class: "task-main" },
        t.quiz ? el("section", {}, el("h2", {}, "Quiz"),
          el("div", { class: "facts" }, quizFacts(t.quiz)), quizResults(t.quiz)) : null,
        t.quiz ? quizTakeSection(t.quiz) : null,
        t.discussion_view ? el("p", {}, el("a", { href: `#/discussion/${t.discussion_view}` }, "Read the discussion and its replies →")) : null,
        el("section", {}, el("h2", {}, "Description"), contentFrame(t.description, "This task has no description.")),
        rubricTable(t.rubric, t.submission.rubric),
        yourWork(t),
        handInSection(t)),  // handin.js
      materialPanel(t)));
}
