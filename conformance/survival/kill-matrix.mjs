#!/usr/bin/env node
// Kill-matrix harness (KAI-010 SC1, SC2, SC5; suite `service-survival`).
// One command runs every automated (event, workload) row, prints a table a
// reader can scan, and writes rows plus a KAI-004 result.v1 record.
//
// Two modes, named in every row's `mode` column:
// - `launchd` (2026-11-16): kairosd and the Rust PTY host run as per-user
//   LaunchAgents under test labels (launchd.mjs); kairosd starts the host with
//   launchctl kickstart, and every coordinator and host event goes through
//   launchctl. These rows are service evidence for macOS (KAI-010 R2).
// - `direct`: the harness spawns kairosd and the stub host itself. A harness
//   self-check only, never service evidence.
//
// Usage: node conformance/survival/kill-matrix.mjs [--mode direct|launchd] [--host-bin <kairos-pty>]
//        [--events a,b] [--workloads x,y] [--host stub|stub-no-drain] [--warmup-ms n] [--settle-ms n] [--repeat n]
//        [--max-minutes n (launchd mode; default 60)] [--out dir]
// Heavy: run the full matrix through `pnpm run heavy -- --label "KAI-010 kill matrix" -- ...`.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connect, helloBody, readToken, waitForReady } from "./client/ksp-client.mjs";
import { analyzeHeartbeat, countStarts } from "./heartbeat-analyze.mjs";
import { ServicePair, TEST_LABEL_ROOT, agentsOf, bootout, childrenOf, jobPid, launchctl, parentOf, plist, stageKairosd, testUnits } from "./launchd.mjs";
import { workloadArgv } from "./stub-host.mjs";
import { createCoordinatorDiagnostics, finalizeCoordinatorDiagnostics } from "./coordinator-diagnostics.mjs";
import { IS_WINDOWS, kspAddress } from "../lib/system.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const repo = join(here, "..", "..");
const KAIROSD = join(repo, "services", "kairosd", "dist", "main.js");
export const GAP_LIMIT_MS = 1_000; // SC2

/** Every event in KAI-010 R3. `layer` decides the expectation; `how` the mechanism tested. */
export const EVENTS = {
  "view-close": { layer: "ui", automated: true },
  "ui-quit": { layer: "ui", automated: true },
  "ui-kill": { layer: "ui", automated: true },
  "ui-crash": { layer: "ui", automated: true },
  "coordinator-stop": { layer: "coordinator", automated: true },
  "coordinator-kill": { layer: "coordinator", automated: true },
  "coordinator-restart": { layer: "coordinator", automated: true },
  "host-kill": { layer: "host", automated: true },
  "sleep-wake": { layer: "os", automated: false, why: "needs the maintainer at the keyboard (pmset sleep and a wake)" },
  logout: { layer: "os", automated: false, why: "needs the maintainer at the keyboard" },
  reboot: { layer: "os", automated: false, why: "needs the maintainer at the keyboard" },
};

/** KAI-010 R4. Stub-hostable workloads use pipes; vim and Codex need a real PTY. */
export const WORKLOADS = {
  "idle-shell": { stub: true, heartbeat: false },
  flood: { stub: true, heartbeat: true },
  vim: { stub: false, heartbeat: false },
  heartbeat: { stub: true, heartbeat: true },
  codex: { stub: false, heartbeat: false },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function waitFor(check, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(25);
  }
}

/**
 * Every process this module started, tracked by its row or not, so a test can ask for leftovers without `pgrep`.
 * It asks the handles, not the PIDs: Windows soon gives the PID of an ended process to another one.
 */
const started = [];
export const startedProcesses = () => ({ count: started.length, running: started.filter((child) => child.exitCode === null && child.signalCode === null).map((child) => child.pid) });

function spawnDetached(argv, logPath) {
  const out = logPath ? ["ignore", "pipe", "pipe"] : "ignore";
  // windowsHide: a detached process would open a console window of its own on Windows.
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: out, windowsHide: true });
  if (child.pid) started.push(child);
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  let text = "";
  child.stdout?.on("data", (d) => (text += d));
  child.stderr?.on("data", (d) => (text += d));
  return { child, pid: child.pid, exited, output: () => text, log: () => logPath && writeFileSync(logPath, text) };
}

function killGroup(proc, signal = "SIGKILL") {
  if (!proc?.pid) return;
  try {
    // Windows has no process groups, and every signal there ends the process at once. A stub agent that
    // outlives its host is ended by its own PID at the end of the row, as on the other systems.
    if (IS_WINDOWS) proc.child.kill(signal);
    else process.kill(-proc.pid, signal);
  } catch {
    // Already gone.
  }
}

// ---- Component adapters (direct spawn now; launchd and the Rust host later) ----

/**
 * How long a start may take to reach `ready` before the row gives up. This is a
 * hang guard, not a criterion: the only ready budget is M1-C11 (restart to
 * `ready` at or under 3 s at p95, 30 adopted sessions, 30 trials), and that is
 * a timing gate judged under the quiet preflight, never in a stub-host row on a
 * busy machine. The guard is 10x that budget, so load cannot fail a
 * correctness row on time, and a kairosd that never gets ready still fails the
 * row. Every row records its spawn-to-ready time, so the margin stays visible.
 * Token and ready waits share this one deadline.
 */
export const READY_GUARD_MS = 30_000;

const coordinator = {
  /**
   * `track` gets the process before any wait, so cleanup stops it even when it
   * never reaches ready (KAI-012, ci hang at a740a12: a restart that timed out
   * left an untracked kairosd holding the test process open).
   */
  async start(support, track, readyDeadlineMs = READY_GUARD_MS, diagnostics = null) {
    const spawnedAt = performance.now();
    const proc = spawnDetached([process.execPath, KAIROSD, "--support", support], true);
    track.push(proc);
    diagnostics?.attach(proc.child);
    diagnostics?.phase("coordinator.wait_token", { pid: proc.pid });
    try {
      await waitFor(() => existsSync(join(support, "run", "ksp.token")), readyDeadlineMs, "kairosd token");
      const sock = kspAddress(support); // A named pipe on Windows; its name is known once kairosd has made its folder.
      diagnostics?.phase("coordinator.token_present", { pid: proc.pid });
      const left = Math.max(1, readyDeadlineMs - (performance.now() - spawnedAt));
      const ready = await waitForReady(sock, readToken(support), { deadlineMs: left,
        ...(diagnostics ? { onAttempt: (entry) => diagnostics.readyAttempt({ ...entry, pid: proc.pid }) } : {}) });
      ready.client.close();
      diagnostics?.phase("coordinator.ready", { pid: proc.pid });
      return { proc, epoch: ready.hello.body.daemon_epoch, readyMs: ready.elapsedMs, spawnToReadyMs: performance.now() - spawnedAt };
    } catch (error) {
      diagnostics?.phase("coordinator.start_failed", { pid: proc.pid, code: error?.code, message: error?.message });
      throw error;
    }
  },
};

function startHost(work, workload, hostKind) {
  const argv = [process.execPath, join(here, "stub-host.mjs"), "--dir", work, "--workload", workload];
  if (hostKind === "stub-no-drain") argv.push("--no-drain");
  return spawnDetached(argv, false);
}

const readHostStatus = (work) => {
  try {
    return JSON.parse(readFileSync(join(work, "host-status.json"), "utf8"));
  } catch {
    return null;
  }
};

async function applyEvent(event, parts) {
  switch (event) {
    case "view-close": return parts.ui.child.kill("SIGUSR1");
    case "ui-quit": return parts.ui.child.kill("SIGTERM");
    case "ui-kill": return parts.ui.child.kill("SIGKILL");
    case "ui-crash": return parts.ui.child.kill("SIGABRT");
    case "coordinator-stop":
      parts.kairosd.proc.child.kill("SIGTERM");
      return parts.kairosd.proc.exited;
    case "coordinator-kill": return parts.kairosd.proc.child.kill("SIGKILL");
    case "coordinator-restart": {
      // Direct mode stands in for `launchctl kickstart -k`: stop, then start a new process.
      parts.kairosd.proc.child.kill("SIGTERM");
      await parts.kairosd.proc.exited;
      parts.restarted = await coordinator.start(parts.support, parts.coordinators, parts.restartReadyDeadlineMs, parts.diagnostics);
      return;
    }
    case "host-kill": return killGroupLeader(parts.host);
    default: throw new Error(`no automation for ${event}`);
  }
}

// Kills the host process only, never its children: the agent's fate must come from the host's death.
function killGroupLeader(proc) {
  proc.child.kill("SIGKILL");
}

const MECHANISM = {
  ui: "UI holds only a KSP connection; agents belong to the host process",
  coordinator: "Coordinator is a separate process from the host; the host keeps draining the PTY (R5)",
  host: "Host death ends its agents; nothing respawns or replays them (M1 section 6.2, R6)",
};

/** Runs one row and returns its record. Never throws for a row failure; the row says FAIL. */
/**
 * Stops one coordinator: SIGTERM to its group, up to 2 s to exit, then
 * SIGKILL, and always waits for the exit, so no kairosd outlives its row.
 */
async function stopCoordinator(proc) {
  if (proc.child.exitCode === null && proc.child.signalCode === null) {
    killGroup(proc, "SIGTERM");
    const exited = await Promise.race([proc.exited.then(() => true), sleep(2_000).then(() => false)]);
    if (!exited) killGroup(proc, "SIGKILL");
  }
  await proc.exited;
}

/**
 * Runs one row and returns its record. Never throws for a row failure; the row says FAIL.
 * `restartReadyDeadlineMs` is a test hook: a tiny value makes the restarted coordinator miss ready.
 */
export async function runRow({ event, workload, hostKind = "stub", warmupMs = 1_500, settleMs = 2_500, root, restartReadyDeadlineMs = READY_GUARD_MS, mode = "direct", hostBin }) {
  if (mode === "launchd") return runLaunchdRow({ event, workload, warmupMs, settleMs, root, hostBin });
  const spec = EVENTS[event];
  const load = WORKLOADS[workload];
  const base = { event, workload, layer: spec?.layer ?? "unknown", mode: "direct", host: hostKind };
  if (!spec || !load) return { ...base, result: "ERROR", observed: "unknown event or workload" };
  if (!spec.automated) return { ...base, result: "HUMAN", expected: "measured drill", observed: spec.why };
  if (!load.stub) return { ...base, result: "NEEDS-HOST", expected: "-", observed: `${workload} needs a real PTY; waits for the Rust host on main` };

  const dir = mkdtempSync(join(root, "r-"));
  const support = join(dir, "s");
  const work = join(dir, "w");
  mkdirSync(work);
  const diagnostics = createCoordinatorDiagnostics({ event, workload });
  const parts = { support, coordinators: [], restartReadyDeadlineMs, diagnostics };
  let row;
  try {
    parts.kairosd = await coordinator.start(support, parts.coordinators, READY_GUARD_MS, diagnostics);
    parts.host = startHost(work, workload, hostKind);
    const status0 = await waitFor(() => readHostStatus(work), 5_000, "host status");
    parts.ui = spawnDetached([process.execPath, join(here, "client", "ui-stub.mjs"), "--support", support], true);
    await waitFor(() => parts.ui.output().includes('"attached"'), 5_000, "UI attach");
    await sleep(warmupMs);

    const agentPid = status0.sessions[0].pid;
    const runtimeEpoch = status0.sessions[0].runtime_epoch;
    const hostPid = status0.host_pid;
    const kairosdPid = parts.kairosd.proc.pid;
    const eventAt = Date.now();
    await applyEvent(event, parts);
    await sleep(settleMs);
    const settledAt = Date.now();

    const status1 = readHostStatus(work);
    const side = load.heartbeat && existsSync(join(work, "heartbeat.side")) ? readFileSync(join(work, "heartbeat.side"), "utf8") : null;
    const beat = side === null ? null : analyzeHeartbeat(side, { from: eventAt - 100, to: settledAt });
    const starts = load.heartbeat ? countStarts(join(work, "effects.log")) : null;
    const agentAlive = alive(agentPid);
    const observed = {
      agentPid: { before: agentPid, after: agentAlive ? (status1?.sessions[0].pid ?? null) : null },
      runtimeEpoch: { before: runtimeEpoch, after: status1?.sessions[0].runtime_epoch ?? null },
      hostAlive: alive(hostPid),
      kairosdAlive: alive(kairosdPid),
      maxGapMs: beat?.maxGapMs ?? null,
      ticksAfterEvent: beat ? beat.lastAt !== null && beat.lastAt > eventAt + settleMs / 2 : null,
      discontinuities: beat?.discontinuities ?? null,
      starts,
      restartedEpoch: parts.restarted?.epoch ?? null,
      restartReadyMs: parts.restarted ? Math.round(parts.restarted.readyMs) : null,
      startSpawnToReadyMs: Math.round(parts.kairosd.spawnToReadyMs),
      restartSpawnToReadyMs: parts.restarted ? Math.round(parts.restarted.spawnToReadyMs) : null,
    };

    const checks = [];
    const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    if (spec.layer === "ui" || spec.layer === "coordinator") {
      check("agent PID unchanged and alive", agentAlive && observed.agentPid.after === agentPid, `${agentPid} -> ${observed.agentPid.after}`);
      check("runtime_epoch unchanged", observed.runtimeEpoch.after === runtimeEpoch, `${runtimeEpoch} -> ${observed.runtimeEpoch.after}`);
      check("host PID alive", observed.hostAlive, String(hostPid));
      if (beat) {
        check(`heartbeat gap <= ${GAP_LIMIT_MS} ms`, beat.maxGapMs <= GAP_LIMIT_MS, `${beat.maxGapMs} ms`);
        check("heartbeat still advancing after the event", observed.ticksAfterEvent, `last tick ${beat.lastAt - eventAt} ms after event`);
        check("counter continuous", beat.discontinuities === 0, String(beat.discontinuities));
        check("workload started exactly once", starts === 1, String(starts));
      }
      if (spec.layer === "ui") check("coordinator PID unchanged", observed.kairosdAlive, String(kairosdPid));
      if (event === "coordinator-restart") check("restarted coordinator is ready at epoch + 1", observed.restartedEpoch === parts.kairosd.epoch + 1, `${parts.kairosd.epoch} -> ${observed.restartedEpoch}`);
    } else if (spec.layer === "host") {
      check("agent ended with its host (no silent survival claim)", !agentAlive, `agent ${agentPid} alive=${agentAlive}`);
      check("host not restarted", !observed.hostAlive && readHostStatus(work)?.host_pid === hostPid, `host ${hostPid}`);
      check("coordinator unaffected", observed.kairosdAlive, String(kairosdPid));
      if (load.heartbeat) check("no replay: workload started exactly once", starts === 1, String(starts));
    }

    const pass = checks.every((c) => c.ok);
    row = {
      ...base,
      result: pass ? "PASS" : "FAIL",
      expected: spec.layer === "host" ? "agent ends honestly; no restart; no replay" : "agent PID and epoch unchanged; heartbeat gap <= 1 s",
      observed: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ") || "as expected",
      mechanism: MECHANISM[spec.layer],
      metrics: observed,
      checks,
      livenessBasis: beat ? "heartbeat counter + PID + epoch" : "PID + epoch only (no output workload)",
    };
    return row;
  } catch (error) {
    row = { ...base, result: "ERROR", observed: error.message };
    return row;
  } finally {
    await finalizeCoordinatorDiagnostics(diagnostics, async () => {
      // One ordered cleanup: every coordinator this row started, ready or not, exits first;
      // then the UI and host; then any reparented agent; then the folder.
      for (const proc of parts.coordinators) await stopCoordinator(proc);
      for (const p of [parts.ui, parts.host]) killGroup(p);
      await Promise.all([parts.ui, parts.host].filter(Boolean).map((p) => Promise.race([p.exited, sleep(2_000)])));
      // The agent may have been reparented when the host died; end it by PID.
      const status = readHostStatus(work);
      for (const s of status?.sessions ?? []) if (alive(s.pid)) process.kill(s.pid, "SIGKILL");
      await sleep(50);
      for (let attempt = 0; ; attempt += 1) {
        try {
          rmSync(dir, { recursive: true, force: true });
          break;
        } catch (error) {
          if (attempt >= 20) {
            process.stderr.write(`kill-matrix: could not remove ${dir}: ${error.code ?? error}\n`);
            break;
          }
          await sleep(50);
        }
      }
    }, row);
  }
}

// ---- launchd mode: real services, the real host (KAI-010 R2) ----

export const KM_LABEL_PREFIX = `${TEST_LABEL_ROOT}km`;
/** SC14: the spike's resume command. It differs from every workload, so a resume can never pass for a replay. */
const RESUME_ARGV = ["/bin/sh", "-c", "echo resumed-generation; exec sleep 600"];
/** Pairs installed by rows still running, so a signal handler can boot them out. */
export const activePairs = new Set();
let launchdRows = 0;

const LAUNCHD_MECHANISM = {
  ui: "UI holds only a KSP connection; the agent runs under the host job's session keeper, not under the UI",
  coordinator: "kairosd and the host are separate launchd jobs; stopping kairosd's job never reaches the host, which keeps draining the PTY (M13 section 6.1, R5)",
  host: "The host job has KeepAlive false: its death ends its agents and nothing restarts or replays them (M13 section 6, R6)",
};

// The agent runs under the host's launchd job, which cannot read the repo in
// ~/Documents (see stageKairosd), so the heartbeat script runs from the row's folder.
function launchdArgv(workload, work) {
  if (workload === "vim") return ["/usr/bin/vim", "-u", "NONE", "-N", join(work, "scratch.txt")];
  if (workload === "codex") return null;
  const argv = workloadArgv(workload, work);
  if (argv && argv[1] === join(here, "heartbeat.mjs") && existsSync(work)) {
    copyFileSync(argv[1], join(work, "heartbeat.mjs"));
    argv[1] = join(work, "heartbeat.mjs");
  }
  return argv;
}

async function coordinatorReady(support, deadlineMs) {
  const started = performance.now();
  await waitFor(() => existsSync(join(support, "run", "ksp.token")), deadlineMs, "kairosd token");
  const ready = await waitForReady(join(support, "run", "ksp.sock"), readToken(support), { deadlineMs: Math.max(1, deadlineMs - (performance.now() - started)) });
  ready.client.close();
  // kairosd logs its version at startup step 1; the latest such line is the running build.
  const log = existsSync(join(support, "logs", "kairosd.log")) ? readFileSync(join(support, "logs", "kairosd.log"), "utf8") : "";
  const version = log.split("\n").filter((l) => l.includes('"name":"singleton_lock"')).map((l) => JSON.parse(l).version).at(-1) ?? null;
  return { epoch: ready.hello.body.daemon_epoch, version, ms: performance.now() - started };
}

async function withKsp(support, fn) {
  const c = await connect(join(support, "run", "ksp.sock"), { timeoutMs: 5_000 });
  try {
    // terminal.stream lets the row attach (M4 section 5); without it attach answers E_CAPABILITY_REQUIRED.
    const hello = await c.request("hello", helloBody(readToken(support), { capabilities: ["terminal.stream"], client: { name: "kill-matrix", version: "0.0.0" } }));
    if (!hello.ok) throw new Error(`hello: ${hello.error.code}`);
    return await fn(c);
  } finally {
    c.close();
  }
}

/** Rows only the launchd mode can run, outside the R3 event list. */
const LAUNCHD_EVENTS = {
  // SC9: a newer coordinator from a new runtime folder (M13 section 7 rule U4).
  "coordinator-upgrade": { layer: "coordinator", automated: true },
};

async function runLaunchdRow({ event, workload, warmupMs, settleMs, root, hostBin }) {
  const spec = EVENTS[event] ?? LAUNCHD_EVENTS[event];
  const base = { event, workload, layer: spec?.layer ?? "unknown", mode: "launchd", host: "rust" };
  if (!spec || !WORKLOADS[workload]) return { ...base, result: "ERROR", observed: "unknown event or workload" };
  if (!spec.automated) return { ...base, result: "HUMAN", expected: "measured drill", observed: spec.why };
  if (workload === "codex") return { ...base, result: "NEEDS-CODEX", expected: "-", observed: "a real Codex session needs Codex installed and signed in; run by hand (KAI-010 R4)" };
  if (!hostBin || !existsSync(hostBin)) return { ...base, result: "ERROR", observed: `no host binary at ${hostBin} (--host-bin, or cargo build --release --locked -p kairos-pty)` };

  // The real path: /var is a symlink, and a script compares argv[1] with its own resolved URL.
  const dir = realpathSync(mkdtempSync(join(root, "L-")));
  const work = join(dir, "w");
  mkdirSync(work);
  const pair = new ServicePair({ root: dir, prefix: KM_LABEL_PREFIX, tag: `${process.pid}-${(launchdRows += 1)}`, hostBin, kairosdMain: stageKairosd(repo, join(dir, "kairosd")) });
  activePairs.add(pair);
  const parts = {};
  let agentPid = null;
  try {
    pair.install();
    const first = await coordinatorReady(pair.support, READY_GUARD_MS);
    const created = await withKsp(pair.support, (c) =>
      c.request("session.create", { command_id: `km-${pair.labels.kairosd}`, argv: launchdArgv(workload, work), cwd: work, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", HOME: work }, cols: 80, rows: 24, task_id: "KAI-010", agent_id: "kill-matrix", resume_argv: RESUME_ARGV }),
    );
    if (!created.ok) throw new Error(`session.create: ${created.error.code} ${created.error.message}`);
    const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
    const hostPid = await waitFor(() => pair.pid("host"), 5_000, "the host job's PID");
    agentPid = await waitFor(() => agentsOf(hostPid)[0], 5_000, "the agent, under the host's session keeper");
    const keeperPid = parentOf(agentPid);
    const kairosdPid = pair.pid("kairosd");
    const services = { kairosdPpid: parentOf(kairosdPid), hostPpid: parentOf(hostPid) };
    parts.ui = spawnDetached([process.execPath, join(here, "client", "ui-stub.mjs"), "--support", pair.support], true);
    await waitFor(() => parts.ui.output().includes('"attached"'), 5_000, "UI attach");
    await sleep(warmupMs);

    const eventAt = Date.now();
    let restarted = null;
    switch (event) {
      case "view-close": parts.ui.child.kill("SIGUSR1"); break;
      case "ui-quit": parts.ui.child.kill("SIGTERM"); break;
      case "ui-kill": parts.ui.child.kill("SIGKILL"); break;
      case "ui-crash": parts.ui.child.kill("SIGABRT"); break;
      case "coordinator-stop":
        pair.kill("kairosd", "SIGTERM");
        await waitFor(() => !alive(kairosdPid), 5_000, "kairosd to stop");
        break;
      case "coordinator-kill": pair.kill("kairosd", "SIGKILL"); break;
      case "coordinator-restart":
        pair.kickstart("kairosd", { restart: true });
        restarted = await coordinatorReady(pair.support, READY_GUARD_MS);
        break;
      case "host-kill": pair.kill("host", "SIGKILL"); break;
      case "coordinator-upgrade": {
        // The new folder carries a newer version, so the upgrade is visible in what kairosd reports.
        const v2 = stageKairosd(repo, join(dir, "kairosd-v2"));
        const manifest = join(dir, "kairosd-v2", "package.json");
        const pkg = JSON.parse(readFileSync(manifest, "utf8"));
        writeFileSync(manifest, `${JSON.stringify({ ...pkg, version: `${pkg.version}-sc9` }, null, 2)}\n`);
        pair.activateKairosd(v2);
        restarted = await coordinatorReady(pair.support, READY_GUARD_MS);
        break;
      }
      default: throw new Error(`no automation for ${event}`);
    }
    await sleep(settleMs);
    const settledAt = Date.now();

    const side = WORKLOADS[workload].heartbeat && existsSync(join(work, "heartbeat.side")) ? readFileSync(join(work, "heartbeat.side"), "utf8") : null;
    const beat = side === null ? null : analyzeHeartbeat(side, { from: eventAt - 100, to: settledAt });
    const starts = WORKLOADS[workload].heartbeat ? countStarts(join(work, "effects.log")) : null;
    const agentAlive = alive(agentPid);
    const hostPidAfter = pair.pid("host");
    const kairosdPidAfterSettle = pair.pid("kairosd");
    // A stopped kairosd stays down (clean exit); a killed one comes back from launchd (KeepAlive).
    let relaunchedByLaunchd = null;
    if (event === "coordinator-kill") {
      relaunchedByLaunchd = await waitFor(() => {
        const pid = pair.pid("kairosd");
        return pid && pid !== kairosdPid ? pid : null;
      }, 15_000, "launchd to relaunch kairosd").catch(() => null);
    }
    const stoppedStayedDown = event === "coordinator-stop" ? kairosdPidAfterSettle === null : null;
    if (event === "coordinator-stop") pair.kickstart("kairosd");
    // Every row ends with a ready coordinator reading the host's sessions (adoption, M1 section 7).
    const after = restarted ?? (await coordinatorReady(pair.support, READY_GUARD_MS));
    const readView = () => withKsp(pair.support, async (c) => (await c.request("session.list")).body.sessions.find((x) => x.session_id === key.session_id) ?? null);
    let view = await readView();
    // After a host death kairosd retries the link for 5 s (M1 section 6.1) before it marks sessions.
    let hostLossReportedMs = null;
    if (spec.layer === "host") {
      for (let i = 0; i < 150 && view?.state === "running"; i += 1) {
        await sleep(100);
        view = await readView();
      }
      hostLossReportedMs = view?.state === "running" ? null : Date.now() - eventAt;
    }
    // SC14: after the host death, an explicit resume starts runtime_epoch + 1 on a host launchd starts again
    // only because kairosd asked (kickstart); nothing restarted it before.
    let resumed = null;
    if (spec.layer === "host" && view && view.state !== "running") {
      const hostBeforeResume = pair.pid("host");
      const res = await withKsp(pair.support, (c) => c.request("session.resume", { command_id: `km-resume-${pair.labels.kairosd}`, session_id: key.session_id }));
      const rows = await withKsp(pair.support, async (c) => (await c.request("session.list")).body.sessions.filter((x) => x.session_id === key.session_id));
      resumed = { ok: res.ok, key: res.ok ? res.body : null, error: res.ok ? null : res.error.code, hostBeforeResume, hostAfterResume: pair.pid("host"), generations: rows.map((x) => [x.runtime_epoch, x.state]).sort() };
    }
    const observed = {
      agentPid: { before: agentPid, alive: agentAlive },
      keeperPid: { before: keeperPid, alive: alive(keeperPid) },
      runtimeEpoch: { before: key.runtime_epoch, after: view?.runtime_epoch ?? null },
      stateAfter: view?.state ?? null,
      hostLossReportedMs,
      remediation: view?.remediation ?? null,
      resumed,
      hostPid: { before: hostPid, after: hostPidAfter },
      kairosdPid: { before: kairosdPid, afterSettle: kairosdPidAfterSettle, relaunchedByLaunchd },
      daemonEpoch: { first: first.epoch, after: after.epoch },
      services,
      maxGapMs: beat?.maxGapMs ?? null,
      ticksAfterEvent: beat ? beat.lastAt !== null && beat.lastAt > eventAt + settleMs / 2 : null,
      discontinuities: beat?.discontinuities ?? null,
      starts,
      startReadyMs: Math.round(first.ms),
      restartReadyMs: restarted ? Math.round(restarted.ms) : null,
    };

    const checks = [];
    const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    check("both daemons are launchd jobs (parent PID 1)", services.kairosdPpid === 1 && services.hostPpid === 1, JSON.stringify(services));
    if (WORKLOADS[workload].heartbeat) check("the heartbeat ran and left its side file", beat !== null && starts !== null && starts > 0, `side file ${side === null ? "missing" : "present"}, starts ${starts}`);
    if (spec.layer === "ui" || spec.layer === "coordinator") {
      check("agent PID alive", agentAlive, String(agentPid));
      check("host job PID unchanged", hostPidAfter === hostPid, `${hostPid} -> ${hostPidAfter}`);
      check("kairosd still sees the session running at the same runtime_epoch", view?.state === "running" && view.runtime_epoch === key.runtime_epoch, `${view?.state} epoch ${view?.runtime_epoch}`);
      if (beat) {
        check(`heartbeat gap <= ${GAP_LIMIT_MS} ms`, beat.maxGapMs <= GAP_LIMIT_MS, `${beat.maxGapMs} ms`);
        check("heartbeat still advancing after the event", observed.ticksAfterEvent, `last tick ${beat.lastAt - eventAt} ms after event`);
        check("counter continuous", beat.discontinuities === 0, String(beat.discontinuities));
        check("workload started exactly once", starts === 1, String(starts));
      }
      if (spec.layer === "ui") check("kairosd PID unchanged", kairosdPidAfterSettle === kairosdPid, `${kairosdPid} -> ${kairosdPidAfterSettle}`);
      if (event === "coordinator-stop") check("a stopped kairosd stays down (clean exit; KeepAlive restarts only failures)", stoppedStayedDown, String(kairosdPidAfterSettle));
      if (event === "coordinator-kill") check("launchd relaunched the killed kairosd", relaunchedByLaunchd !== null, String(relaunchedByLaunchd));
      if (spec.layer === "coordinator") check("the next kairosd is at a higher daemon_epoch", after.epoch > first.epoch, `${first.epoch} -> ${after.epoch}`);
      if (event === "coordinator-upgrade") {
        const command = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pair.pid("kairosd"))], { encoding: "utf8" }).stdout;
        observed.upgradedFrom = command.includes(join(dir, "kairosd-v2")) ? "kairosd-v2" : command.trim();
        check("SC9: kairosd now runs from the new runtime folder", observed.upgradedFrom === "kairosd-v2", observed.upgradedFrom);
        check("SC9: kairosd's version moved", String(after.version ?? "").endsWith("-sc9"), String(after.version));
      }
    } else if (spec.layer === "host") {
      check("agent ended with its host (no silent survival claim)", !agentAlive, `agent ${agentPid} alive=${agentAlive}`);
      check("host job not restarted", hostPidAfter === null, String(hostPidAfter));
      check("kairosd unaffected", kairosdPidAfterSettle === kairosdPid, String(kairosdPidAfterSettle));
      check("SC5: the record survives with remediation", Boolean(view?.remediation), String(view?.remediation));
      check("SC14: an explicit resume starts runtime_epoch + 1 under the same session", resumed?.ok && resumed.key?.session_id === key.session_id && resumed.key?.runtime_epoch === key.runtime_epoch + 1, JSON.stringify(resumed));
      check("SC14: the host job ran only after the resume asked for it", resumed?.hostBeforeResume === null && resumed?.hostAfterResume !== null && resumed?.hostAfterResume !== hostPid, JSON.stringify(resumed && { before: resumed.hostBeforeResume, after: resumed.hostAfterResume }));
      check("SC14: two generations, the new one running", JSON.stringify(resumed?.generations) === JSON.stringify([[key.runtime_epoch, view?.state], [key.runtime_epoch + 1, "running"]]), JSON.stringify(resumed?.generations));
      check("kairosd stops reporting the session running within 15 s", view?.state !== "running", `${view?.state}${hostLossReportedMs === null ? "" : ` after ${hostLossReportedMs} ms`}${view?.remediation ? `: ${view.remediation}` : ""}`);
      if (starts !== null) check("no replay: workload started exactly once", starts === 1, String(starts));
    }
    const pass = checks.every((c) => c.ok);
    return {
      ...base,
      result: pass ? "PASS" : "FAIL",
      expected: spec.layer === "host" ? "agent ends honestly; host not restarted; no replay" : "agent alive, same session and epoch; heartbeat gap <= 1 s",
      observed: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ") || "as expected",
      mechanism: LAUNCHD_MECHANISM[spec.layer],
      metrics: observed,
      checks,
      livenessBasis: beat ? "heartbeat counter + PID + session epoch via kairosd" : "PID + session epoch via kairosd (no output workload)",
    };
  } catch (error) {
    return { ...base, result: "ERROR", observed: error.message };
  } finally {
    killGroup(parts.ui);
    const left = pair.uninstall();
    activePairs.delete(pair);
    if (left.length) process.stderr.write(`kill-matrix: STILL LOADED after bootout: ${left.join(", ")}\n`);
    killIfUnder(agentPid, dir);
    // Anything still running from this row's folder (a reparented agent, a heartbeat) ends here.
    const stray = spawnSync("pgrep", ["-f", dir], { encoding: "utf8" }).stdout.trim();
    for (const pid of stray ? stray.split("\n") : []) spawnSync("kill", ["-9", pid]);
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Boots out every kill-matrix test unit, from this run or an earlier one that died hard. */
export function bootoutKillMatrixUnits() {
  for (const pair of activePairs) pair.uninstall();
  activePairs.clear();
  return [...bootout(testUnits(KM_LABEL_PREFIX)), ...bootout(testUnits(NAIVE_LABEL_PREFIX))];
}

// ---- SC10 hazard pair: the naive single-job setup first, then the two-unit design ----

export const NAIVE_LABEL_PREFIX = `${TEST_LABEL_ROOT}km-naive`;

/**
 * SC10, macOS: "stopping the coordinator's job does not kill the host". The
 * naive setup puts the host inside kairosd's own launchd job: one job runs
 * `sh -c 'host ... & exec node kairosd ...'`, so the host shares the job's
 * process group. When kairosd's job stops, launchd's process-group cleanup
 * (AbandonProcessGroup false, the default) should take the host and its agent
 * with it. This row PASSES when that hazard shows; the two-unit row then
 * shows the fix. A naive row that cannot show the hazard FAILS, because the
 * pair would then prove nothing.
 */
async function runNaiveStopRow({ workload, warmupMs, settleMs, root, hostBin, abandon = false }) {
  // `abandon` is the control: the same naive job with AbandonProcessGroup true. If the host then
  // survives, launchd's process-group cleanup is what killed it in the hazard row.
  const base = { event: "coordinator-stop", workload, layer: "coordinator", mode: "launchd", host: "rust", topology: abandon ? "naive single job, AbandonProcessGroup true (SC10 control)" : "naive single job (SC10 hazard)" };
  if (!hostBin || !existsSync(hostBin)) return { ...base, result: "ERROR", observed: `no host binary at ${hostBin}` };
  const dir = realpathSync(mkdtempSync(join(root, "N-")));
  const work = join(dir, "w");
  const support = join(dir, "s");
  mkdirSync(work);
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 });
  mkdirSync(join(support, "logs"), { recursive: true, mode: 0o700 });
  mkdirSync(join(dir, "bin"));
  const host = join(dir, "bin", "kairos-pty");
  copyFileSync(hostBin, host);
  // The host starts before kairosd, so the token exists first; kairosd reads it (M1 section 4.4).
  writeFileSync(join(support, "run", "pty.token"), createHash("sha256").update(`${process.pid}-${Date.now()}-${Math.random()}`).digest("hex"), { mode: 0o600 });
  const kairosdMain = stageKairosd(repo, join(dir, "kairosd"));
  const label = `${NAIVE_LABEL_PREFIX}.${process.pid}-${(launchdRows += 1)}.kairosd`;
  const file = join(dir, `${label}.plist`);
  writeFileSync(
    file,
    plist({
      label,
      args: [
        "/bin/sh",
        "-c",
        '"$1" --endpoint "$2" --token-file "$3" --model none --log-file "$4" & exec "$5" "$6" --support "$7"',
        "naive-kairosd",
        host,
        join(support, "run", "pty.sock"),
        join(support, "run", "pty.token"),
        join(support, "logs", "kairos-pty.log"),
        process.execPath,
        kairosdMain,
        support,
      ],
      runAtLoad: true,
      keepAlive: true,
      throttle: 5,
      abandonProcessGroup: abandon,
      stderr: join(support, "logs", "kairosd.stderr.log"),
    }),
  );
  const unit = { uninstall: () => bootout([label]) };
  activePairs.add(unit);
  let agentPid = null;
  let hostPid = null;
  try {
    const boot = launchctl(["bootstrap", `gui/${process.getuid()}`, file]);
    if (boot.status !== 0) throw new Error(`launchctl bootstrap failed: ${(boot.stderr || boot.stdout).trim()}`);
    await coordinatorReady(support, READY_GUARD_MS);
    const created = await withKsp(support, (c) =>
      c.request("session.create", { command_id: `naive-${label}`, argv: launchdArgv(workload, work), cwd: work, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", HOME: work }, cols: 80, rows: 24, task_id: "KAI-010", agent_id: "sc10-naive", resume_argv: null }),
    );
    if (!created.ok) throw new Error(`session.create: ${created.error.code} ${created.error.message}`);
    const kairosdPid = jobPid(label);
    hostPid = await waitFor(() => childrenOf(kairosdPid).find((pid) => spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.startsWith(host)), 5_000, "the host inside kairosd's job");
    agentPid = await waitFor(() => agentsOf(hostPid)[0], 5_000, "the agent, under the host's session keeper");
    const keeperPid = parentOf(agentPid);
    const topology = { kairosdPpid: parentOf(kairosdPid), hostPpid: parentOf(hostPid), hostSharesJobGroup: pgidOf(hostPid) === pgidOf(kairosdPid) };
    await sleep(warmupMs);

    const eventAt = Date.now();
    launchctl(["kill", "SIGTERM", `gui/${process.getuid()}/${label}`]);
    await waitFor(() => !alive(kairosdPid), 5_000, "kairosd to stop");
    await sleep(settleMs);
    const side = WORKLOADS[workload].heartbeat && existsSync(join(work, "heartbeat.side")) ? readFileSync(join(work, "heartbeat.side"), "utf8") : null;
    const beat = side === null ? null : analyzeHeartbeat(side, { from: eventAt - 100, to: Date.now() });
    const observed = { topology, hostAlive: alive(hostPid), agentAlive: alive(agentPid), keeperAlive: alive(keeperPid), hostPid, agentPid, keeperPid, kairosdPid, maxGapMs: beat?.maxGapMs ?? null, ticksAfterEvent: beat ? beat.lastAt !== null && beat.lastAt > eventAt + settleMs / 2 : null };
    const checks = [];
    const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    check("naive topology: the host runs inside kairosd's job and process group", topology.kairosdPpid === 1 && topology.hostPpid === kairosdPid && topology.hostSharesJobGroup, JSON.stringify(topology));
    if (abandon) {
      check("control: with AbandonProcessGroup the host outlives the job", observed.hostAlive, `host ${hostPid} alive=${observed.hostAlive}`);
      check("control: and so does the agent", observed.agentAlive, `agent ${agentPid} alive=${observed.agentAlive}`);
    } else {
      check("hazard shown: stopping kairosd's job killed the host", !observed.hostAlive, `host ${hostPid} alive=${observed.hostAlive}`);
      check("hazard shown: the agent died with it", !observed.agentAlive, `agent ${agentPid} alive=${observed.agentAlive}`);
      if (beat) check("hazard shown: the heartbeat stopped", !observed.ticksAfterEvent, `last tick ${beat.lastAt - eventAt} ms after the stop`);
    }
    const pass = checks.every((c) => c.ok);
    return {
      ...base,
      result: pass ? "PASS" : "FAIL",
      expected: abandon ? "the same naive job with AbandonProcessGroup keeps the host: the cleanup is the mechanism" : "the naive single job loses the host and the agent when kairosd's job stops",
      observed: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ") || (abandon ? "control as expected" : "hazard shown as expected"),
      mechanism: "launchd process-group cleanup of kairosd's job reaches a host started inside it (M13 section 6.1: hence two jobs)",
      metrics: observed,
      checks,
    };
  } catch (error) {
    return { ...base, result: "ERROR", observed: error.message };
  } finally {
    const left = unit.uninstall();
    activePairs.delete(unit);
    if (left.length) process.stderr.write(`kill-matrix: STILL LOADED after bootout: ${left.join(", ")}\n`);
    for (const pid of [agentPid, hostPid]) killIfUnder(pid, dir);
    const stray = spawnSync("pgrep", ["-f", dir], { encoding: "utf8" }).stdout.trim();
    for (const pid of stray ? stray.split("\n") : []) spawnSync("kill", ["-9", pid]);
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * SIGKILLs a saved PID only while its command line still names this row's
 * folder, so a reused PID is never hit (KAI-012 review of e95dcd1). An agent
 * whose command names no path, like /bin/sh, is left to the host's own end.
 */
function killIfUnder(pid, dir) {
  if (!pid || !alive(pid)) return;
  const command = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout;
  if (command.includes(dir)) spawnSync("kill", ["-9", String(pid)]);
}

function pgidOf(pid) {
  return Number(spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()) || null;
}

// ---- M1 section 5.4 under launchd: the crash-loop bound ----

/**
 * M1 section 5.4: launchd has no restart limit, so kairosd bounds itself. At
 * 5 unclean starts within 10 minutes it logs the fault and exits 0, and
 * launchd's KeepAlive { SuccessfulExit: false } then leaves it down. The row
 * SIGKILLs kairosd until it stays down. It checks that the fault came on the
 * 5th unclean start, and that the host, the agent, and the heartbeat never
 * noticed.
 */
export async function runCrashLoopRow({ root, hostBin }) {
  const base = { event: "coordinator-kill x5 (crash loop)", workload: "heartbeat", layer: "coordinator", mode: "launchd", host: "rust", topology: "M1 section 5.4 crash-loop bound" };
  if (!hostBin || !existsSync(hostBin)) return { ...base, result: "ERROR", observed: `no host binary at ${hostBin}` };
  const dir = realpathSync(mkdtempSync(join(root, "C-")));
  const work = join(dir, "w");
  mkdirSync(work);
  const pair = new ServicePair({ root: dir, prefix: KM_LABEL_PREFIX, tag: `${process.pid}-${(launchdRows += 1)}`, hostBin, kairosdMain: stageKairosd(repo, join(dir, "kairosd")) });
  activePairs.add(pair);
  try {
    pair.install();
    await coordinatorReady(pair.support, READY_GUARD_MS);
    const created = await withKsp(pair.support, (c) => c.request("session.create", { command_id: `crash-${pair.labels.kairosd}`, argv: launchdArgv("heartbeat", work), cwd: work, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", HOME: work }, cols: 80, rows: 24, task_id: "KAI-010", agent_id: "crash-loop", resume_argv: null }));
    if (!created.ok) throw new Error(`session.create: ${created.error.code} ${created.error.message}`);
    const hostPid = await waitFor(() => pair.pid("host"), 5_000, "the host job's PID");
    const agentPid = await waitFor(() => agentsOf(hostPid)[0], 5_000, "the agent, under the host's session keeper");
    const startedAt = Date.now();
    const kills = [];
    for (let n = 1; n <= 8; n += 1) {
      const pid = pair.pid("kairosd");
      if (!pid) break;
      pair.kill("kairosd", "SIGKILL");
      // launchd's ThrottleInterval (5 s) spaces relaunches; give each up to 12 s.
      const next = await waitFor(() => {
        const p = pair.pid("kairosd");
        return p && p !== pid ? p : null;
      }, 12_000, "a relaunch").catch(() => null);
      if (next) await coordinatorReady(pair.support, READY_GUARD_MS).catch(() => null);
      kills.push({ n, killed: pid, relaunched: next });
      if (!next) break;
    }
    await sleep(6_000); // Longer than ThrottleInterval: a relaunch now would show.
    const log = existsSync(join(pair.support, "logs", "kairosd.log")) ? readFileSync(join(pair.support, "logs", "kairosd.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    const fault = log.find((l) => l.event === "crash_loop.fault");
    const unclean = log.filter((l) => l.event === "crash_loop.unclean_start").map((l) => l.count);
    const side = existsSync(join(work, "heartbeat.side")) ? readFileSync(join(work, "heartbeat.side"), "utf8") : null;
    const beat = side === null ? null : analyzeHeartbeat(side, { from: startedAt, to: Date.now() });
    const observed = { kills, unclean, fault: fault ?? null, kairosdAfter: pair.pid("kairosd"), hostPid: { before: hostPid, after: pair.pid("host") }, agentAlive: alive(agentPid), maxGapMs: beat?.maxGapMs ?? null, starts: countStarts(join(work, "effects.log")) };
    const checks = [];
    const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    check("launchd relaunched kairosd after kills 1 to 4", kills.slice(0, 4).every((k) => k.relaunched), JSON.stringify(kills));
    check("kairosd faulted on its 5th unclean start (crash_loop.fault count 5)", fault?.count === 5 && JSON.stringify(unclean) === "[1,2,3,4]", JSON.stringify({ unclean, fault }));
    check("after the fault's clean exit, launchd left kairosd down", observed.kairosdAfter === null, String(observed.kairosdAfter));
    check("the host job never changed", observed.hostPid.after === hostPid, JSON.stringify(observed.hostPid));
    check("the agent and its heartbeat never noticed", observed.agentAlive && beat !== null && beat.maxGapMs <= GAP_LIMIT_MS && observed.starts === 1, JSON.stringify({ alive: observed.agentAlive, gap: beat?.maxGapMs, starts: observed.starts }));
    const pass = checks.every((c) => c.ok);
    return {
      ...base,
      result: pass ? "PASS" : "FAIL",
      expected: "4 relaunches, then a logged fault and a clean exit that launchd does not relaunch; host and agent untouched",
      observed: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ") || "as expected",
      mechanism: "kairosd counts unclean starts in run/kairosd.crash-count and exits 0 at 5 in 10 min (M1 section 5.4); KeepAlive restarts only failures",
      metrics: observed,
      checks,
    };
  } catch (error) {
    return { ...base, result: "ERROR", observed: error.message };
  } finally {
    const left = pair.uninstall();
    activePairs.delete(pair);
    if (left.length) process.stderr.write(`kill-matrix: STILL LOADED after bootout: ${left.join(", ")}\n`);
    const stray = spawnSync("pgrep", ["-f", dir], { encoding: "utf8" }).stdout.trim();
    for (const pid of stray ? stray.split("\n") : []) spawnSync("kill", ["-9", pid]);
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- SC4: adoption by identity, under launchd ----

/**
 * SC4 (M1 section 7): adoption is by session_id and runtime_epoch, never PID.
 * While kairosd is stopped, an interloper controller on the host link ends
 * runtime 1, starts the same session_id at runtime 2, releases runtime 1, and
 * starts a session kairosd never made. A coordinator that adopted by session
 * or by PID would take runtime 2 as its own. kairosd must instead mark its
 * runtime-1 record orphaned (row 5) and send runtime 2 nothing. It must not
 * adopt or end the unknown session (row 12 "never terminate"; its unmanaged
 * record is not built in the spike). And it must refuse attaches at
 * unrecorded epochs with E_STALE_EPOCH.
 */
export async function runSc4Row({ warmupMs, root, hostBin }) {
  const base = { event: "coordinator-stop + host rewritten", workload: "idle-shell", layer: "coordinator", mode: "launchd", host: "rust", topology: "SC4 adoption by identity" };
  if (!hostBin || !existsSync(hostBin)) return { ...base, result: "ERROR", observed: `no host binary at ${hostBin}` };
  const dir = realpathSync(mkdtempSync(join(root, "I-")));
  const work = join(dir, "w");
  mkdirSync(work);
  const pair = new ServicePair({ root: dir, prefix: KM_LABEL_PREFIX, tag: `${process.pid}-${(launchdRows += 1)}`, hostBin, kairosdMain: stageKairosd(repo, join(dir, "kairosd")) });
  activePairs.add(pair);
  let interloper = null;
  try {
    pair.install();
    await coordinatorReady(pair.support, READY_GUARD_MS);
    const created = await withKsp(pair.support, (c) => c.request("session.create", { command_id: `sc4-${pair.labels.kairosd}`, argv: ["/bin/sh"], cwd: work, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", HOME: work }, cols: 80, rows: 24, task_id: "KAI-010", agent_id: "sc4", resume_argv: null }));
    if (!created.ok) throw new Error(`session.create: ${created.error.code} ${created.error.message}`);
    const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
    const hostPid = await waitFor(() => pair.pid("host"), 5_000, "the host job's PID");
    await sleep(warmupMs);
    const kairosdPid = pair.pid("kairosd");
    pair.kill("kairosd", "SIGTERM");
    await waitFor(() => !alive(kairosdPid), 5_000, "kairosd to stop");

    // The interloper, as a controller at a higher epoch than kairosd ever used.
    const { connectHost } = await import(pathToFileURL(KAIROSD.replace(/main\.js$/, "host-link.js")).href);
    const token = readFileSync(join(pair.support, "run", "pty.token"), "utf8").trim();
    interloper = await connectHost(join(pair.support, "run", "pty.sock"), { token, controllerEpoch: 1_000, version: "sc4-interloper" }, { onEvent: () => {}, onBinary: () => {} });
    const hostCall = async (type, body) => {
      const res = await interloper.request(type, body);
      if (!res.ok) throw new Error(`interloper ${type}: ${res.error.code} ${res.error.message}`);
      return res.body;
    };
    const hostRows = async () => (await hostCall("session.list", {})).sessions;
    await hostCall("pty.terminate", { ...key, grace_ms: 200 });
    await waitFor(async () => (await hostRows()).some((r) => r.session_id === key.session_id && r.runtime_epoch === key.runtime_epoch && r.state === "exited"), 5_000, "runtime 1 to exit");
    const spawnBody = (k) => ({ ...k, cols: 80, rows: 24, argv: ["/bin/sh", "-c", "exec sleep 600"], cwd: work, env: { PATH: "/usr/bin:/bin", TERM: "xterm-256color", PWD: work }, lease_gen: 1, model: null });
    const impostor = { session_id: key.session_id, runtime_epoch: key.runtime_epoch + 1 };
    const stranger = { session_id: randomUUID(), runtime_epoch: 1 };
    await hostCall("pty.spawn", spawnBody(impostor));
    await hostCall("session.release", key);
    await hostCall("pty.spawn", spawnBody(stranger));
    const rewritten = await hostRows();
    const rowOf = (rows, k) => rows.find((r) => r.session_id === k.session_id && r.runtime_epoch === k.runtime_epoch);
    const impostorPid = rowOf(rewritten, impostor)?.pid ?? null;
    const strangerPid = rowOf(rewritten, stranger)?.pid ?? null;
    const impostorLease = rowOf(rewritten, impostor)?.lease_gen;
    interloper.close();
    interloper = null;

    pair.kickstart("kairosd");
    const after = await coordinatorReady(pair.support, READY_GUARD_MS);
    await sleep(500);
    const result = await withKsp(pair.support, async (c) => ({
      list: (await c.request("session.list")).body.sessions,
      staleNext: await c.request("session.attach", { ...impostor, after_seq: null, view_id: "sc4" }),
      staleFar: await c.request("session.attach", { session_id: key.session_id, runtime_epoch: 99, after_seq: null, view_id: "sc4" }),
    }));
    const mine = rowOf(result.list, key);
    // A second controller look at the host, after kairosd adopted, to see what kairosd sent.
    interloper = await connectHost(join(pair.support, "run", "pty.sock"), { token, controllerEpoch: 2_000, version: "sc4-check" }, { onEvent: () => {}, onBinary: () => {} });
    const final = (await interloper.request("session.list", {})).body.sessions;
    interloper.close();
    interloper = null;
    const observed = {
      key,
      hostPid: { before: hostPid, after: pair.pid("host") },
      impostor: { pid: impostorPid, keeper: parentOf(impostorPid), keeperAlive: alive(parentOf(impostorPid)), alive: alive(impostorPid), state: rowOf(final, impostor)?.state ?? null, leaseBefore: impostorLease, leaseAfter: rowOf(final, impostor)?.lease_gen ?? null },
      stranger: { pid: strangerPid, keeper: parentOf(strangerPid), keeperAlive: alive(parentOf(strangerPid)), alive: alive(strangerPid), state: rowOf(final, stranger)?.state ?? null, listedByKairosd: result.list.some((r) => r.session_id === stranger.session_id) },
      record: { state: mine?.state ?? null, remediation: mine?.remediation ?? null },
      staleNext: result.staleNext.ok ? "accepted" : result.staleNext.error.code,
      staleFar: result.staleFar.ok ? "accepted" : result.staleFar.error.code,
      daemonEpoch: after.epoch,
    };
    const checks = [];
    const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
    check("row 5: kairosd's runtime-1 record is orphaned, naming the other epoch", observed.record.state === "orphaned" && /epoch 2/.test(observed.record.remediation ?? ""), JSON.stringify(observed.record));
    check("kairosd never claimed runtime 2: it is not in kairosd's list", !rowOf(result.list, impostor), JSON.stringify(result.list.map((r) => [r.runtime_epoch, r.state])));
    check("row 5: no command reached runtime 2 (still running, lease_gen unchanged)", observed.impostor.alive && observed.impostor.state === "running" && observed.impostor.leaseAfter === observed.impostor.leaseBefore, JSON.stringify(observed.impostor));
    check("row 12: the unknown session was neither adopted nor ended", observed.stranger.alive && observed.stranger.state === "running" && !observed.stranger.listedByKairosd, JSON.stringify(observed.stranger));
    check("stale epochs are refused: attach at runtime 2", observed.staleNext === "E_STALE_EPOCH", observed.staleNext);
    check("stale epochs are refused: attach at runtime 99", observed.staleFar === "E_STALE_EPOCH", observed.staleFar);
    check("the host job kept running throughout", observed.hostPid.after === hostPid, JSON.stringify(observed.hostPid));
    const pass = checks.every((c) => c.ok);
    return {
      ...base,
      result: pass ? "PASS" : "FAIL",
      expected: "adoption by session_id and runtime_epoch only: own record orphaned, the other epoch and the unknown session untouched, stale epochs refused",
      observed: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("; ") || "as expected",
      mechanism: "reconcileWithHost matches by key (M1 section 7); kairosd records hold no PID, so no PID can match",
      metrics: observed,
      checks,
    };
  } catch (error) {
    return { ...base, result: "ERROR", observed: error.message };
  } finally {
    interloper?.close();
    const left = pair.uninstall();
    activePairs.delete(pair);
    if (left.length) process.stderr.write(`kill-matrix: STILL LOADED after bootout: ${left.join(", ")}\n`);
    const stray = spawnSync("pgrep", ["-f", dir], { encoding: "utf8" }).stdout.trim();
    for (const pid of stray ? stray.split("\n") : []) spawnSync("kill", ["-9", pid]);
    await sleep(50);
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * SC10 on macOS: the naive single job shows the hazard; the same job with
 * AbandonProcessGroup shows launchd's group cleanup is the mechanism; then the
 * two-unit design survives the same stop without that key.
 */
export async function runSc10Pair({ workload = "heartbeat", warmupMs = 1_500, settleMs = 2_500, root, hostBin }) {
  const naive = await runNaiveStopRow({ workload, warmupMs, settleMs, root, hostBin });
  const control = await runNaiveStopRow({ workload, warmupMs, settleMs, root, hostBin, abandon: true });
  const twoUnit = await runLaunchdRow({ event: "coordinator-stop", workload, warmupMs, settleMs, root, hostBin });
  return [naive, control, { ...twoUnit, topology: "two units (M13 section 6.1)" }];
}

export function table(rows) {
  const lines = ["| Event | Workload | Mode | Result | Max gap | Observed | Mechanism |", "|---|---|---|---|---|---|---|"];
  for (const r of rows) {
    const gap = r.metrics?.maxGapMs ?? null;
    lines.push(`| ${r.event}${r.topology ? ` (${r.topology})` : ""} | ${r.workload} | ${r.mode}/${r.host} | ${r.result} | ${gap === null ? "-" : `${gap} ms`} | ${r.observed ?? "-"} | ${r.mechanism ?? "-"} |`);
  }
  return lines.join("\n");
}

export function harnessDigest() {
  const hash = createHash("sha256");
  for (const name of ["kill-matrix.mjs", "launchd.mjs", "heartbeat.mjs", "heartbeat-analyze.mjs", "stub-host.mjs", "client/ksp-client.mjs", "client/ui-stub.mjs"]) {
    hash.update(name).update(readFileSync(join(here, name)));
  }
  return `sha256:${hash.digest("hex")}`;
}

export async function resultRecord(rows, { hostKind, mode = "direct" }) {
  const { collectSystemInfo } = await import(pathToFileURL(join(repo, "benchmarks", "result-schema", "system-info.mjs")).href);
  const record = collectSystemInfo({ suite: "service-survival" });
  record.fixtureDigest = harnessDigest();
  const measured = rows.filter((r) => r.metrics?.maxGapMs !== null && r.metrics?.maxGapMs !== undefined);
  record.variance = { method: "none", sampleCount: Math.max(1, measured.length), value: null };
  record.measurements = measured.map((r) => ({
    name: `max_heartbeat_gap.${r.event}.${r.workload}`,
    unit: "ms",
    samples: [r.metrics.maxGapMs],
    labels: { event: r.event, workload: r.workload, result: r.result },
  }));
  record.labels = {
    mode,
    host: mode === "launchd" ? "rust" : hostKind,
    evidence:
      mode === "launchd"
        ? "service rows: kairosd and the Rust host as per-user LaunchAgents under test labels (KAI-010 R2); busy-machine runs are functional, never timing evidence"
        : "harness self-check only: components spawned directly, stub host; not service evidence (KAI-010 R2)",
    rows: String(rows.length),
    passed: String(rows.filter((r) => r.result === "PASS").length),
  };
  return record;
}

function parseArgs(argv) {
  const o = { events: Object.keys(EVENTS), workloads: Object.keys(WORKLOADS), hostKind: "stub", warmupMs: 1_500, settleMs: 2_500, repeat: 1, out: null, maxMinutes: 60, mode: "direct", hostBin: join(repo, "target", "release", "kairos-pty") };
  for (let i = 0; i < argv.length; i += 1) {
    const v = argv[i + 1];
    switch (argv[i]) {
      case "--events": o.events = v.split(","); i += 1; break;
      case "--workloads": o.workloads = v.split(","); i += 1; break;
      case "--host": o.hostKind = v; i += 1; break;
      case "--warmup-ms": o.warmupMs = Number(v); i += 1; break;
      case "--settle-ms": o.settleMs = Number(v); i += 1; break;
      case "--repeat": o.repeat = Number(v); i += 1; break;
      case "--out": o.out = v; i += 1; break;
      case "--mode": o.mode = v; i += 1; break;
      case "--host-bin": o.hostBin = v; i += 1; break;
      case "--max-minutes": o.maxMinutes = Number(v); i += 1; break;
      case "--sc10": o.sc10 = true; o.mode = "launchd"; break;
      case "--sc9": o.sc9 = true; o.mode = "launchd"; break;
      case "--sc4": o.sc4 = true; o.mode = "launchd"; break;
      case "--crash-loop": o.crashLoop = true; o.mode = "launchd"; break;
      default: throw new Error(`kill-matrix: unknown argument ${argv[i]}`);
    }
  }
  return o;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const o = parseArgs(process.argv.slice(2));
  const root = mkdtempSync(join(tmpdir(), "km-"));
  if (o.mode === "launchd") {
    const stale = bootoutKillMatrixUnits();
    if (stale.length) process.stderr.write(`kill-matrix: could not boot out stale test units: ${stale.join(", ")}\n`);
    // Every way out of this process boots out its units: signals, an uncaught throw, the watchdog,
    // and a normal exit. Only SIGKILL escapes; the next run's stale sweep covers that.
    const sweep = () => {
      bootoutKillMatrixUnits();
      const stray = spawnSync("pgrep", ["-f", root], { encoding: "utf8" }).stdout.trim();
      for (const pid of stray ? stray.split("\n") : []) spawnSync("kill", ["-9", pid]);
      rmSync(root, { recursive: true, force: true });
    };
    process.on("exit", sweep);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => process.exit(130));
    process.on("uncaughtException", (error) => {
      process.stderr.write(`kill-matrix: ${error.stack ?? error}\n`);
      process.exit(1);
    });
    setTimeout(() => {
      process.stderr.write(`kill-matrix: timed out after ${o.maxMinutes} min\n`);
      process.exit(124);
    }, o.maxMinutes * 60_000).unref();
  }
  const rows = [];
  if (o.crashLoop) {
    for (let n = 0; n < o.repeat; n += 1) {
      const row = await runCrashLoopRow({ root, hostBin: o.hostBin });
      rows.push({ ...row, trial: n + 1 });
      process.stderr.write(`${row.result.padEnd(10)} M1 5.4 crash-loop bound\n`);
    }
    o.events = [];
  }
  if (o.sc4) {
    for (let n = 0; n < o.repeat; n += 1) {
      const row = await runSc4Row({ warmupMs: o.warmupMs, root, hostBin: o.hostBin });
      rows.push({ ...row, trial: n + 1 });
      process.stderr.write(`${row.result.padEnd(10)} SC4 adoption by identity\n`);
    }
    o.events = [];
  }
  if (o.sc9) {
    for (let n = 0; n < o.repeat; n += 1) {
      const row = await runRow({ event: "coordinator-upgrade", workload: "heartbeat", warmupMs: o.warmupMs, settleMs: o.settleMs, root, mode: "launchd", hostBin: o.hostBin });
      rows.push({ ...row, trial: n + 1 });
      process.stderr.write(`${row.result.padEnd(10)} SC9 coordinator-upgrade\n`);
    }
    o.events = [];
  }
  if (o.sc10) {
    for (let n = 0; n < o.repeat; n += 1) {
      for (const row of await runSc10Pair({ workload: "heartbeat", warmupMs: o.warmupMs, settleMs: o.settleMs, root, hostBin: o.hostBin })) {
        rows.push({ ...row, trial: n + 1 });
        process.stderr.write(`${row.result.padEnd(10)} SC10 ${row.topology}\n`);
      }
    }
    o.events = [];
  }
  for (let n = 0; n < o.repeat; n += 1) {
    for (const event of o.events) {
      for (const workload of o.workloads) {
        const row = await runRow({ event, workload, hostKind: o.hostKind, warmupMs: o.warmupMs, settleMs: o.settleMs, root, mode: o.mode, hostBin: o.hostBin });
        rows.push({ ...row, trial: n + 1 });
        process.stderr.write(`${row.result.padEnd(10)} ${event} x ${workload}\n`);
      }
    }
  }
  rmSync(root, { recursive: true, force: true });
  const md = table(rows);
  console.log(md);
  if (o.out) {
    mkdirSync(o.out, { recursive: true });
    writeFileSync(join(o.out, "kill-matrix.rows.json"), `${JSON.stringify(rows, null, 2)}\n`);
    writeFileSync(join(o.out, "kill-matrix.md"), `${md}\n`);
    writeFileSync(join(o.out, "kill-matrix.result.json"), `${JSON.stringify(await resultRecord(rows, o), null, 2)}\n`);
  }
  const automated = rows.filter((r) => r.result === "PASS" || r.result === "FAIL" || r.result === "ERROR");
  process.exit(automated.every((r) => r.result === "PASS") ? 0 : 1);
}

