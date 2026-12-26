// M19 canvas service (KAI-116, docs/modules/m19-canvas.md, master plan M19 and P10). Ported from
// Focus Queue's UICanvasStore and UICanvasCommand.
//
// - Sessions live in <support>/tasks/<KEY>/canvas/<key>.json. kairosd is their only writer (M1's
//   singleton lock), and a per-key async mutex serializes each read-modify-write: the AP-17
//   ruling M6 uses, since Node has no flock. Writes are temp-file-then-rename.
// - Long polls (`canvas.await`, `canvas.watch`) are Queries that change only in-memory presence.
//   Delivery is at least once: await never consumes; the receipted `canvas.ack` does.
// - `canvas.upload` chunks stage in memory; `canvas.feedback` verifies them by size and SHA-256
//   before it writes the `.edited.html` and `.edits.json` exports next to the artifact.
// - Save and Finish commits the export to the library through `library.commit` (M7, KAI-115)
//   when that handler exists; otherwise the session records `pending`.
// - KAI-119: each canvas may have a draft (<key>.draft.json, the unsent edits, viewport, and
//   note), written under the session's lock; a feedback of kind edits or finish deletes it. Frame
//   and browser tokens (tokens.ts) open the sandboxed mockup page and the loopback editor.
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { replaceFile } from "@kairos/domain";
import { kspError, type Role } from "@kairos/ksp/ksp";
import {
  CANVAS_LIMITS,
  CANVAS_TIMING,
  type CanvasDraft,
  type CanvasFeedbackItem,
  type CanvasLibrary,
  type CanvasSessionFile,
  type CanvasSessionView,
  chatLine,
  clip,
  exportPaths,
  itemNumber,
  nextDraftRevision,
  normalizeDraft,
  normalizeEdits,
  parseViewport,
  presenceOf,
  summarizeEdit,
  viewportSpec,
} from "@kairos/domain/canvas";
import { failWith, type RequestContext } from "../ksp/handlers.js";
import { openExternal } from "../open-external.js";
import { CANVAS_TASK_QUERY, type CanvasTaskRow } from "./store.js";
import { CanvasTokens, type CanvasTokenRecord } from "./tokens.js";
import { frameHeaders, frameHtml, notFoundAnswer, type HttpAnswer } from "./frame.js";

export interface CanvasStorage {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

/** The receipted Mutation wrapper (development/tools/receipts.ts `createReceipted`). */
export type Receipted = (type: string, raw: Record<string, unknown>, fields: readonly string[], role: Role, effect: () => Promise<object>) => Promise<object>;

export type LibraryCommitInput = { task_id: string; kind: "prototype"; relative_path: string; path: string; label: string };
/** M7's entry point as the canvas sees it. Never throws: a failure is a status. */
export type CanvasLibrarySink = (input: LibraryCommitInput) => Promise<{ status: "committed" | "pending" | "failed"; artifact_id: string | null; reason: string | null }>;

/** Until KAI-115's `library.commit` is registered, the finish records why the commit waits. */
export const pendingLibrarySink: CanvasLibrarySink = async () => ({ status: "pending", artifact_id: null, reason: "library.commit is not available yet (M7, KAI-115)" });

export type CanvasServiceOptions = {
  support: string;
  storage: CanvasStorage;
  receipted: Receipted;
  library?: CanvasLibrarySink;
  trace?: (event: string, fields: object) => void;
  now?: () => number;
  /** How often a parked watch re-stats the artifact. */
  artifactPollMs?: number;
  /** KAI-119: frame and browser tokens (default: a store under `support`). */
  tokens?: CanvasTokens;
  /** KAI-119: starts the loopback browser server if needed and answers its origin, http://127.0.0.1:<port>. */
  browser?: () => Promise<string>;
  /** KAI-119: opens a URL in the user's browser (default: the OS's opener, no shell). */
  openUrl?: (url: string) => Promise<void>;
};

/** The OS's own opener with no shell (open-external.ts); resolves when it exits. */
export function openWithSystem(url: string): Promise<void> {
  return openExternal({ action: "open", target: url });
}

type Caller = Pick<RequestContext, "role" | "binding">;

export interface CanvasService {
  open(request: Caller, body: Record<string, unknown>): Promise<object>;
  list(request: Caller, body: Record<string, unknown>): Promise<object>;
  get(request: Caller, body: Record<string, unknown>): Promise<object>;
  read(request: Caller, body: Record<string, unknown>): Promise<object>;
  watch(request: Caller, body: Record<string, unknown>): Promise<object>;
  await(request: Caller, body: Record<string, unknown>): Promise<object>;
  ack(request: Caller, body: Record<string, unknown>): Promise<object>;
  reply(request: Caller, body: Record<string, unknown>): Promise<object>;
  typing(request: Caller, body: Record<string, unknown>): Promise<object>;
  feedback(request: Caller, body: Record<string, unknown>): Promise<object>;
  upload(request: Caller, body: Record<string, unknown>): Promise<object>;
  end(request: Caller, body: Record<string, unknown>): Promise<object>;
  /** KAI-119 rows. */
  draftGet(request: Caller, body: Record<string, unknown>): Promise<object>;
  draftPut(request: Caller, body: Record<string, unknown>): Promise<object>;
  frame(request: Caller, body: Record<string, unknown>): Promise<object>;
  browser(request: Caller, body: Record<string, unknown>): Promise<object>;
  /** The frame page for a frame token: the loopback server and the remote gateway serve this answer. */
  serveFrame(token: string): Promise<HttpAnswer>;
  /** The canvas a browser token opens, or null when it is unknown or expired. */
  browserSession(token: string): Promise<CanvasTokenRecord | null>;
  /** Wakes every parked poll; used at shutdown. */
  close(): void;
}

const KEY = /^[a-f0-9]{12}$/;
const TASK_KEY = /^[A-Za-z][A-Za-z0-9_-]*$/;
const MAX_SESSION_BYTES = 16 * 1024 * 1024;
const UPLOAD_TTL_MS = 10 * 60_000;
const MAX_UPLOADS = 8;

const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const notFound = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_NOT_FOUND", message, details));

/** The canonical artifact path: symlinks resolved when the file exists, else the resolved path. */
export async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** FQ UICanvasStore.key(forCanonicalPath:): the first 12 hex characters of SHA-256 over the path. */
export function canvasKey(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 12);
}

export function timestamp(ms: number): string {
  return new Date(ms).toISOString();
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

type Presence = { parked: number; lastListenerAt: number | null; viewerAt: number | null; viewers: number };
type Waiter = () => void;
type Upload = { key: string; count: number; chunks: (Buffer | undefined)[]; bytes: number; at: number };

export function createCanvasService(options: CanvasServiceOptions): CanvasService {
  const { support, storage, receipted } = options;
  const library = options.library ?? pendingLibrarySink;
  const trace = options.trace ?? (() => {});
  const now = options.now ?? Date.now;
  const artifactPollMs = options.artifactPollMs ?? 1_000;
  const tokens = options.tokens ?? new CanvasTokens(support, now);
  const openUrl = options.openUrl ?? openWithSystem;
  const locks = new Map<string, Promise<void>>();
  const presence = new Map<string, Presence>();
  const waiters = new Map<string, Set<Waiter>>();
  const uploads = new Map<string, Upload>();
  let closed = false;

  async function withLock<T>(path: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(path) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((done) => (release = done));
    locks.set(path, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(path) === next) locks.delete(path);
    }
  }

  function presenceFor(key: string): Presence {
    let p = presence.get(key);
    if (p === undefined) presence.set(key, (p = { parked: 0, lastListenerAt: null, viewerAt: null, viewers: 0 }));
    return p;
  }

  function notify(key: string): void {
    const set = waiters.get(key);
    if (set === undefined) return;
    waiters.delete(key);
    for (const wake of set) wake();
  }

  /** Resolves when the session changes, `ms` passes, or the service closes. */
  function changed(key: string, ms: number): Promise<void> {
    if (closed || ms <= 0) return Promise.resolve();
    return new Promise((done) => {
      let set = waiters.get(key);
      if (set === undefined) waiters.set(key, (set = new Set()));
      const wake = () => {
        clearTimeout(timer);
        waiters.get(key)?.delete(wake);
        done();
      };
      const timer = setTimeout(wake, ms);
      set.add(wake);
    });
  }

  // ---- task and session resolution ------------------------------------------------------

  async function taskRow(ref: string): Promise<CanvasTaskRow> {
    const row = await storage.query<CanvasTaskRow | null>(CANVAS_TASK_QUERY, { ref });
    if (row === null) return notFound(`no task ${JSON.stringify(ref)}`, { reason: "no_task" });
    if (!TASK_KEY.test(row.key)) return invalid(`task key ${JSON.stringify(row.key)} cannot name a folder`);
    return row;
  }

  /**
   * The caller's task. A hook connection is bound to its runtime's task and may name only that
   * one; desktop and cli name it, or (for key-addressed rows) may leave kairosd to find the key.
   */
  async function callerTask(request: Caller, body: Record<string, unknown>, required: boolean): Promise<CanvasTaskRow | null> {
    const given = typeof body["task"] === "string" ? body["task"] : null;
    if (request.role === "hook") {
      if (request.binding === null) return failWith(kspError("E_RUNTIME_TOKEN", "a hook connection needs a runtime binding"));
      const own = await taskRow(request.binding.task_id);
      if (given !== null && given !== own.id && given.toUpperCase() !== own.key.toUpperCase()) {
        return failWith(kspError("E_RUNTIME_TOKEN", "an agent's report token reaches only its own task's canvases"));
      }
      return own;
    }
    if (given !== null) return taskRow(given);
    if (required) return invalid("task is required: a task ID or key");
    return null;
  }

  const canvasDir = (task: CanvasTaskRow) => join(support, "tasks", task.key, "canvas");
  const sessionPath = (task: CanvasTaskRow, key: string) => join(canvasDir(task), `${key}.json`);
  const draftPath = (task: CanvasTaskRow, key: string) => join(canvasDir(task), `${key}.draft.json`);

  async function readSession(path: string): Promise<CanvasSessionFile | null> {
    let bytes: Buffer;
    try {
      const info = await lstat(path);
      if (!info.isFile()) return failWith(kspError("E_IO", `${basename(path)} is not a regular file`, { reason: "corrupt" }));
      if (info.size > MAX_SESSION_BYTES) return failWith(kspError("E_IO", `${basename(path)} is larger than ${MAX_SESSION_BYTES} bytes`, { reason: "corrupt" }));
      bytes = await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const parsed = JSON.parse(bytes.toString("utf8")) as CanvasSessionFile;
      if (typeof parsed !== "object" || parsed === null || typeof parsed.key !== "string" || !Array.isArray(parsed.pending) || !Array.isArray(parsed.chat)) throw new Error("shape");
      return parsed;
    } catch {
      return failWith(kspError("E_IO", `canvas session ${basename(path)} does not parse; it was left as is`, { reason: "corrupt" }));
    }
  }

  async function writeAtomic(path: string, bytes: string | Uint8Array): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await replaceFile(temp, path);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  /** Reads, mutates, and atomically rewrites one session under its lock; bumps the revision. */
  async function update<T>(task: CanvasTaskRow, key: string, body: (session: CanvasSessionFile | null) => { session: CanvasSessionFile | null; result: T }): Promise<T> {
    const path = sessionPath(task, key);
    const out = await withLock(path, async () => {
      const before = await readSession(path);
      const { session, result } = body(before === null ? null : structuredClone(before));
      if (session !== null && JSON.stringify(session) !== JSON.stringify(before)) {
        session.revision = (before?.revision ?? 0) + 1;
        session.updated_at = timestamp(now());
        await writeAtomic(path, `${JSON.stringify(session, null, 2)}\n`);
        return { result, wrote: true };
      }
      return { result, wrote: false };
    });
    if (out.wrote) notify(key);
    return out.result;
  }

  async function load(task: CanvasTaskRow, key: string): Promise<CanvasSessionFile> {
    const session = await readSession(sessionPath(task, key));
    if (session === null) return notFound(`no canvas session ${key} in ${task.key}; run kairos canvas open first`, { reason: "no_session" });
    return session;
  }

  /** Finds a key in any task folder when the caller named none (FQ `find(file:taskID: nil)`). */
  async function findKey(key: string): Promise<CanvasTaskRow> {
    let names: string[] = [];
    try {
      // KAI-156 lane F: a rekeyed task's old folder name is a link to the new one; skip it.
      names = (await readdir(join(support, "tasks"), { withFileTypes: true })).filter((d) => !d.isSymbolicLink()).map((d) => d.name);
    } catch {
      // no tasks folder yet
    }
    let best: { row: CanvasTaskRow; updated: string } | null = null;
    for (const name of names) {
      if (!TASK_KEY.test(name)) continue;
      let session: CanvasSessionFile | null = null;
      try {
        session = await readSession(join(support, "tasks", name, "canvas", `${key}.json`));
      } catch {
        continue;
      }
      if (session === null) continue;
      if (best === null || session.updated_at > best.updated) best = { row: { id: session.task_id, key: name, project_id: "" }, updated: session.updated_at };
    }
    if (best === null) return notFound(`no canvas session ${key}; run kairos canvas open first`, { reason: "no_session" });
    return taskRow(best.row.id);
  }

  async function keyed(request: Caller, body: Record<string, unknown>): Promise<{ task: CanvasTaskRow; key: string }> {
    const key = body["key"];
    if (typeof key !== "string" || !KEY.test(key)) return invalid("key must be 12 lowercase hex characters");
    const task = (await callerTask(request, body, false)) ?? (await findKey(key));
    return { task, key };
  }

  function view(session: CanvasSessionFile, chatLimit: number = CANVAS_LIMITS.chatKept, draftRevision = 0): CanvasSessionView {
    const p = presenceFor(session.key);
    return {
      ...session,
      chat: session.chat.slice(-chatLimit),
      presence: presenceOf({ session, parked: p.parked, lastListenerAt: p.lastListenerAt, now: now() }),
      draft_revision: draftRevision,
    };
  }

  /** The session as rows answer it, with its draft's revision. */
  async function viewOf(task: CanvasTaskRow, session: CanvasSessionFile, chatLimit: number = CANVAS_LIMITS.chatReturned): Promise<CanvasSessionView> {
    return view(session, chatLimit, await draftRevision(task, session.key));
  }

  // ---- drafts (KAI-119) -----------------------------------------------------------------------

  /** Draft revisions by draft path; a miss reads the file. kairosd is the only writer, so the cache holds. */
  const draftRevisions = new Map<string, number>();

  async function readDraft(task: CanvasTaskRow, key: string): Promise<CanvasDraft | null> {
    const path = draftPath(task, key);
    let text: string;
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.size > MAX_SESSION_BYTES) return null;
      text = await readFile(path, "utf8");
    } catch {
      draftRevisions.set(path, 0);
      return null;
    }
    try {
      const draft = JSON.parse(text) as CanvasDraft;
      if (typeof draft !== "object" || draft === null || !Array.isArray(draft.edits) || typeof draft.revision !== "number") throw new Error("shape");
      draftRevisions.set(path, draft.revision);
      return draft;
    } catch {
      // A draft is a convenience: one that no longer parses reads as none and is replaced by the next put.
      trace("canvas.draft.unreadable", { key });
      draftRevisions.set(path, 0);
      return null;
    }
  }

  async function draftRevision(task: CanvasTaskRow, key: string): Promise<number> {
    const cached = draftRevisions.get(draftPath(task, key));
    if (cached !== undefined) return cached;
    return (await readDraft(task, key))?.revision ?? 0;
  }

  /** Deletes the draft under the session's lock (after the agent received its edits). */
  async function clearDraft(task: CanvasTaskRow, key: string): Promise<void> {
    const path = draftPath(task, key);
    const removed = await withLock(sessionPath(task, key), async () => {
      if ((await draftRevision(task, key)) === 0) return false;
      await rm(path, { force: true });
      draftRevisions.set(path, 0);
      return true;
    });
    if (removed) notify(key);
  }

  function viewerVisible(key: string): boolean {
    const p = presenceFor(key);
    return p.viewers > 0 || (p.viewerAt !== null && now() - p.viewerAt < CANVAS_TIMING.viewerExpiryMs);
  }

  // ---- artifact checks ---------------------------------------------------------------------

  async function checkedArtifact(raw: unknown): Promise<string> {
    if (typeof raw !== "string" || !isAbsolute(raw)) return invalid("path must be an absolute path to the .html mockup");
    const canonical = await canonicalPath(raw);
    const ext = extname(canonical).toLowerCase();
    if (ext !== ".html" && ext !== ".htm") {
      return invalid(`canvas opens self-contained .html mockups; write the component to an .html file first (got ${raw})`, { reason: "not_html" });
    }
    let info;
    try {
      info = await lstat(canonical);
    } catch {
      return invalid(`artifact not found: ${raw}`, { reason: "missing" });
    }
    if (!info.isFile()) return invalid(`canvas opens regular .html files; ${raw} is a named pipe, device, socket, or folder`, { reason: "not_regular" });
    if (info.size > CANVAS_LIMITS.artifactBytes) return invalid(`${raw} is larger than the ${CANVAS_LIMITS.artifactBytes / (1024 * 1024)} MB canvas limit`, { reason: "too_large" });
    return canonical;
  }

  const artifactCache = new Map<string, { size: number; mtime: number; sha: string }>();
  async function artifactStat(file: string): Promise<{ sha256: string; size: number; mtime_ms: number } | null> {
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > CANVAS_LIMITS.artifactBytes) return null;
      const cached = artifactCache.get(file);
      if (cached !== undefined && cached.size === info.size && cached.mtime === info.mtimeMs) return { sha256: cached.sha, size: info.size, mtime_ms: info.mtimeMs };
      const sha = sha256(await readFile(file));
      artifactCache.set(file, { size: info.size, mtime: info.mtimeMs, sha });
      return { sha256: sha, size: info.size, mtime_ms: info.mtimeMs };
    } catch {
      return null;
    }
  }

  // ---- feedback normalization (FQ UICanvasFeedbackItem.init) -------------------------------

  function itemFrom(input: Record<string, unknown>, at: string): Omit<CanvasFeedbackItem, "id"> | null {
    const kind = input["kind"];
    if (kind !== "chat" && kind !== "edits" && kind !== "finish") return invalid("item kind must be chat, edits, or finish");
    const text = clip(typeof input["text"] === "string" ? input["text"].trim() : "", CANVAS_LIMITS.textChars);
    if (kind === "chat" && text === "") return null;
    const item: Omit<CanvasFeedbackItem, "id"> = { kind, text, at };
    const anchor = input["anchor"];
    if (typeof anchor === "object" && anchor !== null) {
      const a = anchor as Record<string, unknown>;
      item.anchor = {
        selector: clip(String(a["selector"] ?? ""), 500),
        tag: clip(String(a["tag"] ?? ""), 60),
        snippet: clip(String(a["snippet"] ?? ""), 200),
        ...(typeof a["size"] === "object" && a["size"] !== null
          ? { size: { width: Math.trunc(Number((a["size"] as Record<string, unknown>)["width"]) || 0), height: Math.trunc(Number((a["size"] as Record<string, unknown>)["height"]) || 0) } }
          : {}),
      };
    }
    if (Array.isArray(input["pendingEdits"])) {
      item.pendingEdits = input["pendingEdits"].slice(0, CANVAS_LIMITS.pendingEditsKept).map((line) => clip(String(line), CANVAS_LIMITS.pendingEditChars));
    }
    if (Array.isArray(input["edits"])) {
      item.edits = normalizeEdits(input["edits"]);
      item.editCount = item.edits.length;
    }
    const viewport = input["viewport"];
    if (typeof viewport === "object" && viewport !== null) {
      const v = viewport as Record<string, unknown>;
      item.viewport = { preset: clip(String(v["preset"] ?? "custom"), 32), width: Math.trunc(Number(v["width"]) || 0), height: Math.trunc(Number(v["height"]) || 0) };
    }
    return item;
  }

  // ---- uploads ---------------------------------------------------------------------------------

  function sweepUploads(): void {
    for (const [id, upload] of uploads) if (now() - upload.at > UPLOAD_TTL_MS) uploads.delete(id);
  }

  function takeUpload(key: string, spec: Record<string, unknown>): { html: string; edits: unknown[] } {
    const id = spec["upload_id"];
    const upload = typeof id === "string" ? uploads.get(id) : undefined;
    const incomplete = (message: string): never => invalid(message, { reason: "upload_incomplete" });
    if (upload === undefined || upload.key !== key) return incomplete("no staged upload with that upload_id for this canvas; send its canvas.upload chunks again");
    if (upload.chunks.some((chunk) => chunk === undefined)) return incomplete(`upload ${String(id)} is missing chunks; send them again`);
    const bytes = Buffer.concat(upload.chunks as Buffer[]);
    if (bytes.length !== spec["bytes"] || sha256(bytes) !== spec["sha256"]) return incomplete(`upload ${String(id)} does not match its size and SHA-256; send it again`);
    uploads.delete(id as string);
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      return invalid("the upload is not JSON {html, edits}");
    }
    const p = parsed as Record<string, unknown>;
    if (typeof p !== "object" || p === null || typeof p["html"] !== "string") return invalid("the upload must be JSON with an html string");
    if (Buffer.byteLength(p["html"], "utf8") > CANVAS_LIMITS.snapshotBytes) return invalid("the HTML snapshot exceeds 6 MB", { reason: "too_large" });
    return { html: p["html"], edits: Array.isArray(p["edits"]) ? p["edits"] : [] };
  }

  async function writeExport(artifact: string, html: string, edits: unknown[], viewport: CanvasFeedbackItem["viewport"], kind: string): Promise<{ html: string; edits: string }> {
    const paths = exportPaths(artifact);
    await writeAtomic(paths.html, html);
    const record: Record<string, unknown> = { artifact, kind, at: timestamp(now()), edits: normalizeEdits(edits) };
    if (viewport !== undefined) record["viewport"] = viewport;
    await writeAtomic(paths.edits, `${JSON.stringify(record, null, 2)}\n`);
    return paths;
  }

  function libraryPath(artifact: string): string {
    const base = basename(artifact).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "") || "canvas.html";
    return `prototypes/${base}`;
  }

  async function commitLibrary(task: CanvasTaskRow, session: CanvasSessionFile, exportHtml: string): Promise<CanvasLibrary> {
    const at = timestamp(now());
    try {
      const outcome = await library({ task_id: task.id, kind: "prototype", relative_path: libraryPath(session.file), path: exportHtml, label: clip(session.title || basename(session.file), 120) });
      trace("canvas.library", { key: session.key, status: outcome.status });
      return { ...outcome, at };
    } catch (error) {
      return { status: "failed", artifact_id: null, reason: clip((error as Error).message ?? String(error), 1000), at };
    }
  }

  // ---- the rows ---------------------------------------------------------------------------------

  return {
    async open(request, body) {
      const fields = ["task", "path", "viewport", "title", "reopen", "agent_name"];
      return receipted("canvas.open", body, fields, request.role, async () => {
        const task = (await callerTask(request, body, true))!;
        const file = await checkedArtifact(body["path"]);
        const viewportRaw = typeof body["viewport"] === "string" ? body["viewport"] : null;
        const viewport = viewportRaw === null ? null : parseViewport(viewportRaw);
        if (viewportRaw !== null && viewport === null) return invalid(`viewport must be mobile, desktop, custom, or WxH (got ${viewportRaw})`, { reason: "viewport" });
        const key = canvasKey(file);
        const title = typeof body["title"] === "string" ? clip(body["title"].trim(), CANVAS_LIMITS.titleChars) : "";
        const agentName = typeof body["agent_name"] === "string" && body["agent_name"].trim() !== "" ? clip(body["agent_name"].trim(), CANVAS_LIMITS.agentNameChars) : null;
        return update(task, key, (existing) => {
          if (existing !== null && existing.status === "ended" && existing.ended_by === "user" && body["reopen"] !== true) {
            return { session: null, result: { refused: true, session: existing } };
          }
          const wasEnded = existing?.status === "ended";
          const at = timestamp(now());
          const next: CanvasSessionFile = existing ?? {
            key, file, task_id: task.id, task_key: task.key, title: "", viewport: "desktop", status: "open", ended_by: null,
            created_at: at, updated_at: at, revision: 0, chat: [], pending: [], feedback_counter: 0, delivered_through: 0, agent_name: null, activity: null, library: null,
          };
          if (title !== "") next.title = title;
          if (viewport !== null) next.viewport = viewportSpec(viewport);
          if (agentName !== null) next.agent_name = agentName;
          next.status = next.pending.length > 0 ? "feedback" : "open";
          next.ended_by = null;
          if (wasEnded) next.library = null;
          trace("canvas.open", { key, task: task.key, reopened: wasEnded });
          // update() stamps the revision on `next` before it writes, so the answer carries it.
          return { session: next, result: { refused: false, session: next } };
        }).then(async ({ refused, session }) => ({ status: refused ? "user-ended" : "open", session: await viewOf(task, session) }));
      });
    },

    async list(request, body) {
      const task = await callerTask(request, body, false);
      let folders: string[];
      if (task !== null) folders = [task.key];
      else {
        try {
          // KAI-156 lane F: skip a rekeyed task's old-name link, or its canvases would list twice.
          folders = (await readdir(join(support, "tasks"), { withFileTypes: true })).filter((d) => !d.isSymbolicLink()).map((d) => d.name).filter((name) => TASK_KEY.test(name));
        } catch {
          folders = [];
        }
      }
      const sessions: { session: CanvasSessionFile; folder: string }[] = [];
      for (const folder of folders) {
        let names: string[];
        try {
          names = await readdir(join(support, "tasks", folder, "canvas"));
        } catch {
          continue;
        }
        for (const name of names) {
          if (!/^[a-f0-9]{12}\.json$/.test(name)) continue;
          try {
            const session = await readSession(join(support, "tasks", folder, "canvas", name));
            if (session !== null) sessions.push({ session, folder });
          } catch {
            trace("canvas.unreadable", { folder, name });
          }
        }
      }
      sessions.sort((a, b) => (a.session.created_at < b.session.created_at ? 1 : a.session.created_at > b.session.created_at ? -1 : 0));
      const out = [];
      for (const { session: s, folder } of sessions) {
        if (body["pending_only"] === true && s.pending.length === 0) continue;
        out.push({
          key: s.key, file: s.file, task_id: s.task_id, task_key: s.task_key, title: s.title, status: s.status, pending: s.pending.length,
          presence: view(s, 0).presence, viewer: viewerVisible(s.key) ? "visible" : "hidden", revision: s.revision, updated_at: s.updated_at,
          draft_revision: await draftRevision({ id: s.task_id, key: folder, project_id: "" }, s.key),
        });
      }
      return { sessions: out };
    },

    async get(request, body) {
      const { task, key } = await keyed(request, body);
      return { session: await viewOf(task, await load(task, key)) };
    },

    async read(request, body) {
      const { task, key } = await keyed(request, body);
      const session = await load(task, key);
      const offset = typeof body["offset"] === "number" ? body["offset"] : 0;
      let info;
      try {
        info = await lstat(session.file);
      } catch {
        return notFound(`artifact not found: ${session.file}`, { reason: "missing" });
      }
      if (!info.isFile()) return invalid(`${session.file} is not a regular file`, { reason: "not_regular" });
      if (info.size > CANVAS_LIMITS.artifactBytes) return invalid(`${session.file} is larger than the canvas limit`, { reason: "too_large" });
      const bytes = await readFile(session.file);
      const mtime = info.mtimeMs;
      if (offset > bytes.length) return invalid("offset is past the end of the artifact");
      const page = bytes.subarray(offset, offset + CANVAS_LIMITS.pageBytes);
      return { data_base64: page.toString("base64"), offset, length: page.length, size: bytes.length, sha256: sha256(bytes), mtime_ms: mtime };
    },

    async watch(request, body) {
      const { task, key } = await keyed(request, body);
      const since = typeof body["revision"] === "number" ? body["revision"] : -1;
      const known = typeof body["artifact_sha256"] === "string" ? body["artifact_sha256"] : null;
      const knownDraft = typeof body["draft_revision"] === "number" ? body["draft_revision"] : null;
      const wait = Math.min(typeof body["wait_ms"] === "number" ? body["wait_ms"] : 0, CANVAS_LIMITS.waitMs);
      const p = presenceFor(key);
      p.viewers += 1;
      p.viewerAt = now();
      const deadline = now() + wait;
      try {
        for (;;) {
          const session = await load(task, key);
          const artifact = await artifactStat(session.file);
          const draft = await draftRevision(task, key);
          const differs = session.revision !== since || (known !== null && (artifact?.sha256 ?? null) !== known) || (knownDraft !== null && draft !== knownDraft);
          if (differs || closed || now() >= deadline) return { changed: differs, session: view(session, CANVAS_LIMITS.chatReturned, draft), artifact };
          // Wake on a session write, or re-stat the artifact for the agent's own edits.
          await changed(key, Math.min(artifactPollMs, deadline - now()));
        }
      } finally {
        p.viewers -= 1;
        p.viewerAt = now();
      }
    },

    async await(request, body) {
      const { task, key } = await keyed(request, body);
      const wait = Math.min(typeof body["wait_ms"] === "number" ? body["wait_ms"] : 0, CANVAS_LIMITS.waitMs);
      const p = presenceFor(key);
      const deadline = now() + wait;
      let parked = false;
      const park = () => {
        if (!parked) {
          parked = true;
          p.parked += 1;
          notify(key); // the viewer's watch shows "listening" at once
        }
      };
      try {
        for (;;) {
          const session = await load(task, key);
          if (session.pending.length > 0) {
            const through = Math.max(...session.pending.map((item) => itemNumber(item.id)));
            return { status: "feedback", items: session.pending, through, session_ended: session.status === "ended", ended_by: session.ended_by, file: session.file };
          }
          if (session.status === "ended") return { status: "ended", items: [], through: session.delivered_through, session_ended: true, ended_by: session.ended_by, file: session.file };
          if (closed || now() >= deadline) return { status: "waiting", items: [], through: session.delivered_through, session_ended: false, ended_by: null, file: session.file };
          park();
          await changed(key, deadline - now());
        }
      } finally {
        if (parked) p.parked -= 1;
        p.lastListenerAt = now();
        if (parked) notify(key);
      }
    },

    async ack(request, body) {
      return receipted("canvas.ack", body, ["task", "key", "through"], request.role, async () => {
        const { task, key } = await keyed(request, body);
        const through = body["through"] as number;
        const { session, removed } = await update(task, key, (s) => {
          if (s === null) return notFound(`no canvas session ${key}`, { reason: "no_session" });
          const keep = s.pending.filter((item) => itemNumber(item.id) > through);
          const gone = s.pending.length - keep.length;
          if (gone > 0) {
            s.pending = keep;
            s.delivered_through = Math.max(s.delivered_through, through);
            if (s.status !== "ended") {
              s.status = keep.length > 0 ? "feedback" : "open";
              s.activity = { state: "thinking", at: timestamp(now()) };
            }
          }
          return { session: s, result: { session: s, removed: gone } };
        });
        // The receipt stores this answer, so a replayed ack reports the same count.
        return { removed, session: await viewOf(task, session) };
      });
    },

    async reply(request, body) {
      return receipted("canvas.reply", body, ["task", "key", "text"], request.role, async () => {
        const { task, key } = await keyed(request, body);
        const text = clip(String(body["text"] ?? "").trim(), CANVAS_LIMITS.textChars);
        if (text === "") return invalid("text must not be empty");
        const session = await update(task, key, (s) => {
          if (s === null) return notFound(`no canvas session ${key}`, { reason: "no_session" });
          s.chat = [...s.chat, { role: "agent" as const, kind: "chat" as const, text, at: timestamp(now()) }].slice(-CANVAS_LIMITS.chatKept);
          s.activity = null;
          return { session: s, result: s };
        });
        return { session: await viewOf(task, session) };
      });
    },

    async typing(request, body) {
      const { task, key } = await keyed(request, body);
      const state = body["state"];
      if (state !== "thinking" && state !== "typing" && state !== "idle") return invalid("state must be thinking, typing, or idle");
      const session = await update(task, key, (s) => {
        if (s === null) return notFound(`no canvas session ${key}`, { reason: "no_session" });
        // Idempotent by (key, state): a repeat only refreshes the timestamp of a live state.
        s.activity = state === "idle" ? null : { state, at: timestamp(now()) };
        return { session: s, result: s };
      });
      return { presence: view(session, 0).presence };
    },

    async upload(request, body) {
      const { key } = await keyed(request, body);
      sweepUploads();
      const id = body["upload_id"] as string;
      const count = body["count"] as number;
      const index = body["index"] as number;
      if (index >= count) return invalid("index must be below count");
      let upload = uploads.get(id);
      if (upload === undefined) {
        if (uploads.size >= MAX_UPLOADS) return failWith(kspError("E_BUSY", "too many canvas uploads in flight; finish or wait"));
        uploads.set(id, (upload = { key, count, chunks: new Array<Buffer | undefined>(count).fill(undefined), bytes: 0, at: now() }));
      }
      if (upload.key !== key || upload.count !== count) return invalid("upload_id was started for another canvas or count");
      const chunk = Buffer.from(String(body["data_base64"]), "base64");
      if (chunk.length === 0 || chunk.length > CANVAS_LIMITS.pageBytes) return invalid(`a chunk carries 1 to ${CANVAS_LIMITS.pageBytes} bytes`);
      const previous = upload.chunks[index];
      const total = upload.bytes - (previous?.length ?? 0) + chunk.length;
      if (total > CANVAS_LIMITS.uploadBytes) {
        uploads.delete(id);
        return invalid(`the upload exceeds ${CANVAS_LIMITS.uploadBytes} bytes`, { reason: "too_large" });
      }
      upload.chunks[index] = chunk;
      upload.bytes = total;
      upload.at = now();
      return { received: upload.chunks.filter((c) => c !== undefined).length, count };
    },

    async feedback(request, body) {
      return receipted("canvas.feedback", body, ["task", "key", "items", "upload", "end"], request.role, async () => {
        const { task, key } = await keyed(request, body);
        const session = await load(task, key);
        if (session.status === "ended") return failWith(kspError("E_REFUSED", "the canvas session already ended", { reason: "ended" }));
        const at = timestamp(now());
        const inputs = (body["items"] as Record<string, unknown>[]).map((input) => itemFrom(input, at)).filter((item): item is Omit<CanvasFeedbackItem, "id"> => item !== null);
        const exporting = inputs.find((item) => item.kind === "finish") ?? inputs.find((item) => item.kind === "edits");
        if (body["upload"] !== undefined) {
          if (exporting === undefined) return invalid("an upload belongs to an edits or finish item");
          const snapshot = takeUpload(key, body["upload"] as Record<string, unknown>);
          const paths = await writeExport(session.file, snapshot.html, snapshot.edits, exporting.viewport, exporting.kind);
          exporting.exportPath = paths.html;
          exporting.editsPath = paths.edits;
          if (exporting.edits === undefined) {
            exporting.edits = normalizeEdits(snapshot.edits);
            exporting.editCount = exporting.edits.length;
          }
          if (exporting.kind === "finish") exporting.library = await commitLibrary(task, session, paths.html);
        }
        if (exporting?.edits !== undefined && exporting.pendingEdits === undefined && exporting.edits.length > 0) {
          exporting.pendingEdits = exporting.edits.map((edit) => summarizeEdit(edit)).filter((line) => line !== "").slice(0, CANVAS_LIMITS.pendingEditsKept).map((line) => clip(line, CANVAS_LIMITS.pendingEditChars));
        }
        const finishing = inputs.some((item) => item.kind === "finish");
        const ending = finishing || body["end"] === true;
        const queued: CanvasFeedbackItem[] = [];
        const next = await update(task, key, (s) => {
          if (s === null) return notFound(`no canvas session ${key}`, { reason: "no_session" });
          if (s.status === "ended") return failWith(kspError("E_REFUSED", "the canvas session already ended", { reason: "ended" }));
          for (const input of inputs) {
            s.feedback_counter += 1;
            const item: CanvasFeedbackItem = { id: `fb-${s.feedback_counter}`, ...input };
            queued.push(item);
            s.pending.push(item);
            s.chat.push({ role: "user", kind: item.kind, text: chatLine(item), at: item.at });
          }
          s.pending = s.pending.slice(-CANVAS_LIMITS.pendingKept);
          s.chat = s.chat.slice(-CANVAS_LIMITS.chatKept);
          if (ending) {
            s.status = "ended";
            s.ended_by = "user";
            s.activity = null;
          } else if (s.pending.length > 0) s.status = "feedback";
          const finish = queued.find((item) => item.kind === "finish");
          if (finish?.library !== undefined) s.library = finish.library;
          return { session: s, result: s };
        });
        trace("canvas.feedback", { key, items: queued.map((item) => item.kind), ended: ending });
        // KAI-119: the agent now has these edits; the draft that held them is done.
        if (queued.some((item) => item.kind === "edits" || item.kind === "finish")) await clearDraft(task, key);
        return { session: await viewOf(task, next), items: queued };
      });
    },

    async end(request, body) {
      return receipted("canvas.end", body, ["task", "key", "by"], request.role, async () => {
        const { task, key } = await keyed(request, body);
        const by = request.role === "hook" ? "agent" : body["by"] === "user" ? "user" : "agent";
        const session = await update(task, key, (s) => {
          if (s === null) return notFound(`no canvas session ${key}`, { reason: "no_session" });
          s.status = "ended";
          s.ended_by = by;
          s.activity = null;
          return { session: s, result: s };
        });
        return { session: await viewOf(task, session) };
      });
    },

    async draftGet(request, body) {
      const { task, key } = await keyed(request, body);
      await load(task, key);
      return { draft: await readDraft(task, key) };
    },

    async draftPut(request, body) {
      const fields = ["task", "key", "edits", "viewport", "note", "artifact_sha256", "surface"];
      return receipted("canvas.draft.put", body, fields, request.role, async () => {
        const { task, key } = await keyed(request, body);
        const normalized = normalizeDraft(body);
        if (!normalized.ok) return invalid(normalized.reason, { reason: "draft" });
        const path = draftPath(task, key);
        const draft = await withLock(sessionPath(task, key), async () => {
          const session = await readSession(sessionPath(task, key));
          if (session === null) return notFound(`no canvas session ${key} in ${task.key}`, { reason: "no_session" });
          if (session.status === "ended") return failWith(kspError("E_REFUSED", "the canvas session already ended", { reason: "ended" }));
          const previous = (await readDraft(task, key))?.revision ?? 0;
          const next: CanvasDraft = { ...normalized.draft, revision: nextDraftRevision(previous, now()), updated_at: timestamp(now()) };
          await writeAtomic(path, `${JSON.stringify(next)}\n`);
          draftRevisions.set(path, next.revision);
          return next;
        });
        notify(key);
        return { draft };
      });
    },

    async frame(request, body) {
      const { task, key } = await keyed(request, body);
      await load(task, key);
      const issued = await tokens.issue("frame", task, key);
      return { path: `/canvas/frame/${issued.token}/index.html`, expires_at: timestamp(issued.expires_at) };
    },

    async browser(request, body) {
      return receipted("canvas.browser", body, ["task", "key", "open"], request.role, async () => {
        const { task, key } = await keyed(request, body);
        await load(task, key);
        if (options.browser === undefined) return failWith(kspError("E_INTERNAL", "this kairosd has no browser canvas server"));
        const origin = await options.browser();
        const issued = await tokens.issue("browser", task, key);
        const url = `${origin}/canvas/b/${issued.token}/`;
        if (body["open"] !== true) return { url };
        try {
          await openUrl(url);
          return { url, opened: true };
        } catch (error) {
          trace("canvas.browser.open_failed", { key, message: clip((error as Error).message ?? String(error), 200) });
          return { url, opened: false };
        }
      });
    },

    async serveFrame(token) {
      const record = await tokens.verify(token, "frame");
      if (record === null) return notFoundAnswer();
      const task = { id: record.task_id, key: record.task_key, project_id: "" };
      let session: CanvasSessionFile | null;
      try {
        session = await readSession(sessionPath(task, record.key));
      } catch {
        session = null;
      }
      if (session === null || session.task_id !== record.task_id) return notFoundAnswer();
      try {
        const info = await lstat(session.file);
        if (!info.isFile() || info.size > CANVAS_LIMITS.artifactBytes) return notFoundAnswer("The mockup file is missing, not a regular file, or too large.");
        const html = (await readFile(session.file)).toString("utf8");
        return { status: 200, headers: frameHeaders(), body: frameHtml(html) };
      } catch {
        return notFoundAnswer("The mockup file is missing.");
      }
    },

    async browserSession(token) {
      return tokens.verify(token, "browser");
    },

    close() {
      closed = true;
      for (const key of [...waiters.keys()]) notify(key);
    },
  };

}
