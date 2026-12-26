// kairosd's log file, with a size limit (KAI-240). At the limit `kairosd.log` becomes `kairosd.log.1`,
// the numbered files move up by one, and the last one is dropped.
import { appendFileSync, existsSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensurePrivateDir } from "./files.js";
import { layoutFor } from "./paths.js";

/** About a week of a busy kairosd, and 50 MB at most. */
const LIMIT_BYTES = 10_000_000;
const OLD_FILES = 4;

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/**
 * Moves a log that is already over the limit aside, to a name no rotation touches. This writer never goes
 * over the limit, so such a file comes from a version that had none. Deleting it is the user's choice.
 */
function keepOlderLog(path: string, limit: number): void {
  if (sizeOf(path) <= limit) return;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "");
  for (let n = 0; ; n += 1) {
    const kept = join(dirname(path), `kairosd.kept-${stamp}${n === 0 ? "" : `-${n}`}.log`);
    if (existsSync(kept)) continue;
    renameSync(path, kept);
    return;
  }
}

function rotate(path: string, oldFiles: number): void {
  for (let n = oldFiles; n > 0; n -= 1) {
    const from = n === 1 ? path : `${path}.${n - 1}`;
    if (existsSync(from)) renameSync(from, `${path}.${n}`);
  }
}

/** Appends lines to `path`. A file that cannot be renamed (Windows, while a viewer has it open) keeps growing until it can. */
export function openLog(path: string, { limit = LIMIT_BYTES, oldFiles = OLD_FILES } = {}): (line: string) => void {
  const attempt = (move: () => void): void => { try { move(); } catch { /* keep writing to the same file */ } };
  attempt(() => keepOlderLog(path, limit));
  return (line) => {
    const bytes = Buffer.from(`${line}\n`);
    // The size is read each time: a second kairosd that is about to refuse to start writes here too.
    const size = sizeOf(path);
    if (size > 0 && size + bytes.length > limit) attempt(() => rotate(path, oldFiles));
    appendFileSync(path, bytes, { mode: 0o600 });
  };
}

/** The longest reason a line holds, in characters. */
const REASON_LIMIT = 2_000;

/**
 * The line that says why kairosd ended by itself. `event` is `startup.failed` or `crashed`.
 * SECURITY: a reason can quote a file or another program, so anything with the shape of a token (64 or more
 * hex characters in a row; a SHA-256 sum has it too) is hidden (CWE-532), and what JSON does not escape by
 * itself is escaped here, so the line stays one line and shows no terminal control (CWE-117).
 */
export function failureLine(event: "startup.failed" | "crashed", exit: number | null, error: unknown): string {
  const text = error instanceof Error ? (event === "crashed" ? error.stack ?? error.message : error.message) : String(error);
  // Cut after hiding: a cut token no longer has its shape.
  const message = text.replace(/[0-9a-f]{64,}/gi, "[hidden]").slice(0, REASON_LIMIT);
  return JSON.stringify({ t: new Date().toISOString(), pid: process.pid, event, exit, message })
    .replace(/[\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * Appends `line` to `<support>/logs/kairosd.log` before the process ends (KWB-16). macOS and Linux send stderr
 * to a file; a Windows task has none, so a start that failed left no reason anywhere. Synchronous, because
 * `process.exit` follows. Best effort: a log that cannot be written must not hide the first error.
 * SECURITY: the folder must be private and no link, as for every other line (CWE-59).
 */
export function recordFailure(support: string, line: string): void {
  try {
    const layout = layoutFor(support);
    ensurePrivateDir(layout.logs);
    openLog(layout.log)(line);
  } catch { /* stderr has it, where there is one */ }
}
