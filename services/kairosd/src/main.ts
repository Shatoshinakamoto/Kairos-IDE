#!/usr/bin/env node
// kairosd entry. With no flags it runs the coordinator, because the
// LaunchAgent's ProgramArguments are just node and this file (M13 section 6.1).
// `--version` prints the version and exits. `--support <dir>` overrides the
// per-user root for tests and drills. `restore --from <backup>` restores kairos.db
// offline (outline 2.4): it takes the singleton lock, so it refuses while kairosd runs.
import { fstatSync, readFileSync } from "node:fs";
import { BUILD_FLAGS } from "./build-flags.js";
import { EXIT, StartupError } from "./files.js";
import { seedRuntimeTokens } from "./ksp/test-identity.js";
import { failureLine, recordFailure } from "./log.js";
import { defaultSupport } from "./paths.js";
import { normalizeWindowsEnvironment } from "./windows-env.js";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

if (process.platform === "win32") normalizeWindowsEnvironment(process.env);

type Parsed = { version: boolean; support: string | null; holdRecoveringMs: number; hostTimeoutMs: number | undefined; requestDelayMs: number | undefined; adoptDelayMs: number | undefined; identitySeed: string | null; noContextWatch: boolean; noDialogs: boolean; hintOverflow: number | undefined; migrationsDir: string | undefined; ignoredTestHooks: string[] };

function parse(argv: string[]): Parsed {
  const options: Parsed = { version: false, support: null, holdRecoveringMs: 0, hostTimeoutMs: undefined, requestDelayMs: undefined, adoptDelayMs: undefined, identitySeed: null, noContextWatch: false, noDialogs: false, hintOverflow: undefined, migrationsDir: undefined, ignoredTestHooks: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--version") {
      options.version = true;
    } else if (flag === "--support" && argv[i + 1]) {
      options.support = argv[(i += 1)] ?? null;
    } else if (flag === "--test-hold-recovering-ms" && argv[i + 1]) {
      options.holdRecoveringMs = Number(argv[(i += 1)]);
    } else if (flag === "--test-identity-seed" && argv[i + 1]) {
      // TEST ONLY (decision D1): runtime tokens until M5 stores them (outline 1.7). A release
      // build ignores it (build-flags.ts) and says so at startup.
      const path = argv[(i += 1)] ?? null;
      if (BUILD_FLAGS.testHooks) options.identitySeed = path;
      else options.ignoredTestHooks.push(flag);
    } else if (flag === "--test-no-context-watch") {
      // TEST ONLY: lets a test prove a rescan, not the watcher, picked up a disk edit. A release
      // build ignores it (build-flags.ts), so the watcher can never be disabled in production.
      if (BUILD_FLAGS.testHooks) options.noContextWatch = true;
      else options.ignoredTestHooks.push(flag);
    } else if (flag === "--test-no-dialogs") {
      // TEST ONLY: a test daemon must never open a dialog on the user's screen (project.choose_path
      // runs osascript). A release build ignores it.
      if (BUILD_FLAGS.testHooks) options.noDialogs = true;
      else options.ignoredTestHooks.push(flag);
    } else if (flag === "--test-context-hint-overflow" && argv[i + 1]) {
      // TEST ONLY: a watcher's burst rarely reaches the default of 1,024 hints, so a test lowers it to force a gap.
      const value = Number(argv[(i += 1)]);
      if (BUILD_FLAGS.testHooks) options.hintOverflow = value;
      else options.ignoredTestHooks.push(flag);
    } else if (flag === "--test-migrations-dir" && argv[i + 1]) {
      // TEST ONLY: the shipped migrations plus migrations/kairos-pending, numbered (QA scripts on a
      // throwaway support root before the integrator numbers pending SQL). A release build ignores it.
      const dir = argv[(i += 1)];
      if (BUILD_FLAGS.testHooks) options.migrationsDir = dir;
      else options.ignoredTestHooks.push(flag);
    } else if (flag === "--test-request-delay-ms" && argv[i + 1]) {
      options.requestDelayMs = Number(argv[(i += 1)]);
    } else if (flag === "--test-adopt-delay-ms" && argv[i + 1]) {
      options.adoptDelayMs = Number(argv[(i += 1)]);
    } else if (flag === "--test-host-timeout-ms" && argv[i + 1]) {
      options.hostTimeoutMs = Number(argv[(i += 1)]);
    } else {
      console.error(`kairosd: unknown argument ${flag}`);
      // A service definition from another version. By hand, without --support, the terminal is enough.
      if (options.support !== null) recordFailure(options.support, failureLine("startup.failed", EXIT.internal, `unknown argument ${flag}`));
      process.exit(EXIT.internal);
    }
  }
  return options;
}

// Outline 2.4: `kairosd restore --from <backup> [--support <dir>]`, offline, under the singleton lock.
if (process.argv[2] === "restore") {
  const args = process.argv.slice(3);
  const value = (flag: string): string | null => { const at = args.indexOf(flag); return at >= 0 && args[at + 1] !== undefined ? args[at + 1]! : null; };
  const from = value("--from");
  if (from === null) {
    process.stderr.write("usage: kairosd restore --from <backup.db> [--support <dir>]\nStop kairosd first (under launchd: launchctl bootout gui/$(id -u)/<label>).\n");
    process.exit(64);
  }
  try {
    const { runRestore } = await import("./backups.js");
    const { resolve } = await import("node:path");
    const report = await runRestore({ support: value("--support") ?? defaultSupport(), from: resolve(from), appVersion: manifest.version });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.outcome === "restored" ? EXIT.clean : EXIT.dataError);
  } catch (error) {
    const code = error instanceof StartupError ? error.exitCode : EXIT.internal;
    process.stderr.write(`${JSON.stringify({ event: "restore.failed", exit: code, message: (error as Error).message })}\n`);
    process.exit(code);
  }
}

const options = parse(process.argv.slice(2));
/**
 * A service manager sends stderr to `logs/kairosd.stderr.log`, which then held a second copy of every
 * line of `kairosd.log` with no size limit (KAI-240). A terminal or a test's pipe still gets the lines.
 */
function stderrIsFile(): boolean {
  try { return fstatSync(2).isFile(); } catch { return false; }
}

if (options.version) {
  // The installers ask for the version to prove that every part of a new runtime loads, before they put it in
  // place (scripts/install-cli.mjs, apps/desktop/scripts/package-linux.mjs). A missing part ends this with an error.
  await import("./daemon.js");
  console.log(`kairosd ${manifest.version}`);
  process.exit(EXIT.clean);
}

const support = options.support ?? defaultSupport();
// Only watches (KWB-16): Node still prints an error nobody handled and ends kairosd, as before. It covers
// the time after the start too, when the `catch` below is no longer there.
process.on("uncaughtExceptionMonitor", (error) => recordFailure(support, failureLine("crashed", null, error)));

try {
  // Loaded here and not above, so a part that cannot be loaded (a missing file, a native module that
  // Windows refuses) is a failed start with its reason in the log, too.
  const { startDaemon } = await import("./daemon.js");
  const daemon = await startDaemon({
    support,
    supportOverridden: options.support !== null,
    version: manifest.version,
    holdRecoveringMs: options.holdRecoveringMs,
    hostRequestTimeoutMs: options.hostTimeoutMs,
    testRequestDelayMs: options.requestDelayMs,
    testAdoptDelayMs: options.adoptDelayMs,
    testNoContextWatch: options.noContextWatch,
    testNoDialogs: options.noDialogs,
    testContextHintOverflow: options.hintOverflow,
    ...(options.migrationsDir === undefined ? {} : { migrationsDir: options.migrationsDir }),
    runtimeTokens: options.identitySeed === null ? undefined : seedRuntimeTokens(options.identitySeed),
    ...(stderrIsFile() ? {} : { echo: (line: string) => process.stderr.write(`${line}\n`) }),
    ignoredTestHooks: options.ignoredTestHooks,
  });
  process.on("SIGTERM", () => daemon.stop("SIGTERM"));
  process.on("SIGINT", () => daemon.stop("SIGINT"));
  process.exit(await daemon.stopped);
} catch (error) {
  const code = error instanceof StartupError ? error.exitCode : EXIT.internal;
  const line = failureLine("startup.failed", code, error);
  process.stderr.write(`${line}\n`);
  recordFailure(support, line);
  process.exit(code);
}
