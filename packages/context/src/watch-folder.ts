// Watches a folder and lets go of it once it is deleted. Added in this fork on 2026-12-26 (KWB-08).
//
// On Windows, fs.watch on a folder that is then deleted never stops: libuv reports "rename" for the folder
// itself and asks again, which fails again at once, about 100,000 times a second. There is no "error" event,
// `persistent: false` does not help, and one processor core stays busy until the watcher is closed. A real entry
// is reported relative to the folder, so a name that begins with two backslashes is the folder itself.
// The same happens when the folder is deleted and made again at once, so asking whether it exists is no test.
//
// Inputs: a folder that the user, a cleaner or another program can delete at any time.
// Outputs: the folder's events; `gone` once, when the watcher is closed by itself and will report nothing more,
// with whether the folder was deleted or the watcher failed.
// SECURITY: resource exhaustion by a removed folder (CWE-835, CWE-400). Names from events are only compared.
// A folder that is moved within its drive raises no event at all; this does not cover that.
// Used by this package and by kairosd. Dependencies: node: modules only.
import { watch, type FSWatcher } from "node:fs";

export interface WatchFolderDeps {
  watch?: typeof watch;
  platform?: NodeJS.Platform;
}

/**
 * `fs.watch` for a folder, closed by itself when the folder is deleted (Windows) or the watcher fails.
 * @param folder the folder to watch; throws as `fs.watch` does when it cannot be opened
 * @param options `recursive` and `persistent`, as for `fs.watch`
 * @param listener every event of something in the folder
 * @param gone called once, after the watcher was closed by itself. Not called for the caller's own `close()`.
 *   The caller drops its reference here and watches again when the folder is back. `deleted` is true when the
 *   folder is gone and nothing should be read from it now, false for any other failure of the watcher.
 * @param deps for tests
 */
export function watchFolder(
  folder: string,
  options: { recursive?: boolean; persistent?: boolean },
  listener: (event: string, name: string | null) => void,
  gone: (deleted: boolean) => void,
  deps: WatchFolderDeps = {},
): FSWatcher {
  const windows = (deps.platform ?? process.platform) === "win32";
  let over = false;
  const end = (watcher: FSWatcher, deleted: boolean): void => {
    if (over) return;
    over = true;
    // SECURITY: closed here, inside the event, so that libuv does not ask again (CWE-835).
    watcher.close();
    gone(deleted);
  };
  const watcher: FSWatcher = (deps.watch ?? watch)(folder, options, (event, name) => {
    if (over) return;
    const text = name === null ? null : String(name);
    if (windows && event === "rename" && text !== null && text.startsWith("\\\\")) end(watcher, true);
    else listener(event, text);
  });
  watcher.on("error", () => end(watcher, false));
  return watcher;
}
