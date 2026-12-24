// Several tabs, one backend (backend/bridge.js)
import assert from "node:assert/strict";
import { test } from "node:test";
import { Bridge } from "../extension/backend/bridge.js";

// One browser: a lock that tabs queue for, and a channel between them. Closing a tab frees its lock and its channel.
function browser() {
  const tabs = new Set();
  let holder = null;
  const queue = [];
  const next = () => {
    if (holder || !queue.length) return;
    const entry = queue.shift();
    if (entry.tab.closed) { next(); return; }
    holder = entry.tab;
    const done = () => { if (holder === entry.tab) { holder = null; next(); } };
    entry.tab.free = done;
    entry.run().then((v) => { done(); entry.resolve(v); }, (e) => { done(); entry.reject(e); });
  };
  return {
    open(start) {
      const tab = { closed: false, free: () => {} };
      class Channel {
        constructor() { tab.channel = this; }
        postMessage(data) {
          if (tab.closed) return;
          for (const other of tabs) {
            if (other !== tab) setTimeout(() => { if (!other.closed) other.channel.onmessage?.({ data: structuredClone(data) }); });
          }
        }
      }
      tabs.add(tab);
      const locks = { request: (name, run) => new Promise((resolve, reject) => { queue.push({ tab, run, resolve, reject }); setTimeout(next); }) };
      tab.bridge = new Bridge(start, { locks, Channel });
      tab.close = () => { tab.closed = true; tabs.delete(tab); tab.free(); };
      return tab;
    },
  };
}

const backend = (name, log) => async () => ({
  request: async (method, path, body) => {
    log.push([name, path]);
    if (path === "/bad") throw new Error("plain words");
    if (path === "/slow") await new Promise((r) => setTimeout(r, 100));
    return { status: 200, body: { by: name, got: body } };
  },
  fileBlob: async (path) => new Blob([`${name} ${path}`]),
});

test("the first tab runs the backend and answers the others", async () => {
  const b = browser(), log = [];
  const one = b.open(backend("one", log)), two = b.open(backend("two", log));
  assert.equal((await one.bridge.request("GET", "/a")).body.by, "one");
  const r = await two.bridge.request("POST", "/b", { x: 1 });
  assert.deepEqual(r.body, { by: "one", got: { x: 1 } });
  assert.equal(await (await two.bridge.fileBlob("/files/1/view")).text(), "one /files/1/view");
  await assert.rejects(two.bridge.request("GET", "/bad"), /plain words/);
  one.close(); two.close();
});

test("a request made before any backend is ready is answered once", async () => {
  const b = browser(), log = [];
  const one = b.open(async () => { await new Promise((r) => setTimeout(r, 900)); return backend("one", log)(); });
  const two = b.open(backend("two", log));
  const [x, y] = await Promise.all([one.bridge.request("GET", "/x"), two.bridge.request("GET", "/y")]);
  assert.equal(x.body.by, "one");
  assert.equal(y.body.by, "one");
  assert.deepEqual(log.map(([, p]) => p).sort(), ["/x", "/y"]);
  one.close(); two.close();
});

test("the next tab takes over; an accepted request isn't run again", async () => {
  const b = browser(), log = [];
  const one = b.open(backend("one", log)), two = b.open(backend("two", log)), three = b.open(backend("three", log));
  await one.bridge.request("GET", "/a");
  const mine = assert.rejects(two.bridge.request("POST", "/slow"), /was closed/);
  const other = assert.rejects(three.bridge.request("POST", "/slow"), /was closed/);
  await new Promise((r) => setTimeout(r, 40)); // accepted, not finished
  one.close();
  await Promise.all([mine, other]);
  assert.equal(log.filter(([, p]) => p === "/slow").length, 2, "one each: neither was sent to the new leader");
  assert.equal((await three.bridge.request("GET", "/after")).body.by, "two");
  two.close(); three.close();
});

test("a backend that can't start says why", async () => {
  const b = browser();
  const one = b.open(async () => { throw new Error("no storage"); });
  await assert.rejects(one.bridge.request("GET", "/a"), /no storage/);
  await assert.rejects(one.bridge.request("GET", "/b"), /no storage/);
  one.close();
});
