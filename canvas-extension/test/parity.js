// Runs the Python original next to the port, for the parity tests.
//
//   import { python, noPython, REAL_DB } from "./parity.js";
//   test("same as Python", { skip: noPython }, () => {
//     const theirs = python(`import content; out = [content.text(t) for t in data]`, inputs);
//   });
//
// The snippet runs in one Python process with canvas-app importable. It finds the input in `data` and puts its
// answer (anything JSON can hold; bytes as base64 text) in `out`. It also has `json`, and `real_db()`: a read-only
// connection to the user's real cache (rows as sqlite3.Row), for tests that check `REAL_DB` first.
//
// Real course data is private: compare it here, but report only counts and ids. For the same reason an error in
// the snippet gives only its type and line numbers, unless EASYCANVAS_PARITY_DEBUG=1 is set.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const CANVAS_APP = fileURLToPath(new URL("../../canvas-app/", import.meta.url));
const DB = join(CANVAS_APP, "data", "cache.sqlite3");
const EXE = process.env.EASYCANVAS_PYTHON || "python";

const RUNNER = `
import json, os, sys, traceback
job = json.loads(sys.stdin.buffer.read().decode("utf-8"))
sys.path.insert(0, job["app"])
def real_db():
    import pathlib, sqlite3
    # immutable: SQLite makes no lock or journal files next to the user's data
    db = sqlite3.connect(pathlib.Path(job["db"]).as_uri() + "?mode=ro&immutable=1", uri=True)
    db.row_factory = sqlite3.Row
    return db
scope = {"data": job["data"], "real_db": real_db, "json": json, "out": None, "__name__": "snippet"}
real_stdout, sys.stdout = sys.stdout, sys.stderr  # a print() in the code must not end up in the answer
try:
    exec(compile(job["code"], "snippet", "exec"), scope)
    answer = json.dumps(scope["out"])
except BaseException as e:
    if os.environ.get("EASYCANVAS_PARITY_DEBUG") == "1":
        traceback.print_exc()
    where = ", ".join(f"{os.path.basename(f.filename)}:{f.lineno}" for f in traceback.extract_tb(e.__traceback__))
    answer = json.dumps({"__failed__": f"{type(e).__name__} at {where}"})
real_stdout.write(answer)
`;

/** False if Python and canvas-app are there, else the reason (made for node:test's `skip`). */
export const noPython = (() => {
  if (!existsSync(join(CANVAS_APP, "content.py"))) return "canvas-app isn't here";
  const r = spawnSync(EXE, ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"], { windowsHide: true });
  return r.status === 0 ? false : "Python 3.9+ isn't here";
})();

/** The user's real cache, or null. Read it only through real_db() in a snippet. */
export const REAL_DB = existsSync(DB) ? DB : null;
export const noRealData = noPython || (REAL_DB ? false : "no real data on this computer");

/** Runs a Python snippet once and returns its `out`. */
export function python(code, data = null) {
  // An empty profile, so that importing the app's modules can never touch the user's token or data.
  const profile = mkdtempSync(join(tmpdir(), "easycanvas-parity-"));
  try {
    const r = spawnSync(EXE, ["-X", "utf8", "-B", "-c", RUNNER], {
      input: JSON.stringify({ code, data, app: CANVAS_APP, db: DB }),
      cwd: profile, encoding: "utf8", maxBuffer: 2 ** 30, windowsHide: true,
      env: { ...process.env, CANVAS_APP_DATA: profile, CANVAS_TOKEN_FILE: join(profile, "token"), CANVAS_TOKEN: "",
             CANVAS_AI_KEY: "", CANVAS_APP_NO_TRASH: "1", CANVAS_APP_INDEX_INLINE: "1",
             PYTHONHASHSEED: "0" }, // sets in the same order in every run
    });
    if (process.env.EASYCANVAS_PARITY_DEBUG === "1" && r.stderr) process.stderr.write(r.stderr);
    if (r.error) throw new Error(`Python didn't run: ${r.error.code}`);
    if (r.status !== 0 || !r.stdout) throw new Error(`Python stopped with code ${r.status}`);
    const answer = JSON.parse(r.stdout);
    if (answer && answer.__failed__) throw new Error(`The Python snippet failed: ${answer.__failed__}`);
    return answer;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

/** The labels (ids) of the items that differ between two lists. For real data: never compare those with
 * assert.deepEqual, whose message would quote them. */
export function differing(mine, theirs, labels = null) {
  if (mine.length !== theirs.length) return [`${mine.length} items here, ${theirs.length} in Python`];
  return mine.flatMap((m, i) => (isDeepStrictEqual(m, theirs[i]) ? [] : [labels ? labels[i] : i]));
}

/** Random numbers that are the same in every run: () -> 0 up to 1. */
export function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
