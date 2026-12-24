"use strict";
// feedback.js: The Bug button (screenshot + page + a description, opened as a new GitHub issue for the user to submit).

const REPO = "Vacannot/EasyCanvas";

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
  const page = location.hash || "#/";  // the rest of the address is random per browser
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
  const picker = el("input", { type: "file", accept: PICTURE_TYPES.join(","), multiple: true, hidden: true, id: "bug-pictures" });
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
      `**App version:** extension ${state.status?.version || "?"}`,
      `**Browser:** ${browserText()}`, "",
      withShot ? `**${all.length > 1 ? `Pictures (${all.length})` : "Picture"}:** _(press Ctrl+V here to paste ${all.length > 1 ? "them: the app copied them as one picture" : "it: the app copied it for you"})_` : "",
    ].join("\n");
    const url = `https://github.com/${REPO}/issues/new?labels=bug&title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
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
  document.getElementById("bug-button").addEventListener("click", bugClicked);
}
