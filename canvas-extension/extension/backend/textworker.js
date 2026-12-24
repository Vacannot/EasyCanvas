// Reads files in the background, so a big PDF doesn't freeze the page. textclient.js talks to it.
// {id, fn, args} in; {id, ok: true, result} or {id, ok: false, error: {name, message}} out.
import {runJob} from "./textclient.js";

self.onmessage = async ({data: {id, fn, args}}) => {
  try {
    const result = await runJob(fn, args);
    // bytes from inside a zip are handed over instead of copied: nothing here needs them any more
    const bytes = fn === "zipRead" ? [result[1].buffer] : [];
    self.postMessage({id, ok: true, result}, bytes);
  } catch (e) {
    self.postMessage({id, ok: false, error: {name: e?.name || "Error", message: e?.message || String(e)}});
  }
};
