"use strict";
// settings.js: The setup screen, the Settings page and the AI settings.

// ---------- setup and settings ----------
function setupNeeded() { return state.status?.setup?.needed; }  // "missing", "permission" or null
function firstSync() { const s = state.status?.sync; return s && s.running && !s.finished_at; }

// Ask the browser to let the app talk to an address (another school's Canvas, an AI service). It only asks when needed.
// Must be the first thing a click does: browsers refuse the question later on.
async function allowAddress(address) {
  let u;
  try { u = new URL(address.includes("://") ? address : `https://${address}`); } catch { return; }  // the backend says what's wrong
  const ext = globalThis.browser ?? globalThis.chrome;
  const ok = await ext.permissions.request({ origins: [`${u.protocol}//${u.hostname}/*`] });
  if (!ok) throw new Error(`The app can't reach ${u.hostname} unless you allow it. Try again and choose Allow.`);
}

// What was typed as a school's address, as Canvas's own address: "canvas.kth.se/courses/12" -> "https://canvas.kth.se".
// Anything that isn't an address stays as it is: the backend says what's wrong with it.
function schoolAddress(text) {
  const typed = text.trim();
  try {
    const u = new URL(typed.includes("://") ? typed : `https://${typed}`);
    return /^https?:$/.test(u.protocol) ? u.origin : typed;
  } catch { return typed; }
}

function forgetButton() {
  return action("Forget my data…", async () => {
    if (!await ask("Remove everything the app has stored in this browser (courses, downloaded files, pictures, hidden tasks, AI settings and keys)?\n\nNothing in Canvas is changed. This can't be undone.", { ok: "Forget my data", danger: true })) return;
    const r = await post("/api/forget", { confirm: true });
    if (r.problems.length) await tell("Some things couldn't be removed\n\n" + r.problems.join("\n"));
    state.status = await api("/api/status");
    state.courses = []; state.tasks = []; state.announcements = []; state.updated = [];
    location.hash = "#/";
    renderSetup();
  }, "danger");
}

function renderSetup() {
  document.body.classList.add("setup-mode");
  const st = state.status || {};
  const base = st.base_url || "https://canvas.chalmers.se";
  const allow = st.setup?.needed === "permission";  // the user took the app's access to Canvas away
  const address = el("input", { id: "setup-address", type: "text", inputmode: "url", autocapitalize: "none", value: base, spellcheck: "false" });
  const message = el("p", { class: "setup-message", role: "status" });
  const connect = el("button", { type: "submit", class: "primary" }, "Connect");
  const signIn = el("p", { hidden: true }, outLink(base, "Sign in to Canvas"), " in a new tab, then come back here.");
  const say = (text, error) => { message.className = `setup-message ${error ? "error" : "muted"}`; message.textContent = text; };
  const link = signIn.querySelector("a");
  address.addEventListener("input", () => { signIn.hidden = true; });
  let busy = false;
  const go = async (clicked) => {
    if (busy) return;
    busy = connect.disabled = true;
    const school = address.value = schoolAddress(address.value);
    try {
      if (clicked) await allowAddress(school);  // browsers only take this question from a click
      say("Checking with Canvas…");
      const r = await post("/api/setup", { base_url: school });
      say(`Connected as ${r.name}. Fetching your courses…`);
      window.removeEventListener("focus", retry);
      document.body.classList.remove("setup-mode");
      state.wasSyncing = true;
      location.hash = "#/";
      await load();
      pollSync();
    } catch (e) {
      say(e.message, !e.body?.signed_out);
      if (e.body?.signed_out) {
        link.setAttribute("href", school || base);
        signIn.hidden = false;
      }
      connect.disabled = busy = false;
    }
  };
  // back from signing in to Canvas in another tab: go on by itself
  const retry = () => {
    if (!signIn.isConnected) window.removeEventListener("focus", retry);
    else if (!signIn.hidden) go(false);
  };
  window.addEventListener("focus", retry);
  fill(main(), el("form", { class: "setup", onsubmit: (e) => { e.preventDefault(); go(true); } },
    el("h1", {}, allow ? "Let the app read Canvas" : "Connect the app to Canvas"),
    el("p", {}, allow
      ? "The browser no longer lets the app read Canvas. Press Connect and allow it. Your courses and downloads are still here."
      : "The app uses the Canvas login you already have in this browser. There's no password or key to paste, and everything it fetches stays in this browser."),
    el("details", { class: "setup-address", open: base !== "https://canvas.chalmers.se" || null },
      el("summary", {}, "Not at Chalmers?"),
      el("label", { for: "setup-address" }, "Your school's Canvas address"), address,
      el("p", { class: "muted small" }, "If your browser asks whether EasyCanvas may access your data on that site, choose Allow. That's how it reads your courses.")),
    el("div", { class: "actions" }, connect),
    message, signIn,
    // signed in to Canvas as somebody else? Settings can't be opened from here
    allow && st.account ? el("div", { class: "setup-other" },
      el("p", {}, `The app holds ${st.account}'s courses. To go on, sign in to `, outLink(base, "Canvas"), " with that account. To use another account, remove what's stored here first."),
      el("p", {}, forgetButton())) : null,
    el("p", { class: "muted small" }, "The app only reads from Canvas, except when you ask it to join or leave a group, take a quiz or hand something in. It asks you first each time.")));
  connect.focus();
  fill(document.getElementById("courses"));
}

// Settings: bring over what was saved in the earlier app (the one that ran with Python)
function importSection() {
  const chooser = el("input", { type: "file", accept: ".zip", hidden: true });
  const result = el("p", { class: "muted", role: "status" });
  const start = button("Choose the export file…", () => chooser.click());
  chooser.addEventListener("change", async () => {
    const [file] = chooser.files;
    chooser.value = "";
    if (!file) return;
    start.disabled = true;
    result.className = "muted";
    result.textContent = "Reading the file…";
    try {
      const r = await post("/api/import", { file });
      dropFileUrls("/files/");
      await load();  // draws this page again, so the result is a message of its own
      await tell(r.summary);
    } catch (e) {
      result.className = "error";
      result.textContent = e.message;
    }
    start.disabled = false;
  });
  return section("Bring your data from the earlier app",
    el("p", {}, "Used EasyCanvas before it was an extension? In that app, choose Settings → Export for the extension, then pick the file here. It brings your course names, hidden tasks, required / optional choices, quiz answers and downloaded files."),
    el("p", {}, start, chooser), result);
}

function renderSettings() {
  const st = state.status || {};
  fill(main(),
    viewHead({ title: "Settings" }),
    section("Canvas",
      el("p", {}, "Connected to ", outLink(st.base_url, st.base_url), st.account ? ` as ${st.account}` : "", ". The app uses the Canvas login in this browser."),
      st.signed_out ? el("p", {}, button("Sign in to Canvas", signInToCanvas)) : null),
    appearance(),  // appearance.js
    aiSettings(),
    whatsNewSettings(),  // changes.js
    section("Keyboard shortcuts",
      el("div", { class: "shortcuts" }, SHORTCUTS.flatMap(([keys, what]) =>
        [el("span", {}, keys.split(/\s+/).map((k) => el("kbd", {}, k))), el("span", {}, what)]))),
    downloadsSection(),
    importSection(),
    section("Your data",
      el("p", {}, "Everything is stored in this browser, on this computer. Removing the extension deletes it too. “Forget my data” removes the courses, your downloads and everything else the app has saved, and leaves the extension in place. Nothing in Canvas is changed."),
      el("p", {}, forgetButton())));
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
    Object.entries(P).map(([id, p]) => el("option", { value: id, selected: id === s.provider ? "" : null }, p.label)));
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
    fill(fields,
      p.note ? el("p", { class: "muted" }, p.note) : null,
      el("label", {}, el("span", {}, "Address"), baseUrl),
      el("label", {}, el("span", {}, "Model"), model, models),
      el("p", {}, action(id === "openrouter" ? "List the free models" : "List the models", async () => {
        await allowAddress(baseUrl.value);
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
      p.key_url ? el("p", { class: "muted" }, "Get a key at ", outLink(p.key_url, p.key_url),
                     id === "openrouter" ? ". A free account is enough for the free models." : ".") : null,
      same && s.has_key ? el("p", {}, action("Forget the saved key", async () => {
        s = await post("/api/ai", { provider: id, base_url: baseUrl.value, model: model.value, forget_key: true });
        fillFields(); result.textContent = "The key was removed.";
      }, "link")) : null);
  };
  provider.addEventListener("change", fillFields);
  fillFields();

  const save = async () => {
    if (provider.value !== "off") await allowAddress(baseUrl.value);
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
      el("p", {}, `${files.length} file${files.length === 1 ? "" : "s"}, ${fmtSize(total)} in all. Deleted files can be downloaded again from Canvas.`),
      dataTable("Downloaded files", [all, "File", "Course", ["Size", "num"]], files.map((f, i) => el("tr", {},
        el("td", {}, boxes[i]),
        el("td", { class: "wrap" }, el("a", { href: `#/file/${f.file_id}` }, f.name), f.old_copies ? el("span", { class: "muted small" }, ` + ${f.old_copies} older`) : null,
          f.present ? null : el("span", { class: "muted small" }, " (the copy is missing)")),
        el("td", { class: "muted" }, f.course || ""),
        el("td", { class: "num" }, f.size != null ? fmtSize(f.size) : ""))),
        "downloads-table"),
      el("p", {}, del));
  };
  load().catch((e) => fill(box, el("h2", {}, "Downloaded files"), el("p", { class: "error" }, e.message)));
  return box;
}
