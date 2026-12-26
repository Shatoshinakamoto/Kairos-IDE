// Exact native Gemini CLI chat transcript (KAI-218). Status metadata and the user's typed input travel
// separately; loaded context, synthetic user turns, model content and tool I/O never become observations.
//
// Gemini 0.73 keeps one JSONL file per conversation at
// `<home>/tmp/<project slug>/chats/session-<UTC minute>-<first 8 of the UUID>.jsonl`. The slug comes from
// `<home>/projects.json` (keyed by the resolved working directory) and `tmp/<slug>/.project_root` names its
// owner. The first line is `{sessionId, projectHash, startTime, lastUpdated, kind}`; each later line is a
// message `{id, timestamp, type, content, ...}` (re-appended under the same id as it changes) or a metadata
// record (`$set`, `$patch`, `$rewindTo`). Synthetic user turns (directory context, compression summaries)
// look like typed ones, so a user record counts only once `tmp/<slug>/logs.json`, Gemini's log of the
// human's own input, holds the same text for this conversation.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { makeObservation, type Observation } from "@kairos/domain";
import type { TranscriptContext, TranscriptPrompt, TranscriptReader, TranscriptSource } from "./adapter.js";
import { geminiSessionIdFor } from "./gemini.js";
import { gatedValue, statusPolicyFor, type ManifestEntry } from "./manifest.js";

export const GEMINI_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MESSAGE_TYPES = new Set(["user", "gemini", "info", "warning", "error"]);
/** How long an unconfirmed user record waits for its logs.json line, and how many may wait. */
const CONFIRM_WINDOW_MS = 30_000;
const MAX_CANDIDATES = 32;
const object = (v: unknown): Record<string, unknown> | null => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const chatName = (id: string) => new RegExp(`^session-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-${id.slice(0, 8).replace(/[^0-9a-fA-F]/g, "")}\\.jsonl$`);

/** A regular file's text, or null. Nonblocking and no-follow, so a planted FIFO or link never stalls or redirects the read. */
function readBounded(path: string, max: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > max) return null;
    const data = Buffer.alloc(stat.size);
    let read = 0;
    while (read < data.length) { const n = readSync(fd, data, read, data.length - read, read); if (n === 0) break; read += n; }
    return data.subarray(0, read).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parse(text: string | null): unknown {
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * The project roots Gemini may have keyed `cwd` under: the path itself and its realpath. On Windows Gemini writes
 * the key of its project list, and `.project_root`, in lower case; its hash keeps the path as it was. So both
 * spellings count there: they name the same folder.
 */
function rootsFor(cwd: string): string[] {
  let real: string | null = null;
  try { real = realpathSync(cwd); } catch { /* gone */ }
  const roots = [cwd, ...(real ? [real] : [])];
  return [...new Set(process.platform === "win32" ? [...roots, ...roots.map((r) => r.toLowerCase())] : roots)];
}

/** The `tmp/<slug>` folder Gemini registered for `cwd`, with the root it is keyed under, or null. Read-only. */
export function geminiProject(home: string, cwd: string): { slug: string; root: string } | null {
  const projects = object(object(parse(readBounded(join(home, "projects.json"), 1 << 20)))?.["projects"]);
  if (!projects) return null;
  for (const root of rootsFor(cwd)) {
    const slug = projects[root];
    if (typeof slug !== "string" || !SLUG.test(slug) || slug.length > 255) continue;
    if (readBounded(join(home, "tmp", slug, ".project_root"), 4096)?.trim() === root) return { slug, root };
  }
  return null;
}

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
  throw Object.assign(new Error("no complete bounded transcript header"), { code: "E_JOURNAL_HEADER" });
}

/** A regular file's bounded first line (no-follow, nonblocking), or "" when it has none. */
function firstLine(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    return stat.isFile() ? headerPrefix(fd, stat.size).toString("utf8") : "";
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Whether a header line names `id` as a main conversation of one of `roots`. */
function headerMatches(line: string, id: string, roots: readonly string[]): boolean {
  const header = object(parse(line));
  return header !== null && header["sessionId"] === id && header["kind"] === "main" && typeof header["projectHash"] === "string" && roots.some((r) => sha256(r) === header["projectHash"]);
}

/** The conversation's transcript, once Gemini has written its first record, or null. Read-only. */
export function geminiTranscriptPath(home: string, cwd: string, id: string): string | null {
  if (!GEMINI_SESSION_ID.test(id)) return null;
  const project = geminiProject(home, cwd);
  if (project === null) return null;
  const chats = join(home, "tmp", project.slug, "chats");
  let names: string[];
  try { names = readdirSync(chats); } catch { return null; }
  const pattern = chatName(id);
  for (const name of names.filter((n) => pattern.test(n)).sort().slice(0, 16)) {
    const path = join(chats, name);
    // Windows: the list's key and the hash can hold different spellings of this one folder (rootsFor).
    if (headerMatches(firstLine(path), id, process.platform === "win32" ? rootsFor(cwd) : [project.root])) return path;
  }
  return null;
}

/** A durable resume argv proves the exact recorded target; fresh launches never inherit it. */
export function geminiResumedSessionId(argv: unknown, recorded: string | null): string | null {
  if (!recorded || !GEMINI_SESSION_ID.test(recorded) || !Array.isArray(argv) || argv.some(a => typeof a !== "string")) return null;
  const at = argv.indexOf("-r");
  return at > 0 && argv[at + 1] === recorded && argv.lastIndexOf("-r") === at && !argv.includes("--resume") && !argv.includes("--session-id") ? recorded : null;
}

/** The text a user record shows, when every part is text (never a tool result or an attachment). */
function userText(record: Record<string, unknown>): string | null {
  const shown = record["displayContent"] ?? record["content"];
  if (typeof shown === "string") return shown;
  if (!Array.isArray(shown) || shown.length === 0) return null;
  const parts = shown.map((p) => object(p));
  if (parts.some((p) => p === null || typeof p["text"] !== "string" || Object.keys(p).some((k) => k !== "text"))) return null;
  return parts.map((p) => p!["text"] as string).join("");
}

interface Candidate { id: string; at: number; text: string }
interface LogLine { key: string; message: string; at: number }

/**
 * One chat record's status kind: "user" for a human prompt, a GEMINI_WAIT_REASONS key for a model,
 * cancel, or error record, or null when the record says nothing about the turn.
 */
/** The start of the user-role record Gemini 0.73 writes when folders join the workspace (getDirectoryContextString). */
const GEMINI_DIRECTORY_CONTEXT = "- **Workspace Directories:**\n";

export function classifyGeminiRecord(r: Record<string, unknown>): string | null {
  const id = r["id"]; const type = r["type"];
  if (typeof id !== "string" || id.length > 128 || typeof type !== "string" || !MESSAGE_TYPES.has(type) || typeof r["timestamp"] !== "string") return null;
  if (type === "user") {
    // The fixed-id environment context, tool results and the folder list Gemini adds when a folder
    // joins the workspace (addDirectoryContext, evidence G15) are never the human's.
    const text = GEMINI_SESSION_ID.test(id) ? userText(r) : null;
    return text === null || text.trim() === "" || text.startsWith(GEMINI_DIRECTORY_CONTEXT) ? null : "user";
  }
  if (type === "gemini") {
    const calls = Array.isArray(r["toolCalls"]) ? r["toolCalls"].map(object).filter((c): c is Record<string, unknown> => c !== null) : [];
    if (calls.length > 0) return calls.some((c) => c["status"] === "cancelled") ? "gemini.tool_calls.cancelled" : "gemini.tool_calls";
    return typeof r["content"] === "string" && r["content"].trim() !== "" ? "gemini" : null;
  }
  if (type === "info" && r["content"] === "Request cancelled.") return "info.cancelled";
  return type === "error" ? "error" : null;
}

export function createGeminiTranscriptReader(path: string, ctx: TranscriptContext, entry: ManifestEntry): TranscriptReader {
  const expected = ctx.provider_session_id ?? geminiSessionIdFor(ctx.binding.session_id, ctx.binding.runtime_epoch);
  const roots = rootsFor(ctx.cwd);
  const name = chatName(expected);
  let offset = 0; let pending = ""; let decoder = new StringDecoder("utf8"); let droppingLine = false;
  let fileIdentity: string | null = null;
  let prefix: Buffer | null = null;
  let lastPromptAt = -Infinity;
  const lastPromptIds = new Set<string>();
  let identified = false; let historyIdle = false; let bootstrapped = false;
  /** The newest status this reader reported; a late-confirmed prompt never reports running behind it. */
  let lastStatusAt = -Infinity;
  const seen = new Set<string>();
  let candidates: Candidate[] = [];
  const consumed = new Set<string>();
  const policy = statusPolicyFor(entry);
  const map = gatedValue(entry.status_sources.find(s => s.kind === "transcript")?.maps_to_runtime_states) ?? {};
  const reset = () => { offset = 0; pending = ""; decoder = new StringDecoder("utf8"); droppingLine = false; identified = false; historyIdle = false; };
  return { poll(now) {
    const observations: Observation[] = []; const prompts: TranscriptPrompt[] = []; const problems: string[] = [];
    let identity: string | null = null; let reachedEnd = false; let fd: number | undefined;
    let logs: LogLine[] | null | undefined;
    let logsPath: string | null = null;
    const emit = (key: string, channel: string, at: number, eventId: string) => {
      const state = map[key] ?? null;
      if (state === null) return;
      const observed_at = Math.min(at, now);
      observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: `gemini:chat:${channel}`, observed_at, received_at: now, state, provider_state: key,
        ends: state === "waiting_input" ? "turn" : null, detail: { provider_session_id: expected, event_id: eventId } }, policy));
      lastStatusAt = Math.max(lastStatusAt, observed_at);
    };
    // Gemini's own record of what the human typed in this conversation (logs.json), read once per poll.
    const humanLines = (): LogLine[] => {
      if (logs !== undefined) return logs ?? [];
      logs = null;
      if (logsPath === null) return [];
      const raw = parse(readBounded(logsPath, 4 << 20));
      if (!Array.isArray(raw)) { if (problems.length < 5) problems.push("logs.json unreadable"); return []; }
      logs = [];
      for (const item of raw) {
        const l = object(item);
        if (!l || l["sessionId"] !== expected || l["type"] !== "user" || typeof l["message"] !== "string" || typeof l["messageId"] !== "number" || typeof l["timestamp"] !== "string") continue;
        const at = Date.parse(l["timestamp"]);
        if (Number.isFinite(at)) logs.push({ key: `${expected}:${l["messageId"]}`, message: l["message"].trim(), at });
      }
      return logs;
    };
    const confirm = (c: Candidate): boolean => {
      const text = c.text.trim();
      const line = humanLines().find((l) => !consumed.has(l.key) && l.message === text && l.at >= ctx.spawned_at - 5_000 && l.at <= c.at + CONFIRM_WINDOW_MS);
      if (line === undefined) return false;
      consumed.add(line.key);
      if (consumed.size > 20_000) consumed.delete(consumed.values().next().value!);
      // Running is news only if nothing newer was reported; the prompt itself is captured either way.
      if (c.at >= lastStatusAt) emit("user", "user", c.at, c.id);
      // A rewritten file can hold copies beyond the bounded id cache; keep a monotonic watermark too.
      if (c.at < lastPromptAt || c.at === lastPromptAt && lastPromptIds.has(c.id)) return true;
      if (c.at > lastPromptAt) { lastPromptAt = c.at; lastPromptIds.clear(); }
      if (lastPromptIds.size >= 20_000) return true;
      lastPromptIds.add(c.id);
      const whole = c.text.toWellFormed(); const encoded = Buffer.from(whole); const capped = encoded.subarray(0, 60 * 1024);
      prompts.push({ provider_session_id: expected, event_id: c.id, observed_at: Math.min(c.at, now), text: new StringDecoder("utf8").write(capped), truncated: capped.length < encoded.length });
      return true;
    };
    try {
      const home = realpathSync(ctx.provider_home);
      const real = realpathSync(path);
      const parts = relative(join(home, "tmp"), real).split(sep);
      if (parts.length !== 3 || !SLUG.test(parts[0]!) || parts[1] !== "chats" || !name.test(parts[2]!) || !lstatSync(path).isFile()) throw Object.assign(new Error("unconfined transcript"), { code: "E_JOURNAL_PATH" });
      logsPath = join(dirname(dirname(real)), "logs.json");
      // NONBLOCK avoids hanging on a planted FIFO; NOFOLLOW and the descriptor checks fence
      // symlink/replacement races. A relocated provider home itself is resolved once above.
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd); const named = lstatSync(path);
      if (!stat.isFile() || stat.dev !== named.dev || stat.ino !== named.ino || realpathSync(path) !== real) throw Object.assign(new Error("transcript replaced while opening"), { code: "E_JOURNAL_PATH" });
      const size = stat.size; const identityNow = `${stat.dev}:${stat.ino}`;
      const currentPrefix = headerPrefix(fd, size);
      if (!headerMatches(currentPrefix.toString("utf8"), expected, roots)) { identified = false; throw Object.assign(new Error("foreign transcript header"), { code: "E_JOURNAL_IDENTITY" }); }
      // Gemini rewrites the whole file (temp file and rename) when it cannot append; ids and the
      // prompt watermark keep a re-read from reporting anything twice.
      if (size < offset || fileIdentity !== null && fileIdentity !== identityNow || prefix !== null && !prefix.equals(currentPrefix)) reset();
      if (offset === 0) offset = currentPrefix.length;
      identified = true;
      fileIdentity = identityNow;
      prefix = currentPrefix;
      const nmax = Math.min(size - offset, 8 << 20);
      const bytes = Buffer.alloc(Math.max(nmax, 0)); const n = nmax > 0 ? readSync(fd, bytes, 0, nmax, offset) : 0; offset += n; reachedEnd = offset === size;
      if (!headerPrefix(fd, fstatSync(fd).size).equals(currentPrefix)) { identified = false; throw Object.assign(new Error("transcript header changed while reading"), { code: "E_JOURNAL_IDENTITY" }); }
      // Earlier polls' user records whose logs.json line had not been written yet.
      if (candidates.length > 0) candidates = candidates.filter((c) => !confirm(c) && c.at > now - CONFIRM_WINDOW_MS);
      let chunk = decoder.write(bytes.subarray(0, n));
      if (droppingLine) { const end = chunk.indexOf("\n"); chunk = end < 0 ? "" : chunk.slice(end + 1); if (end >= 0) droppingLine = false; }
      const lines = (pending + chunk).split("\n"); pending = lines.pop() ?? "";
      if (pending.length > (1 << 20)) { pending = ""; droppingLine = true; problems.push("oversize transcript line"); }
      const records: Record<string, unknown>[] = [];
      for (const line of lines) {
        if (line.trim() === "") continue;
        if (line.length > (1 << 20)) { if (problems.length < 5) problems.push("oversize transcript line"); continue; }
        const r = object(parse(line));
        if (r === null) { if (problems.length < 5) problems.push("malformed transcript JSON"); continue; }
        if (typeof r["id"] !== "string" || r["id"].length > 128 || typeof r["type"] !== "string" || !MESSAGE_TYPES.has(r["type"]) || typeof r["timestamp"] !== "string") continue;
        records.push(r);
      }
      // A message is re-appended as it changes (text, then its tool calls, then their results): one
      // batch reports only each message's newest copy, so text before its tool calls never ends a turn.
      const last = new Map<string, number>();
      records.forEach((r, i) => last.set(r["id"] as string, i));
      for (const [i, r] of records.entries()) {
        if (last.get(r["id"] as string) !== i) continue;
        const kind = classifyGeminiRecord(r);
        if (kind === null) continue;
        const id = r["id"] as string; const type = r["type"] as string;
        const calls = Array.isArray(r["toolCalls"]) ? r["toolCalls"].map(object).filter((c): c is Record<string, unknown> => c !== null) : [];
        let at = Date.parse(r["timestamp"] as string);
        for (const c of calls) { const t = typeof c["timestamp"] === "string" ? Date.parse(c["timestamp"]) : NaN; if (Number.isFinite(t) && t > at) at = t; }
        if (!Number.isFinite(at) || at > now + 5_000) continue;
        const key = kind === "user" ? null : kind;
        const text = kind === "user" ? userText(r) : null;
        historyIdle = key !== null && map[key] === "waiting_input";
        if (at < ctx.spawned_at) continue;
        const signature = `${id}:${key ?? "user"}:${calls.map((c) => String(c["status"])).join(",")}`;
        if (seen.has(signature)) continue;
        seen.add(signature);
        if (seen.size > 20_000) seen.delete(seen.values().next().value!);
        identity = expected;
        if (key !== null) { emit(key, type, at, id); continue; }
        const candidate = { id, at, text: text! };
        if (!confirm(candidate)) { candidates.push(candidate); if (candidates.length > MAX_CANDIDATES) candidates.shift(); }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "E_JOURNAL_IDENTITY") { reset(); prefix = null; }
      if (code !== "ENOENT") problems.push(`transcript read failed: ${code ?? "unknown"}`);
    }
    finally { if (fd !== undefined) closeSync(fd); }
    // Native -r restores an idle TUI without writing a record. Only an explicitly bound resume whose
    // last historical turn ended may bootstrap idle; old human prompts are never replayed or captured.
    if (!bootstrapped && ctx.resumed_provider_session_id === expected && identified && reachedEnd && !droppingLine && pending === "" && historyIdle && observations.length === 0) {
      observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: "gemini:chat:resume_idle", observed_at: ctx.spawned_at, received_at: now, state: "waiting_input", provider_state: "resume:idle", detail: { provider_session_id: expected } }, policy));
      identity = expected;
    }
    if (observations.length > 0) bootstrapped = true;
    return { observations, identity, problems, prompts };
  } };
}

export function geminiTranscriptSource(entry: ManifestEntry): TranscriptSource {
  const idFor = (ctx: TranscriptContext) => ctx.provider_session_id ?? geminiSessionIdFor(ctx.binding.session_id, ctx.binding.runtime_epoch);
  return {
    // The chats folder once Gemini has registered the worktree; until then its home, where projects.json appears.
    watchDir(ctx) { const project = geminiProject(ctx.provider_home, ctx.cwd); return project === null ? ctx.provider_home : join(ctx.provider_home, "tmp", project.slug, "chats"); },
    locate(ctx) {
      const id = idFor(ctx);
      const path = geminiTranscriptPath(ctx.provider_home, ctx.cwd, id);
      return path ? { ok: true, path, provider_session_id: id } : { ok: false, reason: "no Gemini transcript for this conversation yet" };
    },
    open(path, ctx) { return createGeminiTranscriptReader(path, ctx, entry); },
  };
}
