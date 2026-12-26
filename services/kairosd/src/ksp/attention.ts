// The State group's attention.list (M20 section 4, P-7; outline 1.9). Host-scoped records have
// no task or agent, so task.get and agent.get never return them; a client recovering by
// snapshot reads them here (M4 section 7.5). Phase 1 accepts only scope "host" with open true;
// anything else is E_INVALID_ARGUMENT, not E_SCHEMA (state.schema.json).
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { replaceFile, NOTICE_FILE_MAX_BYTES, type AttentionCursor, type AttentionRecord, type CapturedStatusInputs } from "@kairos/domain";
import { SENT_LIMITS, kspError } from "@kairos/ksp/ksp";
import { KspFailure, failWith, type HandlerRegistry } from "./handlers.js";
import { receipted, type ReceiptedStorage } from "./receipted.js";
import { decodeCursor, encodeCursor, type StorageCodeMap } from "./identity.js";
import { offerStatus, type CommittedStatusObserver } from "./status-source.js";

/**
 * Invoke only after an internal status/completion storage command has committed. Keep its
 * optional capture off every public response, even when no analytics observer is installed.
 */
export function statusCommitResult<T extends object>(result: T & { status_capture?: CapturedStatusInputs | null; status_capture_failed?: boolean }, observer?: CommittedStatusObserver, dropped?: () => void): Omit<T, "status_capture" | "status_capture_failed"> {
  const { status_capture, status_capture_failed, ...body } = result;
  if (status_capture_failed) { try { dropped?.(); } catch { /* Optional diagnostic. */ } }
  if (status_capture != null && observer !== undefined) offerStatus((capture: CapturedStatusInputs) => observer.committed(capture), status_capture, dropped);
  return body;
}

export interface AttentionSource {
  /** Open host-scoped records strictly after `after`, ordered by raised_at then attention_id, at most `limit`. */
  hostOpen(after: AttentionCursor | null, limit: number): Promise<AttentionRecord[]>;
  /** M20 section 4 `attention.set` op acknowledge: the domain handler's receipted transaction. */
  acknowledge(body: Record<string, unknown>, role: string): Promise<object>;
  /** KAI-156 `attention.notify` (`kairos notify`): `agent` is the sender's report-token binding, if any. */
  notify(body: Record<string, unknown>, role: string, agent: { agent_id: string; session_id: string } | null): Promise<object>;
  /** KAI-231 `attention.notice_view`: marks open task notices viewed when the user clicks the task or file. */
  noticeView(body: Record<string, unknown>, role: string): Promise<object>;
  /** KAI-156 `attention.notice_file`: the stored copy of a notice's attached file. */
  noticeFile(attentionId: string): Promise<object>;
}

/** The part of @kairos/storage's Storage this source uses (writes go through `command` with a receipt). */
export interface AttentionStorage extends ReceiptedStorage {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

type NoticeFileIn = { name: string; source_path: string; text: string };
type StoredNoticeFile = { name: string; path: string; bytes: number; sha256: string; source_path: string };
const NOTICE_NAME = /^[^/\\\0]+\.md$/i;
const COMMAND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const TASK_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));

/** `<support>/tasks/<KEY>`, refusing a symlinked `tasks` or task folder (M6 section 4.3 step 2); created when missing. */
async function taskFolder(support: string, key: string): Promise<string> {
  if (!TASK_KEY.test(key)) return failWith(kspError("E_NOT_FOUND", "the task's key is not a safe folder name", { reason: "root_missing" }));
  for (const dir of [join(support, "tasks"), join(support, "tasks", key)]) {
    try {
      if ((await lstat(dir)).isSymbolicLink()) return failWith(kspError("E_PATH_SYMLINK", `the context folder ${dir.slice(support.length + 1)} is a symlink`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
  }
  return join(support, "tasks", key);
}

/**
 * KAI-156: the notice's file, copied to `tasks/<KEY>/notices/<command_id>/<name>`. The CLI read the
 * caller's file and sent its text, so kairosd never opens a caller's path (it may lack the
 * caller's folder access, and an agent's sandbox stays its own). A retry rewrites the same bytes.
 */
async function storeNoticeFile(support: string, key: string, commandId: string, file: NoticeFileIn): Promise<StoredNoticeFile> {
  const bytes = Buffer.from(file.text, "utf8");
  if (bytes.length > NOTICE_FILE_MAX_BYTES) return invalid(`the file is ${bytes.length} bytes; a notice attaches at most ${NOTICE_FILE_MAX_BYTES}`, { field: "file.text" });
  const dir = join(await taskFolder(support, key), "notices", commandId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, file.name);
  const temp = join(dir, `.${file.name}.${process.pid}.tmp`);
  await writeFile(temp, bytes, { mode: 0o600 });
  await replaceFile(temp, target);
  return { name: file.name, path: `notices/${commandId}/${file.name}`, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), source_path: file.source_path };
}

function noticeFileIn(raw: unknown): NoticeFileIn | null {
  if (raw === undefined || raw === null) return null;
  const f = raw as Record<string, unknown>;
  const name = f["name"];
  if (typeof name !== "string" || name.length > 120 || !NOTICE_NAME.test(name) || name.startsWith(".")) return invalid("file.name must be a .md file name", { field: "file.name" });
  if (typeof f["source_path"] !== "string" || !isAbsolute(f["source_path"] as string)) return invalid("file.source_path must be an absolute path", { field: "file.source_path" });
  if (typeof f["text"] !== "string") return invalid("file.text must be the file's text", { field: "file.text" });
  return { name, source_path: f["source_path"] as string, text: f["text"] as string };
}

/** What a notice's agent- or user-written text passes before it is stored and sent (M20 section 3.5). */
export type NoticeRedactor = (text: string) => string;

/**
 * Reads M5 through the storage reader; a storage error answers with its mapped KSP code (M5 section 5.3).
 * KAI-155: `redact` (M7's redactSecrets in kairosd) runs over a notice's title and body before they are
 * stored, because email and iMessage carry them off the Mac. The input hash keeps the sent text, so a
 * retry still replays its receipt.
 */
export function storageAttentionSource(storage: AttentionStorage, codes: StorageCodeMap, support: string | null = null, redact: NoticeRedactor = (text) => text): AttentionSource {
  const taskKey = async (taskId: string): Promise<string> => {
    const task = await storage.query<{ key?: unknown } | null>("task.get", { task_id: taskId });
    if (task === null) return failWith(kspError("E_NOT_FOUND", "no task with that task_id", { task_id: taskId }));
    if (typeof task.key !== "string") return failWith(kspError("E_NOT_FOUND", "the task has no key", { task_id: taskId }));
    return task.key;
  };
  return {
    async hostOpen(after, limit) {
      try {
        return await storage.query<AttentionRecord[]>("attention.list", { scope: "host", open: true, after, limit });
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        const ksp = typeof code === "string" ? codes[code]?.ksp : undefined;
        if (ksp !== undefined) return failWith(kspError(ksp, `storage: ${(error as Error).message}`));
        throw error;
      }
    },
    async acknowledge(body, role) {
      const { result, receipt } = await receipted<Record<string, unknown>>(storage, { type: "attention.set", handler: "attention.acknowledge", raw: body, fields: ["op", "attention_id"], role, codes });
      const { attention_id, acknowledged_at, resolution, changed } = result;
      return { op: "acknowledge", attention_id, acknowledged_at, resolution, changed, receipt };
    },
    async notify(body, role, agent) {
      const file = noticeFileIn(body["file"]);
      const { result, receipt } = await receipted<Record<string, unknown>>(storage, {
        type: "attention.notify",
        handler: "attention.notify",
        raw: body,
        fields: ["task_id", "title", "body", "file", "auto_clear_minutes", "clear_unseen"],
        role,
        codes,
        effect: async (picked) => {
          let stored: StoredNoticeFile | null = null;
          if (file !== null) {
            if (support === null) return failWith(kspError("E_IO", "kairosd has no support folder to store the file in"));
            stored = await storeNoticeFile(support, await taskKey(String(picked["task_id"])), String(body["command_id"]), file);
          }
          return {
            task_id: picked["task_id"],
            title: typeof picked["title"] === "string" ? redact(picked["title"]) : picked["title"],
            body: typeof picked["body"] === "string" ? redact(picked["body"]) : picked["body"],
            file: stored,
            ...(picked["auto_clear_minutes"] !== undefined ? { auto_clear_minutes: picked["auto_clear_minutes"] } : {}),
            ...(picked["clear_unseen"] !== undefined ? { clear_unseen: picked["clear_unseen"] } : {}),
            agent_id: agent?.agent_id ?? null,
            session_id: agent?.session_id ?? null,
          };
        },
      });
      return { ...result, receipt };
    },
    async noticeView(body, role) {
      const { result, receipt } = await receipted<Record<string, unknown>>(storage, {
        type: "attention.notice_view",
        handler: "attention.notice_view",
        raw: body,
        fields: ["task_id", "attention_id"],
        role,
        codes,
      });
      return { ...result, receipt };
    },
    async noticeFile(attentionId) {
      const record = await storage.query<AttentionRecord | null>("attention.get", { attention_id: attentionId });
      const file = record?.notice?.file ?? null;
      if (record === null || record.task_id === null) return failWith(kspError("E_NOT_FOUND", "no attention record with that attention_id"));
      if (file === null) return failWith(kspError("E_NOT_FOUND", "that attention record has no attached file"));
      let text: string | null = null;
      if (support !== null && COMMAND_ID.test(file.path.split("/")[1] ?? "")) {
        try {
          const bytes = await readFile(join(await taskFolder(support, await taskKey(record.task_id)), file.path));
          if (createHash("sha256").update(bytes).digest("hex") === file.sha256) text = bytes.toString("utf8");
        } catch (error) {
          if (error instanceof KspFailure) throw error;
          text = null; // Removed with the task folder, or unreadable: the record still says what was sent.
        }
      }
      return { attention_id: attentionId, file, text, missing: text === null };
    },
  };
}

// The cursor carries the last record's position; decodeCursor already refuses one this kairosd did not issue.
const positionOf = (r: AttentionRecord): string => `${Date.parse(r.raised_at)}:${r.attention_id}`;
function cursorPosition(cursor: string | null | undefined): AttentionCursor | null {
  const text = decodeCursor(cursor);
  if (text === null) return null;
  const match = /^(\d+):([0-9a-f-]{36})$/.exec(text);
  if (match === null) return failWith(kspError("E_INVALID_ARGUMENT", "cursor is not an attention.list cursor"));
  return { raised_at: Number(match[1]), attention_id: match[2]! };
}

export function registerAttention(handlers: HandlerRegistry, source: () => Promise<AttentionSource>): void {
  // Only the acknowledge variant is registered (KAI-094 lead, 2026-11-27): raise stays unbuilt.
  handlers.register("attention.set", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "acknowledging attention needs a compatible writable connection"));
    if (body["op"] !== "acknowledge") return failWith(kspError("E_UNKNOWN_TYPE", "attention.set serves only op acknowledge"));
    if (request.role !== "desktop" && request.role !== "cli" && request.role !== "remote") return failWith(kspError("E_ROLE_FORBIDDEN", "only the user acknowledges attention"));
    return (await source()).acknowledge(body, request.role);
  }, { serial: true });
  // KAI-156 `kairos notify`. From an agent's report token (role hook) the notice goes on the
  // agent's own task and names the agent; desktop and cli send a task-scoped notice.
  handlers.register("attention.notify", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "attention.notify needs a compatible writable connection"));
    let agent: { agent_id: string; session_id: string } | null = null;
    if (request.role === "hook") {
      const binding = request.binding;
      if (binding === null) return failWith(kspError("E_RUNTIME_TOKEN", "a hook connection must be bound to a runtime"));
      if (body["task_id"] !== binding.task_id) return failWith(kspError("E_ROLE_FORBIDDEN", "an agent's report token sends notices only on its own task", { task_id: body["task_id"] }));
      agent = { agent_id: binding.agent_id, session_id: binding.session_id };
    } else if (request.role !== "desktop" && request.role !== "cli") {
      return failWith(kspError("E_ROLE_FORBIDDEN", "attention.notify serves desktop, cli, and an agent's report token"));
    }
    return (await source()).notify(body, request.role, agent);
  }, { serial: true });
  handlers.register("attention.notice_file", async (_request, body) => {
    const id = body["attention_id"];
    if (typeof id !== "string") return failWith(kspError("E_INVALID_ARGUMENT", "attention_id must be a UUID"));
    return (await source()).noticeFile(id);
  });
  handlers.register("attention.notice_view", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "attention.notice_view needs a compatible writable connection"));
    if (request.role !== "desktop" && request.role !== "cli") {
      return failWith(kspError("E_ROLE_FORBIDDEN", "attention.notice_view serves desktop and cli"));
    }
    return (await source()).noticeView(body, request.role);
  }, { serial: true });
  handlers.register("attention.list", async (_request, body) => {
    if (body["scope"] !== "host") failWith(kspError("E_INVALID_ARGUMENT", 'Phase 1 serves attention.list only with scope "host"'));
    if (body["open"] !== true) failWith(kspError("E_INVALID_ARGUMENT", "Phase 1 serves attention.list only with open true"));
    const limit = body["limit"] as number;
    if (limit > SENT_LIMITS.max_list_limit) failWith(kspError("E_INVALID_ARGUMENT", `limit is over max_list_limit ${SENT_LIMITS.max_list_limit}`));
    const after = cursorPosition(body["cursor"] as string | null);
    // One extra row says whether another page exists, so the last page ends with next_cursor null.
    const rows = await (await source()).hostOpen(after, limit + 1);
    const page = rows.slice(0, limit);
    return { records: page, next_cursor: rows.length > limit && page.length > 0 ? encodeCursor(positionOf(page.at(-1)!)) : null };
  });
}
