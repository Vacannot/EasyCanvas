// files.js: the files you asked for, and the pictures inside pages. Their bytes are kept in the browser (store.js).
//
// - Download: only when you press the button, one at a time. Canvas's download links expire, so they're never stored:
//   each download asks Canvas for a fresh one.
// - Never overwritten: when Canvas has a newer version and you fetch it, the bytes you had stay where they are and are
//   listed with the download as "<name> (old <date>)". The new version gets a key of its own, and the row that points
//   to it is saved last. So wherever this stops half-way, the rows and the bytes still belong together.
// - Pictures inside pages (Canvas files that need your sign-in) are fetched the first time a page shows them. They're a
//   cache, not your downloads.
import { CanvasError, FileError } from "./errors.js";
import { FileIndex } from "./filesearch.js";
import { extension } from "./office.js";
import { sharedClient } from "./textclient.js";

export const MAX_PICTURE = 20 * 1024 * 1024;
// SVG is safe here: pictures are only ever shown with <img>, where no scripts run
export const PICTURE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp",
  "image/svg+xml"]);
const PICTURE_FETCHES = 4; // at the same time
const MAX_SOURCES = 5000, MAX_TEXTS = 2000;

const words = (text) => new Set(text.split(" ").map((w) => `.${w}`));
const PICTURE_EXTS = words("png jpg jpeg gif webp bmp");
const OFFICE_EXTS = words("docx pptx xlsx");
const TEXT_EXTS = words("txt m py c h cpp hpp java js ts csv tsv md json xml tex r jl sql sh bat ps1 yaml yml ini " +
  "cfg log asm s vhd vhdl v sv hs rs go kt css html htm svg");

const GONE = "The app's data was removed while this was being fetched, so it wasn't kept.";
const NOT_LISTED = "This file isn't in the app's list. Sync, then try again.";

/** How the app shows a downloaded file: pdf, image, text, office (Word, PowerPoint, Excel), zip or other. */
export function viewKind(name) {
  const ext = extension(name || "").toLowerCase();
  if (ext === ".pdf") return "pdf";
  if (OFFICE_EXTS.has(ext)) return "office";
  if (ext === ".zip") return "zip";
  if (PICTURE_EXTS.has(ext)) return "image";
  return TEXT_EXTS.has(ext) ? "text" : "other";
}

/** The picture type of a file from its first bytes, or null if it isn't a picture we show. */
export function sniffPicture(head) {
  let s = "";
  for (const c of head) s += String.fromCharCode(c); // a character per byte
  if (s.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (s.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (s.startsWith("GIF87a") || s.startsWith("GIF89a")) return "image/gif";
  if (s.startsWith("RIFF") && s.slice(8, 12) === "WEBP") return "image/webp";
  if (s.startsWith("BM")) return "image/bmp";
  const lower = s.toLowerCase();
  return /^[\xef\xbb\xbf \t\r\n]*(<svg|<\?xml)/.test(lower) && lower.includes("<svg") ? "image/svg+xml" : null;
}

/** A function that runs work for you, at most `max` at a time; the rest wait their turn. */
function limited(max) {
  const waiting = [];
  let busy = 0;
  return async (work) => {
    if (busy < max) busy++;
    else await new Promise((go) => waiting.push(go)); // whoever finishes hands over its place
    try {
      return await work();
    } finally {
      if (waiting.length) waiting.shift()();
      else busy--;
    }
  };
}

const day = (seconds) => {
  const d = new Date(seconds * 1000), two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

/** What the kept copy of an earlier version is called. `taken`: the names other old copies of the file have. */
function oldName(name, fetchedAt, taken) {
  const ext = extension(name), stem = name.slice(0, name.length - ext.length), when = day(fetchedAt);
  for (let n = 1; ; n++) {
    const candidate = `${stem} (old ${when}${n > 1 ? ` ${n}` : ""})${ext}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

export class Files {
  constructor(cache, makeApi, store, textClient = sharedClient()) {
    this.cache = cache;
    this.makeApi = makeApi;
    this.store = store;
    this.textClient = textClient;
    this.textIndex = new FileIndex(cache, this); // search inside your downloads
    this._one = limited(1); // one download at a time: simple, and kind to Canvas
    this._saving = limited(1); // short: bytes and the row that points to them, with no other change in between
    this._fetching = limited(PICTURE_FETCHES);
    this._keys = new Set(); // the blobs that exist
    this._pictures = new Map(); // file id -> the promise of a picture being fetched
    this._sources = new Map(); // see rememberSource
    this._refused = new Set(); // files that turned out to be too big or no picture: not fetched again for each view
    this._texts = new Map(); // "file id|limit" -> {version, text}
    this._round = 0; // goes up when everything is forgotten: what was being fetched then isn't kept
  }

  /** Looks up which bytes there are, at start and after "Forget my data", and removes those no row points to (left when
   * the browser closed in the middle of a download). */
  reload() {
    this._round++;
    this._sources.clear();
    this._refused.clear();
    this._texts.clear();
    return this._saving(async () => {
      const keys = await this.store.blobKeys();
      const used = new Set([...this.cache.downloads().values()].flatMap((dl) =>
        [dl.path, ...dl.old_copies.map((o) => o.key)]));
      const isStray = (key) => {
        const picture = /^image:(\d+)$/.exec(key);
        if (picture) return this.cache.image(Number(picture[1]))?.path !== key;
        return key.startsWith("file:") && !used.has(key);
      };
      this._keys = new Set(keys);
      for (const key of keys) if (isStray(key)) await this._remove(key);
    });
  }

  // ---------- bytes ----------
  /** Whether the downloaded copy's bytes are here. */
  present(fileId) {
    const dl = this.cache.file(fileId)?.download;
    return Boolean(dl) && this._keys.has(dl.path);
  }

  /** The downloaded copy of a file as a Blob, or null. */
  async localBlob(fileId) {
    const dl = this.cache.file(fileId)?.download;
    return dl ? this._read(dl.path) : null;
  }

  /** An older version kept when you fetched a newer one: {blob, name}, or null. */
  async oldCopy(fileId, n) {
    const old = this.cache.file(fileId)?.download?.old_copies[n];
    const blob = old && await this._read(old.key);
    return blob ? { blob, name: old.name } : null;
  }

  /** Text of a downloaded file, "" when there's none. Kept in memory per version, as reading a PDF takes a while. */
  async text(fileId, limit = 4000) {
    const dl = this.cache.file(fileId)?.download;
    const blob = dl && await this._read(dl.path);
    if (!blob) return "";
    const key = `${fileId}|${limit}`, version = `${dl.path}|${dl.fetched_at}|${dl.name}`;
    const known = this._texts.get(key);
    if (known?.version === version) return known.text;
    const text = await this.textClient.text(blob, dl.name, limit);
    if (this._texts.size >= MAX_TEXTS) this._texts.clear();
    this._texts.set(key, { version, text });
    return text;
  }

  async _read(key) {
    const blob = await this.store.getBlob(key);
    if (!blob) this._keys.delete(key);
    return blob;
  }

  async _remove(key) {
    try {
      await this.store.deleteBlob(key);
      this._keys.delete(key);
    } catch { /* no row points to it: the next start tries again */ }
  }

  /** Saves blobs ([[key, blob]]) and then the row that points to them; if anything fails, neither is there.
   * `undo` takes the row away again, for when everything was forgotten meanwhile. */
  async _save(round, blobs, saveRow, undo) {
    const written = [];
    try {
      if (round !== this._round) throw new FileError(GONE);
      for (const [key, blob] of blobs) {
        written.push(key);
        await this.store.putBlob(key, blob);
        this._keys.add(key);
      }
      if (round !== this._round) throw new FileError(GONE);
      await saveRow();
      if (round !== this._round) {
        await undo();
        throw new FileError(GONE);
      }
    } catch (e) {
      for (const key of written) await this._remove(key);
      throw e instanceof FileError ? e : new FileError(e.message); // the store's messages are for the user already
    }
  }

  /** Keys for new bytes of a file: "file:7", or "file:7:2" and so on when there's an earlier version. Never one a row
   * points to, not even when its bytes are missing. */
  _newKeys(fileId, dl, count) {
    const used = new Set(dl ? [dl.path, ...dl.old_copies.map((o) => o.key)] : []);
    const out = [];
    for (let n = 1; out.length < count; n++) {
      const key = n === 1 ? `file:${fileId}` : `file:${fileId}:${n}`;
      if (!used.has(key) && !this._keys.has(key)) out.push(key);
    }
    return out;
  }

  // ---------- downloads ----------
  async _meta(api, fileId, courseId) {
    for (const path of [...(courseId ? [`courses/${courseId}/files/${fileId}`] : []), `files/${fileId}`]) {
      try {
        return await api.get(path);
      } catch (e) {
        if (!(e instanceof CanvasError) || ![401, 403, 404].includes(e.status)) throw e;
      }
    }
    throw new FileError("Canvas doesn't let you download this file: it's hidden, locked or removed.");
  }

  /** Fetches a file (or its newer version). Returns the cache's file record. */
  async download(fileId) {
    if (!this.cache.file(fileId)?.course_id) throw new FileError(NOT_LISTED);
    const round = this._round;
    await this._one(async () => {
      const f = this.cache.file(fileId); // as it is now that it's this file's turn
      if (round !== this._round || !f?.course_id) throw new FileError(NOT_LISTED);
      const api = this.makeApi();
      const meta = await this._meta(api, fileId, f.course_id);
      if (!meta?.url || meta.locked_for_user) {
        throw new FileError("Canvas doesn't let you download this file yet (it's locked).");
      }
      const old = f.download, here = Boolean(old) && this._keys.has(old.path);
      if (here && !f.updated) return; // you already have this version
      const blob = await api.download(meta.url);
      const size = meta.size ?? null;
      if (size !== null && blob.size !== size) {
        throw new FileError("The file didn't arrive whole, so it wasn't saved. Try again.");
      }
      const oldCopies = old ? [...old.old_copies] : [];
      if (here) { // never overwritten: the copy you had is kept
        const name = oldName(old.name, old.fetched_at, oldCopies.map((o) => o.name));
        oldCopies.push({ key: old.path, name, size: old.size, fetched_at: old.fetched_at });
      }
      await this._saving(() => {
        const [key] = this._newKeys(fileId, old, 1);
        return this._save(round, [[key, untyped(blob)]], () => this.cache.saveDownload({
          file_id: fileId, course_id: f.course_id, name: meta.display_name || f.name, path: key,
          size: size ?? blob.size, updated_at: meta.updated_at ?? null, modified_at: meta.modified_at ?? null,
          fetched_at: Date.now() / 1000, old_copies: oldCopies,
        }), () => this.cache.deleteDownload(fileId));
      });
    });
    this.textIndex.kick(); // its text becomes searchable (read in the background)
    return this.cache.file(fileId);
  }

  /** Takes over a download from the earlier Python app (importer.js). row: a downloads row without its keys; old: the earlier
   * copies, [{blob, name, size, fetched_at}]. False, and nothing changed, if the file is downloaded here already. */
  async adopt(row, blob, old = []) {
    const round = this._round;
    return this._one(() => this._saving(async () => {
      if (this.cache.downloads().has(row.file_id)) return false;
      const [key, ...oldKeys] = this._newKeys(row.file_id, null, 1 + old.length);
      const blobs = [[key, untyped(blob)], ...old.map((o, i) => [oldKeys[i], untyped(o.blob)])];
      const oldCopies = old.map((o, i) => ({ key: oldKeys[i], name: o.name, size: o.size ?? o.blob.size,
        fetched_at: o.fetched_at ?? null }));
      await this._save(round, blobs, () => this.cache.saveDownload({ ...row, path: key, old_copies: oldCopies }),
        () => this.cache.deleteDownload(row.file_id));
      return true;
    }));
  }

  /** Removes your downloaded copy of a file and the older copies kept of it, for good. The file stays in the app's list
   * and can be downloaded again. Returns {removed: how many copies, trashed: false}. */
  async delete(fileId) {
    return this._one(() => this._saving(async () => { // waits for a running download
      const dl = this.cache.file(fileId)?.download;
      if (!dl) throw new FileError("This file isn't downloaded.");
      const keys = [dl.path, ...dl.old_copies.map((o) => o.key)].filter((key) => this._keys.has(key));
      // first the row: bytes without one are cleaned up, a row without bytes isn't
      await this.cache.deleteDownload(fileId);
      for (const key of keys) await this._remove(key);
      for (const key of this._texts.keys()) if (key.startsWith(`${fileId}|`)) this._texts.delete(key);
      return { removed: keys.length, trashed: false };
    }));
  }

  // ---------- pictures inside pages ----------
  /** The Canvas address (with its verifier) a page used for a picture. Kept in memory only, and used only when the API
   * won't describe the file (a teacher's own files). */
  rememberSource(fileId, url) {
    const u = parseURL(url);
    if (!u || !(u.protocol === "https:" || ["127.0.0.1", "localhost"].includes(u.hostname))) return;
    this._sources.set(fileId, url);
    if (this._sources.size > MAX_SOURCES) this._sources.delete(this._sources.keys().next().value);
  }

  /** A picture as a Blob with its type, fetched the first time. null if Canvas won't give it. */
  async picture(fileId, courseId = null) {
    const known = this.cache.image(fileId);
    const blob = known && await this._read(known.path);
    if (blob) return new Blob([blob], { type: known.content_type });
    if (this._refused.has(fileId)) return null;
    if (!this._pictures.has(fileId)) { // asked for several times at once: fetched once
      const fetching = this._fetching(() => this._fetchPicture(fileId, courseId))
        .finally(() => this._pictures.delete(fileId));
      this._pictures.set(fileId, fetching);
    }
    return this._pictures.get(fileId);
  }

  async _fetchPicture(fileId, courseId) {
    const round = this._round;
    const api = this.makeApi();
    let meta = null;
    try {
      meta = await this._meta(api, fileId, courseId);
    } catch (e) {
      if (!(e instanceof FileError)) throw e;
    }
    const [blob, type] = meta ? await this._pictureFromApi(api, fileId, meta)
      : await this._pictureFromSource(api, fileId);
    if (!blob) return null;
    const picture = new Blob([blob], { type }), key = `image:${fileId}`;
    try {
      const saveRow = () => this.cache.saveImage(fileId, key, type);
      await this._saving(() => this._save(round, [[key, untyped(blob)]], saveRow, async () => {}));
    } catch { /* no room to keep it: it's shown all the same, and fetched again next time */ }
    return picture;
  }

  async _pictureFromApi(api, fileId, meta) {
    const type = (meta["content-type"] || meta.content_type || "").toLowerCase();
    if (!PICTURE_TYPES.has(type) || !meta.url || (meta.size || 0) > MAX_PICTURE) return [];
    const blob = await this._downloadPicture(api, fileId, meta.url);
    return !blob || blob.size < (meta.size || 0) ? [] : [blob, type]; // too big, or cut off
  }

  async _pictureFromSource(api, fileId) {
    const url = this._sources.get(fileId);
    if (!url || parseURL(url).origin !== new URL(api.base).origin) return []; // only ever from Canvas itself
    try {
      const blob = await this._downloadPicture(api, fileId, url);
      const type = blob && sniffPicture(new Uint8Array(await blob.slice(0, 512).arrayBuffer()));
      if (blob && !type) this._refused.add(fileId);
      return type ? [blob, type] : [];
    } catch {
      return [];
    }
  }

  /** A picture's bytes, or null when it's too big. No more than MAX_PICTURE is ever fetched: nobody asked for it. */
  async _downloadPicture(api, fileId, url) {
    try {
      const blob = await api.download(url, null, { max: MAX_PICTURE });
      if (blob.size <= MAX_PICTURE) return blob;
    } catch (e) {
      if (!e.tooBig) throw e;
    }
    this._refused.add(fileId);
    return null;
  }
}

function parseURL(url) {
  try { return new URL(url); } catch { return null; }
}

// Bytes are kept without the type the server gave them: what they're shown as is decided when they're shown
const untyped = (blob) => (blob.type ? blob.slice(0, blob.size) : blob);
