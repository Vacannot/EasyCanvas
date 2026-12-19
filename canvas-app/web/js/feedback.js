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
    if (updateInfo.error) alert(`Couldn't check for updates: ${updateInfo.error}`);
    else if (!updateInfo.available) alert(`You have the newest version (${versionText()}).`);
    else updateClicked();
    return;
  }
  const notes = updateInfo.notes && updateInfo.notes.length
    ? `What's new:\n${updateInfo.notes.map((n) => `• ${n}`).join("\n")}\n\n` : "";
  const how = updateInfo.current && updateInfo.current.how === "git"
    ? "Your copy is a git clone, so the app will do a git pull." : "The app's program files are replaced; your data, token and downloaded files stay.";
  if (!confirm(`Install the newest version from GitHub and restart the app?\n\n${notes}${how}`)) return;
  const b = document.getElementById("update-button");
  b.disabled = true;
  b.textContent = "Installing…";
  try {
    await post("/api/update/install", { confirm: true });
  } catch (e) {
    b.disabled = false;
    showUpdateButton();
    alert(`Not updated: ${e.message}`);
    return;
  }
  b.textContent = "Restarting…";
  // wait for the old app to stop and the new one to answer, then load the new page
  await new Promise((r) => setTimeout(r, 2500));
  for (let i = 0; i < 40; i++) {
    try { await api("/api/status"); location.reload(); return; } catch { await new Promise((r) => setTimeout(r, 1000)); }
  }
  b.textContent = "Start the app again";
  alert("The update was installed, but the app didn't start again by itself. Start it the usual way.");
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

async function bugClicked() {
  const page = location.href;
  const shot = await captureTab();
  const dialog = el("dialog", { class: "bug-dialog", "aria-labelledby": "bug-title" });
  const text = el("textarea", { id: "bug-text", rows: 5, required: true, maxlength: 4000,
    placeholder: "What did you do, what happened, and what did you expect?" });
  const include = el("input", { type: "checkbox", checked: !!shot, disabled: !shot });
  const send = el("button", { type: "button", class: "primary", disabled: true }, "Open on GitHub…");
  const msg = el("p", { class: "muted bug-msg", role: "status" });
  const close = () => { dialog.close(); dialog.remove(); };
  text.addEventListener("input", () => { send.disabled = text.value.trim().length < 5; });

  send.addEventListener("click", async () => {
    const description = text.value.trim();
    if (description.length < 5) { text.focus(); return; }
    const withShot = shot && include.checked;
    if (withShot) {
      try {  // the screenshot can't travel in the address, so it goes on the clipboard for the user to paste
        const blob = new Promise((r) => shot.toBlob(r, "image/png"));
        await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      } catch { /* the download link below still works */ }
    }
    const title = `Bug: ${description.split("\n")[0].slice(0, 80)}`;
    const body = [
      "**What happened**", description, "",
      `**Page:** ${page}`,
      `**App version:** ${versionText()}`,
      `**Browser:** ${browserText()}`, "",
      withShot ? "**Screenshot:** _(press Ctrl+V here to paste it: the app copied it for you)_" : "",
    ].join("\n");
    const repo = (updateInfo && updateInfo.repo) || "Vacannot/EasyCanvas";
    const url = `https://github.com/${repo}/issues/new?labels=bug&title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
    window.open(url, "_blank", "noopener");
    msg.textContent = withShot
      ? "GitHub opened in a new tab. Click in the description there, press Ctrl+V to add the screenshot, then press Create."
      : "GitHub opened in a new tab. Check the text and press Create.";
  });

  fill(dialog,
    el("h2", { id: "bug-title" }, "Report a bug"),
    el("p", { class: "muted" }, "This opens a new issue on GitHub with your description, the page address and the app version. ",
      "You need a free GitHub account to send it."),
    el("label", { for: "bug-text" }, "What went wrong? ", el("span", { class: "muted" }, "(needed)")), text,
    shot ? el("div", { class: "bug-shot" },
      el("label", {}, include, " Include this screenshot"),
      el("img", { src: shot.toDataURL("image/png"), alt: "Screenshot of the page" }),
      el("p", { class: "note" }, "Issues on GitHub are public: anyone can see the screenshot. Leave it out if it shows grades, names or anything else private."),
      el("a", { href: shot.toDataURL("image/png"), download: "easycanvas-screenshot.png" }, "Save the screenshot"))
      : el("p", { class: "muted" }, "No screenshot: the browser didn't allow it. You can add one on GitHub yourself."),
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
