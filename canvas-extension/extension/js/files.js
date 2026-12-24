"use strict";
// files.js: A file's page and what it shows (PDF, pictures, text, Office files, zips).

// ---------- files ----------
// into: where to draw it, the main view (its own page, #/file/<id>) or a panel in the document pane (docs.js).
// Resolves to true if the file is what's shown there now.
async function renderFile(id, into) {
  const inPane = Boolean(into);
  const box = into || main();
  const turn = box.fileTurn = (box.fileTurn || 0) + 1;
  // something else was opened meanwhile, or this file is being drawn again
  const gone = () => box.fileTurn !== turn || (inPane ? !into.isConnected : location.hash !== `#/file/${id}`);
  fill(box, loading());
  let f;
  try {
    f = await api(`/api/file?id=${id}`);
  } catch (e) {
    if (!gone()) fill(box, failed(e.message));
    return false;
  }
  if (gone()) return false;
  if (inPane) nameDoc({ type: "file", id }, f.name);
  else if (f.course_id) renderCourses(f.course_id);
  const dl = f.download;
  const drawAgain = async () => {  // the pressed button is gone then: keyboard and screen readers go on at the heading
    if (!await renderFile(id, into) || document.activeElement !== document.body) return;
    const heading = box.querySelector(".view-title");
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  };
  const fetchIt = async () => {
    await post("/api/download", { file_id: id });
    dropFileUrls(`/files/${id}/`);
    delete state.material[f.course_id];
    state.updated = (await api("/api/updated")).files;
    await drawAgain();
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
    actions.push(action("Show in folder", () => showInFolder(f)));
  }
  if (dl) {
    actions.push(action("Delete…", async () => {
      if (!await deleteDownloads([id], `your downloaded copy of “${f.name}”` +
          (dl.old_copies ? ` and the ${dl.old_copies} older cop${dl.old_copies > 1 ? "ies" : "y"} kept of it` : ""))) return;
      delete state.material[f.course_id];
      await drawAgain();
      refreshTaskMaterial();
    }, "link"));
  }
  if (f.canvas_url) actions.push(outLink(f.canvas_url, "Open in Canvas"));
  const older = dl && dl.old.length ? disclosure(`Older copies (${dl.old.length})`, { key: "old-copies" },
    el("ul", { class: "plain" }, dl.old.map((o, n) => el("li", {}, o.name, o.size != null ? el("span", { class: "muted" }, ` · ${fmtSize(o.size)} `) : " ",
      action("Save a copy", () => saveCopy(`/files/${id}/old/${n}`, o.name, f.course_name), "link"))))) : null;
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
    disclosure("File details", { key: "file-details", cls: "file-details" }, el("div", { class: "facts" }, facts), el("div", { class: "toolbar" }, actions), older),
  ] : [viewHead({
      crumb: f.course_name && !inPane ? { href: `#/course/${f.course_id}/files`, text: f.course_name, after: f.folder ? ` / ${f.folder}` : "" } : null,
      title: f.name, level: inPane ? "h2" : "h1",
      badge, facts, actions: [first, ...actions],
    }), older];
  const preview = present ? await filePreview(id, dl.kind) : null;  // can take long
  if (gone()) return false;
  fill(box, head,
    present ? preview : dl ? empty("The downloaded copy is missing. Download it again.") : f.locked ? null : empty("Download the file to read it here."));
  return true;
}

// A click on a link in a PDF would put that address where the app is, whatever it is. Firefox's PDF viewer works in a
// sandbox that forbids it. Chrome's doesn't: there the browser asks before it leaves the app (losesSomething in main.js).
const pdfSandbox = (globalThis.browser ?? globalThis.chrome).runtime.getURL("").startsWith("moz-extension:")
  ? "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals" : null;

function pdfFrame(src, title) {
  return [el("iframe", { class: "pdf", src: `${src}#view=FitH`, title, sandbox: pdfSandbox }),
    el("p", { class: "muted small pdf-note" }, "To follow a link in the PDF, hold Ctrl (⌘ on a Mac) and click it. It opens in a new tab.")];
}

// PDFs, pictures and text, shown from the stored bytes. null for the other kinds.
async function plainPreview(path, kind, title) {
  if (!["pdf", "image", "text"].includes(kind)) return null;
  try {
    if (kind === "text") {
      const blob = await (await backend).fileBlob(path);
      return blob ? el("pre", { class: "text-file" }, await blob.text()) : empty("The downloaded copy is missing. Download it again.");
    }
    const src = await fileUrl(path);
    if (!src) return empty("The downloaded copy is missing. Download it again.");
    return kind === "pdf" ? pdfFrame(src, title) : el("img", { class: "preview", src, alt: "" });
  } catch (e) {
    return el("p", { class: "error" }, e.message);
  }
}

async function filePreview(id, kind) {
  const plain = await plainPreview(`/files/${id}/view`, kind, "PDF");
  if (plain) return plain;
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
  let last = null;  // the file asked for last: a slower one before it isn't shown any more
  const open = async (entry) => {
    last = entry;
    fill(viewer, el("h3", {}, entry.name.split("/").pop()), el("p", { class: "muted" }, "Loading…"));
    let body = await plainPreview(`/files/${id}/zip/${entry.index}`, entry.kind, entry.name);
    if (entry.kind === "office") {
      try { body = contentFrame((await api(`/api/file/render?id=${id}&entry=${entry.index}`)).html, "Empty."); }
      catch (e) { body = el("p", { class: "error" }, e.message); }
    }
    if (last !== entry) return;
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

// "Show in folder": the app's copy lives inside the browser, so a copy is saved in Downloads/EasyCanvas/<course> the first
// time (and again when it's gone or the file changed), and then shown there.
// In localStorage: { "<file id>|<fetched at>": { id: the browser's download id, filename: where it was saved } }.
// Firefox numbers downloads from 1 again each time it starts, so an id alone can mean another file.
const savedCopies = "savedCopies";

// A name every system and browser takes: no invisible or special characters, no spaces or dots at the ends, no names
// Windows keeps for itself (con, com1 ...), at most 80 characters.
function folderName(text, otherwise = "Course") {
  const clean = text.replace(/\p{Cf}/gu, "").replace(/[\p{Zs}\t\r\n\u2028\u2029]+/gu, " ").replace(/[<>:"/\\|?*~\p{Cc}\p{Cs}]/gu, "_");
  const short = [...clean.replace(/^[.\s]+/, "")].slice(0, 80).join("").replace(/[.\s]+$/, "");
  return short.replace(/^(con|prn|aux|nul|com\d|lpt\d)(?=\s*(\.|$))/i, "_$&") || otherwise;
}

// The same for a file: only the part before the extension is made shorter
function fileName(text) {
  const [, stem, ext] = text.trim().match(/^(.*?)(\.[a-z0-9]{1,10})?$/is);
  return folderName(stem, "file") + (ext || "");
}

async function showInFolder(f) {
  const ext = globalThis.browser ?? globalThis.chrome;
  const key = `${f.id}|${f.download.fetched_at}`;
  let known = {};
  try { known = JSON.parse(localStorage.getItem(savedCopies)) || {}; } catch (e) { /* not ours */ }
  if (known[key]?.filename) {
    const [item] = await ext.downloads.search({ id: known[key].id });
    if (item && item.filename === known[key].filename && item.exists && item.state === "complete") { await ext.downloads.show(item.id); return; }
  }
  const { id, filename } = await saveCopy(`/files/${f.id}/view`, f.name, f.course_name);
  localStorage.setItem(savedCopies, JSON.stringify({ ...known, [key]: { id, filename } }));
  await ext.downloads.show(id);
}

// Starts the download that saves a copy. Browsers refuse some names (and kinds, such as .url): then a plain one is used.
async function startCopy(url, folder, name, plain) {
  const ext = globalThis.browser ?? globalThis.chrome;
  let refused;
  for (const n of [name, plain, `${plain}.download`]) {
    try {
      return await ext.downloads.download({ url, filename: `EasyCanvas/${folder}/${n}`, conflictAction: "uniquify", saveAs: false });
    } catch (e) { refused ||= e; }
  }
  throw refused;
}

// Saves a copy of stored bytes in Downloads/EasyCanvas/<course>. Resolves to the browser's download (its id and filename),
// once it's there.
async function saveCopy(path, name, course) {
  const ext = globalThis.browser ?? globalThis.chrome;
  const url = await fileUrl(path);
  if (!url) throw new Error("This copy is missing.");
  const good = fileName(name), plain = `file-${path.match(/\d+/)[0]}${good.match(/\.[a-z0-9]{1,10}$/i)?.[0] || ""}`;
  const id = await startCopy(url, folderName(course || "Course"), good, plain);
  let item;
  for (let i = 0; i < 100; i++) {  // it's a copy on the same computer: done in a moment
    [item] = await ext.downloads.search({ id });
    if (item?.state === "complete") return item;
    if (!item || item.state === "interrupted") throw new Error("The browser couldn't save the file.");
    await new Promise((r) => setTimeout(r, 100));
  }
  return item;
}

// Ask, then remove the app's downloaded copies. Resolves to true when done.
async function deleteDownloads(ids, what) {
  if (!await ask(`Delete ${what}?\n\nIt can't be brought back, but you can download it again from Canvas while the file is there. Copies you saved with “Show in folder” stay.`, { ok: "Delete", danger: true })) return false;
  const r = await post("/api/download/delete", { file_ids: ids, confirm: true });
  for (const id of ids) dropFileUrls(`/files/${id}/`);
  state.updated = (await api("/api/updated")).files;
  if (r.problems.length) await tell("Some files couldn't be deleted\n\n" + r.problems.join("\n"));
  return true;
}
