// Spawns real kairosd processes against a private temporary support root.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IS_WINDOWS, kspAddress, processName } from "../../../conformance/lib/system.mjs";

export const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));
export const client = await import(new URL("../../../conformance/survival/client/ksp-client.mjs", import.meta.url).href);

/** A new support folder outside the temp folder. A clean machine has no ~/Library/Caches/kairos yet, so make it first. */
export function cacheScratch(prefix) {
  const parent = join(homedir(), "Library", "Caches", "kairos");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, prefix));
}

// One cleanup hook per test, in a fixed order (KAI-012 re-check 2): stop every
// kairosd and wait for it to exit, then stop every host it started, then
// remove the folders. Separate hooks ran the folder removal first, while
// kairosd still wrote there; ENOTEMPTY then skipped the kill hooks and the
// test process never exited.
const cleanups = new WeakMap();

function cleanupFor(t) {
  let state = cleanups.get(t);
  if (!state) {
    state = { procs: [], hosts: [], dirs: [] };
    cleanups.set(t, state);
    t.after(() => runCleanup(state));
  }
  return state;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
}

/**
 * True only when `pid` still runs one of the host binaries this test used. A
 * host that already exited may have had its PID reused; cleanup must never
 * signal an unrelated process (KAI-012 review of f14e63e).
 */
function isHost(pid, bins) {
  const name = processName(pid);
  return name !== "" && bins.has(name);
}

async function stopPid(pid, ms = 3_000) {
  signal(pid, "SIGCONT"); // A test may have stopped it; a stopped process ignores SIGTERM.
  signal(pid, "SIGTERM");
  const deadline = performance.now() + ms;
  while (alive(pid) && performance.now() < deadline) await sleep(20);
  if (alive(pid)) signal(pid, "SIGKILL");
  while (alive(pid)) await sleep(20);
}

async function runCleanup({ procs, hosts, dirs }) {
  for (const proc of procs) {
    if (proc.child.exitCode === null && proc.child.signalCode === null) {
      proc.child.kill("SIGTERM");
      const done = await Promise.race([proc.exit.then(() => true), sleep(3_000, false)]);
      if (!done) {
        proc.child.kill("SIGKILL");
        await proc.exit;
      }
    }
  }
  // Every host any kairosd here started, plus any a test named.
  const pids = new Set(hosts.map((ref) => ref.pid).filter(Boolean));
  for (const proc of procs) {
    for (const line of proc.stderr().split("\n")) {
      try {
        const entry = JSON.parse(line);
        if (entry.event === "host.start" && entry.pid) pids.add(entry.pid);
      } catch {
        // Not a trace line.
      }
    }
  }
  const bins = new Set(procs.map((proc) => proc.hostBin).filter(Boolean).map((bin) => basename(bin, ".exe")));
  for (const pid of pids) if (isHost(pid, bins)) await stopPid(pid);
  for (const dir of dirs) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt >= 20) {
          process.stderr.write(`cleanup: could not remove ${dir}: ${error.code ?? error}\n`);
          break;
        }
        await sleep(50);
      }
    }
  }
}

/** Registers a host process (by `{ pid }` reference, filled in later) for this test's cleanup. */
export function trackHost(t, pidRef) {
  cleanupFor(t).hosts.push(pidRef);
}

export function tempSupport(t) {
  // Short prefix: a macOS socket path must stay under 100 bytes (M1 section 4.1).
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  cleanupFor(t).dirs.push(dir);
  return join(dir, "s");
}

const HOST_STARTER = fileURLToPath(new URL("./fixtures/start-scripted-host.mjs", import.meta.url));
/** Windows starts programs, not scripts, so there a scripted host of fixtures/ needs a start command (KWB-08). */
const startCommand = (script, support) => JSON.stringify([process.execPath, HOST_STARTER, script, support]);
const isScript = (hostBin) => IS_WINDOWS && hostBin.endsWith(".mjs");

/**
 * The host options of startDaemon for a test that runs kairosd in its own process with a scripted host of
 * fixtures/. Windows has no option for it: kairosd reads the start command from the environment while it starts.
 */
export function scriptedHost(t, support, script) {
  if (!isScript(script)) return { hostBin: script };
  const before = process.env.KAIROS_PTY_START_COMMAND;
  process.env.KAIROS_PTY_START_COMMAND = startCommand(script, support);
  t.after(() => { if (before === undefined) delete process.env.KAIROS_PTY_START_COMMAND; else process.env.KAIROS_PTY_START_COMMAND = before; });
  return {};
}

/** The process id in a `host.start` trace line. A start command does not know it, so the scripted host's starter left it in a file. */
export function startedHostPid(support, entry) {
  if (entry?.event !== "host.start") return undefined;
  if (entry.pid !== undefined || !IS_WINDOWS) return entry.pid;
  try { return Number(readFileSync(join(support, "run", "scripted-host.pid"), "utf8")); } catch { return undefined; }
}

/** Starts kairosd; `exit` resolves with { code, signal, ms } measured from spawn. */
export function startKairosd(t, support, extra = [], { hostBin, hostLaunchdLabel } = {}) {
  const started = performance.now();
  // No host unless a test names one, so an exported KAIROS_PTY_BIN or launchd label never leaks into no-host tests.
  const env = { ...process.env };
  delete env.KAIROS_PTY_BIN;
  delete env.KAIROS_PTY_LAUNCHD_LABEL;
  if (hostBin && isScript(hostBin)) env.KAIROS_PTY_START_COMMAND = startCommand(hostBin, support);
  else if (hostBin) env.KAIROS_PTY_BIN = hostBin;
  if (hostLaunchdLabel) env.KAIROS_PTY_LAUNCHD_LABEL = hostLaunchdLabel;
  env.KAIROS_KSP_STRICT = "1"; // kairosd validates every send against its schema (M4 section 4.4).
  if (process.env.KAIROS_KSP_STRICT === "0") delete env.KAIROS_KSP_STRICT;
  // KAI-110 lane 2: no background development steward, so a slow test never starts a provider CLI.
  env.KAIROS_DEVELOPMENT_STEWARD = "0";
  const child = spawn(process.execPath, [MAIN, "--support", support, ...extra], { stdio: ["ignore", "pipe", "pipe"], env });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exit = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal, ms: performance.now() - started })));
  const proc = { child, exit, started, support, hostBin, stderr: () => stderr, trace: () => stderr.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
  cleanupFor(t).procs.push(proc);
  return proc;
}

/** Where a kairosd of this support folder listens. On Windows only known once it has started. */
export const socketPath = kspAddress;

export async function startReady(t, support, extra = [], opts = {}) {
  const proc = startKairosd(t, support, extra, opts);
  const deadline = performance.now() + (process.platform === "win32" ? 60_000 : 15_000);
  for (;;) {
    try {
      const token = client.readToken(support);
      const ready = await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 });
      ready.client.close();
      return { ...proc, token };
    } catch (error) {
      if (proc.child.exitCode !== null) throw new Error(`kairosd exited ${proc.child.exitCode}: ${proc.stderr()}`);
      if (performance.now() > deadline) throw error;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
