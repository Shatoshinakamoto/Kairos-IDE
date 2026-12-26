// KAI-110 lane 1: `development.get` and `development.mutate` (development.schema.json), plus the
// reconcile kairosd runs on task events. The file effect comes first, then the receipt commit,
// which also appends `development.updated` when the file changed (files-api/service.ts pattern,
// M4 section 7). Refusals answer E_REFUSED with details.code a DevelopmentErrorCode and Focus
// Queue's message; bad input answers E_INVALID_ARGUMENT.
import { statSync } from "node:fs";
import { join } from "node:path";
import { inputHash, kspError, KSP_LIMITS, type Role } from "@kairos/ksp/ksp";
import { PROJECT_ID_PATTERN } from "@kairos/context";
import { OPEN_TASK_STATUSES } from "@kairos/domain";
import {
  DEVELOPMENT_PHASES,
  DevelopmentInputError,
  DevelopmentProcessError,
  acceptCriteria,
  addModule,
  currentTaskKey,
  artifactsOf,
  fileNameForArtifact,
  link,
  reconcile,
  setArtifactChecked,
  setArtifactName,
  setDependencies,
  setEnabled,
  setModuleReviewOrder,
  setModuleStatus,
  setPhase,
  setPlanningGuidelines,
  setStepStatus,
  stepsIn,
  trackModuleFile,
  unlink,
  type DevelopmentModuleReviewOrder,
  type DevelopmentModuleStatus,
  type DevelopmentPhase,
  type DevelopmentProcess,
  type DevelopmentStepStatus,
  type DevelopmentTicket,
} from "@kairos/domain/development";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure } from "../ksp/handlers.js";
import type { ConceptRecorder } from "./concept-recorder.js";
import { discoverModuleFiles, primaryModuleFolder } from "./module-files.js";
import {
  DEVELOPMENT_PROJECT_QUERY,
  DEVELOPMENT_RECEIPT_QUERY,
  DEVELOPMENT_RECORD_COMMAND,
  DEVELOPMENT_TICKETS_QUERY,
  DEVELOPMENT_UPDATED_APPLY,
  type DevelopmentUpdatedPayload,
  type ProjectRow,
  type TicketRow,
} from "./storage.js";
import { DevelopmentStorageRedirected, type DevelopmentStoreInternal } from "./store.js";
import { leavesFolder } from "./tools/files.js";

export interface DevelopmentStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  apply(name: string, args: unknown): Promise<unknown>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export interface DevelopmentService {
  get(body: Record<string, unknown>): Promise<object>;
  mutate(body: Record<string, unknown>, role: Role): Promise<object>;
  /** Reconciles an enabled process against the project's tasks; writes and emits only on change. */
  reconcileProject(projectId: string): Promise<boolean>;
  /** The task facts the process needs, for every task of a project. */
  tickets(projectId: string): Promise<DevelopmentTicket[]>;
  /** Appends unrecorded concept prompts (Kairos's concept step); never throws. */
  recordConcept(projectId: string): Promise<number>;
}

export interface DevelopmentServiceOptions {
  store: DevelopmentStoreInternal;
  storage: DevelopmentStorage;
  machineId: string | null;
  now?: () => number;
  trace?: (event: string, fields: object) => void;
  /** The concept recorder, run on get and on task-event reconciles. Optional. */
  concept?: ConceptRecorder;
}

const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const notFound = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_NOT_FOUND", message, details));

/** Maps a domain or store error to its KSP answer; anything else propagates. */
export function developmentFailure(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  if (error instanceof DevelopmentProcessError) return failWith(kspError("E_REFUSED", error.message, { code: error.code, ...error.detail }));
  if (error instanceof DevelopmentInputError) return invalid(error.message);
  if (error instanceof DevelopmentStorageRedirected) return failWith(kspError("E_PATH_SYMLINK", error.message));
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused the development command", e.details));
  throw error;
}

const OPEN = new Set<string>(OPEN_TASK_STATUSES);
const string = (value: unknown, field: string): string => (typeof value === "string" && value.length > 0 ? value : invalid(`${field} must be a non-empty string`));
const bool = (value: unknown, field: string): boolean => (typeof value === "boolean" ? value : invalid(`${field} must be true or false`));

const isRegularFile = (path: string): boolean => {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
};

/** A project file named by `fileNameForArtifact`, which may hold subfolders but never leaves the project. */
function projectFileExists(projectDir: string, file: string): boolean {
  if (leavesFolder(file)) return false; // SECURITY: "..\" leaves the folder on Windows, too (CWE-22).
  return isRegularFile(join(projectDir, file));
}

const eventOf = (projectId: string, process: DevelopmentProcess): DevelopmentUpdatedPayload => ({ project_id: projectId, enabled: process.enabled, phase: process.currentPhase });

export function createDevelopmentService(options: DevelopmentServiceOptions): DevelopmentService {
  const { store, storage } = options;
  const now = options.now ?? Date.now;
  const trace = options.trace ?? (() => {});

  async function project(projectId: unknown): Promise<{ id: string; name: string; repository: string | null }> {
    if (typeof projectId !== "string" || !PROJECT_ID_PATTERN.test(projectId)) return invalid("project_id must be a project id");
    const row = await storage.query<ProjectRow>(DEVELOPMENT_PROJECT_QUERY, { project_id: projectId, machine_id: options.machineId });
    if (row.project === null) return notFound(`project ${projectId} does not exist`, { project_id: projectId });
    return { id: projectId, name: row.project.name, repository: row.repository_path };
  }

  async function tickets(projectId: string): Promise<DevelopmentTicket[]> {
    const rows = await storage.query<TicketRow[]>(DEVELOPMENT_TICKETS_QUERY, { project_id: projectId });
    return rows.map((row) => ({
      id: row.key.toUpperCase(),
      title: row.title,
      summary: row.summary ?? "",
      status: row.status,
      isOpen: OPEN.has(row.status),
      updatedAt: new Date(row.updated_at).toISOString(),
    }));
  }

  /** The concept record never fails a get or a reconcile: a failure is traced. */
  async function recordConcept(projectId: string): Promise<number> {
    if (options.concept === undefined) return 0;
    try {
      return await options.concept.record(projectId);
    } catch (error) {
      trace("development.concept_failed", { project_id: projectId, message: (error as Error).message });
      return 0;
    }
  }

  async function emit(projectId: string, process: DevelopmentProcess): Promise<void> {
    await storage.apply(DEVELOPMENT_UPDATED_APPLY, { event: eventOf(projectId, process) });
  }

  /**
   * Reconcile an enabled process; returns the process after it (null when no file). The tickets are
   * read inside the file lock (KAI-110 lane 5): a list read before it could predate tasks a Focus
   * Queue import committed with its links, and reconcile would drop those links.
   */
  async function reconciled(projectId: string): Promise<{ process: DevelopmentProcess | null; changed: boolean }> {
    const current = await store.load(projectId);
    if (current === null || !current.enabled) return { process: current, changed: false };
    const result = await store.mutateQuiet(projectId, async (p) => {
      if (p.enabled) reconcile(p, await tickets(projectId));
    });
    if (result.written) await emit(projectId, result.process);
    return { process: result.process, changed: result.written };
  }

  // ------------------------------------------------------------------ mutate: replay, effect, receipt
  const commandLocks = new Map<string, Promise<void>>();
  async function withCommandLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = commandLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    commandLocks.set(key, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (commandLocks.get(key) === next) commandLocks.delete(key);
    }
  }
  type ReceiptRow = { command_type: string; input_hash: string; result_json: string; committed_at: number };
  const receiptRow = (id: string) => storage.query<ReceiptRow | null>(DEVELOPMENT_RECEIPT_QUERY, { command_id: id });
  function answer(row: ReceiptRow, meta: CommandMeta, replayed: boolean): object {
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) {
      return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
    }
    return {
      ...(JSON.parse(row.result_json) as Record<string, unknown>),
      receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed },
    };
  }

  /** Applies one op to the process in place. Async work (task lookup, module discovery) happens before. */
  async function prepare(projectId: string, projectName: string, repository: string | null, op: Record<string, unknown>): Promise<(p: DevelopmentProcess) => void> {
    const projectDir = store.projectDir(projectId);
    // KAI-156 lane F: a former key (task_key_aliases) names the same task as its current key, so an
    // op naming ECC-001 links, unlinks or orders ECX-001; the process holds current keys (store.load).
    const aliases = await store.keyAliases(projectId);
    const current = (key: string): string => currentTaskKey(aliases, key);
    // Focus Queue's CLI refusal for a task key the project's dashboard does not hold.
    const requireTasks = async (keys: readonly string[]): Promise<void> => {
      const known = new Set((await tickets(projectId)).map((t) => t.id));
      const unknown = keys.map((k) => k.toUpperCase()).find((k) => !known.has(k));
      if (unknown !== undefined) notFound(`${unknown} is not a task in ${projectName}.`, { task_key: unknown });
    };
    const exists = (file: string) => projectFileExists(projectDir, file);
    switch (op["kind"]) {
      case "set_enabled": {
        const enabled = bool(op["enabled"], "op.enabled");
        return (p) => setEnabled(p, enabled);
      }
      case "set_planning_guidelines": {
        const enabled = bool(op["enabled"], "op.enabled");
        return (p) => setPlanningGuidelines(p, enabled);
      }
      case "set_phase": {
        const phase = op["phase"] as DevelopmentPhase;
        if (!(DEVELOPMENT_PHASES as readonly unknown[]).includes(phase)) return invalid("op.phase is not a development phase");
        return (p) => setPhase(p, phase);
      }
      case "set_step_status": {
        const step = string(op["step"], "op.step");
        const status = op["status"] as DevelopmentStepStatus;
        const note = typeof op["note"] === "string" ? op["note"] : null;
        return (p) => setStepStatus(p, step, status, note);
      }
      case "set_artifact_checked": {
        const step = string(op["step"], "op.step");
        const artifact = string(op["artifact"], "op.artifact");
        const checked = bool(op["checked"], "op.checked");
        return (p) => setArtifactChecked(p, step, artifact, checked, exists);
      }
      case "link": {
        const key = current(string(op["task_key"], "op.task_key"));
        const step = op["step"] === null ? null : string(op["step"], "op.step");
        const module = typeof op["module"] === "string" ? op["module"] : null;
        await requireTasks([key]);
        return (p) => link(p, key, step, module);
      }
      case "unlink": {
        const key = current(string(op["task_key"], "op.task_key"));
        return (p) => unlink(p, key);
      }
      case "set_dependencies": {
        const key = current(string(op["task_key"], "op.task_key"));
        const prereqs = Array.isArray(op["prerequisites"]) ? (op["prerequisites"] as unknown[]).map((v, i) => string(v, `op.prerequisites[${i}]`)).map((k) => (k.trim() === "" ? k : current(k.trim()))) : invalid("op.prerequisites must be a list");
        await requireTasks([key, ...prereqs.filter((k) => k.trim() !== "")]);
        return (p) => setDependencies(p, key, prereqs);
      }
      case "add_module": {
        const name = string(op["name"], "op.name");
        const file = typeof op["file"] === "string" ? op["file"] : null;
        return (p) => void addModule(p, name, file);
      }
      case "track_module_file": {
        const name = string(op["file"], "op.file");
        const found = (await discoverModuleFiles(projectDir, repository)).find((f) => f.file === name);
        if (found === undefined) return notFound(`${name} is not in the project's module folders.`, { file: name });
        return (p) => trackModuleFile(p, { fileName: found.file, moduleID: found.module_id ?? null, title: found.title });
      }
      case "set_module_status": {
        const id = string(op["module_id"], "op.module_id");
        const status = op["status"] as DevelopmentModuleStatus;
        return (p) => setModuleStatus(p, id, status);
      }
      case "accept_criteria": {
        const id = string(op["module_id"], "op.module_id");
        return (p) => acceptCriteria(p, id);
      }
      case "set_module_review_order": {
        const order = op["order"] as DevelopmentModuleReviewOrder;
        return (p) => setModuleReviewOrder(p, order);
      }
      case "set_artifact_name": {
        const artifact = string(op["artifact"], "op.artifact");
        const file = op["file"] === null ? null : string(op["file"], "op.file");
        return (p) => setArtifactName(p, artifact, file);
      }
      default:
        return invalid(`op.kind ${String(op["kind"])} is not a development operation`);
    }
  }

  return {
    tickets,
    async get(body) {
      try {
        const { id, name, repository } = await project(body["project_id"]);
        const { process } = await reconciled(id);
        const list = await tickets(id);
        await recordConcept(id);
        const projectDir = store.projectDir(id);
        const artifacts = [];
        for (const phase of DEVELOPMENT_PHASES) {
          for (const step of stepsIn(phase)) {
            for (const artifact of artifactsOf(process, step)) {
              const file = fileNameForArtifact(process, artifact);
              artifacts.push({ artifact, file, step_id: step.id, exists: projectFileExists(projectDir, file), checked: process?.steps[step.id]?.checkedArtifacts.includes(artifact) ?? false });
            }
          }
        }
        const moduleFiles = await discoverModuleFiles(projectDir, repository, process?.modules ?? []);
        const moduleFolder = await primaryModuleFolder(projectDir, repository);
        return { project_id: id, project_name: name, process, project_dir: projectDir, module_folder: moduleFolder, artifacts, module_files: moduleFiles, tickets: list };
      } catch (error) {
        return developmentFailure(error);
      }
    },

    async mutate(raw, role) {
      const commandId = raw["command_id"];
      if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return invalid("command_id must be a lowercase UUIDv7");
      const meta: CommandMeta = { command_id: commandId, command_type: "development.mutate", input_hash: inputHash({ project_id: raw["project_id"], op: raw["op"] }), client_role: role };
      return withCommandLock(commandId, async () => {
        try {
          const prior = await receiptRow(commandId);
          if (prior !== null) return answer(prior, meta, true);
          const minted = Number.parseInt(commandId.slice(0, 8) + commandId.slice(9, 13), 16);
          const at = now();
          if (minted > at + 24 * 3_600_000) return invalid("command_id is more than 24 hours in the future");
          if (at - minted > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));
          const { id, name, repository } = await project(raw["project_id"]);
          const op = raw["op"];
          if (typeof op !== "object" || op === null || Array.isArray(op)) return invalid("op must be an object");
          const apply = await prepare(id, name, repository, op as Record<string, unknown>);
          const result = await store.mutateQuiet(id, apply);
          const event = result.written ? eventOf(id, result.process) : null;
          let outcome: CommandOutcome;
          try {
            outcome = await storage.command(DEVELOPMENT_RECORD_COMMAND, { result: { process: result.process }, event }, meta);
          } catch (error) {
            if ((error as { code?: string }).code !== "S_CONFLICT") throw error;
            const committed = await receiptRow(commandId);
            if (committed !== null) return answer(committed, meta, true);
            throw error;
          }
          if (!("result" in outcome)) throw new Error("a development command must commit an ordinary receipt");
          const row = await receiptRow(commandId);
          if (row === null) throw new Error("development command committed without its receipt");
          trace("development.mutated", { project_id: id, kind: (op as Record<string, unknown>)["kind"], written: result.written });
          return answer(row, meta, outcome.replayed);
        } catch (error) {
          return developmentFailure(error);
        }
      });
    },

    async reconcileProject(projectId) {
      const { changed } = await reconciled(projectId);
      if (changed) trace("development.reconciled", { project_id: projectId });
      await recordConcept(projectId);
      return changed;
    },
    recordConcept,
  };
}
