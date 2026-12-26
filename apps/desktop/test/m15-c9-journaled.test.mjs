// M15-C9: journaled commands never double. Relaunch picks its endpoint per
// M8 section 6.3 (generic: session.resume reruns the recorded argv; others:
// session.create with agent_id and a required binary). Resumes and Relaunches
// held open past 30 s keep one command_id and make one runtime; an operation in
// review stops retrying and shows "Needs a human" (M15 section 6.5).
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { relaunchPlan, relaunchRuntime } from "../dist/renderer/launch-options.js";
import { CommandError, runCommand } from "../dist/renderer/commands.js";

const RUNTIME = { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", runtime_epoch: 2 };
const DIMS = { cols: 100, rows: 30 };
// An absolute path of this system: with a drive letter on Windows, unchanged elsewhere.
const BINARY = resolve("/abs/bin/x");

test("generic Relaunch goes through session.resume with only the session_id (kairosd reruns the recorded argv)", () => {
  const plan = relaunchPlan({ provider: "generic", taskId: "t1", agentId: "a1", runtime: RUNTIME, field: "" });
  assert.equal(plan.ok, true);
  assert.equal(plan.type, "session.resume");
  assert.deepEqual(plan.body("c1", DIMS), { command_id: "c1", session_id: RUNTIME.session_id });
});

test("codex and kimi Relaunch go through session.create with agent_id; blank runs the installed CLI, a typed binary must be absolute", () => {
  for (const provider of ["codex", "kimi"]) {
    const plan = relaunchPlan({ provider, taskId: "t1", agentId: "a1", runtime: RUNTIME, field: ` ${BINARY} ` });
    assert.equal(plan.type, "session.create", provider);
    assert.deepEqual(plan.body("c1", DIMS), { command_id: "c1", task_id: "t1", agent_id: "a1", provider, provider_options: { binary: BINARY, argv: [] }, ...DIMS });
    assert.deepEqual(relaunchPlan({ provider, taskId: "t1", agentId: "a1", runtime: RUNTIME, field: "" }).body("c1", DIMS).provider_options, { argv: [] }, "KAI-099: kairosd resolves the installed CLI");
    assert.deepEqual(relaunchPlan({ provider, taskId: "t1", agentId: "a1", runtime: RUNTIME, field: "", flags: ["-m", "m1"] }).body("c1", DIMS).provider_options, { argv: ["-m", "m1"] }, "Relaunch keeps the remembered model");
    assert.equal(relaunchPlan({ provider, taskId: "t1", agentId: "a1", runtime: RUNTIME, field: "x" }).ok, false, "a bare name is never sent");
  }
});

test("a generic agent whose launch failed before its spawn (no runtime) relaunches with a command", () => {
  const plan = relaunchPlan({ provider: "generic", taskId: "t1", agentId: "a1", runtime: null, field: "/bin/zsh -f" });
  assert.equal(plan.type, "session.create");
  assert.deepEqual(plan.body("c1", DIMS).provider_options, { argv: ["/bin/zsh", "-f"] });
  assert.equal(relaunchPlan({ provider: "generic", taskId: "t1", agentId: "a1", runtime: null, field: "" }).ok, false);
});

/**
 * A fake kairosd ledger keyed by command_id, as M4 section 7.3 rule 5 requires:
 * the first request opens one operation (one new runtime); every request with
 * that command_id answers E_IN_PROGRESS until the operation has run holdMs of
 * virtual time, then answers its receipt. A second command_id would open a second
 * operation, so the runtime count shows any duplicate.
 */
function fakeKairosd({ holdMs, review = false }) {
  const clock = { now: 0 };
  const ops = new Map();
  const calls = [];
  const call = async (type, body) => {
    calls.push({ type, command_id: body.command_id });
    let op = ops.get(body.command_id);
    if (op === undefined) { op = { opened: clock.now }; ops.set(body.command_id, op); }
    if (review && clock.now - op.opened >= 2_000) throw new CommandError("E_IN_PROGRESS", "needs a human", false, { phase: "review" });
    if (clock.now - op.opened <= holdMs) throw new CommandError("E_IN_PROGRESS", "still running; retry with the same command_id", true, {});
    return { ...RUNTIME, runtime_epoch: RUNTIME.runtime_epoch + 1, receipt: { command_id: body.command_id, replayed: calls.length > 1 } };
  };
  const sleep = async (ms) => { clock.now += ms; };
  return { call, sleep, ops, calls, clock };
}

async function runHeld(plan, kairosd) {
  const phases = [];
  let id = 0;
  const outcome = await runCommand({
    type: plan.type,
    progressLabel: "Relaunching…",
    call: kairosd.call,
    body: (commandId) => plan.body(commandId, DIMS),
    onPhase: (p) => phases.push(p.phase),
    sleep: kairosd.sleep,
    mintId: () => `cmd-${++id}`,
  });
  return { outcome, phases, minted: id };
}

test("M15-C9: 20 Resumes and 20 Relaunches held past 30 s each make exactly one runtime with one command_id, disabled throughout", async () => {
  const plans = [
    ...Array.from({ length: 20 }, () => ({ type: "session.resume", body: (c) => ({ command_id: c, session_id: RUNTIME.session_id }) })),
    ...Array.from({ length: 10 }, () => relaunchPlan({ provider: "generic", taskId: "t1", agentId: "a1", runtime: RUNTIME, field: "" })),
    ...Array.from({ length: 10 }, () => relaunchPlan({ provider: "codex", taskId: "t1", agentId: "a1", runtime: RUNTIME, field: BINARY })),
  ];
  for (const plan of plans) {
    const kairosd = fakeKairosd({ holdMs: 31_000 });
    const { outcome, phases, minted } = await runHeld(plan, kairosd);
    assert.equal(outcome.phase, "done");
    assert.ok(kairosd.clock.now > 30_000, "held open past 30 s");
    assert.equal(minted, 1, "one command_id per click");
    assert.equal(kairosd.ops.size, 1, "exactly one operation, so one new runtime");
    assert.ok(kairosd.calls.length > 30 && kairosd.calls.every((c) => c.command_id === "cmd-1"), "every retry carries the original command_id");
    assert.deepEqual(phases, ["running", "done"], "the button stays disabled until the terminal outcome");
  }
});

test("M15-C9: 10 operations forced into review stop retrying at the first review response and show Needs a human", async () => {
  for (let i = 0; i < 10; i += 1) {
    const kairosd = fakeKairosd({ holdMs: 60_000, review: true });
    const plan = relaunchPlan({ provider: "generic", taskId: "t1", agentId: "a1", runtime: RUNTIME, field: "" });
    const { outcome, phases } = await runHeld(plan, kairosd);
    assert.equal(outcome.phase, "review");
    // Two in-progress answers, then review at 2 s of virtual time; runCommand returned there, so 0 retries after it.
    assert.equal(kairosd.calls.length, 3);
    assert.ok(kairosd.calls.every((c) => c.command_id === "cmd-1"));
    assert.deepEqual(phases, ["running", "review"]);
  }
});

test("a generic Relaunch resumes the agent's runtime, or the session its status names once runtime is cleared", () => {
  const status_runtime = { session_id: "s-old", runtime_epoch: 2, runtime_id: "r1" };
  assert.deepEqual(relaunchRuntime({ runtime: RUNTIME, status_runtime }, null), { runtime: RUNTIME, key: `${RUNTIME.session_id}/2` });
  assert.deepEqual(relaunchRuntime({ runtime: null, status_runtime }, null), { runtime: { session_id: "s-old", runtime_epoch: 2 }, key: "s-old/2" });
  assert.deepEqual(relaunchRuntime({ runtime: null, status_runtime: null }, null), { runtime: null, key: null });
  // After kairosd refused to resume that session, the pane falls back to session.create with the command field.
  assert.deepEqual(relaunchRuntime({ runtime: null, status_runtime }, "s-old/2"), { runtime: null, key: "s-old/2" });
  const viaStatus = relaunchPlan({ provider: "generic", taskId: "t1", agentId: "a1", runtime: relaunchRuntime({ runtime: null, status_runtime }, null).runtime, field: "" });
  assert.equal(viaStatus.type, "session.resume");
  assert.deepEqual(viaStatus.body("c1", DIMS), { command_id: "c1", session_id: "s-old" });
});
