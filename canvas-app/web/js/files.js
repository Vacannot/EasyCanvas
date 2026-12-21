"use strict";
// files.js: A file's page and what it shows (PDF, pictures, text, Office files, zips).

// ---------- files ----------
// into: where to draw it, the main view (its own page, #/file/<id>) or a panel in the document pane (docs.js).
async function renderFile(id, into) {
  const inPane = Boolean(into);
  const box = into || main();
  fill(box, loading());
  let f;
  try {
    f = await api(`/api/file?id=${id}`);
  } catch (e) {
    fill(box, failed(e.message));
    return;
  }
  if (inPane ? !into.isConnected : location.hash !== `#/file/${id}`) return;  // something else was opened meanwhile
  if (inPane) nameDoc({ type: "file", id }, f.name);
  else if (f.course_id) renderCourses(f.course_id);
  const dl = f.download;
  const fetchIt = async () => {
    await post("/api/download", { file_id: id });
    delete state.material[f.course_id];
    state.updated = (await api("/api/updated")).files;
    renderFile(id, into);
    refreshTaskMaterial();  // tasks.js: the list says what's downloaded
  };
  let actions, first = null;
  if (f.locked && !dl) {
    actions = [el("span", { class: "muted" }, "Locked in Canvas: it can't be downloaded yet.")];
  } else if (!dl || !dl.present) {
    actions = [action(dl ? "Download again" : "Download", fetchIt, "primary")];
  } else if (f.updated) {
    first = action("Get the new version", fetchIt, "primary");
    actions = [el("span", { class: "muted" }, "Your copy stays: it's kept next to the new one.")];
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
      refreshTaskMaterial();
    }, "link"));
  }
  if (f.canvas_url) actions.push(outLink(f.canvas_url, "Open in Canvas"));
  const badge = f.updated ? el("span", { class: "badge s-updated" }, "updated in Canvas") : null;
  const facts = [
    f.size !== null ? el("span", {}, fmtSize(f.size)) : null,
    f.modified_at || f.updated_at ? el("span", {}, `Changed ${fmtDay(f.modified_at || f.updated_at)}`) : null,
    dl ? el("span", {}, `Downloaded ${fmtDay(new Date(dl.fetched_at * 1000).toISOString())}`) : null,
    dl && dl.old_copies ? el("span", {}, `${plural(dl.old_copies, "older copy", "older copies")} kept`) : null];
  const present = dl && dl.present;
  // beside a task the document needs the height: its facts and buttons are folded away
  const head = inPane && present ? [
    viewHead({ title: f.name, level: "h2", badge, actions: [first] }),
    disclosure("File details", { key: "file-details", cls: "file-details" }, el("div", { class: "facts" }, facts), el("div", { class: "toolbar" }, actions)),
  ] : viewHead({
      crumb: f.course_name && !inPane ? { href: `#/course/${f.course_id}/files`, text: f.course_name, after: f.folder ? ` / ${f.folder}` : "" } : null,
      title: f.name, level: inPane ? "h2" : "h1",
      badge, facts, actions: [first, ...actions],
    });
  fill(box, head,
    present ? await filePreview(id, dl.kind) : dl ? empty("The downloaded copy is missing from the data folder.") : f.locked ? null : empty("Download the file to read it here."));
}

async function filePreview(id, kind) {
  const src = `/files/${id}/view`;
  if (kind === "pdf") return el("iframe", { class: "pdf", src: `${src}#view=FitH`, title: "PDF" });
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
    if (entry.kind === "pdf") body = el("iframe", { class: "pdf", src: `${src}#view=FitH`, title: entry.name });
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
    el("div", { class: "rows zip-list" }, r.entries.map((e) => row({
      title: ["pdf", "image", "text", "office"].includes(e.kind) ? button(e.name, () => open(e), "link") : e.name,
      right: el("span", { class: "muted" }, fmtSize(e.size)) }))),
    viewer);
}

// Ask, then remove downloaded copies (they go to the Recycle Bin or Trash). Resolves to true when done.
async function deleteDownloads(ids, what) {
  if (!await ask(`Delete ${what}?\n\nIt goes to the Recycle Bin (Trash on a Mac), and you can download it again from Canvas while the file is there.`, { ok: "Delete", danger: true })) return false;
  const r = await post("/api/download/delete", { file_ids: ids, confirm: true });
  state.updated = (await api("/api/updated")).files;
  if (r.problems.length) await tell("Some files couldn't be deleted\n\n" + r.problems.join("\n"));
  else if (r.removed && !r.trashed) await tell("Deleted\n\nThis computer has no Recycle Bin or Trash the app could use, so they're gone for good.");
  return true;
}
