// The Files group through a real kairosd process (KAI-091 lane 2): registration, the storage
// handler module, schema checks on the wire, roles, and a project-context save and read.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";

test("kairosd serves file.list, file.read, file.stat and file.save on the desktop role with strict schemas", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const project = await c.request("project.create", { command_id: uuidv7(), name: "Files wire" });
  assert.equal(project.ok, true, JSON.stringify(project));
  const projectId = project.body.project_id;
  const root = { kind: "project", project_id: projectId };
  const folder = join(support, "projects", projectId);
  mkdirSync(folder, { recursive: true, mode: 0o700 });

  // Not plan.md or prd.md: after a hello kairosd writes a first version of those into every project it knows. On a slow computer that is only now, so this save would find a file (KWB-08).
  const saved = await c.request("file.save", { command_id: uuidv7(), root, path: "notes.md", text: "# Notes\n", expected_disk_revision: null });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(readFileSync(join(folder, "notes.md"), "utf8"), "# Notes\n");
  const read = await c.request("file.read", { root, path: "notes.md" });
  assert.equal(read.body.text, "# Notes\n");
  assert.equal(read.body.disk_revision, saved.body.disk_revision);
  const stat = await c.request("file.stat", { root, paths: ["notes.md", "missing.md"] });
  assert.deepEqual(stat.body.entries.map((e) => e.exists), [true, false]);
  const list = await c.request("file.list", { root, path: "" });
  assert.ok(list.body.entries.some((e) => e.path === "notes.md"));

  const unknownTask = await c.request("file.list", { root: { kind: "task", task_id: uuidv7() }, path: "" });
  assert.equal(unknownTask.error.code, "E_NOT_FOUND");
  const unknownAgent = await c.request("file.read", { root: { kind: "workspace", agent_id: uuidv7() }, path: "a.md" });
  assert.equal(unknownAgent.error.code, "E_NOT_FOUND");
  const noRepository = await c.request("file.list", { root: { kind: "repository", project_id: projectId }, path: "" });
  assert.equal(noRepository.error.code, "E_NOT_FOUND");
  const traversal = await c.request("file.read", { root, path: "../../run/ksp.token" });
  assert.equal(traversal.error.code, "E_PATH_TRAVERSAL");
  assert.equal(traversal.error.retryable, false);
  assert.deepEqual(c.violations, []);
  // A strict client refuses to send an invalid body, so the schema checks use a lax one.
  const lax = await ksp.KspClient.connect(socketPath(support), { strict: false });
  t.after(() => lax.close());
  await lax.hello({ token, role: "desktop", capabilities: [] });
  const tooMany = await lax.request("file.stat", { root, paths: Array.from({ length: 65 }, (_, i) => `f${i}.md`) });
  assert.equal(tooMany.error.code, "E_SCHEMA");
  const badKind = await lax.request("file.list", { root: { kind: "home" }, path: "" });
  assert.equal(badKind.error.code, "E_SCHEMA");
  const empty = await lax.request("file.save", { command_id: uuidv7(), root, path: "x.md", text: "", expected_disk_revision: null });
  assert.equal(empty.ok, true, "an empty new file saves");
});

test("review 1: a 3,000-entry file.list through a real kairosd answers truncated and the connection stays usable", { timeout: 120_000 }, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const project = await c.request("project.create", { command_id: uuidv7(), name: "Big folder" });
  const root = { kind: "project", project_id: project.body.project_id };
  const folder = join(support, "projects", project.body.project_id, "evidence");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 3_000; i += 1) writeFileSync(join(folder, `screenshot-${String(i).padStart(4, "0")}.png`), "");
  const big = await c.request("file.list", { root, path: "evidence" });
  assert.equal(big.ok, true, JSON.stringify(big).slice(0, 300));
  assert.equal(big.body.truncated, true);
  assert.ok(big.body.entries.length > 1_000);
  const again = await c.request("file.list", { root, path: "" });
  assert.equal(again.ok, true);
  assert.deepEqual(c.violations, []);
});
