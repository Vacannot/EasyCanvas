"use strict";
// settings.js: The setup screen, the Settings page and the AI settings.

// ---------- setup and settings ----------
function setupNeeded() { return state.status?.setup?.needed; }
function firstSync() { const s = state.status?.sync; return s && s.running && !s.finished_at; }

function renderSetup() {
  document.body.classList.add("setup-mode");
  const st = state.status || {};
  const setup = st.setup || {};
  const base = st.base_url || "https://canvas.chalmers.se";
  const expired = setup.needed === "expired";
  const address = el("input", { id: "setup-address", type: "url", value: base, spellcheck: "false",
                                disabled: setup.address_from_env });
  const token = el("input", { id: "setup-token", type: "password", autocomplete: "off", spellcheck: "false",
                              placeholder: "1234~AbCd…" });
  const message = el("p", { class: "setup-message", role: "status" });
  const connect = el("button", { type: "submit", class: "primary" }, "Connect");
  const settingsLink = () => `${(address.value || base).replace(/\/+$/, "")}/profile/settings`;
  const link = el("a", { href: settingsLink(), target: "_blank", rel: "noopener noreferrer" }, "Canvas settings");
  address.addEventListener("input", () => link.setAttribute("href", settingsLink()));
  const form = el("form", { class: "setup", onsubmit: async (e) => {
    e.preventDefault();
    connect.disabled = true;
    message.className = "setup-message muted";
    message.textContent = "Checking the token with Canvas…";
    try {
      const r = await post("/api/setup", { token: token.value, base_url: address.value });
      token.value = "";
      message.textContent = `Connected as ${r.name}. Fetching your courses…`;
      document.body.classList.remove("setup-mode");
      state.status = null;
      state.wasSyncing = true;
      location.hash = "#/";
      await load();
      pollSync();
    } catch (err) {
      message.className = "setup-message error";
      message.textContent = err.message;
      connect.disabled = false;
    }
  } },
    el("h1", {}, expired ? "Your Canvas token has expired" : "Connect the app to Canvas"),
    el("p", {}, expired
      ? "Canvas no longer accepts the token the app was using. Make a new one the same way as before and paste it below. Your downloads and settings are kept."
      : "The app reads your courses with an access token: a password-like key that you make in Canvas. It stays on this computer."),
    el("ol", {},
      el("li", {}, "Open ", link, " (you may need to log in)."),
      el("li", {}, "Under ", el("b", {}, "Approved integrations"), ", click ", el("b", {}, "+ New access token"), "."),
      el("li", {}, "Write “Study app” as the purpose, pick an expiry date (for example the end of the term), click ",
         el("b", {}, "Generate token"), " and copy the long code it shows."),
      el("li", {}, "Paste it here:")),
    el("label", { for: "setup-token" }, "Access token"), token,
    el("details", { class: "setup-address", open: base !== "https://canvas.chalmers.se" || null },
      el("summary", {}, "Not at Chalmers?"),
      el("label", { for: "setup-address" }, "Your school's Canvas address"), address,
      setup.address_from_env ? el("p", { class: "muted" }, "Set by CANVAS_BASE_URL.") : null),
    el("div", { class: "actions" }, connect),
    message,
    el("p", { class: "muted small" }, "The app only reads from Canvas (apart from joining and leaving groups and taking quizzes, when you ask it to). The token is saved in your user folder, never shown again, and never sent anywhere but Canvas."));
  if (setup.token_from_env) {
    fill(main(), el("div", { class: "setup" }, el("h1", {}, "Canvas didn't accept the token"),
      el("p", {}, "The token comes from the CANVAS_TOKEN environment variable. Change it there and start the app again.")));
  } else {
    fill(main(), form);
    token.focus();
  }
  fill(document.getElementById("courses"));
}

function appearance() {
  const choose = el("select", { id: "theme", onchange: (e) => {
    try { if (e.target.value === "system") localStorage.removeItem("theme"); else localStorage.setItem("theme", e.target.value); } catch (err) { /* private window */ }
    applyTheme(e.target.value);
    route(); // redraw, so Canvas content frames pick up the new look
  } }, [["system", "Same as this computer"], ["light", "Light"], ["dark", "Dark"]].map(([value, text]) =>
    el("option", { value, selected: savedTheme() === value }, text)));
  return el("section", {}, el("h2", {}, "Appearance"),
    el("p", {}, el("label", { for: "theme" }, "Look: "), choose));
}

function renderSettings() {
  const st = state.status || {};
  const forget = action("Forget my data…", async () => {
    if (!await ask("Remove your saved Canvas token and everything the app has stored on this computer (cached courses, downloaded files, pictures, hidden tasks)?\n\nNothing in Canvas is changed. This can't be undone.", { ok: "Forget my data", danger: true })) return;
    const r = await post("/api/forget", { confirm: true });
    if (r.problems.length) await tell("Some things couldn't be removed\n\n" + r.problems.join("\n"));
    state.status = await api("/api/status");
    state.courses = []; state.tasks = []; state.announcements = []; state.updated = [];
    location.hash = "#/";
    renderSetup();
  }, "danger");
  fill(main(),
    el("h1", {}, "Settings"),
    el("section", {},
      el("h2", {}, "Canvas"),
      el("p", {}, "Connected to ", outLink(st.base_url, st.base_url), "."),
      st.setup?.token_from_env ? el("p", { class: "muted" }, "The token comes from the CANVAS_TOKEN environment variable.")
        : el("p", {}, button("Use a new token", () => { state.status.setup.needed = "new"; renderSetup(); }))),
    aiSettings(),
    whatsNewSettings(),  // changes.js
    appearance(),
    el("section", {},
      el("h2", {}, "Keyboard shortcuts"),
      el("div", { class: "shortcuts" }, SHORTCUTS.flatMap(([keys, what]) =>
        [el("span", {}, keys.split(/\s+/).map((k) => el("kbd", {}, k))), el("span", {}, what)]))),
    downloadsSection(),
    el("section", {},
      el("h2", {}, "Stop the app"),
      el("p", {}, "EasyCanvas keeps running after you close this window (for example when it starts at log-in). This stops it until you open it again."),
      el("p", {}, action("Quit EasyCanvas", async () => {
        if (!await ask("Stop EasyCanvas?\n\nOpen it again from the Start menu or the desktop.", { ok: "Quit" })) return;
        await post("/api/quit", { confirm: true });
        fill(main(), el("h1", {}, "EasyCanvas has stopped"), el("p", {}, "You can close this window."));
      }))),
    el("section", {},
      el("h2", {}, "Your data"),
      el("p", {}, "Removes the saved token, the cached courses, your downloads and everything else the app stores on this computer. Nothing in Canvas is changed."),
      el("p", {}, forget)));
}

// ---------- AI settings (optional) ----------
function aiSettings() {
  const box = el("section", { class: "ai-settings" }, el("h2", {}, "AI ranking (optional)"), el("p", { class: "muted" }, "Loading…"));
  api("/api/ai").then((s) => fill(box, ...aiSettingsForm(s, box))).catch((e) => fill(box, el("p", { class: "error" }, e.message)));
  return box;
}

function aiSettingsForm(s, box) {
  const P = s.providers;
  const provider = el("select", { "aria-label": "AI provider" },
    Object.entries(P).map(([id, p]) => el("option", { value: id, selected: id === s.provider ? "" : null },
      p.label + (p.kind === "cli" && !p.installed ? " (not installed)" : ""))));
  const baseUrl = el("input", { type: "url", class: "wide", placeholder: "https://…/v1", "aria-label": "Address" });
  const models = el("datalist", { id: "ai-models" });
  const model = el("input", { type: "text", class: "wide", list: "ai-models", "aria-label": "Model", spellcheck: "false" });
  const key = el("input", { type: "password", class: "wide", autocomplete: "off", "aria-label": "Key", spellcheck: "false" });
  const fields = el("div", { class: "ai-fields" });
  const result = el("p", { class: "muted ai-result" });
  const note = el("p", { class: "muted small" });
  const freeList = el("div", { class: "ai-models" });

  const fillFields = () => {
    const id = provider.value, p = P[id];
    const same = id === s.provider;
    baseUrl.value = same && s.base_url ? s.base_url : p.base_url || "";
    model.value = same && s.model ? s.model : p.model || "";
    key.value = "";
    key.placeholder = same && s.has_key ? "A key is saved. Paste a new one to replace it." : "Paste your key";
    fill(freeList);
    note.textContent = s.note.replace(/^Ranking a task/, "With AI on, ranking a task");
    if (id === "off") { fill(fields, el("p", { class: "muted" }, "The app uses its own rules only. Nothing is sent anywhere.")); return; }
    if (p.kind === "cli") {
      model.placeholder = "Empty: the tool's default model";
      fill(fields,
        p.note ? el("p", { class: "muted" }, p.note) : null,
        p.installed ? el("p", {}, `Found “${p.tool}” on this computer.`)
                    : el("p", { class: "error" }, `“${p.tool}” isn't installed on this computer (or isn't on the PATH). Install it and sign in to it first.`),
        el("label", {}, el("span", {}, "Model"), model));
      return;
    }
    model.placeholder = "";
    fill(fields,
      p.note ? el("p", { class: "muted" }, p.note) : null,
      el("label", {}, el("span", {}, "Address"), baseUrl),
      el("label", {}, el("span", {}, "Model"), model, models),
      el("p", {}, action(id === "openrouter" ? "List the free models" : "List the models", async () => {
        const params = new URLSearchParams({ provider: id, base_url: baseUrl.value });
        const r = await api(`/api/ai/models?${params}`);
        const shown = id === "openrouter" ? r.models.filter((m) => m.free) : r.models;
        fill(models, shown.map((m) => el("option", { value: m.id })));
        fill(freeList, shown.length
          ? el("ul", { class: "plain" }, shown.slice(0, 40).map((m) => el("li", {},
              el("a", { href: "#", onclick: (ev) => { ev.preventDefault(); model.value = m.id; } }, m.id))))
          : el("p", { class: "muted" }, "No models found."));
      }, "link")),
      freeList,
      p.key === "none" ? null : el("label", {}, el("span", {}, p.key === "optional" ? "Key (if it needs one)" : "Key"), key),
      s.key_from_env ? el("p", { class: "muted" }, "The key comes from the CANVAS_AI_KEY environment variable.") : null,
      p.key_url ? el("p", { class: "muted" }, "Get a key at ", outLink(p.key_url, p.key_url),
                     id === "openrouter" ? ". A free account is enough for the free models." : ".") : null,
      same && s.has_key && !s.key_from_env ? el("p", {}, action("Forget the saved key", async () => {
        s = await post("/api/ai", { provider: id, base_url: baseUrl.value, model: model.value, forget_key: true });
        fillFields(); result.textContent = "The key was removed.";
      }, "link")) : null);
  };
  provider.addEventListener("change", fillFields);
  fillFields();

  const save = async () => {
    s = await post("/api/ai", { provider: provider.value, base_url: baseUrl.value, model: model.value, key: key.value || null });
    fillFields();
  };
  return [
    el("h2", {}, "AI ranking (optional)"),
    el("p", {}, "The app finds a task's material with its own rules. If you like, an AI can also put that material in order and say why, when you press “Rank with AI” on a task."),
    el("label", {}, el("span", {}, "Provider"), provider),
    fields,
    el("p", { class: "toolbar" },
      action("Save", async () => { await save(); result.textContent = provider.value === "off" ? "AI ranking is off." : "Saved."; }, "primary"),
      action("Save and test", async () => {
        await save();
        if (provider.value === "off") { result.textContent = "AI ranking is off."; return; }
        result.textContent = "Asking the AI a small question…";
        try {
          const r = await post("/api/ai/test", {});
          result.textContent = `It works: ${r.model} answered in ${r.seconds} s.`;
        } catch (e) { result.textContent = ""; throw e; }
      })),
    result,
    note,
  ];
}

// Settings > Downloaded files: everything you downloaded, biggest first, to delete what you no longer need.
function downloadsSection() {
  const box = el("section", { class: "downloads" }, el("h2", {}, "Downloaded files"), el("p", { class: "muted" }, "Loading…"));
  const load = async () => {
    const { files } = await api("/api/downloads");
    if (!files.length) {
      fill(box, el("h2", {}, "Downloaded files"), el("p", { class: "muted" }, "You haven't downloaded any files."));
      return;
    }
    const picked = new Set();
    const total = files.reduce((n, f) => n + (f.size || 0), 0);
    const del = button("Delete selected", async () => {
      const chosen = files.filter((f) => picked.has(f.file_id));
      const olds = chosen.reduce((n, f) => n + f.old_copies, 0);
      const what = (chosen.length === 1 ? `“${chosen[0].name}”` : `these ${chosen.length} downloaded files`) +
        (olds ? ` and the ${olds} older cop${olds > 1 ? "ies" : "y"} kept of ${chosen.length === 1 ? "it" : "them"}` : "");
      if (await deleteDownloads([...picked], what)) { state.material = {}; load(); }
    });
    del.disabled = true;
    const update = () => {
      del.disabled = !picked.size;
      const size = files.filter((f) => picked.has(f.file_id)).reduce((n, f) => n + (f.size || 0), 0);
      del.textContent = picked.size ? `Delete selected (${picked.size}, ${fmtSize(size)})…` : "Delete selected";
    };
    const all = el("input", { type: "checkbox", "aria-label": "Select all" });
    const boxes = files.map((f) => {
      const cb = el("input", { type: "checkbox", "aria-label": `Select ${f.name}` });
      cb.addEventListener("change", () => { cb.checked ? picked.add(f.file_id) : picked.delete(f.file_id); all.checked = picked.size === files.length; update(); });
      return cb;
    });
    all.addEventListener("change", () => {
      boxes.forEach((cb, i) => { cb.checked = all.checked; all.checked ? picked.add(files[i].file_id) : picked.delete(files[i].file_id); });
      update();
    });
    fill(box,
      el("h2", {}, "Downloaded files"),
      el("p", {}, `${files.length} file${files.length === 1 ? "" : "s"}, ${fmtSize(total)} in all. Deleted files go to the Recycle Bin (Trash on a Mac) and can be downloaded again.`),
      el("table", { class: "downloads-table" },
        el("thead", {}, el("tr", {}, el("th", {}, all), el("th", {}, "File"), el("th", {}, "Course"), el("th", { class: "num" }, "Size"))),
        el("tbody", {}, files.map((f, i) => el("tr", {},
          el("td", {}, boxes[i]),
          el("td", {}, el("a", { href: `#/file/${f.file_id}` }, f.name), f.old_copies ? el("span", { class: "muted small" }, ` + ${f.old_copies} older`) : null,
            f.present ? null : el("span", { class: "muted small" }, " (missing from the folder)")),
          el("td", { class: "muted" }, f.course || ""),
          el("td", { class: "num nowrap" }, f.size != null ? fmtSize(f.size) : ""))))),
      el("p", {}, del));
  };
  load().catch((e) => fill(box, el("h2", {}, "Downloaded files"), el("p", { class: "error" }, e.message)));
  return box;
}
