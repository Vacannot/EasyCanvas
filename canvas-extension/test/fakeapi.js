// A fake Canvas client in memory, with the interface of backend/canvas.js: test_app.py's FakeCanvas and canvas_data().
//
//   const fake = fakeApi();                      // or fakeApi(data), with data from canvasData()
//   const syncer = new Syncer(cache, () => fake, BASE);
//   fake.data["courses/1/pages"] = new CanvasError(500, "x");   // an Error in place of an answer is thrown
//   fake.calls                                   // what was asked, in order: "courses/1/files", "download https://…"
//   fake.writes                                  // changes: [method, path, data, jsonBody]
//
// fakecanvas.js is the other one: a real web server, for testing canvas.js itself.
import { CanvasError } from "../extension/backend/errors.js";
import { canvasData as served, Refusal } from "./fakecanvas.js";

export const BASE = "https://canvas.example";
const DATES_AS_WRITTEN = Date.UTC(2026, 11, 19, 12); // fakecanvas.js moves the sample's dates; from here, not at all
const bytes = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

/** canvas_data() of test_app.py, a new copy each time: {path: answer, or an Error to throw}. "downloads" holds the
 * files' bytes by address. Also has users/self (id 5, Ada), whom `signIn` below makes the app's account. */
export function canvasData() {
  const { files, ...data } = served(BASE, DATES_AS_WRITTEN);
  for (const [path, value] of Object.entries(data)) {
    if (value instanceof Refusal) data[path] = new CanvasError(value.status, `${BASE}/api/v1/${path}`, value.message);
  }
  const address = (id, verifier) => `${BASE}/files/${id}/download?verifier=${verifier}`;
  const [lecture] = data["courses/1/files"];
  Object.assign(lecture, { size: 5, url: `${BASE}/files/701/download?download_frd=1&verifier=SECRET` });
  Object.assign(data["courses/1/files/701"], { size: 5, url: address(701, "V1") });
  Object.assign(data["courses/1/files/703"], { size: 999 });
  delete data["courses/1/files/703"].url;
  Object.assign(data["courses/1/files/705"], { size: 4, url: address(705, "P") });
  Object.assign(data["courses/1/files/706"], { size: 30, url: address(706, "S") });
  data.downloads = {
    [address(706, "S")]: bytes("<svg><script>alert(1)</script></svg>"),
    [address(701, "V1")]: bytes("%PDF1"),
    [address(701, "V2")]: bytes("%PDF2!"),
    [address(705, "P")]: bytes("\x89PNG"),
  };
  return data;
}

/** Saves the account the sample data belongs to, which a sync asks for first. */
export const signIn = (cache, id = 5) => cache.setState("account", { id, name: "Ada" });

export class FakeApi {
  constructor(data = canvasData()) {
    this.data = data;
    this.base = BASE;
    this.host = new URL(BASE).host;
    this.calls = [];
    this.writes = []; // changes the app asked Canvas to make
    this.uploads = []; // {url, params, filename, blob, contentType}
  }

  url(path) {
    if (/^https?:\/\//.test(path)) return path;
    return path.startsWith("/") ? this.base + path : `${this.base}/api/v1/${path}`;
  }

  /** The answer for a key of `data`, as a copy, as every real answer is new. A function is called for its answer. */
  async _answer(key, params, missing) {
    let value = this.data[key];
    if (typeof value === "function") value = await value(params);
    value ??= missing();
    if (value instanceof Error) throw value;
    return structuredClone(value);
  }

  async get(path, params = null) {
    this.calls.push(path);
    return this._answer(path, params, () => new CanvasError(404, `${BASE}/api/v1/${path}`, "not found"));
  }

  async getAll(path, params = null) {
    let key = path + (params?.enrollment_state === "completed" ? "?completed" : "");
    // the same address lists discussions without the parameter
    if (path.endsWith("discussion_topics") && !("only_announcements" in (params || {}))) key = `${path}?discussions`;
    this.calls.push(key);
    return this._answer(key, params, () => []);
  }

  /** Joining and leaving groups. For other changes, extend the class or replace this. */
  async send(method, path, data = null, jsonBody = null) {
    this.writes.push([method, path, data, jsonBody]);
    const mine = (this.data["users/self/groups"] ||= []);
    const id = Number(path.split("/")[1]);
    if (method === "POST") {
      const group = this.data["courses/1/groups"].find((g) => g.id === id);
      mine.push({ ...group, members_count: group.members_count + 1 });
      this.data[`groups/${id}/users`] = [{ name: "Me" }];
    } else {
      this.data["users/self/groups"] = mine.filter((g) => g.id !== id);
    }
    return {};
  }

  async uploadFile(url, params, filename, blob, contentType = "application/octet-stream") {
    this.uploads.push({ url, params, filename, blob, contentType });
    return { status: 201, location: null, answer: { id: 900 + this.uploads.length } };
  }

  _bytes(url) {
    const data = this.data.downloads?.[url];
    if (data instanceof Error) throw data;
    if (!data) throw new CanvasError(404, url.split("?")[0], "not found");
    return data;
  }

  /** Part of a file, never more than asked for. */
  async readRange(url, start, length) {
    this.calls.push(`range ${url} ${start} ${length}`);
    const data = this._bytes(url);
    const part = start < 0 ? data.slice(start) : data.slice(start, start + length);
    return { data: part.slice(0, length), total: data.length };
  }

  async download(url, onProgress = null) {
    this.calls.push(`download ${url}`);
    const data = this._bytes(url);
    onProgress?.(data.length, data.length);
    return new Blob([data]);
  }
}

export const fakeApi = (data = canvasData()) => new FakeApi(data);

/** A fetch for Node that keeps cookies as a browser does, for canvas.js against fakecanvas.js:
 *   const browser = browserFetch();
 *   await browser.login(fake.url);
 *   const api = new Canvas(fake.url, { fetch: browser.fetch, csrf: browser.csrf(fake.url) }); */
export function browserFetch() {
  const jar = new Map(); // host name -> Map(cookie name -> value), as cookies ignore ports
  const cookies = (url) => {
    const { hostname } = new URL(url);
    if (!jar.has(hostname)) jar.set(hostname, new Map());
    return jar.get(hostname);
  };
  const browser = async (url, options = {}) => {
    const headers = new Headers(options.headers);
    const mine = options.credentials === "include" ? cookies(url) : new Map();
    if (mine.size) headers.set("Cookie", [...mine].map((c) => c.join("=")).join("; "));
    // Node leaves the Cookie header out when a redirect goes to another site, as it should
    const resp = await fetch(url, { ...options, headers });
    if (options.credentials === "include") {
      for (const line of resp.headers.getSetCookie()) {
        const [, name, value] = /^([^=]+)=([^;]*)/.exec(line);
        if (/max-age=0/i.test(line)) cookies(resp.url).delete(name);
        else cookies(resp.url).set(name, value);
      }
    }
    return resp;
  };
  return {
    fetch: browser, cookies,
    login: (base) => browser(`${base}/login/fake`, { credentials: "include" }).then((r) => r.text()),
    csrf: (base) => async () => {
      const value = cookies(base).get("_csrf_token");
      return value ? decodeURIComponent(value) : null;
    },
  };
}
