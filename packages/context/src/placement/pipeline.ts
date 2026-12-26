// Reference P4 stages and the pluggable pipeline runner (M6 sections 4.2 to 4.4).
// This is the placer interface KAI-009's harness drives. It deliberately has no
// production `classify`: that is the Phase 1 engine (outline 1.5). A placer
// that omits `classify` rejects every capture item with R_NOT_DURABLE.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { leavesRoot, openNoFollow } from "../open-no-follow.js";
import { replaceFile } from "../replace-file.js";
import { appendedContent, characters, checkFactText, containsLine, isScope, storedLine, TARGET_ID_PATTERN } from "./rules.js";
import type {
  BudgetedFact,
  CaptureItem,
  Classification,
  PlacementContext,
  PlacementReceipt,
  PlacementStages,
  PlaceRequest,
  Placer,
  ReceiptCode,
  ReceiptOutcome,
  ReceiptStage,
  Scope,
  StageResult,
  ValidFact,
  WriteResult,
} from "./types.js";

export const MAX_WRITE_ATTEMPTS = 3;

/** A project ID is one path segment: the B2 layout's ID rule (files/layout.ts), so "." and ".." never match. */
export const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type ReceiptFields = Partial<Omit<PlacementReceipt, "receipt_id" | "item_id" | "placer_id" | "stage" | "outcome">>;

/** Builds a receipt. `receipt_id` is derived, so identical runs give identical receipts. */
export function makeReceipt(
  placerId: string,
  itemId: string,
  stage: ReceiptStage,
  outcome: ReceiptOutcome,
  fields: ReceiptFields = {},
): PlacementReceipt {
  return {
    receipt_id: `${placerId}:${itemId}`,
    item_id: itemId,
    placer_id: placerId,
    stage,
    outcome,
    code: fields.code ?? null,
    reason: fields.reason ?? null,
    scope: fields.scope ?? null,
    target_id: fields.target_id ?? null,
    path: fields.path ?? null,
    added: fields.added ?? false,
    file_bytes: fields.file_bytes ?? null,
    limit_bytes: fields.limit_bytes ?? null,
    placed_at: fields.placed_at ?? null,
  };
}

// Stage functions do not know the placer or item, so they return receipts with
// placeholder IDs that runPipeline rewrites.
const PENDING = "";

function reject<T>(stage: ReceiptStage, code: ReceiptCode, reason: string, fields: ReceiptFields = {}): StageResult<T> {
  const outcome: ReceiptOutcome = code === "R_DUPLICATE" ? "duplicate" : stage === "write" ? "failed" : "rejected";
  return { ok: false, receipt: makeReceipt(PENDING, PENDING, stage, outcome, { ...fields, code, reason }) };
}

/** Relative path of a scope file under the root, built only from validated IDs. */
export function scopePath(scope: Scope, targetId: string): string {
  if (scope === "user") return join("user", "data.md");
  if (scope === "project") return join("projects", targetId, "data.md");
  return join("tasks", targetId, "data.md");
}

/** Resolves a target for its scope, or explains why it is unknown. */
export function resolveTarget(scope: Scope, targetId: string, ctx: PlacementContext): { ok: true; target_id: string } | { ok: false; reason: string } {
  if (scope === "user") {
    return targetId === "user" ? { ok: true, target_id: "user" } : { ok: false, reason: `User scope takes the target "user", not "${targetId}".` };
  }
  if (scope === "project") {
    // M6 section 3: a project target is an active project ID. Kairos project IDs are UUIDv7, which may
    // start with a digit, so the task-key pattern does not apply; the ID must still be one safe path
    // segment, and it must name a known project exactly.
    if (!PROJECT_ID_PATTERN.test(targetId)) return { ok: false, reason: `Target "${targetId}" is not a valid ID.` };
    const project = ctx.projects.find((p) => p.id === targetId);
    if (!project) return { ok: false, reason: `Project "${targetId}" does not exist.` };
    if (!project.active) return { ok: false, reason: `Project "${targetId}" is not active.` };
    return { ok: true, target_id: targetId };
  }
  if (!TARGET_ID_PATTERN.test(targetId)) return { ok: false, reason: `Target "${targetId}" is not a valid ID.` };
  const id = targetId.toUpperCase();
  const active = new Set(ctx.projects.filter((p) => p.active).map((p) => p.id));
  const matches = ctx.openTasks.filter((t) => t.task_id.toUpperCase() === id && active.has(t.project_id));
  const homes = new Set(matches.map((t) => t.project_id));
  if (homes.size === 0) return { ok: false, reason: `Task "${targetId}" is not open in an active project.` };
  if (homes.size > 1) return { ok: false, reason: `Task "${targetId}" is open in ${homes.size} projects.` };
  // Matching ignores case (M6 section 3). The target is the task's own ID as its context holds it, so
  // the path names the folder the B2 layout created; for upper-case IDs that is M6's upper-cased form.
  const canonical = new Set(matches.map((t) => t.task_id));
  return { ok: true, target_id: canonical.size === 1 ? [...canonical][0]! : id };
}

async function readIfPresent(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

export async function referenceValidate(c: Classification, ctx: PlacementContext): Promise<StageResult<ValidFact>> {
  if (c.decision !== "place") {
    return reject("validate", c.code, c.reason);
  }
  const text = checkFactText(c.fact);
  if (!text.ok) return reject("validate", text.code, text.reason);
  // Explicit requests carry an unchecked scope string, so check it at run time.
  const scope: string = c.scope;
  if (!isScope(scope)) return reject("validate", "R_UNKNOWN_SCOPE", `Scope "${scope}" is not user, project, or task.`);
  const target = resolveTarget(scope, c.target_id, ctx);
  if (!target.ok) return reject("validate", "R_UNKNOWN_TARGET", target.reason, { scope });
  const path = scopePath(scope, target.target_id);
  const line = storedLine(text.fact);
  let content: string;
  try {
    content = await readIfPresent(join(ctx.root, path));
  } catch {
    // An unreadable path is judged by `write`, which owns path safety.
    content = "";
  }
  if (containsLine(content, line)) {
    return reject("validate", "R_DUPLICATE", "The line is already in the file.", { scope, target_id: target.target_id, path });
  }
  return { ok: true, value: { item_id: PENDING, scope, target_id: target.target_id, fact: text.fact, line, path } };
}

export async function referenceBudget(f: ValidFact, ctx: PlacementContext): Promise<StageResult<BudgetedFact>> {
  const limit = ctx.budgets[f.scope];
  let content = "";
  try {
    content = await readIfPresent(join(ctx.root, f.path));
  } catch {
    content = "";
  }
  const after = Buffer.byteLength(appendedContent(content, f.line), "utf8");
  if (after > limit) {
    return reject("budget", "R_BUDGET_EXCEEDED", `The file would hold ${after} bytes; the ${f.scope} budget is ${limit}.`, {
      scope: f.scope,
      target_id: f.target_id,
      path: f.path,
      file_bytes: after,
      limit_bytes: limit,
    });
  }
  return { ok: true, value: { ...f, file_bytes_after: after, limit_bytes: limit } };
}

const locks = new Map<string, Promise<void>>();

/** Per-path async mutex (M6 section 4.3 step 1). Exported so every in-process writer of a context file shares it. */
export async function withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const chained = previous.then(() => mine);
  locks.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

type PathCheck = { ok: true; absolute: string } | { ok: false; code: "R_PATH_SYMLINK" | "R_PATH_TRAVERSAL" | "R_NOT_REGULAR_FILE"; reason: string };

/**
 * Steps 2 and 3: no symlink in any component, stays under the root, regular file when present. Creates missing directories 0700.
 * SECURITY: on Windows lstat calls most junctions a symlink, but not one that names its volume by its id, so the
 * real path is asked too (CWE-59, `leavesRoot`): before a folder is created, and at the end.
 */
export async function checkPath(root: string, relativePath: string): Promise<PathCheck> {
  const base = resolve(root);
  const absolute = resolve(base, relativePath);
  const rel = relative(base, absolute);
  if (isAbsolute(relativePath) || rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, code: "R_PATH_TRAVERSAL", reason: `"${relativePath}" leaves the root.` };
  }
  const rootStat = await lstat(base);
  if (rootStat.isSymbolicLink()) return { ok: false, code: "R_PATH_SYMLINK", reason: "The root is a symlink." };
  const outside = (folder: string): PathCheck => ({ ok: false, code: "R_PATH_SYMLINK", reason: `"${relative(base, folder)}" leads outside the root.` });
  const parts = rel.split(sep);
  let current = base;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const last = index === parts.length - 1;
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (last) break;
      if (await leavesRoot(base, dirname(current))) return outside(dirname(current));
      try {
        await mkdir(current, { mode: 0o700 });
        continue;
      } catch (error) {
        // Another writer (the prompt log, a data.place) created it meanwhile: judge what is there now.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        stat = await lstat(current);
      }
    }
    if (stat.isSymbolicLink()) return { ok: false, code: "R_PATH_SYMLINK", reason: `"${relative(base, current)}" is a symlink.` };
    if (last && !stat.isFile()) return { ok: false, code: "R_NOT_REGULAR_FILE", reason: `"${rel}" is not a regular file.` };
    if (!last && !stat.isDirectory()) return { ok: false, code: "R_NOT_REGULAR_FILE", reason: `"${relative(base, current)}" is not a directory.` };
  }
  if (await leavesRoot(base, dirname(absolute))) return outside(dirname(absolute));
  return { ok: true, absolute };
}

let tempCounter = 0;

export type WriteHooks = {
  /** Test seam: runs after the temp file is flushed and before the step-7 hash re-read. */
  beforeHashRecheck?: (absolutePath: string, attempt: number) => Promise<void>;
};

/** The `write` stage (M6 section 4.3). Hooks exist only for concurrency tests. */
export function createWriteStage(hooks: WriteHooks = {}): PlacementStages["write"] {
  return async (f, ctx) => {
    const fields = { scope: f.scope, target_id: f.target_id, path: f.path, limit_bytes: f.limit_bytes };
    let checked: PathCheck;
    try {
      checked = await checkPath(ctx.root, f.path);
    } catch (error) {
      return reject("write", "R_IO", (error as Error).message, fields);
    }
    if (!checked.ok) return reject("write", checked.code, checked.reason, fields);
    const target = checked.absolute;
    return withPathLock(target, async () => {
      for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
        let same = true;
        let temp: string | null = null;
        try {
          const before = await readIfPresent(target);
          const beforeHash = sha256(before);
          if (containsLine(before, f.line)) {
            return reject<WriteResult>("write", "R_DUPLICATE", "The line is already in the file.", fields);
          }
          const next = appendedContent(before, f.line);
          const bytes = Buffer.byteLength(next, "utf8");
          if (bytes > f.limit_bytes) {
            return reject<WriteResult>("write", "R_BUDGET_EXCEEDED", `The file would hold ${bytes} bytes; the budget is ${f.limit_bytes}.`, {
              ...fields,
              file_bytes: bytes,
            });
          }
          temp = join(dirname(target), `.${basename(target)}.${process.pid}.${++tempCounter}.tmp`);
          // SECURITY: the name can be guessed and an agent may write to this folder, so not even a new file goes through a link (CWE-59).
          const handle = await openNoFollow(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
          try {
            await handle.writeFile(next, "utf8");
            await handle.sync();
          } finally {
            await handle.close();
          }
          await hooks.beforeHashRecheck?.(target, attempt);
          if (sha256(await readIfPresent(target)) !== beforeHash) {
            await rm(temp, { force: true });
            temp = null;
            continue;
          }
          await replaceFile(temp, target, async () => (same = sha256(await readIfPresent(target)) === beforeHash));
          temp = null;
          return { ok: true, value: { ...f, file_bytes_after: bytes, added: true, sha256_after: sha256(next) } };
        } catch (error) {
          if (temp) await rm(temp, { force: true });
          if (!same) continue; // The file changed while Windows kept it busy: the same as a change just before.
          return reject<WriteResult>("write", "R_IO", (error as Error).message, fields);
        }
      }
      return reject<WriteResult>("write", "R_CONCURRENT_EDIT", `The file changed during ${MAX_WRITE_ATTEMPTS} write attempts.`, fields);
    });
  };
}

export const referenceWrite = createWriteStage();

/** Phase 0 has nothing to project; the harness uses this. kairosd builds its stage with `createProjectStage`. */
export async function referenceProject(_w: WriteResult, _ctx: PlacementContext): Promise<void> {}

/** What the `project` stage reports for M10 section 5 rule 5. Analytics keeps the fact's size, never its text. */
export type PlacementProjection = {
  scope: Scope;
  target_id: string;
  /** The stored fact, for M10's event builder, which keeps only its length (M10 section 5 rule 3). */
  fact: string;
  /** Unicode code points of the stored fact, as M10 section 3 counts them. */
  characters: number;
  added: boolean;
  /** M10's `receipt_code`: `R_PLACED` for a written fact (no M6 code applies to success). */
  receipt_code: string;
  /** The written path, relative to the root. */
  path: string;
  sha256_after: string;
};

/** Who placed the line `refreshIndex` should attribute (`scoped_data` provenance). */
export type PlacementProvenance = {
  fact: string;
  source: NonNullable<WriteResult["source"]>;
  /** When the `project` stage ran, ISO 8601 (the same clock as the receipt's `placed_at`). */
  placed_at: string;
};

export type ProjectPorts = {
  /** Records the scoped placement usage event. Must not throw into the pipeline; a throw is logged on the receipt. */
  recordUsage(projection: PlacementProjection): void;
  /**
   * Re-reads the touched path into the index. Disk stays the authority; the index only follows it.
   * `placed` names the line just added, so the fact index can record who placed it.
   */
  refreshIndex(path: string, placed?: PlacementProvenance): Promise<void>;
};

/**
 * The P4 `project` stage (M6 section 4.1): after a write, one usage event and an index refresh.
 * The usage event is recorded first, so an index failure still leaves the placement counted.
 */
export function createProjectStage(ports: ProjectPorts): PlacementStages["project"] {
  return async (w, ctx) => {
    ports.recordUsage({
      scope: w.scope,
      target_id: w.target_id,
      fact: w.fact,
      characters: characters(w.fact),
      added: w.added,
      receipt_code: "R_PLACED",
      path: w.path,
      sha256_after: w.sha256_after,
    });
    await ports.refreshIndex(w.path, w.added && w.source ? { fact: w.fact, source: w.source, placed_at: ctx.now() } : undefined);
  };
}

/** Without a production engine, an omitted `classify` places nothing. */
export async function referenceClassify(_item: CaptureItem, _ctx: PlacementContext): Promise<StageResult<Classification>> {
  return { ok: true, value: { decision: "reject", code: "R_NOT_DURABLE", reason: "No classify stage is configured." } };
}

export const REFERENCE_STAGES: PlacementStages = {
  classify: referenceClassify,
  validate: referenceValidate,
  budget: referenceBudget,
  write: referenceWrite,
  project: referenceProject,
};

function stagesOf(placer: Placer): PlacementStages {
  return { ...REFERENCE_STAGES, ...placer.stages };
}

function stamp(receipt: PlacementReceipt, placer: Placer, itemId: string): PlacementReceipt {
  return { ...receipt, receipt_id: `${placer.id}:${itemId}`, item_id: itemId, placer_id: placer.id };
}

async function runFrom(placer: Placer, itemId: string, entry: Classification, ctx: PlacementContext, source: CaptureItem["source"]): Promise<PlacementReceipt> {
  const stages = stagesOf(placer);
  let stage: ReceiptStage = "validate";
  try {
    if (entry.decision === "reject") {
      return makeReceipt(placer.id, itemId, "classify", "rejected", { code: entry.code, reason: entry.reason });
    }
    const valid = await stages.validate(entry, ctx);
    if (!valid.ok) return stamp(valid.receipt, placer, itemId);
    stage = "budget";
    const budgeted = await stages.budget({ ...valid.value, item_id: itemId }, ctx);
    if (!budgeted.ok) return stamp(budgeted.receipt, placer, itemId);
    stage = "write";
    const written = await stages.write({ ...budgeted.value, item_id: itemId }, ctx);
    if (!written.ok) return stamp(written.receipt, placer, itemId);
    const w = written.value;
    const receipt = makeReceipt(placer.id, itemId, "project", "placed", {
      scope: w.scope,
      target_id: w.target_id,
      path: w.path,
      added: w.added,
      file_bytes: w.file_bytes_after,
      limit_bytes: w.limit_bytes,
      placed_at: ctx.now(),
    });
    stage = "project";
    try {
      await stages.project({ ...w, source }, ctx);
    } catch (error) {
      // The placement stands; the failure is logged on the receipt (M6 section 4.1).
      return { ...receipt, reason: `project stage failed: ${(error as Error).message}` };
    }
    return receipt;
  } catch (error) {
    const outcome: ReceiptOutcome = stage === "write" ? "failed" : "rejected";
    return makeReceipt(placer.id, itemId, stage, outcome, { code: "R_IO", reason: `Stage threw: ${(error as Error).message}` });
  }
}

/** Runs one capture item through the placer. Every item ends in exactly one receipt. */
export async function runPipeline(placer: Placer, item: CaptureItem, ctx: PlacementContext): Promise<PlacementReceipt> {
  const stages = stagesOf(placer);
  let classified: StageResult<Classification>;
  try {
    classified = await stages.classify(item, ctx);
  } catch (error) {
    return makeReceipt(placer.id, item.item_id, "classify", "rejected", { code: "R_IO", reason: `classify threw: ${(error as Error).message}` });
  }
  if (!classified.ok) return stamp(classified.receipt, placer, item.item_id);
  return runFrom(placer, item.item_id, classified.value, ctx, item.source);
}

/** `data.place`: skips the gate and `classify`, and enters at `validate` (M6 section 4.1). */
export async function placeExplicit(placer: Placer, request: PlaceRequest, ctx: PlacementContext): Promise<PlacementReceipt> {
  // The scope string is unchecked here on purpose; `validate` rejects unknown scopes.
  const entry = { decision: "place", scope: request.scope as Scope, target_id: request.target_id, fact: request.text, reason: "explicit placement" } as const;
  return runFrom(placer, request.command_id, entry, ctx, "explicit_place");
}
