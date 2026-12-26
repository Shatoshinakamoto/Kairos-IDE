// ST: subscriptions, positions, backpressure, overrun, scheduling (M2 sections 7.8 and 8).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { LIMITS } from "../../pty/lib/client.mjs";
import { assertClean, childSpawn, mark, payload, spawnChild, startHost } from "../../pty/lib/harness.mjs";
import { marked } from "../../pty/lib/proc.mjs";

function streamDigest(size, seed) {
  return createHash("sha256").update(Buffer.concat([payload(size, seed), Buffer.from(":DONE")])).digest("hex");
}

/** Waits until no process carries `tag` in its --kairos-mark. */
async function gone(tag, clause, timeoutMs = 15_000) {
  const until = Date.now() + timeoutMs;
  while ((await marked(tag)).length > 0) {
    assert.ok(Date.now() < until, `timed out after ${timeoutMs} ms waiting for: ${clause}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function listRow(c, key) {
  return (await c.request("session.list", {})).sessions.find((s) => s.session_id === key.session_id && s.runtime_epoch === key.runtime_epoch);
}

describe("stream", () => {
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

  test("ST-01 [M2 §7.8 positions] head_seq 0 and oldest_seq 1 before any event; latest, oldest, and explicit positions", async () => {
    const silent = await spawnChild(c, "sleep", [], { subscribe: false });
    const latestFirst = await c.request("stream.subscribe", { ...silent.key, mode: "lossy", from_seq: "latest", priority: "normal" });
    assert.equal(latestFirst.first_seq, latestFirst.head_seq + 1, "M2 §7.8: latest starts at head_seq + 1");
    const big = await spawnChild(c, "stream", [3 * 1_048_576, 3], { subscribe: false });
    await c.request("stream.subscribe", { ...big.key, mode: "lossy", from_seq: "latest", priority: "normal" });
    await c.waitExit(big.key, 20_000);
    const row = await listRow(c, big.key);
    assert.ok(row.oldest_seq > 1, `the ring evicted early events (oldest ${row.oldest_seq})`);
    const oldest = await c.request("stream.subscribe", { ...big.key, mode: "lossy", from_seq: "oldest", priority: "normal" });
    assert.equal(oldest.first_seq, row.oldest_seq, "M2 §7.8: oldest starts at oldest_seq");
    assert.equal(oldest.head_seq, row.head_seq);
    const explicit = await c.request("stream.subscribe", { ...big.key, mode: "lossy", from_seq: row.head_seq, priority: "normal" });
    assert.equal(explicit.first_seq, row.head_seq);
    const latest = await c.request("stream.subscribe", { ...big.key, mode: "lossy", from_seq: "latest", priority: "normal" });
    assert.equal(latest.first_seq, row.head_seq + 1);
    const fresh = await spawnChild(c, "read-nothing", ["raw"], { subscribe: false });
    const before = await c.request("stream.subscribe", { ...fresh.key, mode: "lossy", from_seq: "oldest", priority: "normal" });
    assert.ok(before.first_seq === 1 && before.oldest_seq === 1, "M2 §7.8: positions start at 1");
    for (const key of [silent.key, fresh.key]) {
      await c.request("pty.terminate", { ...key, grace_ms: 0 });
    }
  });

  test("ST-02 [M2 §7.8] from_seq below oldest is E_SEQ_EXPIRED with positions; above head + 1 is E_INVALID_ARGUMENT", async () => {
    const big = await spawnChild(c, "stream", [3 * 1_048_576, 4], { subscribe: false });
    await c.request("stream.subscribe", { ...big.key, mode: "lossy", from_seq: "latest", priority: "normal" });
    await c.waitExit(big.key, 20_000);
    const row = await listRow(c, big.key);
    const error = await c.expectError("stream.subscribe", { ...big.key, mode: "lossy", from_seq: 1, priority: "normal" }, "E_SEQ_EXPIRED", "M2 §7.8 below oldest");
    assert.equal(error.details.oldest_seq, row.oldest_seq);
    assert.equal(error.details.head_seq, row.head_seq);
    await c.expectError("stream.subscribe", { ...big.key, mode: "lossy", from_seq: row.head_seq + 2, priority: "normal" }, "E_INVALID_ARGUMENT", "M2 §7.8 above head + 1");
  });

  test("ST-03 [M2 §7.8] a second subscribe replaces the first; nothing is delivered twice", async () => {
    const echo = await spawnChild(c, "echo");
    await c.waitOutput(echo.key, "READY;");
    await c.subscribe(echo.key, { from: "latest", priority: "focused" });
    c.input(echo.key, 1, 1, "once;");
    await c.waitOutput(echo.key, "once;");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(echo.stream.text.split("once;").length - 1, 1, "M2 §7.8: one subscription per key");
    await c.request("pty.terminate", { ...echo.key, grace_ms: 0 });
  });

  test("ST-04 [M2 §7.8, §5.1 view closes] unsubscribe stops output; the PTY continues and a later subscribe resumes", async () => {
    const counter = await spawnChild(c, "counter", [10]);
    await c.waitOutput(counter.key, "C5;");
    await c.request("stream.unsubscribe", counter.key);
    const frozen = counter.stream.bytes;
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(counter.stream.bytes, frozen, "M2 §7.8: no output after unsubscribe");
    const row = await listRow(c, counter.key);
    assert.equal(row.state, "running", "M2 §5.1: the PTY continues");
    assert.ok(row.head_seq > counter.stream.lastSeq, "the host kept reading while unsubscribed");
    await c.subscribe(counter.key, { from: counter.stream.lastSeq + 1 });
    await c.until(() => counter.stream.lastSeq >= row.head_seq, 3_000, "resumed subscription catches up contiguously");
    await c.request("pty.terminate", { ...counter.key, grace_ms: 0 });
  });

  test("ST-05 [M2 §8.2 F3, M2-C12 small] a lossy reader that falls behind gets stream.overrun, never a silent skip", async () => {
    const flood = await spawnChild(c, "flood");
    await c.until(() => flood.stream.bytes > 100_000, 5_000, "flood started");
    c.socket.pause();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    c.socket.resume();
    await c.until(() => flood.stream.overruns.length > 0, 10_000, "M2 §8.2 F3: stream.overrun after the ring overwrote the reader's position");
    const overrun = flood.stream.overruns[0];
    const lastBefore = flood.stream.events.map((e) => e.seq).filter((seq) => seq < overrun.lost_from_seq).pop();
    assert.equal(overrun.lost_from_seq, (lastBefore ?? 0) + 1, "M2 §8.1 O4: the overrun starts right after the last delivered seq");
    assert.ok(overrun.lost_through_seq >= overrun.lost_from_seq);
    const row = await listRow(c, flood.key);
    assert.equal(row.state, "running", "M2 §8.2 F3: the agent never stalls for a viewer");
    await c.request("pty.terminate", { ...flood.key, grace_ms: 0 });
  });

  test("ST-06 [M2 §8.2 F1-F2, M2-C10 small] a stalled lossless reader pauses reads at ring_high and loses no byte", async () => {
    const size = 8 * 1_048_576;
    const child = await spawnChild(c, "stream", [size, 6], { mode: "lossless", autoAck: false });
    const paused = await c.waitEvent("flow.state", (b) => b.session_id === child.key.session_id && b.reads_paused, 10_000, "M2 §8.2 F2: flow.state reads_paused at ring_high");
    assert.equal(paused.body.reason, "subscriber");
    assert.ok(paused.body.unapplied_bytes >= LIMITS.ring_high && paused.body.unapplied_bytes <= LIMITS.ring_bytes, `unapplied ${paused.body.unapplied_bytes} within [ring_high, ring_bytes]`);
    const row = await listRow(c, child.key);
    assert.equal(row.reads_paused, true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const stalled = (await listRow(c, child.key)).head_seq;
    assert.equal(stalled, row.head_seq, "M2 §8.2 F2: no reads while paused");
    child.stream.autoAck = true;
    c.ack(child.key, child.stream.lastSeq);
    await c.waitEvent("flow.state", (b) => b.session_id === child.key.session_id && !b.reads_paused, 10_000, "M2 §8.2 F2: resume at ring_low");
    await c.waitExit(child.key, 30_000);
    assert.equal(createHash("sha256").update(child.stream.written).digest("hex"), streamDigest(size, 6), "M2-C10: complete stream by checksum");
  });

  test("ST-07 [M2 §8.2 F4] a disconnected lossless reader never pauses a PTY", async () => {
    const other = await startHost({ model: "none" });
    try {
      const a = await other.connect({ epoch: 1 });
      const child = await spawnChild(a, "stream", [6 * 1_048_576, 7], { mode: "lossless", autoAck: false });
      await a.waitEvent("flow.state", (b) => b.reads_paused, 10_000, "paused under the lossless reader");
      await a.close();
      const b = await other.connect({ epoch: 2 });
      for (let i = 0; i < 200; i += 1) {
        const row = await listRow(b, child.key);
        if (row.state === "exited") {
          break;
        }
        assert.ok(i < 199, "M2 §8.2 F4: the child finished after its reader disconnected");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assertClean(null, b);
      await b.close();
    } finally {
      await other.stop();
    }
  });

  test("ST-08 [M2 §8.2 F5] with --model none and no lossless subscriber nothing pauses", async () => {
    const child = await spawnChild(c, "stream", [6 * 1_048_576, 8], { subscribe: false });
    for (let i = 0; i < 400; i += 1) {
      const row = await listRow(c, child.key);
      assert.equal(row.reads_paused, false, "M2 §8.2 F5: never paused");
      if (row.state === "exited") {
        break;
      }
      assert.ok(i < 399, "the unread child completes");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });

  test("ST-09 [M2 §6 retention] exited streams stay readable; beyond max_retained_streams they expire; failed has none", async () => {
    const children = [];
    for (let i = 0; i < LIMITS.max_retained_streams + 2; i += 1) {
      children.push(await spawnChild(c, "emit", [10, i + 1]));
      await c.waitExit(children[i].key);
    }
    const newest = children[children.length - 1];
    const ok = await c.request("stream.subscribe", { ...newest.key, mode: "lossy", from_seq: "oldest", priority: "normal" });
    assert.equal(ok.state, "exited");
    await c.expectError("stream.subscribe", { ...children[0].key, mode: "lossy", from_seq: "oldest", priority: "normal" }, "E_SEQ_EXPIRED", "M2 §6 beyond max_retained_streams");
    await c.expectError("stream.snapshot", { ...children[0].key, max_bytes: 1024, wait_ms: 0 }, "E_MODEL_UNAVAILABLE", "M2 §6 snapshot beyond retention");
    const missing = resolve("/nonexistent-kairos"); // On Windows only a path with a drive is absolute.
    const failed = await c.requestRaw("pty.spawn", { ...children[0].body, session_id: crypto.randomUUID(), cwd: missing, env: { ...children[0].body.env, PWD: missing } });
    assert.equal(failed.error?.code, "E_SPAWN_FAILED");
  });

  test("ST-10 [M2 §8.1 O1, O3, O4] seq is contiguous across output, resize, and exit", async () => {
    const child = await spawnChild(c, "winch");
    await c.waitOutput(child.key, "W80x24;");
    for (let i = 0; i < 10; i += 1) {
      await c.request("pty.resize", { ...child.key, cols: 50 + i, rows: 20, lease_gen: 1 });
    }
    await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
    const exit = await c.waitExit(child.key);
    child.stream.events.forEach((event, index) => assert.equal(event.seq, index + 1, "O1: contiguous from 1"));
    assert.equal(exit.seq, child.stream.events.length, "O3: exit is last");
    assert.ok(child.stream.events.some((e) => e.kind === "resize") && child.stream.events.some((e) => e.kind === "output"));
  });

  test("ST-11 [M2 §8.3] a focused subscription is served while normal subscriptions flood", async () => {
    const floods = [];
    for (let i = 0; i < 4; i += 1) {
      floods.push(await spawnChild(c, "flood"));
    }
    const echo = await spawnChild(c, "echo", [], { priority: "focused" });
    await c.waitOutput(echo.key, "READY;");
    const latencies = [];
    for (let i = 1; i <= 30; i += 1) {
      const token = `<e${i}>`;
      const started = performance.now();
      c.input(echo.key, i, 1, token);
      await c.waitOutput(echo.key, token, 3_000, `M2 §8.3: focused echo ${i} under flood`);
      latencies.push(performance.now() - started);
    }
    for (const f of [...floods, echo]) {
      await c.request("pty.terminate", { ...f.key, grace_ms: 0 });
    }
    latencies.sort((a, b) => a - b);
    assert.ok(latencies[latencies.length - 1] < 3_000);
  });

  test("ST-12 [M2 §7.8 stream.ack] acks on a lossy subscription are accepted and change nothing", async () => {
    const child = await spawnChild(c, "counter", [10]);
    await c.waitOutput(child.key, "C3;");
    c.ack(child.key, child.stream.lastSeq);
    c.ack(child.key, child.stream.lastSeq + 1_000_000);
    await c.waitOutput(child.key, "C8;");
    assert.equal((await listRow(c, child.key)).reads_paused, false);
    await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
  });

  test("ST-13 [M2 §8.3 rule 4] a controller that stops reading is closed once the control reserve fills; sessions continue", async () => {
    const other = await startHost({ model: "none" });
    try {
      const a = await other.connect({ epoch: 1 });
      const child = await spawnChild(a, "counter", [5]);
      await a.waitOutput(child.key, "C2;");
      a.socket.pause();
      const ping = Buffer.from(JSON.stringify({ v: 1, kind: "req", id: "p", type: "session.list", body: {} }));
      const header = Buffer.alloc(8);
      header.writeUInt32BE(ping.length, 0);
      header[4] = 1;
      const one = Buffer.concat([header, ping]);
      for (let i = 0; i < 20_000 && !a.closed; i += 1) {
        a.socket.write(one);
        if (i % 500 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      a.socket.resume();
      await a.until(() => a.closed, 20_000, "M2 §8.3 rule 4: the host closed the connection");
      const b = await other.connect({ epoch: 2 });
      const row = await listRow(b, child.key);
      assert.equal(row.state, "running", "M2 §8.3 rule 4: sessions keep running");
      await b.close();
    } finally {
      await other.stop();
    }
  });

  test("ST-14 [M2 §6 retention, §8.1 O4] a subscriber behind an exited stream that leaves retention gets stream.overrun, never silence", async () => {
    // A fresh host, so the lagging stream is the oldest exited one.
    const other = await startHost({ model: "none" });
    try {
      const a = await other.connect();
      const lag = await spawnChild(a, "emit", [1_048_576, 7]);
      // Stop reading: the host's send budget fills, so this subscription falls behind its ring.
      a.socket.pause();
      await gone(lag.mark, "fixture: the lagging child exited");
      // More exited streams than max_retained_streams push the lagging one out of retention.
      const markArg = mark();
      const shortLived = [];
      for (let i = 0; i < LIMITS.max_retained_streams + 1; i += 1) {
        shortLived.push(a.request("pty.spawn", childSpawn("exit", ["0"], { markArg })));
      }
      const tag = markArg.split("=")[1];
      await new Promise((resolve) => setTimeout(resolve, 500));
      await gone(tag, "fixture: the short-lived children exited");
      // finishExit walks the process tree before it appends each exit; then retention runs.
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      a.socket.resume();
      await a.until(() => lag.stream.exit !== null || lag.stream.overruns.length > 0, 10_000, "M2 §8.1 O4: the subscription delivers stream.exit or ends with stream.overrun");
      await Promise.all(shortLived);
      if (lag.stream.exit === null) {
        const overrun = lag.stream.overruns[0];
        const delivered = lag.stream.events.length ? lag.stream.events[lag.stream.events.length - 1].seq : 0;
        assert.equal(overrun.lost_from_seq, delivered + 1, "O4: the overrun starts where delivery stopped");
      }
      assertClean(null, a);
      await a.close();
    } finally {
      await other.stop();
    }
  });
});
