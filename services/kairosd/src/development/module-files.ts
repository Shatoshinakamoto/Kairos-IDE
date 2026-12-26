// KAI-110 lane 1: module design file discovery, ported from Focus Queue's
// DevelopmentModuleFiles.swift (`folders`, `primaryFolder`, `discover`, `resolve`). The pure parsing
// lives in @kairos/domain/development (module-files.ts). Two folders are browsed: the repository's
// `docs/modules/` (the source of truth) and the project folder's `modules/`; when both hold a file
// with the same name the repository copy wins. Symbolic links and dotfiles never show.
import { constants } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { openNoFollow } from "@kairos/context";
import {
  compareModuleFiles,
  MAX_MODULE_FILES,
  MODULE_HEADER_BYTES,
  MODULE_PROJECT_FOLDER,
  MODULE_REPOSITORY_FOLDER,
  moduleFileFields,
  moduleForFile,
  type DevelopmentModule,
  type DevelopmentModuleFileInfo,
} from "@kairos/domain/development";
import { leavesFolder } from "./tools/files.js";

export type ModuleFolder = { path: string; location: "repository" | "project" };

function repositoryRoot(path: string | null | undefined): string | null {
  const trimmed = path?.trim() ?? "";
  return isAbsolute(trimmed) ? trimmed : null;
}

/** The module folders, repository first, whether or not they exist yet. */
export function moduleFolders(projectDir: string, repositoryPath: string | null | undefined): ModuleFolder[] {
  const folders: ModuleFolder[] = [];
  const repository = repositoryRoot(repositoryPath);
  if (repository !== null) folders.push({ path: join(repository, MODULE_REPOSITORY_FOLDER), location: "repository" });
  folders.push({ path: join(projectDir, MODULE_PROJECT_FOLDER), location: "project" });
  return folders;
}

async function kind(path: string): Promise<"dir" | "file" | null> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return null;
    return info.isDirectory() ? "dir" : info.isFile() ? "file" : null;
  } catch {
    return null;
  }
}

/** The folder to show in Finder: the first that exists, else the project's. */
export async function primaryModuleFolder(projectDir: string, repositoryPath: string | null | undefined): Promise<string> {
  const all = moduleFolders(projectDir, repositoryPath);
  for (const folder of all) if ((await kind(folder.path)) === "dir") return folder.path;
  return all[all.length - 1]!.path;
}

async function header(path: string): Promise<string | null> {
  const lowered = path.toLowerCase();
  if (!lowered.endsWith(".md") && !lowered.endsWith(".markdown")) return null;
  try {
    const handle = await openNoFollow(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const buffer = Buffer.alloc(MODULE_HEADER_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, MODULE_HEADER_BYTES, 0);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function fileNames(folder: string): Promise<string[]> {
  if ((await kind(folder)) !== "dir") return [];
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names.sort()) {
    if (name.startsWith(".")) continue;
    if ((await kind(join(folder, name))) === "file") out.push(name);
  }
  return out;
}

/** Every file in the module folders: modules by number, then shared files by name. `tracked_as` from `modules`. */
export async function discoverModuleFiles(projectDir: string, repositoryPath: string | null | undefined, modules: readonly DevelopmentModule[] = []): Promise<DevelopmentModuleFileInfo[]> {
  const byName = new Map<string, DevelopmentModuleFileInfo>();
  for (const folder of moduleFolders(projectDir, repositoryPath)) {
    for (const name of await fileNames(folder.path)) {
      const existing = byName.get(name);
      if (existing !== undefined) {
        existing.has_other_copy = true;
        continue;
      }
      if (byName.size >= MAX_MODULE_FILES) continue;
      const path = join(folder.path, name);
      const fields = moduleFileFields(name, await header(path));
      const info: DevelopmentModuleFileInfo = { file: name, path, location: folder.location, title: fields.title, one_line: fields.oneLine, status: fields.status, has_other_copy: false };
      if (fields.moduleID !== null) info.module_id = fields.moduleID;
      byName.set(name, info);
    }
  }
  const files = [...byName.values()].sort((a, b) => compareModuleFiles({ fileName: a.file, moduleID: a.module_id ?? null }, { fileName: b.file, moduleID: b.module_id ?? null }));
  for (const file of files) {
    const tracked = moduleForFile({ fileName: file.file, moduleID: file.module_id ?? null }, modules);
    if (tracked !== null) file.tracked_as = tracked.id;
  }
  return files;
}

/**
 * Where a registered module's file lives: the repository copy first, then the project folder;
 * null when neither exists or the path leaves both folders.
 */
export async function resolveModuleFile(file: string | null | undefined, projectDir: string, repositoryPath: string | null | undefined): Promise<string | null> {
  const trimmed = file?.trim() ?? "";
  if (trimmed === "" || leavesFolder(trimmed)) return null; // SECURITY: "..\" leaves the folder on Windows, too (CWE-22).
  const name = basename(trimmed);
  const candidates: string[] = [];
  const repository = repositoryRoot(repositoryPath);
  if (repository !== null) candidates.push(join(repository, MODULE_REPOSITORY_FOLDER, name));
  candidates.push(join(projectDir, trimmed), join(projectDir, MODULE_PROJECT_FOLDER, name));
  for (const candidate of candidates) if ((await kind(candidate)) === "file") return candidate;
  return null;
}
