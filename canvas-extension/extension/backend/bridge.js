// bridge.js: one backend for all open tabs. The tab holding the lock runs it (the leader); the others send it their
// requests over a BroadcastChannel. When the leader's tab closes, the browser gives the lock to the next one.
//
// A request is sent again only while no leader has said it got it, so nothing that changes Canvas (a hand-in) can
// happen twice: if the leader goes away with a request it had accepted, the page gets an error instead.
const NAME = "easycanvas-backend";
const ASK_AGAIN = 700; // ms without a "got it" from a leader before asking again
const GONE = "The EasyCanvas tab that was doing this was closed. Check whether it went through, then try again.";

export class Bridge {
  // start: async () -> { request(method, path, body), fileBlob(path) }, run once, when this tab becomes the leader
  constructor(start, { locks = navigator.locks, Channel = BroadcastChannel, id = crypto.randomUUID() } = {}) {
    this.id = id;
    this.backend = null;
    this.failure = null;
    this.waiting = new Map(); // request id -> { message, accepted, resolve, reject, timer }
    this.handled = new Set(); // ids this leader has taken, so a repeated one isn't run twice
    this.count = 0;
    this.channel = new Channel(NAME);
    this.channel.onmessage = (e) => this.receive(e.data);
    locks.request(NAME, async () => {
      try {
        this.backend = await start();
      } catch (e) {
        this.failure = e;
        for (const [key, w] of this.waiting) this.settle(key, () => w.reject(e));
        return; // lets another tab try
      }
      this.channel.postMessage({ type: "leader" });
      this.lead();
      await new Promise(() => {}); // held until the tab closes
    }).catch((e) => { this.failure = e; });
  }

  request(method, path, body = null) { return this.call("request", [method, path, body]); }
  fileBlob(path) { return this.call("fileBlob", [path]); }

  call(fn, args) {
    if (this.backend) return this.backend[fn](...args);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const key = `${this.id}:${++this.count}`;
      const w = { message: { type: "call", key, fn, args }, accepted: false, resolve, reject, timer: null };
      this.waiting.set(key, w);
      this.ask(w);
    });
  }

  ask(w) {
    this.channel.postMessage(w.message);
    clearTimeout(w.timer);
    w.timer = setTimeout(() => { if (!w.accepted && !this.backend) this.ask(w); }, ASK_AGAIN);
  }

  settle(key, how) {
    const w = this.waiting.get(key);
    if (!w) return;
    clearTimeout(w.timer);
    this.waiting.delete(key);
    how(w);
  }

  // This tab now has the backend: what it was waiting for is answered here
  lead() {
    for (const [key, w] of [...this.waiting]) {
      if (w.accepted) this.settle(key, () => w.reject(new Error(GONE)));
      else this.settle(key, () => this.backend[w.message.fn](...w.message.args).then(w.resolve, w.reject));
    }
  }

  async receive(m) {
    if (m.type === "leader") { // another tab took over
      for (const [key, w] of [...this.waiting]) {
        if (w.accepted) this.settle(key, () => w.reject(new Error(GONE)));
        else this.ask(w);
      }
    } else if (m.type === "got") {
      const w = this.waiting.get(m.key);
      if (w) { w.accepted = true; clearTimeout(w.timer); }
    } else if (m.type === "answer") {
      this.settle(m.key, (w) => (m.error ? w.reject(new Error(m.error)) : w.resolve(m.result)));
    } else if (m.type === "call" && this.backend && ["request", "fileBlob"].includes(m.fn)) {
      this.channel.postMessage({ type: "got", key: m.key });
      if (this.handled.has(m.key)) return;
      this.handled.add(m.key);
      let answer;
      try { answer = { result: await this.backend[m.fn](...m.args) }; } catch (e) { answer = { error: e.message || String(e) }; }
      this.channel.postMessage({ type: "answer", key: m.key, ...answer });
    }
  }
}
