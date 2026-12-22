"use strict";
// ai.js: Everything the AI does on the page: "Rank with AI" on a task, and the AI box at the top of a course's
// Overview (find where files belong, find which tasks are required, reading downloaded files). Until an AI
// provider is set up in Settings (settings.js), a course shows only a line that links there. Nothing is sent until the
// user presses a button.

// A POST whose answer the caller reads itself (it may ask for an agreement instead of failing)
async function postRaw(path, body) {
  const resp = await fetch(path, { method: "POST", headers: { "X-Canvas-App": "1", "Content-Type": "application/json" },
                                   body: JSON.stringify(body) });
  const out = await resp.json().catch(() => ({}));
  if (!resp.ok && !out.needs_agreement) throw new Error(out.error || `HTTP ${resp.status}`);
  return out;
}

// ---------- Rank with AI, on one task ----------
// task id -> { result, busy, error }: kept while the app is open, so the AI's order is still there when you come back
const aiRanks = new Map();
const rankOf = (taskId) => aiRanks.get(taskId) || {};

async function rankTask(t, fresh) {
  if (rankOf(t.id).busy) return;
  const set = (now) => {
    aiRanks.set(t.id, now);
    if (docs.key !== `task:${t.id}`) return;  // another task is open by now
    showTaskDocs(t);  // tasks.js: the list and the tabs, in the new order
  };
  const before = rankOf(t.id).result;
  set({ result: before, busy: true });
  try {
    let r = await postRaw("/api/rank", { task_id: t.id, fresh });
    if (r.needs_agreement) {
      if (!await ask(`Rank this task's material with AI?\n\n${r.note}`, { ok: "Rank with AI" })) { set({ result: before }); return; }
      r = await postRaw("/api/rank", { task_id: t.id, fresh, agree: true });
    }
    set({ result: r });
  } catch (e) {
    set({ result: before, error: e.message });
  }
  if (docs.key === `task:${t.id}`) showDocList();  // the answer, or why there is none
}

// after "Remove" on a wrong suggestion: out of the saved ranking too, unless the app's own rules found the file as well
function forgetAiLink(taskId, fileId) {
  const m = rankOf(taskId).result?.material;
  if (!m) return;
  const mine = (c) => c.type === "file" && c.id === fileId;
  for (const list of ["main", "maybe"]) {
    m[list] = m[list].filter((c) => !mine(c) || c.reasons.length);
    m[list].filter(mine).forEach((c) => { delete c.ai_link; });
  }
}

const canRank = (t) => t.ai_ready && Boolean(t.material.main.length || t.material.maybe.length || t.material.ai?.length);

function rankButton(t) {
  const b = button(rankOf(t.id).busy ? "The AI is ranking…" : "Rank with AI", () => rankTask(t, false), "primary");
  b.disabled = Boolean(rankOf(t.id).busy);
  return b;
}

// At the top of a task's material
function rankBar(t) {
  if (!canRank(t)) return null;
  const { result, busy, error } = rankOf(t.id);
  return el("div", { class: "ai-bar" },
    result && !busy ? [
      el("p", { class: "muted", role: "status" }, `Ranked by ${result.model}${result.cached ? " (saved answer)" : ` in ${result.seconds} s`}, most useful first.`),
      el("div", { class: "toolbar" }, button("Ask again", () => rankTask(t, true)),
        button("Use the app's own order", () => { aiRanks.delete(t.id); showTaskDocs(t); }, "quiet"))]
      : [rankButton(t), el("p", { class: "muted" }, "Puts the most useful files first and says why.")],
    error ? el("p", { class: "error", role: "alert" }, error) : null);
}

// ---------- the AI box on a course ----------
const aiStatus = new Map();  // course id -> the last status, so the box is there at once when you come back

function aiCourseControl(courseId) {
  const box = el("section", { class: "ai-course" });
  let error = null, timer = null, required = null;
  const refresh = () => api(`/api/ai/course?id=${courseId}`).then(show).catch(() => {});
  const turn = async (on) => { error = null; required = null; show(await post("/api/ai/course", { course_id: courseId, on })); };
  const find = async (last) => {
    error = null;
    try {
      const r = await aiRun("/api/ai/course/run", { course_id: courseId, more: Boolean(last?.more), fresh: Boolean(last) }, refresh,
                            () => aiPreviewDialog(courseId, Boolean(last?.more)));
      if (r) { show(r); return; }
    } catch (e) {
      error = e.message;
    }
    await refresh();
  };
  const show = (s) => {
    aiStatus.set(courseId, s);
    clearTimeout(timer);
    if (!s.ready) {
      fill(box, el("p", {}, el("a", { href: "#/settings" }, "Set up AI"),
        " to find files that belong to a task and see which tasks are required. It's optional, and there are free services."));
      return;
    }
    if (!s.opted_in) {
      fill(box, el("h2", {}, "AI help for this course"),
        el("p", {}, "The AI can find files that belong to a task but were put somewhere else, and tell which tasks are required. Nothing is sent until you ask."),
        action("Let AI work on this course", () => turn(true), "primary"));
      return;
    }
    if (!required) required = aiRequiredRow(courseId);  // made once: it keeps its own state
    const last = s.last_run;
    if (s.running) timer = setTimeout(() => { if (box.isConnected) refresh(); }, 1000);
    fill(box,
      el("div", { class: "ai-head" }, el("h2", {}, "AI help for this course"), action("Stop using AI here", () => turn(false), "quiet")),
      rows([
        aiJob({
          title: "Connect files to tasks",
          status: last ? `${plural(s.links, "file")} connected, by ${last.model} ${relativeTime(last.at)}` : "Finds files that belong to a task but were put somewhere else",
          running: s.running && aiProgress(s.running), error,
          control: action(last ? "Look again" : "Find where files belong", () => find(last), last ? null : "primary"),
        }),
        required,
        aiReadFilesRow(courseId, s, show),
      ]));
  };
  if (aiStatus.has(courseId)) show(aiStatus.get(courseId));
  refresh();
  return box;
}

// One thing the AI can do: what it is, how it went, and its button (a progress bar while it works)
function aiJob({ title, status, running, error, control }) {
  return row({ title, meta: running ? null : el("span", {}, status),
               body: [running || null, error ? el("p", { class: "error", role: "alert" }, error) : null], right: running ? null : control });
}

function aiProgress({ done, total, seconds, label }) {
  const bar = el("progress", { max: total || 1, "aria-label": "How far the AI has got" });
  if (total > 1) bar.value = done;  // one part: the bar just moves until the answer comes
  return el("div", { class: "ai-progress" }, bar, el("span", { class: "muted", role: "status" },
    `${label || `Asking the AI${total > 1 ? `: part ${Math.min(done + 1, total)} of ${total}` : ""}`}, ${seconds} s`));
}

// Starts a run; asks for the agreement first if there isn't one (preview: shows what's sent, null when the user says
// no). Resolves to the new status, or null.
async function aiRun(path, body, refresh, preview) {
  const send = (extra) => {
    setTimeout(refresh, 400);  // the progress bar takes over while the AI works
    return postRaw(path, { ...body, ...extra });
  };
  let r = await send({});
  if (r.needs_agreement) {
    const choice = await preview();
    if (!choice) return null;
    r = await send({ agree: true, ...("more" in body ? { more: choice.more } : {}) });
  }
  return r;
}

// Which tasks are required, from the course's own texts (ai_obligation.py)
function aiRequiredRow(courseId) {
  const slot = el("div", {});
  let error = null, timer = null;
  const refresh = () => api(`/api/ai/obligation?id=${courseId}`).then(show).catch(() => {});
  const find = async (last) => {
    error = null;
    try {
      const r = await aiRun("/api/ai/obligation/run", { course_id: courseId, fresh: Boolean(last) }, refresh,
        () => aiPreviewDialog(courseId, false, { url: `/api/ai/obligation/preview?id=${courseId}`, send: "Send and find which tasks are required" }));
      if (r) { show(r); await load(); return; }  // the new labels in every task list
    } catch (e) {
      error = e.message;
    }
    await refresh();
  };
  const show = (s) => {
    clearTimeout(timer);
    if (s.running) timer = setTimeout(() => { if (slot.isConnected) refresh(); }, 1000);
    const last = s.last_run;
    fill(slot, aiJob({
      title: "Required or optional",
      status: last ? `${plural(last.tasks, "task")} labelled from ${last.sources.join(", ")}, by ${last.model} ${relativeTime(last.at)}`
        : "Reads the syllabus and course PM to tell which tasks are required",
      running: s.running && aiProgress({ ...s.running, total: 1, label: "Reading the syllabus and course PM" }), error,
      control: action(last ? "Read again" : "Find which tasks are required", () => find(last)),
    }));
  };
  show({});
  refresh();
  return slot;
}

// The second opt-in: let the AI read the text of files you downloaded from this course (off until you say so).
function aiReadFilesRow(courseId, s, show) {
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
  return aiJob({
    title: "Read files you've downloaded",
    status: s.reads_files ? "On: the AI also reads the text of files you've downloaded from this course"
      : "Off: the AI sees file names only. It finds more when it can read them",
    control: s.reads_files ? action("Stop reading files", () => set(false)) : action("Let it read them…", () => set(true)),
  });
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
        button(opts.send || "Send and find where files belong", () => { dlg.close(); resolve({ more: box.checked }); }, "primary"),
        button("Cancel", () => { dlg.close(); resolve(null); })));
    dlg.addEventListener("cancel", () => resolve(null));
    dlg.addEventListener("close", () => dlg.remove());
    document.body.append(dlg);
    dlg.showModal();
    load();
  });
}
