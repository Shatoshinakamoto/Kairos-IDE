// Local CI gate (plan R7): tests one commit from a fresh clean clone, never the
// working tree, and records the outcome in the shared result format.
// Usage: pnpm run ci:local [commit] [--out <dir>] [--no-wait] [--max-wait <minutes>]
// No retries. Exits nonzero on any failure. The clone is always deleted.
// Machine safety (R9): one run at a time per machine, background priority, and
// no start while the 1-minute load is above KAIROS_CI_MAX_LOAD (default 24).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { constants, loadavg, setPriority, tmpdir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { collectSystemInfo } from "../benchmarks/result-schema/system-info.mjs";
import { validateResult } from "../benchmarks/result-schema/validate.mjs";
import { acquireWhenReady, backgroundRelaunch, defaultCacheDir, killTree, maxLoadFrom, pnpmProgram, runCapped } from "./ci-guard.mjs";
import { previousRun, recordRun } from "./ci-history.mjs";

const relaunch = backgroundRelaunch();
if (relaunch) {
  // Everything below runs in the relaunched copy; this one only relays.
  const child = spawn(relaunch.command, relaunch.args, { stdio: "inherit", env: relaunch.env });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (error) => {
    console.error(`ci:local: cannot start under taskpolicy -b: ${error.message}`);
    process.exit(1);
  });
  child.on("close", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  // The child keeps the event loop alive; "close" ends this process.
  await new Promise(() => {});
}
if (process.platform !== "darwin") {
  setPriority(constants.priority.PRIORITY_LOW);
}

const root = fileURLToPath(new URL("..", import.meta.url));

function parseArgs(argv) {
  const args = argv.filter((arg) => arg !== "--");
  const valued = new Set();
  const value = (flag) => {
    const index = args.indexOf(flag);
    if (index < 0) {
      return null;
    }
    valued.add(index).add(index + 1);
    return args[index + 1] ?? "";
  };
  const outValue = value("--out");
  const maxWait = value("--max-wait");
  const rerunReason = value("--rerun");
  if (rerunReason !== null && (!rerunReason.trim() || rerunReason.startsWith("--"))) {
    console.error("ci:local: --rerun needs a non-empty reason");
    process.exit(2);
  }
  const maxWaitMinutes = maxWait === null ? 60 : Number(maxWait);
  if (!Number.isFinite(maxWaitMinutes) || maxWaitMinutes < 0) {
    console.error(`ci:local: --max-wait takes minutes, got "${maxWait}"`);
    process.exit(1);
  }
  const positional = args.filter((arg, index) => !valued.has(index) && arg !== "--no-wait");
  return {
    commit: positional[0] ?? "HEAD",
    out: outValue === null ? null : resolve(outValue),
    wait: !args.includes("--no-wait"),
    maxWaitMs: maxWaitMinutes * 60_000,
    rerunReason,
  };
}

// Drops everything the caller's `pnpm run` injected, so the clone cannot reach
// the working tree's binaries or settings.
function cleanEnv() {
  const env = { CI: "true", KAIROS_LANE: process.env.KAIROS_LANE || "local", KAIROS_CI_CACHE: cacheDir };
  for (const [key, value] of Object.entries(process.env)) {
    // KAIROS_CI_BACKGROUND marks this script's own relaunch, not the clone's.
    if (!/^(npm_|pnpm_|PNPM_|INIT_CWD$|NODE_PATH$|NODE_OPTIONS$|GITHUB_SHA$|KAIROS_CI_BACKGROUND$)/.test(key)) {
      env[key] = value;
    }
  }
  env.PATH = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((entry) => !entry.startsWith(root.replace(new RegExp(`\\${sep}$`), "")) && !entry.includes(`${sep}node_modules${sep}`))
    .join(delimiter);
  return env;
}

const { commit: requested, out, wait, maxWaitMs, rerunReason } = parseArgs(process.argv.slice(2));
const cacheDir = defaultCacheDir();

let sha;
try {
  sha = execFileSync("git", ["rev-parse", "--verify", `${requested}^{commit}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
} catch {
  console.error(`ci:local: cannot resolve commit "${requested}"`);
  process.exit(1);
}

const lane = process.env.KAIROS_LANE || "local";
const historyPath = join(cacheDir, "ci-local-history.jsonl");
function rerunRefusal() {
  const earlier = previousRun(historyPath, sha);
  return earlier && !rerunReason ? `commit ${sha} already recorded ${earlier.result} at ${earlier.time}; earlier log ${earlier.log}; use --rerun "<reason>"` : null;
}
const refusal = rerunRefusal();
if (refusal) {
  console.error(`ci:local: ${refusal}`);
  process.exit(75);
}
const stamp = new Date().toISOString();
const name = `${stamp.slice(0, 10)}-${lane}-${sha.slice(0, 7)}-${stamp.slice(11, 19).replaceAll(":", "")}`;
const resultDir = out ?? join(root, "benchmarks/results/ci-local");
const logDir = out ?? join(root, ".ci-local");
mkdirSync(resultDir, { recursive: true });
mkdirSync(logDir, { recursive: true });
const resultPath = join(resultDir, `${name}.json`);
const logPath = join(logDir, `${name}.log`);
const log = openSync(logPath, "a");

function say(text) {
  process.stdout.write(text);
  writeSync(log, text);
}

let lock = null;
let clone = null;
let active = null;

function removeClone() {
  if (clone) {
    rmSync(clone, { recursive: true, force: true, maxRetries: 3 });
  }
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    say(`\nci:local: stopped by ${signal}, deleting the clone\n`);
    lock?.release();
    if (active) killTree(active);
    removeClone();
    process.exit(1);
  });
}

// R9: wait for the load to drop, take the machine-wide lock, and re-check the
// load, so a waiting run never holds the lock while idle. A refusal is not a
// test result, so it records nothing and exits 1.
const maxLoad = maxLoadFrom();
const lockDir = join(cacheDir, "ci-local.lock");
mkdirSync(cacheDir, { recursive: true });
const sayLine = (line) => say(`ci:local: ${line}\n`);
const polling = { wait, maxWaitMs, log: sayLine };
let lockWait;
let loadWait;
try {
  const acquired = await acquireWhenReady({
    lockDir,
    details: { job: `ci:local ${sha.slice(0, 8)}`, commit: sha, cwd: root, log: logPath },
    maxLoad,
    ...polling,
    describeLock: (owner) => `another run holds ${lockDir} (pid ${owner?.pid}, commit ${owner?.commit ?? "unknown"})`,
    describeLoad: (load) => `1-minute load ${load.toFixed(1)} is above ${maxLoad}`,
  });
  lock = acquired.lock;
  lockWait = acquired.lockWait;
  loadWait = acquired.loadWait;
} catch (error) {
  sayLine(`not started: ${error.message}`);
  lock?.release();
  closeSync(log);
  process.exit(1);
}
// Another worktree may have finished this SHA while we waited. Check again
// under the lock, before creating a clone or starting any verification work.
const queuedRefusal = rerunRefusal();
if (queuedRefusal) {
  sayLine(queuedRefusal);
  lock.release();
  closeSync(log);
  rmSync(logPath, { force: true });
  process.exit(75);
}
const priority = process.env.KAIROS_CI_BACKGROUND === "1" ? "taskpolicy -b" : process.platform === "darwin" ? "normal" : "os.setPriority low";
sayLine(`lock ${lockDir} held; waited ${lockWait.toFixed(0)}s for the lock and ${loadWait.toFixed(0)}s for load <= ${maxLoad}; priority ${priority}`);
clone = mkdtempSync(join(tmpdir(), "kairos-ci-"));

function run(label, command, args, cwd, extraEnv = {}) {
  say(`\n=== ${label}: ${command} ${args.join(" ")}\n`);
  return runCapped(command, args, {
    cwd,
    env: { ...cleanEnv(), ...extraEnv },
    capMs: STEP_CAPS[label],
    onData: (chunk) => say(chunk.toString()),
    onSpawn: (child) => {
      active = child;
    },
  }).then((result) => {
    active = null;
    if (result.timedOut) {
      say(`ci:local: step "${label}" exceeded its ${STEP_CAPS[label] / 1000}s cap and was killed\n`);
    }
    return { label, ...result };
  });
}

// Every step dies at its cap instead of holding the machine lock: on 2026-11-16
// a hung pty-conformance test stalled a run for 2h16m and blocked another merge.
// KAIROS_CI_MAX_STEP_SECONDS overrides every cap (drills and tests only).
const STEP_CAPS = {
  clone: 120_000,
  checkout: 120_000,
  "rust-host": 1_800_000,
  verify: 900_000,
};
const capOverride = Number(process.env.KAIROS_CI_MAX_STEP_SECONDS);
if (Number.isFinite(capOverride) && capOverride > 0) {
  for (const step of Object.keys(STEP_CAPS)) {
    STEP_CAPS[step] = capOverride * 1000;
  }
}

// The host tests skip without KAIROS_PTY_BIN, so ci:local builds the release
// host from the commit under test and exports the path itself; a build failure
// or a missing binary fails the run. The binary is cached by the last commit
// that touched the Rust inputs, and reused only when those inputs are unchanged
// between that commit and the tested one. rust-toolchain.toml is an input too:
// a compiler change must not reuse an older compiler's binary.
const RUST_INPUTS = ["services/kairos-pty/rust", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml"];

function gitInClone(args) {
  return execFileSync("git", args, { cwd: clone, encoding: "utf8", env: cleanEnv() }).trim();
}

async function rustHostStep() {
  const started = performance.now();
  const binName = process.platform === "win32" ? "kairos-pty.exe" : "kairos-pty";
  const rustSha = gitInClone(["log", "-1", "--format=%H", sha, "--", ...RUST_INPUTS]);
  if (!rustSha) {
    say("ci:local: rust-host: no commit found for the rust inputs\n");
    return { step: { label: "rust-host", ok: false, timedOut: false, seconds: 0, output: "no rust input commit" }, bin: null };
  }
  const cached = join(cacheDir, "kairos-pty-release", rustSha, binName);
  if (existsSync(cached)) {
    const diff = spawnSync("git", ["diff", "--quiet", rustSha, sha, "--", ...RUST_INPUTS], { cwd: clone, env: cleanEnv() });
    if (diff.status === 0) {
      say(`\n=== rust-host: reusing ${cached}\n`);
      return { step: { label: "rust-host", ok: true, timedOut: false, seconds: (performance.now() - started) / 1000, output: "" }, bin: cached };
    }
    sayLine(`rust inputs changed since ${rustSha.slice(0, 7)}; rebuilding the host`);
  }
  const build = await run("rust-host", "cargo", ["build", "--release", "--locked", "-p", "kairos-pty"], clone);
  if (build.ok) {
    const built = join(clone, "target", "release", binName);
    if (!existsSync(built)) {
      say(`ci:local: rust-host: ${built} is missing after a successful build\n`);
      build.ok = false;
      build.output += "binary missing after build\n";
    } else {
      mkdirSync(join(cacheDir, "kairos-pty-release", rustSha), { recursive: true });
      copyFileSync(built, cached);
      chmodSync(cached, 0o755);
      sayLine(`rust-host: cached ${cached}`);
    }
  }
  return { step: build, bin: build.ok ? cached : null };
}

const STEPS = [
  ["clone", "git", ["clone", "--quiet", "--shared", "--no-checkout", root, clone], root],
  ["checkout", "git", ["checkout", "--quiet", "--detach", sha], clone],
];

say(`ci:local: testing ${sha} from a clean clone\n`);
const loadAtStart = loadavg()[0].toFixed(1);
const started = performance.now();
const finished = [];
for (const [label, command, args, cwd] of STEPS) {
  const step = await run(label, command, args, cwd);
  finished.push(step);
  if (!step.ok) {
    break;
  }
}
let ptyBin = null;
if (finished.every((step) => step.ok)) {
  const host = await rustHostStep();
  finished.push(host.step);
  ptyBin = host.bin;
}
if (ptyBin) {
  // verify is the only definition of the gate, so this script cannot drift from it.
  const [pnpm, ...pnpmPrefix] = pnpmProgram();
  finished.push(await run("verify", pnpm, [...pnpmPrefix, "run", "verify"], clone, { KAIROS_PTY_BIN: ptyBin }));
}

const failed = finished.find((step) => !step.ok);
const passed = !failed && finished.length === STEPS.length + 2;
const total = (performance.now() - started) / 1000;
const seconds = (value) => Number(value.toFixed(3));

let result = null;
try {
  const fixtures = join(clone, "benchmarks/fixtures");
  const info = collectSystemInfo({ suite: "ci-local", commit: sha, fixtures: existsSync(fixtures) ? fixtures : undefined });
  result = {
    ...info,
    measurements: [
      { name: "total", unit: "s", samples: [seconds(total)] },
      ...finished.map((step) => ({ name: step.label, unit: "s", samples: [seconds(step.seconds)] })),
    ],
    labels: {
      result: passed ? "pass" : "fail",
      ...(rerunReason ? { rerunReason } : {}),
      failedStep: failed?.label ?? "none",
      log: `${name}.log`,
      // Durations mean little without this: a busy machine runs far slower.
      load1mStart: loadAtStart,
      load1mEnd: loadavg()[0].toFixed(1),
      maxLoad: String(maxLoad),
      lockWaitSeconds: lockWait.toFixed(0),
      loadWaitSeconds: loadWait.toFixed(0),
      priority,
      // Every skip the runners reported, so a silently skipped host test is visible.
      skips: JSON.stringify((finished.find((step) => step.label === "verify")?.output ?? "").split("\n").filter((line) => line.startsWith("skip ")).map((line) => line.slice(5))),
      ptyHostBin: ptyBin ?? "none",
    },
  };
  const { valid, errors } = validateResult(result);
  if (!valid) {
    throw new Error(`result failed validation: ${errors.join("; ")}`);
  }
} catch (error) {
  result = null;
  say(`ci:local: could not record the result: ${error.message}\n`);
}

removeClone();
const cloneGone = !existsSync(clone);
if (result && !cloneGone && result.labels.failedStep === "none") result.labels.failedStep = "cleanup";
const { recorded, ok } = recordRun({ historyPath, resultPath, result, passed: passed && cloneGone,
  row: { commit: sha, time: new Date().toISOString(), log: logPath, ...(rerunReason ? { rerunReason } : {}) },
  log: sayLine });
lock.release(ok ? 0 : 1);
say(`\nci:local: ${ok ? "PASS" : "FAIL"} ${sha} in ${total.toFixed(1)}s${failed ? ` (failed step: ${failed.label})` : ""}\n`);
say(`ci:local: result ${recorded ? resultPath : "NOT RECORDED"}\nci:local: log ${logPath}\n`);
if (!cloneGone) {
  say(`ci:local: could not delete ${clone}\n`);
}
closeSync(log);
process.exitCode = ok ? 0 : 1;
