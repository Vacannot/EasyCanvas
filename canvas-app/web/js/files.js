"use strict";
// files.js: A file's page and what it shows (PDF, pictures, text, Office files, zips).

// ---------- files ----------
// into: where to draw it, the main view (its own page, #/file/<id>) or the side panel (sideBody()).
async function renderFile(id, into) {
  const inSide = Boolean(into);
  const box = into || main();
  fill(box, el("p", { class: "muted" }, "Loading…"));
  let f;
  try {
    f = await api(`/api/file?id=${id}`);
  } catch (e) {
    fill(box, el("p", { class: "error" }, e.message));
    return;
  }
  if (inSide ? side.fileId !== id : location.hash !== `#/file/${id}`) return;  // something else was opened meanwhile
  if (f.course_id && !inSide) renderCourses(f.course_id);
  const dl = f.download;
  const fetchIt = async () => {
    await post("/api/download", { file_id: id });
    delete state.material[f.course_id];
    state.updated = (await api("/api/updated")).files;
    renderFile(id, into);
  };
  let actions;
  if (f.locked && !dl) {
    actions = [el("span", { class: "muted" }, "Locked in Canvas: it can't be downloaded yet.")];
  } else if (!dl || !dl.present) {
    actions = [action(dl ? "Download again" : "Download", fetchIt, "primary")];
  } else if (f.updated) {
    actions = [action("Get the new version", fetchIt, "primary"),
               el("span", { class: "muted" }, "Your copy stays: it's kept next to the new one.")];
  } else {
    actions = [];
  }
  if (dl && dl.present) {
    actions.push(action("Show in folder", () => post("/api/reveal", { file_id: id })));
    actions.push(el("a", { href: `/files/${id}/view`, download: f.name }, "Save a copy"));
  }
  if (dl) {
    actions.push(action("Delete…", async () => {
      if (!await deleteDownloads([id], `your downloaded copy of “${f.name}”` +
          (dl.old_copies ? ` and the ${dl.old_copies} older cop${dl.old_copies > 1 ? "ies" : "y"} kept of it` : ""))) return;
      delete state.material[f.course_id];
      renderFile(id, into);
    }, "link"));
  }
  if (f.canvas_url) actions.push(outLink(f.canvas_url, "Open in Canvas"));
  fill(box,
    f.course_name ? el("div", { class: "crumbs" }, el("a", { href: `#/course/${f.course_id}/files` }, f.course_name),
                       f.folder ? ` / ${f.folder}` : "") : null,
    el(inSide ? "h2" : "h1", { class: inSide ? "side-title" : null }, f.name, f.updated ? el("span", { class: "badge s-updated" }, "updated in Canvas") : null),
    el("div", { class: "facts" },
      f.size !== null ? el("span", {}, fmtSize(f.size)) : null,
      f.modified_at || f.updated_at ? el("span", {}, `Changed ${fmtDay(f.modified_at || f.updated_at)}`) : null,
      dl ? el("span", {}, `Downloaded ${fmtDay(new Date(dl.fetched_at * 1000).toISOString())}`) : null,
      dl && dl.old_copies ? el("span", {}, `${dl.old_copies} older cop${dl.old_copies > 1 ? "ies" : "y"} kept`) : null),
    el("div", { class: "toolbar" }, actions),
    dl && dl.present ? await filePreview(id, dl.kind) : el("p", { class: "empty" }, dl ? "The downloaded copy is missing from the data folder." : "Download the file to read it here."));
}

async function filePreview(id, kind) {
  const src = `/files/${id}/view`;
  if (kind === "pdf") return el("iframe", { class: "pdf", src, title: "PDF" });
  if (kind === "image") return el("img", { class: "preview", src, alt: "" });
  if (kind === "text") {
    try {
      const resp = await fetch(src);
      return el("pre", { class: "text-file" }, await resp.text());
    } catch (e) {
      return el("p", { class: "error" }, e.message);
    }
  }
  if (kind === "office") {
    try {
      const r = await api(`/api/file/render?id=${id}`);
      return contentFrame(r.html, "This file is empty.");
    } catch (e) {
      return el("p", { class: "error" }, e.message);
    }
  }
  if (kind === "zip") return zipPreview(id);
  return el("p", { class: "empty" }, "The app can't show this kind of file. Use “Show in folder” to open it with your computer's app.");
}

async function zipPreview(id) {
  let r;
  try { r = await api(`/api/file/zip?id=${id}`); } catch (e) { return el("p", { class: "error" }, e.message); }
  const viewer = el("div", { class: "zip-view" });
  const open = async (entry) => {
    fill(viewer, el("h3", {}, entry.name.split("/").pop()), el("p", { class: "muted" }, "Loading…"));
    const src = `/files/${id}/zip/${entry.index}`;
    let body;
    if (entry.kind === "pdf") body = el("iframe", { class: "pdf", src, title: entry.name });
    else if (entry.kind === "image") body = el("img", { class: "preview", src, alt: "" });
    else if (entry.kind === "text") body = el("pre", { class: "text-file" }, await (await fetch(src)).text());
    else if (entry.kind === "office") {
      try { body = contentFrame((await api(`/api/file/render?id=${id}&entry=${entry.index}`)).html, "Empty."); }
      catch (e) { body = el("p", { class: "error" }, e.message); }
    }
    fill(viewer, el("h3", {}, entry.name.split("/").pop()), body);
    viewer.scrollIntoView({ block: "start" });
  };
  return el("div", {},
    el("p", { class: "muted" }, `${r.entries.length} file${r.entries.length === 1 ? "" : "s"} in this zip:`),
    el("ul", { class: "items zip-list" }, r.entries.map((e) => el("li", {},
      ["pdf", "image", "text", "office"].includes(e.kind)
        ? el("a", { href: "#", onclick: (ev) => { ev.preventDefault(); open(e); } }, e.name)
        : el("span", {}, e.name),
      el("span", { class: "muted" }, ` · ${fmtSize(e.size)}`)))),
    viewer);
}

// ---------- the side panel: a file next to the page you're on (wide windows) ----------
const side = { fileId: null };
const wideEnough = matchMedia("(min-width: 1100px)");

function sideBody() { return document.querySelector("#side .side-body"); }

// Opens a file link beside the current page when there's room; false means "follow the link as usual".
function openBeside(id) {
  if (!wideEnough.matches || location.hash.startsWith("#/file/") || setupNeeded()) return false;
  const panel = document.getElementById("side");
  side.fileId = id;
  document.documentElement.style.setProperty("--header-h", `${document.querySelector("header").offsetHeight}px`);
  fill(panel,
    el("div", { class: "side-bar" },
      el("a", { href: `#/file/${id}` }, "Open as page"),
      button("Close", closeBeside)),
    el("div", { class: "side-body" }));
  panel.hidden = false;
  document.body.classList.add("side-open");
  renderFile(id, sideBody());
  panel.querySelector(".side-bar button").focus({ preventScroll: true });
  return true;
}

function closeBeside() {
  const panel = document.getElementById("side");
  if (panel.hidden) return;
  const hadFocus = panel.contains(document.activeElement);
  side.fileId = null;
  panel.hidden = true;
  fill(panel);
  document.body.classList.remove("side-open");
  if (hadFocus) main().focus({ preventScroll: true });
}

// A click on a link to a file (in the app, or inside a Canvas text frame): open it beside the page.
function fileLinkClick(e) {
  if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest && e.target.closest("a[href]");
  if (!a || a.closest(".side-bar")) return;  // "Open as page" means its own page
  const m = a && a.getAttribute("href").match(/^\/?#\/file\/(\d+)$/);
  if (m && openBeside(Number(m[1]))) e.preventDefault();
}
document.addEventListener("click", fileLinkClick);
wideEnough.addEventListener("change", () => { if (!wideEnough.matches) closeBeside(); });

// Ask, then remove downloaded copies (they go to the Recycle Bin or Trash). Resolves to true when done.
async function deleteDownloads(ids, what) {
  if (!await ask(`Delete ${what}?\n\nIt goes to the Recycle Bin (Trash on a Mac), and you can download it again from Canvas while the file is there.`, { ok: "Delete", danger: true })) return false;
  const r = await post("/api/download/delete", { file_ids: ids, confirm: true });
  state.updated = (await api("/api/updated")).files;
  if (r.problems.length) await tell("Some files couldn't be deleted\n\n" + r.problems.join("\n"));
  else if (r.removed && !r.trashed) await tell("Deleted\n\nThis computer has no Recycle Bin or Trash the app could use, so they're gone for good.");
  return true;
}
