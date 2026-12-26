// `file.diff` (KAI-091 lane 9; outline 3.7 diff review, M14 Review mode, M17, M9): an agent
// worktree against its workspace `base_oid`, committed plus uncommitted, untracked included.
//
// - Git runs behind the typed `DiffGit` operations below, through @kairos/git's runner (M9
//   section 4.1: argv arrays, no shell, no `-c`, GIT_OPTIONAL_LOCKS=0, timeouts, redacted
//   stderr). Every command here only reads: diff, ls-files, ls-tree, rev-parse, cat-file.
//   `--no-ext-diff` and `--no-textconv` keep user-configured programs from running, and
//   GIT_LITERAL_PATHSPECS=1 makes a path argument a path, never pathspec magic.
// - The real index is never touched (review of 909eba9, finding 1). `git diff <base>` refreshes
//   stat data and rewrites the index under index.lock even with GIT_OPTIONAL_LOCKS=0, which
//   would fail an agent's own `git add` or `git commit` at that moment. The list reads run on a
//   private copy of the index (GIT_INDEX_FILE), deleted afterwards.
// - core.fsmonitor is forced off for every read through GIT_CONFIG_COUNT/KEY/VALUE, so a
//   repository's configured fsmonitor hook never runs under a review (reviewer finding; M9
//   section 4.1 forbids `-c` arguments, so the override travels in the child environment).
// - Root resolution and path rules are Lane 2's (`service.ts` resolver, `paths.ts`): a workspace
//   root only, relative paths, no `..`, no `.git`, symlinks followed only inside the root.
// - Bounded output: at most DIFF_MAX_FILES entries and DIFF_BODY_BUDGET encoded bytes in a list,
//   `truncated: true` beyond; one file's two texts share the same 240,000-byte budget as
//   `file.read`, `too_large: true` beyond. Binary (NUL in the first 8,000 bytes, or not UTF-8)
//   answers `binary: true` with both texts null.
import { constants, type Stats } from "node:fs";
import { copyFile, lstat, mkdtemp, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openNoFollow } from "@kairos/context";
import { GitError, isGitError, type Git } from "@kairos/git";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, KspFailure } from "../ksp/handlers.js";
import { BINARY_SNIFF_BYTES, eolOf, hasBom, isBinary, isUtf8, READ_TEXT_BUDGET } from "./content.js";
import { confirmOpened, isGitName, normalizePath, resolveInside } from "./paths.js";
import type { ResolvedRoot, RootResolver } from "./service.js";

/** A list returns at most this many files (the `file.list` entry cap), then `truncated: true`. */
export const DIFF_MAX_FILES = 5_000;
/** ...and at most this many encoded bytes of entries; a KSP control body is at most 262,144 bytes. */
export const DIFF_BODY_BUDGET = 240_000;
/** One file's base and work texts together, JSON-encoded: `file.read`'s text budget. */
export const DIFF_TEXT_BUDGET = READ_TEXT_BUDGET;
/** Untracked files are read to count lines; one request reads at most this many bytes for that. */
export const UNTRACKED_COUNT_BUDGET = 64 * 1024 * 1024;
/** ...and spends at most this long counting; later untracked files list with 0 additions. */
export const UNTRACKED_COUNT_DEADLINE_MS = 2_000;
const LIST_FRAME_OVERHEAD = 512;

export type DiffStatus = "added" | "modified" | "deleted" | "renamed";
export interface DiffEntry {
  path: string;
  old_path: string | null;
  status: DiffStatus;
  additions: number;
  deletions: number;
  binary: boolean;
}
export interface NameStatus {
  path: string;
  old_path: string | null;
  status: DiffStatus;
}
export interface NumStat {
  additions: number;
  deletions: number;
  binary: boolean;
}
/** A tree entry at the base: `mode` 100644/100755 regular, 120000 symlink, 160000 submodule. */
export interface BaseEntry {
  mode: string;
  type: string;
  oid: string;
  size: number | null;
}

/** A private copy of a worktree's index: pass `env` to the reads, then `dispose`. */
export interface IndexCopy {
  env: Record<string, string>;
  dispose(): Promise<void>;
}

/** The typed Git reads `file.diff` needs. Every one is a read; none takes a lock on the real index. */
export interface DiffGit {
  /** Copies the worktree's index to a private temp file for the list reads (GIT_INDEX_FILE). */
  indexCopy(cwd: string): Promise<IndexCopy>;
  /** HEAD's full OID, or null on an unborn branch. */
  head(cwd: string): Promise<string | null>;
  /** True when `oid` names a commit in this repository. */
  hasCommit(cwd: string, oid: string): Promise<boolean>;
  /** `git diff --name-status -z --find-renames <base>`: the work tree (and index) against base. */
  nameStatus(cwd: string, base: string, env?: Record<string, string>): Promise<NameStatus[]>;
  /** `git diff --numstat -z --find-renames <base>`, keyed by new path. */
  numstat(cwd: string, base: string, env?: Record<string, string>): Promise<Map<string, NumStat>>;
  /** `git ls-files --others --exclude-standard -z`: untracked, not ignored. A nested repository ends with `/`. */
  untracked(cwd: string, env?: Record<string, string>): Promise<string[]>;
  /** `git ls-tree -l <base> -- <path>`: the entry, or null when the base has no such path. */
  baseEntry(cwd: string, base: string, path: string): Promise<BaseEntry | null>;
  /** `git cat-file blob <oid>`, at most `maxBytes` (a longer blob comes back cut). */
  blob(cwd: string, oid: string, maxBytes: number): Promise<Buffer>;
}

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Every read: literal paths, and no fsmonitor hook (config through the environment, never `-c`). */
export const READ_ENV: Readonly<Record<string, string>> = {
  GIT_LITERAL_PATHSPECS: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "core.fsmonitor",
  GIT_CONFIG_VALUE_0: "false",
};
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--find-renames", "-z"];

function assertOid(oid: string): void {
  if (!OID.test(oid)) throw new GitError("E_INVALID_ARGUMENT", "base_oid must be a full object ID", { field: "base_oid" });
}

function failed(what: string, run: { code: number | null; timedOut: boolean; stderr: string }): GitError {
  return new GitError("E_GIT_FAILED", `git ${what} ${run.timedOut ? "timed out" : `exited ${String(run.code)}`}`, {
    exit_code: run.code,
    error_class: run.timedOut ? "timeout" : "exit",
    stderr: run.stderr,
  });
}

/** Splits `-z` output into fields; a trailing empty field (the final NUL) is dropped. */
function fields(stdout: string): string[] {
  const parts = stdout.split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

/** Parses `--name-status -z`: `X\0path\0` or `R<score>\0old\0new\0` (C likewise). */
export function parseNameStatus(stdout: string): NameStatus[] {
  const parts = fields(stdout);
  const out: NameStatus[] = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++] ?? "";
    const letter = code.charAt(0);
    if (letter === "R" || letter === "C") {
      const oldPath = parts[i++];
      const path = parts[i++];
      if (oldPath === undefined || path === undefined) break;
      // A copy leaves its source in place, so it reads as an added file.
      out.push(letter === "R" ? { path, old_path: oldPath, status: "renamed" } : { path, old_path: null, status: "added" });
      continue;
    }
    const path = parts[i++];
    if (path === undefined) break;
    const status: DiffStatus = letter === "A" ? "added" : letter === "D" ? "deleted" : "modified"; // M, T, U, X
    out.push({ path, old_path: null, status });
  }
  return out;
}

/** Parses `--numstat -z`: `a\td\tpath\0`, or `a\td\t\0old\0new\0` for a rename; binary is `-\t-`. */
export function parseNumstat(stdout: string): Map<string, NumStat> {
  const parts = fields(stdout);
  const out = new Map<string, NumStat>();
  for (let i = 0; i < parts.length; ) {
    const head = parts[i++] ?? "";
    const first = head.indexOf("\t");
    const second = head.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const a = head.slice(0, first);
    const d = head.slice(first + 1, second);
    let path = head.slice(second + 1);
    if (path === "") {
      i++; // the old path
      path = parts[i++] ?? "";
    }
    const binary = a === "-" || d === "-";
    out.set(path, { additions: binary ? 0 : Number(a) || 0, deletions: binary ? 0 : Number(d) || 0, binary });
  }
  return out;
}

/** The DiffGit operations over @kairos/git's runner. `blob` reads bytes, so it runs its own child with the same environment. */
export function cliDiffGit(git: Git): DiffGit {
  const read = (args: string[], cwd: string, env: Record<string, string> = {}) => git.run(args, { cwd, read: true, env: { ...READ_ENV, ...env } });
  /**
   * Index-reading commands always run on a private index: the caller's copy, or one made and
   * removed around this call, so no caller can reach the real index by leaving `env` out.
   */
  const onCopy = async (cwd: string, env: Record<string, string> | undefined, args: string[]) => {
    if (env?.["GIT_INDEX_FILE"] !== undefined) return read(args, cwd, env);
    const own = await self.indexCopy(cwd);
    try {
      return await read(args, cwd, { ...env, ...own.env });
    } finally {
      await own.dispose();
    }
  };
  const self: DiffGit = {
    async indexCopy(cwd) {
      const run = await read(["rev-parse", "--git-path", "index"], cwd);
      if (run.code !== 0) throw failed("rev-parse --git-path", run);
      const real = resolve(cwd, run.stdout.trim());
      const dir = await mkdtemp(join(tmpdir(), "kairos-diff-"));
      const copy = join(dir, "index");
      try {
        // The index is replaced by rename under its lock, so a copy reads one whole version.
        await copyFile(real, copy);
      } catch (error) {
        // No index yet (a fresh repository): the copy path stays absent, which Git reads as empty.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          await rm(dir, { recursive: true, force: true });
          throw error;
        }
      }
      return { env: { GIT_INDEX_FILE: copy }, dispose: () => rm(dir, { recursive: true, force: true }) };
    },
    async head(cwd) {
      const run = await read(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], cwd);
      if (run.code === 0) return run.stdout.trim();
      if (run.code === 1 && !run.timedOut) return null;
      throw failed("rev-parse", run);
    },
    async hasCommit(cwd, oid) {
      assertOid(oid);
      const run = await read(["cat-file", "-e", `${oid}^{commit}`], cwd);
      if (run.timedOut) throw failed("cat-file", run);
      return run.code === 0;
    },
    async nameStatus(cwd, base, env) {
      assertOid(base);
      const run = await onCopy(cwd, env, ["diff", ...DIFF_FLAGS, "--name-status", base, "--"]);
      if (run.code !== 0) throw failed("diff --name-status", run);
      return parseNameStatus(run.stdout);
    },
    async numstat(cwd, base, env) {
      assertOid(base);
      const run = await onCopy(cwd, env, ["diff", ...DIFF_FLAGS, "--numstat", base, "--"]);
      if (run.code !== 0) throw failed("diff --numstat", run);
      return parseNumstat(run.stdout);
    },
    async untracked(cwd, env) {
      const run = await onCopy(cwd, env, ["ls-files", "--others", "--exclude-standard", "-z"]);
      if (run.code !== 0) throw failed("ls-files", run);
      return fields(run.stdout);
    },
    async baseEntry(cwd, base, path) {
      assertOid(base);
      const run = await read(["ls-tree", "-l", "-z", base, "--", path], cwd);
      if (run.code !== 0) throw failed("ls-tree", run);
      for (const line of fields(run.stdout)) {
        // `<mode> SP <type> SP <oid> SP+ <size> TAB <path>`
        const tab = line.indexOf("\t");
        if (tab < 0 || line.slice(tab + 1) !== path) continue;
        const [mode = "", type = "", oid = "", size = "-"] = line.slice(0, tab).split(/ +/);
        return { mode, type, oid, size: size === "-" ? null : Number(size) };
      }
      return null;
    },
    async blob(cwd, oid, maxBytes) {
      assertOid(oid);
      const run = await git.runBytes(["cat-file", "blob", oid], { cwd, read: true, maxBytes, env: { ...READ_ENV } });
      if (run.code !== 0) throw failed("cat-file blob", run);
      return run.bytes;
    },
  };
  return self;
}

export interface DiffService {
  diff(body: Record<string, unknown>): Promise<object>;
  /** KAI-241: a checkout's uncommitted changes against its HEAD (`file.repo_status`); none on an unborn branch. */
  uncommitted(path: string): Promise<{ files: DiffEntry[]; truncated: boolean }>;
}

export interface DiffOptions {
  resolver: RootResolver;
  git: DiffGit | null;
  /** Test seam: lowers DIFF_BODY_BUDGET. */
  bodyBudget?: number;
  /** Test seam: lowers UNTRACKED_COUNT_BUDGET. */
  countBudget?: number;
  /** Test seam: lowers UNTRACKED_COUNT_DEADLINE_MS. */
  countDeadlineMs?: number;
  now?: () => number;
}

const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const notFound = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_NOT_FOUND", message, details));

/** A GitError becomes the KSP error of the same name (M9 section 7 shares M4's codes). */
function gitFailure(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  if (isGitError(error)) return failWith(kspError(error.code, error.message, error.details));
  throw error;
}

/** Lines the way `git diff --numstat` counts them: newlines, plus one for a last line without one. */
function countLines(bytes: Buffer, last: number | undefined): number {
  let n = 0;
  for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) n++;
  return last !== undefined && last !== 10 ? n + 1 : n;
}

type WorkSide = { kind: "missing" } | { kind: "dir" } | { kind: "link"; bytes: Buffer } | { kind: "file"; path: string; stat: Stats };

/** Locates a worktree path under Lane 2's rules. The last segment is not followed: Git diffs a symlink as its target text. */
async function locateWork(root: Pick<ResolvedRoot, "path">, segments: readonly string[], display: string): Promise<WorkSide> {
  const parent = await resolveInside(root.path, segments.slice(0, -1), display);
  if (!parent.exists || !parent.stat.isDirectory()) return { kind: "missing" };
  const full = join(parent.real, segments[segments.length - 1]!);
  let info: Stats;
  try {
    info = await lstat(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    throw error;
  }
  if (info.isSymbolicLink()) return { kind: "link", bytes: Buffer.from(await readlink(full)) };
  if (info.isDirectory()) return { kind: "dir" };
  if (!info.isFile()) return { kind: "missing" };
  return { kind: "file", path: full, stat: info };
}

/** Reads at most `maxBytes` of a located file, confirming the descriptor is the file that was located. */
async function readHead(path: string, maxBytes: number, display: string): Promise<{ bytes: Buffer; size: number }> {
  const handle = await openNoFollow(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return invalid(`"${display}" is not a regular file`, { path: display });
    await confirmOpened(path, stat, display);
    const buffer = Buffer.alloc(Math.min(maxBytes, stat.size));
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { bytes: buffer.subarray(0, filled), size: stat.size };
  } finally {
    await handle.close();
  }
}

/** Streams a file to count its lines, within `budget` bytes. Null when the budget ran out. */
async function countFileLines(path: string, budget: { left: number }): Promise<{ lines: number; binary: boolean } | null> {
  const handle = await openNoFollow(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { lines: 0, binary: true };
    const head = Buffer.alloc(Math.min(BINARY_SNIFF_BYTES, stat.size));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (isBinary(head.subarray(0, bytesRead))) return { lines: 0, binary: true };
    if (stat.size > budget.left) return null;
    budget.left -= stat.size;
    let lines = 0;
    let last: number | undefined;
    for await (const chunk of handle.createReadStream({ highWaterMark: 1024 * 1024, autoClose: false })) {
      const bytes = chunk as Buffer;
      if (bytes.length === 0) continue;
      lines += countLines(bytes, undefined);
      last = bytes[bytes.length - 1];
    }
    return { lines: last !== undefined && last !== 10 ? lines + 1 : lines, binary: false };
  } finally {
    await handle.close();
  }
}

const strip = (bytes: Buffer): string => (hasBom(bytes) ? bytes.subarray(3) : bytes).toString("utf8");
const textual = (bytes: Buffer): boolean => !isBinary(bytes) && isUtf8(bytes);
const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const safe = (path: string): boolean => path !== "" && !path.split("/").some((part) => part === ".." || isGitName(part));

export function createDiffService(options: DiffOptions): DiffService {
  const bodyBudget = options.bodyBudget ?? DIFF_BODY_BUDGET;
  const countBudget = options.countBudget ?? UNTRACKED_COUNT_BUDGET;
  const countDeadlineMs = options.countDeadlineMs ?? UNTRACKED_COUNT_DEADLINE_MS;
  const now = options.now ?? Date.now;

  async function workspace(body: Record<string, unknown>): Promise<{ root: ResolvedRoot; base: string; git: DiffGit }> {
    const raw = body["root"];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return invalid("root must be an object");
    if ((raw as Record<string, unknown>)["kind"] !== "workspace") return invalid("file.diff takes a workspace root", { root_kind: (raw as Record<string, unknown>)["kind"] });
    const git = options.git;
    if (git === null) return failWith(kspError("E_GIT_UNSUPPORTED", "kairosd has no Git configured for file.diff"));
    const root = await options.resolver.resolve(raw as Record<string, unknown>);
    const base = root.baseOid ?? null;
    if (base === null) return notFound("the agent's workspace records no base commit", { reason: "no_base" });
    try {
      if (!(await git.hasCommit(root.path, base))) return notFound("the workspace's base commit is not in the repository", { reason: "base_missing", base_oid: base });
    } catch (error) {
      return gitFailure(error);
    }
    return { root, base, git };
  }

  async function list(root: Pick<ResolvedRoot, "path">, base: string, git: DiffGit): Promise<{ base_oid: string; head_oid: string | null; files: DiffEntry[]; truncated: boolean; counts_truncated?: true }> {
    let head: string | null;
    let names: NameStatus[];
    let counts: Map<string, NumStat>;
    let untracked: string[];
    let copy: IndexCopy;
    try {
      copy = await git.indexCopy(root.path);
    } catch (error) {
      return gitFailure(error);
    }
    try {
      [head, names, counts, untracked] = await Promise.all([
        git.head(root.path),
        git.nameStatus(root.path, base, copy.env),
        git.numstat(root.path, base, copy.env),
        git.untracked(root.path, copy.env),
      ]);
    } catch (error) {
      return gitFailure(error);
    } finally {
      await copy.dispose();
    }
    // The budget fills with tracked changes first, then untracked files (review finding 2): a
    // flood of untracked files never hides an edited source file.
    const files: DiffEntry[] = [];
    let used = LIST_FRAME_OVERHEAD + Buffer.byteLength(JSON.stringify({ base_oid: base, head_oid: head, counts_truncated: true }));
    let truncated = false;
    const add = (entry: DiffEntry): boolean => {
      const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (files.length >= DIFF_MAX_FILES || used + size > bodyBudget) {
        truncated = true;
        return false;
      }
      used += size;
      files.push(entry);
      return true;
    };
    const tracked = names.filter((n) => safe(n.path)).sort(byPath);
    for (const n of tracked) {
      const count = counts.get(n.path);
      if (!add({ path: n.path, old_path: n.old_path, status: n.status, additions: count?.additions ?? 0, deletions: count?.deletions ?? 0, binary: count?.binary ?? false })) break;
    }
    const trackedPaths = new Set(names.map((n) => n.path));
    const extra = untracked
      .map((path) => ({ path: path.endsWith("/") ? path.slice(0, -1) : path, nested: path.endsWith("/") }))
      .filter((u) => safe(u.path) && !trackedPaths.has(u.path))
      .sort(byPath);
    // Line counts stop at the byte budget or the deadline; later files list with 0 additions.
    const budget = { left: countBudget };
    const deadline = now() + countDeadlineMs;
    let countsTruncated = false;
    for (const u of truncated ? [] : extra) {
      const entry: DiffEntry = { path: u.path, old_path: null, status: "added", additions: 0, deletions: 0, binary: u.nested };
      if (!u.nested) {
        const located = await locateWork(root, u.path.split("/"), u.path).catch(() => ({ kind: "missing" }) as WorkSide);
        if (located.kind === "missing" || located.kind === "dir") continue;
        if (located.kind === "link") entry.additions = 1;
        else if (now() > deadline) countsTruncated = true;
        else {
          const counted = await countFileLines(located.path, budget).catch(() => ({ lines: 0, binary: false }));
          if (counted === null) countsTruncated = true;
          else {
            entry.additions = counted.lines;
            entry.binary = counted.binary;
          }
        }
      }
      if (!add(entry)) break;
    }
    files.sort(byPath);
    const answer = { base_oid: base, head_oid: head, files, truncated };
    return countsTruncated ? { ...answer, counts_truncated: true } : answer;
  }

  async function one(root: ResolvedRoot, base: string, git: DiffGit, body: Record<string, unknown>): Promise<object> {
    const segments = normalizePath(String(body["path"]));
    const path = segments.join("/");
    const oldRaw = body["old_path"];
    const oldPath = typeof oldRaw === "string" ? normalizePath(oldRaw).join("/") : path;
    const answer = (fields: { base_text: string | null; work_text: string | null; binary: boolean; too_large: boolean }) => ({ path, old_path: typeof oldRaw === "string" ? oldPath : null, base_oid: base, ...fields });

    // Base side: the blob at old_path (a rename's source), or nothing.
    let baseEntry: BaseEntry | null;
    try {
      baseEntry = await git.baseEntry(root.path, base, oldPath);
    } catch (error) {
      return gitFailure(error);
    }
    if (baseEntry !== null && baseEntry.type !== "blob") baseEntry = baseEntry.mode === "160000" ? baseEntry : null;
    // Work side, under Lane 2's path rules.
    const located = await locateWork(root, segments, path);
    if (baseEntry === null && located.kind === "missing") {
      return notFound(`"${path}" is in neither the base nor the worktree`, { path });
    }
    // A submodule, or an untracked nested repository (a directory the base never had), has no text.
    if (baseEntry?.mode === "160000" || (baseEntry === null && located.kind === "dir")) return answer({ base_text: null, work_text: null, binary: true, too_large: false });
    // A file replaced by a directory reads as deleted, the way `git diff` reports it (review nit).
    const work: WorkSide = located.kind === "dir" ? { kind: "missing" } : located;

    const baseSize = baseEntry?.size ?? 0;
    const workSize = work.kind === "file" ? work.stat.size : work.kind === "link" ? work.bytes.length : 0;
    const tooLarge = baseSize + workSize > DIFF_TEXT_BUDGET;
    const limit = tooLarge ? BINARY_SNIFF_BYTES : DIFF_TEXT_BUDGET + 1;
    let baseBytes: Buffer | null = null;
    try {
      if (baseEntry !== null) baseBytes = await git.blob(root.path, baseEntry.oid, limit);
    } catch (error) {
      return gitFailure(error);
    }
    let workBytes: Buffer | null = null;
    if (work.kind === "link") workBytes = work.bytes;
    else if (work.kind === "file") {
      try {
        workBytes = (await readHead(work.path, limit, path)).bytes;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") workBytes = null;
        else throw error;
      }
    }
    const sniff = (bytes: Buffer | null) => bytes !== null && isBinary(bytes);
    if (sniff(baseBytes) || sniff(workBytes)) return answer({ base_text: null, work_text: null, binary: true, too_large: tooLarge });
    if (tooLarge) return answer({ base_text: null, work_text: null, binary: false, too_large: true });
    if ((baseBytes !== null && !textual(baseBytes)) || (workBytes !== null && !textual(workBytes))) {
      return answer({ base_text: null, work_text: null, binary: true, too_large: false });
    }
    const baseText = baseBytes === null ? null : strip(baseBytes);
    const workText = workBytes === null ? null : strip(workBytes);
    // Escapes grow the encoded body (a newline is 2 bytes, a control character 6), so check it encoded.
    if (Buffer.byteLength(JSON.stringify([baseText, workText])) > DIFF_TEXT_BUDGET) return answer({ base_text: null, work_text: null, binary: false, too_large: true });
    // Changes a text view cannot show (review nit): CodeMirror treats CRLF and LF alike and the
    // texts drop the BOM, so say when either one changed.
    let eolChanged = false;
    let bomChanged = false;
    if (baseBytes !== null && workBytes !== null) {
      const [before, after] = [eolOf(baseBytes), eolOf(workBytes)];
      eolChanged = before !== "none" && after !== "none" && before !== after;
      bomChanged = hasBom(baseBytes) !== hasBom(workBytes);
    }
    return { ...answer({ base_text: baseText, work_text: workText, binary: false, too_large: false }), eol_changed: eolChanged, bom_changed: bomChanged };
  }

  return {
    async diff(body) {
      const { root, base, git } = await workspace(body);
      return body["path"] === undefined ? list(root, base, git) : one(root, base, git, body);
    },
    async uncommitted(path) {
      const git = options.git;
      if (git === null) return failWith(kspError("E_GIT_UNSUPPORTED", "kairosd has no Git configured for file.diff"));
      const head = await git.head(path);
      if (head === null) return { files: [], truncated: false };
      const { files, truncated } = await list({ path }, head, git);
      return { files, truncated };
    },
  };
}
