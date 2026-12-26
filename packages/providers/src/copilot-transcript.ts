// Exact native Copilot journal. Status metadata and the user's displayed input travel separately;
// transformed prompts, instruction updates, assistant content and tool I/O never become observations.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { makeObservation, type Observation } from "@kairos/domain";
import type { TranscriptContext, TranscriptPrompt, TranscriptReader, TranscriptSource } from "./adapter.js";
import { copilotSessionIdFor } from "./copilot.js";
import { samePath } from "./codex-hooks.js";
import { gatedValue, statusPolicyFor, type ManifestEntry } from "./manifest.js";

export const COPILOT_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const object = (v: unknown): Record<string, unknown> | null => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;
function headerPrefix(fd: number, size: number): Buffer {
  const data = Buffer.alloc(Math.min(size, 65_536));
  let read = 0;
  while (read < data.length) {
    const n = readSync(fd, data, read, Math.min(4096, data.length - read), read);
    if (n === 0) break;
    const end = data.indexOf(10, read);
    read += n;
    if (end >= 0 && end < read) return data.subarray(0, end + 1);
  }
  throw Object.assign(new Error("no complete bounded journal header"), { code: "E_JOURNAL_HEADER" });
}
export const copilotTranscriptPath = (home: string, id: string): string | null => COPILOT_SESSION_ID.test(id) ? join(home, "session-state", id, "events.jsonl") : null;

/** A durable resume argv proves the exact recorded target; fresh launches never inherit it. */
export function copilotResumedSessionId(argv: unknown, recorded: string | null): string | null {
  if (!recorded || !COPILOT_SESSION_ID.test(recorded) || !Array.isArray(argv) || argv.some(a => typeof a !== "string")) return null;
  const at = argv.indexOf("--resume");
  return at > 0 && argv[at + 1] === recorded && argv.lastIndexOf("--resume") === at && !argv.includes("--continue") && !argv.includes("--session-id") ? recorded : null;
}

export function createCopilotTranscriptReader(path: string, ctx: TranscriptContext, entry: ManifestEntry): TranscriptReader {
  const expected = ctx.provider_session_id ?? copilotSessionIdFor(ctx.binding.session_id, ctx.binding.runtime_epoch);
  let offset = 0; let pending = ""; let decoder = new StringDecoder("utf8"); let droppingLine = false;
  let fileIdentity: string | null = null;
  let prefix: Buffer | null = null;
  let lastPromptAt = -Infinity;
  const lastPromptIds = new Set<string>();
  let identified = false; let pendingTools = false; let interrupted = false; let historyIdle = false; let bootstrapped = false;
  const seen = new Set<string>();
  const ownFolder = (cwd: unknown): boolean => typeof cwd === "string" && samePath(cwd, ctx.cwd);
  const policy = statusPolicyFor(entry);
  const map = gatedValue(entry.status_sources.find(s => s.kind === "transcript")?.maps_to_runtime_states) ?? {};
  return { poll(now) {
    const observations: Observation[] = []; const prompts: TranscriptPrompt[] = []; const problems: string[] = [];
    let identity: string | null = null; let reachedEnd = false; let fd: number | undefined;
    try {
      const confined = copilotTranscriptPath(realpathSync(ctx.provider_home), expected);
      if (confined === null || realpathSync(path) !== confined || !lstatSync(path).isFile()) throw Object.assign(new Error("unconfined journal"), { code: "E_JOURNAL_PATH" });
      // NONBLOCK avoids hanging on a planted FIFO; NOFOLLOW and the descriptor checks fence
      // symlink/replacement races. A relocated provider home itself is resolved once above.
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd); const named = lstatSync(path);
      if (!stat.isFile() || stat.dev !== named.dev || stat.ino !== named.ino || realpathSync(path) !== confined) throw Object.assign(new Error("journal replaced while opening"), { code: "E_JOURNAL_PATH" });
      const size = stat.size; const identityNow = `${stat.dev}:${stat.ino}`;
      const currentPrefix = headerPrefix(fd, size);
      const header = object(JSON.parse(currentPrefix.toString("utf8"))); const headerData = object(header?.["data"]);
      if (header?.["type"] !== "session.start" || headerData?.["sessionId"] !== expected || header["agentId"] !== undefined || (!ownFolder(object(headerData["context"])?.["cwd"]) && ctx.resumed_provider_session_id !== expected)) {
        identified = false;
        throw Object.assign(new Error("foreign journal header"), { code: "E_JOURNAL_IDENTITY" });
      }
      if (size < offset || fileIdentity !== null && fileIdentity !== identityNow || prefix !== null && !prefix.equals(currentPrefix)) { offset = 0; pending = ""; decoder = new StringDecoder("utf8"); droppingLine = false; identified = false; pendingTools = false; historyIdle = false; interrupted = false; }
      fileIdentity = identityNow;
      prefix = currentPrefix;
      const nmax = Math.min(size - offset, 8 << 20);
      const bytes = Buffer.alloc(nmax); const n = readSync(fd, bytes, 0, nmax, offset); offset += n; reachedEnd = offset === size;
      if (!headerPrefix(fd, fstatSync(fd).size).equals(currentPrefix)) { identified = false; throw Object.assign(new Error("journal header changed while reading"), { code: "E_JOURNAL_IDENTITY" }); }
      let chunk = decoder.write(bytes.subarray(0, n));
      if (droppingLine) { const end = chunk.indexOf("\n"); chunk = end < 0 ? "" : chunk.slice(end + 1); if (end >= 0) droppingLine = false; }
      const lines = (pending + chunk).split("\n"); pending = lines.pop() ?? "";
      if (pending.length > (1 << 20)) { pending = ""; droppingLine = true; problems.push("oversize journal line"); }
      for (const line of lines) {
        if (line.length > (1 << 20)) { if (problems.length < 5) problems.push("oversize journal line"); continue; }
        let raw: unknown; try { raw = JSON.parse(line); } catch { if (problems.length < 5) problems.push("malformed journal JSON"); continue; }
        const e = object(raw); const d = object(e?.["data"]);
        if (!e || !d || typeof e["type"] !== "string" || typeof e["id"] !== "string" || !COPILOT_SESSION_ID.test(e["id"]) || typeof e["timestamp"] !== "string") continue;
        // Checkpoint copies and child-agent events must never end or capture the parent's turn.
        if (e["checkpoint"] === true || e["ephemeral"] === true || e["agentId"] !== undefined || d["agentId"] !== undefined || d["parentAgentId"] !== undefined) continue;
        const type = e["type"]; const at = Date.parse(e["timestamp"]);
        if (!Number.isFinite(at) || at > now + 5_000) continue;
        if (type === "session.start") {
          const context = object(d["context"]);
          identified = d["sessionId"] === expected && (ownFolder(context?.["cwd"]) || ctx.resumed_provider_session_id === expected);
          if (!identified) { if (problems.length < 5) problems.push("journal session/cwd mismatch"); continue; }
        }
        if (!identified || seen.has(e["id"])) continue;
        if (type === "assistant.message") pendingTools = Array.isArray(d["toolRequests"]) && d["toolRequests"].length > 0;
        if (type === "assistant.turn_start" || type === "user.message" && d["source"] === undefined) { historyIdle = false; interrupted = false; }
        if (type === "abort") { historyIdle = true; pendingTools = false; interrupted = true; }
        if (type === "assistant.turn_end" && !pendingTools) historyIdle = true;
        if (at < ctx.spawned_at) continue;
        seen.add(e["id"]);
        if (seen.size > 20_000) seen.delete(seen.values().next().value!);
        identity = expected;
        // assistant.turn_end is one model iteration. An iteration that requests tools is not idle.
        if (type === "assistant.message") pendingTools = Array.isArray(d["toolRequests"]) && d["toolRequests"].length > 0;
        if (type === "user.message" && (d["source"] !== undefined || d["isAutopilotContinuation"] === true)) continue;
        if (type === "assistant.turn_end" && pendingTools) continue;
        if (interrupted && (type === "permission.completed" || type === "tool.execution_complete")) continue;
        let key = type;
        if (type === "tool.execution_start" && d["toolName"] === "ask_user") key = "tool.execution_start:ask_user";
        if (type === "permission.requested" && d["resolvedByHook"] === true) continue;
        if (type === "permission.requested" && d["permissionMode"] === "assisted") key = "permission.requested:assisted";
        const state = map[key] ?? null;
        if (state === null && type !== "session.start" && type !== "session.resume") continue;
        const observed_at = Math.min(at, now);
        observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: `copilot:journal:${type}`, observed_at, received_at: now, state, provider_state: key,
          ends: type === "assistant.turn_end" || type === "abort" ? "turn" : null, detail: { provider_session_id: expected, event_id: e["id"] } }, policy));
        if (type === "user.message" && typeof d["content"] === "string" && d["content"].trim() !== "") {
          // A rotation can contain historical copies beyond the bounded general id cache.
          // Keep a monotonic human-prompt watermark as well, without retaining private text.
          if (at < lastPromptAt || at === lastPromptAt && lastPromptIds.has(e["id"])) continue;
          if (at > lastPromptAt) { lastPromptAt = at; lastPromptIds.clear(); }
          if (lastPromptIds.size >= 20_000) continue;
          lastPromptIds.add(e["id"]);
          const text = d["content"].toWellFormed(); const encoded = Buffer.from(text); const capped = encoded.subarray(0, 60 * 1024);
          // Drop incomplete final UTF-8 codepoint at the cap; never forward transformedContent.
          const decode = new StringDecoder("utf8");
          prompts.push({ provider_session_id: expected, event_id: e["id"], observed_at, text: decode.write(capped), truncated: capped.length < encoded.length });
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "E_JOURNAL_IDENTITY") { offset = 0; pending = ""; decoder = new StringDecoder("utf8"); droppingLine = false; identified = false; prefix = null; pendingTools = false; historyIdle = false; interrupted = false; }
      if (code !== "ENOENT") problems.push(`journal read failed: ${code ?? "unknown"}`);
    }
    finally { if (fd !== undefined) closeSync(fd); }
    // Native --resume restores an idle TUI without a durable session.resume event. Only an
    // explicitly bound resume whose last historical parent iteration finished without tools may
    // bootstrap idle; old human prompts are never replayed or captured.
    if (!bootstrapped && ctx.resumed_provider_session_id === expected && identified && reachedEnd && !droppingLine && pending === "" && historyIdle && observations.length === 0) {
      observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: "copilot:journal:resume_idle", observed_at: ctx.spawned_at, received_at: now, state: "waiting_input", provider_state: "resume:idle", detail: { provider_session_id: expected } }, policy));
      identity = expected;
    }
    if (observations.length > 0) bootstrapped = true;
    return { observations, identity, problems, prompts };
  } };
}

export function copilotTranscriptSource(entry: ManifestEntry): TranscriptSource {
  return {
    watchDir(ctx) { const id = ctx.provider_session_id ?? copilotSessionIdFor(ctx.binding.session_id, ctx.binding.runtime_epoch); return COPILOT_SESSION_ID.test(id) ? join(ctx.provider_home, "session-state", id) : null; },
    locate(ctx) { const id = ctx.provider_session_id ?? copilotSessionIdFor(ctx.binding.session_id, ctx.binding.runtime_epoch); const path = copilotTranscriptPath(ctx.provider_home, id); return path ? { ok: true, path, provider_session_id: id } : { ok: false, reason: "no exact Copilot conversation UUID" }; },
    open(path, ctx) { return createCopilotTranscriptReader(path, ctx, entry); },
  };
}
