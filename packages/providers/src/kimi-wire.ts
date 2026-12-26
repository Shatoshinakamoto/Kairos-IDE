// The Kimi Code transcript source (KAI-105): the main agent's event log, which Kimi Code 2.8.1 writes
// at `<kimi home>/sessions/wd_<workspace>_<hash>/session_<uuid>/agents/main/wire.jsonl`. Read-only.
// Kimi cannot take Kairos-owned hooks per session (hooks load only from the user's own config.toml
// and plugin registry; decision D1, 2026-11-30), so this file is Kimi's only ranked status source
// beyond the process. It is enough: the log records an open approval or question as
// `interaction.request` while the dialog waits, its answer as `interaction.resolved`, and every turn
// end as `turn.ended` with a reason (live probe, 2026-11-30). Only record types, ids, and timestamps
// are kept; prompt, message, tool, and command text never leave this module (trust review M5).
// Subagents write their own `agents/agent-<n>/wire.jsonl`. Their steps and turn ends never move the
// parent's status, but their approvals and questions do: the user must answer them in the same
// TUI, and the main log records nothing while one waits (KAI-105 review, 2026-11-30).
import { closeSync, fstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { makeObservation, type Observation, type RuntimeState, type StatusPolicy } from "@kairos/domain";
import type { TranscriptContext, TranscriptLocation, TranscriptReader, TranscriptSource } from "./adapter.js";
import { samePath, within } from "./codex-hooks.js";
import { gatedValue, statusPolicyFor, type ManifestEntry } from "./manifest.js";

/** Kimi's session id, as `session_index.jsonl` and `kimi -r` name it. */
export const KIMI_SESSION_ID = /^session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The only agent whose records describe the session the user drives; subagents are `agent-<n>`. */
const MAIN_AGENT = "main";
const SUBAGENT = /^agent-\d{1,6}$/;
const MAX_LINE = 1 << 20;
/** The most bytes one poll reads; the rest waits for the next poll. */
const MAX_POLL_BYTES = 8 << 20;
/** New sessions are appended to the index, so `locate` reads only its tail. */
const INDEX_TAIL_BYTES = 256 * 1024;
/** A session whose log began this long before the spawn still belongs to it (clock and write skew). */
const SPAWN_SLACK_MS = 2_000;
const ID_MAX = 64;

/** The record kinds this parser names. Its `provider_state` is always one of these. */
export type KimiRecordKind =
  | "turn.prompt"
  | "loop.step.begin"
  | "interaction.request.approval"
  | "interaction.request.question"
  | "interaction.request.user_tool"
  | "interaction.resolved"
  | "turn.ended.completed"
  | "turn.ended.cancelled"
  | "turn.ended.blocked"
  | "turn.ended.failed";

const TURN_END_REASONS = new Set(["completed", "cancelled", "blocked", "failed"]);
const INTERACTION_KINDS = new Set(["approval", "question", "user_tool"]);

/**
 * Classifies one record of the main agent. Kimi's own vocabulary (agent-core-v2 at tag
 * `@moonshot-ai/kimi-code@2.8.1`): `turn.prompt` opens a turn, each model step logs a
 * `context.append_loop_event` whose `event.type` is `step.begin`, an approval or question logs
 * `interaction.request` with `kind`, and `turn.ended` carries `reason`
 * (`agent/loop/turnOps.ts`, `agent/interaction/interactionOps.ts`). Tool calls and streamed content
 * are not classified: the step that follows a tool result already refreshes `running`, and one
 * observation per record would be a storage write per streamed chunk.
 */
export function classifyKimiRecord(record: Record<string, unknown>): KimiRecordKind | null {
  const agent = record["agentId"];
  if (agent !== MAIN_AGENT) {
    // A subagent counts only while it waits on the user, and when that wait is answered.
    if (typeof agent !== "string" || !SUBAGENT.test(agent)) return null;
    if (record["type"] !== "interaction.request" && record["type"] !== "interaction.resolved") return null;
  }
  switch (record["type"]) {
    case "turn.prompt":
      return "turn.prompt";
    case "context.append_loop_event": {
      const event = record["event"];
      return typeof event === "object" && event !== null && (event as Record<string, unknown>)["type"] === "step.begin" ? "loop.step.begin" : null;
    }
    case "interaction.request": {
      const kind = record["kind"];
      return typeof kind === "string" && INTERACTION_KINDS.has(kind) ? (`interaction.request.${kind}` as KimiRecordKind) : null;
    }
    case "interaction.resolved":
      return "interaction.resolved";
    case "turn.ended": {
      const reason = record["reason"];
      return typeof reason === "string" && TURN_END_REASONS.has(reason) ? (`turn.ended.${reason}` as KimiRecordKind) : null;
    }
    default:
      return null;
  }
}

/** Turn-end kinds; their observation is marked `ends: "turn"` like Codex's rollout turn ends. */
const isTurnEnd = (kind: KimiRecordKind): boolean => kind.startsWith("turn.ended.");

function transcriptMap(entry: ManifestEntry): Readonly<Record<string, RuntimeState>> {
  return gatedValue(entry.status_sources.find((s) => s.kind === "transcript")?.maps_to_runtime_states) ?? {};
}

const shortId = (value: unknown): string | number | null =>
  (typeof value === "string" && value.length > 0 && value.length <= ID_MAX) || (typeof value === "number" && Number.isSafeInteger(value)) ? value : null;

export interface KimiWireLine {
  observation: Observation | null;
  problem: string | null;
}

/**
 * Parses one line. A subagent's record, an unknown record type, or a record older than `notBefore`
 * records nothing. Only a malformed line, or a classified record without a time, is a problem.
 */
export function parseKimiWireLine(
  line: string,
  binding: { session_id: string; runtime_epoch: number },
  entry: ManifestEntry,
  received_at: number,
  options: { notBefore?: number; policy?: StatusPolicy } = {},
): KimiWireLine {
  const none: KimiWireLine = { observation: null, problem: null };
  if (line.trim() === "") return none;
  if (line.length > MAX_LINE) return { ...none, problem: "line too long" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ...none, problem: "not JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ...none, problem: "not an object" };
  const record = parsed as Record<string, unknown>;
  const kind = classifyKimiRecord(record);
  if (kind === null) return none;
  const at = record["time"];
  if (typeof at !== "number" || !Number.isFinite(at)) return { ...none, problem: `${kind} has no time` };
  if (options.notBefore !== undefined && at < options.notBefore) return none;
  const map = transcriptMap(entry);
  const detail: Record<string, unknown> = {};
  const turnId = shortId(record["turnId"]);
  if (turnId !== null) detail["turn_id"] = turnId;
  if (kind.startsWith("interaction.")) {
    const id = shortId(record["id"]);
    if (id !== null) detail["interaction_id"] = id;
  }
  const subagent = record["agentId"] !== MAIN_AGENT;
  if (subagent) detail["agent"] = record["agentId"];
  const observation = makeObservation(
    {
      ...binding,
      source: "transcript",
      channel: subagent ? `kimi:wire:subagent:${kind}` : `kimi:wire:${kind}`,
      observed_at: Math.min(at, received_at),
      received_at,
      state: Object.hasOwn(map, kind) ? map[kind]! : null,
      provider_state: kind,
      ends: isTurnEnd(kind) ? "turn" : null,
      ...(Object.keys(detail).length > 0 ? { detail } : {}),
    },
    options.policy ?? statusPolicyFor(entry),
  );
  return { observation, problem: null };
}

interface Tail {
  offset: number;
  pending: string;
}

/** Reads what one log gained since the last poll; a partial last line waits for the next poll. */
function readGrowth(path: string, tail: Tail, problems: string[]): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    if (size < tail.offset) {
      // Kimi rewrites a log only to migrate an older protocol; a replaced file starts over.
      tail.offset = 0;
      tail.pending = "";
    }
    const length = Math.min(size - tail.offset, MAX_POLL_BYTES);
    if (length <= 0) return [];
    const bytes = Buffer.alloc(length);
    const n = readSync(fd, bytes, 0, length, tail.offset);
    tail.offset += n;
    const lines = (tail.pending + bytes.subarray(0, n).toString("utf8")).split("\n");
    tail.pending = lines.pop() ?? "";
    if (tail.pending.length > MAX_LINE) {
      problems.push("line too long");
      tail.pending = "";
    }
    return lines;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems.push(`read failed: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Tails the main agent's log at `path`, and each subagent's log beside it (`../agent-<n>/wire.jsonl`)
 * for its approvals and questions only. Observations come back in time order.
 */
export function createKimiWireReader(path: string, binding: { session_id: string; runtime_epoch: number }, entry: ManifestEntry, options: { notBefore?: number; identity?: string | null } = {}): TranscriptReader {
  const agents = dirname(dirname(path));
  const tails = new Map<string, Tail>([[path, { offset: 0, pending: "" }]]);
  const policy = statusPolicyFor(entry);
  return {
    poll(now: number) {
      const observations: Observation[] = [];
      const problems: string[] = [];
      try {
        for (const name of readdirSync(agents)) {
          if (!SUBAGENT.test(name)) continue;
          const sub = join(agents, name, "wire.jsonl");
          if (!tails.has(sub)) tails.set(sub, { offset: 0, pending: "" });
        }
      } catch {
        /* No agents folder yet: only the main log is known. */
      }
      for (const [file, tail] of tails) {
        for (const line of readGrowth(file, tail, problems)) {
          const parsed = parseKimiWireLine(line, binding, entry, now, { ...options, policy });
          if (parsed.problem !== null) problems.push(parsed.problem);
          if (parsed.observation !== null) observations.push(parsed.observation);
        }
      }
      observations.sort((a, b) => a.observed_at - b.observed_at);
      return { observations, identity: options.identity ?? null, problems };
    },
  };
}

/** The main agent's wire log inside a session folder. */
export const kimiWirePath = (sessionDir: string): string => join(sessionDir, "agents", MAIN_AGENT, "wire.jsonl");

function readTail(path: string, max: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - max);
    const bytes = Buffer.alloc(size - start);
    const n = readSync(fd, bytes, 0, bytes.length, start);
    const text = bytes.subarray(0, n).toString("utf8");
    // A tail that starts mid-line drops that partial first line.
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
}

/** The `metadata` record's `created_at` (Unix ms) on a wire log's first line, or null. */
function wireCreatedAt(path: string): number | null {
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(4096);
    const n = readSync(fd, bytes, 0, bytes.length, 0);
    const first = JSON.parse(bytes.subarray(0, n).toString("utf8").split("\n")[0] ?? "") as { type?: unknown; created_at?: unknown };
    return first.type === "metadata" && typeof first.created_at === "number" ? first.created_at : null;
  } finally {
    closeSync(fd);
  }
}

const realOrSelf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const inside = (child: string, root: string): boolean => within(child, root) && !samePath(child, root);

/**
 * Finds this generation's session. Kimi creates a session on the first prompt, not at start, and
 * appends `{sessionId, sessionDir, workDir}` to `<kimi home>/session_index.jsonl` then. Kairos never
 * scans history to adopt a conversation (M8 section 3.4), so the search is narrow: only the index's
 * tail, only this agent's own worktree (M9 gives each agent its own), only a session folder under
 * the Kimi home whose log began after the spawn, and exactly one match. Anything else stays unknown.
 * With a session id already known, only that session is accepted. An explicitly resumed id
 * verified against the durable binding may have an older file; its records are still filtered
 * against this runtime's spawn, so older conversation history cannot drive the new generation.
 */
export function locateKimiWire(ctx: Pick<TranscriptContext, "cwd" | "provider_home" | "spawned_at" | "provider_session_id" | "resumed_provider_session_id">): TranscriptLocation {
  const home = realOrSelf(ctx.provider_home);
  const sessions = join(home, "sessions");
  const cwd = realOrSelf(ctx.cwd);
  let text: string;
  try {
    text = readTail(join(home, "session_index.jsonl"), INDEX_TAIL_BYTES);
  } catch {
    return { ok: false, reason: "no Kimi session index yet" };
  }
  const deleted = new Set<string>();
  const candidates = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const id = row["sessionId"];
    if (typeof id !== "string" || !KIMI_SESSION_ID.test(id)) continue;
    if (row["deleted"] === true) {
      deleted.add(id);
      continue;
    }
    if (ctx.provider_session_id && id !== ctx.provider_session_id) continue;
    const dir = row["sessionDir"];
    const workDir = row["workDir"];
    if (typeof dir !== "string" || typeof workDir !== "string" || !samePath(realOrSelf(workDir), cwd)) continue;
    const real = realOrSelf(dir);
    if (!inside(real, sessions)) continue;
    candidates.set(id, real);
  }
  const matches: { id: string; path: string }[] = [];
  for (const [id, dir] of candidates) {
    if (deleted.has(id)) continue;
    const path = kimiWirePath(dir);
    try {
      const created = wireCreatedAt(path);
      const resumed = ctx.resumed_provider_session_id === id && ctx.provider_session_id === id;
      if (created === null || (!resumed && created < ctx.spawned_at - SPAWN_SLACK_MS)) continue;
    } catch {
      continue; // Not written yet, or half-written: not this generation's log yet.
    }
    matches.push({ id, path });
  }
  if (matches.length === 1) return { ok: true, path: matches[0]!.path, provider_session_id: matches[0]!.id };
  return { ok: false, reason: matches.length === 0 ? "no Kimi session for this worktree since the spawn" : `${matches.length} Kimi sessions match; identity stays unknown` };
}

/**
 * The driver-neutral source. Before the first prompt there is no session, so the folder to watch is
 * the Kimi home, where the index grows; once located, the session's `agents` folder with its
 * subfolders, where the main and subagent logs grow.
 */
export function kimiWireSource(entry: ManifestEntry): TranscriptSource {
  return {
    watchRecursive: true,
    watchDir(ctx: TranscriptContext) {
      const found = locateKimiWire(ctx);
      return found.ok ? dirname(dirname(found.path)) : realOrSelf(ctx.provider_home);
    },
    locate: (ctx: TranscriptContext) => locateKimiWire(ctx),
    open(path: string, ctx: TranscriptContext) {
      return createKimiWireReader(path, ctx.binding, entry, { notBefore: ctx.spawned_at - SPAWN_SLACK_MS, identity: ctx.provider_session_id });
    },
  };
}
