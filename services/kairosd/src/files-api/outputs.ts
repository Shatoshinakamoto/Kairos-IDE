// KAI-156 lane D: a task's deliverables folder, `<support>/tasks/<KEY>/outputs/`. The Files group
// answers `file.outputs.list`, `file.outputs.read` and `file.outputs.open` with outputs/ itself as
// the root, so paths.ts's rules (no `..`, no symlink resolving outside the root, no `.git`) confine
// every request to that folder, not to the whole task folder. This file holds the parts that do not
// need the service's caches: the folder lookup, the listing walk, and the opener.
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { leavesRoot } from "@kairos/context";
import { kspError } from "@kairos/ksp/ksp";
import { failWith } from "../ksp/handlers.js";
import { openExternal } from "../open-external.js";
import { isGitName } from "./paths.js";

/** The folder under the task's context folder that agents write deliverables to. */
export const OUTPUTS_DIR = "outputs";
/** Folders below outputs/ are listed this many levels deep (file.list's schema maximum). */
export const OUTPUTS_DEPTH = 32;

/**
 * `file.outputs.open` with action `open` opens only these extensions in their default app: documents,
 * data, and media. Anything else (an `.app`, `.command`, `.terminal`, `.workflow`, a script, a
 * `.webloc`...) answers `not_openable`, so a click never runs code an agent wrote; reveal it instead.
 */
export const OPENABLE_EXTENSIONS: ReadonlySet<string> = new Set([
  "md", "markdown", "txt", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "xml", "diff", "patch",
  "pdf", "rtf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key", "odt", "ods", "odp",
  "png", "jpg", "jpeg", "gif", "webp", "heic", "tif", "tiff", "bmp",
  "mp4", "mov", "m4v", "mp3", "m4a", "wav",
]);

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export const isOpenable = (name: string): boolean => OPENABLE_EXTENSIONS.has(extensionOf(name));

/** Opens or reveals a file; `args` are /usr/bin/open's (`-R <path>` or `<path>`). Tests pass a recorder instead. */
export type OpenPath = (args: readonly string[]) => Promise<void>;

/** The OS's own opener; the path is absolute, so it is never read as an option. */
export const openWithSystem: OpenPath = (args) => openExternal({ action: args[0] === "-R" ? "reveal" : "open", target: args.at(-1) ?? "" });

/**
 * The real outputs/ folder under a resolved task folder, or null when it does not exist yet.
 * outputs/ itself must be a plain directory: a symlink there would move the whole root.
 */
export async function outputsFolder(taskFolder: string): Promise<string | null> {
  const path = join(taskFolder, OUTPUTS_DIR);
  let info: Stats;
  try {
    info = await lstat(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  if (info.isSymbolicLink()) return failWith(kspError("E_PATH_SYMLINK", `the task's ${OUTPUTS_DIR} folder is a symlink`, { path: OUTPUTS_DIR }));
  if (!info.isDirectory()) return failWith(kspError("E_INVALID_ARGUMENT", `the task's ${OUTPUTS_DIR} is a file, not a folder`, { path: OUTPUTS_DIR }));
  // SECURITY: an agent writes to the task folder, and lstat does not call every junction of Windows a link (CWE-59).
  if (await leavesRoot(taskFolder, path)) return failWith(kspError("E_PATH_SYMLINK", `the task's ${OUTPUTS_DIR} folder leads outside the task folder`, { path: OUTPUTS_DIR }));
  return realpath(path);
}

export type OutputEntry = { path: string; name: string; size: number; mtime_ms: number };

/**
 * Every regular file under `root`, newest first (path breaks ties). Dot names (and their folders),
 * symlinks, and `.git` are skipped; folders deeper than OUTPUTS_DEPTH are not entered. Stops at
 * `maxEntries` or when the encoded entries would pass `maxBytes`, and says so with `truncated`.
 */
export async function listOutputs(root: string, limits: { maxEntries: number; maxBytes: number }): Promise<{ entries: OutputEntry[]; truncated: boolean }> {
  const entries: OutputEntry[] = [];
  let bytes = 0;
  let truncated = false;
  async function walk(dir: string, prefix: string, level: number): Promise<void> {
    let dirents: Dirent[];
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (level > 1 && (code === "ENOENT" || code === "ENOTDIR")) return; // Removed while listing.
      throw error;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      if (truncated) return;
      if (dirent.name.startsWith(".") || isGitName(dirent.name) || dirent.isSymbolicLink()) continue;
      const path = prefix === "" ? dirent.name : `${prefix}/${dirent.name}`;
      const full = join(dir, dirent.name);
      if (dirent.isDirectory()) {
        if (level < OUTPUTS_DEPTH) await walk(full, path, level + 1);
        continue;
      }
      if (!dirent.isFile()) continue;
      let info: Stats;
      try {
        info = await lstat(full);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!info.isFile()) continue;
      const entry = { path, name: dirent.name, size: info.size, mtime_ms: Math.max(0, Math.floor(info.mtimeMs)) };
      const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (entries.length >= limits.maxEntries || bytes + size > limits.maxBytes) {
        truncated = true;
        return;
      }
      entries.push(entry);
      bytes += size;
    }
  }
  await walk(root, "", 1);
  entries.sort((a, b) => b.mtime_ms - a.mtime_ms || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, truncated };
}
