// KAI-110 lane 1: the pure part of Focus Queue's DevelopmentModuleFiles.swift: module IDs from file
// names and headings, the header fields (title, one line, status), display titles, ordering, and
// which registered module a file belongs to. Directory listing and reads live in kairosd
// (services/kairosd/src/development/module-files.ts). Browser-safe.
import type { DevelopmentModule } from "./model.js";

/** `modules/` in the project's support folder. */
export const MODULE_PROJECT_FOLDER = "modules";
/** `docs/modules/` in the project's repository: the source of truth, which wins on a name clash. */
export const MODULE_REPOSITORY_FOLDER = "docs/modules";
/** Folders are browsed, not crawled: the cap keeps a stray dump cheap. */
export const MAX_MODULE_FILES = 200;
/** Only the first 8 KB of a file is read for its header. */
export const MODULE_HEADER_BYTES = 8_192;

/** What identifies a discovered file for tracking. */
export interface ModuleFileIdentity {
  fileName: string;
  moduleID?: string | null;
}

const isMarkdown = (name: string): boolean => {
  const lowered = name.toLowerCase();
  return lowered.endsWith(".md") || lowered.endsWith(".markdown");
};

/** `m6` from `m6-context-scoped-data.md` or `M6_Context.md`; null for any other name. */
export function moduleIdFromFileName(fileName: string): string | null {
  const lowered = fileName.toLowerCase();
  if (!isMarkdown(lowered) || !lowered.startsWith("m")) return null;
  const digits = /^[0-9]*/.exec(lowered.slice(1))![0];
  if (digits.length === 0 || digits.length > 4) return null;
  const next = lowered[1 + digits.length];
  if (next !== "-" && next !== "_" && next !== ".") return null;
  return `m${Number.parseInt(digits, 10)}`;
}

/** `M6: Context and scoped data` → ["Context and scoped data", "m6"]; any other heading → [heading, null]. */
export function splitModuleHeading(heading: string): [string, string | null] {
  const text = heading.trim();
  const first = text[0];
  if (first !== "M" && first !== "m") return [text, null];
  const digits = /^[0-9]*/.exec(text.slice(1))![0];
  const separator = text[1 + digits.length];
  if (digits.length === 0 || separator === undefined || !":·-–—".includes(separator)) return [text, null];
  const title = text.slice(2 + digits.length).trim();
  return [title === "" ? text : title, `m${Number.parseInt(digits, 10)}`];
}

/** `**Status:** draft`, `**Status.** draft` and `**Status**: draft` → "draft". */
function labelValue(line: string, label: string): string | null {
  for (const form of [`**${label}:**`, `**${label}.**`, `**${label}**:`]) {
    if (line.startsWith(form)) {
      const value = line.slice(form.length).trim();
      return value === "" ? null : value;
    }
  }
  return null;
}

export interface ModuleFileHeader {
  title: string;
  moduleID: string | null;
  oneLine: string;
  status: string;
}

/** The heading, one line and status from a Markdown file's first 8 KB; stops at the first `## ` section. */
export function parseModuleHeader(text: string): ModuleFileHeader {
  const header: ModuleFileHeader = { title: "", moduleID: null, oneLine: "", status: "" };
  for (const raw of text.split("\n")) {
    if (raw === "") continue;
    const line = raw.replace(/^[ \t]+|[ \t]+$/g, "");
    let value: string | null;
    if (header.title === "" && line.startsWith("# ")) {
      [header.title, header.moduleID] = splitModuleHeading(line.slice(2));
    } else if (header.oneLine === "" && (value = labelValue(line, "One line")) !== null) {
      header.oneLine = value;
    } else if (header.status === "" && (value = labelValue(line, "Status")) !== null) {
      header.status = value;
    } else if (line.startsWith("## ")) {
      break;
    }
  }
  return header;
}

/** A discovered module-folder file, as `development.get` lists it. */
export interface DevelopmentModuleFileInfo {
  /** The file name, e.g. `m6-context.md`. */
  file: string;
  /** Absolute path of the winning copy. */
  path: string;
  location: "repository" | "project";
  module_id?: string;
  title: string;
  one_line: string;
  status: string;
  /** The other folder holds a file with the same name; this one wins. */
  has_other_copy: boolean;
  /** The registered module that tracks this file. */
  tracked_as?: string;
}

/** Builds a file's fields from its name and (optional) header text. */
export function moduleFileFields(fileName: string, headerText: string | null): { moduleID: string | null; title: string; oneLine: string; status: string } {
  const header = headerText !== null && isMarkdown(fileName) ? parseModuleHeader(headerText) : { title: "", moduleID: null, oneLine: "", status: "" };
  const dot = fileName.lastIndexOf(".");
  const fallback = dot > 0 ? fileName.slice(0, dot) : fileName;
  return {
    moduleID: moduleIdFromFileName(fileName) ?? header.moduleID,
    title: header.title === "" ? fallback : header.title,
    oneLine: header.oneLine,
    status: header.status,
  };
}

/** The middle dot Focus Queue puts between a module ID and its title (escaped: M20-C14's scan reserves the literal for status text). */
const TITLE_SEPARATOR = " \u00b7 ";

/** `M6 · Context and scoped data storage`, or the title of a shared file. */
export function moduleFileDisplayTitle(moduleID: string | null | undefined, title: string): string {
  return moduleID ? moduleID.toUpperCase() + TITLE_SEPARATOR + title : title;
}

/** The file name of a recorded path. A person on Windows records it with "\"; no design file on Mac or Linux has one in its name. */
const lastComponent = (path: string): string => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

/** The registered module a file belongs to: same file name, else same ID with no file recorded. */
export function moduleForFile(file: ModuleFileIdentity, modules: readonly DevelopmentModule[]): DevelopmentModule | null {
  const byName = modules.find((m) => m.file !== undefined && lastComponent(m.file) === file.fileName);
  if (byName) return byName;
  const id = file.moduleID;
  if (!id) return null;
  return modules.find((m) => m.id.toLowerCase() === id.toLowerCase() && (m.file ?? "") === "") ?? null;
}

const moduleNumber = (id: string | null | undefined): number | null => (id ? Number.parseInt(id.slice(1), 10) : null);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Modules by number, then shared files by name (Finder-style). */
export function compareModuleFiles(a: { fileName: string; moduleID?: string | null }, b: { fileName: string; moduleID?: string | null }): number {
  const left = moduleNumber(a.moduleID);
  const right = moduleNumber(b.moduleID);
  if (left !== null && right !== null && left !== right) return left - right;
  if (left !== null && right === null) return -1;
  if (left === null && right !== null) return 1;
  return collator.compare(a.fileName, b.fileName);
}

/** A module's default design file: `modules/<id>-<slug>.md`. */
export function moduleFileName(id: string, name: string): string {
  const slug = [...name.toLowerCase()].map((c) => (/[\p{L}\p{N}]/u.test(c) ? c : "-")).join("")
    .split("-").filter((part) => part !== "").join("-");
  return `${MODULE_PROJECT_FOLDER}/${id.toLowerCase()}-${slug === "" ? "module" : slug}.md`;
}
