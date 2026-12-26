// Kill-matrix harness self-tests (KAI-010 prep). Real kairosd processes, the
// STUB host, directly spawned: this proves the harness, not service survival.
// The no-drain row proves the harness can fail: a host that stops reading
// stalls the heartbeat past 1 s (SC2).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { IS_WINDOWS } from "../../lib/system.mjs";
import { EVENTS, WORKLOADS, resultRecord, runRow, startedProcesses, table } from "../../survival/kill-matrix.mjs";

const validate = await import(new URL("../../../benchmarks/result-schema/validate.mjs", import.meta.url).href);
const timing = { warmupMs: 800, settleMs: 1_500 };

// Every row reports its spawn-to-ready times, so a run shows the margin under the 30 s hang guard.
async function rowFor(t, options) {
  const row = await runRow(options);
  if (row.diagnostic) {
    t.diagnostic(JSON.stringify({ event: "coordinator.capture_receipt", ...row.diagnostic }));
  }
  if (row.metrics) {
    t.diagnostic(`ready-ms ${options.event} start=${row.metrics.startSpawnToReadyMs} restart=${row.metrics.restartSpawnToReadyMs ?? "-"}`);
  }
  return row;
}

function root(t) {
  const dir = mkdtempSync(join(tmpdir(), "km-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("R3 and R4: the matrix lists every event and workload", { timeout: 120_000 }, () => {
  assert.deepEqual(Object.keys(EVENTS), [
    "view-close", "ui-quit", "ui-kill", "ui-crash",
    "coordinator-stop", "coordinator-kill", "coordinator-restart",
    "host-kill", "sleep-wake", "logout", "reboot",
  ]);
  assert.deepEqual(Object.keys(WORKLOADS), ["idle-shell", "flood", "vim", "heartbeat", "codex"]);
});

test("UI kill and coordinator kill rows pass on a draining host, with PID, epoch, and heartbeat checks", { timeout: 120_000 }, async (t) => {
  const dir = root(t);
  for (const event of ["ui-kill", "coordinator-kill"]) {
    const row = await rowFor(t, { event, workload: "heartbeat", root: dir, ...timing });
    assert.equal(row.result, "PASS", JSON.stringify(row, null, 2));
    assert.equal(row.mode, "direct");
    assert.ok(row.metrics.maxGapMs <= 1_000);
    assert.equal(row.metrics.starts, 1);
    assert.ok(row.checks.some((c) => c.name.startsWith("agent PID unchanged")));
  }
});

test("a coordinator restart row checks the new coordinator reached ready at epoch + 1", { timeout: 120_000 }, async (t) => {
  const row = await rowFor(t, { event: "coordinator-restart", workload: "flood", root: root(t), ...timing });
  assert.equal(row.result, "PASS", JSON.stringify(row, null, 2));
  assert.equal(row.metrics.restartedEpoch, 2);
});

/** Process ids whose command line holds `dir`, on Windows. The question goes by the environment, so PowerShell itself does not match. */
function namingFolder(dir) {
  const ask = "Write-Output asked; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:KM_DIR) } | ForEach-Object { $_.ProcessId }";
  const answer = spawnSync("powershell", ["-NoProfile", "-Command", ask], { encoding: "utf8", env: { ...process.env, KM_DIR: dir }, windowsHide: true }).stdout ?? "";
  const [first, ...ids] = answer.trim().split(/\s+/);
  return first === "asked" ? ids : [];
}

// KAI-012 ci hang at a740a12: a coordinator that never reached ready was not tracked,
// so it outlived its row and held the test process open.
test("a restarted coordinator that never reaches ready is still stopped when the row ends", { timeout: 120_000 }, async (t) => {
  const dir = root(t);
  const before = startedProcesses().count;
  const row = await rowFor(t, { event: "coordinator-restart", workload: "flood", root: dir, ...timing, restartReadyDeadlineMs: 1 });
  assert.equal(row.result, "ERROR", JSON.stringify(row, null, 2));
  // Windows has no pgrep. There the harness's own list of everything it started, tracked or not, takes its place, and
  // PowerShell answers for what those programs started. Wine has none, so there the list alone has to do.
  const started = startedProcesses();
  assert.equal(started.count - before, 4, "the list holds this row's two coordinators, its host and its UI");
  const left = IS_WINDOWS ? [...started.running, ...namingFolder(dir)].join(" ")
    : spawnSync("/usr/bin/pgrep", ["-f", dir], { encoding: "utf8" }).stdout.trim();
  assert.equal(left, "", `processes still running under ${dir}: ${left}`);
});

test("hazard: a host that stops reading fails the row, so the harness can fail", { timeout: 120_000 }, async (t) => {
  const row = await rowFor(t, { event: "ui-kill", workload: "heartbeat", hostKind: "stub-no-drain", root: root(t), ...timing });
  assert.equal(row.result, "FAIL");
  assert.ok(row.metrics.maxGapMs > 1_000, `gap ${row.metrics.maxGapMs} ms`);
  assert.match(row.observed, /heartbeat gap/);
});

test("a host kill ends the agent honestly, starts nothing again, and leaves the coordinator up", { timeout: 120_000 }, async (t) => {
  const row = await rowFor(t, { event: "host-kill", workload: "heartbeat", root: root(t), ...timing });
  assert.equal(row.result, "PASS", JSON.stringify(row, null, 2));
  assert.equal(row.metrics.starts, 1);
  assert.equal(row.metrics.hostAlive, false);
});

test("rows that need a human or the real host say so instead of passing", { timeout: 120_000 }, async (t) => {
  const dir = root(t);
  const human = await rowFor(t, { event: "reboot", workload: "heartbeat", root: dir });
  assert.equal(human.result, "HUMAN");
  const host = await rowFor(t, { event: "ui-kill", workload: "vim", root: dir });
  assert.equal(host.result, "NEEDS-HOST");
  assert.match(table([human, host]), /\| reboot \| heartbeat \| direct\/stub \| HUMAN \|/);
});

test("R9: the run produces a valid KAI-004 result.v1 record labeled as harness evidence only", { timeout: 120_000 }, async () => {
  const rows = [
    { event: "ui-kill", workload: "heartbeat", result: "PASS", metrics: { maxGapMs: 103 } },
    { event: "reboot", workload: "heartbeat", result: "HUMAN" },
  ];
  const record = await resultRecord(rows, { hostKind: "stub" });
  const { valid, errors } = validate.validateResult(record);
  assert.ok(valid, errors.join("\n"));
  assert.equal(record.suite, "service-survival");
  assert.match(record.labels.evidence, /not service evidence/);
  assert.deepEqual(record.measurements[0].samples, [103]);
});
