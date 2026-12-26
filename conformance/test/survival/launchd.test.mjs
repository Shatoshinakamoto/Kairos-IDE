// Survival rows under real per-user launchd jobs (KAI-010 R2). kairosd and the
// Rust host run as test-label LaunchAgents (conformance/survival/launchd.mjs).
// The launchd rows need KAIROS_PTY_BIN (a kairos-pty binary) and macOS; the
// plist and label checks run everywhere.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KM_LABEL_PREFIX, NAIVE_LABEL_PREFIX, bootoutKillMatrixUnits, resultRecord, runCrashLoopRow, runRow, runSc10Pair, runSc4Row } from "../../survival/kill-matrix.mjs";
import { ServicePair, TEST_LABEL_ROOT, parseSleeps, plist, testUnits } from "../../survival/launchd.mjs";

const HOST_BIN = process.env.KAIROS_PTY_BIN;
const skip = process.platform !== "darwin" ? "launchd is macOS only" : HOST_BIN ? false : "needs a PTY host binary in KAIROS_PTY_BIN";
const timing = { warmupMs: 800, settleMs: 1_500 };
const validate = await import(new URL("../../../benchmarks/result-schema/validate.mjs", import.meta.url).href);

test("M13 section 6.1: the test plists carry kairosd's KeepAlive and the host's never-restart, and lint", () => {
  const kairosd = plist({ label: `${TEST_LABEL_ROOT}x.kairosd`, args: ["/n", "/m.js"], env: { KAIROS_PTY_LAUNCHD_LABEL: "h" }, runAtLoad: true, keepAlive: true, throttle: 5, stderr: "/e" });
  const host = plist({ label: `${TEST_LABEL_ROOT}x.kairos-pty`, args: ["/h"], runAtLoad: false, keepAlive: false, stderr: "/e" });
  assert.match(kairosd, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(kairosd, /<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);
  assert.match(kairosd, /<key>KAIROS_PTY_LAUNCHD_LABEL<\/key>\s*<string>h<\/string>/);
  assert.match(host, /<key>RunAtLoad<\/key>\s*<false\/>\s*<key>KeepAlive<\/key>\s*<false\/>/);
  if (process.platform === "darwin") {
    const dir = mkdtempSync(join(tmpdir(), "plist-"));
    try {
      for (const text of [kairosd, host]) {
        writeFileSync(join(dir, "p.plist"), text);
        assert.equal(spawnSync("plutil", ["-lint", join(dir, "p.plist")]).status, 0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("only test labels are ever installed or swept", () => {
  assert.throws(() => testUnits("io.github.shatoshinakamoto.kairos-fork"), /non-test label prefix/);
  assert.throws(() => new ServicePair({ root: "/tmp/x", prefix: "io.github.shatoshinakamoto.kairos-fork", tag: "t", hostBin: "/h", kairosdMain: "/m" }), /non-test label prefix/);
  assert.ok(KM_LABEL_PREFIX.startsWith(TEST_LABEL_ROOT));
});

test("launchd rows: UI kill and a coordinator kill keep the agent and its heartbeat; launchd relaunches kairosd", { skip, timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kml-"));
  t.after(() => {
    bootoutKillMatrixUnits();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const event of ["ui-kill", "coordinator-kill"]) {
    const row = await runRow({ event, workload: "heartbeat", root: dir, mode: "launchd", hostBin: HOST_BIN, ...timing });
    t.diagnostic(`${event}: ${row.result}, gap ${row.metrics?.maxGapMs} ms`);
    assert.equal(row.result, "PASS", JSON.stringify(row, null, 2));
    assert.equal(row.mode, "launchd");
    assert.deepEqual(row.metrics.services, { kairosdPpid: 1, hostPpid: 1 });
    assert.equal(row.metrics.starts, 1);
    if (event === "coordinator-kill") assert.ok(row.metrics.kairosdPid.relaunchedByLaunchd, "launchd relaunched kairosd");
  }
  assert.deepEqual(testUnits(KM_LABEL_PREFIX), [], "every row booted out its units");
});

function rowRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "kml-"));
  t.after(() => {
    bootoutKillMatrixUnits();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test("SC4: kairosd adopts by session_id and runtime_epoch only; a rewritten host cannot pass a different epoch or a stranger off as its own", { skip, timeout: 180_000 }, async (t) => {
  const row = await runSc4Row({ root: rowRoot(t), hostBin: HOST_BIN, warmupMs: 500 });
  assert.equal(row.result, "PASS", JSON.stringify(row, null, 2));
  assert.equal(row.metrics.record.state, "orphaned");
  assert.equal(row.metrics.staleNext, "E_STALE_EPOCH");
  assert.equal(row.metrics.impostor.leaseAfter, row.metrics.impostor.leaseBefore);
});

test("M1 section 5.4 under launchd: four kills relaunch kairosd, the fifth unclean start faults and stays down, and the agent never notices", { skip, timeout: 180_000 }, async (t) => {
  const row = await runCrashLoopRow({ root: rowRoot(t), hostBin: HOST_BIN });
  assert.equal(row.result, "PASS", JSON.stringify(row, null, 2));
  assert.equal(row.metrics.fault.count, 5);
  assert.equal(row.metrics.kairosdAfter, null);
});

test("SC9: a newer kairosd from a new runtime folder leaves the host and agent running and adopts the session", { skip, timeout: 180_000 }, async (t) => {
  const row = await runRow({ event: "coordinator-upgrade", workload: "heartbeat", root: rowRoot(t), mode: "launchd", hostBin: HOST_BIN, ...timing });
  assert.equal(row.result, "PASS", JSON.stringify(row, null, 2));
  assert.equal(row.metrics.upgradedFrom, "kairosd-v2");
  assert.equal(row.metrics.hostPid.after, row.metrics.hostPid.before);
});

test("launchd rows: a host kill ends the agent, the host job stays down, and kairosd marks the session", { skip, timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kml-"));
  t.after(() => {
    bootoutKillMatrixUnits();
    rmSync(dir, { recursive: true, force: true });
  });
  const row = await runRow({ event: "host-kill", workload: "idle-shell", root: dir, mode: "launchd", hostBin: HOST_BIN, ...timing });
  assert.equal(row.result, "PASS", JSON.stringify(row, null, 2));
  assert.equal(row.metrics.hostPid.after, null);
  assert.notEqual(row.metrics.stateAfter, "running");
  assert.ok(row.metrics.remediation, "SC5: the record carries remediation");
  assert.deepEqual(row.metrics.resumed.generations, [[1, "orphaned"], [2, "running"]], "SC14: resume started runtime 2");
  const left = spawnSync("/usr/bin/pgrep", ["-f", dir], { encoding: "utf8" }).stdout.trim();
  assert.equal(left, "", `processes still running under ${dir}: ${left}`);
});

test("SC10: the naive single job loses host and agent on a job stop, AbandonProcessGroup keeps them (the mechanism), and two units keep them without it", { skip, timeout: 180_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kml-"));
  t.after(() => {
    bootoutKillMatrixUnits();
    rmSync(dir, { recursive: true, force: true });
  });
  const [naive, control, twoUnit] = await runSc10Pair({ root: dir, hostBin: HOST_BIN, ...timing });
  for (const row of [naive, control, twoUnit]) t.diagnostic(`${row.topology}: ${row.result} (${row.observed})`);
  assert.equal(naive.result, "PASS", JSON.stringify(naive, null, 2));
  assert.equal(naive.metrics.topology.hostSharesJobGroup, true);
  assert.equal(naive.metrics.hostAlive, false);
  assert.equal(control.result, "PASS", JSON.stringify(control, null, 2));
  assert.equal(control.metrics.hostAlive, true);
  assert.equal(twoUnit.result, "PASS", JSON.stringify(twoUnit, null, 2));
  assert.deepEqual([...testUnits(KM_LABEL_PREFIX), ...testUnits(NAIVE_LABEL_PREFIX)], [], "every unit booted out");
  const left = spawnSync("/usr/bin/pgrep", ["-f", dir], { encoding: "utf8" }).stdout.trim();
  assert.equal(left, "", `processes still running under ${dir}, such as the control's orphaned host: ${left}`);
});

test("R9: a launchd run's record is labeled as service evidence and validates", async () => {
  const record = await resultRecord([{ event: "ui-kill", workload: "heartbeat", result: "PASS", metrics: { maxGapMs: 109 } }], { hostKind: "stub", mode: "launchd" });
  assert.ok(validate.validateResult(record).valid);
  assert.equal(record.labels.mode, "launchd");
  assert.equal(record.labels.host, "rust");
  assert.match(record.labels.evidence, /LaunchAgents under test labels/);
});

test("pmset sleeps: only 'Entering Sleep state' counts, never DarkWake, and each keeps its reason", () => {
  // Real lines from this Mac's pmset -g log on 2026-11-16 (KAI-012 review of 394d100).
  const log = [
    "2026-11-16 07:39:30 -0500 Sleep               \tEntering DarkWake state due to 'Notification Wake Back to Sleep':TCPKeepAlive=active Using AC (Charge:100%) 2 secs",
    "2026-11-16 07:44:51 -0500 Sleep               \tEntering Sleep state due to 'Notification Wake Back to Sleep':TCPKeepAlive=active Using AC (Charge:100%) 1 secs",
    "2026-11-16 07:45:38 -0500 Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using AC (Charge:100%) 255 secs",
    "2026-11-16 07:50:10 -0500 Sleep               \tEntering DarkWake state due to 'Notification Wake Back to Sleep':TCPKeepAlive=active",
    "2026-11-16 07:50:11 -0500 DarkWake            \tDarkWake from Deep Idle [CDNPB] : due to rtc/Maintenance",
  ].join("\n");
  const all = parseSleeps(log);
  assert.deepEqual(all.map((e) => e.reason), ["Notification Wake Back to Sleep", "Maintenance Sleep"]);
  assert.equal(new Date(all[1].at).toISOString(), "2026-11-16T12:45:38.000Z", "the -0500 offset is applied");
  assert.deepEqual(parseSleeps(log, Date.parse("2026-11-16T12:45:00Z")).map((e) => e.reason), ["Maintenance Sleep"], "only since the given time");
});
