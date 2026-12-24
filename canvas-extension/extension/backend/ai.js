// Optional AI ranking of a task's material, and what the other AI jobs share (settings, keys, talking to the service,
// reading its answers). A port of canvas-app/ai.py without the command-line tools: an extension can't start programs.
//
// The rules in relevance.js always decide what the candidates are. The AI only reorders them and adds a short reason,
// when the user presses "Rank with AI" on a task. Nothing runs in the background.
//
// Two kinds of service: "openai" (any that speaks the OpenAI chat-completions API: OpenRouter with its free models,
// OpenAI, and Ollama or LM Studio on this computer) and "anthropic" (Anthropic's Messages API).
//
// Settings are in the cache's state: ai_config, and ai_keys with one key per service host. A key is only ever sent to
// the host it was saved for, and never logged, put in an error message or given to the page.
import * as content from "./content.js";
import { AIError } from "./errors.js";
import { splitSpace, strip } from "./html.js";
import { charCount, cut } from "./pdftext.js";

export const PROVIDERS = {
  off: { label: "Off" },
  openrouter: { kind: "openai", label: "OpenRouter", base_url: "https://openrouter.ai/api/v1", model: "openrouter/free",
                key: "required", key_url: "https://openrouter.ai/settings/keys",
                note: "“openrouter/free” lets OpenRouter pick one of its free models each time. Free models " +
                      "allow a limited number of requests per day." },
  anthropic: { kind: "anthropic", label: "Anthropic (Claude API)", base_url: "https://api.anthropic.com",
               model: "claude-haiku-5-5", key: "required", key_url: "https://platform.claude.com",
               note: "Needs an API key from the Claude Console. API use is billed by Anthropic separately " +
                     "from a Claude subscription." },
  ollama: { kind: "openai", label: "Ollama (on this computer)", base_url: "http://localhost:11434/v1", model: "",
            key: "none", note: "Start Ollama and download a model first (for example: ollama pull qwen3)." },
  lmstudio: { kind: "openai", label: "LM Studio (on this computer)", base_url: "http://localhost:1234/v1", model: "",
              key: "none", note: "Start LM Studio's local server and load a model first." },
  openai: { kind: "openai", label: "OpenAI", base_url: "https://api.openai.com/v1", model: "", key: "required",
            key_url: "https://platform.openai.com/api-keys" },
  custom: { kind: "openai", label: "Another OpenAI-compatible service", base_url: "", model: "", key: "optional" },
};
export const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);
const TIMEOUT = 90; // seconds to wait for the whole answer (free models can be slow)
const MODEL_NAME = /^[\p{L}\p{N}_.:/@-]{1,120}$/u;
export const MAX_CANDIDATES = 40;
export const MAX_DESCRIPTION = 2500; // characters of the task's description sent along
export const MAX_EXCERPT = 160; // characters of a page's text per candidate
export const MAX_FILE_EXCERPT = 800; // of a downloaded file's text, in courses where the user lets the AI read files
export const ANSWER_TTL = 30 * 86400;

// ---------- small helpers, also for ai_files.js and ai_obligation.js ----------
export const isInt = Number.isInteger;
export const nowSeconds = () => Date.now() / 1000;
export const since = (start) => Math.round((nowSeconds() - start) * 10) / 10;
export const squeeze = (s) => splitSpace(s || "").join(" ");
export const shorten = (s, n) => (charCount(s) > n ? `${cut(s, n)} …` : s);
/** A list's parts as one line of a question. */
export const line = (bits) => bits.map((b) => b.replaceAll("\n", " ")).join(" | ");
const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

/** Sorts texts by character code, as Python does. */
export function compareText(a, b) {
  const x = [...a], y = [...b], n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i].codePointAt(0) - y[i].codePointAt(0);
  return x.length - y.length;
}

/** What an AI put where a text belongs. */
export function asText(value) {
  if (typeof value === "string") return value;
  if (typeof value === "number") return value ? String(value) : "";
  return value === true ? "True" : "";
}

/** A score from an AI's answer, 0 to 10 (they also write them as text), or null. */
export function asScore(value) {
  const text = typeof value === "string" ? strip(value) : "";
  if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text)) value = Number(text);
  if (typeof value === "boolean") value = Number(value);
  return typeof value === "number" ? Math.max(0, Math.min(10, value)) : null;
}

function parseUrl(text) {
  try { return new URL(text); } catch { return null; }
}

/** "api.example.org:8080": what a key and an agreement belong to. Read as fetch reads it, so a key can't go astray. */
export const hostOf = (baseUrl) => parseUrl(baseUrl || "")?.host || "";
const isLocal = (baseUrl) => LOCAL_HOSTS.has(parseUrl(baseUrl || "")?.hostname);

/** "stays on this computer" or "is sent to <host>", for the notes that say what a job sends. */
export function whereTo(baseUrl) {
  return isLocal(baseUrl) ? "stays on this computer" : `is sent to ${hostOf(baseUrl) || "the AI service"}`;
}

function privacyNote(baseUrl) {
  return `Ranking a task ${whereTo(baseUrl)}: the task's name and description, and the names of the candidate files ` +
    "and pages with their module names (for zip files, the names of the files inside) and a line of each page's text. " +
    "Your Canvas login and grades are never sent, and the text of your files only for courses where you turned on " +
    "“Let the AI read files you've downloaded”.";
}

// ---------- saved settings and keys ----------
const CONFIG = "ai_config", KEYS = "ai_keys";

export function loadConfig(cache) {
  // courses / read_files / course_agreed: which courses the AI may work on, on which it may read downloaded files, and
  // what the user agreed to send (ai_files.js). Every key that's saved must be here, or saving drops it.
  const cfg = { provider: "off", base_url: "", model: "", agreed: [], courses: [], read_files: [], course_agreed: [] };
  const saved = cache.getState(CONFIG) || {};
  for (const [key, empty] of Object.entries(cfg)) {
    if (Array.isArray(empty) ? Array.isArray(saved[key]) : typeof saved[key] === "string") cfg[key] = saved[key];
  }
  if (!Object.hasOwn(PROVIDERS, cfg.provider)) cfg.provider = "off";
  return cfg;
}

const queues = new WeakMap(); // cache -> the last of the jobs below

/** Runs one job at a time per cache: changes to the settings, and a run's last check together with what it saves. So
 * two changes can't undo each other, and nothing is saved after Stop. (Don't use it inside such a job: it would wait
 * for itself.) */
export function locked(cache, job) {
  const done = (queues.get(cache) || Promise.resolve()).then(job);
  queues.set(cache, done.catch(() => {})); // a failed job is its caller's to handle; the next one goes on
  return done;
}

/** Changes the saved settings: change(cfg) edits them in place. `also`: more to do before anything else may go on. */
export function updateConfig(cache, change, also = null) {
  return locked(cache, async () => {
    const cfg = loadConfig(cache);
    change(cfg);
    await cache.setState(CONFIG, cfg);
    await also?.(cfg);
  });
}

function keyFor(cache, baseUrl) {
  const keys = cache.getState(KEYS) || {}, host = hostOf(baseUrl);
  return host && Object.hasOwn(keys, host) ? keys[host] : null;
}

/** A cleaned base URL, or AIError. Plain http only for this computer, so keys never travel unencrypted. */
export function checkBaseUrl(baseUrl) {
  const url = strip(typeof baseUrl === "string" ? baseUrl : "").replace(/\/+$/, "");
  const u = /^https?:\/\/[^/?#]/i.test(url) ? parseUrl(url) : null;
  if (!u || u.username || u.password) {
    throw new AIError("Enter the service's address, starting with https:// (for example https://openrouter.ai/api/v1).");
  }
  if (u.protocol === "http:" && !LOCAL_HOSTS.has(u.hostname)) {
    throw new AIError("Use an https:// address. Plain http:// is only allowed for a service on this computer.");
  }
  return url;
}

/** Saves what the user filled in. Everything is checked first: a mistake changes nothing. */
export async function saveConfig(cache, provider, { baseUrl = null, model = null, key = null, forgetKey = false } = {}) {
  if (typeof provider !== "string" || !Object.hasOwn(PROVIDERS, provider)) {
    throw new AIError("Choose a provider from the list.");
  }
  const newKey = typeof key === "string" ? strip(key) : "";
  if (newKey && !/^[\x21-\x7e]{1,500}$/.test(newKey)) throw new AIError("That doesn't look like a key (keys have no spaces).");
  await updateConfig(cache, (cfg) => {
    cfg.provider = provider;
    if (provider === "off") return;
    const preset = PROVIDERS[provider];
    cfg.base_url = checkBaseUrl(baseUrl || preset.base_url);
    cfg.model = strip(typeof model === "string" ? model : preset.model);
    if (!cfg.model) throw new AIError("Choose a model.");
    if (!MODEL_NAME.test(cfg.model)) {
      throw new AIError("That doesn't look like a model name (they have no spaces, like openrouter/free).");
    }
  }, async (cfg) => {
    const keys = cache.getState(KEYS) || {}, host = hostOf(cfg.base_url);
    if (newKey && host) await cache.setState(KEYS, { ...keys, [host]: newKey });
    else if (forgetKey && Object.hasOwn(keys, host)) {
      delete keys[host];
      await cache.setState(KEYS, keys);
    }
  });
}

/** The user agreed to what "Rank with AI" sends to the service that's set up now. */
export function agree(cache) {
  return updateConfig(cache, (cfg) => {
    const host = hostOf(cfg.base_url);
    if (!cfg.agreed.includes(host)) cfg.agreed.push(host);
  });
}

/** What the page may see: no keys, only whether one is saved. */
export function publicSettings(cache) {
  const cfg = loadConfig(cache);
  const off = cfg.provider === "off";
  const has_key = !off && Boolean(keyFor(cache, cfg.base_url));
  return {
    provider: cfg.provider, base_url: cfg.base_url, model: cfg.model, has_key,
    ready: !off && Boolean(cfg.model) && (has_key || PROVIDERS[cfg.provider].key !== "required"),
    agreed: cfg.agreed.includes(hostOf(cfg.base_url)), note: privacyNote(cfg.base_url),
    providers: structuredClone(PROVIDERS),
  };
}

/** The course ids the user pointed the AI at. */
export const optedIn = (cache) => new Set(loadConfig(cache).courses.filter(isInt));

/** Did the user also let the AI read the files they downloaded from this course? (Only with the course opted in.) */
export const readsFiles = (cache, courseId) =>
  optedIn(cache).has(courseId) && loadConfig(cache).read_files.includes(courseId);

// ---------- talking to the service ----------
const BROWSER_HINT = "It also has to allow requests from browser extensions: for Ollama, set OLLAMA_ORIGINS to " +
  "chrome-extension://*,moz-extension://* and start it again; in LM Studio, turn on CORS in the server's settings.";

/** What the two kinds of service share: requests, the time limit and plain error messages. */
class HTTPClient {
  constructor(baseUrl, model, key = null, timeout = TIMEOUT) {
    Object.assign(this, { baseUrl: checkBaseUrl(baseUrl), model, timeout });
    Object.defineProperty(this, "key", { value: key }); // not enumerable: it can't end up in a log or a copy
    this.name = hostOf(this.baseUrl);
    this.local = isLocal(this.baseUrl);
  }

  headers() { return {}; }

  async request(path, body = null, extra = {}) {
    const headers = { Accept: "application/json", ...this.headers(), ...extra };
    if (body) headers["Content-Type"] = "application/json";
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), this.timeout * 1000);
    let resp, text;
    try {
      // "omit": never the user's own login at that site; "manual": the key goes to this address and nowhere else
      resp = await globalThis.fetch(this.baseUrl + path, {
        method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body), signal: stop.signal,
        credentials: "omit", redirect: "manual", cache: "no-store", referrerPolicy: "no-referrer",
      });
      if (resp.type !== "opaqueredirect") text = await resp.text(); // still within the time limit
    } catch {
      if (stop.signal.aborted) {
        throw new AIError(`${this.name} didn't answer within ${this.timeout} seconds. Try again, or pick a faster model.`);
      }
      if (resp?.ok) throw new AIError(`${this.name} closed the connection before it had answered. Try again.`);
      if (!resp) throw new AIError(this.unreachable());
      text = "";
    } finally {
      clearTimeout(timer);
    }
    if (resp.type === "opaqueredirect" || (resp.status >= 300 && resp.status < 400)) {
      throw new AIError(`${this.name} wants to send the app on to another address, which it doesn't follow. ` +
        "Check the address in Settings.");
    }
    if (!resp.ok) throw new AIError(this.httpError(resp.status, text), resp.status);
    try {
      return JSON.parse(text);
    } catch {
      throw new AIError(`${this.name} answered with something that isn't JSON. Check the address (it usually ends in /v1).`);
    }
  }

  // A browser doesn't say why there was no answer: not running, not allowed, or hung up
  unreachable() {
    return `Couldn't reach ${this.name}, or it closed the connection before it had answered. ` + (this.local
      ? `Is it running? ${BROWSER_HINT}`
      : "Check the address and your internet connection. If the browser asks whether the app may use this address " +
        "(when you press Save in Settings), allow it.");
  }

  httpError(status, body) {
    let detail = "";
    try {
      const { error } = JSON.parse(body);
      detail = asText(isObject(error) ? error.message : error);
    } catch { /* any body at all */ }
    detail = cut(this.key ? detail.replaceAll(this.key, "[key]") : detail, 300);
    const { name } = this;
    if (detail.toLowerCase().includes("credit balance")) {
      return `${name} says your account has no credit left. Add some in its billing settings, or pick another provider.`;
    }
    if ([500, 502, 503, 529].includes(status)) {
      return `${name} is busy or having trouble right now (${status}). Try again in a minute.`;
    }
    const text = {
      401: `${name} didn't accept the key. Check it in Settings.`,
      402: `${name} says your account has no credit left for this model. Pick a free model.`,
      403: `${name} refused the request.${this.local ? ` ${BROWSER_HINT}` : ""}`,
      404: `${name} doesn't know this model or address. Check the model name and the address.`,
      429: `${name} says you've made too many requests. Free models allow only so many per minute and ` +
           "per day: wait a bit, or pick another model.",
    }[status] || `${name} answered with an error (${status}).`;
    return detail && status !== 401 ? `${text} (${detail})` : text;
  }
}

/** OpenAI-compatible services (OpenRouter, OpenAI, Ollama, LM Studio …). */
export class Client extends HTTPClient {
  headers() {
    const h = { "X-Title": "Canvas study app" }; // OpenRouter shows this name in your activity list
    if (this.key) h.Authorization = `Bearer ${this.key}`;
    return h;
  }

  /** [answer text, the model that answered]. */
  async chat(system, user, maxTokens = 1500) {
    const body = { model: this.model, temperature: 0, max_tokens: maxTokens,
                   messages: [{ role: "system", content: system }, { role: "user", content: user }] };
    let out;
    while (!out) {
      try {
        out = await this.request("/chat/completions", body) || {};
      } catch (e) { // some models refuse one of these settings and name it: ask again without it
        const said = e.status === 400 ? e.message.toLowerCase() : "";
        if ("max_tokens" in body && said.includes("max_completion_tokens")) {
          delete body.max_tokens;
          body.max_completion_tokens = Math.max(maxTokens, 8000); // these models think first, within the same limit
        } else if ("temperature" in body && said.includes("temperature")) {
          delete body.temperature;
        } else {
          throw e;
        }
      }
    }
    const choice = out.choices?.[0];
    let text = choice?.message?.content;
    if (Array.isArray(text)) text = text.map((p) => asText(p?.text)).join(""); // some services send parts
    text = strip(asText(text).replace(/<think>[\s\S]*?<\/think>/g, ""));
    if (!text) {
      const hint = choice?.finish_reason === "length" ? " (it ran out of room while thinking)" : "";
      throw new AIError(`The AI's answer was empty${hint}. Try again, or pick another model.`);
    }
    return [text, asText(out.model) || this.model];
  }

  /** [{id, free}] from the service's model list, free ones first. */
  async models() {
    const out = await this.request("/models");
    const rows = Array.isArray(out) ? out : out?.data;
    const found = [];
    for (const m of Array.isArray(rows) ? rows : []) {
      if (typeof m?.id !== "string" || !m.id) continue;
      const outputs = m.architecture?.output_modalities;
      if (Array.isArray(outputs) && outputs.length && outputs.some((o) => o !== "text")) continue; // makes music or pictures
      const zero = ["prompt", "completion"].every((k) => ["0", "0.0"].includes(String(m.pricing?.[k])));
      found.push({ id: m.id, free: m.id.endsWith(":free") || m.id === "openrouter/free" || zero });
    }
    const first = (m) => (m.id === "openrouter/free" ? 0 : 1);
    return found.sort((a, b) => b.free - a.free || first(a) - first(b) || compareText(a.id, b.id));
  }
}

/** Anthropic's Messages API (POST /v1/messages). */
export class AnthropicClient extends HTTPClient {
  static VERSION = "2026-10-21";
  // models that take server-side refusal fallbacks; "default" lets Anthropic pick the fallback model
  static FALLBACK_MODELS = new Set(["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5",
    "claude-sonnet-5-5"]);
  static FALLBACK_BETA = "server-side-fallback-2026-07-01";

  headers() {
    return { "x-api-key": this.key || "", "anthropic-version": AnthropicClient.VERSION,
             "anthropic-dangerous-direct-browser-access": "true" }; // the key is the user's own, so it's theirs to use here
  }

  async chat(system, user, maxTokens = 4000) {
    const body = { model: this.model, max_tokens: maxTokens, system, messages: [{ role: "user", content: user }],
                   output_config: { effort: "low" } }; // a short ranking job: little thinking needed
    const extra = {};
    if (AnthropicClient.FALLBACK_MODELS.has(this.model)) {
      body.fallbacks = "default";
      extra["anthropic-beta"] = AnthropicClient.FALLBACK_BETA;
    }
    let out;
    try {
      out = await this.request("/v1/messages", body, extra);
    } catch (e) {
      if (e.status !== 400 || !e.message.toLowerCase().includes("effort")) throw e;
      delete body.output_config; // an older model that has no effort setting
      out = await this.request("/v1/messages", body, extra);
    }
    if (out?.stop_reason === "refusal") {
      throw new AIError("Claude declined to answer this one. Try again, or pick another model.");
    }
    const parts = Array.isArray(out?.content) ? out.content : [];
    const text = strip(parts.filter((b) => b?.type === "text").map((b) => asText(b.text)).join(""));
    if (!text) {
      const hint = out?.stop_reason === "max_tokens" ? " (it ran out of room)" : "";
      throw new AIError(`Claude's answer was empty${hint}. Try again.`);
    }
    return [text, asText(out.model) || this.model];
  }

  async models() {
    const out = await this.request("/v1/models?limit=100");
    return (Array.isArray(out?.data) ? out.data : []).filter((m) => typeof m?.id === "string" && m.id)
      .map((m) => ({ id: m.id, free: false }));
  }
}

const OFF = "AI ranking is off. Turn it on in Settings.";

export function makeClient(provider, baseUrl, model, key = null, timeout = TIMEOUT) {
  const kind = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider].kind : null;
  if (kind === "anthropic") return new AnthropicClient(baseUrl, model, key, timeout);
  if (kind === "openai") return new Client(baseUrl, model, key, timeout);
  throw new AIError(OFF);
}

/** A client for the service that's set up now. */
export function client(cache) {
  const cfg = loadConfig(cache);
  if (cfg.provider === "off") throw new AIError(OFF);
  const key = keyFor(cache, cfg.base_url);
  if (PROVIDERS[cfg.provider].key === "required" && !key) throw new AIError("Paste your key in Settings first.");
  return makeClient(cfg.provider, cfg.base_url, cfg.model, key);
}

/** A tiny question to check the settings. [model that answered, seconds]. */
export async function test(cache) {
  const start = nowSeconds();
  const [text, model] = await client(cache).chat("Answer with JSON only.", 'Reply with {"ok": true}.');
  if (!text.toLowerCase().includes("ok")) {
    throw new AIError("The AI answered, but not as asked. Ranking may still work; try it on a task.");
  }
  return [model, since(start)];
}

// ---------- answers ----------
const PRIMES = [];
for (let n = 2; PRIMES.length < 64; n++) if (PRIMES.every((p) => n % p)) PRIMES.push(n);
const fraction = (x) => ((x % 1) * 2 ** 32) | 0;
const K = PRIMES.map((p) => fraction(Math.cbrt(p))), H = PRIMES.slice(0, 8).map((p) => fraction(Math.sqrt(p)));

/** SHA-256 as hex. (The browser's own only answers later, and a check followed by a save must not wait in between.) */
export function sha256(text) {
  const bytes = new TextEncoder().encode(text), size = bytes.length;
  const data = new Uint8Array(((size + 72) >> 6) << 6);
  data.set(bytes);
  data[size] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(data.length - 8, Math.floor(size / 2 ** 29));
  view.setUint32(data.length - 4, size << 3);
  const h = [...H], w = new Int32Array(64);
  const turn = (x, n) => (x >>> n) | (x << (32 - n));
  for (let at = 0; at < data.length; at += 64) {
    for (let i = 0; i < 64; i++) {
      w[i] = i < 16 ? view.getInt32(at + i * 4)
        : (turn(w[i - 2], 17) ^ turn(w[i - 2], 19) ^ (w[i - 2] >>> 10)) + w[i - 7] +
          (turn(w[i - 15], 7) ^ turn(w[i - 15], 18) ^ (w[i - 15] >>> 3)) + w[i - 16];
    }
    let [a, b, c, d, e, f, g, last] = h;
    for (let i = 0; i < 64; i++) {
      const one = (last + (turn(e, 6) ^ turn(e, 11) ^ turn(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const two = ((turn(a, 2) ^ turn(a, 13) ^ turn(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [last, g, f, e, d, c, b, a] = [g, f, e, (d + one) | 0, c, b, a, (one + two) | 0];
    }
    [a, b, c, d, e, f, g, last].forEach((x, i) => { h[i] = (h[i] + x) | 0; });
  }
  return h.map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

/** What a saved answer is found by: the same question to the same provider and model. */
export function answerKey(what, cfg, system, prompt) {
  return sha256(JSON.stringify([what, cfg.provider, cfg.base_url, cfg.model, system, prompt]));
}

/** The JSON list or object that starts at `at`: {end, value}; no value when it isn't one or is cut off. end: how far it
 * looked. */
function decodeAt(text, at) {
  const next = /["{}[\]]/g, string = /"(?:[^"\\]|\\[^])*"/y;
  let depth = 0;
  for (next.lastIndex = at; ;) {
    const m = next.exec(text);
    if (!m) return { end: text.length };
    if (m[0] === '"') { // a bracket inside a text doesn't count
      string.lastIndex = m.index;
      if (!string.test(text)) return { end: text.length };
      next.lastIndex = string.lastIndex;
      continue;
    }
    depth += m[0] === "{" || m[0] === "[" ? 1 : -1;
    if (depth) continue;
    const end = next.lastIndex;
    try { return { end, value: JSON.parse(text.slice(at, end)) }; } catch { return { end }; }
  }
}

/** [rows, whole] from an AI's JSON answer. rows: the objects in the list, which may be under one of `names`, stand on
 * its own, or be cut off half-way (the complete rows are used then, and whole is false: don't save the answer).
 * An empty list is an answer too. AIError when there's no such list. rowKey: a key every row has. */
export function readRows(text, names, rowKey) {
  text = text || "";
  const rows = [], bracket = /[{[]/g;
  let effort = 2e7; // characters to look through in all, so a strange answer can't keep the app busy
  for (let m; effort > 0 && (m = bracket.exec(text));) {
    const { value: data, end } = decodeAt(text, m.index);
    effort -= end - m.index;
    if (!data) continue; // not JSON, or cut off: look further in
    bracket.lastIndex = end;
    if (isObject(data)) {
      const name = names.find((n) => Object.hasOwn(data, n) && Array.isArray(data[n]));
      if (name) return [data[name].filter(isObject), true];
      if (Object.hasOwn(data, rowKey)) rows.push(data);
    } else if (!data.length || data.some((r) => isObject(r) && Object.hasOwn(r, rowKey))) {
      return [data.filter(isObject), true];
    }
  }
  if (rows.length) return [rows, false];
  throw new AIError("The AI's answer couldn't be read. Try again, or pick another model.");
}

// ---------- ranking ----------
export const SYSTEM =
  "You help a university student find the course material they need for one task (an assignment, lab, " +
  "quiz or project). You get the task and a numbered list of candidate files and pages from the course. " +
  "Judge how useful each candidate is for doing this task: 10 = essential (instructions, the lab PM, " +
  "the lecture it builds on), 5 = useful background, 0 = unrelated. Answer with JSON only, no other text: " +
  '{"ranking": [{"id": "c1", "score": 8, "reason": "one short sentence"}]}. Use only ids from the list. ' +
  "Include every candidate that scores 3 or more. Write each reason in English, under 20 words.";

/** [prompt text, Map(short id -> candidate)]. */
export function buildPrompt(task, description, candidates) {
  const lines = [], ids = new Map();
  for (const c of candidates.slice(0, MAX_CANDIDATES)) {
    const cid = `c${ids.size + 1}`;
    ids.set(cid, c);
    const bits = [cid, c.type === "file" ? "file" : "page", c.name];
    if (c.modules?.length) bits.push(`module: ${c.modules.slice(0, 2).join("; ")}`);
    if (c.folder) bits.push(`folder: ${c.folder}`);
    if (c.contains) bits.push(`contains: ${c.contains}`);
    if (c.reasons?.length) bits.push(`found because: ${c.reasons.slice(0, 2).join("; ")}`);
    if (c.ai_link) bits.push(`an earlier search of the course linked it to this task: ${c.ai_link}`);
    if (c.excerpt) bits.push(`text: ${c.excerpt}`);
    lines.push(line(bits));
  }
  const prompt = `Task: ${task.name}\nKind: ${task.kind || "assignment"}\n` +
    `Description: ${shorten(squeeze(description), MAX_DESCRIPTION) || "(none)"}\n\nCandidates:\n${lines.join("\n")}`;
  return [prompt, ids];
}

/** [[[short id, score 0-10, reason], ...], whole] from the AI's answer; ids not in the list are ignored. An empty list
 * means the AI found nothing useful. whole: see readRows. */
export function parseRanking(text, ids) {
  const [data, whole] = readRows(text, ["ranking", "results", "candidates"], "id");
  const out = new Map();
  for (const row of data) {
    const cid = strip(asText(row.id)), score = asScore(row.score);
    if (!ids.has(cid) || out.has(cid) || score === null) continue;
    out.set(cid, [cid, score, cut(squeeze(asText(row.reason)), 200)]);
  }
  if (!out.size && data.length) {
    throw new AIError("The AI's answer didn't rate any of the candidates. Try again, or pick another model.");
  }
  return [[...out.values()], whole];
}

const AI_MAIN = 6, AI_MAYBE = 3;

/** The material lists after ranking: {main, maybe}. The AI decides the order; a candidate the rules were sure about, or
 * that the AI linked to the task before, never disappears (at worst it moves to "maybe"). */
export function merge(ids, ranking, ruleMain) {
  const rated = new Map(ranking.map(([cid, score, reason]) => [cid, [score, reason]]));
  const main = [], maybe = [];
  for (const [cid, c] of ids) {
    const [score, reason] = rated.get(cid) || [null, ""];
    const { excerpt, modules, folder, contains, ...row } = { ...c, ai_score: score, ai_reason: reason };
    if (score !== null && score >= AI_MAIN) main.push(row);
    else if ((score !== null && score >= AI_MAYBE) || c.score >= ruleMain || c.ai_link) maybe.push(row);
  }
  const order = (a, b) => (b.ai_score ?? -1) - (a.ai_score ?? -1) || b.score - a.score;
  return { main: main.sort(order).slice(0, 15), maybe: maybe.sort(order).slice(0, 10) };
}

/** Ranks a task's candidates, keeping answers by task, model and candidate list. */
export class Ranker {
  constructor(cache) {
    this.cache = cache;
    this.busy = false;
    this.client = () => client(cache); // (the tests put another one here)
  }

  /** [{main, maybe}, {model, cached, seconds}] */
  async rank(task, descriptionHtml, candidates, ruleMain, fresh = false) {
    const { cache } = this;
    const cfg = loadConfig(cache);
    // the candidates took a while to put together: the user may have changed their mind meanwhile
    if (!readsFiles(cache, task.course_id)) {
      candidates = candidates.map(({ excerpt, ...c }) => (c.type === "file" || !excerpt ? c : { ...c, excerpt }));
    }
    const [prompt, ids] = buildPrompt(task, content.text(descriptionHtml || ""), candidates);
    if (!ids.size) return [{ main: [], maybe: [] }, { model: cfg.model, cached: false, seconds: 0 }];
    const key = answerKey("rank", cfg, SYSTEM, prompt);
    const saved = fresh ? null : cache.aiAnswer(key, ANSWER_TTL);
    if (saved) {
      return [merge(ids, saved.ranking, ruleMain), { model: saved.model, cached: true, seconds: 0 }];
    }
    if (!publicSettings(cache).agreed) throw new AIError("The AI settings were changed just now. Try again.");
    if (this.busy) throw new AIError("Another ranking is still running. Wait for it to finish.");
    this.busy = true;
    try {
      const start = nowSeconds();
      const [text, model] = await this.client().chat(SYSTEM, prompt, 4000);
      const [ranking, whole] = parseRanking(text, ids);
      const seconds = since(start);
      // not when the AI was turned off or everything was forgotten while it answered
      if (whole && loadConfig(cache).provider === cfg.provider) await cache.saveAiAnswer(key, { ranking, model });
      return [merge(ids, ranking, ruleMain), { model, cached: false, seconds }];
    } finally {
      this.busy = false;
    }
  }
}

// ---------- routes (registered in app.js) ----------
/** Runs something that asks the AI service; what the user should read about it becomes an answer with `status`. */
async function tryAI(status, run) {
  try {
    return [200, await run()];
  } catch (e) {
    if (e instanceof AIError) return [status, { error: e.message }];
    throw e;
  }
}

export const GET = {
  "/api/ai": async (app) => [200, publicSettings(app.cache)],
  // The models the chosen service offers (OpenRouter's list needs no key)
  "/api/ai/models": (app, query) => tryAI(502, async () => {
    const cfg = loadConfig(app.cache);
    const provider = query.get("provider") || cfg.provider;
    const base = query.get("base_url") || (provider === cfg.provider ? cfg.base_url : "") ||
      (Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider].base_url : "");
    const models = await makeClient(provider, base, "", keyFor(app.cache, base), 30).models();
    return { models: models.slice(0, 400) };
  }),
};

export const POST = {
  "/api/ai": (app, query, body) => tryAI(400, async () => {
    const { provider, base_url: baseUrl, model, key, forget_key: forget } = body || {};
    await saveConfig(app.cache, provider, { baseUrl, model, key, forgetKey: forget === true });
    return publicSettings(app.cache);
  }),
  "/api/ai/test": (app) => tryAI(502, async () => {
    const [model, seconds] = await test(app.cache);
    return { ok: true, model, seconds };
  }),
};
