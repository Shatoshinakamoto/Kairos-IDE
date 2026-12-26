#!/usr/bin/env node
// KAI-159 lane 4 drill: the app holds a macOS restart while kairosd closes
// every agent, without restarting this Mac. A probe build of kairos-desktop
// posts NSWorkspaceWillPowerOffNotification inside its own process and then
// quits (KAIROS_PROBE_POWER_OFF=notify), which runs the same observer and
// applicationShouldTerminate: path a real restart runs. Cases:
//
//   quit     an ordinary quit (as Cmd-Q): the app exits at once, no hold, and
//            the live sessions keep running (B8).
//   restart  power-off then quit: the app holds, shows "Closing N agents
//            safely before restart", calls session.suspend_for_restart, exits
//            within the hold cap, and the sessions are no longer running.
//   nodaemon power-off with no kairosd: the hold ends at once.
//   silent   power-off with a kairosd that never answers the suspend: the app
//            still quits by the hold cap (13 s), so a restart is never blocked.
//   slow     power-off with a kairosd that answers after 4 s: the window
//            "Closing 2 agents safely before restart" stays up meanwhile
//            (logged, and captured with --screenshot when this terminal may
//            record the screen).
//
// Each case runs against a scratch kairosd (`--support` in a temporary folder)
// and a scratch kairos-pty, never the live ones, and the probe build carries
// its own bundle identifier so the installed Kairos.app's single-instance
// plugin does not swallow it.
//
// Usage: node apps/desktop/scripts/restart-hold-drill.mjs (--build | --binary <probe build>)
//          [--pty <kairos-pty>] [--sessions N] [--cases quit,restart,nodaemon] [--screenshot <png>]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const CRATE = join(REPO, "apps/desktop/src-tauri");
const IDENTIFIER = `${IDENTITY.identifier}.restartdrill`;
/** src/restart_hold/mod.rs HOLD_CAP (13 s) plus WATCHDOG_SLACK (0.5 s). */
const HOLD_CAP_MS = 13_500;
const TRIGGER_AFTER_MS = 4_000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export function parseArgs(argv) {
  const options = {
    binary: null, build: false, sessions: 3, cases: ["quit", "restart", "nodaemon", "silent", "slow"], screenshot: null,
    pty: process.env.KAIROS_PTY_BIN ?? join(homedir(), `Applications/${IDENTITY.product}.app/Contents/Resources/daemon/kairos-pty/kairos-pty`),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--build") { options.build = true; continue; }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    i += 1;
    if (flag === "--binary") options.binary = resolve(value);
    else if (flag === "--pty") options.pty = resolve(value);
    else if (flag === "--sessions") options.sessions = Number(value);
    else if (flag === "--cases") options.cases = value.split(",");
    else if (flag === "--screenshot") options.screenshot = resolve(value);
    else throw new Error(`unknown option ${flag}`);
  }
  if (!options.binary === !options.build) throw new Error("pass exactly one of --build or --binary <probe build>");
  return options;
}

/** A probe build with the drill's own identifier, copied out of the shared target. */
function buildProbe(into) {
  spawnSync("find", [CRATE, "-type", "f", "-not", "-path", "*/gen/*", "-exec", "touch", "{}", "+"]);
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ?? join(homedir(), "Library/Caches/kairos/cargo-target-tauri"),
    TAURI_CONFIG: JSON.stringify({ identifier: IDENTIFIER }),
  };
  const output = execFileSync("cargo", ["build", "--locked", "--features", "probe", "--message-format=json-render-diagnostics"],
    { cwd: CRATE, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000 });
  const rows = output.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  const bin = rows.find((row) => row.reason === "compiler-artifact" && row.target?.name === "kairos-desktop" && row.target.kind.includes("bin") && row.executable);
  if (!bin) throw new Error("cargo reported no kairos-desktop executable");
  const copy = join(into, "kairos-desktop-probe");
  copyFileSync(bin.executable, copy);
  chmodSync(copy, 0o755);
  return copy;
}

function cli(support, args) {
  const out = spawnSync(process.execPath, [join(REPO, "apps/cli/dist/main.js"), ...args], { env: { ...process.env, KAIROS_SUPPORT: support }, encoding: "utf8", timeout: 60_000 });
  if (out.status !== 0) throw new Error(`kairos ${args.join(" ")}: ${out.stderr || out.stdout}`);
  return out.stdout;
}

async function startKairosd(support, pty) {
  const child = spawn(process.execPath, [join(REPO, "services/kairosd/dist/main.js"), "--support", support],
    { env: { ...process.env, KAIROS_PTY_BIN: pty }, stdio: ["ignore", "ignore", "pipe"], detached: false });
  for (let i = 0; i < 100 && !existsSync(join(support, "run", "ksp.sock")); i += 1) await sleep(100);
  if (!existsSync(join(support, "run", "ksp.sock"))) throw new Error("scratch kairosd did not open its socket");
  return child;
}

/** Live sessions (starting or running) as `session list --json` reports them. */
function liveSessions(support) {
  const list = JSON.parse(cli(support, ["session", "list", "--all", "--json"]));
  const sessions = list.sessions ?? list;
  return sessions.filter((s) => s.state === "running" || s.state === "starting");
}

function sessionStates(support) {
  const list = JSON.parse(cli(support, ["session", "list", "--all", "--json"]));
  return (list.sessions ?? list).map((s) => ({ session_id: s.session_id, state: s.state, exit: s.exit ?? null }));
}

function makeSessions(support, count) {
  cli(support, ["project", "create", "--name", "restart-drill"]);
  const projects = JSON.parse(cli(support, ["project", "list", "--json"]));
  const project = (projects.projects ?? projects)[0].project_id;
  cli(support, ["task", "create", "--project", project, "--title", "restart drill"]);
  const tasks = JSON.parse(cli(support, ["task", "list", "--json"]));
  const task = (tasks.tasks ?? tasks)[0].task_id;
  // A stand-in agent: it ends on its own at the provider's interrupt (Ctrl-C), as an agent CLI should.
  for (let i = 0; i < count; i += 1) {
    cli(support, ["session", "create", "--task", task, "--provider", "generic", "--", "/bin/sh", "-c", "trap 'echo interrupted; exit 0' INT; while :; do sleep 1; done"]);
  }
}

/** M2 frames: a 4-byte big-endian body length, type 0x01 (control), three zero bytes, JSON. */
const controlFrame = (message) => {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length, 0);
  header[4] = 0x01;
  return Buffer.concat([header, body]);
};

/**
 * A scripted kairosd: it answers hello and session.list (two live sessions), and answers the
 * suspend after `suspendAfterMs`, or never when that is null.
 */
function fakeKairosd(support, suspendAfterMs) {
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 });
  writeFileSync(join(support, "run", "ksp.token"), "drill-token");
  const seen = [];
  const server = createServer((socket) => {
    let pending = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8 && pending.length >= 8 + pending.readUInt32BE(0)) {
        const length = pending.readUInt32BE(0);
        const message = JSON.parse(pending.subarray(8, 8 + length).toString("utf8"));
        pending = pending.subarray(8 + length);
        seen.push({ type: message.type, at: Date.now() });
        const reply = (body) => socket.write(controlFrame({ v: 1, kind: "res", id: message.id, type: message.type, ok: true, body }));
        if (message.type === "hello") reply({ protocol: { major: 1, minor: 0 } });
        else if (message.type === "session.list") reply({ sessions: [{}, {}], next_cursor: null });
        else if (message.type === "session.suspend_for_restart" && suspendAfterMs !== null) {
          setTimeout(() => { if (!socket.destroyed) reply({ suspended: 2, forced: 0, already_ended: 0 }); }, suspendAfterMs);
        }
      }
    });
  });
  return new Promise((done) => server.listen(join(support, "run", "ksp.sock"), () => done({ server, seen })));
}

function holdLog(support) {
  const file = join(support, "logs", "restart-hold.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

async function runApp(binary, support, mode, screenshot) {
  const started = Date.now();
  const app = spawn(binary, [], {
    env: { ...process.env, KAIROS_SUPPORT: support, KAIROS_PROBE_POWER_OFF: mode, KAIROS_PROBE_POWER_OFF_AFTER_MS: String(TRIGGER_AFTER_MS) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  app.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-6000)));
  const exited = new Promise((done) => app.once("exit", (code, signal) => done({ code, signal, at: Date.now() })));
  let shot = null;
  if (screenshot) {
    await sleep(TRIGGER_AFTER_MS + 700);
    const capture = spawnSync("/usr/sbin/screencapture", ["-x", screenshot], { encoding: "utf8" });
    shot = { path: screenshot, status: capture.status, stderr: capture.stderr.trim() };
  }
  const exit = await Promise.race([exited, sleep(TRIGGER_AFTER_MS + HOLD_CAP_MS + 15_000).then(() => null)]);
  if (exit === null) app.kill("SIGKILL");
  const log = holdLog(support);
  const trigger = log.find((line) => line.event === "power_off_notification" || line.event === "quit" || line.event === "hold_start");
  return {
    exit, stderrTail: stderr.split("\n").filter((l) => l.includes("restart-hold")).slice(-6),
    log, shot,
    // From the probe's trigger (first log line) to process exit.
    quitMs: exit && trigger ? exit.at - trigger.at_ms : null,
    wallMs: Date.now() - started,
  };
}

export async function runDrill(options) {
  if (process.platform !== "darwin") return { status: "skipped", reason: "macOS only" };
  const root = mkdtempSync("/tmp/khd-");
  const result = { status: "failed", failures: [], cases: {} };
  const fail = (message) => result.failures.push(message);
  const children = [];
  try {
    const binary = options.build ? buildProbe(root) : options.binary;
    result.binary = binary;
    for (const name of options.cases) {
      const support = mkdtempSync(join(root, `${name.slice(0, 3)}-`));
      const evidence = (result.cases[name] = {});
      let kairosd = null;
      let fake = null;
      if (name === "silent" || name === "slow") fake = await fakeKairosd(support, name === "slow" ? 4_000 : null);
      if (name === "quit" || name === "restart") {
        kairosd = await startKairosd(support, options.pty);
        children.push(kairosd);
        makeSessions(support, options.sessions);
        for (let i = 0; i < 50 && liveSessions(support).length < options.sessions; i += 1) await sleep(200);
        evidence.liveBefore = liveSessions(support).length;
        if (evidence.liveBefore !== options.sessions) fail(`${name}: ${evidence.liveBefore} of ${options.sessions} sessions live before the quit`);
      }
      const run = await runApp(binary, support, name === "quit" ? "quit" : "notify", name === "slow" ? options.screenshot : null);
      if (fake) {
        evidence.kairosdSaw = fake.seen.map((entry) => entry.type);
        fake.server.close();
      }
      Object.assign(evidence, run);
      if (run.exit === null) fail(`${name}: the app did not exit`);
      const hold = run.log.find((line) => line.event === "hold");
      if (name === "quit") {
        if (!run.log.some((line) => line.event === "quit" && line.held === false)) fail("quit: no unheld quit logged");
        if (run.log.some((line) => line.event === "hold_start")) fail("quit: an ordinary quit held");
        if (run.quitMs === null || run.quitMs > 2_000) fail(`quit: exit took ${run.quitMs} ms, expected at once`);
        await sleep(500);
        evidence.liveAfter = liveSessions(support).length;
        if (evidence.liveAfter !== options.sessions) fail(`quit: ${evidence.liveAfter} sessions live after an ordinary quit, expected ${options.sessions} (B8)`);
      } else if (name === "restart") {
        if (!run.log.some((line) => line.event === "power_off_notification")) fail("restart: the observer did not record the notification");
        if (!run.log.some((line) => line.event === "hold_start" && line.reason === "restart")) fail("restart: no hold started");
        if (!hold) fail("restart: no hold result logged");
        else {
          if (hold.agents !== options.sessions) fail(`restart: the window counted ${hold.agents} agents, expected ${options.sessions}`);
          if (!hold.result) fail(`restart: suspend failed: ${JSON.stringify(hold.error)}`);
          else if (hold.result.suspended + hold.result.forced + hold.result.already_ended !== options.sessions) fail(`restart: suspend result ${JSON.stringify(hold.result)} does not cover ${options.sessions} sessions`);
        }
        if (run.quitMs === null || run.quitMs > HOLD_CAP_MS) fail(`restart: quit took ${run.quitMs} ms, past the ${HOLD_CAP_MS} ms cap`);
        evidence.sessionsAfter = sessionStates(support);
        evidence.liveAfter = evidence.sessionsAfter.filter((s) => s.state === "running" || s.state === "starting").length;
        if (evidence.liveAfter !== 0) fail(`restart: ${evidence.liveAfter} sessions still live after the hold`);
      } else if (name === "silent") {
        const reply = run.log.find((line) => line.event === "hold" || line.event === "watchdog_reply");
        if (!run.log.some((line) => line.event === "hold_start")) fail("silent: no hold started");
        if (!reply) fail("silent: neither the worker nor the watchdog replied");
        if (run.quitMs === null || run.quitMs > HOLD_CAP_MS + 1_000) fail(`silent: quit took ${run.quitMs} ms, past the ${HOLD_CAP_MS} ms cap`);
        if (run.quitMs !== null && run.quitMs < 10_000) fail(`silent: quit after ${run.quitMs} ms; the hold should wait for kairosd's deadline`);
        if (!evidence.kairosdSaw?.includes("session.suspend_for_restart")) fail("silent: the app never asked kairosd to suspend");
      } else if (name === "slow") {
        const window = run.log.find((line) => line.event === "window" && line.text === "Closing 2 agents safely before restart");
        if (!window) fail(`slow: the window never said "Closing 2 agents safely before restart"`);
        if (!hold?.result || hold.result.suspended !== 2) fail(`slow: hold result ${JSON.stringify(hold)}`);
        if (run.quitMs === null || run.quitMs < 3_500 || run.quitMs > 6_000) fail(`slow: quit took ${run.quitMs} ms; expected just after kairosd's 4 s answer`);
      } else if (name === "nodaemon") {
        if (!hold || !hold.error) fail("nodaemon: expected a hold that ends with a connect error");
        if (run.quitMs === null || run.quitMs > 3_000) fail(`nodaemon: quit took ${run.quitMs} ms with no kairosd, expected at once`);
      }
      if (kairosd) {
        kairosd.kill("SIGTERM");
        await new Promise((done) => (kairosd.exitCode !== null ? done() : kairosd.once("exit", done)));
      }
    }
    if (result.failures.length === 0) result.status = "passed";
    return result;
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    // kairos-pty hosts started for the scratch kairosd stop with their support folder's socket gone.
    spawnSync("/usr/bin/pkill", ["-f", `${root}/`]);
    rmSync(root, { recursive: true, force: true });
  }
}

// Compared as a URL made by Node: on Windows the text file://C:\... never matched, so the script ended without a word.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runDrill(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === "passed" || result.status === "skipped" ? 0 : 1;
}
