// The Codex transcript source: the rollout JSONL that Codex writes under
// $CODEX_HOME/sessions/YYYY/MM/DD/ (KAI-026 draft 3.3). Read-only. The format is documented as
// unstable, so a line Kairos cannot read records nothing and status falls back (M8 section 12).
// Prompt, message, and tool text are never kept: only record types, ids, and timestamps.
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { UUID_V7_PATTERN, makeObservation, type Observation, type StatusPolicy } from "@kairos/domain";
import type { TranscriptReader } from "./adapter.js";
import { samePath } from "./codex-hooks.js";
import { gatedValue, gates, statusPolicyFor, type ManifestEntry } from "./manifest.js";

/** A rollout file name ends in its thread id (`rollout_file_name.rs:62-67`). */
const ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]{36})\.jsonl$/;
/** Event records that end a turn, for corroboration (section 8.3 rule 8). */
const TURN_ENDS = new Set(["task_complete", "turn_complete", "turn_aborted"]);
const MAX_LINE = 1 << 20;

export interface RolloutLine {
  observation: Observation | null;
  identity: { thread_id: string; cwd: string | null } | null;
  problem: string | null;
}

function transcriptMap(entry: ManifestEntry): Record<string, string> {
  return gatedValue(entry.status_sources.find((s) => s.kind === "transcript")?.maps_to_runtime_states) ?? {};
}

/** Parses one rollout line. Unknown record types record nothing; they are not problems. */
export function parseRolloutLine(line: string, binding: { session_id: string; runtime_epoch: number }, entry: ManifestEntry, received_at: number, policy: StatusPolicy = statusPolicyFor(entry)): RolloutLine {
  const none: RolloutLine = { observation: null, identity: null, problem: null };
  if (line.trim() === "") return none;
  if (line.length > MAX_LINE) return { ...none, problem: "line too long" };
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return { ...none, problem: "not JSON" };
  }
  if (typeof record !== "object" || record === null) return { ...none, problem: "not an object" };
  const { type, payload, timestamp } = record as { type?: unknown; payload?: unknown; timestamp?: unknown };
  if (typeof payload !== "object" || payload === null) return none;
  const p = payload as Record<string, unknown>;
  if (type === "session_meta") {
    if (!gates(entry.identity.rollout_session_meta_is_thread_id) || entry.identity.rollout_session_meta_is_thread_id.value !== true) return none;
    const id = p["id"];
    if (typeof id !== "string" || !UUID_V7_PATTERN.test(id)) return { ...none, problem: "session_meta id is not a UUIDv7" };
    return { ...none, identity: { thread_id: id, cwd: typeof p["cwd"] === "string" ? p["cwd"] : null } };
  }
  if (type !== "event_msg" || typeof p["type"] !== "string") return none;
  const kind = p["type"];
  const map = transcriptMap(entry);
  if (!Object.hasOwn(map, kind)) return none;
  const observedAt = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  if (!Number.isFinite(observedAt)) return { ...none, problem: `${kind} has no timestamp` };
  const state = map[kind] as Observation["state"];
  const observation = makeObservation(
    {
      ...binding,
      source: "transcript",
      channel: `codex:rollout:${kind}`,
      observed_at: Math.min(observedAt, received_at),
      received_at,
      state,
      provider_state: kind,
      ends: TURN_ENDS.has(kind) ? "turn" : null,
      ...(typeof p["turn_id"] === "string" ? { detail: { turn_id: p["turn_id"] } } : {}),
    },
    policy,
  );
  return { observation, identity: null, problem: null };
}

/** Tails one rollout file from where the last poll stopped. Keeps a partial last line for the next poll. */
export function createRolloutReader(path: string, binding: { session_id: string; runtime_epoch: number }, entry: ManifestEntry): TranscriptReader {
  let offset = 0;
  let pending = "";
  const policy = statusPolicyFor(entry);
  return {
    poll(now: number) {
      const observations: Observation[] = [];
      const problems: string[] = [];
      let identity: string | null = null;
      let fd: number;
      try {
        fd = openSync(path, "r");
      } catch (error) {
        return { observations, identity, problems: [`unreadable: ${(error as NodeJS.ErrnoException).code ?? "error"}`] };
      }
      try {
        const size = fstatSync(fd).size;
        if (size < offset) {
          problems.push("the rollout shrank; reading stopped");
          return { observations, identity, problems };
        }
        const buffer = Buffer.alloc(Math.min(size - offset, 4 * MAX_LINE));
        const read = buffer.length > 0 ? readSync(fd, buffer, 0, buffer.length, offset) : 0;
        offset += read;
        const text = pending + buffer.subarray(0, read).toString("utf8");
        const lines = text.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const parsed = parseRolloutLine(line, binding, entry, now, policy);
          if (parsed.observation) observations.push(parsed.observation);
          if (parsed.identity && identity === null) identity = parsed.identity.thread_id;
          if (parsed.problem) problems.push(parsed.problem);
        }
      } finally {
        closeSync(fd);
      }
      return { observations, identity, problems };
    },
  };
}

const localDay = (ms: number) => {
  const d = new Date(ms);
  return [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")];
};

function firstLine(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read).toString("utf8").split("\n")[0] ?? "";
  } finally {
    closeSync(fd);
  }
}

export type RolloutLocation = { ok: true; path: string; thread_id: string } | { ok: false; reason: string };

/**
 * Finds this runtime's rollout. Kairos never scans history to discover or adopt a conversation
 * (M8 section 3.4), so the search is narrow: only the date folders between spawn and now, only
 * files written since the spawn, only a `session_meta` whose `cwd` is this agent's own worktree
 * (M9 gives each agent its own), and exactly one match. Anything else stays unknown.
 * With a thread id already bound, only that thread's file name is accepted.
 */
export function locateRollout(opts: { codexHome: string; cwd: string; spawnedAt: number; now: number; threadId?: string | null; entry: ManifestEntry }): RolloutLocation {
  if (!gates(opts.entry.identity.transcript_path_pattern)) return { ok: false, reason: "the rollout path is not verified for this version" };
  const days = new Set([localDay(opts.spawnedAt).join("/"), localDay(opts.now).join("/")]);
  const matches: { path: string; thread_id: string }[] = [];
  for (const day of days) {
    const dir = join(opts.codexHome, "sessions", ...day.split("/"));
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const id = ROLLOUT_NAME.exec(name)?.[1];
      if (id === undefined) continue;
      const path = join(dir, name);
      if (opts.threadId) {
        if (id === opts.threadId) matches.push({ path, thread_id: id });
        continue;
      }
      try {
        if (statSync(path).mtimeMs < opts.spawnedAt - 2_000) continue;
        const meta = JSON.parse(firstLine(path)) as { type?: string; payload?: { id?: string; cwd?: string } };
        if (meta.type === "session_meta" && typeof meta.payload?.cwd === "string" && samePath(meta.payload.cwd, opts.cwd) && meta.payload.id === id) matches.push({ path, thread_id: id });
      } catch {
        // An unreadable or half-written file is not this runtime's rollout yet.
      }
    }
  }
  if (matches.length === 1) return { ok: true, ...matches[0]! };
  return { ok: false, reason: matches.length === 0 ? "no rollout for this worktree since the spawn" : `${matches.length} rollouts match; identity stays unknown` };
}
