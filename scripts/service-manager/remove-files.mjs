// Deletes files of this program, and nothing else (KWB-14). kairos-services uses it to delete old
// runtimes (gc) and to uninstall. It ships with the payload, like everything in this folder.
//
// Inputs: the path to delete and the folder it must stay in, both worked out by the caller, never
//   taken from a command line. Outputs: what could not be deleted, with a reason in plain words.
// Trust boundary: the data folder. Agents, tools and the user write there, so a folder in it can be a
//   link to somewhere else.
// SECURITY: a symlink or junction is deleted itself and never followed. Before going into a folder its
//   real path is compared with the expected one, so a link that Node does not report as a link stops the
//   deletion too (CWE-59, CWE-22). This is not a defence against a program that runs as the same user
//   and swaps folders at the right moment: such a program can delete the files itself (CWE-367).
// Dependencies: Node built-ins only.
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join, win32 } from "node:path";

/** The start of the name that a runtime gets before it is deleted, so that a half-deleted one is never taken for a whole one. */
export const ASIDE = ".removing-";
/** How long a locked file is tried again. A virus scanner or the search index lets go within seconds. */
const RETRY_MS = 8_000;
const RETRY_PAUSE_MS = 250;
/** What Windows answers for a file that another program holds open. */
const LOCKED = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY", "EEXIST"]);

const defaults = {
  lstat: lstatSync, readdir: readdirSync, unlink: unlinkSync, rmdir: rmdirSync, rename: renameSync, realpath: realpathSync.native,
  now: () => Date.now(),
  pause: (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); },
};

/** One spelling for paths that mean the same file: Windows ignores case, takes both slashes, and knows a \\?\ form. */
export function pathKey(path, platform = process.platform) {
  if (platform !== "win32") return path.length > 1 ? path.replace(/\/+$/, "") : path;
  return win32.normalize(path.replace(/^\\\\\?\\(?=[A-Za-z]:)/, "")).replace(/\\+$/, "").toLowerCase();
}

/** Whether `path` is `folder` or lies in it, by name only. */
export function isWithin(folder, path, platform = process.platform) {
  const root = pathKey(folder, platform), key = pathKey(path, platform);
  return key === root || key.startsWith(root.endsWith("/") ? root : `${root}${platform === "win32" ? "\\" : "/"}`);
}

/** A file error in plain words. SECURITY: never the message, which could hold more than the caller wants to show. */
export const reasonOf = (error) => (LOCKED.has(error.code) ? "another program uses it, or access is denied" : `error ${error.code ?? "unknown"}`);

/**
 * The real path of the folder that `target` is in, or why `target` must be left alone.
 * SECURITY: a link between `root` and `target` leads into a folder that is not this program's (CWE-59).
 *
 * @returns {{ path?: string, gone?: boolean, reason?: string }} `gone` when there is no such folder
 */
function parentOf(target, root, platform, fs) {
  if (!isWithin(root, target, platform) || pathKey(root, platform) === pathKey(target, platform)) throw new Error("only something inside the given folder can be deleted");
  try {
    const relative = pathKey(dirname(target), platform).slice(pathKey(root, platform).length), path = fs.realpath(dirname(target));
    return pathKey(path, platform) === `${pathKey(fs.realpath(root), platform)}${relative}` ? { path } : { reason: "it is reached through a link" };
  } catch (error) { return error.code === "ENOENT" ? { gone: true } : { reason: reasonOf(error) }; }
}

/**
 * Deletes a file or a folder with everything in it.
 *
 * @param {string} target what to delete; it must lie in `root`
 * @param {{ root: string, platform?: string, system?: object, retryMs?: number }} options `system` replaces the file calls and the clock in tests
 * @returns {{ path: string, reason: string }[]} what stayed. Empty means that everything is gone, also when there was nothing.
 */
export function removeTree(target, { root, platform = process.platform, system = {}, retryMs = RETRY_MS }) {
  const fs = { ...defaults, ...system };
  const parent = parentOf(target, root, platform, fs);
  if (parent.gone) return [];
  if (parent.reason) return [{ path: target, reason: parent.reason }];
  let stayed;
  const stays = (path, reason, again = false) => { stayed.push({ path, reason, again }); return false; };
  const attempt = (path, action) => {
    try { action(path); return true; } catch (error) {
      return error.code === "ENOENT" || stays(path, reasonOf(error), LOCKED.has(error.code));
    }
  };
  /** Deletes `path`; `real` is where it must lead when no link is in the way. True when it is gone. */
  const remove = (path, real) => {
    let stat;
    try { stat = fs.lstat(path); } catch (error) { return error.code === "ENOENT" || stays(path, reasonOf(error), LOCKED.has(error.code)); }
    // SECURITY: the link goes, its target stays (CWE-59). A junction counts as a link here.
    if (stat.isSymbolicLink()) return attempt(path, (link) => { try { fs.unlink(link); } catch (error) { if (error.code === "ENOENT") throw error; fs.rmdir(link); } });
    if (!stat.isDirectory()) return attempt(path, fs.unlink);
    let names;
    try {
      // SECURITY: a folder that leads somewhere else is not entered, whatever kind of link it is (CWE-59).
      if (pathKey(fs.realpath(path), platform) !== pathKey(real, platform)) return stays(path, "it leads to another folder");
      names = fs.readdir(path);
    } catch (error) { return error.code === "ENOENT" || stays(path, reasonOf(error), LOCKED.has(error.code)); }
    // Every entry gets its turn, also after one that stays.
    const gone = names.map((name) => remove(join(path, name), join(real, name)));
    return gone.every(Boolean) && attempt(path, fs.rmdir);
  };
  for (const until = fs.now() + retryMs; ; fs.pause(RETRY_PAUSE_MS)) {
    stayed = [];
    if (remove(target, join(parent.path, basename(target)))) return [];
    if (!stayed.some((entry) => entry.again) || fs.now() >= until) return stayed.map(({ path, reason }) => ({ path, reason }));
  }
}

/**
 * Deletes a runtime folder in two steps: a new name, then the deletion. Windows refuses the new name while
 * a program in the folder runs, so a runtime is either whole or out of the way, never half there under its
 * own name, where the next start would take it for complete.
 *
 * @returns {{ state: "deleted" | "in use" | "partly deleted", stayed: { path: string, reason: string }[] }}
 */
export function removeRuntime(rt, options) {
  const fs = { ...defaults, ...options.system };
  // SECURITY: asked before the new name is given, which would already change a folder that is not ours (CWE-59).
  const parent = parentOf(rt, options.root, options.platform, fs);
  if (parent.gone) return { state: "deleted", stayed: [] };
  if (parent.reason) return { state: "in use", stayed: [{ path: rt, reason: parent.reason }] };
  const aside = join(dirname(rt), `${ASIDE}${basename(rt)}-${randomBytes(4).toString("hex")}`);
  for (const until = fs.now() + (options.retryMs ?? RETRY_MS); ; fs.pause(RETRY_PAUSE_MS)) {
    try { fs.rename(rt, aside); break; } catch (error) {
      if (error.code === "ENOENT") return { state: "deleted", stayed: [] };
      if (!LOCKED.has(error.code) || fs.now() >= until) return { state: "in use", stayed: [{ path: rt, reason: reasonOf(error) }] };
    }
  }
  const stayed = removeTree(aside, options);
  return { state: stayed.length === 0 ? "deleted" : "partly deleted", stayed };
}

/**
 * The size of a file or folder without following links. A very large folder is not counted to its end:
 * `complete` is then false, and the real size is larger.
 *
 * @returns {{ bytes: number, complete: boolean }}
 */
export function sizeOf(path, { system = {}, limitMs = 5_000 } = {}) {
  const fs = { ...defaults, ...system };
  const until = fs.now() + limitMs, waiting = [path];
  let bytes = 0, complete = true;
  while (waiting.length > 0) {
    if (fs.now() > until) return { bytes, complete: false };
    const next = waiting.pop();
    try {
      const stat = fs.lstat(next);
      if (stat.isDirectory()) for (const name of fs.readdir(next)) waiting.push(join(next, name));
      else if (stat.isFile()) bytes += stat.size;
    } catch { complete = false; } // It went away or is closed to this user: the sum is then a lower bound.
  }
  return { bytes, complete };
}
