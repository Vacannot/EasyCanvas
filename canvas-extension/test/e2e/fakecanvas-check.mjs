// Checks test/fakecanvas.js by itself: node test/e2e/fakecanvas-check.mjs (offline).
import assert from "node:assert/strict";
import {startFakeCanvas, QUIZ_TOKEN} from "../fakecanvas.js";

let passed = 0;
const failed = [];
async function check(name, run) {
  try { await run(); passed++; console.log("ok   "
    + name); } catch (e) { failed.push(name); console.log(`FAIL ${name}\n${e.message}`); }
}

/** A tiny browser: keeps cookies per host name (ports don't matter), adds the csrf header, follows nothing. */
function browser() {
  const jar = {};
  return async (address, {method = "GET", headers = {}, body, csrf = true, cookies = true} = {}) => {
    const mine = jar[new URL(address).hostname] ||= {};
    const h = {...headers};
    if (cookies && Object.keys(mine).length) h.Cookie = Object.entries(mine).map(([k, v]) => `${k}=${v}`).join("; ");
    if (method !== "GET" && csrf && mine._csrf_token) h["X-CSRF-Token"] = decodeURIComponent(mine._csrf_token);
    const r = await fetch(address, {method, headers: h, body, redirect: "manual"});
    for (const c of r.headers.getSetCookie()) {
      const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
      if (v) mine[k] = v; else delete mine[k];
    }
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text.replace(/^while\(1\);/, "")); } catch { /* not JSON */ }
    return {status: r.status, headers: r.headers, text, data, jar: mine};
  };
}

const fake = await startFakeCanvas({extras: true}), {state, url} = fake, go = browser();
const api = (path, opts) => go(`${url}/api/v1/${path}`, opts);
const form = (o) => ({method: "POST", body: new URLSearchParams(o)});

await check("signed out, signed in, logged out", async () => {
  let r = await api("courses");
  assert.equal(r.status, 401);
  assert.equal(r.text, '{"status":"unauthenticated","errors":[{"message":"user authorization required"}]}');
  await go(url + "/login/fake");
  r = await api("courses");
  assert.equal(r.status, 200);
  assert.ok(r.text.startsWith("while(1);["));
  state.logout();
  assert.equal((await api("courses")).status, 401);
  state.signedOut = "login";
  assert.equal((await api("courses")).headers.get("location"), url + "/login/canvas");
  state.signedOut = "sso";
  assert.equal((await api("courses")).headers.get("location"), fake.filesUrl + "/sso/login");
  state.signedOut = "401";
  await go(url + "/login/fake");
});
await check("paging: 10 at a time, per_page and page honoured", async () => {
  state.data["courses/4/pages"] = Array.from({length: 23}, (_, i) => ({url: "p" + i, title: "P" + i}));
  let next = `${url}/api/v1/courses/4/pages?sort=title`;
  const sizes = [];
  while (next) {
    const r = await go(next);
    sizes.push(r.data.length);
    next = /<([^>]+)>; rel="next"/.exec(r.headers.get("link"))?.[1];
  }
  assert.deepEqual(sizes, [10, 10, 3]);
  assert.equal((await api("courses/4/pages?per_page=100")).data.length, 23);
  assert.equal((await api("courses/4/pages?per_page=5&page=5")).data.length, 3);
});
await check("changes need the csrf header; joining and leaving a group", async () => {
  assert.equal((await api("groups/72/memberships", {...form({user_id: "self"}), csrf: false})).status, 422);
  assert.equal((await api("groups/72/memberships", form({user_id: "self"}))).status, 200);
  assert.deepEqual((await api("users/self/groups")).data.map((g) => g.id), [71, 72]);
  assert.equal((await api("groups/72/memberships/self", {method: "DELETE"})).status, 200);
  assert.deepEqual((await api("users/self/groups")).data.map((g) => g.id), [71]);
  assert.equal((await api("groups/73x/memberships", form({}))).status, 404);
});
await check("a quiz: start, answer, turn in", async () => {
  const at = "courses/1/quizzes/41/submissions", post = (b) => ({method: "POST", body: JSON.stringify(b),
    headers: {"Content-Type": "application/json"}});
  const sub = (await api(at, form({}))).data.quiz_submissions[0];
  assert.deepEqual([sub.id, sub.attempt, sub.validation_token], [900, 3, QUIZ_TOKEN]);
  assert.equal((await api(at, form({}))).status, 409);
  const answer = {attempt: 3, validation_token: QUIZ_TOKEN, quiz_questions: [{id: 1, answer: 11}]};
  assert.equal((await api("quiz_submissions/900/questions", post({...answer, validation_token: "x"}))).status, 403);
  assert.equal((await api("quiz_submissions/900/questions", post(answer))).status, 200);
  assert.equal((await api("quiz_submissions/900/questions")).data.quiz_submission_questions[0].answer, 11);
  assert.ok((await api(at + "/900/time")).data.time_left > 1700);
  const done = await api(at + "/900/complete", form({attempt: "3", validation_token: QUIZ_TOKEN}));
  assert.equal(done.data.quiz_submissions[0].score, 3);
  assert.equal((await api("quiz_submissions/900/questions", post(answer))).status, 400);
  const q = (await api("quiz_submissions/900/questions")).data.quiz_submission_questions[0];
  assert.deepEqual([q.answer, q.correct], [null, true]);
});
await check("handing in: ticket, upload, confirm, submit", async () => {
  for (const mode of ["201", "303"]) {
    state.uploadMode = mode;
    const t = (await api("courses/4/assignments/401/submissions/self/files", form({name: "r.pdf", size: "3"}))).data;
    const body = new FormData();
    for (const [k, v] of Object.entries(t.upload_params)) body.set(k, v);
    body.set("file", new Blob(["abc"], {type: "application/pdf"}), "r.pdf");
    const up = await go(t.upload_url, {method: "POST", body, csrf: false});
    assert.equal(up.status, +mode);
    assert.ok(up.headers.get("location").startsWith(url + "/api/v1/files/"));
    const id = (await go(up.headers.get("location"))).data?.id ?? up.data?.id;
    const last = state.uploads.at(-1);
    assert.deepEqual([last.id, last.bytes.toString(), last.filename, last.credentials], [id, "abc", "r.pdf", false]);
    const done = await api("courses/4/assignments/401/submissions",
      form({"submission[submission_type]": "online_upload",
      "submission[file_ids][]": String(id)}));
    assert.equal(done.status, 201);
  }
  assert.equal((await api("courses/4/assignments/401?include[]=submission")).data.submission.attempt, 2);
  assert.equal((await api("courses/4/assignments/401/submissions", form({"submission[submission_type]": "online_upload",
    "submission[file_ids][]": "12345"}))).status, 400);
});
await check("files: redirect to the other host, ranges, a verifier in place of a login, locked files", async () => {
  const meta = (await api("courses/4/files/714")).data, r = await go(meta.url);
  assert.equal(r.status, 302);
  const at = r.headers.get("location");
  assert.ok(at.startsWith(fake.filesUrl));
  const part = await go(at, {headers: {Range: "bytes=-22"}});
  assert.equal(part.headers.get("content-range"), `bytes ${meta.size - 22}-${meta.size - 1}/${meta.size}`);
  assert.equal(part.headers.get("access-control-allow-origin"), null);
  assert.ok(part.text.startsWith("PK\x05\x06"));
  assert.equal((await go(at, {headers: {Range: "bytes=0-3"}})).text, "PK\x03\x04");
  assert.equal((await go(at, {headers: {Cookie: "_normandy_session=x"}})).status, 400);
  assert.equal(state.leaks.length, 1);
  assert.equal((await go(meta.url, {cookies: false})).status, 302);
  assert.ok((await go(meta.url.replace(/verifier=.*/, "verifier=no"),
    {cookies: false})).headers.get("location").endsWith("/login/canvas"));
  assert.equal((await go(url + "/files/702/download")).status, 403);
});
await check("failures, delays and new versions on demand", async () => {
  state.fail("courses/1/pages", 500, 2);
  state.fail("courses/1/folders", "rate limit");
  state.fail("courses/1/files", 429);
  assert.deepEqual([(await api("courses/1/pages")).status, (await api("courses/1/pages")).status,
    (await api("courses/1/pages")).status],
    [500, 500, 200]);
  const r = await api("courses/1/folders");
  assert.deepEqual([r.status, /rate limit/i.test(r.text)], [403, true]);
  assert.equal((await api("courses/1/files")).status, 429);
  state.fail("users/self", "drop");
  await assert.rejects(api("users/self"));
  state.fail("users/self", "cut");
  await assert.rejects(api("users/self"));
  state.delay = 60;
  const start = performance.now();
  await api("users/self");
  assert.ok(performance.now() - start > 50);
  state.delay = 0;
  const before = (await api("courses/4/files/715")).data;
  state.updateFile(715, "new text");
  const after = (await api("courses/4/files/715")).data;
  assert.notEqual(before.updated_at, after.updated_at);
  assert.equal(after.size, 8);
});
await fake.close();
console.log(`\n${passed} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
