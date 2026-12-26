// KAI-110 lane 2: the development tool methods through a real kairosd, strict schemas on the wire:
// development.map writes project-map.html for a fixture project (receipted, replayed, refused
// with the process off), development.guideline installs read-only copies, the contract methods
// sign, list, revoke, and discard, development.steward_state answers, and development.sync is
// refused while Settings turns the steward off. The steward and placement are off in this
// support folder, so no model CLI ever runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const PLAN = `# Demo development plan

## A. Planning completion

- **A1. Write the module files.**
  Deps: none. Gate: files exist.

## Phase 1 — Build

- [ ] **1.1. Core protocol.** Task: MAP-001
  Deps: A1. Gate: round trip validates.
- [ ] **1.2. Storage.**
  Deps: 1.1. Gate: assertions pass.

## Task set

| Leaf | Task |
|---|---|
| 1.2 | MAP-002 |
`;

const CONTRACT = "# Map engineering agent contract\n\n## Essentials\n\n- **Done means verified.** Show the command and its output.\n\n## Recommended\n";

test("development tool methods work end to end against kairosd", { timeout: 90_000 }, async (t) => {
  const support = tempSupport(t);
  mkdirSync(support, { recursive: true });
  writeFileSync(join(support, "settings.json"), JSON.stringify({ "placement.enabled": false, "development.steward": false }));
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const ok = (response) => {
    assert.equal(response.ok, true, JSON.stringify(response).slice(0, 600));
    return response.body;
  };
  const projectId = ok(await c.request("project.create", { command_id: uuidv7(), name: "Map demo" })).project_id;
  for (const [key, title] of [["MAP-001", "Core protocol"], ["MAP-002", "Storage worker"], ["MAP-003", "Fix the docs build"]]) {
    ok(await c.request("task.create", { command_id: uuidv7(), project_id: projectId, title, key }));
  }
  const projectDir = join(support, "projects", projectId);

  // development.map: refused with no enabled process, then written for the fixture project.
  const off = await c.request("development.map", { command_id: uuidv7(), project_id: projectId });
  assert.equal(off.error.code, "E_REFUSED");
  assert.equal(off.error.details.code, "process_off");
  assert.equal(off.error.message, "Map demo has no enabled development process, so it has no project map.");
  ok(await c.request("development.mutate", { command_id: uuidv7(), project_id: projectId, op: { kind: "set_enabled", enabled: true } }));
  writeFileSync(join(projectDir, "devplan.md"), PLAN);
  writeFileSync(join(projectDir, "prd.md"), "# Map demo PRD\n");
  const commandId = uuidv7();
  const map = ok(await c.request("development.map", { command_id: commandId, project_id: projectId }));
  assert.equal(map.path, join(projectDir, "project-map.html"));
  assert.deepEqual([map.tasks, map.ghosts, map.edges, map.written], [3, 1, 2, true]);
  assert.equal(map.receipt.type, "development.map");
  const html = readFileSync(map.path, "utf8");
  if (!IS_WINDOWS) assert.equal(statSync(map.path).mode & 0o777, 0o600); // Windows has no file modes: the support folder's access list keeps other accounts out (windows-acl.ts).
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("<title>Map demo project map</title>"));
  assert.ok(html.includes('<meta name="generator" content="Kairos project map">'));
  for (const id of ["MAP-001", "MAP-002", "MAP-003", "ghost:A1", "doc:prd.md", "doc:devplan.md"]) assert.ok(html.includes(`data-id="${id}"`), id);
  assert.ok(html.includes("plan: devplan.md"));
  const replay = ok(await c.request("development.map", { command_id: commandId, project_id: projectId }));
  assert.equal(replay.receipt.replayed, true);
  const again = ok(await c.request("development.map", { command_id: uuidv7(), project_id: projectId }));
  assert.equal(again.written, false, "a stamp-only change leaves the file alone");

  // development.guideline: read-only installed copies.
  const guideline = ok(await c.request("development.guideline", { name: "concept-guideline.md" }));
  assert.equal(guideline.path, join(support, "development-guidelines", "concept-guideline.md"));
  assert.equal(readFileSync(guideline.path, "utf8"), guideline.text);
  assert.equal(statSync(guideline.path).mode & 0o777, 0o444);
  assert.ok(guideline.text.includes("Extract, never process."));
  assert.equal((await c.request("development.guideline", { name: "nope.md" })).error.code, "E_NOT_FOUND");

  // Contracts: list, sign the text on disk, refuse a stale text, revoke, discard a draft.
  const empty = ok(await c.request("development.contracts", { project_id: projectId }));
  assert.deepEqual(empty.contracts.map((x) => [x.role, x.state]), [["engineering", "missing"], ["orchestrator", "missing"]]);
  writeFileSync(join(projectDir, "agent-contract.md"), CONTRACT);
  const stale = await c.request("development.contract_sign", { command_id: uuidv7(), project_id: projectId, role: "engineering", text: "# Something else\n" });
  assert.equal(stale.error.code, "E_REFUSED");
  assert.equal(stale.error.details.code, "changed_on_disk");
  const signed = ok(await c.request("development.contract_sign", { command_id: uuidv7(), project_id: projectId, role: "engineering", text: CONTRACT }));
  assert.equal(signed.contracts[0].state, "live");
  assert.equal(signed.contracts[0].signoff.signedBy, "human");
  assert.equal(signed.receipt.type, "development.contract_sign");
  const process = ok(await c.request("development.get", { project_id: projectId })).process;
  assert.equal(process.contracts.engineering.text, CONTRACT);
  assert.deepEqual(process.steps.contract.checkedArtifacts, ["agent-contract.md"]);
  writeFileSync(join(projectDir, "orchestration.draft.md"), "# Draft\n");
  const discarded = ok(await c.request("development.contract_discard_draft", { command_id: uuidv7(), project_id: projectId, role: "orchestrator" }));
  assert.equal(discarded.contracts[1].has_draft, false);
  const revoked = ok(await c.request("development.contract_revoke", { command_id: uuidv7(), project_id: projectId, role: "engineering" }));
  assert.equal(revoked.contracts[0].state, "unsigned");
  await assert.rejects(c.request("development.contract_revoke", { command_id: uuidv7(), project_id: projectId, role: "reviewer" }), /\/role enum/, "the role enum is on the wire");

  // The steward: idle, and development.sync is refused while Settings turns it off.
  assert.deepEqual(ok(await c.request("development.steward_state", { project_id: projectId })), { running: false });
  const sync = await c.request("development.sync", { command_id: uuidv7(), project_id: projectId });
  assert.equal(sync.error.code, "E_REFUSED");
  assert.equal(sync.error.details.code, "steward_off");
  assert.equal((await c.request("development.steward_state", { project_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70ffff" })).error.code, "E_NOT_FOUND");
});
