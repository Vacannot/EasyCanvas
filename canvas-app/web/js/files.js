"use strict";
// files.js: A file's page and what it shows (PDF, pictures, text, Office files, zips).

// ---------- files ----------
async function renderFile(id) {
  fill(main(), el("p", { class: "muted" }, "Loading…"));
  let f;
  try {
    f = await api(`/api/file?id=${id}`);
  } catch (e) {
    fill(main(), el("p", { class: "error" }, e.message));
    return;
  }
  if (location.hash !== `#/file/${id}`) return;
  if (f.course_id) renderCourses(f.course_id);
  const dl = f.download;
  const fetchIt = async () => {
    await post("/api/download", { file_id: id });
    delete state.material[f.course_id];
    state.updated = (await api("/api/updated")).files;
    renderFile(id);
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
  if (f.canvas_url) actions.push(outLink(f.canvas_url, "Open in Canvas"));
  fill(main(),
    f.course_name ? el("div", { class: "crumbs" }, el("a", { href: `#/course/${f.course_id}/files` }, f.course_name),
                       f.folder ? ` / ${f.folder}` : "") : null,
    el("h1", {}, f.name, f.updated ? el("span", { class: "badge s-updated" }, "updated in Canvas") : null),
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
