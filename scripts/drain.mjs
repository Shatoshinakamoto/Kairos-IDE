// KAI-220: runs a drain (an install, a host restart, a long maintenance step) without waiting for
// agents to finish their work. It pauses every agent first (`kairos session pause-all`: interrupt,
// quit, close; shells and command sessions keep running), runs the command, then resumes the paused
// agents into their own conversations (`kairos session resume-paused`), also when the command fails
// or this script is interrupted. A command that restarts kairosd resumes them on its own (kairosd's
// startup pass), but only when the user switched sessions.resume_after_restart on (KWB-18: off at
// first in this fork); resume-paused then finds none. If this script dies, the pause's hold (default
// 120 min) resumes them.
// Run it inside the heavy queue so agents are not paused while the job waits for its turn:
//   pnpm run heavy -- --label drain -- node scripts/drain.mjs -- <command> [args...]
// The command must then not enter heavy itself (the queue would deadlock): build first, drain after.
// A drain that stops the PTY host must run outside it (a launchd job), as every install drain does.
// Usage: node scripts/drain.mjs [--hold-minutes N] [--kairos <bin>] [--resume-wait <minutes>] [--] <command> [args...]
// Exit codes: the command's own; 75 when the pause fails (the command did not run); 76 when the
// command succeeded but the paused agents could not be resumed.
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

export const PAUSE_FAILED = 75;
export const RESUME_FAILED = 76;
const DEFAULT_HOLD_MINUTES = 120;

export function parseDrainArgs(input) {
  const argv = input[0] === "--" ? input.slice(1) : input;
  const options = { holdMinutes: DEFAULT_HOLD_MINUTES, kairos: process.env.KAIROS_CLI || "kairos", resumeWaitMs: 5 * 60_000 };
  let i = 0;
  for (; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--") {
      i += 1;
      break;
    }
    if (!flag.startsWith("--")) break;
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    i += 1;
    if (flag === "--kairos") {
      options.kairos = value;
    } else if (flag === "--hold-minutes" || flag === "--resume-wait") {
      const minutes = Number(value);
      const max = flag === "--hold-minutes" ? 1_440 : 60;
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > max) throw new Error(`${flag} must be a whole number of minutes from 0 to ${max}, got "${value}"`);
      if (flag === "--hold-minutes") options.holdMinutes = minutes;
      else options.resumeWaitMs = minutes * 60_000;
    } else {
      throw new Error(`unknown flag ${flag}`);
    }
  }
  if (i >= argv.length) throw new Error("usage: drain [--hold-minutes N] [--kairos <bin>] [--resume-wait <minutes>] [--] <command> [args...]");
  return { ...options, command: argv[i], args: argv.slice(i + 1) };
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Runs one child. This script never dies of SIGINT, SIGTERM or SIGHUP while it runs one: it calls
 * `onSignal` and, with `relay`, passes SIGTERM and SIGHUP to the child. SIGINT is never relayed,
 * because a terminal's Ctrl-C already reaches the child through its process group.
 */
function run(command, args, { relay: pass = true, onSignal = () => {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit" });
    const relay = (signal) => {
      if (pass && signal !== "SIGINT") child.kill(signal);
      onSignal(signal);
    };
    for (const signal of SIGNALS) process.on(signal, relay);
    const done = (result) => {
      for (const signal of SIGNALS) process.off(signal, relay);
      resolve(result);
    };
    child.on("error", (error) => done({ code: 127, signal: null, error }));
    child.on("exit", (code, signal) => done({ code, signal }));
  });
}

const log = (line) => process.stderr.write(`drain: ${new Date().toISOString()} ${line}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function drain(options, { retryMs = 5_000, now = Date.now } = {}) {
  const hold = options.holdMinutes > 0 ? ["--hold-minutes", String(options.holdMinutes)] : [];
  log(`pausing every agent${options.holdMinutes > 0 ? ` (hold ${options.holdMinutes} min)` : ""}`);
  let interrupted = null;
  const paused = await run(options.kairos, ["session", "pause-all", "--deadline-ms", "15000", ...hold], { relay: false, onSignal: (signal) => { interrupted = signal; } });
  if (paused.code !== 0) {
    log(`pause failed (${paused.error?.message ?? `exit ${paused.code ?? paused.signal}`}); the command did not run`);
    // A pause cut short may have closed some agents already.
    await resume(options, { retryMs, now, waitMs: 0 });
    return PAUSE_FAILED;
  }
  let code = 130;
  if (interrupted === null) {
    log(`running ${[options.command, ...options.args].join(" ")}`);
    const result = await run(options.command, options.args);
    code = result.code ?? (result.signal === null ? 1 : 128);
    log(`command ended (${result.error?.message ?? (result.signal ? `signal ${result.signal}` : `exit ${result.code}`)}); resuming paused agents`);
  } else {
    log(`${interrupted} during the pause; the command did not run; resuming paused agents`);
  }
  const resumed = await resume(options, { retryMs, now, waitMs: options.resumeWaitMs });
  return resumed || code !== 0 ? code : RESUME_FAILED;
}

/** `kairos session resume-paused`, retried until kairosd answers (the command may have restarted it). */
async function resume(options, { retryMs, now, waitMs }) {
  // From here on an interrupt waits: the resume is the point of this script.
  const ignore = (signal) => log(`${signal} ignored until the paused agents are resumed`);
  for (const signal of SIGNALS) process.on(signal, ignore);
  try {
    const until = now() + waitMs;
    for (let attempt = 1; ; attempt += 1) {
      const resumed = await run(options.kairos, ["session", "resume-paused"], { relay: false });
      if (resumed.code === 0) return true;
      if (now() + retryMs > until) {
        log(`resume failed after ${attempt} attempt(s); run: kairos session resume-paused (kairosd's next start resumes them only when sessions.resume_after_restart is on)`);
        return false;
      }
      await sleep(retryMs);
    }
  } finally {
    for (const signal of SIGNALS) process.off(signal, ignore);
  }
}

async function main() {
  let options;
  try {
    options = parseDrainArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`drain: ${error.message}\n`);
    process.exit(2);
  }
  process.exit(await drain(options));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
