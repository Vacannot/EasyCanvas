"use strict";
// handin.js: handing in an assignment from its task page (handin.py on the app's side).
// Canvas is asked what the assignment takes only when you press "Hand in…", and again just before handing in.

const HANDIN_TYPES = { online_text_entry: "text", online_url: "url", online_upload: "files" };
const HANDIN_LABEL = { text: "Text", url: "A link", files: "Files" };

function handInSection(t) {
  if (t.kind !== "assignment" || !t.hand_in.some((h) => HANDIN_TYPES[h])) return null;
  const box = el("section", { class: "handin" });
  const again = Boolean(t.submission && t.submission.submitted_at);
  const start = () => fill(box,
    el("h2", {}, again ? "Hand in again" : "Hand in"),
    el("p", {}, action(again ? "Hand in a new version…" : "Hand in…", () => openHandIn(t, box), again ? null : "primary")));
  start();
  box.reset = start;
  return box;
}

async function openHandIn(t, box) {
  const opt = await api(`/api/handin?task_id=${t.id}`);
  if (opt.why_not) {
    fill(box, el("h2", {}, "Hand in"), el("p", { class: "note" }, opt.why_not), el("p", {}, outLink(t.html_url, "Open in Canvas")));
    return;
  }
  let kind = opt.kinds[0];
  const picked = [];  // {token, name, size}
  const msg = el("p", { class: "error", role: "alert" });
  const text = el("textarea", { rows: 10, "aria-label": "Your text", placeholder: "Write or paste your answer here." });
  const link = el("input", { type: "url", "aria-label": "Link", placeholder: "https://…", autocomplete: "off" });
  const accept = opt.extensions.length ? opt.extensions.map((e) => "." + e).join(",") : null;
  const chooser = el("input", { type: "file", multiple: true, accept, "aria-label": "Choose files" });
  const fileList = el("ul", { class: "plain handin-files" });
  const comment = el("textarea", { rows: 2, "aria-label": "Comment for the teacher (optional)", placeholder: "Comment for the teacher (optional)" });
  const fields = el("div", {});

  const drawFiles = () => fill(fileList, picked.map((p) => el("li", {},
    `📎 ${p.name} `, el("span", { class: "muted" }, fmtSize(p.size)), " ",
    button("Remove", async () => {
      picked.splice(picked.indexOf(p), 1);
      drawFiles();
      await post("/api/handin/remove", { token: p.token }).catch(() => {});
    }, "link"))));

  chooser.addEventListener("change", async () => {
    msg.textContent = "";
    for (const f of [...chooser.files]) {
      if (picked.length >= opt.max_files) { msg.textContent = `At most ${opt.max_files} files at a time.`; break; }
      const ext = f.name.includes(".") ? f.name.split(".").pop().toLowerCase() : "";
      if (opt.extensions.length && !opt.extensions.includes(ext)) {
        msg.textContent = `This assignment only takes ${opt.extensions.map((e) => "." + e).join(", ")} files: “${f.name}” can't be handed in.`;
        continue;
      }
      if (f.size > opt.max_file) { msg.textContent = `“${f.name}” is too big for the app. Hand it in on Canvas instead.`; continue; }
      const row = el("li", { class: "muted" }, `Adding ${f.name}…`);
      fileList.append(row);
      try {
        const r = await fetch(`/api/handin/file?task_id=${t.id}`, {
          method: "POST", body: f,
          headers: { "X-Canvas-App": "1", "X-File-Name": encodeURIComponent(f.name), "Content-Type": "application/octet-stream" } });
        const out = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(out.error || `HTTP ${r.status}`);
        picked.push(out);
      } catch (e) {
        msg.textContent = `“${f.name}”: ${e.message}`;
      }
      row.remove();
      drawFiles();
    }
    chooser.value = "";
  });

  const drawFields = () => fill(fields,
    kind === "text" ? text : null,
    kind === "url" ? link : null,
    kind === "files" ? [el("p", {}, chooser), accept ? el("p", { class: "muted small" }, `Allowed: ${opt.extensions.map((e) => "." + e).join(", ")}`) : null, fileList] : null);

  const kinds = opt.kinds.length > 1 ? el("div", { class: "handin-kinds", role: "radiogroup", "aria-label": "What to hand in" },
    opt.kinds.map((k) => {
      const r = el("input", { type: "radio", name: `handin-kind-${t.id}`, value: k });
      r.checked = k === kind;
      r.addEventListener("change", () => { kind = k; msg.textContent = ""; drawFields(); });
      return el("label", {}, r, ` ${HANDIN_LABEL[k]}`);
    })) : el("p", { class: "muted" }, `Hand in: ${HANDIN_LABEL[kind].toLowerCase()}`);

  const facts = [];
  if (opt.submitted_at) facts.push(`You handed in ${fmtDate(opt.submitted_at)} (attempt ${opt.attempt}). A new hand-in replaces what the teacher sees.`);
  if (opt.attempts_left !== null) facts.push(`${opt.attempts_left} attempt${opt.attempts_left === 1 ? "" : "s"} left.`);
  if (opt.late) facts.push("The due date has passed: Canvas will mark it late.");
  if (opt.group) facts.push("This is a group assignment: you hand in for your whole group.");

  const send = async () => {
    msg.textContent = "";
    const body = { task_id: t.id, kind, comment: comment.value, confirm: true };
    let what;
    if (kind === "text") {
      if (!text.value.trim()) { msg.textContent = "Write something to hand in."; return; }
      body.text = text.value;
      const words = text.value.trim().split(/\s+/).length;
      what = `your text (${words} word${words === 1 ? "" : "s"})`;
    } else if (kind === "url") {
      if (!/^https?:\/\/\S+$/i.test(link.value.trim())) { msg.textContent = "Give a full link that starts with https://"; return; }
      body.url = link.value.trim();
      what = `the link ${body.url}`;
    } else {
      if (!picked.length) { msg.textContent = "Choose at least one file."; return; }
      body.files = picked.map((p) => p.token);
      what = picked.length === 1 ? `“${picked[0].name}” (${fmtSize(picked[0].size)})`
        : `${picked.length} files:\n${picked.map((p) => `• ${p.name} (${fmtSize(p.size)})`).join("\n")}`;
    }
    const lines = [`Hand in “${t.name}” in Canvas?`, `You're handing in ${what}.`];
    const notes = [];
    if (opt.submitted_at) notes.push("It replaces your earlier hand-in as the one the teacher sees.");
    if (opt.attempts_left !== null) notes.push(`It uses one of your ${opt.attempts_left} remaining attempts.`);
    if (opt.late) notes.push("It will be marked late.");
    if (opt.group) notes.push("It counts for your whole group.");
    if (body.comment.trim()) notes.push("Your comment goes to the teacher with it.");
    if (notes.length) lines.push(notes.join(" "));
    if (!await ask(lines.join("\n\n"), { ok: "Hand in" })) return;
    const r = await post("/api/handin", body);
    fill(box, el("h2", {}, "Handed in"),
      el("p", {}, `✓ Canvas has it${r.submitted_at ? `, ${fmtDate(r.submitted_at)}` : ""}${r.attempt ? ` (attempt ${r.attempt})` : ""}.`,
        r.late ? el("span", { class: "overdue" }, " Marked late.") : null),
      r.files.length ? el("ul", { class: "plain" }, r.files.map((n) => el("li", {}, `📎 ${n}`))) : null,
      el("p", {}, outLink(t.html_url, "Check it in Canvas"), " ", action("Done", () => renderTask(t.id))));
  };

  fill(box,
    el("h2", {}, opt.submitted_at ? "Hand in a new version" : "Hand in"),
    facts.length ? el("p", { class: "muted" }, facts.join(" ")) : null,
    kinds, fields, comment, msg,
    el("div", { class: "toolbar" },
      action("Hand in…", send, "primary"),
      button("Cancel", async () => {
        for (const p of picked) await post("/api/handin/remove", { token: p.token }).catch(() => {});
        box.reset();
      })));
  drawFields();
}
