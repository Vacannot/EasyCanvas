// Saved answers for made-up inputs, in test/expected/. The extension was ported from a Python app (removed on 2026-12-24;
// commit f85e602 has it), and its tests ran both next to each other. These are that app's answers, so "the same as Python" in
// a test's name means: what it answered then.
//
//   assert.deepEqual(inputs.map(text), expected("content", inputs));
//
// They can't be made again without that app. When something should behave differently from now on, test it with values
// written by hand, and take it out of the comparison.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { brotliDecompressSync } from "node:zlib";

/** The saved answers called `name`. `data`: the inputs they belong to (null: they hold their own). */
export function expected(name, data = null) {
  const { input, answers } = JSON.parse(brotliDecompressSync(readFileSync(
    new URL(`./expected/${name}.json.br`, import.meta.url))));
  if (createHash("sha256").update(JSON.stringify(data)).digest("hex") !== input) {
    throw new Error(`The inputs of "${name}" changed, so the saved answers don't belong to them any more.`);
  }
  return answers;
}

/** The labels of the items that differ between two lists. */
export function differing(mine, theirs, labels = null) {
  if (mine.length !== theirs.length) return [`${mine.length} items here, ${theirs.length} saved`];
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
