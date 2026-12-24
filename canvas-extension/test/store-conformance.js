// What cache.js and files.js expect of a store. Runs on MemoryStore in Node (store.test.js) and on IdbStore in a real
// browser (the browser tests), so no Node modules here. The store must be empty and open; it's left empty.
// Throws at the first thing that's wrong; returns how many things were checked.
import { TABLES } from "../extension/backend/store.js";

export async function storeConformance(store) {
  let checked = 0;
  const same = (got, want, what) => {
    checked++;
    const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
    if (a !== b) throw new Error(`${what}: got ${a}, wanted ${b}`);
  };
  const refused = async (promise, what) => {
    checked++;
    let error = null;
    try { await promise; } catch (e) { error = e; }
    if (!(error instanceof Error)) throw new Error(`${what}: should have failed with an Error`);
  };
  const put = (table, key, value) => ({ op: "put", table, key, value });
  const table = async (name) => (await store.loadAll())[name].sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));

  // empty: every table is there, with nothing in it
  same(Object.keys(await store.loadAll()).sort(), [...TABLES].sort(), "tables");
  same(Object.values(await store.loadAll()).flat(), [], "a new store is empty");
  same(await store.blobKeys(), [], "no blobs yet");

  // put, replace, delete; number and text keys are different keys
  await store.commit([put("courses", 1, { id: 1, name: "Å \u0000 \ud835\udc65" }), put("courses", 2, { id: 2 }),
    put("state", "a|b", { value: [1, null, { x: "" }] })]);
  same(await table("courses"), [[1, { id: 1, name: "Å \u0000 \ud835\udc65" }], [2, { id: 2 }]],
    "rows come back as they were");
  same(await table("state"), [["a|b", { value: [1, null, { x: "" }] }]], "nested values and text keys");
  await store.commit([put("courses", 1, { id: 1, name: "New" }), { op: "delete", table: "courses", key: 2 },
    { op: "delete", table: "courses", key: 99 }]);
  same(await table("courses"), [[1, { id: 1, name: "New" }]],
    "replaced and deleted; deleting what isn't there is fine");
  await store.commit([put("courses", "1", { id: "1" })]);
  same((await table("courses")).length, 2, "1 and \"1\" are two keys");
  await store.commit([{ op: "delete", table: "courses", key: "1" }, put("courses", 5, 1), put("courses", 5, 2),
    { op: "delete", table: "courses", key: 5 }, put("courses", 5, 3)]);
  same(await table("courses"), [[1, { id: 1, name: "New" }], [5, 3]], "operations happen in order");
  await store.commit([]);

  // what's stored doesn't change with the object it came from, nor with what was read
  const value = { list: [1] };
  await store.commit([put("hidden", "x", value)]);
  value.list.push(2);
  (await store.loadAll()).hidden[0][1].list.push(3);
  same(await table("hidden"), [["x", { list: [1] }]], "stored values are copies");

  // all or nothing
  await refused(store.commit([put("courses", 7, { id: 7 }), put("nonsense", 1, {})]), "an unknown table");
  await refused(store.commit([put("courses", 7, { id: 7 }), { op: "add", table: "courses", key: 8, value: 1 }]),
    "an unknown operation");
  await refused(store.commit([put("courses", 7, { id: 7 }), { op: "delete", table: "courses", key: 1 },
    put("state", "f", { f: () => 1 })]), "a value that can't be stored");
  same(await table("courses"), [[1, { id: 1, name: "New" }], [5, 3]], "a failed commit changes nothing");
  same((await table("state")).length, 1, "in any table");

  // several at once, over several tables
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.commit([put("ai_links", `${i}|1`, i),
    put("changes", i, i)])));
  const all = await store.loadAll();
  same([all.ai_links.length, all.changes.length], [20, 20], "commits at the same time");
  same(all.changes.map(([k]) => k).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i),
    "keys belong to their values");

  // blobs
  const bytes = new Uint8Array([0, 255, 1, 128]);
  await store.putBlob("file:7", new Blob([bytes], { type: "application/pdf" }));
  await store.putBlob("image:7", new Blob(["x"]));
  const blob = await store.getBlob("file:7");
  same([blob instanceof Blob, blob.size, blob.type], [true, 4, "application/pdf"], "a blob comes back");
  same([...new Uint8Array(await blob.arrayBuffer())], [...bytes], "with its bytes");
  same(await store.getBlob("file:8"), null, "a blob that isn't there");
  same((await store.blobKeys()).sort(), ["file:7", "image:7"], "blob keys");
  await store.putBlob("file:7", new Blob(["new"]));
  same(await (await store.getBlob("file:7")).text(), "new", "a blob replaced");
  await store.deleteBlob("file:7");
  await store.deleteBlob("file:7");
  same([await store.getBlob("file:7"), await store.blobKeys()], [null, ["image:7"]], "a blob deleted");

  // clear
  await store.clear();
  same([Object.values(await store.loadAll()).flat(), await store.blobKeys()], [[], []], "clear removes everything");
  await store.commit([put("state", "k", 1)]);
  same(await table("state"), [["k", 1]], "and the store still works");
  await store.clear();
  return checked;
}
