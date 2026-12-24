// main.js: starts the backend in this tab (or finds the tab that has it) and hands it to the page.
// This is the only backend file that knows it's inside a browser extension.
import { Placer } from "./ai_files.js";
import { Classifier } from "./ai_obligation.js";
import { Ranker } from "./ai.js";
import { App, DEFAULT_BASE_URL } from "./app.js";
import { Bridge } from "./bridge.js";
import { Cache } from "./cache.js";
import { Canvas } from "./canvas.js";
import { afterSync } from "./changes.js";
import { Files } from "./files.js";
import { Groups } from "./groups.js";
import { HandIn } from "./handin.js";
import { Quizzes } from "./quizzes.js";
import { IdbStore } from "./store.js";
import { syncDue, Syncer } from "./sync.js";
import { sharedClient } from "./textclient.js";

const ext = globalThis.browser ?? globalThis.chrome;

const originPattern = (baseUrl) => { const u = new URL(baseUrl); return `${u.protocol}//${u.hostname}/*`; };

// Canvas gives a signed-in browser this value in a cookie, and wants it back in a header with every change
async function csrf(baseUrl) {
  const cookie = await ext.cookies.get({ url: baseUrl, name: "_csrf_token" });
  return cookie ? decodeURIComponent(cookie.value) : null;
}

function notify(title, message) {
  return ext.notifications.create({ type: "basic", iconUrl: ext.runtime.getURL("icons/128.png"), title, message });
}

async function start() {
  // without this the browser may throw the data away when the disk is nearly full
  navigator.storage?.persist?.().catch(() => {});
  const store = new IdbStore("easycanvas");
  await store.open();
  const cache = await Cache.open(store);
  const makeApi = (baseUrl = cache.getState("base_url") || DEFAULT_BASE_URL) => new Canvas(baseUrl, { csrf: () => csrf(baseUrl) });
  const textClient = sharedClient();
  const files = new Files(cache, () => makeApi(), store, textClient);
  await files.reload();
  const syncer = new Syncer(cache, () => makeApi());
  syncer.afterSync = (startedAt) => afterSync(cache, startedAt, notify);
  const app = new App({
    cache, syncer, files, textClient, makeApi,
    groups: new Groups(cache, () => makeApi()), quizzes: new Quizzes(cache, () => makeApi()),
    handin: new HandIn(cache, () => makeApi()),
    ranker: new Ranker(cache), placer: new Placer(cache, files), classifier: new Classifier(cache, files),
    env: { version: ext.runtime.getManifest().version,
           hasPermission: (baseUrl) => ext.permissions.contains({ origins: [originPattern(baseUrl)] }) },
  });
  files.textIndex.kick(); // search inside files: read downloads not indexed yet, in the background
  if (syncDue(cache)) syncer.start();
  return app;
}

globalThis.dispatchEvent(new CustomEvent("easycanvas-backend", { detail: new Bridge(start) }));
