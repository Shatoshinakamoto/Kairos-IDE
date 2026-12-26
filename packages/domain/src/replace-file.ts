// Puts a finished file in the place of another one, on every system. Added in this fork on 2026-12-26 (KWB-08).
//
// "Write a temporary file, then rename it over the old one" never fails on macOS and Linux because somebody
// reads the old file. Windows refuses the rename while anybody has the old file open, even only to read it:
// a virus scanner that looks at a new file, the search index, a second program of ours. Such a reader is gone
// in a moment, so on Windows this waits and tries again. Seen in tests: `kairos development <id> guidelines on`
// lost its change at random, and a command could end with EPERM after kairosd had carried it out.
//
// Inputs: two paths on the same drive. Outputs: none, or the error of the last try; then `to` still has its old
// content and the caller removes `from`. Used by kairosd, the command line, packages/remote and packages/reports.
// Dependencies: node: modules only. Only the package's main entry exports this, which the browser build never
// imports (it takes the small entries like ./host).
import { renameSync } from "node:fs";
import { rename } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

/** What Windows answers to a rename over a file that somebody has open. */
const FILE_IN_USE: ReadonlySet<unknown> = new Set(["EPERM", "EACCES", "EBUSY"]);
const again = (error: unknown, wait: number, longest: number, platform: string): boolean =>
  platform === "win32" && wait <= longest && FILE_IN_USE.has((error as NodeJS.ErrnoException).code);

/**
 * Renames `from` to `to`. On Windows it tries again for about 1.3 s while the file is in use.
 * @param options.unchanged asked before every further try, for a file that other programs also write: the caller
 *   compared the old content before the first try, and an edit that lands while this waits must not be
 *   overwritten (CWE-367). False ends it with the last error. The other options are for tests
 */
export async function replaceFile(from: string, to: string, options: { unchanged?: () => Promise<boolean>; rename?: typeof rename; platform?: string } = {}): Promise<void> {
  for (let wait = 10; ; wait *= 2) {
    try {
      return await (options.rename ?? rename)(from, to);
    } catch (error) {
      if (!again(error, wait, 640, options.platform ?? process.platform)) throw error;
      await sleep(wait);
      if (options.unchanged !== undefined && !(await options.unchanged())) throw error;
    }
  }
}

/**
 * The same without a promise. It blocks the program while it waits, so a service gives a short limit.
 * @param options.longest the last wait in ms; the sum is about twice as much. 640 for a command that does one
 *   thing (the default), 80 in kairosd, which answers nobody meanwhile
 * @param options.unchanged as above. The others are for tests
 */
export function replaceFileSync(from: string, to: string, options: { longest?: number; unchanged?: () => boolean; rename?: (from: string, to: string) => void; platform?: string } = {}): void {
  for (let wait = 10; ; wait *= 2) {
    try {
      return (options.rename ?? renameSync)(from, to);
    } catch (error) {
      if (!again(error, wait, options.longest ?? 640, options.platform ?? process.platform)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      if (options.unchanged !== undefined && !options.unchanged()) throw error;
    }
  }
}
