// handin.js: handing in an assignment from the app: text, a link, or files.
//
// - Before every hand-in the assignment is asked for again (live, not from the cache): what kinds Canvas allows, which
//   file types, attempts left, whether it's locked. Anything Canvas would refuse is refused here first, in plain words.
// - And Canvas is asked who is signed in: work must never be handed in as somebody else (identity.js).
// - The page shows exactly what will be handed in and needs confirm = true (it asks you first).
// - Files: what you pick is kept in memory until you hand in or remove it, a day at most. Then Canvas's three steps:
//   ask for an upload address, send the file there (WITHOUT your login: it's another server), and confirm (with the
//   login, only on Canvas itself).
import * as content from "./content.js";
import { CanvasError, HandInError, SetupError, SignInError } from "./errors.js";
import { escapeHTML, SPACE, strip } from "./html.js";
import { checkPerson, isMine } from "./identity.js";
import * as rows from "./rows.js";

const KINDS = new Map([["text", "online_text_entry"], ["url", "online_url"], ["files", "online_upload"]]);
export const MAX_FILE = 500 * 1024 * 1024; // per file
export const MAX_FILES = 10; // per hand-in
const MAX_TEXT = 512 * 1024; // characters of text
const MAX_COMMENT = 8 * 1024;
export const KEEP_FOR = 24 * 3600 * 1000; // picked files not handed in are dropped after a day
const NOTHING = "Nothing was handed in.", NOT_HANDED_IN = "nothing was handed in";
const NOT_HERE = "This assignment isn't handed in through Canvas, or only in a way the app can't do yet.";

// The usual kinds; for others the browser's own idea of the type is used
const OFFICE = "application/vnd.openxmlformats-officedocument.";
const TYPES = new Map(Object.entries({
  pdf: "application/pdf", zip: "application/zip", doc: "application/msword", xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  docx: `${OFFICE}wordprocessingml.document`, xlsx: `${OFFICE}spreadsheetml.sheet`,
  pptx: `${OFFICE}presentationml.presentation`,
  txt: "text/plain", c: "text/plain", h: "text/plain", csv: "text/csv", html: "text/html", htm: "text/html",
  py: "text/x-python",
  json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  svg: "image/svg+xml",
  mp3: "audio/mpeg", wav: "audio/x-wav", mp4: "video/mp4", mov: "video/quicktime",
}));

const ext = (name) => (name.includes(".") ? name.split(".").pop().toLowerCase() : "");
const asText = (x) => strip(typeof x === "string" ? x : "");
const longerThan = (text, max) => text.length > max && [...text].length > max;
/** What Canvas said about a refusal, without the address in the error. */
const reason = (e) => {
  const said = e.message.split(`${e.url}: `)[1];
  return `error ${e.status}${said ? `: ${said}` : ""}`;
};
const noAnswer = (e) => !Number.isInteger(e.status) || e.status === 0;

/** What you typed, as the simple HTML Canvas stores: paragraphs at blank lines, line breaks kept. */
export function textToHtml(text) {
  const paras = strip(text.replaceAll("\r\n", "\n")).split(new RegExp(`\\n[${SPACE}]*\\n`)).filter(strip);
  return paras.map((p) => `<p>${escapeHTML(p).replaceAll("\n", "<br>")}</p>`).join("");
}

export class HandIn {
  constructor(cache, makeApi) {
    this.cache = cache;
    this.makeApi = makeApi;
    this._picked = new Map(); // token -> {blob, name, size, type, task_id, at}
    this._running = new Set(); // the tasks being handed in right now
  }

  // ---------- what can be handed in ----------
  _task(taskId) {
    const task = this.cache.task(taskId);
    if (!task) throw new HandInError("This task isn't in the app. Sync, then try again.");
    return task;
  }

  _assignment(api, task) {
    return api.get(`courses/${task.course_id}/assignments/${task.id}`, { "include[]": ["submission", "can_submit"] });
  }

  /** What the page needs to know to offer a hand-in, from Canvas's assignment (asked for live). */
  static describe(a, now = Date.now()) {
    const sub = a.submission || {};
    const kinds = [...KINDS].filter(([, type]) => (a.submission_types || []).includes(type)).map(([kind]) => kind);
    const allowed = a.allowed_attempts ?? null, used = sub.attempt || 0;
    const left = allowed === null || allowed === -1 ? null : Math.max(0, allowed - used);
    let whyNot = null;
    if (a.locked_for_user) whyNot = content.text(a.lock_explanation) || "This assignment is locked.";
    else if (!kinds.length) whyNot = NOT_HERE;
    else if (left === 0) whyNot = "You've used all your attempts.";
    else if (a.can_submit === false) whyNot = "Canvas says you can't hand this in now.";
    const due = rows.when(a.due_at);
    return {
      kinds, extensions: (a.allowed_extensions || []).map((e) => e.toLowerCase().replace(/^\.+/, "")),
      attempts_left: left, attempt: used,
      submitted_at: sub.submitted_at ?? null, submitted_type: sub.submission_type ?? null, due_at: a.due_at ?? null,
      late: due !== null && due < now, group: Boolean(a.group_category_id), why_not: whyNot, max_file: MAX_FILE,
      max_files: MAX_FILES,
    };
  }

  async options(taskId) {
    const task = this._task(taskId);
    const api = this.makeApi(), assignment = await this._assignment(api, task);
    // better told now than after you've written something
    if (!isMine(this.cache, assignment.submission)) await checkPerson(this.cache, api, NOT_HANDED_IN);
    return HandIn.describe(assignment);
  }

  // ---------- files you pick, kept here until you hand in ----------
  /** Keeps a file you picked. Returns {token, name, size}. */
  async addFile(taskId, name, blob) {
    this._task(taskId);
    const base = strip(String(name || "").replaceAll("\\", "/").split("/").pop());
    const safe = [...base.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")].slice(0, 200).join("") || "file";
    if (!blob.size) throw new HandInError("This file is empty.");
    if (blob.size > MAX_FILE) {
      throw new HandInError(`This file is too big for the app (over ${MAX_FILE / (1024 * 1024)} MB). ` +
        "Hand it in on Canvas instead.");
    }
    this._expire();
    let copy;
    try { // what you picked, as it is now: the file on your disk may change or go away before you hand in
      copy = new Blob([await blob.arrayBuffer()]);
    } catch { /* said below */ }
    if (copy?.size !== blob.size) throw new HandInError("The file couldn't be read whole. Try again.");
    const token = crypto.randomUUID();
    const { size } = copy;
    this._picked.set(token, { blob: copy, name: safe, size, type: blob.type, task_id: taskId, at: Date.now() });
    setTimeout(() => this._expire(), KEEP_FOR).unref?.(); // (in Node: don't keep the process running for this)
    return { token, name: safe, size };
  }

  removeFile(token) { this._picked.delete(token); }

  _expire() {
    for (const [token, p] of this._picked) if (p.at <= Date.now() - KEEP_FOR) this._picked.delete(token);
  }

  // ---------- handing in ----------
  /** Hands in. Returns {attempt, submitted_at, late, kind, files: [names]}. */
  async submit(taskId, kind, { text = null, url = null, files = [], comment = null, confirm = false } = {}) {
    if (confirm !== true) throw new HandInError("Handing in needs your confirmation.");
    if (!KINDS.has(kind)) throw new HandInError("Choose text, a link or files.");
    const note = asText(comment);
    if (longerThan(note, MAX_COMMENT)) throw new HandInError("The comment is too long.");
    const task = this._task(taskId);
    if (this._running.has(taskId)) {
      throw new HandInError("This task is being handed in already. Wait until that's done.");
    }
    this._running.add(taskId);
    try {
      return await this._submit(task, kind, { text, url, tokens: [...new Set(files || [])], note });
    } finally {
      this._running.delete(taskId);
    }
  }

  async _submit(task, kind, { text, url, tokens, note }) {
    const api = this.makeApi();
    const info = HandIn.describe(await this._assignment(api, task));
    if (info.why_not) throw new HandInError(info.why_not);
    if (!info.kinds.includes(kind)) throw new HandInError("This assignment doesn't take that kind of hand-in.");
    const data = { "submission[submission_type]": KINDS.get(kind) };
    let picked = [];
    if (kind === "text") {
      const typed = asText(text);
      if (!typed) throw new HandInError("Write something to hand in.");
      if (longerThan(typed, MAX_TEXT)) {
        throw new HandInError("The text is too long for the app. Hand it in on Canvas instead.");
      }
      data["submission[body]"] = textToHtml(typed);
    } else if (kind === "url") {
      const link = asText(url);
      if (!/^https?:\/\/[^/?#]/i.test(link)) {
        throw new HandInError("Give a full link that starts with https:// (or http://).");
      }
      data["submission[url]"] = link;
    } else {
      picked = this._files(task, tokens, info.extensions);
      data["submission[file_ids][]"] = await this._uploadAll(api, task, picked);
    }
    if (note) data["comment[text_comment]"] = note;
    await checkPerson(this.cache, api, NOT_HANDED_IN); // the last thing before it: uploads can take a while
    const sent = await this._send(api, task, data);
    // It's handed in: whatever goes wrong from here on must not look as if it wasn't
    for (const token of tokens) this.removeFile(token);
    let sub = sent;
    try { // what Canvas now has, into the cache, so the app shows "submitted" without a sync
      const fresh = await this._assignment(api, task);
      if (!isMine(this.cache, fresh.submission)) throw new HandInError("somebody else is signed in now");
      sub = fresh.submission || sent;
      await this.cache.saveHandin(task.course_id, fresh);
    } catch (e) {
      console.warn(`task ${task.id}: handed in, but reading or saving the result failed (${e.name})`);
    }
    return { attempt: sub?.attempt ?? null, submitted_at: sub?.submitted_at ?? null, late: Boolean(sub?.late), kind,
             files: picked.map((p) => p.name) };
  }

  /** The picked files behind the tokens, checked. */
  _files(task, tokens, extensions) {
    this._expire();
    const picked = tokens.map((t) => this._picked.get(t));
    if (!picked.length || picked.includes(undefined)) {
      throw new HandInError("Pick the files again: some of them aren't here any more.");
    }
    if (picked.some((p) => p.task_id !== task.id)) {
      throw new HandInError("Some of these files were picked for another task.");
    }
    if (picked.length > MAX_FILES) throw new HandInError(`At most ${MAX_FILES} files at a time.`);
    const wrong = extensions.length ? picked.filter((p) => !extensions.includes(ext(p.name))).map((p) => p.name) : [];
    if (wrong.length) {
      const allowed = extensions.map((e) => `.${e}`).join(", ");
      throw new HandInError(`This assignment only takes ${allowed} files: ${wrong.join(", ")} can't be handed in.`);
    }
    return picked;
  }

  /** The hand-in itself. Sent once; without an answer nobody knows whether Canvas took it, and that's what is said. */
  async _send(api, task, data) {
    try {
      return await api.send("POST", `courses/${task.course_id}/assignments/${task.id}/submissions`, data);
    } catch (e) {
      if (e instanceof SignInError) throw e;
      if (e instanceof CanvasError && e.status >= 400 && e.status < 500) {
        throw new HandInError(`Canvas refused the hand-in (${reason(e)}). ${NOTHING}`);
      }
      throw new HandInError("Canvas didn't give a clear answer, so it's not known whether your work was handed " +
        "in. Check the task in Canvas before you try again.");
    }
  }

  /** Uploads the files one after the other; returns their Canvas file ids. Until the hand-in itself is sent the teacher
   * sees nothing of them, so every problem here says that nothing was handed in. */
  async _uploadAll(api, task, picked) {
    const ids = [];
    for (const p of picked) {
      try {
        ids.push(await this._upload(api, task, p));
      } catch (e) {
        if ([SignInError, SetupError, HandInError].some((kind) => e instanceof kind)) throw e;
        // never the upload's address
        const why = !(e instanceof CanvasError) ? "" : noAnswer(e) ? " (no answer)" : ` (error ${e.status})`;
        throw new HandInError(`Couldn't upload “${p.name}” to Canvas${why}. ${NOTHING} Try again.`);
      }
    }
    return ids;
  }

  /** Canvas's three upload steps for one file; returns its file id. */
  async _upload(api, task, p) {
    const type = TYPES.get(ext(p.name)) || p.type || "application/octet-stream";
    await checkPerson(this.cache, api, NOT_HANDED_IN);
    const ticket = await api.send("POST", `courses/${task.course_id}/assignments/${task.id}/submissions/self/files`,
      { name: p.name, size: String(p.size), content_type: type });
    if (!ticket?.upload_url) throw new HandInError(`Canvas didn't accept “${p.name}” for uploading. ${NOTHING}`);
    const { status, location, answer } = await api.uploadFile(ticket.upload_url, ticket.upload_params || {}, p.name,
      p.blob, type);
    if (status === 201 && answer?.id) return Number(answer.id);
    if (location) {
      // the login goes only to Canvas itself
      if (!URL.canParse(location) || new URL(location).origin !== new URL(api.base).origin) {
        throw new HandInError(`Canvas's upload of “${p.name}” ended somewhere unexpected, so it wasn't ` +
          `confirmed. ${NOTHING}`);
      }
      const done = await api.get(location);
      if (done?.id) return Number(done.id);
    }
    throw new HandInError(`Canvas didn't confirm the upload of “${p.name}”. ${NOTHING}`);
  }
}
