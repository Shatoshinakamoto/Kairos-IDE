// KAI-110 lane 1: port of Focus Queue's Tests/FocusQueueCoreTests/DevelopmentProcessTests.swift
// (one test per Swift @Test, same order, Swift name in the title), plus decode/encode and
// reconcile cases the kairosd lane relies on. File-backed cases (permissions, ensure) are in
// services/kairosd/test/development-store.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEVELOPMENT_PHASES,
  DevelopmentInputError,
  DevelopmentProcessError,
  PHASE_BRIEFS,
  acceptCriteria,
  addModule,
  currentStep,
  decodeDevelopmentProcess,
  defaultDevelopmentProcess,
  effectiveModuleReviewOrder,
  encodeDevelopmentProcess,
  gatingSteps,
  link,
  linkedTaskIDs,
  moduleBlockedBy,
  nextPhase,
  parseDevelopmentProcess,
  pendingSteps,
  phaseIsAccepted,
  raise,
  reconcile,
  setArtifactChecked,
  setArtifactName,
  setEnabled,
  setModuleImplemented,
  setModuleQAAccepted,
  setModuleReviewOrder,
  setPhase,
  setPlanningGuidelines,
  setStepStatus,
  stepStatus,
  stepsIn,
  tasksAhead,
  unlink,
} from "../dist/development/index.js";
import { memoryStore } from "./development-helpers.mjs";

const refusal = (code, message) => (error) => {
  assert.ok(error instanceof DevelopmentProcessError, `expected DevelopmentProcessError, got ${error}`);
  assert.equal(error.code, code);
  if (message !== undefined) assert.equal(error.message, message);
  return true;
};

test("catalogCoversPhases: the catalog covers all five phases in order with the designed steps", () => {
  assert.deepEqual([...DEVELOPMENT_PHASES], ["planning", "phase0", "implementation", "prerelease", "release"]);
  assert.equal(nextPhase("planning"), "phase0");
  assert.equal(nextPhase("release"), null);
  const planning = stepsIn("planning");
  assert.deepEqual(planning.map((s) => s.id), ["concept", "research", "prd", "modules", "devplan", "contract"]);
  assert.deepEqual([...planning.find((s) => s.id === "concept").artifacts], ["concept.md"]);
  assert.deepEqual(planning.filter((s) => s.isExperimental).map((s) => s.id), ["modules"]);
  assert.deepEqual(DEVELOPMENT_PHASES.flatMap((p) => stepsIn(p)).filter((s) => s.isExperimental).map((s) => s.id), ["modules"]);
  assert.deepEqual(stepsIn("phase0").map((s) => s.id), ["scaffolding", "phase0-qa"]);
  assert.deepEqual(stepsIn("implementation").map((s) => s.id), ["build", "module-qa"]);
  const ids = DEVELOPMENT_PHASES.flatMap((p) => stepsIn(p).map((s) => s.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(stepsIn("prerelease").map((s) => s.id), ["beta", "latency"]);
  assert.deepEqual(stepsIn("release").map((s) => s.id), ["security", "staging", "deployment"]);
});

test("ensureCreatesFile (pure part): a new process is enabled, in Planning, not accepted; a second ensure keeps state", () => {
  const store = memoryStore();
  assert.equal(store.load(), null);
  const process = store.mutate(() => {});
  assert.ok(process.enabled && process.currentPhase === "planning");
  assert.equal(phaseIsAccepted(process), false);
  store.mutate((p) => setStepStatus(p, "concept", "done"));
  const kept = store.load() ?? store.mutate(() => {});
  assert.equal(kept.steps.concept.status, "done");
});

test("stepStatusFlow: step status moves through pending, done, and accepted within the current phase only", () => {
  const store = memoryStore();
  let process = store.mutate((p) => setStepStatus(p, "concept", "inProgress"));
  assert.equal(stepStatus(process, "concept"), "inProgress");
  assert.equal(pendingSteps(process)[0].id, "concept");
  process = store.mutate((p) => setStepStatus(p, "concept", "accepted"));
  assert.equal(pendingSteps(process)[0].id, "research");
  assert.throws(() => store.mutate((p) => setStepStatus(p, "beta", "done")), refusal("unknown_step", "No step with id beta in this phase."));
  assert.throws(() => store.mutate((p) => setStepStatus(p, "nope", "done")), refusal("unknown_step"));
  for (const step of stepsIn("planning")) process = store.mutate((p) => setStepStatus(p, step.id, "accepted"));
  assert.ok(process.currentPhase === "phase0" && !phaseIsAccepted(process));
  process = store.mutate((p) => setPhase(p, "planning"));
  assert.ok(phaseIsAccepted(process));
});

test("parallelModuleAcceptance: module criteria acceptance is parallel by default", () => {
  const store = memoryStore();
  store.mutate((p) => addModule(p, "Auth", "modules/auth.md"));
  let process = store.mutate((p) => addModule(p, "Sync", "modules/sync.md"));
  assert.ok(process.moduleReviewOrder === undefined && effectiveModuleReviewOrder(process) === "parallel");
  process = store.mutate((p) => acceptCriteria(p, process.modules[1].id));
  assert.ok(process.modules[1].criteriaAccepted && !process.modules[0].criteriaAccepted);
  assert.ok(!encodeDevelopmentProcess(store.load()).includes("moduleReviewOrder"));
});

test("sequentialModuleAcceptance: module criteria acceptance is sequential when the project chooses it", () => {
  const store = memoryStore();
  store.mutate((p) => addModule(p, "Auth", "modules/auth.md"));
  store.mutate((p) => addModule(p, "Sync", "modules/sync.md"));
  let process = store.mutate((p) => setModuleReviewOrder(p, "sequential"));
  assert.equal(store.load().moduleReviewOrder, "sequential");
  const [auth, sync] = process.modules;
  assert.equal(moduleBlockedBy(process, sync.id)?.name, "Auth");
  assert.throws(() => store.mutate((p) => acceptCriteria(p, sync.id)), (error) => {
    refusal("out_of_order_acceptance")(error);
    assert.deepEqual({ ...error.detail }, { module: "Sync", blocked_by: "Auth" });
    assert.equal(error.message, "Accept Auth's success criteria before Sync's; this project reviews modules in order. Switch module review to parallel in the Project tab to accept them in any order.");
    return true;
  });
  process = store.mutate((p) => acceptCriteria(p, auth.id));
  assert.ok(process.modules[0].criteriaAccepted);
  process = store.mutate((p) => acceptCriteria(p, sync.id));
  assert.ok(process.modules[1].criteriaAccepted);
  assert.throws(() => store.mutate((p) => acceptCriteria(p, "missing")), refusal("unknown_module", "No module with id missing."));
  store.mutate((p) => setModuleImplemented(p, auth.id, true));
  store.mutate((p) => setModuleQAAccepted(p, auth.id, true));
  const reloaded = store.load();
  assert.ok(reloaded.modules[0].implemented && reloaded.modules[0].qaAccepted);
  assert.equal(reloaded.modules[1].implemented, false);
});

test("enabledFlag: the enabled flag round-trips and defaults on for new processes", () => {
  const store = memoryStore();
  assert.ok(store.mutate((p) => setEnabled(p, true)).enabled);
  assert.ok(!store.mutate((p) => setEnabled(p, false)).enabled);
  assert.ok(!store.load().enabled);
});

test("phaseBriefs: brief guidance exists for every phase and stays concise", () => {
  for (const phase of DEVELOPMENT_PHASES) {
    assert.ok(PHASE_BRIEFS[phase].length > 0);
    assert.ok(PHASE_BRIEFS[phase].length < 300, `${phase} brief should stay concise`);
  }
  assert.ok(PHASE_BRIEFS.planning.includes("planning artifacts"));
  assert.ok(PHASE_BRIEFS.implementation.includes("success criteria"));
});

test("artifactCheckOffCompletesStep: checking off every existing artifact marks the step done; partial check-offs do not", () => {
  const store = memoryStore();
  const files = new Set(["research.md", "design.md"]);
  const exists = (file) => files.has(file);
  let process = store.mutate((p) => setArtifactChecked(p, "research", "research.md", true, exists));
  assert.equal(stepStatus(process, "research"), "pending");
  assert.deepEqual(process.steps.research.checkedArtifacts, ["research.md"]);
  process = store.mutate((p) => setArtifactChecked(p, "research", "design.md", true, exists));
  assert.equal(stepStatus(process, "research"), "done");
  assert.equal(process.steps.research.note, "All documents reviewed.");
  assert.equal(process.steps.research.source, "human");
  process = store.mutate((p) => setArtifactChecked(p, "research", "design.md", false, exists));
  assert.equal(stepStatus(process, "research"), "done");
  assert.deepEqual(process.steps.research.checkedArtifacts, ["research.md"]);
  process = store.mutate((p) => setStepStatus(p, "research", "pending"));
  assert.deepEqual(process.steps.research.checkedArtifacts, ["research.md"]);
  assert.equal(process.steps.research.status, "pending");
  const mutable = structuredClone(process);
  assert.equal(raise(mutable, "research", "inProgress", "tasks", null), false, "A human reset to pending holds against automatic raises");
  mutable.steps.research.source = "steward";
  assert.equal(raise(mutable, "research", "done", "steward", "evidence"), true);
  assert.deepEqual(mutable.steps.research.checkedArtifacts, ["research.md"]);
  assert.throws(() => store.mutate((p) => setArtifactChecked(p, "prd", "prd.md", true, exists)),
    refusal("missing_artifact", "prd.md does not exist yet; create the document before checking it off."));
  assert.throws(() => store.mutate((p) => setArtifactChecked(p, "prd", "design.md", true, exists)), refusal("unknown_step", "No step with id prd in this phase."));
});

test("stepStateDecodesWithoutCheckedArtifacts: step state files written before artifact reviews decode as unchecked", () => {
  const process = decodeDevelopmentProcess({ steps: { concept: { status: "done", note: "older file", updatedAt: "2026-11-09T00:00:00.000Z", source: "human" } } });
  const state = process.steps.concept;
  assert.ok(state.status === "done" && state.checkedArtifacts.length === 0 && state.source === "human");
});

test("experimentalModulesStepDoesNotGate: the experimental modules step never gates Planning", () => {
  const store = memoryStore();
  let process = store.mutate((p) => setStepStatus(p, "modules", "inProgress"));
  assert.equal(currentStep(process)?.id, "concept");
  assert.ok(!pendingSteps(process).map((s) => s.id).includes("modules"));
  assert.deepEqual(gatingSteps(process).map((s) => s.id), ["concept", "research", "prd", "devplan", "contract"]);
  store.mutate((p) => addModule(p, "Core", null));
  for (const id of ["concept", "research", "prd", "devplan", "contract"]) process = store.mutate((p) => setStepStatus(p, id, "accepted"));
  assert.equal(process.currentPhase, "phase0");
  assert.equal(process.steps.modules.status, "inProgress");
  assert.equal(process.modules[0].criteriaAccepted, false);
});

// ------------------------------------------------------------------ Kairos additions

test("lenient decode: every field optional, absent enabled is off, wrong types are malformed_file", () => {
  const empty = decodeDevelopmentProcess({}, { now: "2026-12-02T00:00:00.000Z" });
  assert.deepEqual(empty, { schemaVersion: 1, enabled: false, currentPhase: "planning", steps: {}, modules: [], links: {}, dependencies: {}, contracts: {}, updatedAt: "2026-12-02T00:00:00.000Z" });
  assert.throws(() => parseDevelopmentProcess("{not json"), refusal("malformed_file"));
  assert.throws(() => decodeDevelopmentProcess([]), refusal("malformed_file"));
  assert.throws(() => decodeDevelopmentProcess({ enabled: "yes" }), refusal("malformed_file"));
  assert.throws(() => decodeDevelopmentProcess({ currentPhase: "beta" }), refusal("malformed_file"));
  assert.throws(() => decodeDevelopmentProcess({ steps: { concept: { status: "finished" } } }), refusal("malformed_file"));
  // Swift reads moduleReviewOrder with try?: an unknown value is parallel, not a failure.
  assert.equal(decodeDevelopmentProcess({ moduleReviewOrder: "zigzag" }).moduleReviewOrder, undefined);
  // Task keys normalize to uppercase.
  const lower = decodeDevelopmentProcess({ links: { "kai-1": { phase: "planning", step: "concept", source: "human" } }, dependencies: { "kai-2": ["kai-1"] } });
  assert.deepEqual(Object.keys(lower.links), ["KAI-1"]);
  assert.deepEqual(lower.dependencies, { "KAI-2": ["KAI-1"] });
});

test("canonical encode: sorted keys, absent optionals omitted, decode(encode(p)) is p", () => {
  const p = defaultDevelopmentProcess("2026-12-02T00:00:00.000Z");
  link(p, "kai-9", "concept", null, "2026-12-02T00:00:00.000Z");
  const text = encodeDevelopmentProcess(p);
  assert.ok(text.endsWith("}\n"));
  assert.deepEqual(Object.keys(JSON.parse(text)), [...Object.keys(JSON.parse(text))].sort());
  assert.ok(!text.includes("moduleID") && !text.includes("planningGuidelines"));
  assert.deepEqual(decodeDevelopmentProcess(JSON.parse(text)), p);
  assert.equal(encodeDevelopmentProcess(decodeDevelopmentProcess(JSON.parse(text))), text);
});

test("reconcile raises a linked step from task status and marks modules implemented when linked work closes", () => {
  const p = defaultDevelopmentProcess();
  link(p, "KAI-1", "concept");
  link(p, "KAI-2", "concept");
  const open = [{ id: "KAI-1", title: "a", summary: "", status: "in-progress", isOpen: true }, { id: "KAI-2", title: "b", summary: "", status: "backlog", isOpen: true }];
  assert.equal(reconcile(p, open), true);
  assert.equal(p.steps.concept.status, "inProgress");
  assert.equal(p.steps.concept.source, "tasks");
  assert.equal(p.steps.concept.note, "Linked tasks open: KAI-1, KAI-2.");
  assert.equal(reconcile(p, open), false, "a second pass changes nothing");
  const closed = open.map((t) => ({ ...t, status: "resolved", isOpen: false }));
  assert.equal(reconcile(p, closed), true);
  assert.equal(p.steps.concept.status, "done");
  assert.equal(p.steps.concept.note, "Linked tasks closed: KAI-1, KAI-2.");
  // Links to tasks that left the project are dropped; accepted is never reached automatically.
  assert.equal(reconcile(p, closed.slice(0, 1)), true);
  assert.deepEqual(Object.keys(p.links), ["KAI-1"]);
  assert.equal(p.steps.concept.status, "done");
});

test("tasksAhead names the nearest later phase with open linked tasks", () => {
  const p = defaultDevelopmentProcess();
  link(p, "KAI-3", "scaffolding");
  link(p, "KAI-1", "build");
  link(p, "KAI-2", "scaffolding");
  link(p, "KAI-4", null);
  const tickets = ["KAI-1", "KAI-2", "KAI-3", "KAI-4"].map((id) => ({ id, title: id, summary: "", status: "backlog", isOpen: id !== "KAI-3" }));
  assert.deepEqual(tasksAhead(p, tickets), { phase: "phase0", taskIDs: ["KAI-2"] });
  assert.deepEqual(linkedTaskIDs(p, { step: "concept" }), []);
  unlink(p, "kai-2");
  assert.deepEqual(tasksAhead(p, tickets), { phase: "implementation", taskIDs: ["KAI-1"] });
});

test("link refuses unknown steps and modules; artifact names validate and store absent when cleared", () => {
  const p = defaultDevelopmentProcess();
  assert.throws(() => link(p, "KAI-1", "nope"), refusal("unknown_step"));
  assert.throws(() => link(p, "KAI-1", "build", "Auth"), refusal("unknown_module", "No module with id Auth."));
  addModule(p, "Auth");
  link(p, "kai-1", "build", "auth");
  assert.deepEqual({ ...p.links["KAI-1"], updatedAt: "x" }, { phase: "implementation", step: "build", moduleID: "m1", source: "human", updatedAt: "x" });
  assert.throws(() => addModule(p, "auth"), (e) => e instanceof DevelopmentInputError && e.message === "A module named auth already exists.");
  assert.throws(() => addModule(p, "Sync", "../x.md"), (e) => e instanceof DevelopmentInputError && e.message === "Use a module file inside the project folder, such as modules/m2-sync.md.");
  // Windows' own ways out of the folder, refused on every system because the file travels (KWB-08).
  for (const file of ["..\\x.md", "modules\\..\\..\\x.md", "C:\\x.md", "C:x.md", "\\\\server\\share\\x.md"]) assert.throws(() => addModule(p, "Sync", file), DevelopmentInputError, file);
  assert.throws(() => setArtifactName(p, "agent-contract.md", "x.md"), (e) => e instanceof DevelopmentInputError && e.message === "agent-contract.md is not a Planning document that can be renamed. Use one of: concept.md, design.md, devplan.md, prd.md, research.md, technical-design.md.");
  assert.throws(() => setArtifactName(p, "prd.md", "/etc/prd.md"), (e) => e instanceof DevelopmentInputError && e.message === "Use a Markdown file name inside the project folder, such as architecture.md.");
  setArtifactName(p, "technical-design.md", "technical-design-master-plan.md");
  assert.deepEqual(p.artifactNames, { "technical-design.md": "technical-design-master-plan.md" });
  setArtifactName(p, "technical-design.md", null);
  assert.equal(p.artifactNames, undefined);
  setPlanningGuidelines(p, true);
  assert.equal(p.planningGuidelines, true);
  setPlanningGuidelines(p, false);
  assert.equal("planningGuidelines" in p, false);
});
