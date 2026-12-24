// Where everything is kept: tables of (key, value) rows, and blobs (file bytes). IdbStore is the real one, in the
// browser's IndexedDB; MemoryStore is the same thing in memory, for the tests. cache.js is the only user of the tables.
import { StoreError } from "./errors.js";

export const TABLES = ["courses", "coursedata", "course_sync", "people", "quiz_reviews", "ai_answers", "ai_links",
  "zip_contents", "downloads", "images", "hidden", "course_nicknames", "file_search", "changes", "task_obligation",
  "ai_obligation", "state"];

const BLOBS = "blobs"; // not a table: loadAll leaves it out
const VERSION = 1; // of the database's layout: raise it when TABLES grows, and what's missing is made

function check(ops) {
  for (const { op, table } of ops) {
    if (op !== "put" && op !== "delete") throw new Error(`Unknown operation: ${op}`);
    if (!TABLES.includes(table)) throw new Error(`Unknown table: ${table}`);
  }
}

export class MemoryStore {
  constructor() {
    this.tables = new Map(TABLES.map((t) => [t, new Map()]));
    this.blobs = new Map();
  }

  async open() {}

  async loadAll() {
    return Object.fromEntries([...this.tables].map(([t, rows]) => [t, structuredClone([...rows])]));
  }

  async commit(ops) {
    check(ops);
    // all, or it throws here
    const copies = ops.map((o) => (o.op === "put" ? { ...o, value: structuredClone(o.value) } : o));
    for (const { op, table, key, value } of copies) {
      if (op === "put") this.tables.get(table).set(key, value);
      else this.tables.get(table).delete(key);
    }
  }

  async getBlob(key) { return this.blobs.get(key) ?? null; }
  async putBlob(key, blob) { this.blobs.set(key, blob); }
  async deleteBlob(key) { this.blobs.delete(key); }
  async blobKeys() { return [...this.blobs.keys()]; }

  async clear() {
    for (const rows of this.tables.values()) rows.clear();
    this.blobs.clear();
  }
}

// What went wrong, in words for the user (these messages reach the page)
function plain(error) {
  const name = error?.name;
  if (name === "QuotaExceededError") {
    return new StoreError("There's no room left to save this: the browser's storage or your disk is full. " +
                          "Free some space (Settings lists your downloaded files), then try again.");
  }
  if (name === "VersionError") return new StoreError("EasyCanvas was updated in another tab. Reload this page.");
  return new StoreError(`The browser couldn't read or save the app's data (${name || "unknown error"}). ` +
                        "Reload the page and try again.");
}

const answer = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

export class IdbStore {
  constructor(name = "easycanvas") {
    this.name = name;
    this.opening = null; // the promise of the open database
  }

  async open() {
    await this._db();
  }

  /** The open database; opened again if the browser closed it (it may, for example when site data is cleared). */
  _db() {
    if (!this.opening) {
      const mine = this._open(() => { if (this.opening === mine) this.opening = null; });
      this.opening = mine;
      mine.catch(() => { if (this.opening === mine) this.opening = null; }); // the next use tries again
    }
    return this.opening;
  }

  _open(closed) {
    return new Promise((resolve, reject) => {
      let gaveUp = false;
      let request;
      try { request = indexedDB.open(this.name, VERSION); } catch (e) { reject(plain(e)); return; }
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const name of [...TABLES, BLOBS]) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      };
      // another tab has the database open in an older layout and didn't let go of it
      request.onblocked = () => {
        gaveUp = true;
        reject(new StoreError("EasyCanvas is open in another tab with an older version. Close that tab, " +
                              "then reload this page."));
      };
      request.onerror = () => reject(plain(request.error));
      request.onsuccess = () => {
        const db = request.result;
        if (gaveUp) { db.close(); return; }
        db.onversionchange = () => { db.close(); closed(); }; // a newer version of the app wants in: never block it
        db.onclose = closed;
        resolve(db);
      };
    });
  }

  /** Runs work(tx) in one transaction and waits until it's saved. work makes its requests at once, and may return a
   * promise of their answers. */
  async _transaction(names, mode, work) {
    const db = await this._db();
    let tx;
    try {
      tx = db.transaction(names, mode);
    } catch (e) {
      if (e.name === "InvalidStateError") this.opening = null; // closed under us: the next use opens it again
      throw plain(e);
    }
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error); // a full disk may show only here
    });
    done.catch(() => {}); // when work() fails first, its own error is the one that's told
    try {
      const result = await work(tx);
      await done;
      return result;
    } catch (e) {
      try { tx.abort(); } catch { /* it has ended already */ }
      throw plain(tx.error || e);
    }
  }

  loadAll() {
    return this._transaction(TABLES, "readonly", async (tx) => {
      const tables = await Promise.all(TABLES.map(async (name) => {
        const [keys, values] = await Promise.all([answer(tx.objectStore(name).getAllKeys()),
          answer(tx.objectStore(name).getAll())]);
        return [name, keys.map((key, i) => [key, values[i]])];
      }));
      return Object.fromEntries(tables);
    });
  }

  async commit(ops) {
    check(ops);
    if (!ops.length) return;
    await this._transaction([...new Set(ops.map((o) => o.table))], "readwrite", (tx) => {
      for (const { op, table, key, value } of ops) {
        if (op === "put") tx.objectStore(table).put(value, key);
        else tx.objectStore(table).delete(key);
      }
    });
  }

  async getBlob(key) {
    return (await this._transaction([BLOBS], "readonly", (tx) => answer(tx.objectStore(BLOBS).get(key)))) ?? null;
  }

  async putBlob(key, blob) {
    await this._transaction([BLOBS], "readwrite", (tx) => { tx.objectStore(BLOBS).put(blob, key); });
  }

  async deleteBlob(key) {
    await this._transaction([BLOBS], "readwrite", (tx) => { tx.objectStore(BLOBS).delete(key); });
  }

  blobKeys() {
    return this._transaction([BLOBS], "readonly", (tx) => answer(tx.objectStore(BLOBS).getAllKeys()));
  }

  async clear() {
    await this._transaction([...TABLES, BLOBS], "readwrite", (tx) => {
      for (const name of [...TABLES, BLOBS]) tx.objectStore(name).clear();
    });
  }
}
