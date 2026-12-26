// KAI-193 L1, M21-C2: no acknowledged local write is lost or rolled back by sync, and apply is
// idempotent. A child process applies a peer batch through the real storage workers and is
// SIGKILLed (KAIROS_FAULT, M5 section 9) at each apply step: S1 after a change is logged, S2 after
// it merged, S3 after the batch and vector are written but before commit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { openStorage } from "@kairos/storage";
import { captureSpecs } from "../dist/sync/registry.js";
import { SYNC_HANDLER_MODULE } from "../dist/sync/store.js";
import { SyncEngineImpl } from "../dist/sync/engine.js";
import { memoryKeyStore } from "../dist/sync/host-key.js";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";
import { TestHost, meta } from "./sync-helpers.mjs";

const CHILD = fileURLToPath(new URL("./fixtures/sync-fault-child.mjs", import.meta.url));
const REACT_CHILD = fileURLToPath(new URL("./fixtures/sync-react-child.mjs", import.meta.url));

/**
 * The child was ended at its fault point, by SIGKILL to itself. Windows ends it as abruptly but knows no signals:
 * there it is exit code 1, and nothing on stderr tells it from an error, which prints one.
 */
const killedAtFault = (run) => (IS_WINDOWS ? run.signal === null && run.status === 1 && run.stderr === "" : run.signal === "SIGKILL");

const open = (support) =>
  openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, SYNC_HANDLER_MODULE],
    syncCapture: captureSpecs(),
  });

async function state(support, originId) {
  const storage = await open(support);
  try {
    const dump = await storage.query("sync.canonical_dump", { specs: captureSpecs() });
    const st = await storage.query("sync.state");
    return { dump, vector: st.vector[originId] ?? 0, log: st.log.entries, hostId: st.host_id, ownVector: st.vector[st.host_id] ?? 0 };
  } finally {
    await storage.close();
  }
}

async function applyBatch(support, changes) {
  const storage = await open(support);
  try {
    return (await storage.apply("sync.apply", { changes })).result;
  } finally {
    await storage.close();
  }
}

test("M21-C2: a crash at any apply step loses no local write, applies nothing partly, and a re-apply converges", { timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "kairos-sync-faults-"));
  const peer = await TestHost.create({ label: "MacBook" });
  try {
    // The peer's batch: a project, tasks and edits (more than four changes, so S1:4 and S2:4 hit mid-batch).
    const project = peer.createProject("Remote");
    const ids = [];
    for (let i = 0; i < 5; i += 1) ids.push(peer.createTask(project.project_id, `remote ${i}`).task_id);
    peer.updateTask(ids[0], { title: "remote edited" });
    const { changes } = await peer.storage.query("sync.changes", { vector: {} });
    assert.ok(changes.length >= 7, `batch of ${changes.length}`);
    const batchFile = join(root, "batch.json");
    writeFileSync(batchFile, JSON.stringify(changes));

    // This host: acknowledged local writes, and a subscription to the peer's project.
    const base = join(root, "base");
    const storage = await open(base);
    const local = (await storage.command("project.create", { name: "Local" }, meta("project.create", { name: "Local" }))).result;
    const localTask = (await storage.command("task.create", { project_id: local.project_id, title: "mine" }, meta("task.create", {}))).result;
    await storage.command("task.update", { task_id: localTask.task_id, title: "mine, edited" }, meta("task.update", { t: 1 }, { expected_revision: 0 }));
    await storage.apply("sync.subscribe", { project_id: project.project_id, needs_snapshot: false });
    await storage.close();
    const before = await state(base, peer.hostId);

    const control = join(root, "control");
    cpSync(base, control, { recursive: true });
    await applyBatch(control, changes);
    const expected = await state(control, peer.hostId);
    assert.equal(expected.vector, changes.length);

    for (const point of ["S1", "S2", "S3"]) {
      for (const nth of point === "S3" ? [1] : [1, 4]) {
        const dir = join(root, `${point}-${nth}`);
        cpSync(base, dir, { recursive: true });
        const run = spawnSync(process.execPath, [CHILD, dir, batchFile], { env: { ...process.env, KAIROS_FAULT: `${point}:${nth}` }, encoding: "utf8", timeout: 60_000 });
        assert.ok(killedAtFault(run), `${point}:${nth} killed the process (status ${run.status}, signal ${run.signal}, ${run.stderr.slice(0, 300)})`);
        const crashed = await state(dir, peer.hostId);
        // Nothing of the batch committed, and every acknowledged local write is intact.
        assert.equal(crashed.vector, 0, `${point}:${nth} vector`);
        assert.equal(crashed.log, before.log, `${point}:${nth} log unchanged`);
        assert.deepEqual(crashed.dump, before.dump, `${point}:${nth} local state unchanged`);
        // The retry applies the whole batch once; a second retry changes nothing.
        const first = await applyBatch(dir, changes);
        assert.equal(first.stored, changes.length);
        const second = await applyBatch(dir, changes);
        assert.equal(second.stored, 0);
        assert.equal(second.skipped, changes.length);
        const after = await state(dir, peer.hostId);
        assert.deepEqual(after.dump, expected.dump, `${point}:${nth} converges with the uncrashed apply`);
        assert.equal(after.vector, expected.vector);
        assert.equal(after.ownVector, before.ownVector, "local log untouched by apply");
      }
    }
  } finally {
    await peer.close();
    removeFolder(root);
  }
});

test("M21-C2 S4 (R1 M1): a crash after the apply commits and before its reactions runs them on the next link, once", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "kairos-sync-react-"));
  const peer = await TestHost.create({ label: "MacBook" });
  try {
    const project = peer.createProject("Remote");
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push(peer.createTask(project.project_id, `remote ${i}`).task_id);
    const { changes } = await peer.storage.query("sync.changes", { vector: {} });
    const batchFile = join(root, "batch.json");
    writeFileSync(batchFile, JSON.stringify(changes));
    const dir = join(root, "host");
    const base = await open(dir);
    await base.apply("sync.subscribe", { project_id: project.project_id, needs_snapshot: false });
    await base.close();

    const run = spawnSync(process.execPath, [REACT_CHILD, dir, batchFile], { env: { ...process.env, KAIROS_FAULT: "S4:1" }, encoding: "utf8", timeout: 60_000 });
    assert.ok(killedAtFault(run), `S4 killed the process (status ${run.status}, signal ${run.signal}, ${run.stderr.slice(0, 300)})`);

    const storage = await open(dir);
    try {
      // The batch committed: the vector covers it and the reactions wait in the outbox.
      const waiting = await storage.query("sync.reactions");
      assert.equal(waiting.length, 1, "the committed batch's reactions are in the outbox");
      assert.equal(waiting[0].applied.filter((a) => a.table === "tasks").length, ids.length);
      const reacted = [];
      const engine = new SyncEngineImpl({ storage, appVersion: "test", keyStore: memoryKeyStore(), pollMs: 3_600_000, pullEveryMs: 3_600_000, pruneEveryMs: 3_600_000 });
      engine.onApplied("tasks", (_tx, change) => reacted.push(change.rowId));
      await engine.start();
      assert.deepEqual(reacted, [], "start() alone runs nothing before the lanes registered");
      assert.equal(await engine.replayReactions(), 1);
      assert.deepEqual([...reacted].sort(), [...ids].sort(), "every applied task reacted after the crash");
      assert.equal(await engine.replayReactions(), 0, "a second pass finds nothing");
      assert.deepEqual(await storage.query("sync.reactions"), []);
      await engine.stop();
    } finally {
      await storage.close();
    }
  } finally {
    await peer.close();
    removeFolder(root);
  }
});
