// The Node terminal host must know the process number of what it started, and must never act on the number 0. On Windows node-pty says 0 until
// its reader is ready: the host kept that 0, and "end process 0" there means "end this program", so closing one terminal ended the host and
// every other terminal. Added in this fork on 2026-12-26 (KWB-08).
//
// Inputs: the built host (dist/main.js) and the children of conformance/pty. Outputs: none, a scratch folder that the harness removes.
// Security: only this test's own programs are started and ended.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnChild, startHost } from "../../../conformance/pty/lib/harness.mjs";
import { sessionTree, signalAll } from "../dist/proc.js";

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("the number 0 is never signalled and has no session", (t) => {
  // A stand-in for kill: if the check were ever lost, 0 would end this program and -1 everything this user may end.
  const kill = t.mock.method(process, "kill", () => true);
  signalAll([0, -1, Number.NaN], "SIGKILL");
  assert.equal(kill.mock.callCount(), 0);
  signalAll([4_000_000], "SIGKILL");
  assert.equal(kill.mock.callCount(), 1, "the stand-in is the one that is asked");
  kill.mock.restore();
  const row = (pid, ppid) => ({ pid, ppid, pgid: 0, tty: "", zombie: false });
  const table = [row(0, 0), row(4, 0), row(500, 4), row(900, 500), row(901, 900)];
  assert.deepEqual(sessionTree(table, 0, null, 1), [], "on Windows these would be the system's own processes");
  assert.deepEqual(sessionTree(table, 900, null, 1), [900, 901]);
});

test("ending one terminal ends its program only: the host and the other terminal go on", { timeout: 90_000 }, async () => {
  const host = await startHost({ model: "none", name: "node" });
  try {
    const client = await host.connect({ epoch: 1 });
    const one = await spawnChild(client, "counter", [50]);
    const two = await spawnChild(client, "counter", [50]);
    for (const { response } of [one, two]) {
      assert.ok(response.pid > 0, `the answer names the program: ${JSON.stringify(response)}`);
      assert.ok(alive(response.pid));
    }
    await client.request("pty.terminate", { ...one.key, grace_ms: 2_000 });
    await client.waitExit(one.key, 20_000, "the first terminal ends");
    assert.equal(alive(one.response.pid), false);
    const { sessions } = await client.request("session.list", {});
    const states = new Map(sessions.map((session) => [session.session_id, session]));
    assert.equal(states.get(one.key.session_id).state, "exited");
    assert.equal(states.get(two.key.session_id).state, "running");
    assert.equal(states.get(two.key.session_id).pid, two.response.pid);
    assert.ok(alive(two.response.pid));
    assert.equal(host.child.exitCode, null, "the host is still there");
    client.close();
  } catch (error) {
    // What the host itself said: without it a host that ends leaves no trace.
    error.message += `\nhost said: ${host.stderr}\nhost log: ${host.log().slice(-4_000)}`;
    throw error;
  } finally {
    await host.stop();
  }
});
