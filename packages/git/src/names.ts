// M9 section 3: the task slug, worktree path, and branch name. The slug is for readability;
// uniqueness comes from the agent ID.
import { join, sep } from "node:path";
import { nativePath, samePath } from "./paths.js";

export const SLUG_MAX = 32;
export const BRANCH_PREFIX = "kairos/";
export const WORKTREES_DIR = ".worktrees";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Section 3.1. `taskId` is the task's UUID; its first 12 hex digits name a task with no usable key. */
export function taskSlug(key: string | null | undefined, taskId: string): string {
  const fallback = `task-${taskId.replace(/-/g, "").toLowerCase().slice(0, 12)}`;
  if (key === null || key === undefined || key === "") return fallback;
  const slug = key
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX); // Rule 2's order: trim, then truncate. A cut may end in "-"; the name stays valid.
  return slug === "" ? fallback : slug;
}

function agentPart(agentId: string): string {
  const id = agentId.toLowerCase();
  if (!UUID.test(id)) throw new Error(`agent ID ${JSON.stringify(agentId)} is not a UUID`);
  return id;
}

/** Section 3.2: `<primary>/.worktrees/<task-slug>/agents/<agent-id>`. */
export function worktreePath(primary: string, slug: string, agentId: string): string {
  return join(primary, WORKTREES_DIR, slug, "agents", agentPart(agentId));
}

export const TRASH_DIR = ".trash";
export const ARCHIVE_PREFIX = "refs/kairos/archive/";

/** A UTC stamp for names: `20261126T191439Z` (no colons, so it is valid in refs and paths). */
export function utcStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/**
 * Section 2: `refs/kairos/archive/<task-slug>/<agent-id>/<utc>-<plan-id>`. The cleanup plan ID
 * makes each name unique even within one second; preview names the ref, so it cannot wait for
 * the operation ID (amended 2026-11-26, KAI-088).
 */
export function archiveRef(slug: string, agentId: string, utc: string, planId: string): string {
  return `${ARCHIVE_PREFIX}${slug}/${agentPart(agentId)}/${utc}-${planId.toLowerCase()}`;
}

/** Section 2: `<primary>/.worktrees/.trash/<task-slug>/<agent-id>-<utc>`. */
export function trashPath(primary: string, slug: string, agentId: string, utc: string): string {
  return join(primary, WORKTREES_DIR, TRASH_DIR, slug, `${agentPart(agentId)}-${utc}`);
}

/** The manifest beside a trashed worktree (never inside it, so it is never part of its status). */
export function trashManifestPath(trash: string): string {
  return `${trash}.manifest.json`;
}

/** The slug in a managed worktree path `<primary>/.worktrees/<slug>/agents/<agent-id>`, or null. */
export function slugOfWorktree(primary: string, path: string): string | null {
  const prefix = nativePath(join(primary, WORKTREES_DIR)) + sep;
  const full = nativePath(path);
  if (!samePath(full.slice(0, prefix.length), prefix)) return null;
  const parts = full.slice(prefix.length).split(sep);
  return parts.length === 3 && parts[1] === "agents" && parts[0] !== "" && parts[0] !== TRASH_DIR ? parts[0]! : null;
}

/** Section 3.2: `kairos/<task-slug>-<agent-id>`; the ref is `refs/heads/` plus this. */
export function branchName(slug: string, agentId: string): string {
  return `${BRANCH_PREFIX}${slug}-${agentPart(agentId)}`;
}
