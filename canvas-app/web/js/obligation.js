// Required / optional / bonus: a badge on tasks (the rules' guess or your own choice), a way to change it on the
// task page, and "Hide optional and bonus" on Upcoming (remembered in this browser).

const OBLIGATION_TEXT = { required: "Required", optional: "Optional", bonus: "Bonus" };

try { state.hideOptional = localStorage.getItem("hideOptional") === "1"; } catch (e) { /* private window */ }

const isOptional = (t) => !!t.obligation && t.obligation.label !== "required";

function obligationBadge(t) {
  const o = t.obligation;
  if (!o) return null;
  const how = o.source === "you" ? "You set this."
    : o.source === "ai" ? `${o.reason} You can change it on the task page.`
    : `The app's guess: ${o.reason} You can change it on the task page.`;
  return el("span", { class: `oblig o-${o.label}${o.source === "rules" ? "" : " mine"}`, title: how },
    OBLIGATION_TEXT[o.label] + (o.source === "rules" ? "?" : ""));
}

function hideOptionalToggle(tasks) {
  const count = tasks.filter((t) => OPEN.has(t.status) && isOptional(t)).length;
  if (!count && !state.hideOptional) return null;
  return el("label", { title: "Tasks marked Optional or Bonus, by the app's guess or by you" },
    el("input", { type: "checkbox", checked: state.hideOptional, onchange: (e) => {
      state.hideOptional = e.target.checked;
      try { localStorage.setItem("hideOptional", e.target.checked ? "1" : "0"); } catch (err) { /* private window */ }
      route();
    } }),
    ` Hide optional and bonus (${count})`);
}

// On the task page: what it counts as, why, and a menu to set it yourself
function obligationPicker(t) {
  const o = t.obligation;
  const msg = el("span", { class: "muted", role: "status" });
  const guess = o && o.source !== "you" ? o : null;
  const select = el("select", { id: "obligation", onchange: async (e) => {
    const label = e.target.value || null;
    try {
      const r = await post("/api/obligation", { task_id: t.id, label });
      const known = state.tasks.find((x) => x.id === t.id);
      if (known) known.obligation = r.obligation;
      renderTask(t.id);
    } catch (err) { msg.textContent = err.message; }
  } },
    el("option", { value: "", selected: !o || o.source !== "you" },
       guess ? `${guess.source === "ai" ? "From the course's texts" : "App's guess"}: ${OBLIGATION_TEXT[guess.label]}`
             : "Not sure (no guess)"),
    ["required", "optional", "bonus"].map((k) => el("option", { value: k, selected: o && o.source === "you" && o.label === k },
       OBLIGATION_TEXT[k])));
  return el("div", { class: "oblig-picker" },
    el("label", { for: "obligation" }, "Counts as "), select,
    o ? el("span", { class: "muted" }, o.source === "you" ? " You set this; only used in this app." : ` ${o.reason}`) : null,
    msg);
}

// ---------- the AI reads the course's own texts (ai_obligation.py) ----------
// A line in the course page's AI box (only for courses the AI works on): "Find which tasks are required".
function aiObligationLine(courseId) {
  const line = el("p", { class: "small ai-obligation" });
  const refresh = () => api(`/api/ai/obligation?id=${courseId}`).then(show).catch(() => {});
  const show = (s) => {
    if (s.running) {
      fill(line, el("progress", { "aria-label": "The AI is reading the course's texts" }),
        el("span", { class: "muted", role: "status" }, ` Reading the syllabus and course PM… ${s.running.seconds} s`));
      setTimeout(() => { if (line.isConnected) refresh(); }, 1000);
      return;
    }
    const last = s.last_run;
    fill(line,
      last ? el("span", { class: "muted" },
        `Required / optional: ${last.tasks} task${last.tasks === 1 ? "" : "s"} labelled from ${last.sources.join(", ")}, by ${last.model} ${relativeTime(last.at)}. `)
        : el("span", { class: "muted" }, "The AI can read this course's syllabus and course PM to tell which tasks are required. "),
      action(last ? "Read again" : "Find which tasks are required", () => run(!!last)));
  };
  const run = async (fresh) => {
    const send = (extra) => {
      const r = fetch("/api/ai/obligation/run", { method: "POST", headers: { "X-Canvas-App": "1", "Content-Type": "application/json" },
                                                 body: JSON.stringify({ course_id: courseId, fresh, ...extra }) });
      setTimeout(refresh, 400);
      return r.then(async (resp) => ({ resp, body: await resp.json().catch(() => ({})) }));
    };
    let { resp, body } = await send({});
    if (body.needs_agreement) {
      const ok = await aiPreviewDialog(courseId, false, { url: `/api/ai/obligation/preview?id=${courseId}`,
                                                         send: "Send and find which tasks are required" });
      if (!ok) { refresh(); return; }
      ({ resp, body } = await send({ agree: true }));
    }
    if (!resp.ok) { await refresh(); line.append(el("span", { class: "error" }, " " + (body.error || `HTTP ${resp.status}`))); return; }
    show(body);
    await load();  // the new badges in every task list
  };
  refresh();
  return line;
}
