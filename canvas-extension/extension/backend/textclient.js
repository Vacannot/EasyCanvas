// Reads files in a worker (textworker.js), one at a time and each with a time limit, so a file made to hang its reader
// can't hang the app. Without workers (in Node) it reads them directly.
//
// Files are given as bytes or as a Blob. A Blob is better for big ones: it isn't copied, and of a zip only the parts
// that are needed are read.
import {OfficeError, PDFError, ZipNamesError} from "./errors.js";
import * as filetext from "./filetext.js";
import * as office from "./office.js";
import * as zipnames from "./zipnames.js";

const TIMEOUT = 60_000;
const IDLE = 30_000;  // an unused worker is stopped after this, to give its memory back
const ERRORS = {OfficeError, PDFError, ZipNamesError};
const TOO_LONG = "This file takes too long to read.", FAILED = "This file can't be read.";

const isBlob = (source) => typeof Blob !== "undefined" && source instanceof Blob;
const bytesOf = async (source) => isBlob(source) ? new Uint8Array(await source.arrayBuffer())
  : source instanceof ArrayBuffer ? new Uint8Array(source) : source;

const JOBS = {
  text: async (source, name, limit) => isBlob(source) ? filetext.extractBlob(source, name, limit)
    : filetext.extract(await bytesOf(source), name, limit),
  render: async (source, name) => office.render(await bytesOf(source), name),
  zipEntries: async (source) => isBlob(source) ? office.zipEntriesBlob(source)
    : office.zipEntries(await bytesOf(source)),
  zipRead: async (source, index) => isBlob(source) ? office.zipReadBlob(source, index)
    : office.zipRead(await bytesOf(source), index),
  names: async (source) => isBlob(source) ? zipnames.localBlob(source) : zipnames.local(await bytesOf(source)),
};

/** Does one job right here: the worker's side, and the way without a worker. */
export async function runJob(fn, args) {
  if (!Object.hasOwn(JOBS, fn)) throw new Error(`no such job: ${fn}`);
  return JOBS[fn](...args);
}

const startWorker = () => new Worker(new URL("./textworker.js", import.meta.url), {type: "module"});

export class TextClient {
  /** `start` makes a worker (the tests pass their own); null: no worker. */
  constructor({timeout = TIMEOUT, start = typeof Worker === "undefined" ? null : startWorker} = {}) {
    this.timeout = timeout;
    this.start = start;
    this.worker = null;
    this.answered = false;  // has any worker ever answered?
    this.queue = [];
    this.job = null;        // the one the worker is doing
    this.timer = null;
    this.lastId = 0;
  }

  /** The file's text, "" when there's none or it can't be read (in time). */
  async text(source, name, limit = 4000) {
    return this.run("text", [source, name, limit]);
  }

  /** HTML for an Office file (still to be cleaned). Throws OfficeError. */
  async render(source, name) {
    return this.run("render", [source, name]);
  }

  /** [{index, name, size}] of a zip. Throws OfficeError. */
  async zipEntries(source) {
    return this.run("zipEntries", [source]);
  }

  /** [name, bytes] of one file in a zip. Throws OfficeError. */
  async zipRead(source, index) {
    return this.run("zipRead", [source, index]);
  }

  /** The names in a zip, as zipnames.local. Throws ZipNamesError. */
  async names(source) {
    return this.run("names", [source]);
  }

  run(fn, args) {
    if (!this.start) return runJob(fn, args);
    if (ArrayBuffer.isView(args[0]) && args[0].byteLength < args[0].buffer.byteLength) {
      args = [args[0].slice(), ...args.slice(1)];  // else the whole buffer behind it would be copied over
    }
    return new Promise((resolve, reject) => {
      this.queue.push({id: ++this.lastId, fn, args, resolve, reject});
      this.next();
    });
  }

  /** Starts the next job if the worker is free. */
  next() {
    if (this.job) return;
    clearTimeout(this.timer);
    const job = this.queue.shift();
    if (!job) {
      this.timer = setTimeout(() => this.stop(), IDLE);
      this.timer.unref?.();  // (in Node: don't keep the process running for this)
      return;
    }
    this.job = job;
    try {
      this.worker ??= this.connect();
      this.worker.postMessage({id: job.id, fn: job.fn, args: job.args});
      this.timer = setTimeout(() => this.giveUp(TOO_LONG), this.timeout);
    } catch {
      this.withoutWorker();
    }
  }

  connect() {
    const worker = this.start();
    worker.onmessage = ({data}) => {
      if (worker !== this.worker || data.id !== this.job?.id) return;
      this.answered = true;
      const job = this.finish();
      if (data.ok) job.resolve(data.result);
      else job.reject(makeError(data.error));
      this.next();
    };
    worker.onerror = (event) => {
      event.preventDefault?.();
      if (worker !== this.worker || !this.job) return;
      if (this.answered) this.giveUp(FAILED);  // it broke down on this file (out of memory, say)
      else this.withoutWorker();
    };
    return worker;
  }

  finish() {
    clearTimeout(this.timer);
    const job = this.job;
    this.job = null;
    return job;
  }

  stop() {
    clearTimeout(this.timer);
    this.worker?.terminate();
    this.worker = null;
  }

  /** Ends the job that hangs or crashed, with its worker; the next job gets a new one. */
  giveUp(message) {
    this.stop();
    const job = this.finish();
    if (job.fn === "text") job.resolve("");
    else job.reject(new (job.fn === "names" ? ZipNamesError : OfficeError)(message));
    this.next();
  }

  /** The browser won't start a worker at all: from now on everything is read here. */
  withoutWorker() {
    this.stop();
    this.start = null;
    const jobs = [this.finish(), ...this.queue.splice(0)];
    for (const job of jobs) runJob(job.fn, job.args).then(job.resolve, job.reject);
  }
}

function makeError({name, message}) {
  if (Object.hasOwn(ERRORS, name)) return new ERRORS[name](message);
  return Object.assign(new Error(message), {name});
}

let shared = null;

/** The app's one client, so that everything that reads files uses the same worker. */
export function sharedClient() {
  return shared ??= new TextClient();
}
