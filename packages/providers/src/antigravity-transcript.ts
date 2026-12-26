// Exact native Antigravity CLI transcript (KAI-218). Status metadata and the user's typed input travel
// separately; system messages, model content and tool I/O never become observations.
//
// agy 1.5 keeps `<home>/brain/<conversation id>/.system_generated/logs/transcript.jsonl`, one line per
// finished step: `{step_index, source, type, status, created_at, content?, tool_calls?, ...tokens}`.
// `created_at` is when the step started, in whole seconds. A prompt is `USER_INPUT` from
// `USER_EXPLICIT`, wrapped in `<USER_REQUEST>`; a model step is `PLANNER_RESPONSE`; every tool call,
// an answered, skipped or cancelled one too, gets a `GENERIC` result. A turn cancelled or failed while
// the model is answering may leave no line at all, which the status line covers.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, readSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { makeObservation, openReadNoFollowSync, type Observation } from "@kairos/domain";
import type { TranscriptContext, TranscriptPrompt, TranscriptReader, TranscriptSource } from "./adapter.js";
import { gatedValue, statusPolicyFor, type ManifestEntry } from "./manifest.js";

export const ANTIGRAVITY_CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_LINE = 1 << 20;
/** An open question is repeated this often, so a status line report of the same tool never hides it for long. */
const QUESTION_REPEAT_MS = 30_000;
const object = (v: unknown): Record<string, unknown> | null => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;

/** Where agy writes the conversation, whether or not it exists yet; null for anything but a UUID. */
export const antigravityTranscriptPath = (home: string, id: string): string | null =>
  ANTIGRAVITY_CONVERSATION_ID.test(id) ? join(home, "brain", id, ".system_generated", "logs", "transcript.jsonl") : null;

/** A durable resume argv proves the exact recorded target; fresh launches never inherit it. */
export function antigravityResumedSessionId(argv: unknown, recorded: string | null): string | null {
  if (!recorded || !ANTIGRAVITY_CONVERSATION_ID.test(recorded) || !Array.isArray(argv)) return null;
  return argv[1] === "--conversation" && argv[2] === recorded ? recorded : null;
}

export type AntigravityRecordKind = "user" | "tool_calls" | "ask_question" | "tool_result" | "cancelled" | "reply";

/** What one transcript line says about the turn, or null when it says nothing. */
export function classifyAntigravityRecord(r: Record<string, unknown>): AntigravityRecordKind | null {
  if (r["type"] === "USER_INPUT") return r["source"] === "USER_EXPLICIT" ? "user" : null;
  if (r["source"] !== "MODEL") return null;
  if (r["type"] === "GENERIC") return r["status"] === "CANCELED" ? "cancelled" : "tool_result";
  if (r["type"] !== "PLANNER_RESPONSE") return null;
  const calls = Array.isArray(r["tool_calls"]) ? r["tool_calls"].map(object) : [];
  if (calls.length > 0) return calls.some((c) => c?.["name"] === "ask_question") ? "ask_question" : "tool_calls";
  return typeof r["content"] === "string" && r["content"].trim() !== "" ? "reply" : null;
}

/**
 * The step that will hold the open question's answer after record `r`, or null when none is open. agy
 * writes one result per tool call, in call order, right after the step that made them, so another
 * call's result never answers the question (KAI-218 evidence B14).
 */
export function antigravityOpenQuestion(open: number | null, r: Record<string, unknown>, kind: AntigravityRecordKind): number | null {
  const step = Number(r["step_index"]);
  if (kind === "ask_question") return step + 1 + (r["tool_calls"] as unknown[]).findIndex((c) => object(c)?.["name"] === "ask_question");
  if (open === null || (kind !== "tool_result" && kind !== "cancelled")) return null;
  return step >= open ? null : open;
}

/**
 * Whether the question answered at step `open` is on screen once step `step` is written. agy runs a
 * step's calls in order, so until the results before it are in, an earlier call is still running or
 * waiting for approval.
 */
export const antigravityQuestionShown = (open: number, step: number): boolean => step >= open - 1;

/** The text the user typed, without agy's wrapper and metadata, or null when the wrapper is missing. */
export function antigravityUserText(content: unknown): { text: string; whole: boolean } | null {
  const open = "<USER_REQUEST>\n";
  if (typeof content !== "string" || !content.startsWith(open)) return null;
  const end = content.lastIndexOf("\n</USER_REQUEST>");
  return { text: content.slice(open.length, end < 0 ? undefined : Math.max(end, open.length)), whole: end >= 0 };
}

function eventId(conversation: string, step: number, at: string): string {
  const h = createHash("sha256").update(`kairos:antigravity:${conversation}:${step}:${at}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function createAntigravityTranscriptReader(path: string, ctx: TranscriptContext, entry: ManifestEntry): TranscriptReader {
  const expected = ctx.provider_session_id ?? "";
  let offset = 0; let pending = ""; let decoder = new StringDecoder("utf8"); let dropping = false;
  let file: string | null = null;
  let historyIdle = false; let bootstrapped = false;
  /** The open question, the step that will answer it, and when this reader last reported it. */
  let question: string | null = null; let answerStep: number | null = null; let questionAt = -Infinity;
  /** False while a call before the question, in the same step, has no result yet. */
  let shown = false;
  /** Whether the whole file was read once, and the newest record of that read when it closed a question. */
  let readOnce = false; let closed: { kind: AntigravityRecordKind; id: string } | null = null;
  const started = ctx.started_at ?? ctx.spawned_at;
  /** After a coordinator restart, records up to `spawned_at` were already read; their prompts are stored. */
  const adopted = ctx.started_at !== undefined;
  /** Steps come in order, so none is reported earlier than the one before it: their times are whole seconds. */
  let floor = adopted ? ctx.spawned_at : -Infinity;
  const seen = new Set<string>();
  const policy = statusPolicyFor(entry);
  const map = gatedValue(entry.status_sources.find((s) => s.kind === "transcript")?.maps_to_runtime_states) ?? {};
  const reset = () => { offset = 0; pending = ""; decoder = new StringDecoder("utf8"); dropping = false; historyIdle = false; question = null; answerStep = null; shown = false; closed = null; readOnce = false; };
  return { poll(now) {
    const observations: Observation[] = []; const prompts: TranscriptPrompt[] = []; const problems: string[] = [];
    const problem = (text: string) => { if (problems.length < 5) problems.push(text); };
    let identity: string | null = null; let caughtUp = false; let fd: number | undefined;
    const emit = (key: string, at: number, id: string) => {
      const state = map[key] ?? null;
      floor = Math.min(Math.max(at, floor), now);
      if (state !== null) observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: `antigravity:transcript:${key}`, observed_at: floor, received_at: now, state, provider_state: key,
        ends: state === "waiting_input" ? "turn" : null, detail: { provider_session_id: expected, event_id: id } }, policy));
    };
    try {
      const confined = antigravityTranscriptPath(realpathSync(ctx.provider_home), expected);
      if (confined === null || realpathSync(path) !== confined) throw Object.assign(new Error("unconfined transcript"), { code: "E_JOURNAL_PATH" });
      // NONBLOCK avoids hanging on a planted FIFO; NOFOLLOW and the descriptor check fence replacement races.
      fd = openReadNoFollowSync(path);
      const stat = fstatSync(fd); const named = lstatSync(path);
      if (!stat.isFile() || stat.dev !== named.dev || stat.ino !== named.ino) throw Object.assign(new Error("transcript replaced while opening"), { code: "E_JOURNAL_PATH" });
      const current = `${stat.dev}:${stat.ino}`;
      if (stat.size < offset || file !== null && file !== current) reset();
      file = current;
      const bytes = Buffer.alloc(Math.min(stat.size - offset, 8 << 20));
      const n = bytes.length > 0 ? readSync(fd, bytes, 0, bytes.length, offset) : 0;
      offset += n; caughtUp = offset === stat.size;
      let chunk = decoder.write(bytes.subarray(0, n));
      if (dropping) { const end = chunk.indexOf("\n"); chunk = end < 0 ? "" : chunk.slice(end + 1); if (end >= 0) dropping = false; }
      const lines = (pending + chunk).split("\n"); pending = lines.pop() ?? "";
      if (pending.length > MAX_LINE) { pending = ""; dropping = true; problem("oversize transcript line"); }
      for (const line of lines) {
        if (line.trim() === "") continue;
        if (line.length > MAX_LINE) { problem("oversize transcript line"); continue; }
        let r: Record<string, unknown> | null = null;
        try { r = object(JSON.parse(line)); } catch { /* Reported below. */ }
        if (r === null) { problem("malformed transcript JSON"); continue; }
        const kind = classifyAntigravityRecord(r);
        const step = r["step_index"]; const created = r["created_at"];
        if (kind === null || !Number.isSafeInteger(step) || typeof created !== "string") continue;
        const at = Date.parse(created);
        if (!Number.isFinite(at) || at > now + 5_000) continue;
        const id = eventId(expected, step as number, created);
        const wasOpen = question !== null;
        answerStep = antigravityOpenQuestion(answerStep, r, kind);
        // Asked by this runtime, it is still on screen; asked before a resume, it is gone.
        if (kind === "ask_question") question = at + 999 >= started ? id : null;
        else if (answerStep === null) question = null;
        shown = answerStep !== null && antigravityQuestionShown(answerStep, step as number);
        const answered = wasOpen && question === null;
        closed = answered && !readOnce ? { kind, id } : null;
        historyIdle = map[kind] === "waiting_input" && answerStep === null;
        // Whole seconds: a step in the same second as the spawn belongs to this runtime.
        // An answer carries its call's time, which can be older than a resume point: new lines still count.
        if (at + 999 < ctx.spawned_at && !(answered && readOnce) || seen.has(`${id}:${kind}`)) continue;
        seen.add(`${id}:${kind}`);
        if (seen.size > 20_000) seen.delete(seen.values().next().value!);
        identity = expected;
        closed = null; // Reported here, or not a question's end.
        if (question !== null) {
          // Once shown it is reported below; until then the step is a running tool call like any other.
          if (!shown) emit(kind === "ask_question" ? "tool_calls" : kind, at, id);
          continue;
        }
        // A result carries its call's start time; after a question it is news now, not then.
        emit(kind, answered ? now : at, id);
        const typed = kind === "user" ? antigravityUserText(r["content"]) : null;
        if (typed === null || typed.text.trim() === "" || (adopted && at < ctx.spawned_at)) continue;
        const encoded = Buffer.from(typed.text.toWellFormed()); const capped = encoded.subarray(0, 60 * 1024);
        prompts.push({ provider_session_id: expected, event_id: id, observed_at: Math.min(at, now), text: new StringDecoder("utf8").write(capped), truncated: !typed.whole || capped.length < encoded.length });
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") problem(`transcript read failed: ${code ?? "unknown"}`);
    } finally { if (fd !== undefined) closeSync(fd); }
    // The status line shows an open question as a running tool, so this report carries the time it was
    // seen, not asked: the newest of the two wins (reports_interrupt false in the manifest).
    if (question === null || !shown) questionAt = -Infinity;
    else if (caughtUp && pending === "" && now - questionAt >= QUESTION_REPEAT_MS) { emit("ask_question", now, question); questionAt = now; identity = expected; }
    if (!readOnce && caughtUp && pending === "" && !dropping) {
      readOnce = true;
      // The question was closed while no coordinator ran. Timed at the resume point, this replaces the
      // held question and nothing reported after it, so a later restart may safely repeat it.
      if (adopted && closed !== null) { emit(closed.kind, ctx.spawned_at, closed.id); identity = expected; }
      closed = null;
    }
    // A resume restores an idle TUI without writing a line. Only an explicitly bound resume whose last
    // turn ended may report it; old prompts are never replayed or captured.
    if (!bootstrapped && ctx.resumed_provider_session_id === expected && caughtUp && !dropping && pending === "" && historyIdle && observations.length === 0) {
      observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: "antigravity:transcript:resume_idle", observed_at: Math.min(ctx.spawned_at, now), received_at: now, state: "waiting_input", provider_state: "resume:idle", detail: { provider_session_id: expected } }, policy));
      identity = expected;
    }
    if (observations.length > 0) bootstrapped = true;
    return { observations, identity, problems, prompts };
  } };
}

export function antigravityTranscriptSource(entry: ManifestEntry): TranscriptSource {
  const pathFor = (ctx: TranscriptContext) => ctx.provider_session_id === null ? null : antigravityTranscriptPath(ctx.provider_home, ctx.provider_session_id);
  return {
    // No flag assigns a new conversation's id: the first status line report names it.
    watchDir(ctx) { const path = pathFor(ctx); return path === null ? null : dirname(path); },
    locate(ctx) {
      const path = pathFor(ctx);
      return path !== null && existsSync(path) ? { ok: true, path, provider_session_id: ctx.provider_session_id } : { ok: false, reason: "no Antigravity transcript for this conversation yet" };
    },
    open(path, ctx) { return createAntigravityTranscriptReader(path, ctx, entry); },
  };
}
