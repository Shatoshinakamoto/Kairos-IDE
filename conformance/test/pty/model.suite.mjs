// MO: the kairos-term channel through the fake model (M2 section 9, section 14 "Fake model").
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { DEFAULT_MODEL, assertClean, payload, spawnChild, startHost } from "../../pty/lib/harness.mjs";
import { modelControl } from "../../pty/lib/model-control.mjs";

async function row(c, key) {
  return (await c.request("session.list", {})).sessions.find((s) => s.session_id === key.session_id && s.runtime_epoch === key.runtime_epoch);
}

function collectSnapshot(stream, bytes) {
  const chunks = stream.snapshot.slice().sort((a, b) => a.index - b.index);
  return { chunks, total: chunks.reduce((sum, chunk) => sum + chunk.payload.length, 0), complete: chunks.reduce((sum, chunk) => sum + chunk.payload.length, 0) >= bytes };
}

describe("model channel", () => {
  let host;
  let control;
  let c;
  before(async () => {
    control = await modelControl();
    host = await startHost({ model: "process", modelControl: control.path });
    c = await host.connect();
    await control.waitConnected();
  });
  after(async () => {
    // A before() that failed leaves `c` or `host` unset; the control closes either way.
    try {
      await c?.close();
      await host?.stop();
    } finally {
      control?.close();
    }
    if (c) {
      assertClean(null, c);
    }
  });

  test("MO-01 [M2 §7.9, §9] stream.snapshot answers SnapshotMeta first, then snapshot_chunk frames from 0 totalling snapshot.bytes", async () => {
    const kid = await spawnChild(c, "counter", [10], { model: DEFAULT_MODEL });
    await c.waitOutput(kid.key, "C3;");
    const { snapshot } = await c.request("stream.snapshot", { ...kid.key, max_bytes: 8_388_608, wait_ms: 100 });
    assert.equal(snapshot.engine.name, "fake-model", "M2 §7.9: SnapshotMeta passes through unread");
    assert.ok(snapshot.chunks >= 2, "fixture: a multi-chunk snapshot");
    await c.until(() => collectSnapshot(kid.stream, snapshot.bytes).complete, 5_000, "every snapshot chunk arrives");
    const { chunks, total } = collectSnapshot(kid.stream, snapshot.bytes);
    assert.equal(total, snapshot.bytes);
    assert.deepEqual(chunks.map((chunk) => chunk.index), Array.from({ length: snapshot.chunks }, (_, i) => i), "chunks numbered from 0");
    assert.equal(createHash("sha256").update(Buffer.concat(chunks.map((chunk) => chunk.payload))).digest("hex"), snapshot.sha256);
    await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
  });

  test("MO-02 [M2 §7.9] a second snapshot in flight for the same session is E_TOO_MANY_REQUESTS", async () => {
    const kid = await spawnChild(c, "sleep", [], { model: DEFAULT_MODEL });
    await control.set({ snapshotDelayMs: 500 });
    const first = c.requestRaw("stream.snapshot", { ...kid.key, max_bytes: 1024, wait_ms: 0 });
    const second = await c.requestRaw("stream.snapshot", { ...kid.key, max_bytes: 1024, wait_ms: 0 });
    assert.equal(second.error?.code, "E_TOO_MANY_REQUESTS");
    assert.equal((await first).ok, true);
    await control.set({ snapshotDelayMs: 0 });
    await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
  });

  test("MO-03 [M2 §7.9] a model refusal returns E_SNAPSHOT_UNFAITHFUL with its reason", async () => {
    const kid = await spawnChild(c, "sleep", [], { model: DEFAULT_MODEL });
    await control.set({ unfaithful: "carry_too_large" });
    const error = await c.expectError("stream.snapshot", { ...kid.key, max_bytes: 1024, wait_ms: 0 }, "E_SNAPSHOT_UNFAITHFUL", "M2 §7.9");
    assert.equal(error.details.reason, "carry_too_large");
    await control.set({ unfaithful: null });
    await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
  });

  test("MO-04 [M2 §7.9] with --model none, stream.snapshot is E_MODEL_UNAVAILABLE and not retryable", async () => {
    const other = await startHost({ model: "none" });
    try {
      const oc = await other.connect();
      const kid = await spawnChild(oc, "sleep", [], { model: DEFAULT_MODEL });
      const error = await oc.expectError("stream.snapshot", { ...kid.key, max_bytes: 1024, wait_ms: 0 }, "E_MODEL_UNAVAILABLE", "M2 §7.9 --model none");
      assert.equal(error.retryable, false);
      assert.equal((await row(oc, kid.key)).fidelity, "none");
      await oc.close();
    } finally {
      await other.stop();
    }
  });

  test("MO-05 [M2 §9 crash recovery, §5.1, rule F6] a model crash spares the PTY; the rebuild is declared or flagged gap", async () => {
    const echo = await spawnChild(c, "echo", [], { model: DEFAULT_MODEL });
    await c.waitOutput(echo.key, "READY;");
    const big = await spawnChild(c, "stream", [3 * 1_048_576, 9], { model: DEFAULT_MODEL });
    await c.waitExit(big.key, 20_000);
    const count = control.count;
    const from = c.events.length;
    await control.crash();
    await c.waitEvent("model.state", (b) => b.state === "restarting", 5_000, "M2 §9: model.state restarting", from);
    c.input(echo.key, 1, 1, "alive;");
    await c.waitOutput(echo.key, "alive;", 5_000, "M2 §5.1: the PTY keeps running during the outage");
    await c.waitEvent("model.state", (b) => b.state === "ready", 10_000, "M2 §9: model.state ready after restart", from);
    await control.waitConnected(count + 1);
    const reset = await c.waitEvent("model.reset", (b) => b.session_id === big.key.session_id, 5_000, "M2 §9 step 5: model.reset for a session whose seq 1 left the ring", from);
    const bigRow = await row(c, big.key);
    assert.equal(reset.body.lost_through_seq, bigRow.oldest_seq - 1);
    assert.equal(bigRow.fidelity, "gap", "M2 §9 step 5: fidelity gap");
    const state = await control.state();
    const echoState = state.sessions[`${echo.key.session_id}/1`];
    assert.equal(echoState.first, 1, "M2 §9 step 3: re-opened from the ring's oldest seq");
    assert.equal(echoState.fidelity, "declared", "M2 §9 step 4: seq 1 retained keeps declared");
    assert.ok(echoState.replays >= 1, "M2 §9 step 3: retained ring fed with the replay flag");
    assert.equal((await row(c, echo.key)).fidelity, "declared");
    assert.ok(!c.findEvent("model.reset", (b) => b.session_id === echo.key.session_id, from), "no model.reset when seq 1 is retained");
    await c.request("pty.terminate", { ...echo.key, grace_ms: 0 });
  });

  test("MO-06 [M2 §9 lifecycle] four crashes within 60 s reach failed; snapshots refuse; spawns proceed and trigger a reset", async () => {
    const kid = await spawnChild(c, "sleep", [], { model: DEFAULT_MODEL });
    const from = c.events.length;
    // Earlier tests may already have crashed the model inside the 60 s window, so crash
    // until failed; the fourth crash in the window must get there.
    let crashes = 0;
    while (!c.findEvent("model.state", (b) => b.state === "failed", from)) {
      assert.ok(crashes < 4, "M2 §9: failed after at most four crashes within 60 s");
      const mark = c.events.length;
      await control.crash();
      crashes += 1;
      await c.waitEvent("model.state", (b) => b.state === "ready" || b.state === "failed", 15_000, `ready or failed after crash ${crashes}`, mark);
    }
    const failed = c.findEvent("model.state", (b) => b.state === "failed", from);
    assert.ok(failed.body.restarts >= 4, `M2 §9: failed after the fourth crash (restarts ${failed.body.restarts})`);
    const error = await c.expectError("stream.snapshot", { ...kid.key, max_bytes: 1024, wait_ms: 0 }, "E_MODEL_UNAVAILABLE", "M2 §9: no snapshot in failed");
    assert.equal(error.retryable, false, "M2 §12: E_MODEL_UNAVAILABLE retryable only while restarting");
    assert.equal((await row(c, kid.key)).state, "running", "M2 §9: PTYs continue in failed");
    const count = control.count;
    const spawned = await spawnChild(c, "sleep", [], { model: DEFAULT_MODEL });
    assert.equal(spawned.response.created, true, "M2 §9: degradation never blocks a spawn");
    await control.waitConnected(count + 1, 10_000);
    await c.waitEvent("model.state", (b) => b.state === "ready", 10_000, "M2 §9: a reset on pty.spawn clears failed", from);
    for (const key of [kid.key, spawned.key]) {
      await c.request("pty.terminate", { ...key, grace_ms: 0 });
    }
  });

  test("MO-07 [M2 §13 model saturated, rule F2] a stalled model pauses that session's reads; no byte is lost", async () => {
    const size = 6 * 1_048_576;
    await control.set({ stall: true });
    const kid = await spawnChild(c, "stream", [size, 12], { model: DEFAULT_MODEL });
    const paused = await c.waitEvent("flow.state", (b) => b.session_id === kid.key.session_id && b.reads_paused, 10_000, "M2 §8.2 F2: paused by the model");
    assert.equal(paused.body.reason, "model");
    await control.set({ stall: false });
    await c.waitExit(kid.key, 30_000);
    const expected = createHash("sha256").update(Buffer.concat([payload(size, 12), Buffer.from(":DONE")])).digest("hex");
    assert.equal(createHash("sha256").update(kid.stream.written).digest("hex"), expected, "M2 §13: no bytes lost");
    assert.equal(kid.stream.overruns.length, 0);
  });

  test("MO-08 [M2 §9 feed rules] model replies reach the PTY without a lease and are suppressed for replay feeds", async () => {
    // Sticky, so the restarted model also replies, including to replay feeds the host must suppress.
    await control.sticky({ reply: { trigger: "QRY?", bytes: "ANSWER;", replayBytes: "REPLAYED;" } });
    const echo = await spawnChild(c, "echo", [], { model: DEFAULT_MODEL });
    await c.waitOutput(echo.key, "READY;");
    await c.request("lease.set", { ...echo.key, lease_gen: 9 });
    c.input(echo.key, 1, 9, "QRY?");
    await c.waitOutput(echo.key, "ANSWER;", 5_000, "M2 §9: model_reply written to the PTY");
    const count = control.count;
    await control.crash();
    await control.waitConnected(count + 1, 10_000);
    await c.waitEvent("model.state", (b) => b.state === "ready", 10_000, "ready", c.events.length - 1);
    await c.until(async () => (await control.state()).log.replies.some((r) => r.replay), 5_000, "fixture: the model replied to a replay feed");
    c.input(echo.key, 2, 9, "QRY?");
    await c.until(() => echo.stream.text.split("ANSWER;").length - 1 >= 2, 5_000, "live reply after restart");
    assert.ok(!echo.stream.text.includes("REPLAYED;"), "M2 §9: replies to replay-flagged feeds are suppressed");
    await control.sticky({ reply: null });
    await c.request("pty.terminate", { ...echo.key, grace_ms: 0 });
  });

  test("MO-09 [M2 §9 open and close] model.open at spawn with first_seq 1 and spawn dims; model.close on release", async () => {
    const kid = await spawnChild(c, "exit", ["0"], { model: DEFAULT_MODEL, cols: 101, rows: 33 });
    await c.waitExit(kid.key);
    const opens = (await control.state()).log.opens.filter((o) => o.session_id === kid.key.session_id);
    assert.equal(opens.length, 1);
    assert.equal(opens[0].first_seq, 1);
    assert.deepEqual([opens[0].cols, opens[0].rows], [101, 33]);
    assert.equal(opens[0].fidelity, "declared");
    await c.request("session.release", kid.key);
    for (let i = 0; i < 40; i += 1) {
      if ((await control.state()).log.closes.includes(`${kid.key.session_id}/1`)) {
        break;
      }
      assert.ok(i < 39, "M2 §9: model.close on session.release");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });

  test("MO-10 [M2 §9 lifecycle] three missed model.ping replies restart the model", async () => {
    const count = control.count;
    const from = c.events.length;
    await control.set({ ignorePing: true });
    await c.waitEvent("model.state", (b) => b.state === "restarting", 10_000, "M2 §9: restarting after three missed pings", from);
    await control.waitConnected(count + 1, 15_000);
    await c.waitEvent("model.state", (b) => b.state === "ready", 15_000, "ready again", from);
  });

  test("MO-11 [M2 §7.9 attach order, §5.1 view reattach] snapshot then subscribe from snapshot.seq + 1 is contiguous", async () => {
    const kid = await spawnChild(c, "counter", [5], { model: DEFAULT_MODEL, subscribe: false });
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { snapshot } = await c.request("stream.snapshot", { ...kid.key, max_bytes: 4_096, wait_ms: 100 });
    const sub = await c.request("stream.subscribe", { ...kid.key, mode: "lossy", from_seq: snapshot.seq + 1, priority: "focused" });
    assert.equal(sub.first_seq, snapshot.seq + 1);
    await c.until(() => kid.stream.events.length >= 5, 5_000, "events after the snapshot");
    assert.equal(kid.stream.events[0].seq, snapshot.seq + 1, "M3 §9 attach order: no gap after the snapshot");
    await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
  });

  test("MO-12 [M2 §7.3] model: null opens no model and reports fidelity none", async () => {
    const kid = await spawnChild(c, "exit", ["0"], { model: null });
    await c.waitExit(kid.key);
    assert.equal((await row(c, kid.key)).fidelity, "none");
    assert.equal((await row(c, kid.key)).model_applied_seq, null);
    const opens = (await control.state()).log.opens.filter((o) => o.session_id === kid.key.session_id);
    assert.deepEqual(opens, [], "M2 §7.3: no model.open for model: null");
    await c.expectError("stream.snapshot", { ...kid.key, max_bytes: 1024, wait_ms: 0 }, "E_MODEL_UNAVAILABLE", "no model for this session");
  });
});
