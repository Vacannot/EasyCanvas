"use strict";
// feedback.js: The header's update button (a newer version on GitHub: install and restart) and the Bug button
// (screenshot + page + a description, opened as a new GitHub issue for the user to submit).

let updateInfo = null;

function shortCommit(v) { return v && v.commit ? v.commit.slice(0, 7) : "unknown"; }

function versionText() {
  const c = updateInfo && updateInfo.current;
  if (!c || !c.commit) return "unknown version";
  return `${shortCommit(c)}${c.date ? ` (${fmtDay(c.date)})` : ""}`;
}

function showUpdateButton() {
  const b = document.getElementById("update-button");
  if (!updateInfo || updateInfo.disabled) { b.hidden = true; return; }
  b.hidden = false;
  b.classList.toggle("update-ready", !!updateInfo.available);
  b.textContent = updateInfo.checking ? "Checking…" : updateInfo.available ? "Update available" : "Up to date";
  b.title = updateInfo.error ? `Couldn't check for updates: ${updateInfo.error}`
    : updateInfo.available ? `A newer version is on GitHub. You have ${versionText()}.`
    : `You have the newest version (${versionText()}). Click to check again.`;
}

async function loadUpdateInfo() {
  try { updateInfo = await api("/api/update"); } catch { return; }
  showUpdateButton();
  if (updateInfo.checking) setTimeout(loadUpdateInfo, 2000);  // the check at start-up is still running
}

async function updateClicked() {
  if (!updateInfo.available) {
    updateInfo.checking = true;
    showUpdateButton();
    try { updateInfo = await post("/api/update/check"); } catch (e) { updateInfo.error = e.message; }
    updateInfo.checking = false;
    showUpdateButton();
    if (updateInfo.error) await tell(`Couldn't check for updates\n\n${updateInfo.error}`);
    else if (!updateInfo.available) await tell(`You have the newest version\n\n${versionText()}`);
    else updateClicked();
    return;
  }
  const notes = updateInfo.notes && updateInfo.notes.length
    ? `What's new:\n${updateInfo.notes.map((n) => `• ${n}`).join("\n")}\n\n` : "";
  const how = updateInfo.current && updateInfo.current.how === "git"
    ? "Your copy is a git clone, so the app will do a git pull." : "The app's program files are replaced; your data, token and downloaded files stay.";
  if (!await ask(`Install the newest version from GitHub and restart the app?\n\n${notes}${how}`, { ok: "Install and restart" })) return;
  const b = document.getElementById("update-button");
  b.disabled = true;
  b.textContent = "Installing…";
  try {
    await post("/api/update/install", { confirm: true });
  } catch (e) {
    b.disabled = false;
    showUpdateButton();
    await tell(`Not updated\n\n${e.message}`);
    return;
  }
  b.textContent = "Restarting…";
  // wait for the old app to stop and the new one to answer, then load the new page
  await new Promise((r) => setTimeout(r, 2500));
  for (let i = 0; i < 40; i++) {
    try { await api("/api/status"); location.reload(); return; } catch { await new Promise((r) => setTimeout(r, 1000)); }
  }
  b.textContent = "Start the app again";
  await tell("The update was installed, but the app didn't start again by itself\n\nStart it the usual way.");
}

// ---------- bug reports ----------
// One frame of this tab, through the browser's screen-sharing prompt (the only way a page can see itself without
// a library). Returns a canvas, or null if the browser can't or the user said no.
async function captureTab() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) return null;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { displaySurface: "browser" }, audio: false,
      preferCurrentTab: true, selfBrowserSurface: "include", surfaceSwitching: "exclude",
    });
  } catch { return null; }
  try {
    const video = el("video", { muted: true, playsinline: true });
    video.srcObject = stream;
    await video.play();
    await new Promise((r) => setTimeout(r, 300));  // let the sharing bar settle
    const canvas = el("canvas", { width: video.videoWidth, height: video.videoHeight });
    canvas.getContext("2d").drawImage(video, 0, 0);
    return canvas;
  } catch { return null; } finally { stream.getTracks().forEach((t) => t.stop()); }
}

function browserText() {
  const ua = navigator.userAgent;
  const names = [["Edge", /Edg\/(\d+)/], ["Opera", /OPR\/(\d+)/], ["Firefox", /Firefox\/(\d+)/], ["Chrome", /Chrome\/(\d+)/],
                 ["Safari", /Version\/(\d+).*Safari/]];
  const [name, m] = names.map(([n, re]) => [n, ua.match(re)]).find(([, m]) => m) || ["Unknown browser", null];
  const platform = (navigator.userAgentData && navigator.userAgentData.platform)
    || (/Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "?");
  return `${name}${m ? ` ${m[1]}` : ""} on ${platform}`;
}

// Extra pictures for a bug report: pictures only (checked by type and by actually opening them), at most a few.
const PICTURE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_PICTURES = 5;
const MAX_PICTURE_BYTES = 10 * 1024 * 1024;  // GitHub's limit for pictures in issues

async function readPicture(file) {
  if (!PICTURE_TYPES.includes(file.type)) throw new Error(`“${file.name}” isn't a picture (PNG, JPEG, GIF or WebP).`);
  if (file.size > MAX_PICTURE_BYTES) throw new Error(`“${file.name}” is larger than 10 MB.`);
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error(`“${file.name}” couldn't be opened as a picture.`); }
  const canvas = el("canvas", { width: bitmap.width, height: bitmap.height });
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  bitmap.close();
  return { name: file.name, canvas };
}

// GitHub's page can't be given files, and the clipboard holds one picture: so all pictures become one, stacked.
function joinPictures(canvases) {
  const width = Math.min(1600, Math.max(...canvases.map((c) => c.width)));
  const gap = 24;
  const sizes = canvases.map((c) => { const k = Math.min(1, width / c.width); return [Math.round(c.width * k), Math.round(c.height * k)]; });
  let height = sizes.reduce((n, [, h]) => n + h, 0) + gap * (canvases.length - 1);
  const shrink = Math.min(1, 16000 / height);  // browsers refuse very tall pictures
  height = Math.round(height * shrink);
  const out = el("canvas", { width: Math.round(width * shrink), height });
  const g = out.getContext("2d");
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, out.width, out.height);
  let y = 0;
  canvases.forEach((c, i) => {
    const [w, h] = sizes[i].map((n) => Math.round(n * shrink));
    g.drawImage(c, 0, y, w, h);
    y += h + Math.round(gap * shrink);
  });
  return out;
}

async function bugClicked() {
  const page = location.href;
  const shot = await captureTab();
  const dialog = el("dialog", { class: "bug-dialog", "aria-labelledby": "bug-title" });
  const text = el("textarea", { id: "bug-text", rows: 5, required: true, maxlength: 4000,
    placeholder: "What did you do, what happened, and what did you expect?" });
  const include = el("input", { type: "checkbox", checked: !!shot, disabled: !shot });
  const send = el("button", { type: "button", class: "primary", disabled: true }, "Open on GitHub…");
  const msg = el("p", { class: "muted bug-msg", role: "status" });
  const extra = [];  // {name, canvas}
  const extraList = el("ul", { class: "bug-pictures" });
  const pickError = el("p", { class: "error", role: "alert" });
  const picker = el("input", { type: "file", accept: PICTURE_TYPES.join(","), multiple: true, class: "visually-hidden",
                               id: "bug-pictures", "aria-label": "Add pictures" });
  const showExtra = () => {
    fill(extraList, extra.map((p, i) => el("li", {},
      el("img", { src: p.canvas.toDataURL("image/png"), alt: p.name }),
      el("span", { class: "muted" }, p.name),
      button("Remove", () => { extra.splice(i, 1); showExtra(); }, "link"))));
    addButton.disabled = extra.length >= MAX_PICTURES;
  };
  const addButton = button("Add pictures…", () => picker.click());
  picker.addEventListener("change", async () => {
    pickError.textContent = "";
    for (const file of [...picker.files]) {
      if (extra.length >= MAX_PICTURES) { pickError.textContent = `At most ${MAX_PICTURES} extra pictures.`; break; }
      try { extra.push(await readPicture(file)); } catch (e) { pickError.textContent = e.message; }
    }
    picker.value = "";
    showExtra();
  });
  const pictures = () => [...(shot && include.checked ? [shot] : []), ...extra.map((p) => p.canvas)];
  const close = () => { dialog.close(); dialog.remove(); };
  text.addEventListener("input", () => { send.disabled = text.value.trim().length < 5; });

  send.addEventListener("click", async () => {
    const description = text.value.trim();
    if (description.length < 5) { text.focus(); return; }
    const all = pictures();
    const withShot = all.length > 0;
    if (withShot) {
      try {  // pictures can't travel in the address, so they go on the clipboard (as one) for the user to paste
        const joined = joinPictures(all);
        const blob = new Promise((r) => joined.toBlob(r, "image/png"));
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      } catch { /* "Save the pictures" below still works */ }
    }
    const title = `Bug: ${description.split("\n")[0].slice(0, 80)}`;
    const body = [
      "**What happened**", description, "",
      `**Page:** ${page}`,
      `**App version:** ${versionText()}`,
      `**Browser:** ${browserText()}`, "",
      withShot ? `**${all.length > 1 ? `Pictures (${all.length})` : "Picture"}:** _(press Ctrl+V here to paste ${all.length > 1 ? "them: the app copied them as one picture" : "it: the app copied it for you"})_` : "",
    ].join("\n");
    const repo = (updateInfo && updateInfo.repo) || "Vacannot/EasyCanvas";
    const url = `https://github.com/${repo}/issues/new?labels=bug&title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
    window.open(url, "_blank", "noopener");
    msg.textContent = withShot
      ? `GitHub opened in a new tab. Click in the description there, press Ctrl+V to add the ${all.length > 1 ? "pictures" : "picture"}, then press Create.`
      : "GitHub opened in a new tab. Check the text and press Create.";
  });

  fill(dialog,
    el("h2", { id: "bug-title" }, "Report a bug"),
    el("p", { class: "muted" }, "This opens a new issue on GitHub with your description, the page address and the app version. ",
      "You need a free GitHub account to send it."),
    el("label", { for: "bug-text" }, "What went wrong? ", el("span", { class: "muted" }, "(needed)")), text,
    shot ? el("div", { class: "bug-shot" },
      el("label", {}, include, " Include this screenshot"),
      el("img", { src: shot.toDataURL("image/png"), alt: "Screenshot of the page" }))
      : el("p", { class: "muted" }, "No screenshot: the browser didn't allow it. You can add pictures yourself below."),
    el("div", { class: "bug-extra" },
      el("p", {}, addButton, picker, el("span", { class: "muted" }, ` More pictures for context, if you like (up to ${MAX_PICTURES}; PNG, JPEG, GIF or WebP).`)),
      pickError, extraList),
    el("p", { class: "note" }, "Issues on GitHub are public: anyone can see the pictures. Leave out any that show grades, names or anything else private."),
    el("p", {}, button("Save the pictures as one file", () => {
      const all = pictures();
      if (!all.length) { pickError.textContent = "There are no pictures to save."; return; }
      el("a", { href: joinPictures(all).toDataURL("image/png"), download: "easycanvas-bug-pictures.png" }).click();
    }, "link")),
    el("p", { class: "muted" }, `Page: ${page}`),
    msg,
    el("div", { class: "toolbar" }, send, button("Close", close)));
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  text.focus();
}

function setupFeedback() {
  document.getElementById("update-button").addEventListener("click", updateClicked);
  document.getElementById("bug-button").addEventListener("click", bugClicked);
  loadUpdateInfo();
}
