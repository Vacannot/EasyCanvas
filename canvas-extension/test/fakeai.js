// A tiny AI service on 127.0.0.1 that records what it's sent (FakeAI of the Python app's test_app.py): OpenAI's chat
// completions and model list, and Anthropic's Messages API.
//
//   const ai = await startFakeAI();
//   ai.url                      "http://127.0.0.1:<port>/v1"
//   ai.reply = '{"ok": true}'   what it answers
//   ai.requests                 [{method, path, headers, body}]; ai.sent() is all the bodies as one text
//   ai.reset(); await ai.close();
//
// aiApp() makes the real App on the sample courses, for the tests of the three AI modules.
import http from "node:http";
import { App } from "../extension/backend/app.js";
import { Ranker } from "../extension/backend/ai.js";
import { Placer } from "../extension/backend/ai_files.js";
import { Classifier } from "../extension/backend/ai_obligation.js";
import { Files } from "../extension/backend/files.js";
import { MemoryStore } from "../extension/backend/store.js";
import { fakeApi } from "./fakeapi.js";
import { SAMPLE_VERSION, sampleCache, sampleData } from "./sample.js";

export const KEY = "sk-or-test-0123456789";

class FakeAI {
  constructor() {
    this.requests = [];
    this.reset();
  }

  reset() {
    Object.assign(this, {
      reply: "", status: 200, error: "", thenStatus: 200, // the status after one error
      stopReason: "end_turn", // Anthropic's
      refuse: {}, // {setting: what the service says about it}
      trouble: null, // "drop": hangs up; "cut": hangs up half-way; "stall": never finishes; "html"; "redirect"
      during: null, // async (body) => {}: what happens while the AI "thinks"
    });
    this.requests.length = 0;
  }

  sent() { return JSON.stringify(this.requests.map((r) => r.body)); }

  async answer(req, res, body) {
    this.requests.push({ method: req.method, path: req.url, headers: req.headers, body });
    const send = (status, out) => {
      const data = JSON.stringify(out);
      res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
      res.end(data);
    };
    if (this.trouble === "drop") { req.socket.destroy(); return; }
    if (this.trouble === "redirect") { res.writeHead(307, { Location: this.elsewhere }).end(); return; }
    if (this.trouble === "html") { res.end("<h1>Welcome</h1>"); return; }
    if (this.trouble) { // the start of an answer
      res.writeHead(200, { "Content-Length": 1000 });
      res.write('{"model": "m", ');
      if (this.trouble === "cut") setTimeout(() => req.socket.destroy(), 20);
      return;
    }
    if (req.method === "GET") {
      if (req.headers["anthropic-version"]) {
        send(200, { data: [{ id: "claude-opus-5-5", type: "model" }], has_more: false });
        return;
      }
      send(200, { data: [
        { id: "big/paid", pricing: { prompt: "0.001", completion: "0.002" } },
        { id: "small/model:free", pricing: { prompt: "0", completion: "0" } },
        { id: "music/maker:free", architecture: { output_modalities: ["text", "audio"] } }] });
      return;
    }
    const refused = Object.keys(this.refuse).find((k) => k in body);
    if (refused) {
      send(400, { error: { message: `Unsupported parameter: '${refused}'. ${this.refuse[refused]}` } });
      return;
    }
    if (this.status !== 200) {
      send(this.status, { error: { message: this.error } });
      this.status = this.thenStatus;
      return;
    }
    await this.during?.(body);
    if (req.url === "/v1/messages") {
      send(200, { model: body.model, stop_reason: this.stopReason,
                  content: [{ type: "thinking", thinking: "" }, { type: "text", text: this.reply }] });
      return;
    }
    send(200, { model: "small/model:free", choices: [{ message: { content: this.reply }, finish_reason: "stop" }] });
  }

  close() {
    this.server.closeAllConnections();
    return new Promise((done) => this.server.close(done));
  }
}

export async function startFakeAI() {
  const fake = new FakeAI();
  fake.server = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req.setEncoding("utf8")) data += chunk;
    await fake.answer(req, res, data ? JSON.parse(data) : null);
  });
  await new Promise((ready) => fake.server.listen(0, "127.0.0.1", ready));
  fake.url = `http://127.0.0.1:${fake.server.address().port}/v1`;
  return fake;
}

/** The app with course 1 full, course 2 (with "Secret physics" things that must never reach an AI) and course 3.
 * change(data): edits course 1's rows first. */
export async function aiApp(change = () => {}) {
  const store = new MemoryStore(), cache = await sampleCache(store);
  const data = sampleData(1), secret = sampleData(1);
  change(data);
  await cache.replaceCourseData(1, data, SAMPLE_VERSION);
  await cache.replaceCourseData(2, {
    tasks: [{ ...secret.tasks[0], id: 2101, course_id: 2, name: "Secret physics lab" }],
    files: [{ ...secret.files[0], id: 8101, course_id: 2, name: "Secret physics notes.pdf" }],
  }, SAMPLE_VERSION);
  const canvas = fakeApi(), files = new Files(cache, () => canvas, store);
  const app = new App({ cache, files, syncer: {}, quizzes: {}, ranker: new Ranker(cache), placer: new Placer(cache, files),
                        classifier: new Classifier(cache, files), env: {} });
  const answers = []; // everything the page got to see
  const ask = async (method, path, body = null) => {
    const { status, body: out } = await app.request(method, path, body);
    answers.push(JSON.stringify(out));
    return [status, out];
  };
  const get = (path) => ask("GET", path), post = (path, body) => ask("POST", path, body);
  return {
    app, cache, files, canvas, answers, get, post,
    setUp: (ai, more = {}) => post("/api/ai", { provider: "custom", base_url: ai.url, model: "small/model:free", key: KEY, ...more }),
    turn: (on, courseId = 1) => post("/api/ai/course", { course_id: courseId, on }),
    readFiles: (on, courseId = 1) => post("/api/ai/course/read-files", { course_id: courseId, on, confirm: true }),
  };
}
