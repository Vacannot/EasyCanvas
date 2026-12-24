import assert from "node:assert/strict";
import { test } from "node:test";
import { StoreError } from "../extension/backend/errors.js";
import { IdbStore, MemoryStore } from "../extension/backend/store.js";
import { storeConformance } from "./store-conformance.js";

test("MemoryStore does what the app expects of a store", async () => {
  const store = new MemoryStore();
  await store.open();
  assert.ok(await storeConformance(store) > 20);
});

/** Just enough of IndexedDB to fail: `open` and `save` give the error (or null) for opening and for a transaction. */
function failing({ open = null, save = null, blocked = false }) {
  const later = (request, event) => { queueMicrotask(() => request[event]?.()); return request; };
  const transaction = () => {
    const tx = { error: save, abort() {}, objectStore: () => ({ put() {}, delete() {}, get: () => later({}, "onsuccess") }) };
    setTimeout(() => (save ? tx.onabort() : tx.oncomplete()));
    return tx;
  };
  return { open: () => later({ error: open, result: { transaction } },
    blocked ? "onblocked" : open ? "onerror" : "onsuccess") };
}

test("IdbStore's errors are StoreErrors with a text for the user", async (t) => {
  t.after(() => { delete globalThis.indexedDB; });
  const says = async (fake, what, message) => {
    globalThis.indexedDB = failing(fake);
    await assert.rejects(what(new IdbStore()), (e) => {
      assert.ok(e instanceof StoreError, e.name);
      assert.equal(e.name, "StoreError");
      assert.match(e.message, message);
      return true;
    });
  };
  const error = (name) => new DOMException("internal words", name);
  const save = (store) => store.commit([{ op: "put", table: "state", key: "a", value: 1 }]);
  await says({ save: error("QuotaExceededError") }, save, /^There's no room left to save this: .* Free some space \(Set/);
  await says({ save: error("QuotaExceededError") }, (s) => s.putBlob("file:1", new Blob(["x"])), /^There's no room left/);
  await says({ save: error("UnknownError") }, save, /couldn't read or save the app's data \(UnknownError\)\. Reload/);
  await says({ open: error("VersionError") }, (s) => s.open(), /^EasyCanvas was updated in another tab/);
  await says({ blocked: true }, (s) => s.open(), /^EasyCanvas is open in another tab with an older version/);
  globalThis.indexedDB = failing({});
  await save(new IdbStore());
});
