// KAI-119, outline 3.4 (M16 queue operations): archive through task.update over the real
// setup handlers and storage. Migration 0017 adds `tasks.archived`; archive and unarchive
// each commit one task.updated event with a receipt, never change status, and work on a
// closed task (archiving a finished task is the common case).
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { DEFAULT_MIGRATIONS_DIR, uuidv7 } from "@kairos/storage";
import { storageIdentity } from "../dist/identity/index.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { STORAGE_CODES } from "@kairos/storage";
import { findProgram } from "../../../conformance/lib/system.mjs";
import { openIdentityStore } from "./identity-helpers.mjs";

const human = { role: "desktop", readonly: false, binding: null };
const registry = ksp.kspRegistry();
const errorOf = (promise) => promise.then(() => assert.fail("expected a refusal"), (error) => error.error ?? error);
const MIGRATION = "0017-task-archived.sql";

function wire(store) {
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "task-archive-test", gitPath: findProgram("git"), env: process.env }));
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES), () => null);
  const call = (type, body, request = human) => handlers.get(type).handler(request, body);
  const mutation = (type, body, id = uuidv7(), request = human) => call(type, { ...body, command_id: id }, request);
  return { call, mutation };
}

async function fixture(t) {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const f = { store, ...wire(store) };
  f.project = await f.mutation("project.create", { name: "Archive" });
  f.task = await f.mutation("task.create", { project_id: f.project.project_id, title: "Card" });
  return f;
}

const assertWire = (type, body) => assert.equal(registry.validateBody(type, "response", body), null, `${type}: ${JSON.stringify(registry.validateBody(type, "response", body))}`);

test("migration 0017 adds archived = 0 to existing rows and refuses other values", { timeout: 60_000 }, async (t) => {
  const shipped = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(shipped.includes(MIGRATION), `${MIGRATION} ships in migrations/kairos`);
  const before = mkdtempSync(join(tmpdir(), "kairos-pre-0017-"));
  t.after(() => rmSync(before, { recursive: true, force: true }));
  for (const f of shipped.filter((name) => name < MIGRATION)) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(before, f));
  const old = await openIdentityStore({ migrationsDir: before, modules: [LAUNCH_HANDLER_MODULE] });
  await old.sql("INSERT INTO projects (id, name, created_at) VALUES ('p-old', 'Old', 1)");
  await old.sql("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at, revision) VALUES ('t-old', 'p-old', 'OLD-1', 'Old task', 'resolved', 'k', 1000, 2000, 5)");
  assert.equal((await old.all("SELECT name FROM pragma_table_info('tasks') WHERE name = 'archived'")).length, 0);
  await old.close({ keep: true });

  const store = await openIdentityStore({ supportDir: old.dir, modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const [row] = await store.all("SELECT id, status, revision, archived FROM tasks");
  assert.deepEqual(row, { id: "t-old", status: "resolved", revision: 5, archived: 0 });
  await assert.rejects(store.sql("UPDATE tasks SET archived = 2 WHERE id = 't-old'"), /CHECK constraint/);
  const { call } = wire(store);
  const listed = await call("task.list", {});
  assert.equal(listed.tasks[0].archived, false, "a migrated row lists as not archived (its seeded IDs are not UUIDs, so no wire check here)");
});

test("archive and unarchive: one event and receipt each, status unchanged, task.get and task.list agree", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const { task_id } = f.task;
  assert.equal(f.task.archived, false, "a new task is not archived");
  const archived = await f.mutation("task.update", { task_id, expected_revision: 0, archived: true });
  assertWire("task.update", archived);
  assert.equal(archived.task.archived, true);
  assert.equal(archived.task.status, "backlog");
  assert.equal(archived.task.revision, 1);
  assert.equal(archived.receipt.type, "task.update");
  assert.equal(archived.receipt.replayed, false);
  const [event] = await f.store.all("SELECT type, payload_json FROM events WHERE command_id = ?", archived.receipt.command_id);
  assert.equal(event.type, "task.updated");
  assert.deepEqual(JSON.parse(event.payload_json).changed, { archived: true });
  assert.equal((await f.call("task.get", { task_id })).task.archived, true);
  assert.equal((await f.call("task.list", { project_id: f.project.project_id })).tasks.find((x) => x.task_id === task_id).archived, true);

  const restored = await f.mutation("task.update", { task_id, expected_revision: 1, archived: false });
  assert.equal(restored.task.archived, false);
  assert.equal(restored.task.revision, 2);
  const [row] = await f.store.all("SELECT archived, revision FROM tasks WHERE id = ?", task_id);
  assert.deepEqual(row, { archived: 0, revision: 2 });
});

test("archiving a resolved task keeps it resolved; the same command replays its receipt", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const { task_id } = f.task;
  await f.mutation("task.update", { task_id, expected_revision: 0, status: "resolved" });
  const id = uuidv7();
  const archived = await f.mutation("task.update", { task_id, expected_revision: 1, archived: true }, id);
  assert.deepEqual([archived.task.status, archived.task.archived], ["resolved", true]);
  const replay = await f.mutation("task.update", { task_id, expected_revision: 1, archived: true }, id);
  assert.deepEqual(replay, { ...archived, receipt: { ...archived.receipt, replayed: true } });
  assert.equal((await f.store.all("SELECT COUNT(*) AS n FROM events WHERE command_id = ?", id))[0].n, 1);
});

test("archive refuses a non-boolean, conflicts on a stale revision, and an unchanged value is a no-op", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const { task_id } = f.task;
  assert.equal((await errorOf(f.mutation("task.update", { task_id, expected_revision: 0, archived: "yes" }))).code, "E_INVALID_ARGUMENT");
  const same = await f.mutation("task.update", { task_id, expected_revision: 0, archived: false });
  assert.equal(same.task.revision, 0, "archived: false on an unarchived task changes nothing");
  await f.mutation("task.update", { task_id, expected_revision: 0, title: "Moved on" });
  const stale = await errorOf(f.mutation("task.update", { task_id, expected_revision: 0, archived: true }));
  assert.equal(stale.code, "E_REVISION_CONFLICT");
  assert.equal((await f.store.all("SELECT archived FROM tasks WHERE id = ?", task_id))[0].archived, 0, "a refused archive writes nothing");
});
