// The Canvas client: first with answers made up here (what real ones do wrong), then over HTTP against fakecanvas.js.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Canvas } from "../extension/backend/canvas.js";
import { CanvasError, SignInError } from "../extension/backend/errors.js";
import { browserFetch } from "./fakeapi.js";
import { startFakeCanvas } from "./fakecanvas.js";
import { noPython, python } from "./parity.js";

const BASE = "https://canvas.example", API = `${BASE}/api/v1/`;
const UNAUTHENTICATED = { status: "unauthenticated", errors: [{ message: "user authorization required" }] };
const CSRF = "csrf+SECRET/value==";

const json = (value, options = {}) => new Response(`while(1);${JSON.stringify(value)}`,
  { ...options, headers: { "Content-Type": "application/json", ...options.headers } });
/** A response that says where it came from, after redirects. */
const from = (url, resp) => Object.defineProperties(resp, { url: { value: url }, redirected: { value: true } });
/** An answer that gives `text` and then `end`s ("cut") or never says anything again ("stall"). */
const broken = (text, end, headers = {}) => new Response(new ReadableStream({
  start(c) {
    c.enqueue(new TextEncoder().encode(text));
    if (end === "cut") setTimeout(() => c.error(new TypeError("terminated")), 1);
  },
}), { headers });
const never = () => new Promise(() => {}); // not even when it's aborted

/** A Canvas whose answers are given in turn (a function is called; an Error is thrown); the last one is repeated. */
function scripted(answers, options = {}) {
  const asked = [], waits = [];
  const api = new Canvas(BASE, {
    csrf: async () => CSRF, sleep: async (ms) => { waits.push(ms); }, ...options,
    fetch: async (url, init) => {
      asked.push({ url, ...init });
      const a = answers.length > 1 ? answers.shift() : answers[0];
      const value = typeof a === "function" ? await a(url, init) : a;
      if (value instanceof Error) throw value;
      return value instanceof Response && !value.redirected && !value.bodyUsed && value.type === "default" ? value.clone() : value;
    },
  });
  return { api, asked, waits };
}
const failure = async (promise) => {
  try { await promise; } catch (e) { return e; }
  return assert.fail("no error");
};

test("a GET: address, parameters, login, no caching, and what Canvas puts before JSON", async () => {
  const { api, asked } = scripted([json({ id: 1 })]);
  assert.deepEqual(await api.get("courses/1", { "include[]": ["a b", "c"], x: 1, no: null }), { id: 1 });
  assert.equal(asked[0].url, `${API}courses/1?include%5B%5D=a+b&include%5B%5D=c&x=1`);
  assert.deepEqual([asked[0].credentials, asked[0].cache], ["include", "no-store"]);
  await api.get("courses?a=1", { b: 2 });
  assert.equal(asked[1].url, `${API}courses?a=1&b=2`);
  assert.equal(api.url("/files/1"), `${BASE}/files/1`);
  assert.equal(new Canvas(`${BASE}/`).base, BASE);
  assert.equal(api.host, "canvas.example");
  assert.equal(await scripted([new Response("")]).api.get("x"), null);
});

test("the browser's own fetch is called as a function of the window", async (t) => {
  let self = null;
  t.mock.method(globalThis, "fetch", async function () { self = this; return json([]); });
  await new Canvas(BASE).get("courses");
  assert.equal(self, globalThis);
});

test("problems that pass are asked again, a little later each time", async () => {
  const busy = () => new Response("busy", { status: 503 });
  let s = scripted([busy, () => new Response("", { status: 500 }), json([1])]);
  assert.deepEqual(await s.api.get("x"), [1]);
  assert.deepEqual(s.waits, [2000, 3000]);
  s = scripted([busy]);
  const e = await failure(s.api.get("courses/1?token=SECRET"));
  assert.deepEqual([e.status, e.url, s.asked.length], [503, `${API}courses/1`, 6]);
  assert.deepEqual(s.waits, [2000, 3000, 5000, 9000, 17000]);
  s = scripted([() => new Response("403 Forbidden (Rate Limit Exceeded)", { status: 403 }), json([])]);
  await s.api.get("x");
  assert.equal(s.asked.length, 2);
  for (const status of [400, 401, 403, 404, 422]) {
    s = scripted([json({ errors: [{ message: "no" }, "way"] }, { status })]);
    assert.equal((await failure(s.api.get("x"))).message, `HTTP ${status} for ${API}x: no; way`);
    assert.equal(s.asked.length, 1, `${status} is final`);
  }
});

test("Retry-After: as long as Canvas asks for, up to a minute", async () => {
  const after = (value) => () => new Response("", { status: 429, headers: { "Retry-After": value } });
  const s = scripted([after("7"), after("0"), after("3600"), after(new Date(Date.now() + 30000).toUTCString()), after("soon"), json(1)]);
  await s.api.get("x");
  assert.deepEqual([s.waits[0], s.waits[1], s.waits[2], s.waits[4]], [7000, 3000, 60000, 17000]);
  assert.ok(s.waits[3] > 25000 && s.waits[3] <= 30000);
});

test("no connection: six tries, then an error without the address's details", async () => {
  const s = scripted([new TypeError(`Failed to fetch ${API}x?verifier=SECRET`)]);
  const e = await failure(s.api.get("x", { verifier: "SECRET" }));
  assert.equal(e.message, `HTTP network error for ${API}x: the connection failed`);
  assert.deepEqual(s.waits, [1000, 2000, 4000, 8000, 16000]);
  assert.equal(s.asked.filter((a) => a.redirect === "follow").length, 6);
});

test("no answer at all, or one that stops half-way, ends by itself and is asked for again", async () => {
  let s = scripted([never, never, json([1])], { timeout: 20 });
  assert.deepEqual(await s.api.get("x"), [1]);
  s = scripted([() => broken("while(1);[1,", "stall"), () => broken("[1,", "cut"), json([1])], { timeout: 20 });
  assert.deepEqual(await s.api.get("x"), [1]);
  assert.deepEqual(s.waits, [1000, 2000]);
  for (const [answer, what] of [[() => broken("[1", "stall"), "no answer in time"], [() => broken("[1", "cut"), "the connection failed"],
    // a connection closed early that the browser took for the end
    [() => new Response("[1,2]", { headers: { "Content-Length": "50" } }), "the answer was cut off"],
    [() => new Response("while(1);[1,2"), "the answer was cut off"]]) {
    s = scripted([answer], { timeout: 20 });
    assert.equal((await failure(s.api.get("x"))).message, `HTTP network error for ${API}x: ${what}`);
    assert.equal(s.asked.length, 3);
  }
  // slow, but something keeps coming: no limit on the whole
  s = scripted([() => new Response(new ReadableStream({
    async pull(c) {
      this.n = (this.n || 0) + 1;
      await new Promise((r) => setTimeout(r, 15));
      if (this.n > 6) c.close(); else c.enqueue(new TextEncoder().encode("1"));
    } }))], { timeout: 60 });
  assert.equal(await s.api.get("x"), 111111);
});

test("signed out, and answers that only look like it", async () => {
  for (const body of [UNAUTHENTICATED, { errors: [{ message: "Invalid access token." }] }, { errors: "Expired access token" }]) {
    const s = scripted([json(body, { status: 401 })]);
    assert.ok(await failure(s.api.get("x")) instanceof SignInError);
    assert.equal(s.asked.length, 1);
  }
  // a signed-in student asking for something closed: the sync goes on after this
  let s = scripted([json({ status: "unauthorized", errors: [{ message: "user not authorized to perform that action" }] }, { status: 401 })]);
  const e = await failure(s.api.get("x"));
  assert.ok(e instanceof CanvasError);
  assert.equal(e.status, 401);
  // the login page of Canvas
  s = scripted([() => from(`${BASE}/login/canvas`, new Response("<form>"))]);
  assert.ok(await failure(s.api.get("x")) instanceof SignInError);
  // another site's 401 isn't about the Canvas login
  s = scripted([() => from("https://files.example/1", json(UNAUTHENTICATED, { status: 401 }))]);
  assert.ok(await failure(s.api.download(`${BASE}/files/1`)) instanceof CanvasError);
});

test("signed out, with a university's login page", async () => {
  const html = () => from("https://login.example/idp", new Response("<form>", { headers: { "Content-Type": "text/html" } }));
  const toLogin = { type: "opaqueredirect", status: 0, headers: new Headers(), body: null };
  for (const page of [html, () => new TypeError("Failed to fetch")]) { // shown, or on a site the app may not read
    const s = scripted([(url, init) => (init.redirect === "manual" ? toLogin : page())]);
    assert.ok(await failure(s.api.get("x")) instanceof SignInError);
    assert.equal(s.asked.length, 0 + 1 + 1);
  }
  // signed in: then the HTML is the file you asked for, and a failed connection is one
  let s = scripted([(url, init) => (init.redirect === "manual" ? json({ id: 5 }) : html())]);
  assert.equal(await (await s.api.download(`${BASE}/files/1`)).text(), "<form>");
  let first = true;
  s = scripted([(url, init) => {
    if (init.redirect === "manual") return json({ id: 5 });
    if (first) { first = false; return new TypeError("x"); }
    return json([1]);
  }]);
  assert.deepEqual(await s.api.get("x"), [1]);
});

test("a page that isn't Canvas's answer", async () => {
  const s = scripted([new Response("<!doctype html><title>Welcome</title>")]);
  const e = await failure(s.api.get("users/self"));
  assert.deepEqual([e.name, e.status, s.asked.length], ["CanvasError", "unexpected answer", 1]);
});

test("lists: every page, and only from Canvas", async () => {
  const link = (url) => ({ headers: { Link: `<${API}x?page=1>; rel="current",<${url}>; rel="next",<${API}x?page=9>; rel="last"` } });
  let s = scripted([json([1, 2], link(`${API}x?page=2&per_page=100`)), json([3])]);
  assert.deepEqual(await s.api.getAll("x", { a: "b" }), [1, 2, 3]);
  assert.deepEqual(s.asked.map((a) => a.url), [`${API}x?a=b&per_page=100`, `${API}x?page=2&per_page=100`]);
  for (const next of ["https://evil.example/x", "http://canvas.example/api/v1/x?page=2", `${API}x?per_page=100`]) {
    s = scripted([json([1], link(next))]);
    assert.ok(await failure(s.api.getAll("x")) instanceof CanvasError, next);
    assert.equal(s.asked.length, 1, "never asked, and no endless circle");
  }
  s = scripted([json({ message: "not a list" })]);
  assert.deepEqual(await s.api.getAll("x", { per_page: 5 }), []);
  assert.ok(s.asked[0].url.endsWith("x?per_page=5"));
});

test("the login goes to Canvas's own address only, and strange addresses aren't opened", async () => {
  const { api, asked } = scripted([() => new Response("x", { status: 206 })]);
  const credentials = async (url) => {
    await api.download(url);
    await api.readRange(url, 0, 1);
    return new Set(asked.splice(0).map((a) => a.credentials));
  };
  assert.deepEqual(await credentials(`${BASE}/files/1/download?verifier=x`), new Set(["include"]));
  for (const url of ["https://canvas.example.evil.example/1", "https://canvas.example:444/1", "https://files.example/1",
    "https://evil.example/?https://canvas.example/", "http://localhost:1/"]) {
    assert.deepEqual(await credentials(url), new Set(["omit"]), url);
  }
  for (const url of ["http://canvas.example/1", "http://files.example/1", "https://canvas.example@evil.example/1",
    "https://me:SECRET@canvas.example/1"]) {
    const e = await failure(api.download(url));
    assert.ok(e instanceof CanvasError, url);
    assert.ok(!e.message.includes("SECRET"));
  }
  assert.equal(asked.length, 0);
});

test("a change: how it's sent", async () => {
  const { api, asked } = scripted([json({ id: 3 }), new Response(null, { status: 204 })]);
  const data = { "submission[file_ids][]": [1, 2], "submission[body]": "å & b", late: true, none: null };
  assert.deepEqual(await api.send("POST", "x/1", data), { id: 3 });
  assert.equal(String(asked[0].body), "submission%5Bfile_ids%5D%5B%5D=1&submission%5Bfile_ids%5D%5B%5D=2&submission%5Bbody%5D=%C3%A5+%26+b&late=true");
  assert.deepEqual([asked[0].method, asked[0].credentials, asked[0].redirect, asked[0].headers["X-CSRF-Token"]], ["POST", "include", "manual", CSRF]);
  assert.deepEqual(await api.send("DELETE", "x/1"), {});
  assert.equal(asked[1].body, undefined);
  await api.send("POST", "x/1", null, { answers: [{ id: 1 }] });
  assert.deepEqual([asked[2].body, asked[2].headers["Content-Type"]], ['{"answers":[{"id":1}]}', "application/json"]);
  await assert.rejects(api.send("GET", "x"));
  await assert.rejects(api.send("POST", "https://evil.example/x"));
  assert.equal(asked.length, 3);
});

test("a change is sent once, whatever happens, and it says when the outcome isn't known", async () => {
  const cases = [[never, "network error"], [new TypeError("x"), "network error"], [() => broken("{", "stall"), "network error"],
    [() => broken("{", "cut"), "network error"], [new Response("", { status: 500 }), 500], [new Response("", { status: 503 }), 503],
    [new Response("<html>"), "unexpected answer"]];
  for (const [answer, status] of cases) {
    const s = scripted([answer], { timeout: 20 });
    const e = await failure(s.api.send("POST", "x?token=SECRET", {}));
    assert.deepEqual([e.status, e.unsure, s.asked.length, s.waits], [status, true, 1, []]);
    assert.match(e.message, /it isn't known whether this went through/);
    assert.ok(!e.message.includes("SECRET"));
  }
  for (const status of [400, 403, 404, 409, 422, 429]) { // a clear no
    const s = scripted([json({ message: `no ${CSRF}` }, { status })]);
    const e = await failure(s.api.send("POST", "x", {}));
    assert.deepEqual([e.status, e.unsure, s.asked.length], [status, undefined, 1]);
    assert.ok(!e.message.includes("SECRET"), "not the csrf value either");
  }
});

test("a change without a login", async () => {
  let s = scripted([json({})], { csrf: async () => null });
  assert.ok(await failure(s.api.send("POST", "x", {})) instanceof SignInError);
  s = scripted([json({})], { csrf: null });
  assert.ok(await failure(s.api.send("POST", "x", {})) instanceof SignInError);
  assert.equal(s.asked.length, 0, "nothing sent");
  s = scripted([json(UNAUTHENTICATED, { status: 401 })]);
  assert.ok(await failure(s.api.send("POST", "x", {})) instanceof SignInError);
  // sent on to a login page: not followed (the csrf value would go along), but Canvas is asked who's signed in
  const redirected = { type: "opaqueredirect", status: 0, headers: new Headers(), body: null };
  s = scripted([redirected]);
  assert.ok(await failure(s.api.send("POST", "x", {})) instanceof SignInError);
  assert.deepEqual(s.asked.map((a) => a.method || "GET"), ["POST", "GET"]);
  s = scripted([redirected, json({ id: 5 })]);
  const e = await failure(s.api.send("POST", "x", {}));
  assert.deepEqual([e.status, e.unsure], ["redirect", true]);
});

test("an upload never carries the login, and only goes over https", async () => {
  const s = scripted([json({ id: 5 }, { status: 201, headers: { Location: "/api/v1/files/5" } })]);
  const blob = new Blob(["PDFDATA"]);
  const answer = await s.api.uploadFile("https://uploads.example/b?sig=1", { key: "k", acl: "private" }, 'a"b\n.pdf', blob, "application/pdf");
  assert.deepEqual(answer, { status: 201, location: "https://uploads.example/api/v1/files/5", answer: { id: 5 } });
  const { credentials, headers, body } = s.asked[0];
  assert.equal(credentials, "omit");
  assert.deepEqual(Object.keys(headers), ["Accept"]);
  assert.deepEqual([...body.keys()], ["key", "acl", "file"], "the file comes last");
  assert.deepEqual([body.get("file").name, body.get("file").type, await body.get("file").text()], ["a'b .pdf", "application/pdf", "PDFDATA"]);
  for (const url of ["http://uploads.example/b", "ftp://uploads.example", "nothing"]) await assert.rejects(s.api.uploadFile(url, {}, "a", blob));
  await s.api.uploadFile(`${BASE}/files_api`, {}, "a", blob); // Canvas keeping files itself: no login there either
  assert.equal(s.asked[1].credentials, "omit");
  assert.equal(s.asked.length, 2);
});

test("an upload's problems, once", async () => {
  const up = "https://uploads.example/b?sig=SECRET", blob = new Blob(["x"]);
  const send = (answer, options) => {
    const s = scripted([answer], options);
    return [s, s.api.uploadFile(up, {}, "a", blob)];
  };
  // the browser followed the redirect to Canvas's confirm address, without a login
  let [s, result] = send(() => from(`${API}files/7/create_success?uuid=u`, json(UNAUTHENTICATED, { status: 401 })));
  assert.deepEqual(await result, { status: 303, location: `${API}files/7/create_success?uuid=u`, answer: {} });
  [s, result] = send(() => from(`${BASE}/login/canvas`, new Response("<form>")));
  assert.ok(await failure(result) instanceof CanvasError);
  [s, result] = send(() => from("https://evil.example/x", json({ id: 1 })));
  assert.equal((await result).location, "https://evil.example/x", "for the caller to refuse");
  for (const answer of [new TypeError("x"), new Response("<Error>SECRET</Error>", { status: 403 }), new Response("", { status: 503 })]) {
    [s, result] = send(answer);
    const e = await failure(result);
    assert.ok(e instanceof CanvasError && !e.message.includes("SECRET"));
    assert.equal(s.asked.length, 1);
  }
});

test("part of a file: only if it's a part", async () => {
  const part = () => new Response("abcdef", { status: 206, headers: { "Content-Range": "bytes 4-9/10" } });
  let s = scripted([part]);
  const got = await s.api.readRange(`${BASE}/f`, -4, 4);
  assert.deepEqual([Buffer.from(got.data).toString(), got.total], ["abcd", 10], "never more than asked for");
  await s.api.readRange(`${BASE}/f`, 10, 5);
  assert.deepEqual(s.asked.map((a) => a.headers.Range), ["bytes=-4", "bytes=10-14"]);
  s = scripted([() => new Response("abc", { status: 206, headers: { "Content-Range": "bytes 0-2/*" } })]);
  assert.equal((await s.api.readRange(`${BASE}/f`, 0, 5)).total, null);
  let read = 0;
  s = scripted([() => new Response(new ReadableStream({ pull(c) { read++; c.enqueue(new Uint8Array(1000)); } }))]);
  assert.equal((await failure(s.api.readRange(`${BASE}/f?verifier=SECRET`, 0, 5))).message,
    `HTTP 200 for ${BASE}/f: the server sent the whole file instead of a part`);
  assert.ok(read < 5 && s.asked.length === 1, "and the whole file isn't read");
});

test("downloads", async () => {
  const size = 20 * 1024 * 1024 + 5;
  const big = () => {
    let left = size;
    return new Response(new ReadableStream({ pull(c) {
      const n = Math.min(left, 3000000);
      if (!n) return c.close();
      c.enqueue(new Uint8Array(n).fill(left % 251));
      left -= n;
    } }), { headers: { "Content-Length": String(size), "Content-Type": "text/html" } });
  };
  let s = scripted([big]);
  const seen = [];
  const blob = await s.api.download(`${BASE}/f`, (...x) => seen.push(x));
  assert.deepEqual([blob.size, blob.type], [size, ""]);
  assert.deepEqual([seen[0], seen.at(-1)], [[3000000, size], [size, size]]);
  assert.ok(Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(await new Response(big().body).arrayBuffer())));
  s = scripted([() => broken("%PDF", "cut", { "Content-Length": "9" }), () => broken("%PDF", "stall"), new Response("%PDF-1.4")], { timeout: 20 });
  assert.equal(await (await s.api.download(`${BASE}/f`)).text(), "%PDF-1.4", "never half a file");
  assert.equal((await scripted([new Response("")]).api.download(`${BASE}/f`)).size, 0);
});

test("a download with a limit stops as soon as it's over it, and isn't tried again", async () => {
  let read = 0;
  const endless = (headers = {}) => () => new Response(new ReadableStream({ pull(c) {
    read++;
    c.enqueue(new Uint8Array(1000));
  } }), { headers });
  for (const [headers, most] of [[{}, 13], [{ "Content-Length": "10001" }, 2],
    [{ "Content-Length": "50", "Content-Encoding": "gzip" }, 13]]) {
    read = 0;
    const { api, asked, waits } = scripted([endless(headers)]);
    const e = await failure(api.download(`${BASE}/f?verifier=SECRET`, null, { max: 10000 }));
    assert.ok(e instanceof CanvasError && e.tooBig);
    assert.equal(e.message, `HTTP unexpected answer for ${BASE}/f: the file is too big`);
    assert.ok(read <= most, `${read} pieces read`);
    assert.deepEqual([asked.length, waits.length], [1, 0]);
    assert.ok(asked[0].signal.aborted, "the connection is closed");
  }
  const { api } = scripted([new Response("12345")]);
  assert.equal((await api.download(`${BASE}/f`, null, { max: 5 })).size, 5);
});

test("keys in Canvas's error texts are left out", async () => {
  const said = `See ${BASE}/files/1?verifier=SECRET&x=1 or validation_token=SECRET or "token": "SECRET"`;
  for (const body of [{ message: said }, { errors: [{ message: said }] }, { errors: { file: [{ url: `${BASE}/a?sig=SECRET`, verifier: "SECRET" }] } }]) {
    const e = await failure(scripted([json(body, { status: 400 })]).api.get("x"));
    assert.ok(!e.message.includes("SECRET"), e.message);
    assert.ok(e.message.includes(`${BASE}/`));
  }
});

test("error texts are the ones Python gives", { skip: noPython }, async () => {
  const bodies = [{ errors: [{ message: "a" }, "b", {}, 3] }, { errors: "text" }, { message: "m", status: "s" }, { status: "s" }, {},
    [1], "text", 5, null, { errors: [], message: "after an empty list" }, { errors: [{ message: "é".repeat(300) }] }, { message: "😀".repeat(250) }];
  const texts = [...bodies.map((b) => JSON.stringify(b)), "", "not json", "while(1);{\"message\":\"m\"}", "<html>"];
  const theirs = python("import settings, canvas_api; out = [canvas_api._detail(t) for t in data]", texts);
  const mine = [];
  for (const t of texts) {
    const e = await failure(scripted([new Response(t, { status: 400 })]).api.get("x"));
    mine.push(e.message.split(`${API}x`)[1].replace(/^: /, ""));
  }
  assert.deepEqual(mine, theirs);
});

describe("over HTTP", () => {
  let fake, browser, api;
  const waits = [];
  before(async () => { fake = await startFakeCanvas({ extras: true }); });
  after(() => fake.close());
  const connect = async (options = {}) => {
    fake.state.clearLog();
    fake.state.signedOut = "401";
    waits.length = 0;
    browser = browserFetch();
    await browser.login(fake.url);
    api = new Canvas(fake.url, { fetch: browser.fetch, csrf: browser.csrf(fake.url), sleep: async (ms) => { waits.push(ms); }, ...options });
  };

  test("reading, pages of lists and problems on the way", async () => {
    await connect();
    assert.equal((await api.get("users/self")).id, 5);
    fake.state.data["courses/1/users"] = Array.from({ length: 250 }, (_, i) => ({ id: i }));
    assert.equal((await api.getAll("courses/1/users")).length, 250);
    for (const how of [500, "rate limit", "drop", "cut"]) {
      fake.state.fail("users/self", how);
      assert.equal((await api.get("users/self")).id, 5, how);
    }
    assert.equal(waits.length, 4);
    fake.state.delay = (r) => (fake.state.requests.filter((x) => x.path === r.path).length < 2 ? 300 : 0);
    fake.state.clearLog();
    await connect({ timeout: 100 });
    fake.state.clearLog();
    assert.equal((await api.get("users/self")).id, 5, "the first one took too long");
    fake.state.delay = 0;
    assert.equal((await failure(api.get("courses/2/assignments"))).status, 403);
  });

  test("files come from another server, which never sees the login", async () => {
    await connect();
    const { url } = await api.get("courses/1/files/701");
    const bytes = fake.state.data.files[701].bytes;
    assert.ok(Buffer.from(await (await api.download(url)).arrayBuffer()).equals(bytes));
    const end = await api.readRange(url, -20, 20);
    assert.ok(Buffer.from(end.data).equals(bytes.subarray(-20)));
    assert.equal(end.total, bytes.length);
    assert.ok(Buffer.from((await api.readRange(url, 5, 7)).data).equals(bytes.subarray(5, 12)));
    assert.equal((await failure(api.readRange(url, bytes.length + 5, 7))).status, 416);
    fake.state.fail(/^\/files\/[\w-]{36}/, "cut");
    assert.equal((await api.download(url)).size, bytes.length);
    assert.equal(fake.state.leaks.length, 0);
    assert.ok(fake.state.requests.some((r) => r.server === "files"));
  });

  test("changes and uploads, in each way Canvas confirms them", async () => {
    await connect();
    assert.equal((await api.send("POST", "groups/72/memberships", { user_id: "self" })).group_id, 72);
    for (const mode of ["201", "303", "301"]) {
      fake.state.uploadMode = mode;
      const ticket = await api.send("POST", "courses/1/assignments/11/submissions/self/files", { name: "r.pdf", size: "3" });
      const up = await api.uploadFile(ticket.upload_url, ticket.upload_params, "r.pdf", new Blob(["abc"]), "application/pdf");
      assert.equal(new URL(up.location).host, api.host);
      const id = mode === "201" ? up.answer.id : (await api.get(up.location)).id;
      assert.equal(id, fake.state.uploads.at(-1).id);
      assert.equal(up.status, mode === "201" ? 201 : 303);
    }
    fake.state.uploadMode = "201";
    const { params, filename, type, bytes, credentials } = fake.state.uploads[0];
    assert.deepEqual([params, filename, type, bytes.toString(), credentials], [{ key: "k1", Policy: "p", filename: "r.pdf" }, "r.pdf", "application/pdf", "abc", false]);
    assert.deepEqual([fake.state.leaks.length, fake.state.confirms.at(-1).signedIn], [0, true]);
    // sent once, though Canvas had a problem or went silent
    for (const how of [500, "drop", "cut"]) {
      fake.state.clearLog();
      fake.state.fail("memberships", how);
      const e = await failure(api.send("DELETE", "groups/72/memberships/self"));
      assert.deepEqual([e.unsure, fake.state.changes().length], [true, 1], String(how));
    }
    await connect({ csrf: async () => "wrong" });
    assert.equal((await failure(api.send("DELETE", "groups/72/memberships/self"))).status, 422);
  });

  test("signed out, in each way a Canvas shows it", async () => {
    for (const how of ["401", "login", "sso"]) {
      await connect();
      fake.state.logout();
      fake.state.signedOut = how;
      assert.ok(await failure(api.get("users/self")) instanceof SignInError, how);
      assert.ok(await failure(api.getAll("courses")) instanceof SignInError, how);
      assert.ok(await failure(api.download(`${fake.url}/files/701/download`)) instanceof SignInError, how);
      assert.ok(await failure(api.send("POST", "groups/72/memberships", {})) instanceof SignInError, how);
      assert.equal(fake.state.changes().length, 1);
      assert.deepEqual(waits, []);
    }
  });
});
