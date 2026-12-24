// The questions, as functions probe.mjs calls. Each gives plain facts; probe.mjs judges them.
window.pressed = 0;
document.getElementById("button").addEventListener("click", () => { window.pressed++; });
document.getElementById("ask").addEventListener("click", () => {
  window.asked = "open";
  chrome.permissions.request({origins: window.wanted}).then((v) => { window.asked = v; },
    (e) => { window.asked = String(e); });
});

const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const failure = (e) => `${e.name}: ${e.message}`;
const parse = (text) => JSON.parse(text.replace(/^while\(1\);/, ""));

window.probe = {
  async get(url, options = {}) {
    try {
      const r = await fetch(url, {credentials: "include", ...options}), blob = await r.blob();
      const head = new TextDecoder("latin1").decode(await blob.slice(0, 60).arrayBuffer());
      return {status: r.status, type: r.type, url: r.url, redirected: r.redirected, size: blob.size, head,
        location: r.headers.get("Location"), range: r.headers.get("Content-Range"),
          link: Boolean(r.headers.get("Link"))};
    } catch (e) { return {error: failure(e)}; }
  },

  async csrf(url) {
    const cookie = await chrome.cookies.get({url, name: "_csrf_token"});
    return cookie && decodeURIComponent(cookie.value);
  },

  async change(url, method, data, token) {
    try {
      const r = await fetch(url, {method, credentials: "include", body: data && new URLSearchParams(data),
        headers: token ? {"X-CSRF-Token": token} : {}});
      return {status: r.status, text: (await r.text()).slice(0, 80)};
    } catch (e) { return {error: failure(e)}; }
  },

  async ticket(base, token) {
    const r = await fetch(`${base}/api/v1/courses/1/assignments/11/submissions/self/files`, {method: "POST",
      credentials: "include", headers: {"X-CSRF-Token": token}, body: new URLSearchParams({name: "r.pdf", size: "3"})});
    return parse(await r.text());
  },

  async upload(ticket) {
    const form = new FormData();
    for (const [k, v] of Object.entries(ticket.upload_params)) form.append(k, v);
    form.append("file", new Blob(["abc"], {type: "application/pdf"}), "r.pdf");
    return window.probe.get(ticket.upload_url, {method: "POST", body: form, credentials: "omit"});
  },

  async frame(tag, url, attributes = {}) {
    const el = document.createElement(tag);
    Object.assign(el.style, {width: "600px", height: "500px", border: "0", display: "block"});
    for (const [k, v] of Object.entries(attributes)) el.setAttribute(k, v);
    el[tag === "object" ? "data" : "src"] = url;
    document.getElementById("here").replaceChildren(el);
    let state = "no load event";
    await Promise.race([new Promise((done) => {
      el.onload = () => { state = "load"; done(); };
      el.onerror = () => { state = "error"; done(); };
    }), wait(5000)]);
    let inside = null;
    try { inside = el.contentDocument ? el.contentDocument.URL.slice(0, 60)
      : "not reachable"; } catch (e) { inside = failure(e); }
    return {state, inside};
  },

  async pdf(tag, base64, hash) {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    return window.probe.frame(tag, URL.createObjectURL(new Blob([bytes], {type: "application/pdf"})) + hash,
      tag === "iframe" ? {} : {type: "application/pdf"});
  },

  /** How much of a picture (base64 PNG) is the probe PDF's colour: 0 to 1. */
  async coloured(base64) {
    const img = new Image();
    img.src = "data:image/png;base64," + base64;
    await img.decode();
    const canvas = new OffscreenCanvas(img.width, img.height), g = canvas.getContext("2d");
    g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, img.width, img.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 60 && d[i + 2] > 200) n++;
    return n / (d.length / 4);
  },

  async srcdoc() {
    const canvas = new OffscreenCanvas(7, 5);
    canvas.getContext("2d").fillRect(0, 0, 7, 5);
    const picture = URL.createObjectURL(await canvas.convertToBlob());
    const el = document.createElement("iframe");
    el.id = "content";
    el.setAttribute("sandbox", "allow-same-origin allow-popups allow-popups-to-escape-sandbox " +
      "allow-top-navigation-by-user-activation");
    el.srcdoc = `<!doctype html><link rel="stylesheet" href="/content.css"><p id="p">Text</p><a href="#x" id="a">link</a>` +
      `<img id="img" src="${picture}"><img id="broken" src="x" onerror="parent.hacked = 1"><script>parent.hacked = 2</script>`;
    window.hacked = 0;
    window.linkClicks = 0;
    document.getElementById("here").replaceChildren(el);
    await new Promise((done) => { el.onload = done; });
    await wait(200);
    const doc = el.contentDocument;
    if (!doc) return {reachable: false};
    doc.addEventListener("click", (e) => { e.preventDefault(); window.linkClicks++; });
    const late = doc.createElement("script");  // one added from outside must stay dead too
    late.textContent = "parent.hacked = 3";
    doc.body.append(late);
    await wait(100);
    return {reachable: true, colour: el.contentWindow.getComputedStyle(doc.getElementById("p")).color,
      picture: doc.getElementById("img").naturalWidth, height: doc.documentElement.scrollHeight, hacked: window.hacked};
  },

  async worker() {
    try {
      const w = new Worker("/worker.js", {type: "module"});
      const answer = await new Promise((done, failed) => {
        w.onmessage = (e) => done(e.data);
        w.onerror = (e) => failed(new Error(e.message || "worker didn't start"));
        w.postMessage({n: 21, blob: new Blob([new Uint8Array(100000)])});
      });
      return {doubled: answer.doubled, size: answer.size, blob: answer.blob instanceof Blob && answer.blob.size};
    } catch (e) { return {error: failure(e)}; }
  },

  /** Ask for the one lock. Gives "leader" at once or "waiting"; window.leads tells later on. */
  async lead() {
    window.leads = false;
    navigator.locks.request("probe", () => { window.leads = true; return new Promise(() => {}); });
    await wait(300);
    return window.leads ? "leader" : "waiting";
  },

  listen() {
    window.channel = new BroadcastChannel("probe");
    window.channel.onmessage = async ({data}) => {
      if (data.ask) {
        const text = await data.blob.text();
        window.channel.postMessage({answer: data.ask, text: text.slice(0, 5), blob: new Blob([text + "!"])});
      }
    };
  },

  ask() {
    const channel = new BroadcastChannel("probe");
    return Promise.race([wait(3000).then(() => ({error: "no answer in 3 s"})), new Promise((done) => {
      channel.onmessage = async ({data}) => {
        if (data.answer) done({text: data.text, back: (await data.blob.text()).length});
      };
      channel.onmessageerror = () => done({error: "messageerror"});
      channel.postMessage({ask: 1, blob: new Blob(["hello".repeat(200000)])});
    })]);
  },

  db: () => new Promise((done, failed) => {
    const r = indexedDB.open("probe", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("blobs");
    r.onsuccess = () => done(r.result);
    r.onerror = () => failed(r.error);
  }),

  async hash(blob) {
    const d = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  },

  async saveBig(size) {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
    const blob = new Blob([bytes], {type: "application/pdf"}), db = await window.probe.db();
    const start = performance.now();
    await new Promise((done, failed) => {
      const t = db.transaction("blobs", "readwrite");
      t.objectStore("blobs").put(blob, "big");
      t.oncomplete = done;
      t.onabort = t.onerror = () => failed(t.error);
    });
    db.close();
    return {hash: await window.probe.hash(blob), ms: Math.round(performance.now() - start)};
  },

  async readBig() {
    const db = await window.probe.db();
    const blob = await new Promise((done, failed) => {
      const r = db.transaction("blobs").objectStore("blobs").get("big");
      r.onsuccess = () => done(r.result);
      r.onerror = () => failed(r.error);
    });
    db.close();
    const {quota} = await navigator.storage.estimate();
    return {hash: await window.probe.hash(blob), type: blob.type, isBlob: blob instanceof Blob,
      persisted: await navigator.storage.persisted(), quotaGB: Math.round(quota / 1e9)};
  },

  async save(filename) {
    const url = URL.createObjectURL(new Blob(["%PDF probe"], {type: "application/pdf"}));
    try {
      const id = await chrome.downloads.download({url, filename, saveAs: false, conflictAction: "uniquify"});
      for (let n = 0; n < 50; n++) {
        const [item] = await chrome.downloads.search({id});
        if (item?.state !== "in_progress") {
          return {state: item?.state, error: item?.error, filename: item?.filename, exists: item?.exists,
            show: typeof chrome.downloads.show};
        }
        await wait(100);
      }
      return {error: "still running after 5 s"};
    } catch (e) { return {error: failure(e)}; }
  },

  async notify() {
    try {
      const id = await chrome.notifications.create("probe", {type: "basic", title: "EasyCanvas test",
        message: "An automatic test made this. It goes away by itself.", iconUrl: chrome.runtime.getURL("icon.png")});
      const all = await chrome.notifications.getAll();
      await chrome.notifications.clear(id);
      return {id, listed: Object.keys(all).includes(id)};
    } catch (e) { return {error: failure(e)}; }
  },

  askNow: (origins) => Promise.race([chrome.permissions.request({origins}).then(String, failure),
    wait(2000).then(() => "a prompt, still open after 2 s")]),

  /** A change sent by a script inside an open Canvas tab, so that it comes from Canvas's own origin. */
  async changeInTab(base, path, token) {
    try {
      const [tab] = await chrome.tabs.query({url: base.replace(/:\d+$/, "") + "/*"});
      if (!tab) return {error: "no Canvas tab found"};
      const [r] = await chrome.scripting.executeScript({target: {tabId: tab.id}, args: [path, token],
        func: async (where, csrf) => {
          const answer = await fetch(where, {method: "DELETE", headers: {"X-CSRF-Token": csrf}});
          return answer.status;
        }});
      return {status: r.result, error: r.error && String(r.error)};
    } catch (e) { return {error: failure(e)}; }
  },

  /** Take the Origin header off requests to Canvas that change something (needs a declarativeNetRequest permission). */
  async dropOrigin(host) {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({removeRuleIds: [1], addRules: [{id: 1,
        action: {type: "modifyHeaders", requestHeaders: [{header: "origin", operation: "remove"}]},
        condition: {requestDomains: [host], requestMethods: ["post", "put", "delete"],
          resourceTypes: ["xmlhttprequest"],
          initiatorDomains: [location.hostname]}}]});
      return {ok: true};
    } catch (e) { return {error: failure(e)}; }
  },
};
