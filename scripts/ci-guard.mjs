// Machine-safety guards for ci:local (plan R9). On 2026-11-06, parallel CI runs
// and agents pushed the 1-minute load near 190 and the Mac needed a forced
// restart. So ci:local runs one at a time, at background priority, and only
// starts on a machine whose load is at or below a limit.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { homedir, hostname, loadavg } from "node:os";
import { dirname, join, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { IDENTITY } from "./fork-identity.mjs";

export const DEFAULT_MAX_LOAD = 24;

// One directory per user, shared by every clone and worktree: the run lock
// lives here. KAIROS_CI_CACHE overrides it.
export function defaultCacheDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (env.KAIROS_CI_CACHE) {
    return env.KAIROS_CI_CACHE;
  }
  if (platform === "darwin") {
    return join(home, "Library", "Caches", IDENTITY.unixFolder);
  }
  if (platform === "win32") {
    return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), IDENTITY.unixFolder, "Cache");
  }
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), IDENTITY.unixFolder);
}

// macOS: re-run under `taskpolicy -b`, which lowers CPU and I/O priority and
// prefers efficiency cores. Elsewhere the process lowers its own priority
// (os.setPriority), which its children inherit. Returns null when no re-exec is needed.
export function backgroundRelaunch({ platform = process.platform, env = process.env, argv = process.argv, execPath = process.execPath } = {}) {
  if (platform !== "darwin" || env.KAIROS_CI_BACKGROUND === "1") {
    return null;
  }
  return { command: "/usr/sbin/taskpolicy", args: ["-b", execPath, ...argv.slice(1)], env: { ...env, KAIROS_CI_BACKGROUND: "1" } };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readOwner(lockDir) {
  try {
    return JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8"));
  } catch {
    return null;
  }
}

// A lock whose owner died, or that never got an owner file, must not block forever.
function isStale(lockDir, owner, now) {
  if (owner) {
    return owner.host === hostname() && !isAlive(owner.pid);
  }
  try {
    return now - statSync(lockDir).mtimeMs > 60_000;
  } catch {
    return true;
  }
}

// KAI-246: the Schedule shows every heavy job with who runs it, why, and when it should end.
// kairosd reads the lock's owner, the queue's tickets, and this history of finished runs
// (services/kairosd/src/schedule/builds.ts); its estimates are medians of past runs.
export function historyFileFor(lockDir) {
  return join(dirname(lockDir), "heavy-history.jsonl");
}
export const HISTORY_MAX_BYTES = 1_000_000;

// The Kairos agent that started the job: kairosd sets KAIROS_SESSION_ID in every agent's shell.
export function callerDetails(env = process.env) {
  const session = env.KAIROS_SESSION_ID;
  return typeof session === "string" && /^[0-9a-f-]{36}$/.test(session) ? { session } : {};
}

// One line per finished run. Best effort: a full disk must not fail the job that just ended.
export function recordRun(lockDir, owner, code, { now = Date.now(), maxBytes = HISTORY_MAX_BYTES } = {}) {
  const file = historyFileFor(lockDir);
  try {
    appendFileSync(file, `${JSON.stringify({ ...owner, ended: new Date(now).toISOString(), code })}\n`);
    if (statSync(file).size > maxBytes) {
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, `${lines.slice(Math.floor(lines.length / 2)).join("\n")}\n`);
      renameSync(temp, file);
    }
  } catch {
    // The history only feeds estimates.
  }
}

// mkdir is atomic, so exactly one caller wins. Returns { release } or { owner }.
// release(code) also records the run; release() alone (nothing ran) does not.
export function tryLock(lockDir, details, { now = Date.now() } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(lockDir);
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
      const owner = readOwner(lockDir);
      if (attempt === 0 && isStale(lockDir, owner, now)) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      return { owner: owner ?? { pid: "unknown" } };
    }
    const owner = { ...details, pid: process.pid, host: hostname(), since: new Date(now).toISOString() };
    writeFileSync(join(lockDir, "owner.json"), `${JSON.stringify(owner)}\n`);
    let released = false;
    return {
      release(code) {
        if (!released && readOwner(lockDir)?.pid === process.pid) {
          if (Number.isInteger(code)) recordRun(lockDir, owner, code);
          rmSync(lockDir, { recursive: true, force: true });
        }
        released = true;
      },
    };
  }
  return { owner: readOwner(lockDir) ?? { pid: "unknown" } };
}

// Polls until ready() returns true. Returns the seconds waited, or throws when
// waiting is not allowed or the limit passes. The thrown message names the cause.
export async function waitUntil(ready, { wait, maxWaitMs, pollMs, describe, log = () => {}, clock = Date.now, pause = sleep }) {
  const started = clock();
  let reported = false;
  while (!(await ready())) {
    const waited = clock() - started;
    if (!wait) {
      throw new Error(`${describe()}; refusing (--no-wait)`);
    }
    if (waited >= maxWaitMs) {
      throw new Error(`${describe()}; gave up after ${Math.round(waited / 1000)}s`);
    }
    if (!reported) {
      log(`${describe()}; waiting up to ${Math.round(maxWaitMs / 1000)}s`);
      reported = true;
    }
    await pause(pollMs);
  }
  return (clock() - started) / 1000;
}

export function loadReady(maxLoad, read = loadavg) {
  const load = read()[0];
  return { ok: load <= maxLoad, load };
}

// Waiters take the lock in arrival order. Each waiter leaves a ticket in
// <lockDir>.queue named by its arrival time and pid; only the oldest live
// ticket may take the lock. Without it the lock went to whichever waiter polled
// first after a release, so short jobs that re-queued kept overtaking a job
// that had waited 40 minutes (2026-11-23, KAI-075). A ticket whose process died
// on this host is removed by the next reader.
export function queueDirFor(lockDir) {
  return `${lockDir}.queue`;
}

export function enqueue(lockDir, details, { now = Date.now(), pid = process.pid } = {}) {
  const dir = queueDirFor(lockDir);
  mkdirSync(dir, { recursive: true });
  const name = `${String(now).padStart(15, "0")}-${String(pid).padStart(8, "0")}.json`;
  writeFileSync(join(dir, name), `${JSON.stringify({ ...details, pid, host: hostname(), since: new Date(now).toISOString() })}\n`);
  return { name, leave: () => rmSync(join(dir, name), { force: true }) };
}

// The ticket ahead of `name`, or null when `name` is first. Dead tickets are dropped.
export function aheadOf(lockDir, name) {
  const dir = queueDirFor(lockDir);
  let names;
  try {
    names = readdirSync(dir).filter((file) => file.endsWith(".json")).sort();
  } catch {
    return null;
  }
  for (const file of names) {
    if (file === name) return null;
    let ticket = null;
    try {
      ticket = JSON.parse(readFileSync(join(dir, file), "utf8"));
    } catch {
      continue;
    }
    if (ticket.host === hostname() && !isAlive(ticket.pid)) {
      rmSync(join(dir, file), { force: true });
      continue;
    }
    return ticket;
  }
  return null;
}

// The process that holds the lock exports its pid to its children in
// HELD_BY_ENV. A heavy command started inside that job (for example
// `pnpm run heavy -- pnpm run ci:quick`, where ci:quick takes the lock itself)
// would otherwise wait on its own ancestor forever: on 2026-11-23 that nesting
// held the lock idle for 31 minutes and blocked every other job (KAI-079,
// found by KAI-075). A nested caller runs under its ancestor's lock only when
// the lock's recorded owner is exactly that live pid on this host.
export const HELD_BY_ENV = "KAIROS_HEAVY_LOCK_PID";

export function heldByCaller(lockDir, env = process.env) {
  const pid = Number(env[HELD_BY_ENV]);
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const owner = readOwner(lockDir);
  return Boolean(owner && owner.pid === pid && owner.host === hostname() && isAlive(pid));
}

// Acquires the machine lock and a quiet machine in the order that never holds
// the lock while idle: wait for the load first, take the lock, then re-check
// the load. If the load rose in between, the lock is released and the cycle
// repeats. Found by KAI-036 on 2026-11-16: lock-first let a job hold the lock
// for 27 minutes at load 34-64 while ready jobs waited. One deadline covers
// the whole acquisition. Returns { lock, load, lockWait, loadWait }.
export async function acquireWhenReady({ lockDir, details, maxLoad, wait, maxWaitMs, log = () => {}, describeLock, describeLoad, readLoad = loadavg, pollLockMs = 15_000, pollLoadMs = 30_000, env = process.env }) {
  if (heldByCaller(lockDir, env)) {
    log(`already inside the job that holds ${lockDir} (pid ${env[HELD_BY_ENV]}); running under its lock`);
    return { lock: { release() {} }, load: loadReady(maxLoad, readLoad).load, lockWait: 0, loadWait: 0, nested: true };
  }
  const job = { ...callerDetails(env), ...details, queued: new Date().toISOString() };
  const ticket = enqueue(lockDir, job);
  try {
    return await acquireInTurn({ lockDir, details: job, maxLoad, wait, maxWaitMs, log, describeLock, describeLoad, readLoad, pollLockMs, pollLoadMs, ticket });
  } finally {
    ticket.leave();
  }
}

async function acquireInTurn({ lockDir, details, maxLoad, wait, maxWaitMs, log, describeLock, describeLoad, readLoad, pollLockMs, pollLoadMs, ticket }) {
  const deadline = Date.now() + maxWaitMs;
  const remaining = () => Math.max(0, deadline - Date.now());
  let lockWait = 0;
  let loadWait = 0;
  let holder = null;
  for (;;) {
    let load = 0;
    loadWait += await waitUntil(
      () => {
        const reading = loadReady(maxLoad, readLoad);
        load = reading.load;
        return reading.ok;
      },
      { wait, maxWaitMs: remaining(), pollMs: pollLoadMs, log, describe: () => describeLoad(load) },
    );
    let lock = null;
    lockWait += await waitUntil(
      () => {
        const ahead = aheadOf(lockDir, ticket.name);
        if (ahead) {
          holder = { ...ahead, job: `queued ahead: ${ahead.job ?? ahead.commit ?? "unknown"}` };
          return false;
        }
        const attempt = tryLock(lockDir, details);
        lock = attempt.release ? attempt : null;
        holder = attempt.owner ?? holder;
        return Boolean(lock);
      },
      { wait, maxWaitMs: remaining(), pollMs: pollLockMs, log, describe: () => describeLock(holder) },
    );
    const reading = loadReady(maxLoad, readLoad);
    if (reading.ok) {
      return { lock, load: reading.load, lockWait, loadWait };
    }
    lock.release();
    log(`1-minute load rose to ${reading.load.toFixed(1)} while taking the lock; released it, waiting again`);
  }
}

// How the lanes start pnpm. Windows has no `pnpm` program to spawn, only shims that need a shell
// (pnpm.cmd, pnpm.ps1). There pnpm's own script runs under this Node instead: `pnpm run` names it in
// npm_execpath. No shell comes between, so no argument can be read as a command (CWE-78).
export function pnpmProgram({ platform = process.platform, env = process.env, execPath = process.execPath } = {}) {
  return platform === "win32" && env.npm_execpath ? [execPath, env.npm_execpath] : ["pnpm"];
}

// Ends a step with everything it started. Unix: its process group. Windows has no groups, and ending only
// the step would leave its children at work, with the output pipe open that runCapped waits for.
export function killTree(child) {
  try {
    if (process.platform === "win32") {
      spawnSync(win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
      child.kill("SIGKILL"); // In case taskkill is missing; harmless when the step is already gone.
    } else process.kill(-child.pid, "SIGKILL");
  } catch {
    // The step already exited.
  }
}

// Runs one command with a hard wall-clock cap. A step that overruns is killed
// (process group, so its children die too) and reported with timedOut: true.
// ci:local caps every step so a hung test fails the run instead of holding the
// machine lock for hours (2026-11-16: a stuck pty-conformance run held it 2h16m).
export function runCapped(command, args, { cwd, env, capMs, onData = () => {}, onSpawn = () => {} }) {
  return new Promise((done) => {
    const started = performance.now();
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    onSpawn(child);
    let output = "";
    const capture = (chunk) => {
      output += chunk;
      if (output.length > 1_000_000) {
        output = output.slice(-1_000_000);
      }
      onData(chunk);
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, capMs);
    child.stdout.on("data", capture);
    child.stderr.on("data", capture);
    child.on("error", (error) => capture(`${error}\n`));
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ ok: code === 0 && !timedOut, timedOut, seconds: (performance.now() - started) / 1000, output });
    });
  });
}

export function maxLoadFrom(env = process.env) {
  const raw = env.KAIROS_CI_MAX_LOAD;
  if (raw === undefined || raw === "") {
    return DEFAULT_MAX_LOAD;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`KAIROS_CI_MAX_LOAD must be a non-negative number, got "${raw}"`);
  }
  return value;
}
