// Puts a finished file in the place of another one, on every system. Added in this fork on 2026-12-26 (KWB-08).
//
// "Write a temporary file, then rename it over the old one" never fails on macOS and Linux because somebody
// reads the old file. Windows refuses the rename while anybody has the old file open: a virus scanner that
// looks at a new file, the search index, or an agent that reads its plan. Such a reader is gone in a moment,
// so on Windows this waits and tries again. Seen in tests: a change to development.json was lost at random.
//
// Inputs: two paths in the same folder. Outputs: none, or the error of the last try; then `to` still has its
// old content and the caller removes `from`. Used by this package only. Its twin for kairosd, the command
// line and packages that build on @kairos/domain is packages/domain/src/replace-file.ts; the two packages do
// not depend on each other. Dependencies: node: modules only.
import { rename } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

/** What Windows answers to a rename over a file that somebody has open. */
const FILE_IN_USE: ReadonlySet<unknown> = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Renames `from` to `to`. On Windows it tries again for about 1.3 s while the file is in use.
 * @param unchanged asked before every further try. The caller compared the old content before the first one;
 *   an edit that lands while this waits must not be overwritten (CWE-367). False ends it with the last error
 * @param options only a test names these
 */
export async function replaceFile(from: string, to: string, unchanged: () => Promise<boolean>, options: { rename?: typeof rename; platform?: string } = {}): Promise<void> {
  const platform = options.platform ?? process.platform;
  for (let wait = 10; ; wait *= 2) {
    try {
      return await (options.rename ?? rename)(from, to);
    } catch (error) {
      if (platform !== "win32" || wait > 640 || !FILE_IN_USE.has((error as NodeJS.ErrnoException).code)) throw error;
      await sleep(wait);
      if (!(await unchanged())) throw error;
    }
  }
}
