"use strict";
// tasks.js: The menu on the left, and the task page. (The task list is in list.js, Upcoming in home.js.)

// ---------- sidebar ----------
function renderCourses(activeId) {
  const nav = document.getElementById("courses");
  document.querySelector(".settings-link").classList.toggle("active", activeId === "settings");
  const openCount = (id) => state.tasks.filter((t) => t.course_id === id && OPEN.has(t.status) && !hiddenTask(t.id)).length;
  const link = (c) => el("a", { href: `#/course/${c.id}`, class: c.id === activeId ? "active" : null,
                                title: c.error ? `Last sync failed: ${c.error}` : c.name },
    el("span", {}, c.name, c.error ? el("span", { class: "error" }, " ⚠") : null),
    el("span", { class: "count" }, openCount(c.id) || ""));
  const current = state.courses.filter((c) => !c.finished && !hiddenCourse(c.id));
  const finished = state.courses.filter((c) => c.finished && !hiddenCourse(c.id));
  const hidden = state.courses.filter((c) => hiddenCourse(c.id));
  const fold = (title, list) => list.length
    ? disclosure(`${title} (${list.length})`, { key: `nav:${title}`, open: list.some((c) => c.id === activeId) }, list.map(link))
    : null;
  fill(nav,
    el("a", { href: "#/", class: activeId === null ? "active" : null }, el("span", {}, "Upcoming"),
       el("span", { class: "count" }, currentTasks().filter((t) => OPEN.has(t.status)).length || "")),
    el("a", { href: "#/grades", class: activeId === "grades" ? "active" : null }, el("span", {}, "Grades")),
    el("h2", {}, "Courses"),
    current.length ? current.map(link) : el("p", { class: "empty" }, "No courses yet."),
    fold("Finished", finished),
    fold("Hidden", hidden),
  );
}

// ---------- the task page ----------
function toggle(label, key) {
  return el("label", {},
    el("input", { type: "checkbox", checked: state[key], onchange: (e) => { state[key] = e.target.checked; route(); } }),
    ` ${label}`);
}

function rubricTable(rubric, assessment) {
  if (!rubric.length) return null;
  return section("Rubric", dataTable("Rubric", ["Criterion", "Ratings", ["Points", "num"]], rubric.map((c) => {
    const mine = assessment[c.id] || {};
    return el("tr", {},
      el("td", {}, el("div", { class: "name" }, c.description), c.long_description ? el("div", { class: "muted" }, c.long_description) : null,
         mine.comments ? el("div", { class: "comment" }, `Comment: ${mine.comments}`) : null),
      el("td", {}, el("div", { class: "ratings" }, c.ratings.map((r) => el("div", { class: `rating${mine.rating_id && mine.rating_id === r.id ? " chosen" : ""}`, title: r.long_description || "" },
        el("span", {}, r.description), el("span", { class: "muted" }, ` ${num(r.points ?? 0)}`))))),
      el("td", { class: "num" }, mine.points !== undefined && mine.points !== null ? `${num(mine.points)} / ${num(c.points ?? 0)}` : num(c.points ?? 0)));
  }), "rubric"));
}

function yourWork(t) {
  const s = t.submission;
  const result = t.status === "graded" ? (s.score !== null && t.points ? `${num(s.score)} / ${num(t.points)}` : s.grade) : null;
  const facts = [
    statusBadge(t.status),
    s.submitted_at ? el("span", {}, `handed in ${fmtDate(s.submitted_at)}`) : null,
    s.attempt > 1 ? el("span", {}, `attempt ${s.attempt}`) : null,
    s.late ? el("span", { class: "overdue" }, "late") : null,
    result ? el("span", { class: "result" }, `Result: ${result}`) : null,
  ];
  return section("Your work",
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

// a suggestion from the server as a document for the pane (docs.js)
function materialDoc(c, courseId) {
  return c.type === "file" ? { type: "file", id: c.id, name: c.name } : { type: "page", course_id: courseId, url: c.url, name: c.name };
}

function materialRow(c, courseId, taskId) {
  const marks = [c.type === "file" ? null : "page", c.locked ? "locked" : null, c.downloaded ? "downloaded" : null].filter(Boolean).join(", ");
  const li = el("li", {},
    el("div", { class: "material-name" }, el("a", { href: docHref(materialDoc(c, courseId)) }, c.name),
      marks ? el("span", { class: "muted small" }, marks) : null),
    c.ai_reason ? el("div", { class: "why ai-why" }, `AI: ${c.ai_reason}`) : null,
    c.ai_link ? el("div", { class: "why ai-why ai-link" }, `Suggested by AI: ${c.ai_link} `,
      action("Remove", async () => {  // a wrong link: gone for good, also when the AI looks again
        await post("/api/ai/link/remove", { task_id: taskId, file_id: c.id });
        const drawer = li.closest("details.maybe");
        if (c.reasons.length) li.querySelector(".ai-link").remove(); else li.remove();
        if (drawer) {  // keep the drawer's count right
          const left = drawer.querySelectorAll("ul.material-list > li").length;
          drawer.querySelector("summary").textContent = `Maybe related (${left})`;
          if (!left) drawer.querySelector("ul.material-list")?.replaceWith(el("p", { class: "empty" }, "Nothing here for this task."));
        }
      }, "link")) : null,
    c.reasons.length ? el("div", { class: "why" }, c.reasons.join(" · ")) : null);
  return li;
}

function materialPanel(t, ranked) {
  const m = ranked ? ranked.material : t.material;
  const panel = el("div", { class: "material" });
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
    m.main.length ? el("ul", { class: "material-list" }, m.main.map((c) => materialRow(c, t.course_id, t.id)))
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
      "These might belong to this task, but it isn't certain. The AI's guesses are here too, marked “Suggested by AI”: ",
      "press Remove on a wrong one."),
    list.length ? el("ul", { class: "material-list" }, list.map((c) => materialRow(c, t.course_id, t.id)))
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

const TASK_TABS = 6;  // more tabs than this are harder to look through than the list
// The task's documents: a tab for the best matches, and the whole list with the reasons.
function showTaskDocs(t) {
  const items = t.material.main.slice(0, TASK_TABS).map((c) => materialDoc(c, t.course_id));
  const ready = t.material.main.find((c) => c.downloaded);  // something to read right away
  setDocs(`task:${t.id}`, { items, list: el("div", { class: "material-host" }, materialPanel(t)),
                            show: ready ? materialDoc(ready, t.course_id) : null });
}

// after a download or a delete: the list and its "downloaded" marks, without touching the rest of the page
async function refreshTaskMaterial() {
  const key = docs.key, m = (key || "").match(/^task:(\d+)$/);
  if (!m) return;
  const t = await api(`/api/task?id=${m[1]}`).catch(() => null);
  if (t && docs.key === key) showTaskDocs(t);
}

async function renderTask(id) {
  if (docs.key !== `task:${id}`) fill(main(), loading());
  let t;
  try {
    t = await api(`/api/task?id=${id}`);
  } catch (e) {
    setDocs(null);
    fill(main(), failed(e.message));
    return;
  }
  if (location.hash !== `#/task/${id}`) return;
  const overdue = OPEN.has(t.status) && t.due_at && new Date(t.due_at) < Date.now();
  const handIn = t.hand_in.map((h) => HAND_IN_TEXT[h] || h.replace(/_/g, " ")).join(", ");
  fill(main(),
    viewHead({
      crumb: { href: `#/course/${t.course_id}`, text: t.course_name },
      title: t.name,
      facts: [
        t.due_at ? el("span", { class: overdue ? "overdue" : OPEN.has(t.status) ? "due" : null }, `Due ${fmtDate(t.due_at)} (${relative(t.due_at)})`) : el("span", {}, "No due date"),
        el("span", {}, KIND_TEXT[t.kind] || t.kind),
        t.points ? el("span", {}, `${num(t.points)} points`) : null,
        handIn ? el("span", {}, `Hand in: ${handIn}`) : null,
        t.allowed_attempts && t.allowed_attempts > 0 ? el("span", {}, plural(t.allowed_attempts, "attempt")) : null,
        t.unlock_at && new Date(t.unlock_at) > Date.now() ? el("span", {}, `Opens ${fmtDate(t.unlock_at)}`) : null,
        t.lock_at ? el("span", {}, `Closes ${fmtDate(t.lock_at)}`) : null],
      actions: [outLink(t.html_url, "Open in Canvas"),
        button(t.hidden ? "Show this task again" : "Hide this task", () => setHidden("task", t.id, !t.hidden), "quiet"),
        obligationPicker(t)],  // obligation.js
    }),
    t.locked && t.lock_explanation ? el("p", { class: "note" }, t.lock_explanation) : null,
    el("div", { class: "material-slot" }),  // the material goes here when there's no room for the pane
    t.quiz ? section("Quiz", el("div", { class: "facts" }, quizFacts(t.quiz)), quizResults(t.quiz)) : null,
    t.quiz ? quizTakeSection(t.quiz) : null,
    t.discussion_view ? el("p", {}, el("a", { href: `#/discussion/${t.discussion_view}` }, "Read the discussion and its replies")) : null,
    section("Description", contentFrame(t.description, "This task has no description.")),
    rubricTable(t.rubric, t.submission.rubric),
    yourWork(t),
    handInSection(t));  // handin.js
  showTaskDocs(t);
}
