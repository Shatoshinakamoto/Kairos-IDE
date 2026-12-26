// KAI-110 lane 1: the development process's pure operations, ported from Focus Queue's
// DevelopmentProcess.swift (the struct's queries, `raise`, `reconcile`, `setDependencies`) and
// every DevelopmentProcessStore mutation (DevelopmentProcess.swift, DevelopmentGuidelines.swift,
// DevelopmentModuleFiles.swift). Each mutation edits a DevelopmentProcess in place, mirroring
// Swift `inout`; kairosd runs it inside its locked read-modify-write (DevelopmentStore.mutate).
//
// Browser-safe: no Node imports. File existence is injected (`exists`), the clock is a parameter.
import { phaseOfStep, stepById, stepForArtifact, stepsIn } from "./catalog.js";
import { applyModuleStatus } from "./module-status.js";
import { moduleFileDisplayTitle, moduleFileName, moduleForFile, MODULE_PROJECT_FOLDER, type ModuleFileIdentity } from "./module-files.js";
import { artifactsOf, fileNameForArtifact, isContractFileName, ARTIFACT_GUIDELINES } from "./guideline-helpers.js";
import {
  DEVELOPMENT_PHASES,
  DEVELOPMENT_SCHEMA_VERSION,
  DevelopmentProcessError,
  STEP_STATUS_RANK,
  isDevelopmentPhase,
  isStepComplete,
  nextPhase,
  type AgentContractSignoff,
  type DevelopmentModule,
  type DevelopmentModuleReviewOrder,
  type DevelopmentModuleStatus,
  type DevelopmentPhase,
  type DevelopmentProcess,
  type DevelopmentStep,
  type DevelopmentStepState,
  type DevelopmentStepStatus,
  type DevelopmentStewardRun,
  type DevelopmentTaskLink,
  type DevelopmentTicket,
  type DevelopmentUpdateSource,
  MODULE_REVIEW_ORDERS,
  MODULE_STATUSES,
  STEP_STATUSES,
} from "./model.js";

const nowIso = (): string => new Date().toISOString();

/**
 * A refused edit that Focus Queue raises as `TaskContextError.commandFailed` rather than a
 * DevelopmentProcessError: bad input (a duplicate module name, a path outside the project folder,
 * a file that cannot be renamed or tracked). kairosd answers it with E_INVALID_ARGUMENT and this
 * message, which is Focus Queue's text.
 */
export class DevelopmentInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DevelopmentInputError";
  }
}

// ------------------------------------------------------------------------------- errors (FQ text)

export const developmentErrors = {
  outOfOrderAcceptance: (module: string, blockedBy: string) => new DevelopmentProcessError(
    "out_of_order_acceptance",
    `Accept ${blockedBy}'s success criteria before ${module}'s; this project reviews modules in order. Switch module review to parallel in the Project tab to accept them in any order.`,
    { module, blocked_by: blockedBy },
  ),
  unknownModule: (id: string) => new DevelopmentProcessError("unknown_module", `No module with id ${id}.`, { module: id }),
  unknownStep: (id: string) => new DevelopmentProcessError("unknown_step", `No step with id ${id} in this phase.`, { step: id }),
  missingArtifact: (file: string) => new DevelopmentProcessError(
    "missing_artifact", `${file} does not exist yet; create the document before checking it off.`, { file }),
  dependencyCycle: (path: string[]) => new DevelopmentProcessError(
    "dependency_cycle",
    path.length === 2 && path[0] === path[1]
      ? `${path[0]} cannot depend on itself.`
      : `Dependencies would form a cycle: ${path.join(" → ")}.`,
    { path: [...path] },
  ),
  malformedFile: (reason: string) => new DevelopmentProcessError(
    "malformed_file", `development.json is malformed: ${reason}`, { reason }),
};

// ------------------------------------------------------------------------------- default, decode, encode

/** A new process: enabled, in Planning, nothing tracked (Swift `DevelopmentProcess()`). */
export function defaultDevelopmentProcess(now: string = nowIso()): DevelopmentProcess {
  return {
    schemaVersion: DEVELOPMENT_SCHEMA_VERSION,
    enabled: true,
    currentPhase: "planning",
    steps: {},
    modules: [],
    links: {},
    dependencies: {},
    contracts: {},
    updatedAt: now,
  };
}

/** Converts a decoded date value. Kairos writes ISO strings; Focus Queue writes Apple reference seconds. */
export type DateDecoder = (value: number | string, field: string) => string;

export interface DecodeOptions {
  /** Fills absent dates, as Swift's `?? Date()`. */
  now?: string;
  /** Turns a numeric date into ISO; absent means numeric dates are malformed. fq-import.ts passes one. */
  numericDate?: (seconds: number) => string;
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

class Reader {
  readonly now: string;
  readonly numericDate: ((seconds: number) => string) | undefined;
  constructor(options: DecodeOptions) {
    this.now = options.now ?? nowIso();
    this.numericDate = options.numericDate;
  }
  fail(path: string, expected: string): never {
    throw developmentErrors.malformedFile(`${path} must be ${expected}`);
  }
  object(value: unknown, path: string): Json {
    return isObject(value) ? value : this.fail(path, "an object");
  }
  string(value: unknown, path: string): string {
    return typeof value === "string" ? value : this.fail(path, "a string");
  }
  optionalString(value: unknown, path: string): string | undefined {
    return value === undefined || value === null ? undefined : this.string(value, path);
  }
  bool(value: unknown, path: string, fallback: boolean): boolean {
    if (value === undefined || value === null) return fallback;
    return typeof value === "boolean" ? value : this.fail(path, "true or false");
  }
  date(value: unknown, path: string): string {
    if (value === undefined || value === null) return this.now;
    if (typeof value === "string") {
      if (Number.isNaN(Date.parse(value))) this.fail(path, "an ISO 8601 date");
      return value;
    }
    if (typeof value === "number" && Number.isFinite(value) && this.numericDate) return this.numericDate(value);
    return this.fail(path, "an ISO 8601 date");
  }
  oneOf<T extends string>(value: unknown, allowed: readonly T[], path: string): T {
    return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : this.fail(path, `one of ${allowed.join(", ")}`);
  }
  strings(value: unknown, path: string): string[] {
    if (!Array.isArray(value)) return this.fail(path, "a list of strings");
    return value.map((item, index) => this.string(item, `${path}[${index}]`));
  }
}

const SOURCES = ["human", "tasks", "steward"] as const satisfies readonly DevelopmentUpdateSource[];

function decodeStepState(r: Reader, raw: unknown, path: string): DevelopmentStepState {
  const o = r.object(raw, path);
  const state: DevelopmentStepState = {
    status: r.oneOf(o["status"], STEP_STATUSES, `${path}.status`),
    updatedAt: r.date(o["updatedAt"], `${path}.updatedAt`),
    checkedArtifacts: o["checkedArtifacts"] === undefined || o["checkedArtifacts"] === null ? [] : r.strings(o["checkedArtifacts"], `${path}.checkedArtifacts`),
  };
  const note = r.optionalString(o["note"], `${path}.note`);
  if (note !== undefined) state.note = note;
  if (o["source"] !== undefined && o["source"] !== null) state.source = r.oneOf(o["source"], SOURCES, `${path}.source`);
  return state;
}

function decodeModule(r: Reader, raw: unknown, path: string): DevelopmentModule {
  const o = r.object(raw, path);
  const module: DevelopmentModule = {
    id: r.string(o["id"], `${path}.id`),
    name: r.string(o["name"], `${path}.name`),
    criteriaAccepted: r.bool(o["criteriaAccepted"], `${path}.criteriaAccepted`, false),
    implemented: r.bool(o["implemented"], `${path}.implemented`, false),
    qaAccepted: r.bool(o["qaAccepted"], `${path}.qaAccepted`, false),
  };
  const file = r.optionalString(o["file"], `${path}.file`);
  if (file !== undefined) module.file = file;
  if (o["selectedStatus"] !== undefined && o["selectedStatus"] !== null) {
    module.selectedStatus = r.oneOf(o["selectedStatus"], MODULE_STATUSES, `${path}.selectedStatus`);
  }
  return module;
}

function decodeLink(r: Reader, raw: unknown, path: string): DevelopmentTaskLink {
  const o = r.object(raw, path);
  const link: DevelopmentTaskLink = {
    phase: r.oneOf(o["phase"], DEVELOPMENT_PHASES, `${path}.phase`),
    step: r.optionalString(o["step"], `${path}.step`) ?? null,
    source: o["source"] === undefined || o["source"] === null ? "human" : r.oneOf(o["source"], SOURCES, `${path}.source`),
    updatedAt: r.date(o["updatedAt"], `${path}.updatedAt`),
  };
  const moduleID = r.optionalString(o["moduleID"], `${path}.moduleID`);
  if (moduleID !== undefined) link.moduleID = moduleID;
  return link;
}

function decodeSteward(r: Reader, raw: unknown, path: string): DevelopmentStewardRun {
  const o = r.object(raw, path);
  const run: DevelopmentStewardRun = { signature: r.optionalString(o["signature"], `${path}.signature`) ?? "", ranAt: r.date(o["ranAt"], `${path}.ranAt`) };
  for (const key of ["model", "error", "summary"] as const) {
    const value = r.optionalString(o[key], `${path}.${key}`);
    if (value !== undefined) run[key] = value;
  }
  return run;
}

function decodeSignoff(r: Reader, raw: unknown, path: string): AgentContractSignoff {
  const o = r.object(raw, path);
  return {
    sha256: r.string(o["sha256"], `${path}.sha256`),
    signedAt: r.date(o["signedAt"], `${path}.signedAt`),
    signedBy: r.string(o["signedBy"], `${path}.signedBy`),
    text: r.string(o["text"], `${path}.text`),
  };
}

function entries(r: Reader, value: unknown, path: string): [string, unknown][] {
  if (value === undefined || value === null) return [];
  return Object.entries(r.object(value, path));
}

/**
 * Lenient decode, as Swift's `init(from:)`: every top-level field is optional, so files from
 * earlier builds and partial hand-written files decode. A present field of the wrong type throws
 * `malformed_file` (the file is then never overwritten). Unknown keys are dropped.
 *
 * Normalizes task keys to uppercase in `links` and `dependencies` (Focus Queue stores them
 * uppercase; a hand-edited lowercase key would otherwise never match a task).
 */
export function decodeDevelopmentProcess(raw: unknown, options: DecodeOptions = {}): DevelopmentProcess {
  const r = new Reader(options);
  const o = r.object(raw, "development.json");
  const schemaVersion = o["schemaVersion"];
  if (schemaVersion !== undefined && schemaVersion !== null && !Number.isSafeInteger(schemaVersion)) r.fail("schemaVersion", "an integer");
  const process: DevelopmentProcess = {
    schemaVersion: (schemaVersion as number | undefined | null) ?? DEVELOPMENT_SCHEMA_VERSION,
    enabled: r.bool(o["enabled"], "enabled", false),
    currentPhase: o["currentPhase"] === undefined || o["currentPhase"] === null ? "planning" : r.oneOf(o["currentPhase"], DEVELOPMENT_PHASES, "currentPhase"),
    steps: {},
    modules: [],
    links: {},
    dependencies: {},
    contracts: {},
    updatedAt: r.date(o["updatedAt"], "updatedAt"),
  };
  for (const [id, state] of entries(r, o["steps"], "steps")) process.steps[id] = decodeStepState(r, state, `steps.${id}`);
  if (o["modules"] !== undefined && o["modules"] !== null) {
    if (!Array.isArray(o["modules"])) r.fail("modules", "a list");
    process.modules = (o["modules"] as unknown[]).map((m, i) => decodeModule(r, m, `modules[${i}]`));
  }
  for (const [key, link] of entries(r, o["links"], "links")) process.links[key.toUpperCase()] = decodeLink(r, link, `links.${key}`);
  for (const [key, list] of entries(r, o["dependencies"], "dependencies")) {
    const upper = key.toUpperCase();
    const merged = process.dependencies[upper] ?? [];
    for (const id of r.strings(list, `dependencies.${key}`)) if (!merged.includes(id.toUpperCase())) merged.push(id.toUpperCase());
    process.dependencies[upper] = merged;
  }
  if (o["steward"] !== undefined && o["steward"] !== null) process.steward = decodeSteward(r, o["steward"], "steward");
  for (const [role, signoff] of entries(r, o["contracts"], "contracts")) {
    (process.contracts as Record<string, AgentContractSignoff>)[role] = decodeSignoff(r, signoff, `contracts.${role}`);
  }
  if (o["planningGuidelines"] !== undefined && o["planningGuidelines"] !== null) process.planningGuidelines = r.bool(o["planningGuidelines"], "planningGuidelines", false);
  if (o["artifactNames"] !== undefined && o["artifactNames"] !== null) {
    const names: Record<string, string> = {};
    for (const [k, v] of entries(r, o["artifactNames"], "artifactNames")) names[k] = r.string(v, `artifactNames.${k}`);
    process.artifactNames = names;
  }
  // Swift reads this with `try?`: an unknown value is parallel, never a malformed file.
  if (o["moduleReviewOrder"] === "sequential") process.moduleReviewOrder = "sequential";
  return process;
}

/** Parses development.json text; a syntax error is `malformed_file`. */
export function parseDevelopmentProcess(text: string, options: DecodeOptions = {}): DevelopmentProcess {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw developmentErrors.malformedFile(error instanceof Error ? error.message : "invalid JSON");
  }
  return decodeDevelopmentProcess(raw, options);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) {
    const out: Json = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonical(value[key]);
    }
    return out;
  }
  return value;
}

/** The canonical file text: sorted keys at every level, two-space indent, absent optionals omitted, trailing newline. */
export function encodeDevelopmentProcess(process: DevelopmentProcess): string {
  return `${JSON.stringify(canonical(process), null, 2)}\n`;
}

/** Structural equality, as Swift's Equatable: the canonical encodings match. */
export function sameDevelopmentProcess(a: DevelopmentProcess, b: DevelopmentProcess): boolean {
  return encodeDevelopmentProcess(a) === encodeDevelopmentProcess(b);
}

/** A deep copy, for a mutation that must not touch its input. */
export function cloneDevelopmentProcess(process: DevelopmentProcess): DevelopmentProcess {
  return structuredClone(process);
}

// ------------------------------------------------------------------------------- queries

const stepId = (step: DevelopmentStep | string): string => (typeof step === "string" ? step : step.id);

export function stepStatus(process: DevelopmentProcess, step: DevelopmentStep | string): DevelopmentStepStatus {
  return process.steps[stepId(step)]?.status ?? "pending";
}

export function currentSteps(process: DevelopmentProcess): readonly DevelopmentStep[] {
  return stepsIn(process.currentPhase);
}

/** The current phase's steps that gate it; experimental steps never do. */
export function gatingSteps(process: DevelopmentProcess): DevelopmentStep[] {
  return currentSteps(process).filter((s) => !s.isExperimental);
}

/** Gating steps that are not yet accepted; drives the tab and briefs. */
export function pendingSteps(process: DevelopmentProcess): DevelopmentStep[] {
  return gatingSteps(process).filter((s) => stepStatus(process, s) !== "accepted");
}

/** The active step when a human marked one, else the first neither done nor accepted. Never experimental. */
export function currentStep(process: DevelopmentProcess): DevelopmentStep | null {
  const steps = gatingSteps(process);
  return steps.find((s) => stepStatus(process, s) === "inProgress")
    ?? steps.find((s) => !isStepComplete(stepStatus(process, s)))
    ?? null;
}

/** Every gating step is accepted. Experimental steps may stay open. */
export function phaseIsAccepted(process: DevelopmentProcess): boolean {
  return gatingSteps(process).every((s) => stepStatus(process, s) === "accepted");
}

const phaseIndex = (phase: DevelopmentPhase): number => DEVELOPMENT_PHASES.indexOf(phase);

/** Open linked tasks in a phase after the current one: the nearest such phase and its task keys, sorted. */
export function tasksAhead(process: DevelopmentProcess, tickets: readonly DevelopmentTicket[]): { phase: DevelopmentPhase; taskIDs: string[] } | null {
  const open = new Set(tickets.filter((t) => t.isOpen).map((t) => t.id.toUpperCase()));
  const current = phaseIndex(process.currentPhase);
  const ahead = Object.entries(process.links).filter(([key, link]) => link.step !== null && open.has(key) && phaseIndex(link.phase) > current);
  if (ahead.length === 0) return null;
  const nearest = ahead.map(([, link]) => link.phase).reduce((a, b) => (phaseIndex(b) < phaseIndex(a) ? b : a));
  return { phase: nearest, taskIDs: ahead.filter(([, link]) => link.phase === nearest).map(([key]) => key).sort() };
}

/** Task keys linked to a current-phase step, or to a module, sorted for stable display. */
export function linkedTaskIDs(process: DevelopmentProcess, target: { step: string } | { module: string }): string[] {
  const keys = "step" in target
    ? Object.entries(process.links).filter(([, l]) => l.phase === process.currentPhase && l.step === target.step)
    : Object.entries(process.links).filter(([, l]) => l.moduleID === target.module);
  return keys.map(([key]) => key).sort();
}

/** The phase the queue groups a task under, or null when unlinked or outside the process. */
export function phaseOfTask(process: DevelopmentProcess, taskKey: string): DevelopmentPhase | null {
  const link = process.links[taskKey.toUpperCase()];
  return link === undefined || link.step === null ? null : link.phase;
}

/** The task keys `taskKey` waits on, in stored order. */
export function prerequisites(process: DevelopmentProcess, taskKey: string): string[] {
  return [...(process.dependencies[taskKey.toUpperCase()] ?? [])];
}

/** Parallel unless the owner chose sequential. */
export function effectiveModuleReviewOrder(process: DevelopmentProcess): DevelopmentModuleReviewOrder {
  return process.moduleReviewOrder ?? "parallel";
}

/** Under sequential review, the first earlier module whose criteria are not accepted; else null. */
export function moduleBlockedBy(process: DevelopmentProcess, moduleId: string): DevelopmentModule | null {
  if (effectiveModuleReviewOrder(process) !== "sequential") return null;
  const index = process.modules.findIndex((m) => m.id === moduleId);
  if (index < 0) return null;
  return process.modules.slice(0, index).find((m) => !m.criteriaAccepted) ?? null;
}

// ------------------------------------------------------------------------------- dependencies

/** The first cycle reachable from `start`, as a closed path, or null. */
export function dependencyCycle(graph: Readonly<Record<string, readonly string[]>>, start: string): string[] | null {
  const path: string[] = [];
  const finished = new Set<string>();
  const visit = (node: string): string[] | null => {
    const index = path.indexOf(node);
    if (index >= 0) return [...path.slice(index), node];
    if (finished.has(node)) return null;
    path.push(node);
    for (const next of graph[node] ?? []) {
      const found = visit(next);
      if (found) return found;
    }
    path.pop();
    finished.add(node);
    return null;
  };
  return visit(start);
}

/** `taskKey` waits on `prereqs`, replacing any earlier list; empty clears it. Refuses self-references and cycles. */
export function setDependencies(process: DevelopmentProcess, taskKey: string, prereqs: readonly string[]): void {
  const key = taskKey.toUpperCase();
  const unique: string[] = [];
  for (const raw of prereqs) {
    const id = raw.trim().toUpperCase();
    if (id === "" || unique.includes(id)) continue;
    if (id === key) throw developmentErrors.dependencyCycle([key, key]);
    unique.push(id);
  }
  const next: Record<string, string[]> = { ...process.dependencies };
  if (unique.length === 0) delete next[key];
  else next[key] = unique;
  const cycle = dependencyCycle(next, key);
  if (cycle) throw developmentErrors.dependencyCycle(cycle);
  process.dependencies = next;
}

// ------------------------------------------------------------------------------- automatic progress

const isAutomatic = (state: DevelopmentStepState): boolean => state.source === "tasks" || state.source === "steward";

/**
 * Raises a current-phase step without ever lowering it or reaching `accepted` (a human decision).
 * A step a human reset to pending holds there. Returns whether anything changed.
 */
export function raise(process: DevelopmentProcess, stepID: string, status: DevelopmentStepStatus, source: DevelopmentUpdateSource, note: string | null | undefined, now: string = nowIso()): boolean {
  if (status === "accepted" || source === "human" || stepById(stepID, process.currentPhase) === undefined) return false;
  const existing = process.steps[stepID];
  if (existing !== undefined && !isAutomatic(existing) && existing.status === "pending") return false;
  if (STEP_STATUS_RANK[status] <= STEP_STATUS_RANK[existing?.status ?? "pending"]) return false;
  const state: DevelopmentStepState = { status, updatedAt: now, source, checkedArtifacts: [...(existing?.checkedArtifacts ?? [])] };
  const kept = note ?? existing?.note;
  if (kept !== undefined && kept !== null) state.note = kept;
  process.steps[stepID] = state;
  return true;
}

/**
 * Deterministic progress from linked tasks: an open linked task makes its step active; once every
 * linked task is closed the step is done and its modules are implemented. Links and dependencies on
 * tasks that no longer exist are dropped. No model call. Returns whether anything changed.
 */
export function reconcile(process: DevelopmentProcess, tickets: readonly DevelopmentTicket[], now: string = nowIso()): boolean {
  const byID = new Map<string, DevelopmentTicket>();
  for (const t of tickets) if (!byID.has(t.id.toUpperCase())) byID.set(t.id.toUpperCase(), t);
  let changed = false;
  for (const key of Object.keys(process.links)) {
    if (!byID.has(key)) {
      delete process.links[key];
      changed = true;
    }
  }
  for (const [key, list] of Object.entries(process.dependencies)) {
    const kept = byID.has(key) ? list.filter((id) => byID.has(id)) : [];
    if (kept.length === list.length && kept.every((id, i) => id === list[i])) continue;
    if (kept.length === 0) delete process.dependencies[key];
    else process.dependencies[key] = kept;
    changed = true;
  }
  for (const step of currentSteps(process)) {
    const linked = linkedTaskIDs(process, { step: step.id }).map((id) => byID.get(id)).filter((t): t is DevelopmentTicket => t !== undefined);
    if (linked.length === 0) continue;
    const open = linked.filter((t) => t.isOpen);
    const target: DevelopmentStepStatus = open.length === 0 ? "done" : "inProgress";
    const evidence = open.length === 0
      ? `Linked tasks closed: ${linked.map((t) => t.id.toUpperCase()).join(", ")}.`
      : `Linked tasks open: ${open.map((t) => t.id.toUpperCase()).join(", ")}.`;
    if (raise(process, step.id, target, "tasks", evidence, now)) changed = true;
  }
  for (const module of process.modules) {
    if (module.implemented || module.selectedStatus !== undefined) continue;
    const linked = linkedTaskIDs(process, { module: module.id }).map((id) => byID.get(id)).filter((t): t is DevelopmentTicket => t !== undefined);
    if (linked.length > 0 && linked.every((t) => !t.isOpen)) {
      module.implemented = true;
      changed = true;
    }
  }
  return changed;
}

// ------------------------------------------------------------------------------- store mutations

export function setEnabled(process: DevelopmentProcess, enabled: boolean): void {
  process.enabled = enabled;
}

/** Guidelines on/off; off is stored as absent so the file keeps its pre-feature shape. */
export function setPlanningGuidelines(process: DevelopmentProcess, enabled: boolean): void {
  if (enabled) process.planningGuidelines = true;
  else delete process.planningGuidelines;
}

export function setPhase(process: DevelopmentProcess, phase: DevelopmentPhase): void {
  if (!isDevelopmentPhase(phase)) throw developmentErrors.unknownStep(String(phase));
  process.currentPhase = phase;
}

/**
 * A human status change within the current phase. Accepting the last gating step advances the
 * project to the next phase. Document check-offs survive status changes.
 */
export function setStepStatus(process: DevelopmentProcess, stepID: string, status: DevelopmentStepStatus, note?: string | null, now: string = nowIso()): void {
  if (stepById(stepID, process.currentPhase) === undefined) throw developmentErrors.unknownStep(stepID);
  const state: DevelopmentStepState = { status, updatedAt: now, source: "human", checkedArtifacts: [...(process.steps[stepID]?.checkedArtifacts ?? [])] };
  if (note !== undefined && note !== null) state.note = note;
  process.steps[stepID] = state;
  const next = nextPhase(process.currentPhase);
  if (status === "accepted" && phaseIsAccepted(process) && next !== null) process.currentPhase = next;
}

/** Whether a project file (relative to the project folder, as `fileNameForArtifact` names it) exists. */
export type ArtifactExists = (projectFile: string) => boolean;

/**
 * Checks a step document off inside a mutation (the contract signer reuses it). When every document
 * of the step exists and is checked off, the step is marked done.
 */
export function checkOffArtifact(process: DevelopmentProcess, artifact: string, exists: ArtifactExists, now: string = nowIso()): void {
  const step = stepForArtifact(artifact, process.planningGuidelines === true);
  if (step === undefined) throw developmentErrors.unknownStep(artifact);
  const state: DevelopmentStepState = process.steps[step.id] ?? { status: "pending", updatedAt: now, source: "human", checkedArtifacts: [] };
  if (!state.checkedArtifacts.includes(artifact)) state.checkedArtifacts.push(artifact);
  state.source = state.source ?? "human";
  // Guideline-only documents (technical-design.md) never hold the step back.
  const artifacts = step.artifacts.length === 0 ? artifactsOf(process, step) : [...step.artifacts];
  const allChecked = artifacts.every((a) => state.checkedArtifacts.includes(a));
  if (allChecked && !isStepComplete(state.status) && artifacts.every((a) => exists(fileNameForArtifact(process, a)))) {
    state.status = "done";
    state.note = "All documents reviewed.";
    state.source = "human";
  }
  process.steps[step.id] = state;
}

/**
 * A human document check-off. Checking a missing file is refused; unchecking never lowers the status.
 */
export function setArtifactChecked(process: DevelopmentProcess, stepID: string, artifact: string, checked: boolean, exists: ArtifactExists, now: string = nowIso()): void {
  const step = stepForArtifact(artifact, process.planningGuidelines === true);
  if (step === undefined || step.id !== stepID) throw developmentErrors.unknownStep(stepID);
  const file = fileNameForArtifact(process, artifact);
  if (checked && !exists(file)) throw developmentErrors.missingArtifact(file);
  if (checked) {
    checkOffArtifact(process, artifact, exists, now);
    return;
  }
  const state: DevelopmentStepState = process.steps[stepID] ?? { status: "pending", updatedAt: now, source: "human", checkedArtifacts: [] };
  state.checkedArtifacts = state.checkedArtifacts.filter((a) => a !== artifact);
  state.source = state.source ?? "human";
  process.steps[stepID] = state;
}

/**
 * A human link; the steward never overrides it. A null step marks the task outside the process.
 * `module` matches a module ID or name (case-insensitive). The caller checks the task exists.
 */
export function link(process: DevelopmentProcess, taskKey: string, step: string | null, module?: string | null, now: string = nowIso()): void {
  let phase = process.currentPhase;
  if (step !== null) {
    const owner = phaseOfStep(step);
    if (owner === undefined) throw developmentErrors.unknownStep(step);
    phase = owner;
  }
  let moduleID: string | undefined;
  if (module !== undefined && module !== null && module !== "") {
    const match = process.modules.find((m) => m.id === module || m.name.toLowerCase() === module.toLowerCase());
    if (match === undefined) throw developmentErrors.unknownModule(module);
    moduleID = match.id;
  }
  const value: DevelopmentTaskLink = { phase, step, source: "human", updatedAt: now };
  if (moduleID !== undefined) value.moduleID = moduleID;
  process.links[taskKey.toUpperCase()] = value;
}

export function unlink(process: DevelopmentProcess, taskKey: string): void {
  delete process.links[taskKey.toUpperCase()];
}

// SECURITY: on Windows "\" parts folders too, and "C:..." names another place, so "..\..\x" would leave the project folder (CWE-22).
// The same on every system: this file travels between machines.
const pathEscapes = (file: string): boolean => /^(?:[\\/]|[A-Za-z]:)/.test(file) || file.split(/[\\/]/).includes("..");

/** The next free `m<N>` ID, counting from the module count plus one. */
function freeModuleId(process: DevelopmentProcess): string {
  let number = process.modules.length + 1;
  while (process.modules.some((m) => m.id === `m${number}`)) number += 1;
  return `m${number}`;
}

/**
 * Registers a module with a stable `m<N>` ID and, unless one is given, the default design file
 * `modules/<id>-<slug>.md` (Focus Queue `registerModule`, the CLI's `module add`).
 */
export function addModule(process: DevelopmentProcess, name: string, file?: string | null): DevelopmentModule {
  const trimmed = name.trim();
  if (trimmed === "") throw developmentErrors.unknownModule(name);
  if (process.modules.some((m) => m.name.toLowerCase() === trimmed.toLowerCase())) {
    throw new DevelopmentInputError(`A module named ${trimmed} already exists.`);
  }
  const id = freeModuleId(process);
  const given = file?.trim() ?? "";
  if (given !== "" && pathEscapes(given)) {
    throw new DevelopmentInputError(`Use a module file inside the project folder, such as ${moduleFileName(id, trimmed)}.`);
  }
  const module: DevelopmentModule = { id, name: trimmed, file: given === "" ? moduleFileName(id, trimmed) : given, criteriaAccepted: false, implemented: false, qaAccepted: false };
  process.modules.push(module);
  return module;
}

/**
 * Tracks a discovered module design file under its own ID when free, recording `modules/<file>`.
 * Tracking a file that is already tracked changes nothing.
 */
export function trackModuleFile(process: DevelopmentProcess, file: ModuleFileIdentity & { title: string }): void {
  if (file.moduleID === null || file.moduleID === undefined) {
    throw new DevelopmentInputError(`Only module design files (m<N>-<slug>.md) can be tracked; ${file.fileName} is a shared file.`);
  }
  if (moduleForFile(file, process.modules) !== null) return;
  let id = file.moduleID;
  if (process.modules.some((m) => m.id.toLowerCase() === id.toLowerCase())) id = freeModuleId(process);
  const display = moduleFileDisplayTitle(file.moduleID, file.title);
  const name = process.modules.some((m) => m.name.toLowerCase() === file.title.toLowerCase()) ? display : file.title;
  process.modules.push({ id, name, file: `${MODULE_PROJECT_FOLDER}/${file.fileName}`, criteriaAccepted: false, implemented: false, qaAccepted: false });
}

function moduleIndex(process: DevelopmentProcess, moduleID: string): number {
  const index = process.modules.findIndex((m) => m.id === moduleID);
  if (index < 0) throw developmentErrors.unknownModule(moduleID);
  return index;
}

/** One-move module status. Criteria acceptance keeps the sequential gate; earlier states undo later flags. */
export function setModuleStatus(process: DevelopmentProcess, moduleID: string, status: DevelopmentModuleStatus): void {
  const index = moduleIndex(process, moduleID);
  const module = process.modules[index]!;
  if (status === "criteriaAccepted") {
    const blocker = moduleBlockedBy(process, moduleID);
    if (blocker !== null) throw developmentErrors.outOfOrderAcceptance(module.name, blocker.name);
  }
  applyModuleStatus(status, module);
}

/** Accepts a module's criteria; sequential review requires every module listed before it. */
export function acceptCriteria(process: DevelopmentProcess, moduleID: string): void {
  const index = moduleIndex(process, moduleID);
  const module = process.modules[index]!;
  const blocker = moduleBlockedBy(process, moduleID);
  if (blocker !== null) throw developmentErrors.outOfOrderAcceptance(module.name, blocker.name);
  delete module.selectedStatus;
  module.criteriaAccepted = true;
}

export function setModuleImplemented(process: DevelopmentProcess, moduleID: string, implemented: boolean): void {
  const module = process.modules[moduleIndex(process, moduleID)]!;
  delete module.selectedStatus;
  module.implemented = implemented;
}

export function setModuleQAAccepted(process: DevelopmentProcess, moduleID: string, accepted: boolean): void {
  const module = process.modules[moduleIndex(process, moduleID)]!;
  delete module.selectedStatus;
  module.qaAccepted = accepted;
}

/** Parallel is stored as absent so files keep their pre-setting shape. */
export function setModuleReviewOrder(process: DevelopmentProcess, order: DevelopmentModuleReviewOrder): void {
  if (!(MODULE_REVIEW_ORDERS as readonly string[]).includes(order)) throw new DevelopmentInputError(`Use parallel or sequential, not ${String(order)}.`);
  if (order === "sequential") process.moduleReviewOrder = "sequential";
  else delete process.moduleReviewOrder;
}

/** Maps a catalog Planning document to the project's own file name; null or the catalog name restores it. */
export function setArtifactName(process: DevelopmentProcess, artifact: string, file: string | null): void {
  if (stepForArtifact(artifact, true) === undefined || isContractFileName(artifact)) {
    const names = Object.keys(ARTIFACT_GUIDELINES).sort().join(", ");
    throw new DevelopmentInputError(`${artifact} is not a Planning document that can be renamed. Use one of: ${names}.`);
  }
  const trimmed = file?.trim() ?? "";
  if (trimmed !== "" && (pathEscapes(trimmed) || !trimmed.toLowerCase().endsWith(".md"))) {
    throw new DevelopmentInputError("Use a Markdown file name inside the project folder, such as architecture.md.");
  }
  const names: Record<string, string> = { ...(process.artifactNames ?? {}) };
  if (trimmed === "" || trimmed === artifact) delete names[artifact];
  else names[artifact] = trimmed;
  if (Object.keys(names).length === 0) delete process.artifactNames;
  else process.artifactNames = names;
}

// ------------------------------------------------------------------------------- task key aliases

/**
 * KAI-156 lane F: projects a stored process onto current task keys. `aliases` maps a former key
 * (uppercase, task_key_aliases) to the task's current key (uppercase). development.json is not part
 * of the rekey's database transaction, so it may still hold old keys; every reader projects at load,
 * so ECX-001 and its former key ECC-001 give the same link, step, guideline, dependencies and concept
 * results, and reconcile (which drops links of unknown tasks) never sees an old key. When a stored
 * old key and its current key both hold a link, the newer `updatedAt` wins; dependency lists merge.
 * Returns whether anything changed.
 */
export function projectTaskKeys(process: DevelopmentProcess, aliases: ReadonlyMap<string, string>): boolean {
  if (aliases.size === 0) return false;
  const current = (key: string): string => aliases.get(key.toUpperCase()) ?? key.toUpperCase();
  let changed = false;
  const links: Record<string, DevelopmentTaskLink> = {};
  for (const [key, value] of Object.entries(process.links)) {
    const to = current(key);
    if (to !== key) changed = true;
    const held = links[to];
    if (held === undefined || held.updatedAt < value.updatedAt || (held.updatedAt === value.updatedAt && key === to)) links[to] = value;
  }
  const dependencies: Record<string, string[]> = {};
  for (const [key, list] of Object.entries(process.dependencies)) {
    const to = current(key);
    if (to !== key) changed = true;
    const merged = dependencies[to] ?? [];
    for (const id of list) {
      const prereq = current(id);
      if (prereq !== id) changed = true;
      if (prereq !== to && !merged.includes(prereq)) merged.push(prereq);
    }
    if (merged.length > 0) dependencies[to] = merged;
  }
  if (!changed) return false;
  process.links = links;
  process.dependencies = dependencies;
  return true;
}

/** The current key a possibly former `taskKey` names (uppercase). */
export function currentTaskKey(aliases: ReadonlyMap<string, string>, taskKey: string): string {
  return aliases.get(taskKey.toUpperCase()) ?? taskKey.toUpperCase();
}
