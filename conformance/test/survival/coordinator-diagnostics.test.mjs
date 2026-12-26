import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { COORDINATOR_DIAGNOSTIC_LIMITS as LIMITS, createCoordinatorDiagnostics,
  finalizeCoordinatorDiagnostics } from "../../survival/coordinator-diagnostics.mjs";

async function directory(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), "km-diag-")));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function child() {
  const handle = Object.assign(new EventEmitter(), {
    pid: 1234, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  return handle;
}

test("coordinator diagnostic remains disabled without an explicit directory", () => {
  assert.equal(createCoordinatorDiagnostics({ directory: "" }), null);
});

test("coordinator diagnostic retains final startup error through owned stdio close and scrubs secrets", async (t) => {
  const capture = createCoordinatorDiagnostics({ directory: await directory(t), event: "coordinator-kill", workload: "heartbeat" });
  const proc = child();
  capture.attach(proc);
  proc.emit("exit", 70, null);
  const finished = capture.finish({ rowResult: "ERROR" });
  proc.stderr.emit("data", Buffer.from(JSON.stringify({ event: "startup.failed", exit: 70,
    message: "Cannot find package '@kairos/providers' token=short-secret at /private/tmp/owned/file and C:\\Users\\Some Body\\AppData\\Local\\owned.mjs or \\\\server\\share\\x", env: "never-retain-this", token: "never-retain-token" }) + "\n"));
  proc.stdout.emit("end"); proc.stderr.emit("end"); proc.emit("close");
  const receipt = await finished;
  assert.equal(receipt.status, "COMPLETE", JSON.stringify(receipt));
  const text = await readFile(receipt.file, "utf8");
  assert.match(text, /startup.failed/);
  assert.match(text, /@kairos\/providers/);
  assert.doesNotMatch(text, /short-secret|never-retain|\/private\/tmp/);
  assert.doesNotMatch(text, /Some|Body|AppData|owned|server|share/, "a Windows path is removed as well");
  assert.equal(JSON.parse(text).children[0].stdio_closed, true);
});

test("coordinator diagnostic aggregates ordinary refused readiness polling without losing counts", async (t) => {
  const capture = createCoordinatorDiagnostics({ directory: await directory(t), event: "coordinator-kill", workload: "heartbeat" });
  for (let attempt = 1; attempt <= 1200; attempt += 1) {
    capture.readyAttempt({ phase: "ready.error", pid: 1234, attempt, code: "ECONNREFUSED" });
  }
  const receipt = await capture.finish({ rowResult: "ERROR" });
  assert.equal(receipt.status, "COMPLETE", JSON.stringify(receipt));
  const saved = JSON.parse(await readFile(receipt.file, "utf8"));
  assert.equal(saved.readiness[0].count, 1200);
  assert.equal(saved.records.length, LIMITS.readinessExamplesPerKind);
  assert.equal(receipt.omitted_records, 0);
});

test("coordinator diagnostic classifies Node startup errors but never retains unknown non-JSON content", async (t) => {
  for (const unknown of [false, true]) {
    const capture = createCoordinatorDiagnostics({ directory: await directory(t), event: "coordinator-kill", workload: "heartbeat" });
    const proc = child(); capture.attach(proc);
    proc.stderr.emit("data", Buffer.from("Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@kairos/providers' token=short-secret at /private/tmp/owned/file\n"));
    proc.stderr.emit("data", Buffer.from("ERR_INVALID_MODULE_SPECIFIER: package '@kairos/providers' is invalid\n"));
    if (unknown) proc.stderr.emit("data", Buffer.from("do-not-retain-this-arbitrary-line token=another-secret\n"));
    proc.emit("exit", 70, null); proc.stdout.emit("end"); proc.stderr.emit("end"); proc.emit("close");
    const receipt = await capture.finish({ rowResult: "ERROR" });
    assert.equal(receipt.status, unknown ? "INCOMPLETE" : "COMPLETE", JSON.stringify(receipt));
    assert.equal(receipt.unparsed_lines, unknown ? 1 : 0);
    const text = await readFile(receipt.file, "utf8");
    assert.match(text, /ERR_MODULE_NOT_FOUND/);
    assert.match(text, /ERR_INVALID_MODULE_SPECIFIER/);
    assert.match(text, /@kairos\/providers/);
    assert.doesNotMatch(text, /short-secret|another-secret|do-not-retain|\/private\/tmp/);
    if (unknown) assert.ok(receipt.errors.includes("unparsed_output"));
  }
});

test("coordinator diagnostic marks oversized output incomplete while preserving cleanup", async (t) => {
  const capture = createCoordinatorDiagnostics({ directory: await directory(t), event: "coordinator-kill", workload: "heartbeat" });
  const proc = child(); capture.attach(proc);
  proc.stderr.emit("data", Buffer.alloc(LIMITS.inputBytesPerRow + 10, 65));
  const row = { result: "PASS", observed: "as expected" };
  let cleaned = false;
  await finalizeCoordinatorDiagnostics(capture, async () => {
    cleaned = true;
    proc.emit("exit", 0, null); proc.stdout.emit("end"); proc.stderr.emit("end"); proc.emit("close");
  }, row);
  assert.equal(cleaned, true);
  assert.equal(row.result, "ERROR");
  assert.equal(row.diagnostic.status, "INCOMPLETE");
  assert.equal(row.diagnostic.input_bytes, LIMITS.inputBytesPerRow);
  assert.equal(row.diagnostic.discarded_bytes, 10);
  assert.ok(row.diagnostic.errors.includes("input_byte_limit"));
  assert.ok(row.diagnostic.errors.includes("line_byte_limit"));
});

test("coordinator diagnostic finalizes after cleanup failure without hiding the original exception", async (t) => {
  const capture = createCoordinatorDiagnostics({ directory: await directory(t), event: "coordinator-kill", workload: "heartbeat" });
  const row = { result: "ERROR", observed: "startup failed" };
  const failure = new Error("original cleanup failed");
  await assert.rejects(finalizeCoordinatorDiagnostics(capture, async () => { throw failure; }, row), (error) => error === failure);
  assert.equal(row.diagnostic.status, "INCOMPLETE");
  assert.ok(row.diagnostic.errors.includes("cleanup_failed"));
  assert.ok(row.diagnostic.file);
  assert.ok(JSON.parse(await readFile(row.diagnostic.file, "utf8")).capture.errors.includes("cleanup_failed"));
});

test("coordinator diagnostic reports IO failure without suppressing cleanup", async (t) => {
  const path = await directory(t);
  const capture = createCoordinatorDiagnostics({ directory: join(path, "missing"), event: "coordinator-kill", workload: "heartbeat" });
  const row = { result: "PASS", observed: "as expected" };
  let cleaned = false;
  await finalizeCoordinatorDiagnostics(capture, async () => { cleaned = true; }, row);
  assert.equal(cleaned, true);
  assert.equal(row.result, "ERROR");
  assert.equal(row.diagnostic.status, "INCOMPLETE");
  assert.ok(row.diagnostic.errors.includes("ENOENT"));
});

test("coordinator diagnostic marks exhausted record budget incomplete with an exact omission count", async (t) => {
  const capture = createCoordinatorDiagnostics({ directory: await directory(t), event: "coordinator-kill", workload: "heartbeat" });
  for (let index = 0; index <= LIMITS.recordsPerRow; index += 1) capture.phase("test.phase", { attempt: index });
  const receipt = await capture.finish({ rowResult: "ERROR" });
  assert.equal(receipt.status, "INCOMPLETE");
  assert.equal(receipt.records, LIMITS.recordsPerRow);
  assert.equal(receipt.omitted_records, 1);
  assert.ok(receipt.errors.includes("record_limit"));
  const saved = await readFile(receipt.file);
  assert.ok(saved.length <= LIMITS.fileBytes);
});

test("coordinator diagnostic never treats child exit and close alone as drained output", async (t) => {
  const capture = createCoordinatorDiagnostics({ directory: await directory(t), event: "coordinator-kill", workload: "heartbeat" });
  const proc = child(); capture.attach(proc); proc.emit("exit", 70, null); proc.emit("close");
  const receipt = await capture.finish({ rowResult: "ERROR" });
  assert.equal(receipt.status, "INCOMPLETE");
  assert.ok(receipt.errors.includes("child_stdio_end_unobserved"));
});

test("coordinator diagnostic bounds an owned child with missing stdio close", async (t) => {
  const capture = createCoordinatorDiagnostics({ directory: await directory(t), event: "coordinator-kill", workload: "heartbeat" });
  const proc = child(); capture.attach(proc); proc.emit("exit", 70, null);
  const receipt = await capture.finish({ rowResult: "ERROR" });
  assert.equal(receipt.status, "INCOMPLETE");
  assert.ok(receipt.errors.includes("EDIAGNOSTICDEADLINE"));
  assert.equal(receipt.file, null);
});
