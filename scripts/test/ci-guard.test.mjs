// R9 machine-safety guards: the lock, the load gate, and background priority,
// both as functions and through the real ci:local entry point. None of these
// tests clones or verifies anything: every ci:local run here stops at a guard.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { acquireWhenReady, backgroundRelaunch, DEFAULT_MAX_LOAD, defaultCacheDir, loadReady, maxLoadFrom, pnpmProgram, tryLock, waitUntil } from "../ci-guard.mjs";
import { IDENTITY } from "../fork-identity.mjs";

const script = fileURLToPath(new URL("../ci-local.mjs", import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Each spawned ci:local starts as a fresh top-level run, even inside ci:local.
function childEnv(cache, extraEnv = {}) {
  const env = { ...process.env, KAIROS_CI_CACHE: cache, ...extraEnv };
  delete env.KAIROS_CI_BACKGROUND;
  return env;
}

function ciLocal(cache, out, args, extraEnv = {}) {
  const env = childEnv(cache, extraEnv);
  return spawnSync(process.execPath, [script, "--out", out, ...args], { encoding: "utf8", env, timeout: 60_000 });
}

test("the lock admits exactly one holder and frees on release", (t) => {
  const lockDir = join(scratch(t), "ci-local.lock");
  const first = tryLock(lockDir, { commit: "a" });
  assert.ok(first.release);
  const second = tryLock(lockDir, { commit: "b" });
  assert.equal(second.release, undefined);
  assert.equal(second.owner.pid, process.pid);
  assert.equal(second.owner.commit, "a");
  first.release();
  assert.equal(existsSync(lockDir), false);
  const third = tryLock(lockDir, { commit: "c" });
  assert.ok(third.release);
  third.release();
});

test("a lock left by a dead process is taken over", (t) => {
  const lockDir = join(scratch(t), "ci-local.lock");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: Number(dead.stdout), host: hostname(), commit: "old" }));
  const taken = tryLock(lockDir, { commit: "new" });
  assert.ok(taken.release, "a dead owner must not block forever");
  taken.release();
});

test("negative control: a lock held by a live process is never taken over", (t) => {
  const lockDir = join(scratch(t), "ci-local.lock");
  mkdirSync(lockDir);
  writeFileSync(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, host: hostname(), commit: "live" }));
  assert.equal(tryLock(lockDir, { commit: "x" }).release, undefined);
});

test("waitUntil refuses with --no-wait, waits, and gives up at the limit", async () => {
  await assert.rejects(waitUntil(() => false, { wait: false, maxWaitMs: 1000, pollMs: 1, describe: () => "busy" }), /busy; refusing \(--no-wait\)/);
  let calls = 0;
  const waited = await waitUntil(() => ++calls >= 3, { wait: true, maxWaitMs: 60_000, pollMs: 1, describe: () => "busy", pause: async () => {} });
  assert.equal(calls, 3);
  assert.ok(waited >= 0);
  let now = 0;
  await assert.rejects(
    waitUntil(() => false, { wait: true, maxWaitMs: 5000, pollMs: 1000, describe: () => "busy", clock: () => now, pause: async (ms) => { now += ms; } }),
    /busy; gave up after 5s/,
  );
});

test("the load gate passes at the limit and fails above it", () => {
  assert.equal(DEFAULT_MAX_LOAD, 24);
  assert.equal(loadReady(24, () => [24, 0, 0]).ok, true);
  assert.equal(loadReady(24, () => [24.1, 0, 0]).ok, false);
  assert.equal(maxLoadFrom({}), 24);
  assert.equal(maxLoadFrom({ KAIROS_CI_MAX_LOAD: "8" }), 8);
  assert.throws(() => maxLoadFrom({ KAIROS_CI_MAX_LOAD: "lots" }), /non-negative number/);
});

test("macOS relaunches under taskpolicy -b once; other platforms do not", () => {
  const relaunch = backgroundRelaunch({ platform: "darwin", env: {}, argv: ["node", "ci-local.mjs", "HEAD"], execPath: "/bin/node" });
  assert.deepEqual(relaunch.args, ["-b", "/bin/node", "ci-local.mjs", "HEAD"]);
  assert.equal(relaunch.env.KAIROS_CI_BACKGROUND, "1");
  assert.equal(backgroundRelaunch({ platform: "darwin", env: { KAIROS_CI_BACKGROUND: "1" } }), null);
  assert.equal(backgroundRelaunch({ platform: "linux", env: {} }), null);
});

test("the cache directory is per user and overridable", () => {
  assert.equal(defaultCacheDir({ platform: "darwin", env: {}, home: "/Users/u" }), join("/Users/u", "Library", "Caches", IDENTITY.unixFolder));
  assert.equal(defaultCacheDir({ platform: "linux", env: {}, home: "/home/u" }), join("/home/u", ".cache", IDENTITY.unixFolder));
  assert.equal(defaultCacheDir({ platform: "win32", env: { LOCALAPPDATA: "/local" }, home: "/u" }), join("/local", IDENTITY.unixFolder, "Cache"));
  assert.equal(defaultCacheDir({ platform: "linux", env: { KAIROS_CI_CACHE: "/c" }, home: "/home/u" }), "/c");
});

test("ci:local refuses to start while another run holds the lock", (t) => {
  const dir = scratch(t);
  const held = tryLock(join(dir, "ci-local.lock"), { commit: "held-by-test" });
  t.after(() => held.release());
  // Load gate first since KAI-031, so pin it open to exercise the lock gate.
  const run = ciLocal(dir, join(dir, "out"), ["--no-wait"], { KAIROS_CI_MAX_LOAD: "100000" });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /not started: another run holds .*held-by-test.*refusing \(--no-wait\)/);
  assert.equal(readdirSync(join(dir, "out")).filter((file) => file.endsWith(".json")).length, 0, "a refusal records no result");
});

test("the lanes start pnpm by name, and on Windows by its own script, because the shims there need a shell", () => {
  assert.deepEqual(pnpmProgram({ platform: "darwin", env: { npm_execpath: "/pnpm.cjs" }, execPath: "/node" }), ["pnpm"]);
  assert.deepEqual(pnpmProgram({ platform: "win32", env: { npm_execpath: "C:\\pnpm.cjs" }, execPath: "C:\\node.exe" }), ["C:\\node.exe", "C:\\pnpm.cjs"]);
});

// The gate itself is tested above with loads of its own; only the machine's real load is missing on Windows.
test("ci:local refuses to start while the load is above the limit", { skip: process.platform === "win32" && "Windows keeps no load average: os.loadavg() is always 0 there" }, (t) => {
  const dir = scratch(t);
  const run = ciLocal(dir, join(dir, "out"), ["--no-wait"], { KAIROS_CI_MAX_LOAD: "0" });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /not started: 1-minute load [\d.]+ is above 0; refusing/);
  assert.equal(existsSync(join(dir, "ci-local.lock")), false, "a refused run releases the lock");
});

test("ci:local waits for the lock at background priority, and a signal leaves another owner's lock alone", { skip: process.platform !== "darwin" && "taskpolicy is macOS only" }, async (t) => {
  const dir = scratch(t);
  const lockDir = join(dir, "ci-local.lock");
  const held = tryLock(lockDir, { commit: "held-by-test" });
  t.after(() => held.release());
  const child = spawn(process.execPath, [script, "--out", join(dir, "out"), "--max-wait", "5"], {
    env: childEnv(dir, { KAIROS_CI_MAX_LOAD: "100000" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  const closed = new Promise((done) => child.on("close", done));
  for (let i = 0; i < 100 && !output.includes("waiting up to 300s"); i += 1) {
    await sleep(100);
  }
  assert.match(output, /another run holds .*; waiting up to 300s/);
  const worker = Number(execFileSync("pgrep", ["-P", String(child.pid)], { encoding: "utf8" }).trim());
  const pri = Number(execFileSync("ps", ["-o", "pri=", "-p", String(worker)], { encoding: "utf8" }).trim());
  assert.equal(pri, 4, "taskpolicy -b runs at priority 4");
  child.kill("SIGTERM");
  await closed;
  assert.equal(JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")).commit, "held-by-test");
});

test("acquireWhenReady waits for load before touching the lock", async (t) => {
  const dir = scratch(t);
  const lockDir = join(dir, "ci-local.lock");
  // High load for two reads, then quiet; the lock must not exist while waiting.
  const loads = [99, 99, 5, 5];
  let reads = 0;
  let lockSeenWhileHot = null;
  const readLoad = () => {
    reads += 1;
    if (reads === 2) {
      lockSeenWhileHot = existsSync(lockDir);
    }
    return [loads[Math.min(reads - 1, loads.length - 1)], 0, 0];
  };
  const acquired = await acquireWhenReady({
    lockDir,
    details: { commit: "order-test" },
    maxLoad: 24,
    wait: true,
    maxWaitMs: 5_000,
    describeLock: () => "held",
    describeLoad: () => "hot",
    readLoad,
    pollLockMs: 5,
    pollLoadMs: 5,
  });
  t.after(() => acquired.lock.release());
  assert.equal(lockSeenWhileHot, false, "no lock is held while the load gate is still closed");
  assert.ok(reads >= 3, `took ${reads} load reads`);
  assert.ok(acquired.load <= 24);
  acquired.lock.release();
  assert.equal(existsSync(lockDir), false);
});

test("acquireWhenReady releases the lock and waits again when load rises during acquisition", async (t) => {
  const dir = scratch(t);
  const lockDir = join(dir, "ci-local.lock");
  // Load is fine for the wait, spikes for the first re-check, then settles.
  const loads = [5, 60, 5, 5];
  let reads = 0;
  let firstLockSeen = false;
  const readLoad = () => {
    reads += 1;
    return [loads[Math.min(reads - 1, loads.length - 1)], 0, 0];
  };
  const events = [];
  const acquired = await acquireWhenReady({
    lockDir,
    details: { commit: "recheck-test" },
    maxLoad: 24,
    wait: true,
    maxWaitMs: 5_000,
    describeLock: () => "held",
    describeLoad: () => "hot",
    readLoad,
    pollLockMs: 5,
    pollLoadMs: 5,
    log: (line) => {
      events.push(line);
      if (line.includes("releasing it")) {
        firstLockSeen = existsSync(lockDir);
      }
    },
  });
  t.after(() => acquired.lock.release());
  assert.equal(firstLockSeen, false, "the lock is already released at the release message");
  assert.ok(events.some((line) => line.includes("load rose")));
  assert.ok(acquired.load <= 24);
});
