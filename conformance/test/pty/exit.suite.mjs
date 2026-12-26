// EX: exit reporting, terminate, the process tree, and exit order (M2 sections 7.6 and 11).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { IS_WINDOWS, assertClean, payload, shortDir, spawnChild, startHost } from "../../pty/lib/harness.mjs";
import { killMarked, marked, processInfo, zombiesOf } from "../../pty/lib/proc.mjs";
import { readResult } from "../../pty/lib/result-file.mjs";

const SIZES = [0, 1, 4_095, 4_096, 65_536, 262_144, 1_048_576];

describe("exit and terminate", () => {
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

  test("EX-01 [M2 §7.6] a child's own exit reports reason exited, its code, and no signal", async () => {
    const child = await spawnChild(c, "exit", ["5"]);
    const { exit } = await c.waitExit(child.key);
    assert.equal(exit.reason, "exited");
    assert.equal(exit.exit_code, 5);
    assert.equal(exit.signal, null);
    assert.equal(exit.tree_clean, true);
  });

  test("EX-02 [M2 §7.6] an external signal reports reason killed and names the signal", { skip: IS_WINDOWS ? "Unix signals" : false }, async () => {
    const child = await spawnChild(c, "sleep");
    await c.waitOutput(child.key, "READY;");
    process.kill(child.response.pid, "SIGKILL");
    const { exit } = await c.waitExit(child.key);
    assert.equal(exit.reason, "killed");
    assert.equal(exit.signal, "SIGKILL");
    assert.equal(exit.exit_code, null, "M2 §7: exit_code is null when a signal ended it");
    const self = await spawnChild(c, "kill-self", ["SIGSEGV"]);
    const segv = await c.waitExit(self.key);
    assert.equal(segv.exit.reason, "killed");
    assert.equal(segv.exit.signal, "SIGSEGV");
  });

  test("EX-03 [M2 §7.6 steps 1-2] terminate asks with SIGHUP and SIGTERM; a cooperative child ends within grace_ms", async () => {
    const child = await spawnChild(c, "graceful");
    await c.waitOutput(child.key, "READY;");
    const started = performance.now();
    const response = await c.request("pty.terminate", { ...child.key, grace_ms: 2_000 });
    assert.deepEqual(response, { state: "terminating" });
    const { exit } = await c.waitExit(child.key, 2_000 + 1_000 + 2_000, "M2 §7.6: stream.exit after terminate");
    const elapsed = performance.now() - started;
    assert.equal(exit.reason, "terminated");
    assert.ok(elapsed < 2_000, `cooperative child took ${elapsed.toFixed(0)} ms, beyond grace_ms`);
    assert.match(child.stream.text, /GOT-SIGHUP;|GOT-SIGTERM;/, "M2 §7.6 step 1: the ask reached the child");
    assert.equal(exit.tree_clean, true);
  });

  test("EX-04 [M2 §7.6 steps 3-4, M2-C6] a child ignoring HUP and TERM is force-killed with every descendant inside grace + 1,000 ms", async () => {
    const child = await spawnChild(c, "stubborn", ["2", "quiet"]);
    await c.waitOutput(child.key, "READY;");
    let before = [];
    for (let i = 0; i < 100 && before.length < 3; i += 1) {
      before = await marked(child.mark);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(before.length, 3, `fixture: child, grandchild, great-grandchild running (saw ${before.length})`);
    const started = performance.now();
    await c.request("pty.terminate", { ...child.key, grace_ms: 500 });
    const { exit } = await c.waitExit(child.key, 500 + 1_000 + 3_000, "M2 §7.6 step 4: tree gone within grace + 1,000 ms");
    const elapsed = performance.now() - started;
    assert.equal(exit.reason, "terminated");
    assert.equal(exit.tree_clean, true, `M2 §7.6: tree_clean (survivors ${exit.survivors})`);
    assert.ok(elapsed <= 500 + 1_000 + 500, `tree took ${elapsed.toFixed(0)} ms`);
    assert.deepEqual((await marked(child.mark)).map((p) => p.pid), [], "M2-C6: zero orphans after stream.exit");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual((await marked(child.mark)).map((p) => p.pid), [], "M2-C6: zero orphans 500 ms later");
  });

  test("EX-05 [M2 §6, §7.6] terminate repeats are ignored; on an exited session it is E_SESSION_EXITED", async () => {
    const child = await spawnChild(c, "stubborn", ["0", "quiet"]);
    await c.waitOutput(child.key, "READY;");
    await c.request("pty.terminate", { ...child.key, grace_ms: 300 });
    assert.deepEqual(await c.request("pty.terminate", { ...child.key, grace_ms: 30_000 }), { state: "terminating" }, "M2 §6: terminating is a no-op");
    const { exit } = await c.waitExit(child.key, 5_000);
    assert.equal(exit.reason, "terminated");
    await c.expectError("pty.terminate", { ...child.key, grace_ms: 0 }, "E_SESSION_EXITED", "M2 §6 terminate on exited");
  });

  test("EX-06 [M2 §7.6 exit order, §8.1 O3] stream.exit is the final event and carries final_seq", async () => {
    const child = await spawnChild(c, "emit", [10_000, 3]);
    const exitEvent = await c.waitExit(child.key);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const events = child.stream.events;
    assert.equal(events[events.length - 1].kind, "exit", "O3: nothing follows stream.exit");
    assert.equal(exitEvent.exit.final_seq, exitEvent.seq);
    const row = (await c.request("session.list", {})).sessions.find((s) => s.session_id === child.key.session_id);
    assert.equal(row.head_seq, exitEvent.seq);
    assert.equal(row.state, "exited");
    assert.deepEqual(row.exit, exitEvent.exit);
  });

  test("EX-07 [M2 §7.6, M2-C3 small] every payload arrives complete before stream.exit (50 short-lived children)", async () => {
    for (let i = 0; i < 50; i += 1) {
      const size = SIZES[i % SIZES.length];
      const child = await spawnChild(c, "emit", [size, i + 1]);
      await c.waitExit(child.key, 15_000, `child ${i} exits`);
      const expected = Buffer.concat([Buffer.from(`BEGIN${size}:`), payload(size, i + 1), Buffer.from(":END")]);
      assert.equal(child.stream.overruns.length, 0, "fixture: the reader kept up");
      assert.ok(child.stream.written.equals(expected), `M2-C3: child ${i} payload of ${size} bytes arrived as ${child.stream.bytes} bytes`);
    }
  });

  test("EX-08 [M2 §7.6 step 4, M2-C22] output_complete is never true when bytes were lost", async (t) => {
    const resultFile = join(shortDir("klate"), "late.json");
    const late = await spawnChild(c, "late", [4_096, resultFile]);
    const lateExit = await c.waitExit(late.key, 10_000);
    const wrote = await c.until(() => readResult(resultFile), 5_000, "late writer reports its write");
    const lateDelivered = late.stream.text.includes(":LATEEND");
    // Bytes count as lost only when they entered the PTY: a write refused by the OS never did.
    if (lateExit.exit.output_complete === true && wrote.written > 0) {
      assert.ok(lateDelivered, `M2-C22: output_complete true but ${wrote.written} late bytes that entered the PTY are missing`);
    }
    t.diagnostic(`late writer: wrote ${wrote.written}/${wrote.total} (${wrote.error ?? "ok"}), delivered ${lateDelivered}, output_complete ${lateExit.exit.output_complete}`);
    const pausedFile = join(shortDir("kpause"), "paused.json");
    const paused = await spawnChild(c, "paused-exit", [3_145_728, 1_000, pausedFile], { mode: "lossless", autoAck: false });
    await c.until(() => c.findEvent("flow.state", (b) => b.session_id === paused.key.session_id && b.reads_paused), 10_000, "M2 §8.2 F2: reads pause");
    // The child calls exit while reads are paused. The kernel holds it in exit until
    // its tty output drains, so the host can only observe the exit after reads resume.
    for (let i = 0; i < 200; i += 1) {
      if (!(await marked(paused.mark)).some((row) => row.pid === paused.response.pid)) {
        break;
      }
      assert.ok(i < 199, "fixture: the child began exiting while paused");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    paused.stream.autoAck = true;
    c.ack(paused.key, paused.stream.lastSeq);
    const pausedExit = await c.waitExit(paused.key, 15_000);
    await c.until(() => readResult(pausedFile)?.done === true, 10_000, "writer reports its bytes");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const pausedWrote = readResult(pausedFile);
    const pausedDelivered = paused.stream.bytes;
    // Bytes the writer got into the PTY, minus what the host delivered, were lost by the host or the PTY.
    if (pausedExit.exit.output_complete === true) {
      assert.ok(pausedDelivered >= pausedWrote.written, `M2-C22: output_complete true but delivered ${pausedDelivered} of ${pausedWrote.written} written bytes`);
    }
    t.diagnostic(`paused exit: wrote ${pausedWrote.written}/${pausedWrote.total} (${pausedWrote.error ?? "ok"}), delivered ${pausedDelivered}, output_complete ${pausedExit.exit.output_complete}`);
    await killMarked(paused.mark);
    await killMarked(late.mark);
  });

  test("EX-09 [M2 §7.6 tree] the tree walk runs on a natural exit and lists survivors", { skip: IS_WINDOWS ? "Phase P" : false }, async () => {
    const child = await spawnChild(c, "survivor");
    const { exit } = await c.waitExit(child.key, 10_000);
    assert.equal(exit.reason, "exited");
    const left = await marked(child.mark);
    assert.equal(exit.tree_clean, left.length === 0, `M2 §7.6: tree_clean matches the process table (${left.length} left)`);
    for (const row of left) {
      assert.ok(exit.survivors.includes(row.pid), `M2 §7: survivor ${row.pid} is listed`);
    }
    await killMarked(child.mark);
  });

  test("EX-10 [R6] the host reaps its children: no zombies after many exits", { skip: IS_WINDOWS ? "Unix only" : false }, async () => {
    const children = [];
    for (let i = 0; i < 20; i += 1) {
      children.push(await spawnChild(c, "exit", ["0"]));
    }
    const settled = await Promise.allSettled(children.map((child) => c.waitExit(child.key)));
    const missing = children.filter((_, i) => settled[i].status === "rejected");
    if (missing.length > 0) {
      // Say which session stalled and what the host last logged for it.
      const rows = await marked(missing[0].mark);
      const lines = host.log().split("\n").filter((line) => line.includes(missing[0].key.session_id));
      const stream = c.stream(missing[0].key);
      assert.fail(
        `M2 §7.6: ${missing.length}/20 sessions sent no stream.exit; first ${missing[0].key.session_id} pid ${missing[0].response.pid}; ` +
          `process rows ${JSON.stringify(rows.map((row) => [row.pid, row.stat]))}; stream ${JSON.stringify({ events: stream.events.length, last: stream.events.slice(-2).map((event) => [event.seq, event.kind]), expect: stream.expect })}; ` +
          `host log ${lines.join(" | ").slice(0, 1500)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const zombies = await zombiesOf(host.pid);
    assert.deepEqual(zombies.map((z) => z.pid), [], `R6: zero zombie children (${zombies.map((z) => `${z.pid} ${z.stat} ${String(z.command ?? z.args ?? "").slice(0, 60)}`).join("; ")})`);
  });

  test("EX-11 [M2 §11, §5.1 host crash] killing the host closes the master and the child receives SIGHUP", { skip: IS_WINDOWS ? "Unix only" : false }, async () => {
    const other = await startHost({ model: "none" });
    try {
      const oc = await other.connect();
      const file = join(shortDir("khup"), "hup");
      const child = await spawnChild(oc, "hup-file", [file]);
      await oc.waitOutput(child.key, "READY;");
      process.kill(other.pid, "SIGKILL");
      await oc.until(() => existsSync(file), 5_000, "M2 §11: SIGHUP reached the child after master close");
      for (let i = 0; i < 100; i += 1) {
        const row = await processInfo(child.response.pid);
        if (row === null || row.stat.startsWith("Z")) {
          break;
        }
        assert.ok(i < 99, "M2 §11: the child ended after SIGHUP");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      await other.stop();
    }
  });

  test("EX-12 [M2 §7.6] grace_ms outside 0 to 30,000 is E_INVALID_ARGUMENT", async () => {
    const child = await spawnChild(c, "graceful");
    await c.expectError("pty.terminate", { ...child.key, grace_ms: -1 }, "E_INVALID_ARGUMENT", "grace_ms -1");
    await c.expectError("pty.terminate", { ...child.key, grace_ms: 30_001 }, "E_INVALID_ARGUMENT", "grace_ms 30,001");
    await c.request("pty.terminate", { ...child.key, grace_ms: 30_000 });
    await c.waitExit(child.key, 5_000);
  });
});
