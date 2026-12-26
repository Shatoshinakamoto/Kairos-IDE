// M8 section 9 containment rule, shared by stage reports (section 5.2) and completions.
// The agent controls the path, so Kairos applies M6 section 4.3 steps 2 and 3 against one of
// two roots: the agent's workspace, or its task's M6 folder. A path that fails is never hashed.
// Kairos never runs an ArtifactRef's `command`; it is provenance only.
//
// The agent can also change the path while Kairos reads it (KAI-012 review). So the file is
// opened with O_NOFOLLOW | O_NONBLOCK after the lstat walk, and the walk is repeated after the
// open: every component must keep its dev/ino and stay a non-symlink, and the open fd must be
// the file both walks ended on. A swap of any component between the walk and the open then
// fails one of those checks. The hash streams from that same fd. Windows has no O_NOFOLLOW;
// open-no-follow.ts gives the same refusal there (KWB-08).
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { openReadNoFollowSync } from "./open-no-follow.js";
import type { StageEvidence } from "./states.js";

export type ArtifactRef = { path: string } | { command: string; output_path: string };

export interface ArtifactRoots {
  workspace: string | null;
  task: string | null;
}

export type ResolvedArtifact = { ok: true; root: "workspace" | "task"; path: string; sha256: string; command: string | null };
export type RefusedArtifact = { ok: false; evidence: Exclude<StageEvidence, "resolved">; reason: string };

/** Bytes read per step while hashing; a file of any size uses one buffer this big. */
export const HASH_CHUNK_BYTES = 64 * 1024;

/** Test seams. `beforeOpen` runs between the lstat walk and the open, where a swap would race. */
export interface ResolveArtifactHooks {
  beforeOpen?: (path: string) => void;
}

const refused = (evidence: RefusedArtifact["evidence"], reason: string): RefusedArtifact => ({ ok: false, evidence, reason });

function canonicalRoot(root: string | null): string | null {
  if (root === null) return null;
  try {
    // Roots are Kairos-recorded paths, so resolving their own symlinks (macOS /tmp) is safe.
    return realpathSync(root);
  } catch {
    return null;
  }
}

/** True when `target` is strictly under `root`. A name that only starts with "..", like "..notes", is inside. */
function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !isAbsolute(rel) && !rel.split(sep).includes("..");
}

type Walked = { identity: string[]; regular: boolean } | RefusedArtifact;

/**
 * True when `folder`, a path below `root` in which lstat found no link, really lies outside of `root`. Only Windows
 * needs this: Node's lstat calls a junction a link only when its target starts with a drive letter, and one to
 * `\\?\Volume{...}\...`, which every account may make, looks like a plain folder.
 * SECURITY: CWE-59; `leavesRoot` in packages/context/src/open-no-follow.ts is the same check with the full reasons.
 */
function leavesRoot(root: string, folder: string): boolean {
  if (process.platform !== "win32") return false;
  let top: string;
  try {
    top = realpathSync.native(root);
  } catch {
    return false; // A volume without a drive letter or folder gives no real paths: nothing to compare with.
  }
  try {
    const real = realpathSync.native(folder);
    return relative(top, real) !== "" && !within(top, real);
  } catch {
    return true;
  }
}

/** M6 section 4.3 step 2: lstat each component from the root; none may be a symlink. */
function walk(root: string, target: string): Walked {
  const parts = relative(root, target).split(sep);
  const identity: string[] = [];
  let at = root;
  let regular = false;
  for (const [i, part] of parts.entries()) {
    at = join(at, part);
    let stat;
    try {
      stat = lstatSync(at, { bigint: true }); // File numbers on Windows are longer than a number holds exactly.
    } catch {
      return refused("missing", `${i === parts.length - 1 ? "the artifact" : "a path component"} does not exist`);
    }
    if (stat.isSymbolicLink()) return refused("symlink", "a path component is a symlink");
    identity.push(`${stat.dev}:${stat.ino}`);
    regular = stat.isFile();
  }
  if (leavesRoot(root, dirname(target))) return refused("symlink", "a path component leads outside the root");
  return { identity, regular };
}

function hashFd(fd: number): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  for (;;) {
    const n = readSync(fd, buffer, 0, HASH_CHUNK_BYTES, null);
    if (n === 0) break;
    hash.update(buffer.subarray(0, n));
  }
  return hash.digest("hex");
}

/** Section 9: resolve an agent-named artifact under one of its two roots, then hash it. */
export function resolveArtifact(ref: ArtifactRef | null | undefined, roots: ArtifactRoots, hooks: ResolveArtifactHooks = {}): ResolvedArtifact | RefusedArtifact {
  if (ref === null || ref === undefined) return refused("absent", "no artifact was named");
  const named = "path" in ref ? ref.path : ref.output_path;
  const command = "command" in ref ? ref.command : null;
  if (typeof named !== "string" || named.length === 0 || named.includes("\0")) return refused("absent", "the artifact path is empty");

  const candidates: { name: "workspace" | "task"; root: string }[] = [];
  const workspace = canonicalRoot(roots.workspace);
  const task = canonicalRoot(roots.task);
  if (workspace !== null) candidates.push({ name: "workspace", root: workspace });
  if (task !== null) candidates.push({ name: "task", root: task });
  if (candidates.length === 0) return refused("missing", "no artifact root exists");

  // A relative path names a file under the workspace. An absolute one must sit lexically under a root.
  let chosen: { name: "workspace" | "task"; root: string; target: string } | null = null;
  if (isAbsolute(named)) {
    for (const c of candidates) {
      const target = resolve(named);
      if (within(c.root, target)) {
        chosen = { ...c, target };
        break;
      }
    }
    // The caller may name a root through its uncanonical spelling (for example /tmp on macOS).
    if (chosen === null) {
      for (const [name, raw] of [["workspace", roots.workspace], ["task", roots.task]] as const) {
        const canonical = name === "workspace" ? workspace : task;
        if (raw !== null && canonical !== null && within(resolve(raw), resolve(named))) {
          chosen = { name, root: canonical, target: join(canonical, relative(resolve(raw), resolve(named))) };
          break;
        }
      }
    }
  } else {
    const first = candidates[0]!;
    const target = resolve(first.root, named);
    if (within(first.root, target)) chosen = { ...first, target };
  }
  if (chosen === null) return refused("escapes", "the artifact path is outside both roots");

  const before = walk(chosen.root, chosen.target);
  if ("ok" in before) return before;
  // Step 3: the target is a regular file.
  if (!before.regular) return refused("not_regular", "the artifact is not a regular file");

  hooks.beforeOpen?.(chosen.target);
  let fd: number;
  try {
    // O_NOFOLLOW refuses a final-component symlink; O_NONBLOCK keeps a FIFO swapped in from blocking the open.
    fd = openReadNoFollowSync(chosen.target);
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === "ELOOP" || code === "EMLINK" ? refused("symlink", "the artifact became a symlink before it was opened") : refused("missing", "the artifact could not be opened");
  }
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) return refused("not_regular", "the opened artifact is not a regular file");
    // The open resolved the path again. Walk it again: same components, still no symlink, and the
    // fd is the file both walks ended on. Any swap in between breaks one of these.
    const after = walk(chosen.root, chosen.target);
    if ("ok" in after) return { ...after, reason: `${after.reason} after the open` };
    const fdIdentity = `${opened.dev}:${opened.ino}`;
    if (after.identity.join("/") !== before.identity.join("/") || after.identity.at(-1) !== fdIdentity) {
      return refused("symlink", "a path component changed while the artifact was opened");
    }
    return { ok: true, root: chosen.name, path: chosen.target, sha256: hashFd(fd), command };
  } finally {
    closeSync(fd);
  }
}
