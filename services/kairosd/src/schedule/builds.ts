// KAI-246: this Mac's heavy builds for the Schedule. scripts/ci-guard.mjs runs one heavy job at a
// time: the holder is ci-local.lock/owner.json, each waiter a ticket in ci-local.lock.queue (file
// names sort in arrival order), and finished runs are lines in heavy-history.jsonl. This module only
// reads them. It names each job's task and agent, and estimates times from past runs: the median of
// the same job's last runs, else of runs of its kind, else nothing (the client then says so).
// BuildWatch pushes a schedule.updated event when the set of jobs changes, so the app never polls.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, type FSWatcher } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { watchFolder } from "@kairos/context";
import { UNIX_FOLDER } from "@kairos/domain/fork-identity";

const LOCK = "ci-local.lock";
const QUEUE = "ci-local.lock.queue";
const HISTORY = "heavy-history.jsonl";
const HISTORY_READ_BYTES = 256 * 1024;
/** Past runs an estimate uses, newest first. */
const ESTIMATE_RUNS = 10;
/** schedule.list returns at most this many jobs. */
export const BUILDS_MAX = 30;
/** How long a job with no past runs draws; clients say it has no estimate. */
export const NOMINAL_BUILD_MS = 5 * 60_000;
/** A killed job leaves its files behind; while jobs are listed, its death is noticed this soon. */
export const BUILD_RECHECK_MS = 30_000;
/** macOS drops events from just after a watch starts, so each new watch is followed by one more look. */
const WATCH_SETTLE_MS = 1_000;

export type BuildKind = "ios" | "mac_app" | "ci" | "drain" | "test" | "other";
/** own: past runs of this job; similar: past runs of its kind; none: no past run. */
export type BuildEstimate = "own" | "similar" | "none";

/** An owner file or a queue ticket, as ci-guard.mjs writes it. Older worktrees leave out the optional fields. */
export type BuildTicket = { job?: string; commit?: string; why?: string; session?: string; cwd?: string; pid: number; host: string; since: string; queued?: string };
export type PastRun = BuildTicket & { ended: string; code: number };

/** A schedules.schema.json Build. */
export type Build = {
  id: string; title: string; kind: BuildKind; state: "running" | "waiting"; ahead: number; why: string | null;
  task_id: string | null; task_key: string | null; task_title: string | null; project_id: string | null;
  agent_id: string | null; agent_title: string | null; provider: string | null;
  queued_at: string; started_at: string | null;
  expected_start: string; expected_end: string; start_known: boolean; estimate: BuildEstimate;
};

export type BuildOwners = {
  agents: { agent_id: string; session_id: string | null; title: string | null; provider: string; task_key: string }[];
  tasks: { id: string; key: string; title: string; project_id: string }[];
};
export type BuildOwnersQuery = { sessions: string[]; agents: string[]; keys: string[] };

/** The same folder scripts/ci-guard.mjs uses (defaultCacheDir). */
export function buildCacheDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
  if (env["KAIROS_CI_CACHE"]) return env["KAIROS_CI_CACHE"];
  if (platform === "darwin") return join(home, "Library", "Caches", UNIX_FOLDER);
  if (platform === "win32") return join(env["LOCALAPPDATA"] || join(home, "AppData", "Local"), UNIX_FOLDER, "Cache");
  return join(env["XDG_CACHE_HOME"] || join(home, ".cache"), UNIX_FOLDER);
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value : undefined);
const clip = (value: string, max: number): string => ([...value].length <= max ? value : `${[...value].slice(0, max - 1).join("")}…`);

function parseTicket(raw: string): BuildTicket | null {
  let v: Record<string, unknown>;
  try { v = JSON.parse(raw) as Record<string, unknown>; } catch { return null; }
  if (v === null || typeof v !== "object") return null;
  const since = text(v["since"]);
  if (!Number.isSafeInteger(v["pid"]) || typeof v["host"] !== "string" || since === undefined || !Number.isFinite(Date.parse(since))) return null;
  const ticket: BuildTicket = { pid: v["pid"] as number, host: v["host"], since };
  for (const field of ["job", "commit", "why", "session", "cwd"] as const) {
    const value = text(v[field]);
    if (value !== undefined) ticket[field] = value;
  }
  const queued = text(v["queued"]);
  if (queued !== undefined && Number.isFinite(Date.parse(queued))) ticket.queued = queued;
  return ticket;
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as { code?: string }).code === "EPERM"; }
};
const read = (file: string): string | null => { try { return readFileSync(file, "utf8"); } catch { return null; } };

/** The job that holds the lock and the jobs waiting for it, in order. Jobs whose process died are left out. */
export function readQueue(dir: string, isAlive: (pid: number) => boolean = alive): { running: BuildTicket | null; waiting: BuildTicket[] } {
  const live = (t: BuildTicket | null): t is BuildTicket => t !== null && (t.host !== hostname() || isAlive(t.pid));
  const owner = parseTicket(read(join(dir, LOCK, "owner.json")) ?? "");
  const running = live(owner) ? owner : null;
  let names: string[] = [];
  try { names = readdirSync(join(dir, QUEUE)).filter((n) => n.endsWith(".json")).sort(); } catch { /* nobody has queued yet */ }
  const waiting = names.map((n) => parseTicket(read(join(dir, QUEUE, n)) ?? "")).filter(live)
    // A job keeps its ticket for a moment after it takes the lock.
    .filter((t) => t.pid !== running?.pid);
  return { running, waiting };
}

/** Finished runs, oldest first, from the history's last 256 KiB. */
export function readHistory(dir: string): PastRun[] {
  let fd: number;
  try { fd = openSync(join(dir, HISTORY), "r"); } catch { return []; }
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, HISTORY_READ_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    if (length < size) lines.shift(); // cut mid-line
    return lines.flatMap((line) => {
      const ticket = parseTicket(line);
      if (ticket === null) return [];
      const v = JSON.parse(line) as { ended?: unknown; code?: unknown };
      return typeof v.ended === "string" && Number.isFinite(Date.parse(v.ended)) && Number.isSafeInteger(v.code) ? [{ ...ticket, ended: v.ended, code: v.code as number }] : [];
    });
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}

const TASK_PREFIX = /^([A-Z][A-Z0-9]{1,9}-\d+)\b[\s:]*/;
// A job's folder comes with "\" on Windows.
const AGENT_WORKTREE = /[\\/]agents[\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[\\/]|$)/;
const label = (t: BuildTicket): string => t.job ?? (t.commit === undefined ? "Heavy job" : `ci:local ${t.commit.slice(0, 8)}`);
/** The task a label names ("KAI-236 ios build d634d9f"), else the one its worktree folder names. */
export const taskKeyOf = (t: BuildTicket): string | null => TASK_PREFIX.exec(label(t))?.[1] ?? /[\\/]\.worktrees[\\/]([a-z][a-z0-9]{1,9}-\d+)[\\/]/.exec(t.cwd ?? "")?.[1]?.toUpperCase() ?? null;
export const agentIdOf = (t: BuildTicket): string | null => AGENT_WORKTREE.exec(t.cwd ?? "")?.[1] ?? null;

export function kindOf(t: BuildTicket): BuildKind {
  const name = label(t).toLowerCase();
  if (/^drain\b/.test(name)) return "drain";
  if (/\bios\b/.test(name)) return "ios";
  if (/package[-:]mac|\bmac app\b/.test(name)) return "mac_app";
  if (/\bci:/.test(name)) return "ci";
  if (/\btests?\b|\bsuite\b/.test(name)) return "test";
  return "other";
}

const SHA = /\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g;

/** What the Schedule calls the job: its label without the task key and commit. */
export function titleOf(t: BuildTicket): string {
  const name = label(t).replace(TASK_PREFIX, "").trim();
  const kind = kindOf(t);
  if (kind === "drain") return name.includes("dry run") ? "Drain (dry run)" : "Drain";
  if (kind === "ios" && /\bios build\b/i.test(name)) return "iPhone app build";
  if (kind === "mac_app" && /^package[-:]mac\b/i.test(name)) return "Mac app build";
  const plain = kind === "ci" ? name : name.replace(SHA, "").replace(/\s+/g, " ").trim();
  return clip(plain === "" ? label(t) : plain[0]!.toUpperCase() + plain.slice(1), 200);
}

/** One name for the same job on any task, commit, or version. */
export const jobName = (t: BuildTicket): string => titleOf(t).toLowerCase().replace(SHA, "").replace(/\b\d+(\.\d+)+\b/g, "").replace(/\s+/g, " ").trim();

const median = (values: number[]): number => { const s = [...values].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

/** How long `t` should run. Failed runs often stop early, so only successful ones count. */
export function estimateOf(t: BuildTicket, history: readonly PastRun[]): { ms: number | null; estimate: BuildEstimate } {
  const took = (runs: PastRun[]): number[] => runs.slice(-ESTIMATE_RUNS).map((r) => Date.parse(r.ended) - Date.parse(r.since)).filter((ms) => ms > 0);
  const done = history.filter((r) => r.code === 0);
  const name = jobName(t), kind = kindOf(t);
  const own = took(done.filter((r) => jobName(r) === name));
  if (own.length > 0) return { ms: median(own), estimate: "own" };
  const similar = kind === "other" ? [] : took(done.filter((r) => kindOf(r) === kind));
  return similar.length > 0 ? { ms: median(similar), estimate: "similar" } : { ms: null, estimate: "none" };
}

/** What identifies the queue's content; a change here is worth an event. */
const idOf = (t: BuildTicket): string => `${t.pid}-${Date.parse(t.queued ?? t.since)}`;

/** The wire builds, in running order. Times chain: each job starts when the one before it should end. */
export function buildsFrom(queue: { running: BuildTicket | null; waiting: readonly BuildTicket[] }, history: readonly PastRun[], owners: BuildOwners, now: number): Build[] {
  const bySession = new Map(owners.agents.flatMap((a) => (a.session_id === null ? [] : [[a.session_id, a] as const])));
  const byAgent = new Map(owners.agents.map((a) => [a.agent_id, a]));
  const byKey = new Map(owners.tasks.map((t) => [t.key, t]));
  const iso = (ms: number): string => new Date(Math.round(ms)).toISOString();
  const jobs = [...(queue.running === null ? [] : [queue.running]), ...queue.waiting];
  let cursor = now;
  let known = true;
  return jobs.slice(0, BUILDS_MAX).map((t, index) => {
    const running = t === queue.running;
    const { ms, estimate } = estimateOf(t, history);
    const length = ms ?? NOMINAL_BUILD_MS;
    const start = running ? Date.parse(t.since) : cursor;
    // A job past its estimate is given a tenth of it more, never an end in the past.
    const end = Math.max(start + length, now + Math.max(30_000, length / 10));
    const agent = (t.session === undefined ? undefined : bySession.get(t.session)) ?? byAgent.get(agentIdOf(t) ?? "");
    const task = byKey.get(taskKeyOf(t) ?? "") ?? byKey.get(agent?.task_key ?? "");
    const build: Build = {
      id: idOf(t), title: titleOf(t), kind: kindOf(t), state: running ? "running" : "waiting", ahead: index, why: t.why === undefined ? null : clip(t.why, 300),
      task_id: task?.id ?? null, task_key: task?.key ?? null, task_title: task?.title ?? null, project_id: task?.project_id ?? null,
      agent_id: agent?.agent_id ?? null, agent_title: agent?.title ?? null, provider: agent?.provider ?? null,
      queued_at: iso(Date.parse(t.queued ?? t.since)), started_at: running ? iso(start) : null,
      expected_start: iso(start), expected_end: iso(end), start_known: known, estimate,
    };
    cursor = end;
    known = known && ms !== null;
    return build;
  });
}

export interface BuildSourceOptions {
  dir: string;
  owners(query: BuildOwnersQuery): Promise<BuildOwners>;
  /** Called after the set of jobs changed. */
  changed?: () => void;
  now?: () => number;
  isAlive?: (pid: number) => boolean;
  /** false: no watcher and no recheck (tests call `check`). */
  watch?: boolean;
}

export interface BuildSource {
  list(): Promise<Build[]>;
  /** Compares the queue with the last look; calls `changed` when it differs. */
  check(): void;
  start(): void;
  close(): void;
}

export function createBuildSource(o: BuildSourceOptions): BuildSource {
  const now = o.now ?? Date.now;
  const queue = () => readQueue(o.dir, o.isAlive);
  const signature = (q: ReturnType<typeof queue>): string => JSON.stringify([q.running === null ? null : idOf(q.running), q.waiting.map(idOf)]);
  let last = "";
  let debounce: NodeJS.Timeout | null = null;
  let recheck: NodeJS.Timeout | null = null;
  let dirWatcher: FSWatcher | null = null;
  let queueWatcher: FSWatcher | null = null;
  let closed = false;
  let started = false;
  const settling = new Set<NodeJS.Timeout>();

  const soon = (): void => {
    if (closed || debounce !== null) return;
    debounce = setTimeout(() => { debounce = null; look(); }, 250);
    debounce.unref();
  };
  const watched = (path: string, onName: (name: string | null) => void): FSWatcher | null => {
    try {
      // Closed by itself when the folder is deleted (CWE-835, see watch-folder.ts); look() then watches again.
      const w: FSWatcher = watchFolder(path, { persistent: false }, (_event, name) => onName(name), () => {
        if (queueWatcher === w) queueWatcher = null;
        if (dirWatcher === w) dirWatcher = null;
        soon();
      });
      const settle = setTimeout(() => { settling.delete(settle); look(); }, WATCH_SETTLE_MS);
      settle.unref();
      settling.add(settle);
      return w;
    } catch { return null; }
  };
  const look = (): void => {
    if (closed) return;
    if (o.watch !== false) {
      // The folder also holds every job's logs: only the lock and the queue matter here.
      if (started && dirWatcher === null && existsSync(o.dir)) dirWatcher = watched(o.dir, (name) => { if (name === null || name.startsWith(LOCK)) soon(); });
      const there = existsSync(join(o.dir, QUEUE));
      if (queueWatcher !== null && !there) { queueWatcher.close(); queueWatcher = null; }
      if (queueWatcher === null && there) queueWatcher = watched(join(o.dir, QUEUE), soon);
    }
    const q = queue();
    const next = signature(q);
    const changed = next !== last;
    last = next;
    if (recheck !== null) clearTimeout(recheck);
    recheck = null;
    // Also while the folder itself is missing, or nothing would ever notice that it is back.
    if (o.watch !== false && (q.running !== null || q.waiting.length > 0 || (started && dirWatcher === null))) {
      recheck = setTimeout(look, BUILD_RECHECK_MS);
      recheck.unref();
    }
    if (changed) o.changed?.();
  };

  return {
    async list() {
      const q = queue();
      const tickets = [...(q.running === null ? [] : [q.running]), ...q.waiting];
      if (tickets.length === 0) return [];
      const some = (values: (string | null | undefined)[]): string[] => [...new Set(values.filter((v): v is string => typeof v === "string"))];
      const owners = await o.owners({ sessions: some(tickets.map((t) => t.session)), agents: some(tickets.map(agentIdOf)), keys: some(tickets.map(taskKeyOf)) });
      return buildsFrom(q, readHistory(o.dir), owners, now());
    },
    check: look,
    start() {
      last = signature(queue());
      if (o.watch === false) return;
      started = true;
      look();
    },
    close() {
      closed = true;
      for (const timer of [debounce, recheck, ...settling]) if (timer !== null) clearTimeout(timer);
      dirWatcher?.close();
      queueWatcher?.close();
    },
  };
}
