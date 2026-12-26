// Path rules for the Files group (draft M17 section 5). They extend M6 section 4.3's write
// discipline to roots that legitimately hold symlinks (worktrees do): a path is relative and
// normalized, `..` is refused outright, a symlink is followed only when its target stays under
// the root, and no path may touch a `.git` entry. macOS volumes are case-insensitive by default,
// so `.GIT` is `.git` too.
import { lstat, realpath, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { kspError } from "@kairos/ksp/ksp";
import { failWith } from "../ksp/handlers.js";

export const isGitName = (name: string): boolean => name.toLowerCase() === ".git";

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/iu;

/**
 * True for a name that Windows would open as something else (KWB-08): `x:y` is a hidden stream of `x` or
 * a path on drive `x`, a dot or space at the end is dropped, and NUL, CON or COM1 are devices, not files.
 * SECURITY (CWE-22, CWE-67): `.git.` and `.git::$INDEX_ALLOCATION` both name `.git`, where a new hook
 * would be a program that Git starts. Such names cannot be made by Explorer or Git, so nothing is lost.
 * `platform` is a parameter so that the rule is tested on every system.
 */
export const isWindowsAlias = (name: string, platform: NodeJS.Platform = process.platform): boolean =>
  platform === "win32" && (name.includes(":") || /[. ]$/u.test(name) || WINDOWS_DEVICE.test(name));

/**
 * Splits a request path into safe segments. Empty and `.` segments are dropped, so `a//b/./c`
 * is `a/b/c`; an empty result names the root and is allowed only when `allowRoot` is set.
 */
export function normalizePath(input: string, { allowRoot = false }: { allowRoot?: boolean } = {}): string[] {
  const refuse = (message: string, rule: string): never => failWith(kspError("E_PATH_TRAVERSAL", message, { path: input.slice(0, 256), rule }));
  if (input.includes("\0")) return refuse("a path may not contain NUL", "nul");
  if (input.includes("\\")) return refuse("paths use / separators; a backslash is refused", "backslash");
  if (input.startsWith("/") || isAbsolute(input)) return refuse("a path must be relative to its root", "absolute");
  const segments = input.split("/").filter((part) => part !== "" && part !== ".");
  if (segments.some((part) => part === "..")) return refuse("a path may not contain ..", "dotdot");
  if (segments.some(isGitName)) return refuse(".git is never listed, read, or written", "git");
  if (segments.some((part) => isWindowsAlias(part))) return refuse("Windows reads this name as another one", "windows_name");
  if (segments.length === 0 && !allowRoot) return failWith(kspError("E_INVALID_ARGUMENT", "the path names the root, not a file", { path: input.slice(0, 256) }));
  return segments;
}

/** True when `candidate` is `root` or below it, and no component below the root is `.git`. */
function inside(root: string, candidate: string): { inside: boolean; git: boolean } {
  const rel = relative(root, candidate);
  if (rel === "") return { inside: true, git: false };
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { inside: false, git: false };
  return { inside: true, git: rel.split(sep).some(isGitName) };
}

export type Resolved =
  | { exists: true; real: string; stat: Stats; symlink: boolean }
  /** `parent` is the real directory that would hold the missing last segment, or null when an ancestor is missing too. */
  | { exists: false; parent: string | null; name: string };

/**
 * Walks `segments` from `realRoot` (already a realpath). Every symlink met on the way must resolve
 * under the root and outside `.git`, or the request answers E_PATH_SYMLINK; a dangling symlink is
 * refused the same way, because its target cannot be checked.
 */
export async function resolveInside(realRoot: string, segments: readonly string[], display: string): Promise<Resolved> {
  let current = realRoot;
  let symlink = false;
  for (const [index, part] of segments.entries()) {
    const next = join(current, part);
    const last = index === segments.length - 1;
    let info: Stats;
    try {
      info = await lstat(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = last ? await realpath(current) : null;
        // SECURITY (CWE-22): Windows also has short names, so `GIT~1` can be `.git`. realpath gives the full
        // name; a file is made only in a folder that passes the same check as an existing file.
        const at = parent === null ? null : inside(realRoot, parent);
        if (at !== null && (!at.inside || at.git)) return failWith(kspError("E_PATH_SYMLINK", `"${display}" resolves outside the root`, { path: display }));
        return { exists: false, parent, name: part };
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      let target: string;
      try {
        target = await realpath(next);
      } catch {
        return failWith(kspError("E_PATH_SYMLINK", `"${display}" passes a symlink whose target does not exist`, { path: display }));
      }
      const check = inside(realRoot, target);
      if (!check.inside || check.git) {
        return failWith(kspError("E_PATH_SYMLINK", `"${display}" passes a symlink that resolves outside the root`, { path: display }));
      }
      current = target;
      symlink = last;
      continue;
    }
    if (!last && !info.isDirectory()) return { exists: false, parent: null, name: part };
    current = next;
  }
  // Canonical form: on a case-insensitive volume `README.MD` and `README.md` are one file, and
  // the reads' after-open check compares against this exact string.
  const real = await realpath(current);
  const check = inside(realRoot, real);
  if (!check.inside || check.git) return failWith(kspError("E_PATH_SYMLINK", `"${display}" resolves outside the root`, { path: display }));
  return { exists: true, real, stat: await stat(real), symlink };
}

/**
 * The after-open half of the symlink rule. `resolveInside` checks names, then a caller opens; a
 * directory swapped for a symlink in between would make the open follow it. Re-resolving the
 * opened path and matching the descriptor's device and inode catches that swap. A swap and a
 * swap back inside the few microseconds between these two calls stays possible (draft M17
 * section 5 rule 6): the threat model is a same-user process (master plan section 2.2).
 */
export async function confirmOpened(path: string, opened: Stats, display: string): Promise<void> {
  let now: Stats;
  let real: string;
  try {
    real = await realpath(path);
    now = await stat(real);
  } catch {
    return failWith(kspError("E_PATH_SYMLINK", `"${display}" moved while it was opened`, { path: display }));
  }
  if (real !== path || now.dev !== opened.dev || now.ino !== opened.ino) {
    return failWith(kspError("E_PATH_SYMLINK", `"${display}" changed to a symlink while it was opened`, { path: display }));
  }
}

/** Refuses a save whose directory was swapped for a symlink since it was resolved. */
export async function confirmDirectory(dir: string, display: string): Promise<void> {
  let real: string;
  try {
    real = await realpath(dir);
  } catch {
    return failWith(kspError("E_PATH_SYMLINK", `the folder holding "${display}" moved during the save`, { path: display }));
  }
  if (real !== dir) return failWith(kspError("E_PATH_SYMLINK", `the folder holding "${display}" changed to a symlink during the save`, { path: display }));
}
