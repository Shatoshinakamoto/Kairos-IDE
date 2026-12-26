#!/usr/bin/env node
// KAI-195: starts a drain (the Focus list's "Drain now" button through KSP install.drain, or by hand)
// as a one-shot launchd job, so it outlives the kairosd and kairos-pty it stops. The job runs this
// script again with --job:
//   caffeinate -ims node drain-launch.mjs --job
//     -> heavy.mjs --label "drain" -- node drain.mjs --hold-minutes 120 -- node drain-install.mjs
// so agents keep working while the job waits for the heavy queue, are paused (KAI-220 drain.mjs)
// only once it holds the lock, and resume when kairosd comes back. The job then reports: report.md
// in its state directory, a Kairos notice (or a macOS banner), and exits.
// The plist lives in the state directory, never in LaunchAgents, so it cannot run again at login.
// Usage: node scripts/drain-launch.mjs [--repo <canonical>] [--support <dir>] [--expected <sha>]
//          [--notify-task <KEY>] [--kairos <bin>] [--dry-run] [--json]
// --kairos is the CLI drain.mjs pauses and resumes with; kairosd passes its own runtime's, so the
// pause speaks the running coordinator's protocol whatever ~/.local/bin/kairos points to.
// A running coordinator from before KAI-220 cannot pause (it has no session.resume_paused): the
// job then runs drain-install.mjs without drain.mjs, whose own suspend_for_restart closes the agents
// and the new kairosd resumes them, as the drain kits did. This is how the first batched drain
// installs the pause itself; the log, report.md and the notice say so.
// Exit codes: 0 started; 3 a drain job is already running; 2 bad arguments or missing scripts.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDENTITY } from "./fork-identity.mjs";
import { coordinatorCanPause, systemIo } from "./drain-install.mjs";

export const LABEL = "local.kairos.drain";
export const ALREADY_RUNNING = 3;
/** Shown beside the drain in the Kairos Schedule (KAI-246). */
export const DRAIN_WHY = "Installs merged changes to the terminal host or the database. Every agent pauses while it runs, then resumes.";
const DEFAULT_REPO = fileURLToPath(new URL("..", import.meta.url));
// The drain's own scripts come from beside this file; --repo is the canonical checkout it installs.
// Both are the canonical checkout in use; a feature worktree can dry-run the job against canonical.
const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function parseArgs(argv) {
  const options = { job: false, dryRun: false, json: false, repo: DEFAULT_REPO, support: join(homedir(), "Library", "Application Support", IDENTITY.supportFolder), home: homedir(), expected: null, notifyTask: null, kairos: null, state: null, holdMinutes: 120 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--job") options.job = true;
    else if (flag === "--dry-run") options.dryRun = true;
    else if (flag === "--json") options.json = true;
    else if (["--repo", "--support", "--home", "--expected", "--notify-task", "--kairos", "--state"].includes(flag)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      options[flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    } else throw new Error(`unknown option ${flag}`);
  }
  if (options.expected !== null && !/^[0-9a-f]{40}$/.test(options.expected)) throw new Error("--expected must be a full commit SHA");
  if (options.notifyTask !== null && !/^[A-Z][A-Z0-9]{1,9}-\d+$/.test(options.notifyTask)) throw new Error("--notify-task must be a task key");
  if (options.kairos !== null && !isAbsolute(options.kairos)) throw new Error("--kairos must be an absolute path");
  options.repo = resolve(options.repo);
  return options;
}

/** The launchd job description; ProgramArguments re-runs this script with --job. */
export function plist({ node, script, state, options }) {
  const args = ["/usr/bin/caffeinate", "-ims", node, script, "--job", "--state", state, "--repo", options.repo, "--support", options.support, "--home", options.home,
    ...(options.expected ? ["--expected", options.expected] : []), ...(options.notifyTask ? ["--notify-task", options.notifyTask] : []),
    ...(options.kairos ? ["--kairos", options.kairos] : []), ...(options.dryRun ? ["--dry-run"] : [])];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(`${join(options.home, ".local/bin")}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>${xml(join(state, "drain.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(state, "drain.log"))}</string>
  <key>WorkingDirectory</key><string>${xml(state)}</string>
</dict>
</plist>
`;
}

// The checkout's pinned node (resolved, so a pnpm install during the drain cannot swap it), else this one.
const jobNode = () => { const pinned = join(SCRIPTS, "../node_modules/.bin/node"); return existsSync(pinned) ? realpathSync(pinned) : process.execPath; };
const launchctl = (...args) => spawnSync("launchctl", args, { encoding: "utf8", timeout: 30_000 });

/** Registers the job. Refuses while a drain job runs; clears a finished one. */
export function launch(options, { now = new Date(), run = launchctl, uid = process.getuid?.() } = {}) {
  for (const file of ["heavy.mjs", "drain-install.mjs", ...(options.dryRun ? [] : ["drain.mjs"])]) {
    if (!existsSync(join(SCRIPTS, file))) throw new Error(`${resolve(SCRIPTS, file)} is missing; this checkout is older than the drain scripts`);
  }
  if (options.kairos !== null && !existsSync(options.kairos)) throw new Error(`--kairos ${options.kairos} does not exist`);
  const domain = `gui/${uid}`;
  const current = run("print", `${domain}/${LABEL}`);
  if (current.status === 0) {
    if (/\bstate = running\b/.test(current.stdout)) return { code: ALREADY_RUNNING, message: "a drain job is already running" };
    run("bootout", `${domain}/${LABEL}`);
  }
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const state = options.state ?? join(options.home, "Library", "Caches", "kairos", `drain-${stamp}`);
  mkdirSync(state, { recursive: true });
  const file = join(state, `${LABEL}.plist`);
  writeFileSync(file, plist({ node: jobNode(), script: join(SCRIPTS, "drain-launch.mjs"), state, options }));
  const boot = run("bootstrap", domain, file);
  if (boot.status !== 0) throw new Error(`launchctl bootstrap failed: ${(boot.stderr || boot.stdout).trim()}`);
  return { code: 0, state, label: LABEL, log: join(state, "drain.log"), dry_run: options.dryRun, expected: options.expected };
}

const say = (line) => process.stdout.write(`drain-job: ${new Date().toISOString()} ${line}\n`);
const exited = (child) => new Promise((done) => { child.on("error", () => done(127)); child.on("exit", (code, signal) => done(code ?? (signal ? 128 : 1))); });

/**
 * The command the heavy job runs. `canPause` is coordinatorCanPause for the running coordinator:
 * only `false` (a coordinator known to predate KAI-220) skips drain.mjs; unknown keeps the pause,
 * which then fails safe (exit 75, nothing stopped).
 */
export function innerCommand(options, canPause, node = process.execPath) {
  const install = [node, join(SCRIPTS, "drain-install.mjs"), "--repo", options.repo, "--support", options.support, "--home", options.home, "--state", options.state,
    ...(options.expected ? ["--expected", options.expected] : []), ...(options.dryRun ? ["--dry-run"] : [])];
  const pause = canPause === false ? "skipped" : "drain.mjs";
  // A dry run checks the job's environment (launchd, heavy, git, TCC) without pausing anyone.
  if (options.dryRun || pause === "skipped") return { argv: install, pause };
  return { argv: [node, join(SCRIPTS, "drain.mjs"), "--hold-minutes", String(options.holdMinutes), ...(options.kairos ? ["--kairos", options.kairos] : []), "--", ...install], pause };
}

const PAUSE_SKIPPED = "The running coordinator predates KAI-220's pause, so agents were not paused first: drain-install's suspend_for_restart closed them and the new kairosd resumed them.";
const PAUSE_WILL_SKIP = "The running coordinator predates KAI-220's pause: drain-install's suspend_for_restart closes the agents and the new kairosd resumes them.";

/** The launchd job: heavy -> drain.mjs (pause) -> drain-install.mjs, then the report. */
export async function job(options, { canPause = () => { const rt = systemIo({ log: () => {} }).coordinatorRuntime(options.home); return rt === null ? null : coordinatorCanPause(rt); } } = {}) {
  const node = process.execPath;
  const { argv: inner, pause } = innerCommand(options, canPause(), node);
  if (pause === "skipped") say(PAUSE_WILL_SKIP);
  say(`queued for the heavy lock; expected end about 30 minutes after it starts (install-cli builds in about 5, cap 60)`);
  const code = await exited(spawn(node, [join(SCRIPTS, "heavy.mjs"), "--label", `drain${options.dryRun ? " (dry run)" : ""}: pause agents, stop kairosd and kairos-pty, install-cli`, "--why", DRAIN_WHY, "--", ...inner], { stdio: "inherit" }));
  say(`heavy job ended with ${code}`);
  let receipt = null;
  try { receipt = JSON.parse(readFileSync(join(options.state, "receipt.json"), "utf8")); } catch { /* none: nothing was stopped */ }
  const report = reportText({ code, receipt, options, pause });
  writeFileSync(join(options.state, "report.md"), report.body);
  say(report.title);
  notify(options, report);
  return code;
}

export function reportText({ code, receipt, options, pause = "drain.mjs" }) {
  const short = (sha) => (sha ? sha.slice(0, 8) : "none");
  const lines = [];
  let title;
  if (options.dryRun) title = code === 0 ? "Drain dry run passed" : `Drain dry run failed (exit ${code})`;
  else if (receipt?.status === "installed") title = `Drain done: installed ${short(receipt.cutoff)}`;
  else if (receipt === null) title = `Drain did not run (exit ${code}); nothing was stopped`;
  else title = `Drain failed (exit ${code})`;
  lines.push(`# ${title}`, "");
  if (pause === "skipped") lines.push(`- ${options.dryRun ? PAUSE_WILL_SKIP : PAUSE_SKIPPED}`);
  if (receipt !== null) {
    lines.push(`- Installed ${short(receipt.cutoff)} over the last drain ${short(receipt.previous_drain)}; requested at ${short(receipt.expected)}.`);
    lines.push(`- Drain commits installed: ${receipt.drained.length}`);
    for (const commit of receipt.drained) lines.push(`  - ${short(commit.sha)} ${commit.subject}`);
    if (receipt.arrived_after_request.length) lines.push(`- Merged after the request and installed too: ${receipt.arrived_after_request.length}`);
    if (receipt.carried.length) lines.push(`- Carried to the next drain (merged during it): ${receipt.carried.map((c) => short(c.sha)).join(", ")}`);
  }
  lines.push(`- Exit ${code}: 0 done; 75 the pause failed or the heavy queue refused; 76 installed but agents not resumed (run kairos session resume-paused); 66 a session would not close, nothing installed; 62 the install failed and the old services came back; 61 the new kairosd does not answer; 2x a check failed before anything stopped.`);
  lines.push("- Kairos.app is not rebuilt by a drain; agents install frontend changes. If agents look frozen, click Allow on the macOS Documents prompt.");
  lines.push(`- Log: ${join(options.state, "drain.log")}`);
  return { title, body: `${lines.join("\n")}\n` };
}

function notify(options, report) {
  const body = report.body.split("\n").filter((line) => line.startsWith("- ")).slice(0, 3).join(" ").replace(/^- /, "");
  if (options.notifyTask) {
    const result = spawnSync(join(options.home, ".local/bin/kairos"), ["notify", "--task", options.notifyTask, "--title", report.title, "--body", body.slice(0, 900), "--file", join(options.state, "report.md")], { encoding: "utf8", timeout: 60_000 });
    say(`kairos notify rc=${result.status}`);
    if (result.status === 0) return;
  }
  spawnSync("/usr/bin/osascript", ["-e", `display notification ${JSON.stringify(body.slice(0, 200))} with title ${JSON.stringify(report.title)}`], { timeout: 20_000 });
}

async function main(argv) {
  let options;
  try { options = parseArgs(argv); } catch (error) { process.stderr.write(`drain-launch: ${error.message}\n`); return 2; }
  if (options.job) {
    if (options.state === null) { process.stderr.write("drain-launch: --job needs --state\n"); return 2; }
    return job(options);
  }
  // Windows has no launchd. kairosd refuses a drain there too; by hand it would end in a riddle.
  if (process.platform === "win32") { process.stderr.write("drain-launch: a drain is a launchd job of macOS; on Windows run the installer again instead\n"); return 2; }
  try {
    const result = launch(options);
    process.stdout.write(options.json ? `${JSON.stringify(result)}\n` : `${result.code === 0 ? `drain job started; log: ${result.log}` : result.message}\n`);
    return result.code;
  } catch (error) {
    process.stderr.write(`drain-launch: ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
