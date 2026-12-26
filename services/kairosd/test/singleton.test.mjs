// KAI-010 SC7 and M1-C5: a second kairosd exits 20 within 1 s, and a stale
// lock clears within 5 s of a crash. Real processes, real sockets.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { client, socketPath, startKairosd, startReady, tempSupport } from "./helpers.mjs";

test("SC7: a second kairosd exits 20 within 1 s and the first keeps serving", async (t) => {
  const support = tempSupport(t);
  const first = await startReady(t, support);
  const second = startKairosd(t, support);
  const result = await second.exit;
  assert.equal(result.code, 20, second.stderr());
  // Spawn-to-exit includes Node startup; the criterion is 1 s.
  assert.ok(result.ms < 1_000, `second instance took ${result.ms.toFixed(0)} ms to exit`);
  // Closing the loser's descriptor must not drop the holder's lock.
  const third = startKairosd(t, support);
  assert.equal((await third.exit).code, 20);
  const { client: c, hello } = await client.waitForReady(socketPath(support), first.token);
  assert.equal(hello.body.daemon_epoch, 1);
  c.close();
});

test("SC7: after SIGKILL the stale lock and socket clear and a new kairosd is ready within 5 s", async (t) => {
  const support = tempSupport(t);
  const first = await startReady(t, support);
  first.child.kill("SIGKILL");
  const killedAt = performance.now();
  await first.exit;
  // On Windows it listens on a named pipe, which ends with its process: nothing stays behind there.
  if (!IS_WINDOWS) assert.ok(existsSync(socketPath(support)), "a crash leaves the socket file behind, so the restart must clear it");
  const next = startKairosd(t, support);
  const { client: c, hello } = await client.waitForReady(socketPath(support), first.token, { deadlineMs: 5_000 });
  const elapsed = performance.now() - killedAt;
  assert.ok(elapsed < 5_000, `ready ${elapsed.toFixed(0)} ms after the crash`);
  assert.equal(hello.body.daemon_epoch, 2, "the controller epoch advances on every start");
  assert.equal(readFileSync(join(support, "run", "coordinator.epoch"), "utf8"), "2");
  c.close();
  next.child.kill("SIGTERM");
  assert.equal((await next.exit).code, IS_WINDOWS ? null : 0); // Windows has no SIGTERM: it ends the process at once, with no exit code of its own.
});

test("M1 section 5.2: SIGTERM stops cleanly with exit 0, removes the socket, and leaves a clean-stop marker", { skip: IS_WINDOWS && "Windows has no SIGTERM: the process ends at once, as after a crash, and the tests beside this one start after a crash" }, async (t) => {
  const support = tempSupport(t);
  const proc = await startReady(t, support);
  proc.child.kill("SIGTERM");
  assert.equal((await proc.exit).code, 0, proc.stderr());
  assert.equal(existsSync(socketPath(support)), false);
  assert.ok(existsSync(join(support, "run", "kairosd.clean-stop")));
});

test("M1-C18 logic: the fifth unclean restart within 10 minutes exits 0 and records the fault", async (t) => {
  const support = tempSupport(t);
  const first = await startReady(t, support);
  first.child.kill("SIGKILL");
  await first.exit;
  for (let crash = 1; crash <= 4; crash += 1) {
    const proc = await startReady(t, support);
    const trace = proc.trace();
    assert.ok(trace.some((e) => e.event === "crash_loop.unclean_start" && e.count === crash), `crash ${crash}: ${proc.stderr()}`);
    proc.child.kill("SIGKILL");
    await proc.exit;
  }
  const fifth = startKairosd(t, support);
  const result = await fifth.exit;
  assert.equal(result.code, 0, "a clean exit stops launchd relaunching under KeepAlive SuccessfulExit=false");
  assert.ok(fifth.trace().some((e) => e.event === "crash_loop.fault" && e.count === 5));
  const fault = JSON.parse(readFileSync(join(support, "run", "kairosd.fault"), "utf8"));
  assert.equal(fault.reason, "crash_loop");
  assert.equal(readFileSync(join(support, "run", "coordinator.epoch"), "utf8"), "5", "a faulted start does not raise the epoch");
});
