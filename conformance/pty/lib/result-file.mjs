// A small JSON file that one test process rewrites while another one reads it. Added in this fork on
// 2026-12-26 (KWB-08). Used by the test children, the sub-driver and the suites that read their results.
//
// Inputs: a path in a folder of the test's own, and a value. Outputs: that file, and `<path>.tmp` beside it.
// Security: nothing here takes a path from outside the tests. Dependencies: node:fs only.
//
// A new version is written beside the old one and moved over it, so a reader never sees half a file.
// Windows refuses the move, and the reading, for the moment in which the other side has the file open.
// There both simply try again. macOS and Linux know no such refusal, so there an error stays an error.
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const PATIENCE_MS = 2_000;
const held = (error) => process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(error.code);

/** Replaces the file with `value` as JSON. Waits without the event loop, because a child may call this in a loop that never yields. */
export function writeResult(path, value) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value));
  const until = Date.now() + PATIENCE_MS;
  for (;;) {
    try {
      renameSync(`${path}.tmp`, path);
      return;
    } catch (error) {
      if (!held(error) || Date.now() > until) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

/** The value in the file, or null while there is no file, or while Windows holds it back. */
export function readResult(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || held(error)) return null;
    throw error;
  }
}
