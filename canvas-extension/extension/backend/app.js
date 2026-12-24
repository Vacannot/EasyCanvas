// app.js: what each /api/... address answers (a port of canvas-app/app.py). The page asks through main.js.
import * as aiFiles from "./ai_files.js";
import * as aiObligation from "./ai_obligation.js";
import * as ai from "./ai.js";
import * as changes from "./changes.js";
import * as content from "./content.js";
import * as filetext from "./filetext.js";
import { AIError, CanvasError, FileError, GroupError, HandInError, OfficeError, QuizError, SetupError, SignInError, StoreError } from "./errors.js";
import { viewKind } from "./files.js";
import { escapeHTML } from "./html.js";
import * as importer from "./importer.js";
import * as obligation from "./obligation.js";
import * as relevance from "./relevance.js";
import * as zipnames from "./zipnames.js";

export const DEFAULT_BASE_URL = "https://canvas.chalmers.se";
export const SIGNED_OUT = "You're signed out of Canvas. Sign in to Canvas in this browser, then try again.";
const TASK_DOWNLOAD_MAX = 40;
const NO_TASK = "This task isn't in the app. Sync, then try again.";

const isInt = Number.isInteger;
const isStr = (x) => typeof x === "string";
const pick = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k] ?? null]));
const int = (query, name) => {
  const value = query.get(name) ?? "";
  return /^\d+$/.test(value) ? Number(value) : null;
};

export function cleanBaseUrl(url) {
  let text = String(url || "").trim().replace(/\/+$/, "");
  if (text && !text.includes("://")) text = `https://${text}`;
  let u = null;
  try { u = new URL(text); } catch { /* said below */ }
  // plain http only on this computer (a Canvas of your own, and the tests' fake one)
  const secure = u?.protocol === "https:" || (u?.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname));
  if (!secure || !/\.|^localhost$/.test(u.hostname) || u.pathname !== "/" || u.search || u.hash || u.username) {
    throw new SetupError("The Canvas address must look like https://canvas.yourschool.se (https, no path).");
  }
  return `${u.protocol}//${u.host}`;
}

// The page and the frames show these; everything else is only ever handed over as plain bytes to save.
const PICTURES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp" };
export function safeType(name) {
  const kind = viewKind(name);
  if (kind === "pdf") return "application/pdf";
  if (kind === "image") return PICTURES[name.split(".").pop().toLowerCase()] || "application/octet-stream";
  return kind === "text" ? "text/plain;charset=utf-8" : "application/octet-stream"; // never HTML or SVG: nothing in it can run
}

export class App {
  // parts: { cache, syncer, files, groups, quizzes, handin, ranker, placer, classifier, textClient, makeApi(baseUrl), env }
  // env: what only a browser knows: { version, hasPermission(baseUrl) }
  constructor(parts) {
    Object.assign(this, parts);
    this.baseUrl = this.cache.getState("base_url") || DEFAULT_BASE_URL;
    this.syncer.baseUrl = this.baseUrl;
    this.quizzes.clean = (html) => this.clean(html); // question texts are cleaned like every other Canvas text
  }

  // ---------- Canvas HTML ----------
  // Points Canvas links in cleaned HTML at the app's own views (see content.clean)
  resolver() {
    const { cache } = this;
    const courses = new Set(cache.courses().map((c) => c.id));
    const here = (hash) => `/index.html${hash}`;
    return (info, use) => {
      let { kind } = info;
      if (kind === "module_item") {
        const it = cache.moduleItem(info.id);
        if (!it) return null;
        if (it.type === "File") info = { kind: "file", course_id: it.course_id, id: it.content_id };
        else if (it.type === "Page") info = { kind: "page", course_id: it.course_id, url: it.page_url };
        else if (["Assignment", "Quiz", "Discussion"].includes(it.type)) info = { kind: it.type.toLowerCase(), course_id: it.course_id, id: it.content_id };
        else return null;
        kind = info.kind;
      }
      if (kind === "file") {
        if (use === "image") {
          if (info.source) this.files.rememberSource(info.id, info.source);
          return `/files/${info.id}/image${info.course_id ? `?course=${info.course_id}` : ""}`;
        }
        // a file the app doesn't list (hidden from students, another course's) opens in Canvas instead
        return cache.file(info.id) ? here(`#/file/${info.id}`) : null;
      }
      if (use === "image") return null;
      if (kind === "page" && courses.has(info.course_id)) return here(`#/course/${info.course_id}/page/${encodeURIComponent(info.url)}`);
      if (["assignment", "quiz", "discussion"].includes(kind)) {
        const task = cache.findTask(kind, info.id);
        if (task) return here(`#/task/${task}`);
        if (kind === "quiz" && cache.quiz(info.id)) return here(`#/quiz/${info.id}`);
        if (kind === "discussion" && cache.discussion(info.id)) return here(`#/discussion/${info.id}`);
      }
      return null;
    };
  }

  clean(body) { return content.clean(body, this.baseUrl, this.resolver()); }

  // ---------- requests from the page ----------
  async request(method, path, body = null) {
    const url = new URL(path, "http://app.invalid");
    const handler = (method === "POST" ? App.POST : App.GET)[url.pathname];
    if (!handler) return { status: 404, body: { error: "The app doesn't know this request. Reload the page." } };
    try {
      const [status, out] = await handler(this, url.searchParams, body);
      return { status, body: structuredClone(out) }; // the page can't change the cache through an answer
    } catch (e) {
      if (e instanceof SignInError) {
        this.signedOut = true;
        return { status: 401, body: { error: SIGNED_OUT, signed_out: true } };
      }
      console.error(`${url.pathname}: ${e.name}`); // the name only: a message could quote course content
      if (e instanceof StoreError) return { status: 500, body: { error: e.message } }; // for the user as it is
      return { status: 500, body: { error: `${e.name}: ${e.message}` } };
    }
  }

  // Bytes for the page: "/files/7/view", "/files/7/image?course=1", "/files/7/zip/2", "/files/7/old/0". A Blob, or null.
  async fileBlob(path) {
    const m = path.match(/^\/files\/(\d+)\/(?:(view)|(image)(?:\?course=(\d+))?|zip\/(\d+)|old\/(\d+))$/);
    if (!m) return null;
    const id = Number(m[1]);
    if (m[3]) {
      try { return await this.files.picture(id, m[4] ? Number(m[4]) : null); } catch { return null; } // shows as missing
    }
    if (m[6]) {
      const old = await this.files.oldCopy(id, Number(m[6]));
      return old && new Blob([old.blob], { type: safeType(old.name) });
    }
    const blob = await this.files.localBlob(id);
    if (!blob) return null;
    if (m[2]) return new Blob([blob], { type: safeType(this.cache.file(id).download.name) });
    const [name, bytes] = await this.textClient.zipRead(blob, Number(m[5]));
    return new Blob([bytes], { type: safeType(name) });
  }

  // ---------- a task's material ----------
  taskMaterial(task, graph = null) {
    const material = relevance.suggest(task, graph || this.cache.courseGraph(task.course_id));
    const downloads = this.cache.downloads();
    for (const c of [...material.main, ...material.maybe]) if (c.type === "file") c.downloaded = downloads.has(c.id);
    aiFiles.addToMaterial(this.cache, task, material, downloads); // only for opted-in courses
    return material;
  }

  // The files a task's material lists show, Map(file id -> entry), the main list first. state: "new", "updated" (newer in
  // Canvas), "have" (downloaded, up to date) or "locked".
  taskFiles(task) {
    const graph = this.cache.courseGraph(task.course_id);
    const material = this.taskMaterial(task, graph);
    const sizes = new Map(graph.files.map((f) => [f.id, f.size]));
    const out = new Map();
    for (const [group, main] of [[material.main, true], [[...material.maybe, ...(material.ai || [])], false]]) {
      for (const c of group) {
        if (c.type !== "file" || out.has(c.id)) continue;
        const f = this.cache.file(c.id) || {};
        const present = Boolean(f.download) && this.files.present(c.id);
        const state = c.locked || f.locked ? "locked" : !present ? "new" : f.updated ? "updated" : "have";
        out.set(c.id, { id: c.id, name: c.name, size: sizes.get(c.id) ?? null, main, state, ai: Boolean(c.ai_link) });
      }
    }
    return out;
  }

  // The rules' candidates for a task, with module names and a line of page text for the AI
  async aiCandidates(task) {
    const graph = this.cache.courseGraph(task.course_id);
    const material = relevance.suggest(task, graph, true);
    const modules = new Map(graph.modules.map((m) => [m.id, m.name]));
    const folders = new Map(graph.files.map((f) => [f.id, f.folder || ""]));
    const inside = new Map(graph.files.filter((f) => f.zip_names?.length).map((f) => [f.id, f.zip_names]));
    const where = new Map();
    const keyOf = (type, id) => `${type}:${id}`;
    for (const it of graph.items) {
      const key = it.type === "File" ? keyOf("file", it.content_id) : it.type === "Page" ? keyOf("page", it.page_url) : null;
      const name = modules.get(it.module_id);
      if (!key || !name) continue;
      if (!where.has(key)) where.set(key, []);
      if (!where.get(key).includes(name)) where.get(key).push(name);
    }
    // files the AI linked to this task before (ai_files.js) take part, also when the rules don't know them
    const links = new Map(aiFiles.linksFor(this.cache, task).map((ln) => [ln.file_id, ln]));
    const known = new Set(material.all.slice(0, ai.MAX_CANDIDATES).filter((c) => c.type === "file").map((c) => c.id));
    const extra = [...links].filter(([id]) => !known.has(id)).slice(0, Math.floor(ai.MAX_CANDIDATES / 2))
      .map(([id, ln]) => ({ type: "file", id, name: ln.name, score: 0, reasons: [], locked: Boolean(ln.locked) }));
    const cands = [...material.all.slice(0, ai.MAX_CANDIDATES - extra.length), ...extra];
    const bodies = this.cache.pageBodies(task.course_id, cands.filter((c) => c.type === "page").map((c) => c.url));
    const downloads = this.cache.downloads();
    const reads = aiFiles.readsFiles(this.cache, task.course_id);
    for (const c of cands) {
      if (c.type === "file" && links.has(c.id)) c.ai_link = links.get(c.id).reason || aiFiles.NO_REASON;
      c.modules = where.get(c.type === "file" ? keyOf("file", c.id) : keyOf("page", c.url)) || [];
      if (c.type === "page") {
        const text = [...content.text(bodies.get(c.url) || "")];
        c.excerpt = text.slice(0, ai.MAX_EXCERPT).join("") + (text.length > ai.MAX_EXCERPT ? "…" : "");
        continue;
      }
      c.downloaded = downloads.has(c.id);
      if (folders.get(c.id)) c.folder = folders.get(c.id);
      if (inside.has(c.id)) c.contains = zipnames.summary(inside.get(c.id));
      if (reads && c.downloaded && filetext.readable(c.name)) { // only with the course's file opt-in
        const text = await this.files.text(c.id, ai.MAX_FILE_EXCERPT);
        if (text) c.excerpt = text;
      }
    }
    return cands;
  }

  quizOut(q) {
    return {
      ...pick(q, ["id", "course_id", "course_name", "title", "quiz_type", "due_at", "unlock_at", "lock_at", "time_limit",
                  "allowed_attempts", "question_count", "points", "assignment_id", "html_url"]),
      locked: Boolean(q.locked), results: q.results || [], description: this.clean(q.description || ""),
    };
  }

  // A discussion thread as one cleaned HTML document: each reply with its author and date
  threadHtml(view) {
    const names = new Map((view?.participants || []).map((p) => [p.id, p.display_name]));
    const entry = (e) => {
      const body = e.deleted ? '<p class="deleted">(deleted)</p>' : this.clean(e.message || "");
      const who = escapeHTML(names.get(e.user_id) || "Someone");
      const when = escapeHTML((e.created_at || "").slice(0, 16).replace("T", " "));
      const replies = (e.replies || []).map(entry).join("");
      return `<div class="entry"><p class="who"><b>${who}</b> <span>${when}</span></p>${body}` +
        `${replies ? `<div class="replies">${replies}</div>` : ""}</div>`;
    };
    return (view?.view || []).map(entry).join("");
  }
}

const pickTrue = (e, flags) => Object.fromEntries(flags.filter((k) => e[k]).map((k) => [k, true]));
const bad = (error) => [400, { error }];
const conflict = (error) => [409, { error }];
const notFound = (error) => [404, { error }];

// Runs something that talks to Canvas; the errors the user should read become a 409 (or 502 from Canvas itself)
async function talk(run, Expected, canvasText = (e) => `Canvas returned an error: ${e.message}`) {
  try {
    return [200, await run()];
  } catch (e) {
    // finished, refused, unsure: what became of a quiz answer (quizzes.js), for the page
    if (e instanceof Expected) return [409, { error: e.message, ...pickTrue(e, ["finished", "refused", "unsure"]) }];
    if (e instanceof SetupError) return conflict(e.message); // somebody else is signed in to Canvas (identity.js)
    if (e instanceof CanvasError) return [502, { error: canvasText(e) }];
    throw e; // SignInError: see request()
  }
}

// ---------- GET ----------
App.GET = {
  "/api/status": async (app) => {
    const sync = app.syncer.status();
    const connected = Boolean(app.cache.getState("account"));
    const needed = !connected ? "missing" : (await app.env.hasPermission(app.baseUrl)) ? null : "permission";
    return [200, { sync, base_url: app.baseUrl, version: app.env.version, signed_out: Boolean(sync.needs_login || app.signedOut),
                   account: app.cache.getState("account")?.name || null, data_version: app.syncer.dataVersion, setup: { needed } }];
  },
  "/api/search": async (app, query) => {
    const text = (query.get("q") || "").slice(0, 200);
    return [200, { q: text, results: app.cache.search(text, int(query, "course_id")) }];
  },
  "/api/courses": async (app) => [200, { courses: app.cache.courses() }],
  "/api/tasks": async (app, query) => {
    if (query.has("course_id") && int(query, "course_id") === null) return bad("course_id must be a number");
    return [200, { tasks: app.cache.tasks(int(query, "course_id")) }];
  },
  "/api/material": async (app, query) => {
    const course = int(query, "course_id");
    return course === null ? bad("course_id must be a number") : [200, app.cache.material(course)];
  },
  "/api/announcements": async (app, query) => {
    const limit = query.get("limit") ?? "50";
    if (!/^\d+$/.test(limit)) return bad("limit must be a number");
    return [200, { announcements: app.cache.announcements(query.get("since"), Math.min(Number(limit), 500)) }];
  },
  "/api/announcement": async (app, query) => {
    const row = app.cache.announcement(int(query, "id"));
    if (!row) return notFound("No such announcement.");
    return [200, { ...pick(row, ["id", "course_id", "title", "posted_at", "author", "html_url"]), html: app.clean(row.message) }];
  },
  "/api/page": async (app, query) => {
    const course = int(query, "course_id"), url = query.get("url");
    const page = course !== null && url ? app.cache.page(course, url) : null;
    if (!page) return notFound("This page isn't in the app. Sync, then try again.");
    return [200, { ...pick(page, ["course_id", "course_name", "url", "title", "updated_at", "html_url"]),
                   locked: Boolean(page.locked), fetched: page.body !== null && page.body !== undefined, html: app.clean(page.body || "") }];
  },
  "/api/groups": async (app, query) => [200, { groups: app.cache.groups(int(query, "course_id")) }],
  "/api/people": async (app, query) => {
    const course = int(query, "course_id");
    if (course === null) return bad("course_id must be a number");
    const [people, fetched_at] = app.cache.people(course);
    return [200, { people, fetched_at }];
  },
  "/api/quiz/status": (app, query) => talk(() => app.quizzes.status(int(query, "id") ?? -1), QuizError),
  "/api/quiz/attempt": (app, query) => talk(() => app.quizzes.attempt(int(query, "id") ?? -1), QuizError),
  "/api/quiz/time": (app, query) => talk(() => app.quizzes.time(int(query, "id") ?? -1, int(query, "attempt") ?? -1), QuizError),
  "/api/quiz/review": (app, query) => talk(() => app.quizzes.review(int(query, "id") ?? -1, int(query, "attempt") ?? -1), QuizError),
  "/api/syllabus": async (app, query) => {
    const course = int(query, "course_id");
    return [200, { course_id: course, html: app.clean((course !== null && app.cache.syllabus(course)) || "") }];
  },
  "/api/quiz": async (app, query) => {
    const q = app.cache.quiz(int(query, "id") ?? -1);
    if (!q) return notFound("This quiz isn't in the app. Sync, then try again.");
    return [200, { ...app.quizOut(q), task_id: q.assignment_id && app.cache.task(q.assignment_id) ? q.assignment_id : null }];
  },
  "/api/discussion": async (app, query) => {
    const d = app.cache.discussion(int(query, "id") ?? -1);
    if (!d) return notFound("This discussion isn't in the app. Sync, then try again.");
    return [200, {
      ...pick(d, ["id", "course_id", "course_name", "title", "author", "posted_at", "last_reply_at", "reply_count", "unread_count", "assignment_id", "html_url"]),
      locked: Boolean(d.locked), message: app.clean(d.message || ""), thread_hidden: d.view === "" && d.reply_count > 0,
      thread: d.view ? app.threadHtml(d.view) : "",
      task_id: d.assignment_id && app.cache.task(d.assignment_id) ? d.assignment_id : null,
    }];
  },
  "/api/task": async (app, query) => {
    const task = app.cache.task(int(query, "id") ?? -1);
    if (!task) return notFound(NO_TASK);
    const raw = task.raw || {};
    const sub = task.submission_raw || raw.submission || {};
    const out = pick(task, ["id", "course_id", "course_name", "course_code", "name", "kind", "due_at", "unlock_at", "lock_at", "points",
                            "status", "score", "grade", "submitted_at", "html_url", "quiz_id", "discussion_id", "obligation", "group_name"]);
    Object.assign(out, {
      hand_in: task.hand_in || [], late: Boolean(task.late), locked: Boolean(task.locked),
      allowed_attempts: raw.allowed_attempts ?? null, grading_type: raw.grading_type ?? null,
      lock_explanation: content.text(raw.lock_explanation) || null, hidden: app.cache.hidden().tasks.includes(task.id),
      description: app.clean(raw.description || ""),
      rubric: (raw.rubric || []).map((c) => ({
        id: c.id ?? null, description: c.description || "", long_description: c.long_description || "", points: c.points ?? null,
        ratings: (c.ratings || []).map((r) => ({ id: r.id ?? null, description: r.description || "", points: r.points ?? null,
                                                 long_description: r.long_description || "" })),
      })),
    });
    const quiz = app.cache.quizForTask(task.id); // a graded quiz is also a task
    out.quiz = quiz ? app.quizOut(quiz) : null;
    if (task.kind === "discussion" && task.discussion_id && app.cache.discussion(task.discussion_id)) out.discussion_view = task.discussion_id;
    const fileName = (a) => a.display_name || a.filename;
    out.submission = {
      state: sub.workflow_state ?? null, submitted_at: sub.submitted_at ?? null, late: Boolean(sub.late), missing: Boolean(sub.missing),
      excused: Boolean(sub.excused), attempt: sub.attempt ?? null, score: sub.score ?? null, grade: sub.grade ?? null,
      graded_at: sub.graded_at ?? null, type: sub.submission_type ?? null,
      url: sub.submission_type === "online_url" && /^https?:\/\//i.test(sub.url || "") ? sub.url : null,
      body: sub.body ? app.clean(sub.body) : null,
      files: (sub.attachments || []).map((a) => ({ name: fileName(a), size: a.size ?? null })),
      comments: (sub.submission_comments || []).map((c) => ({ author: c.author_name ?? null, created_at: c.created_at ?? null,
                                                              comment: c.comment || "", files: (c.attachments || []).map(fileName) })),
      rubric: Object.fromEntries(Object.entries(sub.rubric_assessment || {})
        .map(([id, v]) => [id, { points: v.points ?? null, rating_id: v.rating_id ?? null, comments: v.comments || "" }])),
      canvas_url: task.html_url && sub.user_id ? `${task.html_url}/submissions/${sub.user_id}` : null,
    };
    out.material = app.taskMaterial(task);
    out.ai_ready = ai.publicSettings(app.cache).ready;
    return [200, out];
  },
  "/api/file": async (app, query) => {
    const f = app.cache.file(int(query, "id") ?? -1);
    if (!f) return notFound("This file isn't in the app's list.");
    const dl = f.download;
    return [200, {
      ...pick(f, ["id", "course_id", "course_name", "name", "folder", "size", "content_type", "created_at", "updated_at", "modified_at", "updated"]),
      locked: Boolean(f.locked), canvas_url: f.course_url ? `${f.course_url}/files/${f.id}` : null,
      download: !dl ? null : { fetched_at: dl.fetched_at, size: dl.size, present: app.files.present(f.id), kind: viewKind(dl.name),
                               old_copies: dl.old_copies.length,
                               old: dl.old_copies.map((o) => pick(o, ["name", "size", "fetched_at"])) },
    }];
  },
  "/api/file/render": async (app, query) => {
    // a downloaded Word, PowerPoint or Excel file (or one inside a downloaded zip) as cleaned HTML
    const id = int(query, "id"), entry = int(query, "entry");
    const blob = id === null ? null : await app.files.localBlob(id);
    if (!blob) return notFound("This file isn't downloaded.");
    return talk(async () => {
      let source = blob, { name } = app.cache.file(id).download;
      if (entry !== null) [name, source] = await app.textClient.zipRead(blob, entry);
      return { html: app.clean(await app.textClient.render(source, name)) };
    }, OfficeError);
  },
  "/api/file/zip": async (app, query) => {
    const id = int(query, "id");
    const blob = id === null ? null : await app.files.localBlob(id);
    if (!blob) return notFound("This file isn't downloaded.");
    return talk(async () => {
      const entries = await app.textClient.zipEntries(blob);
      return { entries: entries.map((e) => ({ ...e, kind: viewKind(e.name) })) };
    }, OfficeError);
  },
  "/api/updated": async (app) => [200, { files: app.cache.updatedFiles() }],
  "/api/hidden": async (app) => [200, app.cache.hidden()],
  "/api/downloads": async (app) => {
    // everything you downloaded, biggest first, for Settings > Downloaded files
    const names = app.cache.courseNames();
    const files = [...app.cache.downloads().values()].map((d) => ({
      file_id: d.file_id, name: d.name, course_id: d.course_id, course: names.get(d.course_id) ?? null, size: d.size,
      fetched_at: d.fetched_at, old_copies: (d.old_copies || []).length, present: app.files.present(d.file_id) }));
    files.sort((a, b) => (b.size || 0) - (a.size || 0) || (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1));
    return [200, { files }];
  },
  "/api/task/files": async (app, query) => {
    // what "Download all material…" offers for a task
    const task = app.cache.task(int(query, "id") ?? -1);
    return task ? [200, { task_id: task.id, max: TASK_DOWNLOAD_MAX, files: [...app.taskFiles(task).values()] }] : notFound(NO_TASK);
  },
  "/api/handin": (app, query) => talk(() => app.handin.options(int(query, "task_id") ?? -1), HandInError, refusedText),
  ...ai.GET, ...aiFiles.GET, ...aiObligation.GET, ...changes.GET,
};

const refusedText = (e) => `Canvas refused: ${e.message}. Nothing more was sent; check the task in Canvas.`;

// ---------- POST ----------
App.POST = {
  // Connect to Canvas (first start, or another school): checks that this browser is signed in there
  "/api/setup": async (app, query, body) => {
    let baseUrl;
    try { baseUrl = cleanBaseUrl(body?.base_url || app.baseUrl); } catch (e) { return bad(e.message); }
    if (!await app.env.hasPermission(baseUrl)) return conflict(`The browser hasn't allowed the app to read ${baseUrl}. Press Connect again and allow it.`);
    let me;
    try {
      me = await app.makeApi(baseUrl).get("users/self");
    } catch (e) {
      if (e instanceof SignInError) return [401, { error: `You're not signed in to ${baseUrl} in this browser yet.`, signed_out: true }];
      if (!(e instanceof CanvasError)) throw e;
      return bad(e.status === "network error" ? `Couldn't reach ${baseUrl}. Check the address and your internet connection.`
        : `Canvas answered with an error (${e.status}). Check the address, or try again later.`);
    }
    if (!me?.id) return bad(`${baseUrl} didn't answer like Canvas. Check the address.`);
    const before = app.cache.getState("account");
    const name = me.short_name || me.name || "you";
    if (before && (before.id !== me.id || app.baseUrl !== baseUrl)) {
      return conflict(`You're signed in to ${baseUrl} as ${name}, but the app holds ${before.name}'s courses from ${app.baseUrl}. ` +
        "Sign in with that account, or use Settings → Forget my data first.");
    }
    await app.cache.setState("base_url", baseUrl);
    await app.cache.setState("account", { id: me.id, name });
    app.baseUrl = app.syncer.baseUrl = baseUrl;
    app.signedOut = false;
    app.syncer.start();
    return [200, { ok: true, name, base_url: baseUrl }];
  },
  "/api/forget": async (app, query, body) => {
    if (body?.confirm !== true) return bad("send confirm: true");
    if (app.syncer.status().running) return conflict("A sync is running. Wait for it to finish, then try again.");
    await app.cache.clear();
    await app.files.reload();
    app.syncer.reset();
    app.baseUrl = app.syncer.baseUrl = DEFAULT_BASE_URL;
    app.signedOut = false;
    return [200, { ok: true, problems: [] }];
  },
  "/api/import": importer.apiImport,
  "/api/sync": async (app) => {
    app.signedOut = false;
    const started = app.syncer.start();
    return [202, { started, sync: app.syncer.status() }];
  },
  "/api/people/fetch": async (app, query, body) => {
    if (!isInt(body?.course_id)) return bad("course_id must be a number");
    return talk(async () => ({ count: await app.groups.fetchPeople(body.course_id) }), GroupError);
  },
  // Join or leave a group: one of the changes the app makes in Canvas. The page asks first.
  "/api/group": async (app, query, body) => {
    if (!isInt(body?.group_id) || !["join", "leave"].includes(body.action) || body.confirm !== true) {
      return bad("need group_id, action (join or leave) and confirm: true");
    }
    return talk(async () => ({ ok: true, group: await app.groups[body.action](body.group_id) }), GroupError);
  },
  "/api/quiz/start": async (app, query, body) => (isInt(body?.quiz_id)
    ? talk(() => app.quizzes.start(body.quiz_id, body.confirm === true), QuizError) : bad("need quiz_id")),
  // attempt: the one the page shows. Another one may be open by now, and must not get its answers or be turned in.
  "/api/quiz/answer": async (app, query, body) => (isInt(body?.quiz_id) && isInt(body.attempt)
    ? talk(() => app.quizzes.answer(body.quiz_id, body.attempt, body.answers), QuizError) : bad("need quiz_id and attempt")),
  "/api/quiz/turn-in": async (app, query, body) => (isInt(body?.quiz_id) && isInt(body.attempt)
    ? talk(() => app.quizzes.turnIn(body.quiz_id, body.attempt, body.confirm === true), QuizError) : bad("need quiz_id and attempt")),
  // Rank a task's material with the AI the user set up. The rules' lists stay if this fails.
  "/api/rank": async (app, query, body) => {
    const task = app.cache.task(isInt(body?.task_id) ? body.task_id : -1);
    if (!task) return notFound(NO_TASK);
    const now = ai.publicSettings(app.cache);
    if (!now.ready) return conflict("Set up AI ranking in Settings first.");
    if (!now.agreed) {
      if (body.agree !== true) return [409, { needs_agreement: true, note: now.note }];
      await ai.agree(app.cache);
    }
    try {
      const [material, info] = await app.ranker.rank(task, task.raw?.description || "", await app.aiCandidates(task), relevance.MAIN, body.fresh === true);
      return [200, { material, ...info }];
    } catch (e) {
      if (e instanceof AIError) return [502, { error: e.message }];
      throw e;
    }
  },
  "/api/download": async (app, query, body) => {
    if (!isInt(body?.file_id)) return bad("file_id must be a number");
    const [status, out] = await talk(() => app.files.download(body.file_id), FileError);
    return status === 200 ? App.GET["/api/file"](app, new URLSearchParams({ id: body.file_id })) : [status, out];
  },
  // Remove your downloaded copies. Needs confirm: true.
  "/api/download/delete": async (app, query, body) => {
    const ids = body?.file_ids;
    if (!Array.isArray(ids) || !ids.length || !ids.every(isInt)) return bad("need file_ids (a list of numbers)");
    if (body.confirm !== true) return bad("need confirm: true");
    let removed = 0;
    const problems = [];
    for (const id of ids) {
      try { removed += (await app.files.delete(id)).removed; } catch (e) { problems.push(e.message); }
    }
    return [200, { removed, trashed: false, problems }];
  },
  "/api/task/download": async (app, query, body) => {
    // Files from one task's material: {task_id, file_ids, confirm: true}. Every id must be listed for that task, or
    // nothing is fetched. The page sends one id per request (progress, Stop). A file that fails doesn't stop the rest.
    const { task_id: taskId, file_ids: ids } = body || {};
    if (!isInt(taskId) || !Array.isArray(ids) || !ids.length || !ids.every(isInt)) return bad("need task_id and file_ids (a list of numbers)");
    if (body.confirm !== true) return bad("need confirm: true");
    if (ids.length > TASK_DOWNLOAD_MAX) return bad(`At most ${TASK_DOWNLOAD_MAX} files at a time.`);
    const task = app.cache.task(taskId);
    if (!task) return notFound(NO_TASK);
    const listed = app.taskFiles(task);
    if (ids.some((id) => !listed.has(id))) return bad("Some of these files aren't in this task's material, so nothing was downloaded.");
    const results = [];
    for (const id of new Set(ids)) { // each once, in the page's order
      const entry = listed.get(id);
      const res = { file_id: id, name: entry.name, ok: false, skipped: null, error: null };
      if (entry.state === "locked") res.skipped = "locked";
      else if (entry.state === "have") res.skipped = "already downloaded";
      else {
        try {
          await app.files.download(id);
          res.ok = true;
        } catch (e) {
          if (e instanceof SignInError) throw e;
          res.error = e instanceof CanvasError ? `Canvas returned an error: ${e.message}` : e.message;
        }
      }
      results.push(res);
    }
    return [200, { results, downloaded: results.filter((r) => r.ok).length }];
  },
  // Your own name for a course, only in the app ("" goes back to Canvas's name)
  "/api/rename": async (app, query, body) => {
    if (!isInt(body?.course_id) || !isStr(body.name)) return bad("need course_id and name");
    const name = body.name.split(/\s+/).filter(Boolean).join(" ");
    if ([...name].length > 80) return bad("Keep the name under 80 characters.");
    if (!app.cache.courseNames().has(body.course_id)) return notFound("No such course.");
    await app.cache.setNickname(body.course_id, name || null);
    return [200, { ok: true, name: name || null }];
  },
  // Your own required / optional / bonus for a task, only in the app (label null: back to the rules)
  "/api/obligation": async (app, query, body) => {
    const label = body?.label ?? null;
    if (!isInt(body?.task_id) || (label !== null && !obligation.LABELS.includes(label))) return bad("need task_id and label (required, optional, bonus or null)");
    if (!app.cache.task(body.task_id)) return notFound(NO_TASK);
    await app.cache.setObligation(body.task_id, label);
    return [200, { ok: true, obligation: app.cache.task(body.task_id).obligation }];
  },
  "/api/hide": async (app, query, body) => {
    const hide = body?.hidden ?? true;
    if (!["task", "course"].includes(body?.kind) || !isInt(body.id) || typeof hide !== "boolean") {
      return bad("need kind (task or course), id and hidden (true or false)");
    }
    await app.cache.setHidden(body.kind, body.id, hide);
    return [200, app.cache.hidden()];
  },
  // ---------- handing in (handin.js) ----------
  // A file you picked: {task_id, file: File}. It stays in this browser until you hand in.
  "/api/handin/file": async (app, query, body) => {
    if (!isInt(body?.task_id) || !(body.file instanceof Blob)) return bad("need task_id and file");
    return talk(() => app.handin.addFile(body.task_id, body.file.name || "file", body.file), HandInError, refusedText);
  },
  "/api/handin/remove": async (app, query, body) => {
    if (!isStr(body?.token)) return bad("need token");
    app.handin.removeFile(body.token);
    return [200, { ok: true }];
  },
  // Hand in: {task_id, kind: text|url|files, text, url, files: [tokens], comment, confirm: true}
  "/api/handin": async (app, query, body) => {
    const files = body?.files || [];
    if (!isInt(body?.task_id) || !Array.isArray(files) || !files.every(isStr)) return bad("need task_id (and files as a list of tokens)");
    if (body.confirm !== true) return bad("need confirm: true");
    const { kind, text = null, url = null, comment = null } = body;
    return talk(() => app.handin.submit(body.task_id, kind, { text, url, files, comment, confirm: true }), HandInError, refusedText);
  },
  ...ai.POST, ...aiFiles.POST, ...aiObligation.POST, ...changes.POST,
};
