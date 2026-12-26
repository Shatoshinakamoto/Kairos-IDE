// The Context group in kairosd (M6 section 7, outline 1.5): `data.place`, `data.ensure`, and
// `context.read` kind `facts`, plus the capture engine (M6 section 4.1). Everything runs over the
// one `ContextFiles` instance the daemon already rescans, and kairosd is the single writer
// (M6 section 4.3: the exclusive SQLite lock it holds guarantees that across processes).
//
// - `data.place` enters P4 at `validate` and works with capture off. A rejected fact is a receipt,
//   never a KSP error. The placement receipt is saved as the command result, so a retry with the
//   same command_id replays it.
// - The `project` stage records M10 section 5 rule 5's `scoped_placement` usage event and rescans
//   the context files, so the touched path's `context_files` row follows the disk.
// - Captured items read `capture.enabled` for every item, so a toggle needs no restart.
//
// This module loads at step 4 with storage (see ksp/context-register.ts for the pre-lock part).
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  ATTRIBUTE_COMMAND,
  FACTS_QUERY,
  capPrompt,
  checkPath,
  createCaptureEngine,
  createProjectStage,
  isScope,
  leavesRoot,
  openNoFollow,
  resolveTarget,
  scopePath,
  type CaptureEngine,
  type CaptureItem,
  type ContextFiles,
  type AttributeArgs,
  type PlacementContext,
  type ScopedFactRow,
  type PlacementProjection,
  type PlacementReceipt,
  type PlacementStages,
  type Placer,
  type Scope,
  PROMPT_MAX_BYTES,
} from "@kairos/context";
import { isTaskStatus, OPEN_TASK_STATUSES, type TaskView } from "@kairos/domain";
import { isAppProject } from "@kairos/domain/project-rules";
import { inputHash, kspError, KSP_LIMITS, type Role } from "@kairos/ksp/ksp";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import type { ProjectView } from "../identity/index.js";
import { failWith, KspFailure } from "../ksp/handlers.js";
import { fullNotice, LONG_ENTRY_BYTES, type FullNotice } from "./full-notice.js";
import { FILE_REFUSALS_QUERY, RECORD_COMMAND, USER_PROMPT_APPEND } from "./store.js";

/** KAI-187: the All project's data.md is the user scope, so project scope with All's ID reads and writes user/data.md. */
export function userScopeForApp(scope: string, targetId: string): { scope: string; target_id: string } {
  return scope === "project" && isAppProject(targetId) ? { scope: "user", target_id: "user" } : { scope, target_id: targetId };
}

/** M6 section 5 byte budgets per scope file, provisional `[MP]`. */
export const SCOPE_BUDGETS: Readonly<Record<Scope, number>> = { user: 2000, project: 3000, task: 2000 };
/** The placer kairosd runs. It has no `classify` until the production engine lands (KAI-025), so captured items reject with R_NOT_DURABLE. */
export const KAIROSD_PLACER_ID = "kairosd";
/** `<support>/settings.json`, key `capture.enabled` (M6 section 2). Missing file or key means on, the default. */
export const SETTINGS_FILE = "settings.json";
export const CAPTURE_SETTING = "capture.enabled";
/** Whether UserPromptSubmit text is stored (KAI-088 D1 option A). Same file, default on, read per prompt. */
export const STORE_PROMPTS_SETTING = "capture.store_user_prompts";

/** One forwarded UserPromptSubmit, as the observation sink hands it over. */
export type UserPromptInput = {
  session_id: string;
  runtime_epoch: number;
  agent_id: string;
  task_id: string;
  project_id: string;
  provider: string;
  /** Unix milliseconds when kairosd received the observation. */
  received_at: number;
  text: string;
  /** The hook client already shortened it. */
  truncated: boolean;
};

const PAGE = 500;
const FACT_LINE = /^- .+/;

export interface ContextStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  apply(name: string, args: unknown): Promise<unknown>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

interface IdentityReads {
  projectsAfter(after: string | null, limit: number): Promise<ProjectView[]>;
  tasksAfter(projectId: string | null, after: string | null, limit: number): Promise<TaskView[]>;
}

/** One `scoped_placement` usage event's inputs (M10 section 5 rule 5). `fact` is read only for its length. */
export type PlacementUsage = {
  id: string;
  ts: number;
  task_id: string | null;
  scope: string;
  target_id: string;
  fact: string;
  added: boolean;
  receipt_code: string;
};

type Trace = (event: string, fields: object) => void;

export interface PlacementOptions {
  files: ContextFiles;
  storage: ContextStorage;
  identity: IdentityReads;
  /** Records one usage event without blocking; analytics may be absent, then this drops. */
  recordUsage(event: PlacementUsage): void;
  newId(): string;
  trace: Trace;
  now?: () => number;
  /** Reads `capture.enabled` per captured item. Default: `<support>/settings.json`. */
  captureEnabled?: () => boolean;
  /**
   * The production `classify` stage (KAI-025, wired by KAI-088 lane 3). Omitted, captured items
   * reject with R_NOT_DURABLE. Explicit `data.place` never uses it (M6 section 4.1).
   */
  classify?: PlacementStages["classify"];
  /**
   * The id and version stamped on every receipt, so a provisional classifier stays visible
   * (KAI-088: placement-v1-provisional). Omitted: KAIROSD_PLACER_ID, version "1".
   */
  placer?: { id: string; version: string };
  /** Reads `capture.store_user_prompts` per prompt. Default: `<support>/settings.json`. */
  storeUserPrompts?: () => boolean;
  /** Receives every capture receipt, for producers that want outcomes. Must not throw; a throw is traced. */
  onCaptureReceipt?: (receipt: PlacementReceipt) => void;
}

interface ReceiptRow { command_type: string; input_hash: string; result_json: string; committed_at: number }

export interface ContextService {
  place(body: Record<string, unknown>, role: Role): Promise<object>;
  ensure(body: Record<string, unknown>, role: Role): Promise<object>;
  read(body: Record<string, unknown>): Promise<object>;
  /**
   * The submit hook for capture producers (agent prompts and reports): queues one item behind the
   * `capture.enabled` gate (M6 section 4.1) and returns at once. Every receipt is traced as
   * `context.capture_receipt` and passed to `onCaptureReceipt`.
   */
  capture(item: CaptureItem): void;
  /** Resolves when every captured item has its receipt. */
  drain(): Promise<void>;
  /**
   * Stores one UserPromptSubmit when `capture.store_user_prompts` is on (read per call; missing means
   * on, malformed means off). The text is re-capped to PROMPT_MAX_BYTES of UTF-8 on a code-point
   * boundary. Never throws: a failure is traced and answers `{ stored: false }`.
   */
  recordUserPrompt(input: UserPromptInput): Promise<{ stored: boolean }>;
  readonly engine: CaptureEngine;
}

/** `capture.enabled` from `<support>/settings.json`. Throws on a malformed file, and the engine then fails closed. */
export function readCaptureSetting(support: string): boolean {
  return readBooleanSetting(support, CAPTURE_SETTING);
}

/** A boolean key of `<support>/settings.json`: missing file or key means on; a malformed file or value throws. */
export function readBooleanSetting(support: string, key: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(support, SETTINGS_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  const settings = JSON.parse(text) as unknown;
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new Error(`${SETTINGS_FILE} is not an object`);
  const value = (settings as Record<string, unknown>)[key];
  if (value === undefined) return true;
  if (typeof value !== "boolean") throw new Error(`${key} is not a boolean`);
  return value;
}

const sha256 = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");
const posixPath = (path: string): string => path.split("\\").join("/");
const invalid = (message: string): never => failWith(kspError("E_INVALID_ARGUMENT", message));

function storageFailure(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused the context command", e.details));
  throw error;
}

/** Reads a scope file without following a symlink in any component. A missing file reads as empty. */
async function readScopeFile(support: string, relativePath: string): Promise<{ bytes: Buffer; mtimeMs: number }> {
  const missing = { bytes: Buffer.alloc(0), mtimeMs: 0 };
  const parts = relativePath.split("/");
  for (let i = 0; i < parts.length - 1; i += 1) {
    let stat;
    try {
      stat = await lstat(join(support, ...parts.slice(0, i + 1)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return missing;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${parts.slice(0, i + 1).join("/")} is not a plain directory`);
  }
  // SECURITY: the walk above cannot see every junction of Windows (CWE-59).
  if (await leavesRoot(support, join(support, ...parts.slice(0, -1)))) throw new Error(`${relativePath} leads outside the support folder`);
  let handle;
  try {
    handle = await openNoFollow(join(support, ...parts), constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return missing;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${relativePath} is not a regular file`);
    return { bytes: await handle.readFile(), mtimeMs: stat.mtimeMs };
  } finally {
    await handle.close();
  }
}

export function createContextService(options: PlacementOptions): ContextService {
  const { files, storage, identity, trace } = options;
  const support = files.support;
  const now = options.now ?? Date.now;
  /** task key (uppercased) -> task UUID, for the usage event's task_id. */
  let taskIds = new Map<string, string>();
  const context: PlacementContext = {
    root: support,
    projects: [],
    openTasks: [],
    budgets: { ...SCOPE_BUDGETS },
    now: () => new Date(now()).toISOString(),
  };

  /** Targets come from M5 identity on every request: projects are all active (M8 has no archive yet), tasks are open ones. */
  async function refreshTargets(): Promise<void> {
    const projects: { id: string; active: boolean }[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await identity.projectsAfter(after, PAGE);
      // KAI-187: All's data.md is the user scope, so All is never a project-scope target of its own.
      for (const project of page) if (!isAppProject(project.project_id)) projects.push({ id: project.project_id, active: true });
      if (page.length < PAGE) break;
      after = page[page.length - 1]!.project_id;
    }
    const openTasks: { task_id: string; project_id: string }[] = [];
    const ids = new Map<string, string>();
    after = null;
    for (;;) {
      const page = await identity.tasksAfter(null, after, PAGE);
      for (const task of page) {
        if (!isTaskStatus(task.status) || !OPEN_TASK_STATUSES.includes(task.status)) continue;
        openTasks.push({ task_id: task.key, project_id: task.project_id });
        ids.set(task.key.toUpperCase(), task.task_id);
      }
      if (page.length < PAGE) break;
      after = page[page.length - 1]!.task_id;
    }
    context.projects = projects;
    context.openTasks = openTasks;
    taskIds = ids;
  }

  const canonicalTarget = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (body["scope"] !== "task" || typeof body["target_id"] !== "string") return body;
    const found = await storage.query<{ key: string } | null>("task.resolve", { key: body["target_id"] });
    return found === null ? body : { ...body, target_id: found.key };
  };

  const project = createProjectStage({
    recordUsage(p: PlacementProjection) {
      try {
        options.recordUsage({
          id: options.newId(),
          ts: now(),
          task_id: p.scope === "task" ? (taskIds.get(p.target_id.toUpperCase()) ?? null) : null,
          scope: p.scope,
          target_id: p.target_id,
          fact: p.fact,
          added: p.added,
          receipt_code: p.receipt_code,
        });
      } catch (error) {
        trace("analytics.dropped", { stream: "usage_events", rows: 1, reason: `scoped_placement: ${(error as Error).message}` });
      }
    },
    async refreshIndex(path: string, placed) {
      // A full rescan is the existing, authoritative way to bring a row in line with the disk. It also
      // re-derives the file's scoped_data rows, where the new line starts as authored.
      const report = await files.rescan("manual");
      trace("context.placement_indexed", { path: posixPath(path), changed: report.changed.length, added: report.added.length });
      if (!placed) return;
      // Provenance only: a failure leaves the line authored in the index and never fails the placement.
      try {
        const args: AttributeArgs = { path: posixPath(path), fact: placed.fact, source: placed.source, placerId: placer.id, placedAt: Date.parse(placed.placed_at) };
        const { attributed } = ((await storage.apply(ATTRIBUTE_COMMAND, args)) as { result: { attributed: number } }).result;
        trace("context.placement_attributed", { path: args.path, source: args.source, attributed });
      } catch (error) {
        trace("attention.scoped_data_attribute_failed", { path: posixPath(path), message: (error as Error).message.slice(0, 300) });
      }
    },
  });
  /** The capture submissions not yet enqueued (refresh, then enqueue), in arrival order. */
  let submitted: Promise<void> = Promise.resolve();
  const placer: Placer = { id: options.placer?.id ?? KAIROSD_PLACER_ID, version: options.placer?.version ?? "1", model_id: null, stages: { project, ...(options.classify ? { classify: options.classify } : {}) } };
  const captureEnabled = options.captureEnabled ?? (() => readCaptureSetting(support));
  const storePrompts = options.storeUserPrompts ?? (() => readBooleanSetting(support, STORE_PROMPTS_SETTING));
  const engine = createCaptureEngine({
    placer,
    context,
    isEnabled: captureEnabled,
    onReceipt: (receipt) => {
      trace("context.capture_receipt", { item_id: receipt.item_id, placer_id: receipt.placer_id, stage: receipt.stage, outcome: receipt.outcome, code: receipt.code, scope: receipt.scope, target_id: receipt.target_id });
      try {
        options.onCaptureReceipt?.(receipt);
      } catch (error) {
        trace("attention.context_capture_receipt_failed", { message: (error as Error).message });
      }
    },
  });

  // One command_id runs at a time; a concurrent retry waits and then replays.
  const pending = new Map<string, Promise<void>>();
  async function serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = pending.get(id) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    pending.set(id, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (pending.get(id) === next) pending.delete(id);
    }
  }

  const receiptRow = (id: string) => storage.query<ReceiptRow | null>("receipt.get", { command_id: id });
  function answer(row: ReceiptRow, meta: CommandMeta, replayed: boolean): object {
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) {
      return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
    }
    return {
      ...(JSON.parse(row.result_json) as Record<string, unknown>),
      receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed },
    };
  }

  /** M4 section 7: replay first, then the effect, then the receipt commit. */
  async function mutation(type: string, raw: Record<string, unknown>, fields: readonly string[], role: Role, effect: () => Promise<object>): Promise<object> {
    const commandId = raw["command_id"];
    if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return invalid("command_id must be a lowercase UUIDv7");
    const body = Object.fromEntries(fields.map((field) => [field, raw[field]]));
    const meta: CommandMeta = { command_id: commandId, command_type: type, input_hash: inputHash(body), client_role: role };
    return serial(commandId, async () => {
      try {
        const prior = await receiptRow(commandId);
        if (prior !== null) return answer(prior, meta, true);
        const minted = Number.parseInt(commandId.slice(0, 8) + commandId.slice(9, 13), 16);
        const at = now();
        if (minted > at + 24 * 3_600_000) return invalid("command_id is more than 24 hours in the future");
        if (at - minted > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));
        const result = await effect();
        let outcome: CommandOutcome;
        try {
          outcome = await storage.command(RECORD_COMMAND, { result }, meta);
        } catch (error) {
          if ((error as { code?: string }).code !== "S_CONFLICT") throw error;
          const committed = await receiptRow(commandId);
          if (committed !== null) return answer(committed, meta, true);
          throw error;
        }
        if (!("result" in outcome)) throw new Error("a context command must commit an ordinary receipt");
        const row = await receiptRow(commandId);
        if (row === null) throw new Error("context command committed without its receipt");
        return answer(row, meta, outcome.replayed);
      } catch (error) {
        return storageFailure(error);
      }
    });
  }

  /**
   * `context.read` facts come from the `scoped_data` index (M6 section 2) when the index was derived
   * from the exact bytes just read. Disk wins: a stale index gets one rescan, and if it still differs
   * (a concurrent edit) or the index cannot be read, the disk lines are returned.
   */
  async function indexedLines(path: string, digest: string, disk: () => string[]): Promise<string[]> {
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const index = await storage.query<{ sha256: string | null; state: string | null; facts: ScopedFactRow[] }>(FACTS_QUERY, { path });
        if (index.sha256 === digest && index.state === "present") return index.facts.map((row) => `- ${row.fact}`);
        if (attempt === 0) await files.rescan("manual");
      }
      trace("context.read_index_stale", { path });
    } catch (error) {
      trace("attention.scoped_data_read_failed", { path, message: (error as Error).message.slice(0, 300) });
    }
    return disk();
  }

  /** KAI-240: what to tell people about a scope file with no room left; null while it has room. Never fails the read. */
  async function fullness(scope: Scope, path: string, bytes: number, mtimeMs: number): Promise<FullNotice | null> {
    try {
      const refusals = await storage.query<{ refused: number; since: number | null; last_at: number | null }>(FILE_REFUSALS_QUERY, { path, room: LONG_ENTRY_BYTES });
      return fullNotice({ scope, bytes, limit: SCOPE_BUDGETS[scope], mtimeMs, ...refusals });
    } catch (error) {
      trace("attention.scoped_data_refusals_failed", { path, message: (error as Error).message.slice(0, 300) });
      return fullNotice({ scope, bytes, limit: SCOPE_BUDGETS[scope], mtimeMs, refused: 0, since: null, last_at: null });
    }
  }

  /** Scope files for the user, every project, and every open task (the layout's data.md set). */
  async function ensureScopeFiles(): Promise<{ created: string[]; existing: string[] }> {
    const paths = [scopePath("user", "user"), ...context.projects.map((p) => scopePath("project", p.id)), ...context.openTasks.map((t) => scopePath("task", t.task_id))];
    const created: string[] = [];
    const existing: string[] = [];
    for (const path of [...new Set(paths)]) {
      const rel = posixPath(path);
      const checked = await checkPath(support, path);
      if (!checked.ok) {
        trace("attention.context_ensure_unsafe", { path: rel, code: checked.code });
        continue;
      }
      try {
        const handle = await openNoFollow(checked.absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
        await handle.close();
        created.push(rel);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        existing.push(rel);
      }
    }
    return { created, existing };
  }

  /** Temp files a dead writer left behind (M6 section 4.3). This process's own in-flight temps are kept. */
  async function removeOrphanTemps(): Promise<number> {
    let removed = 0;
    const mine = String(process.pid);
    const dirs = ["user", ...context.projects.map((p) => join("projects", p.id)), ...context.openTasks.map((t) => join("tasks", t.task_id))];
    for (const dir of [...new Set(dirs)]) {
      let names: string[];
      try {
        names = await readdir(join(support, dir));
      } catch {
        continue;
      }
      for (const name of names) {
        // The write stage names temps `.data.md.<pid>.<n>.tmp`.
        const parts = name.split(".");
        if (parts.length !== 6 || parts[1] !== "data" || parts[2] !== "md" || parts[5] !== "tmp" || parts[3] === mine) continue;
        await rm(join(support, dir, name), { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  return {
    engine,
    async place(raw, role) {
      return mutation("data.place", raw, ["scope", "target_id", "text"], role, async () => {
        await refreshTargets();
        const target = userScopeForApp(raw["scope"] as string, raw["target_id"] as string);
        const request = await canonicalTarget({ ...raw, ...target });
        const receipt: PlacementReceipt = await engine.place({
          command_id: request["command_id"] as string,
          scope: request["scope"] as string,
          target_id: request["target_id"] as string,
          text: request["text"] as string,
        });
        // Receipt paths are relative to <support> with / separators on every OS.
        const placed = { ...receipt, path: receipt.path === null ? null : posixPath(receipt.path) };
        trace("context.placed", { command_id: placed.item_id, stage: placed.stage, outcome: placed.outcome, code: placed.code, scope: placed.scope, added: placed.added });
        return placed;
      });
    },
    async ensure(raw, role) {
      return mutation("data.ensure", raw, [], role, async () => {
        await refreshTargets();
        try {
          await chmod(support, 0o700);
          const result = await ensureScopeFiles();
          const orphans = await removeOrphanTemps();
          await files.rescan("manual");
          trace("context.data_ensure", { created: result.created.length, existing: result.existing.length, orphans_removed: orphans });
          return result;
        } catch (error) {
          if (error instanceof KspFailure) throw error;
          return failWith(kspError("E_IO", `scope files could not be ensured: ${(error as Error).message}`));
        }
      });
    },
    async read(body) {
      const { scope, target_id: targetId } = userScopeForApp(body["scope"] as string, body["target_id"] as string);
      if (!isScope(scope)) return failWith(kspError("E_UNKNOWN_SCOPE", `scope "${scope.slice(0, 40)}" is not user, project, or task`));
      await refreshTargets();
      const request = await canonicalTarget({ ...body, scope, target_id: targetId });
      const target = resolveTarget(scope, request["target_id"] as string, context);
      if (!target.ok) return failWith(kspError("E_UNKNOWN_TARGET", target.reason));
      const path = posixPath(scopePath(scope, target.target_id));
      let bytes: Buffer;
      let mtimeMs: number;
      try {
        ({ bytes, mtimeMs } = await readScopeFile(support, path));
      } catch (error) {
        return failWith(kspError("E_IO", `${path} could not be read: ${(error as Error).message}`));
      }
      const digest = sha256(bytes);
      const lines = await indexedLines(path, digest, () => bytes.toString("utf8").split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line)).filter((line) => FACT_LINE.test(line)));
      const full = await fullness(scope, path, bytes.length, mtimeMs);
      return { path, lines, sha256: digest, bytes: bytes.length, limit_bytes: SCOPE_BUDGETS[scope], ...(full === null ? {} : { full }) };
    },
    capture(item) {
      // Off the caller's path: targets refresh, then the item enqueues, in arrival order, so the item is
      // judged against current tasks and projects. drain() waits for this chain too.
      submitted = submitted
        .then(refreshTargets)
        .catch((error: unknown) => {
          try {
            trace("attention.context_targets_failed", { message: (error as Error).message });
          } catch {
            /* Tracing must not fail capture. */
          }
        })
        .then(() => engine.capture(item));
    },
    async drain() {
      await submitted;
      await engine.drain();
    },
    async recordUserPrompt(input) {
      try {
        let on: boolean;
        try {
          on = storePrompts();
        } catch {
          on = false; // Fails closed, like capture.enabled.
        }
        if (!on) return { stored: false };
        const capped = capPrompt(input.text, PROMPT_MAX_BYTES, "utf8");
        const id = options.newId();
        await storage.apply(USER_PROMPT_APPEND, {
          id,
          session_id: input.session_id,
          runtime_epoch: input.runtime_epoch,
          agent_id: input.agent_id,
          task_id: input.task_id,
          project_id: input.project_id,
          provider: input.provider,
          received_at: input.received_at,
          sha256: sha256(Buffer.from(capped.text, "utf8")),
          bytes: capped.bytes,
          truncated: input.truncated || capped.truncated,
          text: capped.text,
        });
        trace("context.user_prompt_stored", { id, task_id: input.task_id, bytes: capped.bytes, truncated: input.truncated || capped.truncated });
        return { stored: true };
      } catch (error) {
        trace("attention.user_prompt_store_failed", { message: (error as Error).message.slice(0, 300) });
        return { stored: false };
      }
    },
  };
}
