// KAI-104: agent launch labels (migration 0011 cli, model, effort) and the live activity line
// (agent.activity) over the real setup and identity handlers and real storage workers.
// session.create records what the launch runs; a relaunch updates it without a revision bump.
// agent.activity sets or clears the line with a receipt, never bumps the revision (so it cannot
// cause an agent.update conflict), is a no-op when unchanged, and commits one agent.updated event.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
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
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";
import { removeFolder } from "../../../conformance/lib/system.mjs";

const human = { role: "desktop", readonly: false, binding: null };
const registry = ksp.kspRegistry();
const errorOf = (promise) => promise.then(() => assert.fail("expected a refusal"), (error) => error.error ?? error);
const assertWire = (type, body) => assert.equal(registry.validateBody(type, "response", body), null, `${type}: ${JSON.stringify(registry.validateBody(type, "response", body))}`);
const CLAUDE = { argv: ["claude", "--model", "claude-opus-5-5", "--effort", "high"], start_args: ["build the filter"] };

async function fixture(t) {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const { task } = await seed(store);
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "agent-activity-test", gitPath: "/usr/bin/git", env: process.env }));
  const snapshot = async () => ({ status: null, status_runtime: null, attention: [], latest_completion: null });
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES, snapshot), () => null);
  const call = (type, body, request = human) => handlers.get(type).handler(request, body);
  const mutation = (type, body, id = uuidv7(), request = human) => call(type, { ...body, command_id: id }, request);
  const launched = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic", provider_options: CLAUDE });
  return { store, task, launched, agent_id: launched.agent_id, call, mutation };
}

test("session.create records the CLI, model, and effort; agent.get and task.get carry them on the wire", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const [row] = await f.store.all("SELECT cli, model, effort, activity, activity_at, revision FROM agents WHERE id = ?", f.agent_id);
  assert.deepEqual(row, { cli: "claude", model: "claude-opus-5-5", effort: "high", activity: null, activity_at: null, revision: 0 });
  const got = await f.call("agent.get", { agent_id: f.agent_id });
  assertWire("agent.get", got);
  assert.deepEqual([got.agent.cli, got.agent.model, got.agent.effort, got.agent.activity, got.agent.activity_at], ["claude", "claude-opus-5-5", "high", null, null]);
  const shell = await f.store.run("session.create", { task_id: f.task.task_id, agent_id: null, provider: "generic", provider_options: { argv: ["/bin/zsh", "-l"] } });
  const codex = await f.store.run("session.create", { task_id: f.task.task_id, agent_id: null, provider: "codex", provider_options: { argv: ["-m", "gpt-6.1-sol", "-c", 'model_reasoning_effort="xhigh"'] } });
  const task = await f.call("task.get", { task_id: f.task.task_id });
  assertWire("task.get", task);
  const byId = Object.fromEntries(task.task.agents.map((a) => [a.agent_id, [a.cli, a.model, a.effort]]));
  assert.deepEqual(byId, { [f.agent_id]: ["claude", "claude-opus-5-5", "high"], [shell.agent_id]: ["shell", null, null], [codex.agent_id]: ["codex", "gpt-6.1-sol", "xhigh"] });
});

test("a relaunch through session.create records what now runs without a revision bump; the same launch writes nothing", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  await toRunning(f.store, f.launched);
  await trigger(f.store, f.launched, { kind: "exit", reason: "exited" });
  const relaunch = { task_id: f.task.task_id, agent_id: f.agent_id, provider: "generic", provider_options: { argv: ["claude", "--model", "claude-sonnet-5-5"] } };
  const second = await f.store.run("session.create", relaunch);
  const [row] = await f.store.all("SELECT cli, model, effort, revision FROM agents WHERE id = ?", f.agent_id);
  assert.deepEqual(row, { cli: "claude", model: "claude-sonnet-5-5", effort: null, revision: 0 });
  const events = (await f.store.all("SELECT payload_json FROM events WHERE type = 'agent.updated' AND aggregate_id = ?", f.agent_id)).map((e) => JSON.parse(e.payload_json));
  assert.deepEqual(events, [{ agent_id: f.agent_id, task_id: f.task.task_id, changed: { model: "claude-sonnet-5-5", effort: null }, revision: 0, cause: "relaunch" }]);
  // The same flags again change nothing, so no event.
  await toRunning(f.store, second);
  await trigger(f.store, second, { kind: "exit", reason: "exited" });
  await f.store.run("session.create", relaunch);
  assert.equal((await f.store.all("SELECT * FROM events WHERE type = 'agent.updated' AND aggregate_id = ?", f.agent_id)).length, 1);
});

test("agent.activity sets the line with a receipt and one agent.updated event, never bumps the revision, and replays", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const id = uuidv7();
  const set = await f.mutation("agent.activity", { agent_id: f.agent_id, text: "  creating pipeline filter…  " }, id);
  assertWire("agent.activity", set);
  assert.deepEqual([set.agent.activity, set.agent.revision, set.agent.cli, set.receipt.type, set.receipt.replayed], ["creating pipeline filter…", 0, "claude", "agent.activity", false]);
  assert.match(set.agent.activity_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  const events = await f.store.all("SELECT type, aggregate_type, aggregate_id, payload_json FROM events WHERE command_id = ?", id);
  assert.deepEqual(events.map((e) => ({ ...e, payload_json: JSON.parse(e.payload_json) })), [{ type: "agent.updated", aggregate_type: "agent", aggregate_id: f.agent_id,
    payload_json: { agent_id: f.agent_id, task_id: f.task.task_id, changed: { activity: "creating pipeline filter…" }, revision: 0, cause: "activity" } }]);
  const replay = await f.mutation("agent.activity", { agent_id: f.agent_id, text: "  creating pipeline filter…  " }, id);
  assertWire("agent.activity", replay);
  assert.deepEqual([replay.agent.activity, replay.receipt.replayed], ["creating pipeline filter…", true]);

  // An unchanged value is a receipted no-op: no event.
  const same = await f.mutation("agent.activity", { agent_id: f.agent_id, text: "creating pipeline filter…" });
  assert.equal(same.receipt.replayed, false);
  assert.equal((await f.store.all("SELECT * FROM events WHERE type = 'agent.updated'")).length, 1);

  // The line never moves the revision, so a rename with the revision read before it still lands.
  const renamed = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, title: "Pipeline filter" });
  assert.deepEqual([renamed.agent.title, renamed.agent.revision, renamed.agent.activity], ["Pipeline filter", 1, "creating pipeline filter…"]);

  const cleared = await f.mutation("agent.activity", { agent_id: f.agent_id, text: null });
  assertWire("agent.activity", cleared);
  assert.deepEqual([cleared.agent.activity, cleared.agent.activity_at, cleared.agent.revision], [null, null, 1]);
  const got = await f.call("agent.get", { agent_id: f.agent_id });
  assert.deepEqual([got.agent.activity, got.agent.title], [null, "Pipeline filter"]);
});

test("agent.activity refuses a bad body before any write, and only desktop and cli may send it", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  for (const [body, expected] of [
    [{ agent_id: f.agent_id, text: "x".repeat(61) }, "E_INVALID_ARGUMENT"],
    [{ agent_id: f.agent_id, text: "two\nlines" }, "E_INVALID_ARGUMENT"],
    [{ agent_id: f.agent_id, text: "   " }, "E_INVALID_ARGUMENT"],
    [{ agent_id: f.agent_id }, "E_INVALID_ARGUMENT"],
    [{ agent_id: "not-an-id", text: "reading" }, "E_INVALID_ARGUMENT"],
    [{ agent_id: uuidv7(), text: "reading" }, "E_NOT_FOUND"],
  ]) {
    const error = await errorOf(f.mutation("agent.activity", body));
    assert.equal(error.code, expected, JSON.stringify(body).slice(0, 80));
  }
  await assert.rejects(f.mutation("agent.activity", { agent_id: f.agent_id, text: "reading" }, uuidv7(), { role: "hook", readonly: false, binding: null }), (e) => (e.error ?? e).code === "E_ROLE_FORBIDDEN");
  const [row] = await f.store.all("SELECT activity, activity_at FROM agents WHERE id = ?", f.agent_id);
  assert.deepEqual(row, { activity: null, activity_at: null });
  assert.equal((await f.store.all("SELECT * FROM command_receipts WHERE command_type = 'agent.activity'")).length, 0);
  // 60 code points is the limit, not 60 UTF-16 units.
  const wide = await f.mutation("agent.activity", { agent_id: f.agent_id, text: "🙂".repeat(60) });
  assert.equal(wide.agent.activity, "🙂".repeat(60));
});

test("migration 0011 adds the nullable label and activity columns; an existing agent migrates with nulls and no revision change", { timeout: 60_000 }, async (t) => {
  const shipped = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(shipped.includes("0011-agent-labels-activity.sql"), "0011 ships in migrations/kairos");
  const before = mkdtempSync(join(tmpdir(), "kairos-0010-"));
  t.after(() => removeFolder(before));
  for (const f of shipped.filter((name) => name < "0011")) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(before, f));
  const old = await openIdentityStore({ migrationsDir: before, modules: [LAUNCH_HANDLER_MODULE] });
  let oldClosed = false;
  t.after(async () => { if (!oldClosed) await old.close(); });
  // Seed the historical schema directly: current domain handlers require columns
  // introduced after 0010 (for example projects.task_prefix).
  await old.sql("INSERT INTO projects (id, name, created_at) VALUES ('p-old', 'Legacy project', 1)");
  await old.sql("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES ('t-old', 'p-old', 'OLD-1', 'Legacy task', 'backlog', 'a', 1, 1)");
  await old.sql("INSERT INTO agents (id, task_id, provider, created_at, updated_at, revision) VALUES ('a-old', 't-old', 'codex', 1, 2, 3)");
  assert.equal((await old.all("SELECT name FROM pragma_table_info('agents') WHERE name IN ('cli', 'model', 'effort', 'activity', 'activity_at')")).length, 0);
  await old.close({ keep: true });
  oldClosed = true;

  const store = await openIdentityStore({ supportDir: old.dir, modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const [row] = await store.all("SELECT id, revision, updated_at, cli, model, effort, activity, activity_at FROM agents WHERE id = 'a-old'");
  assert.deepEqual(row, { id: "a-old", revision: 3, updated_at: 2, cli: null, model: null, effort: null, activity: null, activity_at: null });
  assert.equal((await store.all("SELECT max(version) AS v FROM schema_migrations"))[0].v, shipped.length);
  await assert.rejects(store.sql("UPDATE agents SET activity_at = -1 WHERE id = 'a-old'"), (error) => /CHECK|constraint/i.test(`${error.message} ${error.cause?.message ?? ""} ${error.code}`));
});
