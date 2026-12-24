// Small Canvas REST API client: a port of canvas-downloader/canvas_api.py that uses the login the browser already has.
//
// The login only ever goes to the Canvas address itself, never to the storage servers that downloads redirect to, and
// addresses in error messages never have their query string: it can hold a key. Nothing is cached by the browser
// ("no-store"): answers are personal, the app keeps its own copy, and a sync must see what Canvas has now.
import { CanvasError, SignInError } from "./errors.js";

const TRIES = 6; // to get an answer
const READS = 3; // to get all of it
const RETRY = [429, 500, 502, 503, 504];
const NEXT = /<([^>]+)>\s*;\s*rel="next"/;
const SIGNED_OUT = ["unauthenticated", "authorization required", "invalid access token", "expired access token"];
const LOOPBACK = ["localhost", "127.0.0.1"]; // the only places where plain http will do (tests)
const NETWORK = "network error", UNEXPECTED = "unexpected answer"; // in place of a status, as in Python
const ON_LOGIN_PAGE = "Canvas sent a request to its login page, so the browser login has expired";
const PIECE = 8 * 1024 * 1024; // how much of a download is held outside a Blob
const UPLOAD_TIME = 10 * 60 * 1000; // plus what the size needs at 50 kB/s: a browser doesn't say how far an upload is

class TimeLimit extends Error {}
class CutOff extends Error {}

/** Ends a request when nothing has come in for a while, also half-way through the answer. */
class Limit {
  constructor(ms) {
    this.ms = ms;
    this.controller = new AbortController();
    this.over = new Promise((_, reject) => { this.fail = reject; });
    this.over.catch(() => {}); // it may end when nobody is waiting
    this.again();
  }

  again() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.fail(new TimeLimit()); this.controller.abort(); }, this.ms);
  }

  wait(promise) { return Promise.race([promise, this.over]); }

  /** Always to be called at the end: it also lets go of an answer nobody will read. */
  end() {
    clearTimeout(this.timer);
    this.controller.abort();
  }
}

/** An address for an error message: without the query string (verifiers, signatures) or a name and password. */
function cleanUrl(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin + u.pathname : `a ${u.protocol} address`;
  } catch {
    return "an address that isn't one";
  }
}

const decode = (bytes) => new TextDecoder().decode(bytes);
const isRedirect = (resp) => resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400);
const isHTML = (resp) => /^\s*(text\/html|application\/xhtml)/i.test(resp.headers.get("Content-Type") || "");
const saysSignedOut = (text) => SIGNED_OUT.some((s) => text.toLowerCase().includes(s));

function parse(text) {
  if (text.startsWith("while(1);")) text = text.slice(9); // Canvas adds this to JSON when you use a browser session
  return text.trim() ? JSON.parse(text) : null;
}

/** What Canvas says is wrong, from an error's body; never with a key in it. */
function detail(body) {
  let data;
  try { data = parse(body); } catch { return ""; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return "";
  const empty = (v) => !v || (typeof v === "object" && !Object.keys(v).length);
  let said = [data.errors, data.message, data.status].find((v) => !empty(v)) ?? "";
  if (Array.isArray(said)) {
    said = said.map((e) => (e && typeof e === "object" ? e.message ?? "" : String(e))).join("; ");
  }
  if (typeof said !== "string") said = JSON.stringify(said);
  said = said.replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/gi, "$1")
    .replace(/([\w-]*(?:verifier|token|signature)[\w-]*["']?\s*[=:]\s*["']?)[^\s&"',;]+/gi, "$1…");
  return Array.from(said).slice(0, 200).join("");
}

/** The error of a request that got no (whole) answer, in our own words: a browser's could quote the address. */
const noAnswer = (e) => (e instanceof TimeLimit ? "no answer in time"
  : e instanceof CutOff ? "the answer was cut off" : "the connection failed");

/** A change whose outcome isn't known. `unsure` tells sync.plainError to say so too. */
function unsure(status, url, what) {
  const e = new CanvasError(status, cleanUrl(url),
    `${what}, so it isn't known whether this went through. Check in Canvas before trying again`);
  e.unsure = true;
  return e;
}

/** How long to wait before asking again, in ms: longer each time, or as long as Canvas asks for (at most a minute). */
function pause(resp, attempt) {
  const header = resp.headers.get("Retry-After") || "";
  const asked = /^\s*\d+\s*$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Math.min(60000, Math.max(1000 * (2 ** attempt + 1), asked || 0));
}

/** An answer's bytes, piece by piece, to onPiece(bytes, total so far). Stops after `max` bytes. */
async function readPieces(resp, limit, onPiece, max = Infinity) {
  let size = 0;
  if (resp.body) {
    const reader = resp.body.getReader();
    while (size < max) {
      const { done, value } = await limit.wait(reader.read());
      if (done) break;
      limit.again();
      size += value.length;
      onPiece(value, size);
    }
  }
  // not every browser notices when a connection closes early (the length of a compressed answer is another one)
  const length = resp.headers.get("Content-Length");
  if (size < max && length && !resp.headers.get("Content-Encoding") && size < Number(length)) throw new CutOff();
}

async function readBytes(resp, limit, max = Infinity) {
  const pieces = [];
  let size = 0;
  await readPieces(resp, limit, (piece, total) => { pieces.push(piece); size = total; }, max);
  const out = new Uint8Array(size);
  let at = 0;
  for (const piece of pieces) { out.set(piece, at); at += piece.length; }
  return out;
}

/** Parameters as Python's urlencode(doseq=True) writes them: a list repeats its name. Null ones are left out. */
function encode(params) {
  const out = new URLSearchParams();
  for (const [name, value] of Object.entries(params || {})) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v !== null && v !== undefined) out.append(name, String(v));
    }
  }
  return out;
}

export class Canvas {
  // csrf: async () -> the decoded _csrf_token cookie, or null without a login. sleep: async (ms). timeout: ms without
  // anything coming in.
  constructor(baseUrl, { fetch = null, csrf = null, sleep = null, timeout = 60000 } = {}) {
    this.base = baseUrl.replace(/\/+$/, "");
    ({ host: this.host, origin: this.origin } = new URL(this.base));
    this.timeout = timeout;
    // browsers refuse window.fetch when it's called as another object's method
    this._fetch = fetch ? (...args) => fetch(...args) : globalThis.fetch.bind(globalThis);
    this._csrf = csrf;
    this._sleep = sleep || ((ms) => new Promise((done) => setTimeout(done, ms)));
  }

  url(path) {
    if (/^https?:\/\//.test(path)) return path;
    return path.startsWith("/") ? this.base + path : `${this.base}/api/v1/${path}`;
  }

  /** A path or an address (some come from Canvas's answers) as one the app may ask: https, or Canvas itself. */
  _address(path, params = null) {
    let url = this.url(path);
    const query = String(encode(params));
    if (query) url += (url.includes("?") ? "&" : "?") + query;
    let u = null;
    try { u = new URL(url); } catch { /* refused below */ }
    const allowed = u && (u.origin === this.origin || u.protocol === "https:" ||
      (u.protocol === "http:" && LOOPBACK.includes(u.hostname)));
    if (!allowed || u.username || u.password) {
      throw new CanvasError("bad address", cleanUrl(url), "the app doesn't open this kind of address");
    }
    return u.href;
  }

  _isOurs(url) { return new URL(url).origin === this.origin; }

  _request(url, limit, options) {
    return limit.wait(this._fetch(url, {
      credentials: this._isOurs(url) ? "include" : "omit", // the sign-in only ever goes to Canvas
      cache: "no-store", redirect: "follow", signal: limit.controller.signal, ...options,
    }));
  }

  /** Asks Canvas who is signed in, for when another answer doesn't tell: a browser won't say where a redirect went if
   * the app isn't allowed to read that site (a university's login page), and an HTML page can also be a file. */
  async _signedOut() {
    const limit = new Limit(Math.min(this.timeout, 15000));
    try {
      const resp = await this._request(`${this.base}/api/v1/users/self`, limit,
        { redirect: "manual", headers: { Accept: "application/json" } });
      if (isRedirect(resp)) return true; // Canvas's API itself never redirects this
      return resp.status === 401 && saysSignedOut(decode(await readBytes(resp, limit, 4000)));
    } catch {
      return false; // no answer: not known
    } finally {
      limit.end();
    }
  }

  /** GET with retries: [the response, its Limit] for success, with the body still to be read; else an error. */
  async _open(url, headers) {
    for (let attempt = 0; ; attempt++) {
      const last = attempt === TRIES - 1;
      const limit = new Limit(this.timeout);
      let resp, wait, opened = false;
      try {
        resp = await this._request(url, limit, { headers });
        limit.again();
      } catch (e) {
        limit.end();
        if (last) throw new CanvasError(NETWORK, cleanUrl(url), noAnswer(e));
        if (attempt === 0 && !(e instanceof TimeLimit) && await this._signedOut()) throw new SignInError(ON_LOGIN_PAGE);
        await this._sleep(1000 * 2 ** attempt);
        continue;
      }
      try {
        const at = resp.url || url, ours = this._isOurs(at);
        if (ours && new URL(at).pathname.startsWith("/login")) throw new SignInError(ON_LOGIN_PAGE);
        if (!ours && resp.redirected && isHTML(resp) && await this._signedOut()) throw new SignInError(ON_LOGIN_PAGE);
        if (resp.status < 400) {
          opened = true;
          return [resp, limit];
        }
        let body = "";
        try { body = decode(await readBytes(resp, limit, 4000)); } catch { /* the status says enough */ }
        const said = detail(body);
        // a 401 can also mean "not for students": only these words mean that the login is gone
        if (resp.status === 401 && ours && saysSignedOut(body)) {
          throw new SignInError(`Canvas no longer accepts the sign-in (${said || "HTTP 401"})`);
        }
        const again = RETRY.includes(resp.status) || (resp.status === 403 && body.toLowerCase().includes("rate limit"));
        if (last || !again) throw new CanvasError(resp.status, cleanUrl(url), said);
        wait = pause(resp, attempt);
      } finally {
        if (!opened) limit.end();
      }
      await this._sleep(wait);
    }
  }

  /** GET, and read(response, limit) for the body. An answer that stalls or is cut off is asked for again. */
  async _get(url, headers, read) {
    for (let attempt = 0; ; attempt++) {
      const [resp, limit] = await this._open(url, headers);
      try {
        return await read(resp, limit);
      } catch (e) {
        if (e instanceof CanvasError) throw e;
        if (attempt === READS - 1) throw new CanvasError(NETWORK, cleanUrl(url), noAnswer(e));
      } finally {
        limit.end();
      }
      await this._sleep(1000 * 2 ** attempt);
    }
  }

  /** [the parsed answer, the Link header] */
  _getJSON(url) {
    return this._get(url, { Accept: "application/json" }, async (resp, limit) => {
      const text = decode(await readBytes(resp, limit));
      try {
        return [parse(text), resp.headers.get("Link") || ""];
      } catch {
        if (/^(while\(1\);)?\s*[[{]/.test(text)) throw new CutOff();
        throw new CanvasError(UNEXPECTED, cleanUrl(url), "it isn't Canvas data");
      }
    });
  }

  async get(path, params = null) {
    return (await this._getJSON(this._address(path, params)))[0];
  }

  /** Every page of a list endpoint, combined. */
  async getAll(path, params = null) {
    const items = [], seen = new Set();
    let url = this._address(path, { ...params, per_page: params?.per_page ?? 100 });
    while (url) {
      seen.add(url);
      const [data, link] = await this._getJSON(url);
      if (Array.isArray(data)) for (const item of data) items.push(item);
      const next = NEXT.exec(link)?.[1];
      if (!next) break;
      const at = this._address(new URL(next, url).href);
      // better no list than one with something missing, or somebody else's
      if (!this._isOurs(at) || seen.has(at)) throw new CanvasError(UNEXPECTED, cleanUrl(url), "its next page is wrong");
      url = at;
    }
    return items;
  }

  /** A request that changes something in Canvas (POST, PUT or DELETE): sent once, never retried, and never redirected.
   * data goes form-encoded, jsonBody as JSON (for nested answers). Only groups, quizzes and hand-ins use it. */
  async send(method, path, data = null, jsonBody = null) {
    if (!["POST", "PUT", "DELETE"].includes(method)) throw new Error(`send() is for changes, not ${method}`);
    const url = this._address(path);
    if (!this._isOurs(url)) throw new Error("changes are only ever sent to Canvas itself");
    const token = this._csrf && await this._csrf();
    if (!token) throw new SignInError("This browser has no Canvas login, so nothing was sent");
    const headers = { Accept: "application/json", "X-CSRF-Token": token };
    let body;
    if (jsonBody !== null) {
      body = JSON.stringify(jsonBody);
      headers["Content-Type"] = "application/json";
    } else if (data !== null) {
      body = encode(data); // the browser adds the content type
    }
    const limit = new Limit(this.timeout);
    let resp = null, text = "";
    try {
      // a redirect could take the csrf value to another site
      resp = await this._request(url, limit, { method, headers, body, redirect: "manual" });
      limit.again();
      text = decode(await readBytes(resp, limit));
    } catch (e) {
      if (!(resp?.status >= 400)) throw unsure(NETWORK, url, noAnswer(e));
    } finally {
      limit.end();
    }
    if (isRedirect(resp)) {
      if (await this._signedOut()) throw new SignInError(ON_LOGIN_PAGE);
      throw unsure(resp.status || "redirect", url, "Canvas sent the app to another address");
    }
    const said = detail(text).replaceAll(token, "…");
    if (resp.status === 401 && saysSignedOut(text)) {
      throw new SignInError(`Canvas no longer accepts the sign-in (${said || "HTTP 401"})`);
    }
    if (resp.status >= 500) throw unsure(resp.status, url, said || "Canvas had a problem");
    if (resp.status >= 400) throw new CanvasError(resp.status, cleanUrl(url), said);
    try {
      return parse(text) ?? {};
    } catch {
      throw unsure(UNEXPECTED, url, "Canvas's answer couldn't be read");
    }
  }

  /** Step 2 of Canvas's file upload: a multipart POST of `params` (exactly as Canvas gave them) and then the file, to
   * the upload address Canvas handed out. That's often another server, so no cookies and no csrf value go along. Sent
   * once, never retried. Gives {status, location, answer}: the caller confirms `location`, only on Canvas itself.
   *
   * A browser follows the redirect to Canvas's confirm address by itself. That request has no login, so Canvas
   * refuses it (401): it says nothing about the upload. The answer is then a 303 with that address, as if it hadn't
   * been followed. */
  async uploadFile(uploadUrl, params, filename, blob, contentType = "application/octet-stream") {
    const u = URL.canParse(uploadUrl) ? new URL(uploadUrl) : null;
    if (u?.protocol !== "https:" && !(u?.protocol === "http:" && LOOPBACK.includes(u.hostname))) {
      throw new Error("files are only uploaded over https");
    }
    const form = new FormData();
    for (const [name, value] of Object.entries(params || {})) form.append(name, String(value ?? ""));
    // the file comes last; slice() gives the same bytes another type without copying them
    form.append("file", blob.slice(0, blob.size, contentType), filename.replaceAll('"', "'").replace(/[\r\n]/g, " "));
    const limit = new Limit(Math.max(this.timeout, UPLOAD_TIME) + blob.size / 50);
    let resp, text = "";
    try {
      resp = await this._request(uploadUrl, limit,
        { method: "POST", body: form, credentials: "omit", headers: { Accept: "application/json" } });
      try {
        text = decode(await readBytes(resp, limit));
      } catch (e) {
        if (resp.status < 400 && !resp.redirected) throw e;
      }
    } catch (e) {
      throw new CanvasError(NETWORK, cleanUrl(uploadUrl), noAnswer(e));
    } finally {
      limit.end();
    }
    if (resp.redirected && this._isOurs(resp.url)) {
      if (new URL(resp.url).pathname.startsWith("/login")) { // the address to confirm is lost
        throw new CanvasError(UNEXPECTED, cleanUrl(uploadUrl), "Canvas didn't say how to confirm the upload");
      }
      return { status: 303, location: resp.url, answer: {} };
    }
    if (resp.status >= 400) throw new CanvasError(resp.status, cleanUrl(uploadUrl), detail(text));
    let answer = {}, location = resp.redirected ? resp.url : null;
    try { answer = parse(text) ?? {}; } catch { /* the status and the address are enough */ }
    const header = resp.headers.get("Location");
    if (header && URL.canParse(header, resp.url || uploadUrl)) location = new URL(header, resp.url || uploadUrl).href;
    return { status: resp.status, location, answer };
  }

  /** Up to `length` bytes of a file from byte `start` (negative: that many bytes from the end), without fetching the
   * rest: {data, total: the file's size or null}. An error if the server won't send just a part. */
  async readRange(url, start, length) {
    const at = this._address(url);
    const Range = start < 0 ? `bytes=${start}` : `bytes=${start}-${start + length - 1}`;
    return this._get(at, { Range }, async (resp, limit) => {
      if (resp.status !== 206) {
        throw new CanvasError(resp.status, cleanUrl(at), "the server sent the whole file instead of a part");
      }
      const data = (await readBytes(resp, limit, length)).slice(0, length);
      const total = (resp.headers.get("Content-Range") || "").split("/").pop();
      return { data, total: /^\d+$/.test(total) ? Number(total) : null };
    });
  }

  /** A whole file as a Blob. onProgress(bytes so far, all bytes or null). A file of more than `max` bytes is given up
   * as soon as that shows: an error with `tooBig`. The Blob has no type: what a file may be shown as is decided by its
   * name (app.js), not by a server. */
  async download(url, onProgress = null, { max = Infinity } = {}) {
    const at = this._address(url);
    const check = (size) => {
      if (size <= max) return;
      throw Object.assign(new CanvasError(UNEXPECTED, cleanUrl(at), "the file is too big"), { tooBig: true });
    };
    return this._get(at, {}, async (resp, limit) => {
      const total = resp.headers.get("Content-Encoding") ? null : Number(resp.headers.get("Content-Length")) || null;
      check(total);
      // Bytes move into Blobs along the way (browsers keep those on disk when they're big), so there's never a second
      // copy of the whole file in memory. A Blob made of Blobs doesn't copy them.
      const blobs = [];
      let pieces = [], held = 0;
      const pack = () => { blobs.push(new Blob(pieces)); pieces = []; held = 0; };
      await readPieces(resp, limit, (piece, size) => {
        check(size);
        pieces.push(piece);
        held += piece.length;
        if (held >= PIECE) pack();
        onProgress?.(size, total);
      });
      pack();
      return new Blob(blobs);
    });
  }
}
