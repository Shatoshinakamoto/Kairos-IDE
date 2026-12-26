// SE: the session table, release, retention, and epoch checks (M2 sections 6 and 7.7).
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { LIMITS } from "../../pty/lib/client.mjs";
import { assertClean, childSpawn, spawnChild, startHost } from "../../pty/lib/harness.mjs";

describe("session table", () => {
  let host;
  let c;
  before(async () => {
    host = await startHost({ model: "none" });
    c = await host.connect();
  });
  after(async () => {
    await c.close();
    await host.stop();
    assertClean(null, c);
  });

  test("SE-01 [M2 §7.7] session.list returns every row, including exited and failed, with full summaries", async () => {
    const running = await spawnChild(c, "sleep");
    const exited = await spawnChild(c, "exit", ["4"]);
    await c.waitExit(exited.key);
    // resolve: on Windows only a path with a drive is absolute.
    const failed = childSpawn("exit", ["0"], { cwd: resolve("/nonexistent-kairos-se01") });
    await c.expectError("pty.spawn", failed, "E_SPAWN_FAILED", "fixture");
    const list = await c.request("session.list", {});
    assert.equal(list.host_instance_id, c.welcome.host_instance_id);
    const byId = new Map(list.sessions.map((s) => [s.session_id, s]));
    assert.equal(byId.get(running.key.session_id)?.state, "running");
    assert.equal(byId.get(exited.key.session_id)?.state, "exited");
    assert.equal(byId.get(exited.key.session_id)?.exit.exit_code, 4);
    assert.equal(byId.get(failed.session_id)?.state, "failed");
    const row = byId.get(running.key.session_id);
    assert.equal(row.pid, running.response.pid);
    assert.equal(row.fidelity, "none", "M2 §7: no model means fidelity none");
    assert.equal(row.model_applied_seq, null);
    await c.request("pty.terminate", { ...running.key, grace_ms: 0 });
  });

  test("SE-02 [M2 §6, §7.7] session.release refuses live rows and removes exited and failed rows", async () => {
    const live = await spawnChild(c, "sleep");
    await c.expectError("session.release", live.key, "E_SESSION_RUNNING", "M2 §6 release while running");
    await c.request("pty.terminate", { ...live.key, grace_ms: 0 });
    await c.waitExit(live.key);
    assert.deepEqual(await c.request("session.release", live.key), {});
    const failed = childSpawn("exit", ["0"], { cwd: resolve("/nonexistent-kairos-se02") });
    await c.expectError("pty.spawn", failed, "E_SPAWN_FAILED", "fixture");
    await c.request("session.release", { session_id: failed.session_id, runtime_epoch: 1 });
    const ids = new Set((await c.request("session.list", {})).sessions.map((s) => s.session_id));
    assert.ok(!ids.has(live.key.session_id) && !ids.has(failed.session_id), "released rows are gone");
  });

  test("SE-03 [M2 §6 max_retained_exits] the oldest exit record is evicted and its session forgotten", async () => {
    const first = await spawnChild(c, "exit", ["0"]);
    await c.waitExit(first.key);
    const keys = [];
    // Batches of 4: spawns serialize on the host thread, and 16 at once overran the 15 s
    // request timeout under heavy's background priority at load 20 and above.
    for (let batch = 0; batch < LIMITS.max_retained_exits + 4; batch += 4) {
      const spawned = await Promise.all(Array.from({ length: 4 }, () => spawnChild(c, "exit", ["0"])));
      await Promise.all(spawned.map((child) => c.waitExit(child.key, 20_000)));
      keys.push(...spawned.map((child) => child.key));
    }
    const list = await c.request("session.list", {});
    const ended = list.sessions.filter((s) => s.state === "exited" || s.state === "failed");
    assert.ok(ended.length <= LIMITS.max_retained_exits, `M2 §6: ${ended.length} exit records retained`);
    assert.ok(!list.sessions.some((s) => s.session_id === first.key.session_id), "the oldest record was evicted");
    await c.expectError("pty.terminate", { ...first.key, grace_ms: 0 }, "E_SESSION_UNKNOWN", "M2 §6 eviction forgets the session");
    await c.expectError("session.release", first.key, "E_SESSION_UNKNOWN", "M2 §6 eviction forgets the session");
    assert.ok(list.sessions.some((s) => s.session_id === keys[keys.length - 1].session_id), "the newest record stays");
  });

  test("SE-04 [M2 §12] any request naming a known session_id at the wrong epoch is E_STALE_EPOCH", async () => {
    const child = await spawnChild(c, "sleep");
    const wrong = { ...child.key, runtime_epoch: 7 };
    await c.expectError("pty.resize", { ...wrong, cols: 80, rows: 24, lease_gen: 1 }, "E_STALE_EPOCH", "resize");
    await c.expectError("pty.terminate", { ...wrong, grace_ms: 0 }, "E_STALE_EPOCH", "terminate");
    await c.expectError("lease.set", { ...wrong, lease_gen: 2 }, "E_STALE_EPOCH", "lease.set");
    await c.expectError("stream.subscribe", { ...wrong, mode: "lossy", from_seq: "latest", priority: "normal" }, "E_STALE_EPOCH", "subscribe");
    await c.expectError("stream.unsubscribe", wrong, "E_STALE_EPOCH", "unsubscribe");
    await c.expectError("stream.snapshot", { ...wrong, max_bytes: 10, wait_ms: 0 }, "E_STALE_EPOCH", "snapshot");
    await c.expectError("session.release", wrong, "E_STALE_EPOCH", "release");
    await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
  });
});
