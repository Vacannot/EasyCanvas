// app.js: what the page gets: the quiz's requests, who is signed in, storage errors, the status
import assert from "node:assert/strict";
import { test } from "node:test";
import { App } from "../extension/backend/app.js";
import { StoreError } from "../extension/backend/errors.js";
import { Groups } from "../extension/backend/groups.js";
import { HandIn } from "../extension/backend/handin.js";
import { Quizzes } from "../extension/backend/quizzes.js";
import { Syncer } from "../extension/backend/sync.js";
import { fakeApi, signIn } from "./fakeapi.js";
import { sampleCache } from "./sample.js";

for (const level of ["warn", "error"]) console[level] = () => {};

async function setup() {
  const cache = await sampleCache(), api = fakeApi(), makeApi = () => api;
  await signIn(cache);
  const app = new App({ cache, makeApi, syncer: new Syncer(cache, makeApi), quizzes: new Quizzes(cache, makeApi),
    groups: new Groups(cache, makeApi), handin: new HandIn(cache, makeApi), files: {},
    env: { version: "1", hasPermission: async () => true } });
  return { cache, api, app, post: (path, body) => app.request("POST", path, body) };
}

test("a quiz's answers and turning in name their attempt", async () => {
  const { app, api, post } = await setup();
  for (const attempt of [undefined, null, "3", 1.5]) {
    for (const [path, more] of [["answer", { answers: [{ id: 1, answer: 1 }] }], ["turn-in", { confirm: true }]]) {
      const r = await post(`/api/quiz/${path}`, { quiz_id: 41, attempt, ...more });
      assert.deepEqual(r, { status: 400, body: { error: "need quiz_id and attempt" } });
    }
  }
  const over = { status: 409, body: { error: "This attempt is already finished in Canvas: it was turned in, or its time ran out.",
    finished: true } };
  assert.deepEqual(await post("/api/quiz/answer", { quiz_id: 41, attempt: 1, answers: [{ id: 1, answer: 1 }] }), over);
  assert.deepEqual(await post("/api/quiz/turn-in", { quiz_id: 41, attempt: 1, confirm: true }), over);
  assert.deepEqual(await app.request("GET", "/api/quiz/time?id=41&attempt=1"), over);
  assert.deepEqual(api.writes, []);
});

test("somebody else is signed in: the page is told who, and what to do", async () => {
  const { api, post } = await setup();
  api.data["users/self"] = { id: 99, short_name: "Bo" };
  for (const [path, body] of [["/api/group", { group_id: 72, action: "join", confirm: true }],
    ["/api/quiz/start", { quiz_id: 41, confirm: true }]]) {
    const r = await post(path, body);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /^You're signed in to Canvas as Bo, but the app holds Ada's courses, so .*Sign in to Canvas as Ada/);
  }
  assert.deepEqual(api.writes, []);
});

test("a storage error is told as it is", async () => {
  const { cache, post } = await setup();
  cache.store.commit = async () => { throw new StoreError("There's no room left."); };
  assert.deepEqual(await post("/api/hide", { kind: "task", id: 11 }), { status: 500, body: { error: "There's no room left." } });
});

test("the status has the account and data_version", async () => {
  const { app } = await setup();
  const before = (await app.request("GET", "/api/status")).body;
  assert.deepEqual([before.account, typeof before.data_version], ["Ada", "number"]);
  await app.syncer.run();
  assert.ok((await app.request("GET", "/api/status")).body.data_version > before.data_version);
});
