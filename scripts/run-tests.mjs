// Runs every workspace's tests with node:test. Conformance runs alone: its PTY
// floods and timing-bound waits flake when another heavy workspace competes
// (measured 2026-11-15: ST-13 and EX-07 failed only under overlap). The rest
// run through a pool that shares KAIROS_TEST_CONCURRENCY file workers (default
// 3): at most that many test files run at once, across all pooled workspaces.
// A workspace with SPLIT_MIN_FILES or more test files is split into one
// `node --test` run per file, queued after the other workspaces, so every free
// worker picks up the large one's remaining files instead of idling (KAI-088
// lane D, 2026-11-26: kairosd ran 64 files one at a time for 570 s while the
// other two workers sat idle, and verify overran its 900 s cap). Smaller
// workspaces keep one run each at one file at a time, as before. Fails loudly
// when a workspace ran zero tests, so a green lane proves the runner executed
// something.
// Every test gets a default 120 s timeout; a test that needs longer sets its own
// timeout option, and a timed-out test counts as cancelled, which fails the lane.
// The per-test timeout cannot catch a hang in a hook or at module level (found
// 2026-11-16: a test waiting forever on a daemon that never started), so each
// workspace also dies at a hard cap. The cap measures the workspace's wall time
// from its first run's start: for a split workspace, it kills every file run
// still going and fails the files not yet started.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { killTree } from "./ci-guard.mjs";
import { junitSkipLines, skipLines, tapCount } from "./tap.mjs";
import { testBudget } from "./ci-test-budget.mjs";

const TEST_TIMEOUT_MS = 120_000;
const WORKSPACE_TIMEOUT_MS = 10 * 60_000;
const TEST_GLOB = "test/**/*.test.mjs";
// Only services/kairosd (64 files) reaches this on 2026-11-26; the next
// largest, apps/cli, has 21. ci:quick already runs each workspace's files
// KAIROS_TEST_CONCURRENCY at a time, so a split workspace's files overlapping
// each other is the same exposure ci:quick gives them.
const SPLIT_MIN_FILES = 32;

const root = fileURLToPath(new URL("..", import.meta.url));
const groups = ["apps", "services", "packages"];

const EXCLUSIVE = "conformance";
const workspaces = [
  EXCLUSIVE,
  "benchmarks",
  "scripts",
  ...groups.flatMap((group) => readdirSync(join(root, group)).map((name) => `${group}/${name}`)),
];

const pooled = workspaces.filter((workspace) => workspace !== EXCLUSIVE);
const budget = testBudget(process.env.KAIROS_TEST_CONCURRENCY, pooled.length);

function testFiles(workspace) {
  // Written with "/" on every system, as the lane prints them; node --test takes that on Windows too.
  return globSync(TEST_GLOB, { cwd: join(root, workspace) }).map((file) => file.replaceAll(sep, "/")).sort();
}

const split = new Set(pooled.filter((workspace) => existsSync(join(root, workspace, "test")) && testFiles(workspace).length >= SPLIT_MIN_FILES));
console.log(`run-tests: file-worker budget ${budget.total}; pool ${budget.workspaces} workspaces x ${budget.filesPerWorkspace} files; exclusive ${EXCLUSIVE} x ${budget.total} files`);
for (const workspace of split) {
  console.log(`run-tests: ${workspace} splits into ${testFiles(workspace).length} file runs sharing the ${budget.total} pool workers`);
}

// Per-workspace state: every run's output, the cap timer, and live children.
const states = new Map();
function stateOf(workspace) {
  if (!states.has(workspace)) {
    states.set(workspace, { workspace, runs: [], live: new Set(), started: null, finished: null, capped: false, unstarted: [], timer: null, pending: 0 });
  }
  return states.get(workspace);
}

function startCap(state) {
  state.started = performance.now();
  state.timer = setTimeout(() => {
    state.capped = true;
    for (const child of state.live) killTree(child);
  }, WORKSPACE_TIMEOUT_MS);
}

// One `node --test` run of a workspace: the whole glob, or one file of a split workspace.
function runOnce(state, target, fileConcurrency, index) {
  return new Promise((resolve) => {
    if (state.capped) {
      state.unstarted.push(target);
      resolve();
      return;
    }
    if (state.started === null) startCap(state);
    const workspace = state.workspace;
    const started = performance.now();
    const junitPath = join(tmpdir(), `kairos-junit-${process.pid}-${workspace.replaceAll("/", "-")}-${index}.xml`);
    // junit on the side carries the file each test came from; TAP does not.
    const child = spawn(process.execPath, [
      "--test",
      `--test-concurrency=${fileConcurrency}`,
      `--test-timeout=${TEST_TIMEOUT_MS}`,
      "--test-reporter=tap",
      "--test-reporter-destination=stdout",
      "--test-reporter=junit",
      `--test-reporter-destination=${junitPath}`,
      target,
    ], {
      cwd: join(root, workspace),
      env: { ...process.env, NODE_OPTIONS: "" },
      // Its own group, so the cap kills the file processes the runner spawned too.
      detached: process.platform !== "win32",
    });
    state.live.add(child);
    const run = { target, stdout: "", stderr: "", junitPath, status: null, seconds: null };
    state.runs.push(run);
    child.stdout.on("data", (chunk) => {
      run.stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      run.stderr += chunk;
    });
    let settled = false;
    const done = (status, error) => {
      if (settled) return;
      settled = true;
      state.live.delete(child);
      run.status = status;
      if (error) run.stderr += `${error}\n`;
      run.seconds = (performance.now() - started) / 1000;
      resolve();
    };
    child.on("error", (error) => done(1, error));
    child.on("close", (status) => done(status));
  });
}

async function settle(state, promise) {
  await promise;
  state.pending -= 1;
  if (state.pending === 0) {
    clearTimeout(state.timer);
    state.finished = performance.now();
  }
}

// Conformance first and alone, with the whole budget.
const exclusive = stateOf(EXCLUSIVE);
exclusive.pending = 1;
if (existsSync(join(root, EXCLUSIVE, "test"))) {
  await settle(exclusive, runOnce(exclusive, TEST_GLOB, budget.total, 0));
} else {
  exclusive.missing = true;
}

// Whole workspaces first, in their listed order, then the split workspaces'
// files. The long single runs (benchmarks, about 160 s) start early, and the
// short split files (kairosd's longest is about 66 s) fill the pool's tail.
// Measured 2026-11-26: split files first left a 92 s storage run starting late,
// a 509 s pool; a simulation of this order with the same durations gives 457 s.
const splitJobs = [];
const wholeJobs = [];
for (const workspace of pooled) {
  const state = stateOf(workspace);
  if (!existsSync(join(root, workspace, "test"))) {
    state.missing = true;
  } else if (split.has(workspace)) {
    const files = testFiles(workspace);
    state.pending = files.length;
    splitJobs.push(...files.map((file, index) => ({ state, target: file, index })));
  } else {
    state.pending = 1;
    wholeJobs.push({ state, target: TEST_GLOB, index: 0 });
  }
}
const ordered = [...wholeJobs, ...splitJobs];

// Every run in the pool is one file at a time, so the number of concurrent
// files never exceeds the number of workers, which never exceeds the budget.
let next = 0;
async function worker() {
  while (next < ordered.length) {
    const job = ordered[next];
    next += 1;
    await settle(job.state, runOnce(job.state, job.target, budget.filesPerWorkspace, job.index));
  }
}
await Promise.all(Array.from({ length: Math.min(budget.workspaces, ordered.length) }, worker));

let failed = false;
for (const workspace of workspaces) {
  const state = stateOf(workspace);
  if (state.missing) {
    console.error(`FAIL ${workspace}: no test directory`);
    failed = true;
    continue;
  }
  const sum = (label) => state.runs.reduce((total, run) => total + tapCount(run.stdout, label), 0);
  const tests = sum("tests");
  const passed = sum("pass");
  const skipped = sum("skipped");
  const cancelled = sum("cancelled");
  const seconds = state.started === null || state.finished === null ? null : (state.finished - state.started) / 1000;
  const ok = !state.capped && state.unstarted.length === 0 && state.runs.every((run) => run.status === 0) && passed > 0 && passed + skipped === tests && cancelled === 0;
  console.log(`${ok ? "pass" : "FAIL"} ${workspace}: ${passed}/${tests} (${skipped} skipped${cancelled ? `, ${cancelled} cancelled` : ""}; ${seconds?.toFixed(3) ?? "unknown"}s)`);
  if (split.has(workspace)) {
    const slowest = [...state.runs].sort((a, b) => b.seconds - a.seconds).slice(0, 3);
    console.log(`run-tests: ${workspace}: ${state.runs.length} file runs, ${state.runs.reduce((total, run) => total + run.seconds, 0).toFixed(3)}s summed; slowest ${slowest.map((run) => `${run.target} ${run.seconds.toFixed(3)}s`).join(", ")}`);
  }
  for (const run of state.runs) {
    let junit = "";
    try {
      junit = readFileSync(run.junitPath, "utf8");
    } catch {
      // A killed runner may leave no junit file; the TAP skip lines still apply.
    }
    rmSync(run.junitPath, { force: true });
    const skips = junit ? junitSkipLines(workspace, junit, `${root}/`) : skipLines(workspace, run.stdout);
    for (const line of skips) {
      console.log(line);
    }
  }
  if (!ok) {
    failed = true;
    if (state.capped) {
      console.error(`\nrun-tests: ${workspace} exceeded its ${WORKSPACE_TIMEOUT_MS / 60_000}min cap and was killed\n`);
    }
    for (const target of state.unstarted) {
      console.error(`run-tests: ${workspace}: ${target} never started: the workspace cap had already expired`);
    }
    for (const run of state.runs) {
      if (split.has(workspace) && run.status === 0 && tapCount(run.stdout, "cancelled") === 0) continue;
      console.error(split.has(workspace) ? `--- ${workspace}/${run.target} (exit ${run.status})` : "", run.stdout, run.stderr);
    }
  }
}
// Python 3.9 exits 0 after "Ran 0 tests", so the count is checked here too.
const preflight = spawnSync("python3", ["-m", "unittest"], {
  cwd: join(root, "benchmarks/preflight"),
  encoding: "utf8",
  env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
});
const ran = Number(/^Ran (\d+) tests? in /m.exec(preflight.stderr ?? "")?.[1] ?? 0);
const preflightOk = preflight.status === 0 && ran > 0;
console.log(`${preflightOk ? "pass" : "FAIL"} benchmarks/preflight: ${preflightOk ? ran : 0}/${ran}`);
if (!preflightOk) {
  failed = true;
  console.error(preflight.error ?? "", preflight.stdout, preflight.stderr);
}

// exitCode, not exit(): a hard exit can drop failure output still buffered in the pipe.
process.exitCode = failed ? 1 : 0;
