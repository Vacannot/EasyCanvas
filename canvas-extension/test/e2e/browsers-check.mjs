// Checks what test/browsers.js offers, in both browsers, on the probe extension's page.
//   node test/e2e/browsers-check.mjs [firefox] [chrome]
import assert from "node:assert/strict";
import fs from "node:fs";
import {fileURLToPath} from "node:url";
import {available, launch} from "../browsers.js";

const PROBE = fileURLToPath(new URL("probe/", import.meta.url));
let failed = 0;

async function check(name) {
  const b = await launch(name, {extension: PROBE});
  try {
    const p = await b.open("/index.html", {width: 390, height: 800});
    assert.deepEqual(await p.eval(() => [innerWidth, innerHeight]), [390, 800]);
    assert.equal(await p.eval("document.title"), "Probe");
    assert.equal(await p.eval(async (a, c) => a + c, 1, 2), 3);
    assert.equal(await p.eval(() => {}), undefined);
    await assert.rejects(p.eval(() => { throw new Error("mine"); }), /mine/);
    await assert.rejects(p.click("#nothing"), /nothing matches #nothing/);
    await p.click("#button", {count: 2});
    assert.equal(await p.eval("pressed"), 2);
    await p.type("#text", "Hej på dig");
    await p.type("#text", "Två", {clear: true});
    assert.equal(await p.eval(() => document.getElementById("text").value), "Två");
    await p.eval(() => { window.keys = []; addEventListener("keydown", (e) => keys.push((e.ctrlKey ? "^" : "")
      + e.key)); });
    for (const k of ["Escape", "/", "j", "ArrowDown", "Control+a", "x"]) await p.key(k);
    assert.deepEqual((await p.eval("keys")).filter((k) => !k.endsWith("Control")), ["Escape", "/", "j", "ArrowDown",
      "^a", "x"]);
    assert.equal(await p.eval(() => document.getElementById("text").value), "x", "Control+a selected everything");
    await p.eval(() => {
      const input = Object.assign(document.createElement("input"), {type: "file", id: "file"});
      document.body.append(input);
      const cover = Object.assign(document.createElement("div"), {id: "cover"});
      cover.style = "position: fixed; inset: 0";
      document.body.append(cover);
    });
    await p.setFiles("#file", [PROBE + "manifest.json"]);
    assert.equal(await p.eval(async () => JSON.parse(await document.getElementById("file").files[0].text()).name),
      "EasyCanvas probe");
    await assert.rejects(p.click("#button"), /covered by DIV/);
    await assert.rejects(p.waitFor("window.never", {timeout: 200}), /waited 200 ms/);
    await p.eval(() => { console.warn("careful", 1); setTimeout(() => { throw new Error("later"); }); });
    await new Promise((done) => setTimeout(done, 300));
    await p.eval("1");
    assert.deepEqual(p.console.map((m) => m.type), ["warn", "uncaught"]);
    assert.equal(p.console[0].text, "careful 1");
    assert.match(p.console[1].text, /later/);
    assert.equal(p.errors().length, 1);
    const png = await p.screenshot();
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [390, 800]);
    await p.goto("/index.html#/task/1");
    assert.ok((await p.url()).endsWith("#/task/1"));
    await p.reload();
    assert.equal(await p.eval("pressed"), 0);
    await b.clickToolbarButton();
    const opened = await b.waitForPage("#clicked");
    assert.equal(await opened.eval("document.title"), "Probe");
    const count = (await b.pages()).length;
    await opened.close();
    assert.equal((await b.pages()).length, count - 1);
    await assert.rejects(p.eval(() => fetch("https://example.org/")), /NetworkError|Failed to fetch/,
      "nothing leaves this computer");
  } finally { await b.close(); }
  assert.ok(!fs.existsSync(b.profile), "the profile is gone");
}

for (const name of process.argv.length > 2 ? process.argv.slice(2) : ["firefox", "chrome"]) {
  if (!available(name)) { console.log(`skip ${name}: not installed`); continue; }
  try { await check(name); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n${e.stack}`); }
}
process.exit(failed ? 1 : 0);
