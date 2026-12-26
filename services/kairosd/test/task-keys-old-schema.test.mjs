// KAI-156 lane F2 regression (found by KAI-218): the domain's key helpers (packages/domain/src/
// task-keys.ts) ran `tasks.canonical_key`, which only migration 0024 adds, so seeding a task on a
// store migrated part way (agent-resolution's pre-0019 store) failed with "no such column:
// canonical_key". Each store below is migrated only up to a cut; a task is seeded, resolved by key
// and refused a taken key, and the prefix change works. Then the store migrates in full and the same
// task resolves the same way. Each store's close is registered before anything can fail, so a
// failure never leaves storage workers running (a stalled `node --test`). kairosd's own queries that
// read former keys (canvas, Development, Focus Queue import, remote scope) are checked the same way.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_MIGRATIONS_DIR } from "@kairos/storage";
import { CANVAS_HANDLER_MODULE } from "../dist/canvas/store.js";
import { DEVELOPMENT_HANDLER_MODULE } from "../dist/development/storage.js";
import { FQ_IMPORT_HANDLER_MODULE } from "../dist/development/fq-storage.js";
import { REMOTE_STORE_MODULE } from "../dist/remote/store.js";
import { removeFolder } from "../../../conformance/lib/system.mjs";
import { openIdentityStore } from "./identity-helpers.mjs";

// kairosd's own named queries that also read former keys; each must answer on an older store.
const modules = [CANVAS_HANDLER_MODULE, DEVELOPMENT_HANDLER_MODULE, FQ_IMPORT_HANDLER_MODULE, REMOTE_STORE_MODULE];

const shipped = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();

function migrationsBefore(t, cut) {
  const dir = mkdtempSync(join(tmpdir(), `kairos-pre-${cut}-`));
  t.after(() => removeFolder(dir));
  for (const f of shipped.filter((name) => name < cut)) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
  return dir;
}

for (const [cut, label] of [["0024", "before 0024 (no tasks.canonical_key, no aliases)"], ["0029", "before 0029 (canonical_key, no task_key_aliases)"]]) {
  test(`a store migrated only to ${label}: task keys mint, resolve and refuse; the prefix changes; a rekey waits for 0029`, { timeout: 60_000 }, async (t) => {
    let open = null;
    t.after(() => open?.close());
    const old = await openIdentityStore({ migrationsDir: migrationsBefore(t, cut), modules });
    open = old;
    const columns = (await old.all("SELECT name FROM pragma_table_info('tasks') WHERE name = 'canonical_key'")).length;
    assert.equal(columns, cut === "0024" ? 0 : 1);
    assert.equal((await old.all("SELECT name FROM sqlite_master WHERE name = 'task_key_aliases'")).length, 0);

    const project = await old.run("project.create", { name: "Old", task_prefix: "OLD" });
    const one = await old.run("task.create", { project_id: project.project_id, title: "One" });
    const two = await old.run("task.create", { project_id: project.project_id, title: "Two" });
    assert.deepEqual([one.key, two.key], ["OLD-001", "OLD-002"]);
    assert.deepEqual(await old.query("task.resolve", { key: "old-002" }), { task_id: two.task_id, project_id: project.project_id, key: "OLD-002", matched_alias: false });
    assert.equal(await old.query("task.resolve", { key: "OLD-404" }), null);
    await assert.rejects(old.run("task.create", { project_id: project.project_id, title: "Dup", key: "old-001" }), /key/i);
    // kairosd's key-reading queries answer by current key, with no former keys yet.
    assert.deepEqual(await old.query("canvas.task", { ref: "old-001" }), { id: one.task_id, key: "OLD-001", project_id: project.project_id });
    assert.equal(await old.query("canvas.task", { ref: "OLD-404" }), null);
    assert.deepEqual(await old.query("development.key_aliases", { project_id: project.project_id }), []);
    assert.deepEqual(await old.query("development.concept_prompts", { project_id: project.project_id, concept_keys: ["OLD-001"] }), []);
    assert.deepEqual((await old.query("development.fq_tasks", { keys: ["OLD-002"], project_id: null })).map((r) => [r.key, r.aliases]), [["OLD-002", []]]);
    assert.deepEqual(await old.query("remote.project_of", { refs: [{ kind: "task_key", id: "old-002" }] }), [project.project_id]);
    // The prefix changes without a rekey; numbering continues; a rekey is refused until 0029.
    const changed = await old.run("project.update", { project_id: project.project_id, task_prefix: "NEW" });
    assert.equal(changed.next_key, "NEW-003");
    await assert.rejects(old.run("project.update", { project_id: project.project_id, task_prefix: "NEW", rekey: true }), /0029/);
    await old.close({ keep: true });
    open = null;

    // Migrated in full: the same task by the same key, and a rekey now keeps the old key.
    const store = await openIdentityStore({ supportDir: old.dir, modules });
    open = store;
    assert.equal((await store.query("task.resolve", { key: "OLD-002" })).task_id, two.task_id);
    const rekeyed = await store.run("project.update", { project_id: project.project_id, task_prefix: "NEW", rekey: true });
    assert.deepEqual(rekeyed.rekeyed.map((r) => `${r.from}>${r.to}`), ["OLD-001>NEW-001", "OLD-002>NEW-002"]);
    assert.deepEqual(await store.query("task.resolve", { key: "old-002" }), { task_id: two.task_id, project_id: project.project_id, key: "NEW-002", matched_alias: true });
    assert.equal((await store.query("canvas.task", { ref: "old-001" })).key, "NEW-001");
    assert.deepEqual(await store.query("development.key_aliases", { project_id: project.project_id }), [{ alias: "OLD-001", key: "NEW-001" }, { alias: "OLD-002", key: "NEW-002" }]);
    assert.deepEqual((await store.query("development.fq_tasks", { keys: ["OLD-002"], project_id: null })).map((r) => [r.key, r.aliases]), [["NEW-002", ["OLD-002"]]]);
    assert.deepEqual(await store.query("remote.project_of", { refs: [{ kind: "task_key", id: "old-002" }] }), [project.project_id]);
  });
}
