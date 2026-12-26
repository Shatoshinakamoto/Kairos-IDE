// KAI-091 lane 1: the task-card fields (migration 0010, renumbered at merge after KAI-088's 0009) and task.update over the real setup
// handlers and real storage workers (M8 section 5.1, M4 sections 7.3 and 9). Native terminal
// acceptance is separate.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { DEFAULT_MIGRATIONS_DIR, STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { storageIdentity } from "../dist/identity/index.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { findProgram } from "../../../conformance/lib/system.mjs";
import { openIdentityStore } from "./identity-helpers.mjs";

const human = { role: "desktop", readonly: false, binding: null };
const registry = ksp.kspRegistry();
const errorOf = (promise) => promise.then(() => assert.fail("expected a refusal"), (error) => error.error ?? error);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function wire(store) {
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "task-update-test", gitPath: findProgram("git"), env: process.env }));
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES), () => null);
  const call = (type, body, request = human) => handlers.get(type).handler(request, body);
  const mutation = (type, body, id = uuidv7(), request = human) => call(type, { ...body, command_id: id }, request);
  return { call, mutation };
}

async function fixture(t) {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const f = { store, ...wire(store) };
  f.project = await f.mutation("project.create", { name: "Cards" });
  f.task = await f.mutation("task.create", { project_id: f.project.project_id, title: "Card" });
  return f;
}

/** Every response body kairosd sends must pass the registry schema (strictSends in the daemon). */
function assertWire(type, body) {
  assert.equal(registry.validateBody(type, "response", body), null, `${type} response: ${JSON.stringify(registry.validateBody(type, "response", body))}`);
}

test("migration 0010 adds summary, priority, and pinned with defaults, and existing rows migrate cleanly", { timeout: 60_000 }, async (t) => {
  const shipped = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(shipped.includes("0010-task-card-fields.sql"), "0010 ships in migrations/kairos");
  const before = mkdtempSync(join(tmpdir(), "kairos-0009-"));
  t.after(() => rmSync(before, { recursive: true, force: true }));
  for (const f of shipped.filter((name) => name < "0010")) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(before, f));
  const old = await openIdentityStore({ migrationsDir: before, modules: [LAUNCH_HANDLER_MODULE] });
  await old.sql("INSERT INTO projects (id, name, created_at) VALUES ('p-old', 'Old', 1)");
  await old.sql("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at, revision) VALUES ('t-old', 'p-old', 'OLD-1', 'Old task', 'qa', 'k', 1000, 2000, 5)");
  assert.equal((await old.all("SELECT name FROM pragma_table_info('tasks') WHERE name IN ('summary', 'priority', 'pinned')")).length, 0);
  await old.close({ keep: true });

  const store = await openIdentityStore({ supportDir: old.dir, modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const [row] = await store.all("SELECT id, title, status, revision, summary, priority, pinned, created_at, updated_at FROM tasks");
  assert.deepEqual(row, { id: "t-old", title: "Old task", status: "qa", revision: 5, summary: null, priority: "medium", pinned: 0, created_at: 1000, updated_at: 2000 });
  assert.deepEqual(await store.all("SELECT * FROM pragma_foreign_key_check"), []);
  // Every shipped migration applied, 0010 and any later one (KAI-104 added 0011, KAI-094 0012).
  assert.equal((await store.all("SELECT max(version) AS v FROM schema_migrations"))[0].v, shipped.length);
  // The CHECK constraints hold the vocabulary even for a write that bypasses the domain handler.
  for (const sql of [
    "UPDATE tasks SET priority = 'urgent' WHERE id = 't-old'",
    "UPDATE tasks SET pinned = 2 WHERE id = 't-old'",
    `UPDATE tasks SET summary = '${"x".repeat(2001)}' WHERE id = 't-old'`,
    "UPDATE tasks SET priority = NULL WHERE id = 't-old'",
  ]) await assert.rejects(store.sql(sql), (error) => /CHECK|NOT NULL|constraint/i.test(`${error.message} ${error.cause?.message ?? ""} ${error.code}`), sql);
  await store.sql(`UPDATE tasks SET summary = '${"é".repeat(2000)}' WHERE id = 't-old'`); // code points, not bytes
});

test("task.create takes summary and priority; task.create, task.list, and task.get return the card fields", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  assert.equal(f.task.summary, null); assert.equal(f.task.priority, "medium"); assert.equal(f.task.pinned, false);
  assert.match(f.task.created_at, ISO); assert.equal(f.task.created_at, f.task.updated_at);
  assertWire("task.create", f.task);
  const card = await f.mutation("task.create", { project_id: f.project.project_id, title: "Urgent", summary: "What: x. Why: y. How: z.", priority: "critical" });
  assert.equal(card.summary, "What: x. Why: y. How: z."); assert.equal(card.priority, "critical");
  assert.equal(card.receipt.input_hash, ksp.inputHash({ project_id: f.project.project_id, title: "Urgent", summary: "What: x. Why: y. How: z.", priority: "critical" }));
  const [event] = await f.store.all("SELECT payload_json FROM events WHERE command_id = ?", card.receipt.command_id);
  assert.equal(JSON.parse(event.payload_json).priority, "critical");
  const list = await f.call("task.list", { project_id: f.project.project_id });
  assertWire("task.list", list);
  assert.deepEqual(list.tasks.find((task) => task.task_id === card.task_id), (({ receipt: _receipt, ...view }) => view)(card));
  const got = await f.call("task.get", { task_id: card.task_id });
  assertWire("task.get", got);
  for (const field of ["key", "summary", "priority", "pinned", "created_at", "updated_at"]) assert.deepEqual(got.task[field], card[field], field);
  for (const body of [{ priority: "urgent" }, { priority: 3 }, { summary: 7 }, { summary: "x".repeat(2001) }])
    assert.equal((await errorOf(f.mutation("task.create", { project_id: f.project.project_id, title: "Bad", ...body }))).code, "E_INVALID_ARGUMENT", JSON.stringify(body));
  assert.equal((await f.store.all("SELECT * FROM tasks")).length, 2);
});

test("task.update changes card fields, bumps the revision, and commits one task.updated event with its receipt", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const id = uuidv7();
  const body = { task_id: f.task.task_id, expected_revision: 0, title: "Renamed", summary: "Why it matters", priority: "high", pinned: true, order_key: "b" };
  const updated = await f.mutation("task.update", body, id);
  assertWire("task.update", updated);
  assert.deepEqual(Object.keys(updated).sort(), ["receipt", "task"]);
  assert.equal(updated.task.revision, 1);
  assert.deepEqual([updated.task.title, updated.task.summary, updated.task.priority, updated.task.pinned, updated.task.order_key], ["Renamed", "Why it matters", "high", true, "b"]);
  assert.equal(updated.task.created_at, f.task.created_at);
  assert.ok(updated.task.updated_at >= f.task.updated_at);
  assert.equal(updated.receipt.type, "task.update"); assert.equal(updated.receipt.replayed, false);
  assert.equal(updated.receipt.input_hash, ksp.inputHash(body));
  const events = await f.store.all("SELECT type, aggregate_type, aggregate_id, payload_json FROM events WHERE command_id = ?", id);
  assert.equal(events.length, 1);
  assert.deepEqual({ ...events[0], payload_json: JSON.parse(events[0].payload_json) }, {
    type: "task.updated", aggregate_type: "task", aggregate_id: f.task.task_id,
    payload_json: { task_id: f.task.task_id, changed: { title: "Renamed", order_key: "b", summary: "Why it matters", priority: "high", pinned: true }, revision: 1, cause: "update" },
  });
  const [row] = await f.store.all("SELECT revision, pinned, priority FROM tasks WHERE id = ?", f.task.task_id);
  assert.deepEqual(row, { revision: 1, pinned: 1, priority: "high" });
  assert.equal((await f.call("task.get", { task_id: f.task.task_id })).task.revision, 1);

  // Replay with the same command_id: the stored response, replayed, and no second effect, even
  // though expected_revision 0 is now stale (receipt lookup precedes every other check).
  assert.deepEqual(await f.mutation("task.update", { ...body, ignored_unknown: 1 }, id), { ...updated, receipt: { ...updated.receipt, replayed: true } });
  assert.equal((await f.store.all("SELECT * FROM events WHERE command_id = ?", id)).length, 1);
  assert.equal((await f.store.all("SELECT revision FROM tasks WHERE id = ?", f.task.task_id))[0].revision, 1);
  assert.equal((await errorOf(f.mutation("task.update", { ...body, title: "Other" }, id))).code, "E_IDEMPOTENCY_CONFLICT");

  // Clearing the summary and unpinning; one field is enough.
  const cleared = await f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 1, summary: null });
  assert.equal(cleared.task.summary, null); assert.equal(cleared.task.revision, 2); assert.equal(cleared.task.pinned, true);
  const unpinned = await f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 2, pinned: false });
  assert.equal(unpinned.task.pinned, false); assert.equal(unpinned.task.revision, 3);
});

test("a stale expected_revision is E_REVISION_CONFLICT with details.current_revision and writes nothing", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  await f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 0, priority: "low" });
  const receipts = (await f.store.all("SELECT * FROM command_receipts")).length;
  const events = (await f.store.all("SELECT * FROM events")).length;
  const id = uuidv7();
  const stale = await errorOf(f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 0, priority: "high" }, id));
  assert.equal(stale.code, "E_REVISION_CONFLICT");
  assert.deepEqual(stale.details, { current_revision: 1 });
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, receipts);
  assert.equal((await f.store.all("SELECT * FROM events")).length, events);
  assert.equal((await f.store.all("SELECT priority FROM tasks WHERE id = ?", f.task.task_id))[0].priority, "low");
  // No receipt for a refusal (M4 section 7.3 rule 7): the same command_id with a fresh revision runs.
  assert.equal((await f.mutation("task.update", { task_id: f.task.task_id, expected_revision: 1, priority: "high" }, id)).task.priority, "high");
});

test("closed-status rules: closing works, closed to the other closed status is E_TASK_CLOSED, and the user reopens", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const task_id = f.task.task_id;
  assert.equal((await f.mutation("task.update", { task_id, expected_revision: 0, status: "in-progress" })).task.status, "in-progress");
  assert.equal((await f.mutation("task.update", { task_id, expected_revision: 1, status: "resolved" })).task.status, "resolved");
  const closed = await errorOf(f.mutation("task.update", { task_id, expected_revision: 2, status: "cancelled" }));
  assert.equal(closed.code, "E_TASK_CLOSED");
  // Card fields stay editable on a closed task; only status is guarded.
  assert.equal((await f.mutation("task.update", { task_id, expected_revision: 2, pinned: true })).task.status, "resolved");
  // An agent (hook role) never reaches task.update over KSP, and the domain refuses its reopen.
  assert.equal((await errorOf(f.mutation("task.update", { task_id, expected_revision: 3, status: "backlog" }, uuidv7(), { ...human, role: "hook" }))).code, "E_ROLE_FORBIDDEN");
  await assert.rejects(f.store.run("task.update", { task_id, status: "backlog" }, { expected_revision: 3, client_role: "hook" }), (error) => error.code === "E_TASK_CLOSED");
  const reopened = await f.mutation("task.update", { task_id, expected_revision: 3, status: "qa" });
  assert.equal(reopened.task.status, "qa"); assert.equal(reopened.task.revision, 4);
  assert.equal((await f.call("task.list", { project_id: f.project.project_id, statuses: ["qa"] })).tasks.length, 1);
});

test("an update whose values all equal the row is a no-op: no revision bump, no event, but a replayable receipt", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const task_id = f.task.task_id;
  const events = (await f.store.all("SELECT * FROM events")).length;
  const id = uuidv7();
  const same = await f.mutation("task.update", { task_id, expected_revision: 0, status: "backlog", title: "Card", priority: "medium", pinned: false, summary: null }, id);
  assertWire("task.update", same);
  assert.equal(same.task.revision, 0); assert.equal(same.task.updated_at, f.task.updated_at);
  assert.equal((await f.store.all("SELECT * FROM events")).length, events, "no task.updated event");
  assert.equal((await f.store.all("SELECT revision FROM tasks WHERE id = ?", task_id))[0].revision, 0);
  assert.deepEqual(await f.mutation("task.update", { task_id, expected_revision: 0, status: "backlog", title: "Card", priority: "medium", pinned: false, summary: null }, id), { ...same, receipt: { ...same.receipt, replayed: true } });
  // The expected revision is still checked on a no-op.
  assert.equal((await errorOf(f.mutation("task.update", { task_id, expected_revision: 5, status: "backlog" }))).code, "E_REVISION_CONFLICT");
  // A same-status field beside a real change records only the real change.
  const pinned = await f.mutation("task.update", { task_id, expected_revision: 0, status: "backlog", pinned: true });
  assert.equal(pinned.task.revision, 1);
  const [event] = await f.store.all("SELECT payload_json FROM events WHERE command_id = ?", pinned.receipt.command_id);
  assert.deepEqual(JSON.parse(event.payload_json).changed, { pinned: true });
});

test("a closed task accepts its own status beside another field, and alone as a no-op", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const task_id = f.task.task_id;
  await f.mutation("task.update", { task_id, expected_revision: 0, status: "resolved" });
  const pinned = await f.mutation("task.update", { task_id, expected_revision: 1, status: "resolved", pinned: true });
  assert.equal(pinned.task.status, "resolved"); assert.equal(pinned.task.pinned, true); assert.equal(pinned.task.revision, 2);
  const alone = await f.mutation("task.update", { task_id, expected_revision: 2, status: "resolved" });
  assert.equal(alone.task.revision, 2);
  // An agent asking a closed task for its own status changes nothing and reopens nothing.
  assert.equal((await f.store.run("task.update", { task_id, status: "resolved" }, { expected_revision: 2, client_role: "hook" })).revision, 2);
  assert.equal((await errorOf(f.mutation("task.update", { task_id, expected_revision: 2, status: "cancelled", pinned: false }))).code, "E_TASK_CLOSED");
  assert.equal((await f.store.all("SELECT pinned FROM tasks WHERE id = ?", task_id))[0].pinned, 1, "a refused update writes nothing");
});

test("task.update refuses malformed known values, empty updates, and unauthorized callers before any write", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const task_id = f.task.task_id;
  const receipts = (await f.store.all("SELECT * FROM command_receipts")).length;
  for (const body of [
    { task_id, title: "No revision" },
    { task_id, expected_revision: -1, title: "x" },
    { task_id, expected_revision: "0", title: "x" },
    { task_id, expected_revision: 0 },
    { task_id, expected_revision: 0, unknown: true },
    { task_id: "not-a-uuid", expected_revision: 0, title: "x" },
    { task_id, expected_revision: 0, priority: "urgent" },
    { task_id, expected_revision: 0, pinned: "yes" },
    { task_id, expected_revision: 0, summary: "x".repeat(2001) },
    { task_id, expected_revision: 0, status: "done" },
    { task_id, expected_revision: 0, title: " " },
  ]) assert.equal((await errorOf(f.mutation("task.update", body))).code, "E_INVALID_ARGUMENT", JSON.stringify(body).slice(0, 120));
  assert.equal((await errorOf(f.mutation("task.update", { task_id: uuidv7(), expected_revision: 0, title: "x" }))).code, "E_NOT_FOUND");
  assert.equal((await errorOf(f.mutation("task.update", { task_id, expected_revision: 0, title: "x" }, uuidv7(), { ...human, readonly: true }))).code, "E_PROTOCOL_MAJOR");
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, receipts);
  const [row] = await f.store.all("SELECT revision, title FROM tasks WHERE id = ?", task_id);
  assert.deepEqual(row, { revision: 0, title: "Card" });
});

test("task.update registry row: State-group Mutation for desktop and cli, with command_id required", () => {
  const row = registry.lookup("task.update");
  assert.equal(row.group, "State"); assert.equal(row.class, "Mutation");
  assert.deepEqual(row.roles, ["desktop", "cli"]); assert.deepEqual(row.hook_tokens, []);
  assert.notEqual(registry.validateBody("task.update", "request", { task_id: uuidv7(), expected_revision: 0, title: "x" }), null, "command_id is required");
});
