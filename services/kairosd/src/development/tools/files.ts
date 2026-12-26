// KAI-110 lane 2: the file side of the development tools: the project documents the steward
// reads (DevelopmentSteward.projectFiles), symlink-safe project paths
// (DevelopmentProcessStore.regularFile), atomic writes, and the read-only install of the planning
// guidelines (DevelopmentGuidelines.install) under `<support>/development-guidelines/`.
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { replaceFileSync } from "@kairos/domain";
import {
  fileOutline,
  GUIDELINE_DIRECTORY_NAME,
  GUIDELINE_TEXTS,
  isStewardDocument,
  STEWARD_LIMITS,
  type DevelopmentProjectFile,
} from "@kairos/domain/development";

/** Thrown for a project path that is a symbolic link (Focus Queue's AgentContractError.redirected). */
export class RedirectedPathError extends Error {
  readonly file: string;
  constructor(file: string) {
    super(`${file} is a symbolic link; development files are never written through links.`);
    this.name = "RedirectedPathError";
    this.file = file;
  }
}

const lstatOrNull = (path: string) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

/**
 * A path in the project folder that is not a symbolic link (nor is the folder). Creates the folder
 * owner-only when missing. `name` is one of the fixed contract or map names, never user input.
 */
export function regularFile(projectDir: string, name: string): string {
  const folder = lstatOrNull(projectDir);
  if (folder?.isSymbolicLink()) throw new RedirectedPathError(projectDir);
  if (folder === null) mkdirSync(projectDir, { recursive: true, mode: 0o700 });
  const path = join(projectDir, name);
  const info = lstatOrNull(path);
  if (info?.isSymbolicLink()) throw new RedirectedPathError(name);
  if (info !== null && !info.isFile()) throw new RedirectedPathError(name);
  return path;
}

/** The file's UTF-8 text, or null when it does not exist. */
export function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Temp file, then rename, so a reader never sees half a file. */
export function writeAtomic(path: string, text: string, mode = 0o600): void {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, text, { mode, flag: "wx" });
    replaceFileSync(temp, path, { longest: 80 });
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export const isRegularFile = (path: string): boolean => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
};

/**
 * Whether a file name from the development record leaves the folder it is joined to, by name only.
 * SECURITY: the record can come from an agent or another project's import. Windows also takes "\" between
 * folders and a drive or a server in front, so "..\..\x" must not get out there either (CWE-22).
 */
export function leavesFolder(name: string, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === "win32";
  return (windows ? win32 : posix).isAbsolute(name) || name.split(windows ? /[\\/]/ : "/").includes("..");
}

/** A project file named by `fileNameForArtifact`, which may hold subfolders but never leaves the project. */
export function projectFileExists(projectDir: string, file: string): boolean {
  if (leavesFolder(file)) return false;
  return isRegularFile(join(projectDir, file));
}

/** The first 4 KB of a file, decoded (Focus Queue's outline reads no more). */
function head(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(4_096);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Markdown documents in the project folder and its `modules/` subfolder, sorted by name, at most
 * STEWARD_LIMITS.files. data.md, drafts, dotfiles, and contract-review.md never trigger a pass.
 */
export function projectFiles(directory: string): DevelopmentProjectFile[] {
  const files: DevelopmentProjectFile[] = [];
  for (const [folder, prefix] of [[directory, ""], [join(directory, "modules"), "modules/"]] as const) {
    let names: string[];
    try {
      names = readdirSync(folder).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const lowered = name.toLowerCase();
      if (!(lowered.endsWith(".md") || lowered.endsWith(".markdown")) || !isStewardDocument(name)) continue;
      const path = join(folder, name);
      const info = lstatOrNull(path);
      if (info === null || !info.isFile()) continue;
      let outline = { heading: "", lead: "" };
      try {
        outline = fileOutline(head(path));
      } catch { /* unreadable: listed by name and size only */ }
      files.push({ name: prefix + name, bytes: info.size, ...outline });
      if (files.length >= STEWARD_LIMITS.files) return files;
    }
  }
  return files;
}

/**
 * Installs read-only copies of the bundled guidelines under `<support>/development-guidelines/`
 * (folder 0755, files 0444), rewriting a copy only when its bytes differ. A symlinked folder or
 * file is refused, never followed. Returns the folder.
 */
export function installGuidelines(support: string): string {
  const directory = join(support, GUIDELINE_DIRECTORY_NAME);
  const folder = lstatOrNull(directory);
  if (folder?.isSymbolicLink() || (folder !== null && !folder.isDirectory())) throw new RedirectedPathError(directory);
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  chmodSync(directory, 0o755);
  for (const [name, text] of Object.entries(GUIDELINE_TEXTS)) {
    const path = join(directory, name);
    const info = lstatOrNull(path);
    if (info?.isSymbolicLink() || (info !== null && !info.isFile())) throw new RedirectedPathError(path);
    if (info !== null && readFileSync(path, "utf8") === text) {
      if ((info.mode & 0o777) !== 0o444) chmodSync(path, 0o444);
      continue;
    }
    writeAtomic(path, text, 0o444);
    chmodSync(path, 0o444);
  }
  return directory;
}
