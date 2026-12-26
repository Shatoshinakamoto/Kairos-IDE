// Narrow CLI presentation regressions. The actual CLI subprocess talks to the existing
// strict scripted KSP daemon; no native host/model or accepted lifecycle suite is rerun.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT } from "@kairos/cli";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { startFake } from "./fake-kairosd.mjs";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));
// Adapt the reviewed first-birth/per-signal ownership pattern to direct child handles.
// Lookup calls are bounded; 25s containment reserves independent TERM/KILL/reap/audit stages.
const LOOKUP_MS = 1_000;
const GRACE_MS = 3_000;
const CLEANUP_MS = 25_000;
function lookup(file, args, end) {
  const remaining = Math.floor(end - performance.now());
  if (remaining <= 0) throw new Error("CLI cleanup lookup budget exhausted");
  const result = spawnSync(file, args, { encoding: "utf8", timeout: Math.min(LOOKUP_MS, remaining), killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
  if (result.error || result.signal) throw result.error ?? new Error(`CLI cleanup lookup terminated by ${result.signal}`);
  return result;
}
function processBirth(pid, end) {
  const result = lookup("/bin/ps", ["-p", String(pid), "-o", "pid=,ppid=,lstart="], end);
  if (result.status === 1 && result.stdout.trim() === "" && result.stderr.trim() === "") return null;
  if (result.status !== 0) throw new Error("CLI birth lookup failed");
  const fields = result.stdout.trim().split(/\s+/);
  if (fields.length !== 7 || Number(fields[0]) !== pid) throw new Error("malformed CLI birth identity");
  return Object.freeze({ pid, parent: Number(fields[1]), started: fields.slice(2).join(" ") });
}
function birthState(proc, end) {
  if (!proc.child.pid) return { state: "not-spawned", original_absent: true };
  // Windows has no ps, and needs none here: Node holds a handle to its child, so the number cannot go to another
  // program while we hold it, and child.kill ends exactly the process behind that handle.
  if (IS_WINDOWS) return proc.settled ? { state: "absent", original_absent: true } : { state: "matching-birth", original_absent: false };
  if (!proc.firstBirth) throw new Error(`CLI first birth not captured: ${proc.captureError}`);
  const current = processBirth(proc.firstBirth.pid, end);
  if (current === null) return { state: "absent", original_absent: true };
  if (current.started !== proc.firstBirth.started) return { state: "pid-reused", original_absent: true, replacement_birth: current };
  if (current.parent !== proc.firstBirth.parent) throw new Error("CLI matching birth has unexpected parent");
  return { state: "matching-birth", original_absent: false };
}
function signalChild(proc, signal, end, signals) {
  if (proc.settled || birthState(proc, end).original_absent) return;
  if (IS_WINDOWS) { signals.push({ ...proc.firstBirth, signal, sent: proc.child.kill(signal) }); return; } // through the handle, see birthState
  const executable = lookup("lsof", ["-a", "-p", String(proc.firstBirth.pid), "-d", "txt", "-Fn"], end);
  const args = lookup("/bin/ps", ["-p", String(proc.firstBirth.pid), "-o", "args="], end);
  // A normal exit during these inspections needs no signal and is not a new ownership claim.
  if (birthState(proc, end).original_absent) return;
  assert.equal(executable.status, 0, "CLI executable lookup failed");
  assert.ok(executable.stdout.split("\n").includes(`n${proc.executable}`), "CLI executable identity changed");
  assert.equal(args.status, 0, "CLI args lookup failed");
  const words = args.stdout.trim().split(/\s+/);
  assert.ok(words.includes(MAIN) && words[words.indexOf("--support") + 1] === proc.support, "CLI fixture identity changed");
  // This is the final OS lookup immediately before signaling, never a stale earlier snapshot.
  if (proc.settled || birthState(proc, end).original_absent) return;
  const sent = proc.child.kill(signal);
  signals.push({ ...proc.firstBirth, signal, sent });
}
async function waitHandles(children, end) {
  while (children.some((proc) => !proc.settled) && performance.now() < end) {
    await sleep(Math.min(20, Math.max(1, end - performance.now())));
  }
  return children.every((proc) => proc.settled);
}

function subprocessCli(t) {
  const children = [];
  const executable = realpathSync(process.execPath);
  // Register before startFake's cleanup; no lookup failure skips later children/stages.
  t.after(async () => {
    const started = performance.now(), deadline = started + CLEANUP_MS;
    const errors = [], signals = [], final = [];
    const record = (stage, error, proc) => errors.push({ stage, pid: proc?.child.pid ?? null, error: String(error.message ?? error) });
    const signalStage = (signal, end) => {
      for (const proc of children) {
        try { signalChild(proc, signal, end, signals); } catch (error) { record(signal, error, proc); }
      }
    };
    try { signalStage("SIGTERM", started + 7_000); } catch (error) { record("TERM stage", error); }
    try { await waitHandles(children, Math.min(performance.now() + GRACE_MS, started + 10_000)); } catch (error) { record("TERM grace", error); }
    try { signalStage("SIGKILL", deadline - 8_000); } catch (error) { record("KILL stage", error); }
    try { await waitHandles(children, Math.min(performance.now() + GRACE_MS, deadline - 5_000)); } catch (error) { record("KILL grace", error); }
    // No unbounded await of proc.done, including after lookup, signal or spawn failures.
    try {
      if (!await waitHandles(children, deadline - 4_000)) record("bounded reap", new Error("CLI close promise did not settle"));
    } catch (error) { record("bounded reap", error); }
    for (const proc of children) {
      try { final.push({ first_birth: proc.firstBirth, child_handle_settled: proc.settled, ...birthState(proc, deadline) }); }
      catch (error) { record("final birth audit", error, proc); final.push({ first_birth: proc.firstBirth, original_absent: null, state: "unverified" }); }
    }
    const absent = final.length === children.length && final.every((row) => row.original_absent === true);
    t.diagnostic(JSON.stringify({ cli_births: children.map((proc) => proc.firstBirth), final_birth_audit: final, cleanup_signals: signals, cleanup_errors: errors,
      cli_original_births_absent: absent, cleanup_complete: absent && errors.length === 0, cleanup_elapsed_ms: performance.now() - started,
      backend: "existing strict scripted KSP daemon; no native host" }));
    assert.equal(errors.length, 0, JSON.stringify(errors));
    assert.equal(absent, true, "CLI original births must be absent; PID replacements are never signaled");
  });
  return async (support, args) => {
    const at = args.indexOf("--");
    const flags = ["--support", support];
    const argv = at < 0 ? [...args, ...flags] : [...args.slice(0, at), ...flags, ...args.slice(at)];
    const child = spawn(process.execPath, [MAIN, ...argv], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    const done = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code) => resolve({ code, out, err })); });
    const proc = { child, done, support, executable, settled: false, captureError: null };
    children.push(proc); // Track the handle even if the first lookup fails.
    void done.then(() => { proc.settled = true; }, () => { proc.settled = true; });
    let first = null;
    try {
      if (child.pid) {
        first = IS_WINDOWS ? Object.freeze({ pid: child.pid, parent: process.pid, started: "held by its handle" }) : processBirth(child.pid, performance.now() + LOOKUP_MS);
        assert.ok(first && first.parent === process.pid, "first birth must belong to this unreaped child handle");
      }
    } catch (error) { proc.captureError = String(error.message ?? error); first = null; }
    Object.defineProperty(proc, "firstBirth", { value: first, enumerable: true, writable: false, configurable: false });
    const result = await done;
    assert.ok(proc.firstBirth, `CLI birth capture failed: ${proc.captureError}`);
    return result;
  };
}

const create = (task, extra = []) => ["session", "create", "--task", task, "--agent", "text-regression", "--cwd", "/tmp", ...extra, "--", "/bin/cat"];
const entryBytes = (support, id) => readFileSync(join(support, "cli", "commands", `${id}.json`));

test("CLI conflict text references the original receipt ID; changed body and type each send once and preserve the original journal/effects", { timeout: 60_000 }, async (t) => {
  const command = subprocessCli(t);
  const fake = await startFake(t, { servesReceipts: true });
  const original = await command(fake.support, create("conflict-text", ["--json"]));
  assert.equal(original.code, EXIT.ok, original.err);
  const result = JSON.parse(original.out);
  const id = result.command_id;
  const bytes = entryBytes(fake.support, id);
  const storedReceipt = structuredClone(fake.receipts.get(id));
  const sessions = structuredClone(fake.sessions);
  const probes = [
    { type: "session.create", args: ["session", "create", "--task", "conflict-text", "--agent", "text-regression", "--cwd", "/tmp", "--command-id", id, "--", "/bin/sh"] },
    { type: "session.terminate", args: ["session", "terminate", result.response.body.session_id, "--epoch", "1", "--command-id", id] },
  ];
  for (const probe of probes) {
    const before = fake.requests.length;
    const refused = await command(fake.support, probe.args);
    assert.equal(refused.code, EXIT.refused, refused.err);
    assert.equal(refused.out, "");
    assert.match(refused.err, /E_IDEMPOTENCY_CONFLICT/);
    // Only the identifier names the original receipt. The conflicting request's type/hash
    // are deliberately not treated as independently fetched original receipt metadata.
    assert.ok(refused.err.includes(`\nreceipt\n  command_id  ${id}\n`), "conflict must name the original receipt identifier");
    assert.match(refused.err, /^  attempts    1$/m);
    assert.deepEqual(fake.requests.slice(before), [{ type: probe.type, command_id: id }], "one send, no implicit conflict retry");
    assert.deepEqual(entryBytes(fake.support, id), bytes, "original journal bytes remain unchanged");
    assert.deepEqual(fake.receipts.get(id), storedReceipt, "original authoritative receipt remains unchanged");
    assert.deepEqual(fake.sessions, sessions);
    assert.equal(fake.totalSpawns(), 1);
    assert.equal(fake.effects.terminations.size, 0);
  }
});

test("actual CLI failed-session text includes a nonblank identified failed row and the remediation verbatim", { timeout: 60_000 }, async (t) => {
  const command = subprocessCli(t);
  const fake = await startFake(t);
  const remediation = "Restore /fixture/repository; keep the assigned path. Then retry with a new command ID.";
  const failed = fake.seed({ state: "failed", task_id: "failed-text", remediation });
  const text = await command(fake.support, ["session", "list", "--state", "failed"]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.equal(text.err, "");
  const lines = text.out.trimEnd().split("\n");
  assert.equal(lines.length, 3, "header, visible failed row, and remediation line");
  assert.ok(lines[1].startsWith(`${failed.session_id}  `), "failed row identifies its session");
  assert.ok(lines[1].trim().length > 0);
  assert.ok(lines[1].endsWith("failed · kairosd · age unknown"), "failed state must be visible");
  assert.equal(lines[2], `    remediation: ${remediation}`, "preserve the entire remediation verbatim");
  assert.equal(fake.totalSpawns(), 0);
  assert.equal(fake.effects.terminations.size, 0);
});

test("default CLI text labels the original receipt as replayed and exits zero without another effect", { timeout: 60_000 }, async (t) => {
  const command = subprocessCli(t);
  const fake = await startFake(t, { servesReceipts: true });
  const original = await command(fake.support, create("replay-text", ["--json"]));
  assert.equal(original.code, EXIT.ok, original.err);
  const result = JSON.parse(original.out);
  const before = fake.requests.length;
  const text = await command(fake.support, ["retry", result.command_id]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.equal(text.err, "");
  assert.ok(text.out.includes(`\nreceipt\n  command_id  ${result.command_id}\n`));
  assert.ok(text.out.includes(`  input_hash  ${result.input_hash}\n`));
  assert.ok(text.out.includes("  replayed    yes: kairosd returned the stored outcome; nothing ran again\n"));
  assert.deepEqual(fake.requests.slice(before), [{ type: "session.create", command_id: result.command_id }]);
  assert.equal(fake.totalSpawns(), 1);
  assert.equal(fake.effects.spawns.get(result.command_id), 1);
  assert.equal(fake.sessions.length, 1);
});
