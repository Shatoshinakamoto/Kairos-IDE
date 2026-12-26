// KAI-110 lane 1: development.get and development.mutate through a real kairosd process: enable,
// step status with phase advance, link (the task must exist), cycle refusal, artifact check-off
// refusal for a missing file, reconcile raising a step from task status (on get and on task events),
// receipts and replay, the development.updated event, and strict schemas on the wire.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { openReaderDatabase } from "../../../packages/storage/dist/open.js";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("development.get and development.mutate work end to end against kairosd", { timeout: 90_000 }, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const ok = (response) => {
    assert.equal(response.ok, true, JSON.stringify(response).slice(0, 600));
    return response.body;
  };
  const projectId = ok(await c.request("project.create", { command_id: uuidv7(), name: "Process wire" })).project_id;
  const createTask = async (key, title) => ok(await c.request("task.create", { command_id: uuidv7(), project_id: projectId, title, key }));
  const first = await createTask("PRC-001", "Write the concept");
  const second = await createTask("PRC-002", "Write research");
  const mutate = (op, commandId = uuidv7()) => c.request("development.mutate", { command_id: commandId, project_id: projectId, op });
  const projectDir = join(support, "projects", projectId);
  const file = join(projectDir, "development.json");

  // No file yet: process null, every catalog artifact listed as missing, tickets listed.
  const empty = ok(await c.request("development.get", { project_id: projectId }));
  assert.equal(empty.process, null);
  assert.equal(empty.project_dir, projectDir);
  assert.equal(empty.project_name, "Process wire");
  assert.equal(empty.module_folder, join(projectDir, "modules"), "no repository: the project folder's modules");
  assert.deepEqual(empty.tickets.map((x) => [x.id, x.isOpen, x.status]), [["PRC-001", true, "backlog"], ["PRC-002", true, "backlog"]]);
  assert.ok(empty.artifacts.some((a) => a.artifact === "concept.md" && a.step_id === "concept" && !a.exists && !a.checked));
  assert.deepEqual(empty.module_files, []);

  // Enable: creates the folder's development.json, 0600, enabled, Planning; receipted.
  const enabled = ok(await mutate({ kind: "set_enabled", enabled: true }));
  assert.equal(enabled.process.enabled, true);
  assert.equal(enabled.process.currentPhase, "planning");
  assert.equal(enabled.receipt.type, "development.mutate");
  assert.equal(enabled.receipt.replayed, false);
  if (!IS_WINDOWS) assert.equal(statSync(file).mode & 0o777, 0o600); // Windows has no file modes: the support folder's access list keeps other accounts out (windows-acl.ts).
  assert.equal(JSON.parse(readFileSync(file, "utf8")).enabled, true);

  // Replay: the same command_id answers the same result, replayed, and writes nothing more.
  const commandId = uuidv7();
  const accepted = ok(await mutate({ kind: "set_step_status", step: "concept", status: "accepted", note: "Read it." }, commandId));
  assert.equal(accepted.process.steps.concept.status, "accepted");
  assert.equal(accepted.process.steps.concept.source, "human");
  const replay = ok(await mutate({ kind: "set_step_status", step: "concept", status: "accepted", note: "Read it." }, commandId));
  assert.equal(replay.receipt.replayed, true);
  assert.deepEqual(replay.process, accepted.process);
  const conflict = await mutate({ kind: "set_enabled", enabled: false }, commandId);
  assert.equal(conflict.error.code, "E_IDEMPOTENCY_CONFLICT");

  // Step status with phase advance: accepting the last gating Planning step moves to Phase 0.
  let process;
  for (const step of ["research", "prd", "devplan", "contract"]) process = ok(await mutate({ kind: "set_step_status", step, status: "accepted" })).process;
  assert.equal(process.currentPhase, "phase0");
  const wrongPhase = await mutate({ kind: "set_step_status", step: "concept", status: "done" });
  assert.equal(wrongPhase.error.code, "E_REFUSED");
  assert.equal(wrongPhase.error.details.code, "unknown_step");
  assert.equal(wrongPhase.error.message, "No step with id concept in this phase.");
  ok(await mutate({ kind: "set_phase", phase: "planning" }));

  // Link: a human link to a step; the task must exist in the project.
  const linked = ok(await mutate({ kind: "link", task_key: "prc-001", step: "concept" })).process;
  assert.deepEqual({ ...linked.links["PRC-001"], updatedAt: "" }, { phase: "planning", step: "concept", source: "human", updatedAt: "" });
  const missingTask = await mutate({ kind: "link", task_key: "PRC-404", step: "concept" });
  assert.equal(missingTask.error.code, "E_NOT_FOUND");
  assert.equal(missingTask.error.message, "PRC-404 is not a task in Process wire.");
  const missingPrereq = await mutate({ kind: "set_dependencies", task_key: "PRC-001", prerequisites: ["prc-404"] });
  assert.equal(missingPrereq.error.message, "PRC-404 is not a task in Process wire.");
  ok(await mutate({ kind: "link", task_key: "PRC-002", step: "research" }));

  // Cycle refusal.
  ok(await mutate({ kind: "set_dependencies", task_key: "PRC-002", prerequisites: ["PRC-001"] }));
  const cycle = await mutate({ kind: "set_dependencies", task_key: "PRC-001", prerequisites: ["PRC-002"] });
  assert.equal(cycle.error.code, "E_REFUSED");
  assert.equal(cycle.error.details.code, "dependency_cycle");
  assert.deepEqual(cycle.error.details.path, ["PRC-001", "PRC-002", "PRC-001"]);
  assert.equal(cycle.error.message, "Dependencies would form a cycle: PRC-001 → PRC-002 → PRC-001.");

  // Artifact check-off: refused for a missing file, accepted once it exists.
  const missing = await mutate({ kind: "set_artifact_checked", step: "research", artifact: "research.md", checked: true });
  assert.equal(missing.error.code, "E_REFUSED");
  assert.equal(missing.error.details.code, "missing_artifact");
  assert.equal(missing.error.message, "research.md does not exist yet; create the document before checking it off.");
  writeFileSync(join(projectDir, "research.md"), "# Research\n");
  const checked = ok(await mutate({ kind: "set_artifact_checked", step: "research", artifact: "research.md", checked: true })).process;
  assert.deepEqual(checked.steps.research.checkedArtifacts, ["research.md"]);
  const listed = ok(await c.request("development.get", { project_id: projectId })).artifacts.find((a) => a.artifact === "research.md");
  assert.deepEqual(listed, { artifact: "research.md", file: "research.md", step_id: "research", exists: true, checked: true });

  // Input errors are E_INVALID_ARGUMENT with Focus Queue's text.
  ok(await mutate({ kind: "add_module", name: "Coordinator" }));
  const duplicate = await mutate({ kind: "add_module", name: "coordinator" });
  assert.equal(duplicate.error.code, "E_INVALID_ARGUMENT");
  assert.equal(duplicate.error.message, "A module named coordinator already exists.");

  // A no-op mutation is receipted but writes nothing.
  const before = readFileSync(file, "utf8");
  ok(await mutate({ kind: "set_enabled", enabled: true }));
  assert.equal(readFileSync(file, "utf8"), before);

  // Reconcile on get: a task linked to the pending modules step raises it to inProgress with the
  // tasks source and evidence note; the accepted concept step is never lowered.
  await createTask("PRC-003", "Module stubs");
  ok(await mutate({ kind: "link", task_key: "PRC-003", step: "modules" }));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).steps.modules, undefined);
  const viaGet = ok(await c.request("development.get", { project_id: projectId })).process;
  assert.equal(viaGet.steps.concept.status, "accepted");
  assert.deepEqual({ ...viaGet.steps.modules, updatedAt: "" }, { status: "inProgress", note: "Linked tasks open: PRC-003.", source: "tasks", checkedArtifacts: [], updatedAt: "" });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).steps.modules.status, "inProgress", "get wrote the reconcile");
  ok(await mutate({ kind: "set_step_status", step: "research", status: "inProgress" }));

  // Reconcile on task events: closing PRC-002 raises research to done without any get.
  const revision = second.revision ?? 0;
  ok(await c.request("task.update", { command_id: uuidv7(), task_id: second.task_id, expected_revision: revision, status: "resolved" }));
  let raised = null;
  for (let i = 0; i < 100 && raised?.status !== "done"; i += 1) {
    await sleep(100);
    raised = JSON.parse(readFileSync(file, "utf8")).steps.research;
  }
  assert.equal(raised.status, "done");
  assert.equal(raised.source, "tasks");
  assert.equal(raised.note, "Linked tasks closed: PRC-002.");

  // development.updated events on the project aggregate, one per changed write.
  const reader = openReaderDatabase({ supportDir: support });
  t.after(() => reader.close());
  const events = reader.prepare("SELECT aggregate_type, aggregate_id, payload_json FROM events WHERE type = 'development.updated' ORDER BY seq").all();
  assert.ok(events.length >= 10, `${events.length} development.updated events`);
  assert.ok(events.every((e) => e.aggregate_type === "project" && e.aggregate_id === projectId));
  assert.deepEqual(JSON.parse(events[0].payload_json), { project_id: projectId, enabled: true, phase: "planning" });
  assert.ok(events.some((e) => JSON.parse(e.payload_json).phase === "phase0"));

  // A malformed file is refused and never overwritten.
  writeFileSync(file, "{ not json");
  const malformed = await mutate({ kind: "set_enabled", enabled: true });
  assert.equal(malformed.error.code, "E_REFUSED");
  assert.equal(malformed.error.details.code, "malformed_file");
  assert.equal(readFileSync(file, "utf8"), "{ not json");
  assert.deepEqual(c.violations, []);
  void first;

  // Strict schemas on the wire and roles.
  const lax = await ksp.KspClient.connect(socketPath(support), { strict: false });
  t.after(() => lax.close());
  await lax.hello({ token, role: "desktop", capabilities: [] });
  const badOp = await lax.request("development.mutate", { command_id: uuidv7(), project_id: projectId, op: { kind: "explode" } });
  assert.equal(badOp.error.code, "E_SCHEMA");
  const unknownProject = await lax.request("development.get", { project_id: uuidv7() });
  assert.equal(unknownProject.error.code, "E_NOT_FOUND");
});

test("development.get creates nothing for a project with no process, and module files come from both folders", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "cli", capabilities: [] });
  const projectId = (await c.request("project.create", { command_id: uuidv7(), name: "Modules" })).body.project_id;
  const modules = join(support, "projects", projectId, "modules");
  mkdirSync(modules, { recursive: true });
  writeFileSync(join(modules, "m2-store.md"), "# M2: Store\n\n**Status:** draft\n");
  writeFileSync(join(modules, "notes.md"), "# Shared notes\n");
  const got = await c.request("development.get", { project_id: projectId });
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.body.process, null);
  assert.throws(() => statSync(join(support, "projects", projectId, "development.json")), /ENOENT/, "get writes no file for a project without a process");
  assert.deepEqual(got.body.module_files.map((f) => [f.file, f.module_id ?? null, f.title, f.location, f.status]), [
    ["m2-store.md", "m2", "Store", "project", "draft"],
    ["notes.md", null, "Shared notes", "project", ""],
  ]);
  const tracked = await c.request("development.mutate", { command_id: uuidv7(), project_id: projectId, op: { kind: "track_module_file", file: "m2-store.md" } });
  assert.equal(tracked.ok, true, JSON.stringify(tracked));
  assert.deepEqual(tracked.body.process.modules.map((m) => [m.id, m.name, m.file]), [["m2", "Store", "modules/m2-store.md"]]);
  const again = await c.request("development.get", { project_id: projectId });
  assert.equal(again.body.module_files[0].tracked_as, "m2");
  const shared = await c.request("development.mutate", { command_id: uuidv7(), project_id: projectId, op: { kind: "track_module_file", file: "notes.md" } });
  assert.equal(shared.error.code, "E_INVALID_ARGUMENT");
  assert.equal(shared.error.message, "Only module design files (m<N>-<slug>.md) can be tracked; notes.md is a shared file.");
  assert.deepEqual(c.violations, []);
});

test("integration: the project wizard writes development.json through lane 1's store in a real kairosd", { timeout: 60_000 }, async (t) => {
  const { DRAFT_DEFAULTS } = await import("../dist/project-setup/service.js");
  const { realpathSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "kd-wizard-")));
  t.after(() => removeFolder(parent));
  const draft = { ...DRAFT_DEFAULTS, project_id: uuidv7(), folder_mode: "new", folder_path: parent, new_folder_name: "Wizard app", name: "Wizard app",
    task_prefix: "WIZ", purpose: "Try the process.", enable_development_process: true, planning_guidelines: true };
  const done = await c.request("project.setup", { command_id: uuidv7(), draft });
  assert.equal(done.ok, true, JSON.stringify(done).slice(0, 600));
  const file = join(done.body.project_dir, "development.json");
  if (!IS_WINDOWS) assert.equal(statSync(file).mode & 0o777, 0o600);
  // Lane 1's canonical encoding (sorted keys), not the stand-in's insertion order.
  const text = readFileSync(file, "utf8");
  const keys = Object.keys(JSON.parse(text));
  assert.deepEqual(keys, [...keys].sort());
  const got = await c.request("development.get", { project_id: draft.project_id });
  assert.equal(got.ok, true, JSON.stringify(got).slice(0, 600));
  assert.equal(got.body.process.enabled, true);
  assert.equal(got.body.process.planningGuidelines, true);
  const reader = openReaderDatabase({ supportDir: support });
  t.after(() => reader.close());
  const events = reader.prepare("SELECT aggregate_id, payload_json FROM events WHERE type = 'development.updated'").all();
  assert.deepEqual(events.map((e) => [e.aggregate_id, JSON.parse(e.payload_json).enabled]), [[draft.project_id, true]], "the wizard's write appended development.updated");
  assert.deepEqual(c.violations, []);
});
