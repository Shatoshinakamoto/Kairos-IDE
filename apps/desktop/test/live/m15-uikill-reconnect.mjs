// UI-kill reconnect on the Tauri probe app with the real terminal model
// (KAI-062, outline 2.6 gate; master plan section 5.2 "Reconnect after UI
// kill": focused pane usable < 1 s, remaining views progressive, state
// fidelity checked). It replaces SC6's retired four-pane rig (the maintainer,
// 2026-12-03): same start point (the client's KSP connect), same end point (the
// first keystroke echo rendered in the focused pane), in a real WKWebView with
// the shipped renderer, plus correctness rows SC6 never had.
//
// Run it as ONE heavy job; it builds the app and starts everything itself:
//
//   pnpm run heavy -- --label "KAI-062 uikill" -- node apps/desktop/test/live/m15-uikill-reconnect.mjs \
//     --out <dir> [--trials 30] [--views 4] [--host-bin <kairos-pty>] [--quiet-window "<name the maintainer gave>"] \
//     [--inject-gap] [--flood-mib 30] [--max-minutes 50]
//
// Setup: a throwaway kairosd plus Rust host running kairos-term as its model
// (throwaway-kairosd.mjs, --model process, from a staged runtime outside
// ~/Documents), one task per view with one generic agent each. The focused
// agent runs `cat`, so a keystroke echoes through the PTY; the others tick
// every 500 ms, so their streams move during every reattach. The probe Vite
// server runs on its own port, and the app gets its own bundle identifier,
// so neither the installed Kairos.app (single-instance plugin) nor another
// agent's dev server on 5173 interferes. The first launch runs `tauri dev`
// (src-tauri touched first); the built binary is then copied out of the
// shared cargo target, and every trial runs the copy.
//
// Before the trials the driver focuses the focused agent's pane once (a user
// action). Each trial: arm the page through the probe server, SIGKILL the app,
// start it again, and touch nothing. dev-probe.ts times, in the page, from the
// first ksp_open (the renderer's KSP connect) to the first render that shows
// the typed marker in the focused pane, and records when each other view
// became ready. Then the driver checks, per trial:
//   - the focused pane is the one focused before the kill, and the echo rendered;
//   - the lease was held without a click (no click is ever sent after the kill);
//   - every view's grid equals the model's at the same seq;
//   - 0 skipped and 0 doubled seqs in every view since its attach;
//   - every other view attached (progressively: their ready times are kept);
//   - every agent kept its PID's session: runtime_epoch unchanged and running.
// Timing is the p95 of connect-to-echo over the trials, recorded against the
// 1 s target and its 2x band (perf targets are not gates, the maintainer 2026-11-18).
// It counts as evidence only with --quiet-window naming a window the maintainer gave;
// the correctness rows count at any time. Process start to echo is kept for
// information. --inject-gap drops one output frame per view after each echo
// (the probe's "gap" fault): the seq check must then fail every trial, which
// proves it can see a hole (a negative check, never a gate run).
//
// --flood-mib N (M15-C2's dynamic half, after the trials): one more task's
// agent floods N MiB (conformance/terminal/flood-e2e.mjs's generator, raw PTY)
// into its own tile in the same app. Sampled every 500 ms: the WebContent
// process's RSS (WKWebView has no performance.memory, so RSS bounds the heap
// from above; target under 200 MiB), the session's head seq from a witness KSP
// reader (must keep advancing; session.list's head_seq is a state summary), and the view's appliedSeq, lease, and resyncs (KAI-056's
// busy-view finding: resync on client_window every ~3 s, lease never taken).
// At the end the view must catch up to head_seq and its grid equal the model.
//
// A lease that stays held with no live holder (the KAI-089 stale-lease bug) is
// recorded with its lease probes under stale_lease, never worked around.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ksp } from "@kairos/ksp";
import { createClientBinding } from "@kairos/terminal-state/client-binding";
import { createEngineTerminal } from "@kairos/terminal-state/testing";
import { captureGrid, compareGrids } from "../../dist/renderer/probe-grid.js";
import { stageRuntime } from "../../../../scripts/cli-runtime.mjs";
import { GENERATOR } from "../../../../conformance/terminal/flood-e2e.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../..");
const desktop = join(repo, "apps", "desktop");
const { values } = parseArgs({
  options: {
    out: { type: "string" }, trials: { type: "string", default: "30" }, views: { type: "string", default: "4" },
    "host-bin": { type: "string" }, "quiet-window": { type: "string" }, "inject-gap": { type: "boolean", default: false },
    "max-minutes": { type: "string", default: "50" }, port: { type: "string" }, "settle-ms": { type: "string", default: "15000" },
    "flood-mib": { type: "string", default: "0" },
  },
});
if (!values.out) {
  console.error("usage: m15-uikill-reconnect.mjs --out <dir> [--trials 30] [--views 4] [--host-bin <kairos-pty>] [--quiet-window <name>] [--inject-gap]");
  process.exit(2);
}
const trials = Number(values.trials);
const viewCount = Number(values.views);
if (!(viewCount >= 1 && viewCount <= 6)) { console.error("--views must be 1 to 6 (Supervise attaches at most six at once)"); process.exit(2); }
const out = resolve(values.out);
mkdirSync(out, { recursive: true });
const TARGET_MS = 1_000; // Master plan section 5.2 / SC6: focused pane usable in under 1 s.
const BAND_MS = 2 * TARGET_MS; // Perf targets carry a 2x band (the maintainer, 2026-11-18).
const IDENTIFIER = "io.github.shatoshinakamoto.kairos-fork.test-kai062";
const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const root = `/tmp/kai062-uikill-${process.pid}`;
const runtimeDir = join(homedir(), "Library", "Caches", "kairos", "kai062-uikill-runtime", `${stamp}-${process.pid}`);
const targetDir = process.env.CARGO_TARGET_DIR ?? join(homedir(), "Library", "Caches", "kairos", "cargo-target-tauri");
// The window must be visible: a hidden WKWebView stops painting (the echo never
// renders) and clamps timers to ~1 Hz (the flood view's catch-up crawls), at
// least while the display sleeps. The named quiet window implies an awake
// machine; the runbook's caffeinate covers the rest.
const WINDOW = { label: "workbench", title: "Kairos", width: 1280, height: 800, minWidth: 640, minHeight: 400, visible: true, create: false, backgroundThrottling: "disabled" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (line) => process.stderr.write(`uikill: ${new Date().toTimeString().slice(0, 8)} ${line}\n`);
/** A locked console keeps every window hidden: no paint, ~1 Hz timers, so the echo cannot render and catch-up crawls. Record it so a night failure names its environment instead of looking like a regression. */
const consoleLocked = () => /IOConsoleLocked<\/key>\s*<true\/>/.test(spawnSync("ioreg", ["-n", "Root", "-d1", "-a"], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).stdout.replaceAll(/\s+/g, "")) ? true : false;
const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
const marker = `kai062uikill-${process.pid}`; // $0 of every seeded agent, so teardown finds leftovers
let port = values.port ? Number(values.port) : null;
let base = null;
let support = null;

async function until(what, check, ms = 20_000, every = 100) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}
async function probe(command, ms = 10_000) {
  const res = await fetch(`${base}/__kairos_probe`, { method: "POST", body: JSON.stringify(command), signal: AbortSignal.timeout(ms + 2_000) });
  const body = await res.json();
  if (!res.ok) throw new Error(`probe ${command.op}: ${JSON.stringify(body)}`);
  return body;
}
async function arm(body) {
  const res = await fetch(`${base}/__kairos_probe_arm`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`arm: ${res.status}`);
}
async function freePort() {
  const { createServer } = await import("node:net");
  for (let p = 5300; p < 5360; p += 1) {
    const ok = await new Promise((r) => { const srv = createServer().once("error", () => r(false)).listen(p, "localhost", () => srv.close(() => r(true))); });
    if (ok) return p;
  }
  throw new Error("no free port in 5300-5359");
}

// --- kairosd, the model, and the agents -------------------------------------------
function hostBinary() {
  if (values["host-bin"]) return { path: resolve(values["host-bin"]), source: "--host-bin" };
  if (process.env.KAIROS_PTY_BIN && existsSync(process.env.KAIROS_PTY_BIN)) return { path: resolve(process.env.KAIROS_PTY_BIN), source: "KAIROS_PTY_BIN" };
  const cache = join(homedir(), "Library", "Caches", "kairos", "kairos-pty-release");
  for (const dir of existsSync(cache) ? readdirSync(cache) : []) {
    const bin = join(cache, dir, "kairos-pty");
    if (!/^[0-9a-f]{7,40}$/.test(dir) || !existsSync(bin)) continue;
    if (git("cat-file", "-e", `${dir}^{commit}`).status !== 0) continue;
    if (git("diff", "--quiet", dir, "HEAD", "--", "services/kairos-pty/rust", "Cargo.toml", "Cargo.lock").status === 0) return { path: bin, source: `cache ${dir} (Rust sources match HEAD)` };
  }
  return null;
}
async function kspClient(capabilities, handlers = {}) {
  const token = readFileSync(join(support, "run", "ksp.token"), "utf8").trim();
  const client = await ksp.KspClient.connect(join(support, "run", "ksp.sock"), { timeoutMs: 10_000, onEvent: () => {}, ...handlers });
  const hello = await client.hello({ token, role: "desktop", capabilities, client: { name: "kai-062-uikill", version: "0" } });
  if (!hello.ok) { client.close(); throw new Error(`hello: ${hello.error.code}`); }
  return client;
}
async function sessionRows() {
  const c = await kspClient([]);
  try { return (await c.request("session.list", { cursor: null, limit: 200 })).body.sessions ?? []; } finally { c.close(); }
}
function cli(...args) {
  const r = spawnSync(process.execPath, [join(repo, "apps", "cli", "dist", "main.js"), ...args], { encoding: "utf8", env: { ...process.env, KAIROS_SUPPORT: support }, cwd: repo });
  let parsed = null;
  try { parsed = JSON.parse(r.stdout); } catch { /* not json */ }
  const body = parsed?.response?.body ?? parsed?.body ?? null;
  if (r.status !== 0 || body === null) throw new Error(`kairos ${args.slice(0, 3).join(" ")} failed (${r.status}): ${(r.stderr || r.stdout).slice(0, 400)}`);
  return body;
}
/** A CLI-style lease.acquire on a fresh terminal connection; the lease ends with the connection. */
async function cliLease(sessionId, epoch, takeover = false) {
  const c = await kspClient(["terminal.stream"]);
  try {
    const viewId = randomUUID();
    const attach = await c.request("session.attach", { session_id: sessionId, runtime_epoch: epoch, after_seq: null, view_id: viewId });
    if (!attach.ok) return { ok: false, code: attach.error.code };
    const lease = await c.request("lease.acquire", { session_id: sessionId, runtime_epoch: epoch, view_id: viewId, takeover });
    return lease.ok ? { ok: true, lease_gen: lease.body.lease_gen } : { ok: false, code: lease.error.code };
  } finally { c.close(); }
}
/** The model's grid from a fresh snapshot attach, installed into a headless terminal (M15-C1's method). */
async function modelGrid(sessionId, epoch) {
  const chunks = new Map();
  const c = await kspClient(["terminal.stream"], { onBinary: (f) => { if (f.binType === ksp.BIN.snapshot_chunk) chunks.set(f.position, new Uint8Array(f.payload)); } });
  try {
    const attach = await c.request("session.attach", { session_id: sessionId, runtime_epoch: epoch, after_seq: null, view_id: randomUUID() });
    if (!attach.ok) throw new Error(`attach: ${attach.error.code}`);
    const meta = attach.body.snapshot;
    await until("snapshot chunks", async () => chunks.size >= meta.chunks, 10_000, 20);
    const payload = new Uint8Array(meta.bytes);
    let at = 0;
    for (let i = 0; i < meta.chunks; i += 1) { payload.set(chunks.get(i), at); at += chunks.get(i).length; }
    const term = createEngineTerminal({ cols: meta.cols, rows: meta.rows, scrollback: 10_000 });
    await createClientBinding(term).install({ meta, payload }, { cols: meta.cols, rows: meta.rows });
    return { seq: meta.seq, grid: captureGrid(term) };
  } finally { c.close(); }
}
/** The app's grid for one session and the model's, at the same seq (a ticking stream may need a few tries). */
async function compareAtSameSeq(sessionId, epoch) {
  let last = null;
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    const app = await probe({ op: "grid", session: sessionId });
    const model = await modelGrid(sessionId, epoch);
    last = { app_seq: app.appliedSeq, model_seq: model.seq };
    if (app.grid && model.seq === app.appliedSeq) {
      const diffs = compareGrids(model.grid, app.grid);
      return { equal: diffs.length === 0, seq: model.seq, attempts: attempt, diffs: diffs.slice(0, 3) };
    }
    await sleep(60);
  }
  return { equal: false, seq: null, never_same_seq: last };
}

// --- The app ----------------------------------------------------------------------
let vite = null;
let tauri = null;
let app = null; // { pid, child?, spawned_at }
const appEnv = () => ({ ...process.env, KAIROS_SUPPORT: support, CARGO_TARGET_DIR: targetDir, KAIROS_PROBE_PORT: String(port), KAIROS_PROBE_OUT: join(out, "probe.jsonl") });
const appCopy = join(root, "app", "kairos-desktop");
function descendants(pid) {
  const rows = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
  const found = [];
  const walk = (p) => { for (const r of rows) if (r.ppid === p) { found.push(r); walk(r.pid); } };
  walk(pid);
  return found;
}
async function startVite() {
  if (await fetch(`${base}/`).then(() => true, () => false)) throw new Error(`port ${port} is already serving`);
  const logFd = join(out, "vite.log");
  vite = spawn("pnpm", ["exec", "vite", "--config", "test/live/vite.probe.config.mjs"], { cwd: desktop, env: appEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
  vite.stdout.on("data", (d) => writeFileSync(logFd, d, { flag: "a" }));
  vite.stderr.on("data", (d) => writeFileSync(logFd, d, { flag: "a" }));
  await until("vite", async () => (await fetch(`${base}/`)).ok, 60_000, 250);
}
/** First launch: tauri dev builds the app (src-tauri touched first, project rule); then the binary is copied out of the shared target. */
async function buildAndCopy() {
  spawnSync("bash", ["-c", "find apps/desktop/src-tauri -path '*/target' -prune -o -path '*/gen' -prune -o -type f -exec touch {} +"], { cwd: repo });
  const conf = JSON.parse(readFileSync(join(desktop, "src-tauri", "tauri.conf.json"), "utf8"));
  const devCsp = String(conf.app.security.devCsp ?? "").replaceAll("ws://localhost:5173", `ws://localhost:${port}`);
  const config = JSON.stringify({ identifier: IDENTIFIER, build: { beforeDevCommand: "", devUrl: base }, app: { windows: [WINDOW], security: { devCsp } } });
  const logFile = join(out, "tauri-dev.log");
  tauri = spawn("pnpm", ["exec", "tauri", "dev", "--config", config], { cwd: desktop, env: appEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
  tauri.stdout.on("data", (d) => writeFileSync(logFile, d, { flag: "a" }));
  tauri.stderr.on("data", (d) => writeFileSync(logFile, d, { flag: "a" }));
  const exited = new Promise((r) => tauri.once("exit", (code) => r(code)));
  const proc = await Promise.race([
    until("the built app process", async () => descendants(tauri.pid).find((p) => /\/debug\/kairos-desktop(\s|$)/.test(p.command)) ?? null, 25 * 60_000, 1_000),
    exited.then((code) => { throw new Error(`tauri dev exited (${code}) before the app started; see tauri-dev.log`); }),
  ]);
  const built = proc.command.split(" ")[0];
  mkdirSync(dirname(appCopy), { recursive: true });
  copyFileSync(built, appCopy);
  chmodSync(appCopy, 0o755);
  const sha = createHash("sha256").update(readFileSync(appCopy)).digest("hex");
  try { process.kill(-tauri.pid, "SIGTERM"); } catch { /* gone */ }
  try { process.kill(proc.pid, "SIGKILL"); } catch { /* gone */ }
  await until("tauri dev exits", async () => !alive(proc.pid), 15_000);
  tauri = null;
  return { built, copy: appCopy, sha256: sha };
}
const webContentPids = () => new Set(spawnSync("pgrep", ["-f", "com.apple.WebKit.WebContent"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean));
function startApp() {
  const before = webContentPids();
  const spawnedAt = Date.now();
  const child = spawn(appCopy, [], { cwd: root, env: appEnv(), stdio: ["ignore", "ignore", "ignore"], detached: true });
  app = { pid: child.pid, child, spawned_at: spawnedAt, webcontent_before: before };
  return app;
}
/** The WebContent process that appeared with this launch (one, or null when it cannot tell). */
function appWebContent() {
  const fresh = [...webContentPids()].filter((p) => !app.webcontent_before.has(p));
  return fresh.length === 1 ? Number(fresh[0]) : null;
}
const rssMiB = (pid) => { const v = Number(spawnSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()); return Number.isFinite(v) && v > 0 ? Math.round(v / 102.4) / 10 : null; };
async function killApp() {
  const pid = app.pid;
  if (alive(pid)) process.kill(pid, "SIGKILL");
  await until("app exited", async () => !alive(pid), 15_000, 20);
  app = null;
}

// --- Run ------------------------------------------------------------------------------
const result = {
  criterion: "Outline 2.6 / master plan 5.2 'Reconnect after UI kill': focused pane usable < 1 s; remaining views progressive; state fidelity (KAI-062)",
  run: { commit: git("rev-parse", "HEAD").stdout.trim(), dirty: git("status", "--porcelain").stdout.trim() !== "", started_at: new Date().toISOString(), trials, views: viewCount, inject_gap: values["inject-gap"], quiet_window: values["quiet-window"] ?? null, console_locked: consoleLocked(), root },
  trials: [],
  stale_lease: [],
};
let finished = false;
function teardown() {
  try { if (app) process.kill(app.pid, "SIGKILL"); } catch { /* gone */ }
  try { if (tauri) process.kill(-tauri.pid, "SIGKILL"); } catch { /* gone */ }
  try { if (vite) process.kill(-vite.pid, "SIGTERM"); } catch { /* gone */ }
  if (support) {
    const down = spawnSync(process.execPath, [join(here, "throwaway-kairosd.mjs"), "down", "--root", root], { encoding: "utf8", cwd: repo });
    result.run.teardown = down.status === 0 ? "throwaway removed" : `throwaway down failed: ${(down.stderr || down.stdout).trim()}`;
  }
  const leftovers = spawnSync("pgrep", ["-f", marker], { encoding: "utf8" }).stdout.trim();
  for (const pid of leftovers ? leftovers.split("\n") : []) { try { process.kill(Number(pid), "SIGKILL"); } catch { /* gone */ } }
  rmSync(runtimeDir, { recursive: true, force: true });
}
function finish(code) {
  if (finished) return;
  finished = true;
  result.run.finished_at = new Date().toISOString();
  teardown();
  writeFileSync(join(out, "uikill.json"), `${JSON.stringify(result, null, 2)}\n`);
  log(`${result.summary?.pass ? "PASS" : "FAIL"}; result in ${join(out, "uikill.json")}`);
  process.exit(code);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { result.error = `stopped by ${signal}`; finish(130); });
setTimeout(() => { result.error = `timed out after ${values["max-minutes"]} min`; finish(124); }, Number(values["max-minutes"]) * 60_000).unref();

/** M15-C2's dynamic half: a flooding tile in the running app (see the header). */
async function floodPhase(project, mib) {
  const flood = { mib, samples: [] };
  writeFileSync(join(root, "gen.pl"), GENERATOR);
  const task = cli("task", "create", "--project", project.project_id, "--title", "UI-kill flood (M15-C2)", "--json");
  const script = `stty raw -echo; while [ ! -e "$1/go" ]; do sleep 0.05; done; /usr/bin/perl "$1/gen.pl" m15c2 ${Math.round(mib * 1_048_576)}; exec sleep 100000`;
  const s = cli("session", "create", "--task", task.task_id, "--provider", "generic", "--cols", "100", "--rows", "30", "--json", "--", "/bin/sh", "-c", script, marker, root);
  const key = { session: s.session_id, epoch: s.runtime_epoch ?? 1 };
  flood.webcontent_pid = appWebContent();
  await until("the flood tile's view ready", async () => (await probe({ op: "terminal", session: key.session })).ready === true, 60_000, 250);
  // The live head: session.list's head_seq is the host's last state summary (0 while a session
  // runs), so a witness connection follows the stream and acks at once, as a fast viewer would.
  let witnessHead = 0;
  let witnessDone = false;
  let witnessTail = "";
  const witnessView = randomUUID();
  const witness = await kspClient(["terminal.stream"], {
    onBinary: (f) => {
      if (f.binType !== ksp.BIN.output || f.sessionId !== key.session) return;
      witnessHead = Math.max(witnessHead, f.position);
      witnessTail = (witnessTail + Buffer.from(f.payload).toString("latin1")).slice(-64);
      if (witnessTail.includes("FLOOD-DONE m15c2")) witnessDone = true;
      witness.event("terminal.ack", { session_id: key.session, runtime_epoch: key.epoch, view_id: witnessView, through_seq: f.position });
    },
  });
  const wa = await witness.request("session.attach", { session_id: key.session, runtime_epoch: key.epoch, after_seq: null, view_id: witnessView });
  if (!wa.ok) throw new Error(`witness attach: ${wa.error.code}`);
  witnessHead = wa.body.snapshot?.seq ?? 0;
  const t0 = Date.now();
  writeFileSync(join(root, "go"), "");
  let headLast = -1;
  let stableSince = null;
  let heads = 0;
  for (;;) {
    await sleep(500);
    const view = await probe({ op: "terminal", session: key.session }).catch(() => ({}));
    const sample = { t_ms: Date.now() - t0, head_seq: witnessHead, applied_seq: view.appliedSeq ?? null, lease: view.leaseHeld ?? null, webcontent_mib: flood.webcontent_pid ? rssMiB(flood.webcontent_pid) : null, app_mib: rssMiB(app.pid) };
    flood.samples.push(sample);
    if (sample.head_seq !== null && sample.head_seq > headLast) { heads += 1; headLast = sample.head_seq; stableSince = null; } else stableSince ??= Date.now();
    // Done: head stopped for 3 s and the view caught up, or 3 minutes passed.
    if ((witnessDone && stableSince !== null && Date.now() - stableSince > 3_000 && sample.applied_seq === headLast) || Date.now() - t0 > 180_000) break;
  }
  witness.close();
  flood.generator_finished = witnessDone;
  const peak = (k) => Math.max(0, ...flood.samples.map((x) => x[k] ?? 0));
  const seqs = (await probe({ op: "uikill" })).seqs?.filter((v) => v.session === key.session) ?? [];
  flood.webcontent_peak_mib = peak("webcontent_mib");
  flood.app_peak_mib = peak("app_mib");
  flood.head_seq_advances = heads;
  flood.final_head_seq = headLast;
  flood.view_caught_up = flood.samples.at(-1)?.applied_seq === headLast;
  flood.lease_held_at_end = flood.samples.at(-1)?.lease === true;
  flood.lease_held_fraction = Math.round((flood.samples.filter((x) => x.lease).length / flood.samples.length) * 100) / 100;
  flood.view_resyncs = seqs.reduce((k, v) => k + v.resyncs, 0);
  flood.view_attaches = seqs.reduce((k, v) => k + v.attaches.length, 0);
  flood.fidelity = await compareAtSameSeq(key.session, key.epoch).catch((e) => ({ equal: false, error: e.message }));
  flood.acks_from_write_callback = "static: apps/desktop/test/bytes-out-of-react.test.mjs; the view acks from ClientBinding.onParsed (terminal-stream.ts), never on receipt";
  flood.m15_c2 = { heap_under_200_mib: flood.webcontent_peak_mib > 0 ? flood.webcontent_peak_mib < 200 : null, head_seq_kept_advancing: heads > 2, note: "WebContent RSS bounds the JS heap from above" };
  flood.samples = flood.samples.filter((_, i) => i % 4 === 0 || i === flood.samples.length - 1);
  log(`flood ${mib} MiB: WebContent peak ${flood.webcontent_peak_mib} MiB, head advances ${heads}, caught up ${flood.view_caught_up}, lease at end ${flood.lease_held_at_end}, resyncs ${flood.view_resyncs}, grid ${flood.fidelity.equal}`);
  return flood;
}

const percentile = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]; };

try {
  port ??= await freePort();
  base = `http://localhost:${port}`;
  const host = hostBinary();
  if (!host) throw new Error("no cached release kairos-pty matches HEAD's Rust sources; build one (cargo build --release --locked -p kairos-pty) as a heavy job and pass --host-bin");
  result.run.host_bin = host;
  for (const built of [join(desktop, "dist", "renderer", "probe-grid.js"), join(repo, "apps", "cli", "dist", "main.js"), join(repo, "services", "kairosd", "dist", "main.js")]) {
    if (!existsSync(built)) throw new Error(`missing ${built}; run pnpm run build first`);
  }
  // kairos-term from a staged copy outside ~/Documents (a launchd host reading ~/Documents can stall on TCC; KAI-091).
  stageRuntime({ repo, out: runtimeDir, commit: result.run.commit, host: host.path, relocatable: true });
  const up = spawnSync(process.execPath, [join(here, "throwaway-kairosd.mjs"), "up", "--root", root, "--tag", `kai062uk${process.pid}`, "--model", "process", "--host-bin", host.path, "--model-entry", join(runtimeDir, "services", "kairos-term", "main.mjs")], { encoding: "utf8", cwd: repo });
  if (up.status !== 0) throw new Error(`throwaway up failed: ${up.stderr.trim() || up.stdout.trim()}`);
  const upBody = JSON.parse(up.stdout.trim().split("\n").at(-1));
  support = upBody.support;
  result.run.throwaway = upBody;
  log(`throwaway kairosd up: ${support}`);

  // One task per view, one agent each. Agent 0 is the focused pane's: `cat` echoes a keystroke through the PTY.
  const project = cli("project", "create", "--name", "KAI-062 UI-kill", "--json");
  const agents = [];
  for (let i = 0; i < viewCount; i += 1) {
    const task = cli("task", "create", "--project", project.project_id, "--title", `UI-kill ${i === 0 ? "focused" : `view ${i}`}`, "--json");
    const script = i === 0 ? "echo focused-pane ready; exec cat" : `n=0; while :; do n=$((n+1)); echo "view ${i} tick $n"; sleep 0.5; done`;
    const s = cli("session", "create", "--task", task.task_id, "--provider", "generic", "--cols", "100", "--rows", "30", "--json", "--", "/bin/sh", "-c", script, marker);
    agents.push({ agent: s.agent_id, session: s.session_id, epoch: s.runtime_epoch ?? 1, task: task.task_id });
  }
  result.run.agents = agents;
  const focus = agents[0];
  const others = agents.slice(1);

  await startVite();
  result.run.app = await buildAndCopy();
  log(`app copied out of the shared target: ${result.run.app.copy}`);
  await arm({});
  startApp();
  await until("app answers the probe", async () => (await probe({ op: "report" }, 3_000)) !== null, 120_000, 500);
  await until("every view ready", async () => {
    for (const a of agents) if ((await probe({ op: "terminal", session: a.session })).ready !== true) return false;
    return true;
  }, 60_000, 250);
  // The user's one action: focus the focused agent's pane (its input element), then let the layout persist.
  await probe({ op: "keys", text: "", session: focus.session });
  await until("the pane is the focused tile", async () => (await probe({ op: "query", selector: ".sv-tile.focused" })).items.some((t) => t.data.agent === focus.agent), 10_000);
  await sleep(2_000);
  const epochsBefore = new Map((await sessionRows()).map((r) => [r.session_id, r.runtime_epoch]));

  for (let n = 1; n <= trials; n += 1) {
    const trial = { n };
    const markerText = `uk${n}q${randomUUID().slice(0, 6)}`;
    await arm({ trial: n, marker: markerText, focus: { agent: focus.agent, session: focus.session }, others: others.map((o) => ({ agent: o.agent, session: o.session })), settleMs: Number(values["settle-ms"]) });
    const killedAt = Date.now();
    await killApp();
    trial.kill_ms = Date.now() - killedAt;
    const started = startApp();
    const report = await until(`trial ${n} measurement`, async () => {
      const r = await probe({ op: "uikill" }, 3_000);
      return r.trial === n && r.done === true ? r : null;
    }, 90_000, 100).catch((error) => ({ error: error.message }));
    trial.measure = { ...report, seqs: undefined, opens: report.opens?.slice(0, 6) };
    trial.echo_rendered = typeof report.echo_at === "number";
    trial.usable_ms = report.usable_ms ?? null;
    trial.process_start_to_echo_ms = typeof report.echo_at === "number" ? Math.round(report.echo_at - started.spawned_at) : null;
    trial.focused_pane_restored = report.focused_tile_agent === focus.agent;
    // No click was sent after the kill: the lease must be the view's own acquire.
    trial.lease_without_click = report.focus_state?.leaseHeld === true && (report.lease_events ?? []).every((e) => e.kind !== "lease_error");
    if (!trial.lease_without_click || report.error) {
      const lease = await cliLease(focus.session, focus.epoch).catch((e) => ({ ok: false, code: String(e) }));
      result.stale_lease.push({ trial: n, report_error: report.error ?? null, lease_events: report.lease_events ?? null, cli_lease_takeover_false: lease, at: new Date().toISOString() });
    }
    if (values["inject-gap"]) {
      // Negative check: drop the next output frame on every view, then let the tickers write.
      trial.injected_gap_views = (await probe({ op: "fault", kind: "gap" })).views;
      await sleep(1_500);
    }
    const after = values["inject-gap"] ? await probe({ op: "uikill" }) : report;
    trial.views = [];
    for (const a of agents) {
      const viewSeqs = (after.seqs ?? []).filter((s) => s.session === a.session);
      const w = (report.views ?? []).find((v) => v.session === a.session) ?? {};
      trial.views.push({
        agent: a.agent, focused: a === focus,
        ready_ms: w.ready_ms ?? null,
        attached: w.ready_at !== undefined,
        fidelity: await compareAtSameSeq(a.session, a.epoch).catch((e) => ({ equal: false, error: e.message })),
        seq_views: viewSeqs.length,
        skipped: viewSeqs.reduce((k, s) => k + s.skipped.length, 0),
        doubled: viewSeqs.reduce((k, s) => k + s.doubled_count, 0),
        resyncs: viewSeqs.reduce((k, s) => k + s.resyncs, 0),
        seq_detail: viewSeqs.map((s) => ({ base: s.base, last: s.last, outputs: s.outputs, skipped: s.skipped.slice(0, 5), doubled: s.doubled.slice(0, 5), attaches: s.attaches })),
      });
    }
    const rows = await sessionRows();
    trial.agents_kept = agents.every((a) => { const r = rows.find((x) => x.session_id === a.session && x.runtime_epoch === epochsBefore.get(a.session)); return r?.state === "running"; });
    trial.grid_equal = trial.views.every((v) => v.fidelity.equal);
    trial.seq_clean = trial.views.every((v) => v.seq_views > 0 && v.skipped === 0 && v.doubled === 0);
    trial.others_attached = trial.views.every((v) => v.attached);
    trial.pass = trial.echo_rendered && trial.focused_pane_restored && trial.lease_without_click && trial.grid_equal && trial.seq_clean && trial.others_attached && trial.agents_kept;
    result.trials.push(trial);
    log(`trial ${n}/${trials}: ${trial.pass ? "ok" : "FAIL"} usable ${trial.usable_ms === null ? "-" : Math.round(trial.usable_ms)} ms, start-to-echo ${trial.process_start_to_echo_ms ?? "-"} ms, grid ${trial.grid_equal}, seq ${trial.seq_clean}, lease ${trial.lease_without_click}, focus ${trial.focused_pane_restored}, others ${trial.views.slice(1).map((v) => v.ready_ms === null ? "-" : Math.round(v.ready_ms)).join("/")}`);
  }

  if (Number(values["flood-mib"]) > 0) result.flood = await floodPhase(project, Number(values["flood-mib"]));

  const ts = result.trials;
  const usable = ts.map((t) => t.usable_ms).filter((x) => typeof x === "number");
  const startToEcho = ts.map((t) => t.process_start_to_echo_ms).filter((x) => typeof x === "number");
  const count = (key) => `${ts.filter((t) => t[key]).length}/${ts.length}`;
  const p95 = percentile(usable, 95);
  result.summary = {
    trials: ts.length,
    correctness: {
      grid_equals_model: count("grid_equal"),
      lease_without_click: count("lease_without_click"),
      no_skipped_or_doubled_seq: count("seq_clean"),
      other_views_attached: count("others_attached"),
      focused_pane_restored: count("focused_pane_restored"),
      echo_rendered: count("echo_rendered"),
      agents_kept: count("agents_kept"),
    },
    usable_ms: { n: usable.length, p50: percentile(usable, 50), p95, max: usable.length ? Math.max(...usable) : null, target_ms: TARGET_MS, band_ms: BAND_MS, within_target: p95 !== null && p95 < TARGET_MS, within_band: p95 !== null && p95 < BAND_MS },
    process_start_to_echo_ms: { n: startToEcho.length, p50: percentile(startToEcho, 50), p95: percentile(startToEcho, 95), note: "information only (Tauri cold start has its own 3 s target)" },
    other_views_ready_ms_p95: percentile(ts.flatMap((t) => t.views.slice(1).map((v) => v.ready_ms)).filter((x) => typeof x === "number"), 95),
    timing_evidence: values["quiet-window"] ? `quiet window: ${values["quiet-window"]}` : "not evidence: no quiet window named (correctness rows still count)",
    environment: result.run.console_locked ? "console LOCKED: echo render and catch-up timing are environmental; correctness rows still count" : "console unlocked",
  };
  const floodOk = !result.flood || (result.flood.generator_finished && result.flood.view_caught_up && result.flood.fidelity.equal === true && result.flood.head_seq_advances > 2);
  result.summary.flood = result.flood ? { ok: floodOk, webcontent_peak_mib: result.flood.webcontent_peak_mib, lease_held_at_end: result.flood.lease_held_at_end, resyncs: result.flood.view_resyncs } : null;
  const allPass = ts.length === trials && ts.every((t) => t.pass) && floodOk;
  // With --inject-gap the gate must fail on the seq row in every trial; the run then passes as a negative check.
  result.summary.pass = values["inject-gap"] ? ts.length === trials && ts.every((t) => !t.seq_clean) : allPass;
  result.summary.mode = values["inject-gap"] ? "negative check: every trial must fail the seq row" : "gate";
  finish(result.summary.pass ? 0 : 1);
} catch (error) {
  result.error = error.stack ?? String(error);
  log(`error: ${result.error}`);
  finish(1);
}
