// RA: the host outlives its driver; a new controller adopts by key (M2 sections 5, 10; M2-C11).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { NODE, REPO, assertClean, onceWithin, shortDir, spawnChild, startHost } from "../../pty/lib/harness.mjs";
import { killMarked } from "../../pty/lib/proc.mjs";
import { readResult } from "../../pty/lib/result-file.mjs";

/** Checks that a counter text holds C<n>; for consecutive n with no gap or repeat. */
export function counterGap(text) {
  const values = [...text.matchAll(/C(\d+);/g)].map((m) => Number(m[1]));
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] !== values[i - 1] + 1) {
      return `C${values[i - 1]} followed by C${values[i]}`;
    }
  }
  return values.length === 0 ? "no counters" : null;
}

describe("reattach", () => {
  let host;
  before(async () => {
    host = await startHost({ model: "none" });
  });
  after(() => host.stop());

  test("RA-01 [M2 §10, §5.1, M2-C11] a killed driver leaves sessions running; a new controller resumes each with contiguous seq", async (t) => {
    const out = join(shortDir("kra"), "driver.json");
    const driver = spawn(NODE, [join(REPO, "conformance/pty/lib/subdriver.mjs"), host.endpoint, host.token, "10", out, "4"], { stdio: ["ignore", "ignore", "pipe"] });
    // A check that fails before the kill below must not leave a driver that holds this process open.
    t.after(() => driver.kill("SIGKILL"));
    let stderr = "";
    driver.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const read = () => readResult(out);
    for (let i = 0; i < 200; i += 1) {
      const state = read();
      if (state && state.state.length === 4 && state.state.every((s) => s.lastSeq >= 5)) {
        break;
      }
      assert.ok(i < 199, `sub-driver did not start: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    driver.kill("SIGKILL");
    await onceWithin(driver, "exit", 10_000, "fixture: the sub-driver dies on SIGKILL");
    const seen = read();
    assert.deepEqual(seen.audit, [], "the dead driver saw a clean stream");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const c = await host.connect({ epoch: 11 });
    const list = await c.request("session.list", {});
    for (const s of seen.state) {
      const row = list.sessions.find((r) => r.session_id === s.key.session_id);
      assert.equal(row?.state, "running", "M2-C11: sessions keep running after the driver dies");
      assert.ok(row.head_seq > s.lastSeq, "the host kept reading while no controller was attached");
      await c.subscribe(s.key, { from: s.lastSeq + 1 });
    }
    await c.until(() => seen.state.every((s) => c.stream(s.key).events.length >= 10), 5_000, "new controller receives each stream");
    for (const s of seen.state) {
      const resumed = c.stream(s.key);
      assert.equal(resumed.events[0].seq, s.lastSeq + 1, "M2-C11: one-session ordering continues unbroken");
      assert.equal(counterGap(s.text + resumed.text), null, "M2-C11: counter bytes continue without gap or repeat");
      await c.request("pty.terminate", { ...s.key, grace_ms: 0 });
      await killMarked(s.mark);
    }
    assertClean(null, c);
    await c.close();
  });

  test("RA-02 [M2 §5.1, §10] closing the controller never affects sessions; reads continue while detached", async () => {
    const a = await host.connect({ epoch: 20 });
    const kid = await spawnChild(a, "counter", [10]);
    await a.waitOutput(kid.key, "C3;");
    const lastSeq = kid.stream.lastSeq;
    await a.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const b = await host.connect({ epoch: 21 });
    const row = (await b.request("session.list", {})).sessions.find((s) => s.session_id === kid.key.session_id);
    assert.equal(row.state, "running");
    assert.ok(row.head_seq >= lastSeq + 10, `M2 §10: reads continued while detached (head ${row.head_seq}, was ${lastSeq})`);
    await b.subscribe(kid.key, { from: "oldest" });
    await b.until(() => b.stream(kid.key).lastSeq >= row.head_seq, 3_000, "retained events delivered");
    assert.equal(counterGap(b.stream(kid.key).text), null);
    await b.request("pty.terminate", { ...kid.key, grace_ms: 0 });
    assertClean(null, b);
    await b.close();
  });

  test("RA-03 [M2 §10 after adoption, §7.4 check 3] input_seq continues from last_input_seq; a retried frame is a duplicate", async () => {
    const a = await host.connect({ epoch: 30 });
    const kid = await spawnChild(a, "echo");
    await a.waitOutput(kid.key, "READY;");
    a.input(kid.key, 1, 1, "<1>");
    a.input(kid.key, 2, 1, "<2>");
    await a.waitOutput(kid.key, "<2>");
    await a.close();
    const b = await host.connect({ epoch: 31 });
    const row = (await b.request("session.list", {})).sessions.find((s) => s.session_id === kid.key.session_id);
    assert.equal(row.last_input_seq, 2);
    await b.request("lease.set", { ...kid.key, lease_gen: 2 });
    await b.subscribe(kid.key, { from: "latest" });
    b.input(kid.key, 2, 2, "<2>");
    b.input(kid.key, 3, 2, "<3>");
    await b.waitOutput(kid.key, "<3>");
    assert.ok(!b.stream(kid.key).text.includes("<2>"), "M2 §10: the retried frame was a duplicate and not written again");
    await b.request("pty.terminate", { ...kid.key, grace_ms: 0 });
    assertClean(null, b);
    await b.close();
  });
});
