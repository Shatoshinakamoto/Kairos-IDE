#!/usr/bin/env node
// The real kairos-services (M13 sections 6, 6.4, 7, 8). The app payload ships it
// as <rt>/bin/kairos-services.js beside service-units.mjs; the app runs
// `<rt>/node/bin/node <rt>/bin/kairos-services.js ensure` after staging. It
// installs, activates, inspects, and removes the two services that
// scripts/install-cli.mjs sets up, and garbage-collects old app runtimes (U6).
// service-manager/ holds the part that differs per OS: LaunchAgents on macOS,
// systemd user units on Linux (plain processes where there is no user session),
// logon tasks on Windows.
//
// "This runtime" is always the folder the script runs from:
// <support>/runtime/<version>/bin/kairos-services.js. It refuses to run anywhere else.
//
// Units: the user's real labels by default. KAIROS_SERVICE_LABEL_PREFIX picks
// throwaway labels for drills. A support folder other than the user's default
// with the default labels is refused, so a drill can never replace the user's
// kairosd unit (KAI-079 decision A, KAI-081).
//
// `uninstall` is the exception: the app's uninstaller runs it from the program folder, so it takes no
// folder from where it lies. service-manager/uninstall.mjs holds it. Windows only (KWB-14).
//
// Usage: kairos-services ensure|activate|status|remove [--drain]|gc|start-host
//        (start-host is for kairosd, where no service manager can start the host)
//        kairos-services uninstall [--drain | --force] [--purge-data] [--text]
// Output: one JSON object on stdout. Exit 0 on success, 3 on a refusal, 1 on error.
// uninstall has more exit codes, see EXIT in uninstall.mjs. docs/fork/commands/kairos-services.md has all of this.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectManager } from "./service-manager/index.mjs";
import * as launchd from "./service-manager/launchd.mjs";
import { ASIDE, pathKey, removeRuntime, removeTree } from "./service-manager/remove-files.mjs";
import * as schtasks from "./service-manager/schtasks.mjs";
import { liveSessionsIn } from "./service-manager/sessions.mjs";
import { asText, dataFolder, EXIT, uninstall, UsageError } from "./service-manager/uninstall.mjs";
import { defaultSupportFor, LABELS, labelsFor, stableProgram } from "./service-units.mjs";

export const LABEL_PREFIX_ENV = "KAIROS_SERVICE_LABEL_PREFIX";
const UNITS = ["host", "coordinator"];
const DRAIN_WAIT_MS = 15_000;

export class Refusal extends Error {}

/** <support>/runtime/<version>/bin/<script> → the runtime layout, or a refusal. */
export function layoutOf(scriptPath) {
  const rt = dirname(dirname(scriptPath));
  const runtimeDir = dirname(rt);
  const support = dirname(runtimeDir);
  const version = basename(rt);
  if (basename(runtimeDir) !== "runtime" || version.startsWith(".")) {
    throw new Refusal(`kairos-services runs only from <support>/runtime/<version>/bin, not ${rt}`);
  }
  return { rt, version, runtimeDir, support, run: join(support, "run"), logs: join(support, "logs") };
}

export const defaultSupport = (home = homedir()) => defaultSupportFor(process.platform, process.env, home);

/** The real path of a file or folder, in the spelling the system keeps on disk; the path as given when there is none. */
const real = (path) => { try { return realpathSync.native(path); } catch { return path; } };
/** Whether two paths lead to the same place: links are followed, and Windows ignores case. */
export const samePlace = (a, b, platform = process.platform) => pathKey(real(a), platform) === pathKey(real(b), platform);

/**
 * The layout with the support folder written as the user's default. Node gives a script its real path, so
 * with a data folder behind a junction (moved to another drive) the tasks would name one path, and the app
 * and kairosd another. Windows only; elsewhere, and for any other folder, the layout stays as it is.
 */
export function inDefaultFolder(layout, standard = defaultSupport(), platform = process.platform) {
  if (platform !== "win32" || layout.support === standard || !samePlace(layout.support, standard, platform)) return layout;
  return layoutOf(join(standard, "runtime", layout.version, "bin", "kairos-services.js"));
}

/** The labels to use, refusing the user's real labels for any other support folder. */
export function labelsForLayout(layout, env = process.env, home = homedir(), standard = defaultSupport(home)) {
  const prefix = env[LABEL_PREFIX_ENV];
  if (prefix) {
    const labels = labelsFor(prefix);
    if (labels.coordinator === LABELS.coordinator) throw new Refusal(`${LABEL_PREFIX_ENV} must differ from the default prefix`);
    return labels;
  }
  if (!samePlace(layout.support, standard)) {
    throw new Refusal(`support folder ${layout.support} is not the user's default; set ${LABEL_PREFIX_ENV} so the user's units are never replaced`);
  }
  return LABELS;
}

/** The runtime folder a plist names (see rtNamedByArguments in service-units.mjs). */
export const rtNamedBy = launchd.runtimeOf;

/** SemVer order: a pre-release (0.1.0-dev.5) is older than its release. The commit after "+" only breaks ties. */
export function compareVersions(a, b) {
  const read = (version) => {
    const [name, build = ""] = version.split("+"), [core, ...pre] = name.split("-");
    // "~" sorts after "-", so a release is newer than any of its pre-releases.
    const parts = [...core.split("."), ...(pre.length ? ["-", ...pre.join("-").split(".")] : ["~"])];
    return { build, parts: parts.map((part) => (/^\d+$/.test(part) ? Number(part) : part)) };
  };
  const { parts: pa, build: ba } = read(a), { parts: pb, build: bb } = read(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if (pa[i] === pb[i]) continue;
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (typeof pa[i] !== typeof pb[i]) return typeof pa[i] === "number" ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return ba === bb ? 0 : ba < bb ? -1 : 1;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The commands over injectable system seams, so tests never touch the OS's service manager.
 * system: { kairos(args) -> {code,out}, commandLines() -> string, files? } plus the manager's own seams
 * (launchd: launchctl(args), lint(file), uid; systemd: systemctl(args)). `files` replaces the file
 * calls of remove-files.mjs. `platform` decides how paths are compared.
 */
export function services({ layout, labels, agentsDir, system, manager = launchd, stable = false, waitMs = DRAIN_WAIT_MS, pollMs = 200, platform = process.platform }) {
  const ctx = { support: layout.support, runtime: layout.rt, labels, agentsDir, stable, system };
  const unitFile = (unit) => manager.file(unit, ctx);
  const state = (unit) => {
    const { loaded, pid } = manager.status(unit, ctx);
    return { loaded, pid };
  };

  function writeUnit(unit) {
    for (const dir of [layout.run, layout.logs]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    manager.install(unit, ctx);
  }

  const namedRuntime = (unit) => (existsSync(unitFile(unit)) ? manager.runtimeOf(readFileSync(unitFile(unit), "utf8")) : null);

  const liveSessions = () => liveSessionsIn(layout.support, system.kairos);

  return {
    // Section 8 step 3: install missing units for this runtime and start kairosd.
    // An existing unit is never rewritten here; switching versions is activation's job (U4, U5).
    ensure() {
      const actions = {};
      manager.repair?.(ctx);
      for (const unit of UNITS) {
        const done = [];
        if (!existsSync(unitFile(unit))) {
          writeUnit(unit);
          done.push(manager.file === launchd.file ? "wrote plist" : "wrote unit");
        }
        const now = state(unit);
        if (!now.loaded) {
          manager.start(unit, ctx);
          done.push("bootstrapped");
        } else if (!now.pid) {
          manager.enable?.(unit, ctx); // An interrupted stop can leave a unit switched off; it would never start again.
        }
        if (unit === "coordinator" && now.loaded && !now.pid) {
          manager.kick(unit, ctx);
          done.push("kickstarted");
        }
        actions[unit] = done.join(", ") || "unchanged";
      }
      return { labels, actions };
    },

    // U5 first: the host unit moves to this runtime only while no host runs.
    // U4: the coordinator unit moves to this runtime and restarts; nothing else does.
    async activate() {
      const replace = async (unit) => {
        manager.stop(unit, ctx);
        if (manager.file === launchd.file) await launchd.waitUnloaded(() => state(unit));
        writeUnit(unit);
        manager.start(unit, ctx);
      };
      const host = state("host");
      let hostAction;
      if (host.pid) {
        hostAction = `deferred: host pid ${host.pid} still runs ${namedRuntime("host")}`;
      } else {
        await replace("host");
        hostAction = "rewritten";
      }
      await replace("coordinator");
      return { labels, coordinator: "rewritten and restarted", host: hostAction };
    },

    status() {
      const units = {};
      for (const unit of UNITS) {
        units[unit] = { label: labels[unit], plist: existsSync(unitFile(unit)) ? unitFile(unit) : null, rt: namedRuntime(unit), ...state(unit) };
      }
      return { units };
    },

    // Section 6.4: refuse with live sessions unless --drain; a refusal changes
    // nothing. --drain ends sessions through kairosd while it is up, then stops
    // kairosd, then removes both units. User data under <support> is kept.
    async remove({ drain = false } = {}) {
      let live = liveSessions();
      const host = state("host");
      if (live === null && host.pid) {
        return { refused: true, reason: `kairosd does not answer and host pid ${host.pid} runs; sessions cannot be counted or drained. Run kairos-services ensure, then retry` };
      }
      live ??= [];
      if (live.length > 0 && !drain) {
        return { refused: true, reason: `${live.length} live session(s); rerun with --drain to end them`, sessions: live.map((s) => ({ session_id: s.session_id, state: s.state })) };
      }
      const drained = [];
      for (const session of live) {
        const ended = system.kairos(["session", "terminate", session.session_id, "--json", "--support", layout.support]);
        drained.push({ session_id: session.session_id, exit: ended.code });
      }
      for (const deadline = Date.now() + waitMs; live.length > 0 && Date.now() < deadline; ) {
        await sleep(pollMs);
        live = liveSessions() ?? [];
      }
      if (live.length > 0) throw new Error(`${live.length} session(s) still live ${waitMs} ms after terminate; no unit was removed`);
      manager.stop("coordinator", ctx);
      manager.stop("host", ctx);
      for (const unit of UNITS) manager.remove(unit, ctx);
      return { refused: false, drained, removed: UNITS.map((unit) => labels[unit]), kept: layout.support };
    },

    // U6: delete an app runtime only when no unit names it, no process runs from
    // it, and it is not one of the two newest. CLI runtimes (cli-<commit>) belong
    // to scripts/install-cli.mjs and are never deleted here. A runtime that is still
    // in use although nothing showed it is left whole, and the others still go.
    gc() {
      const entries = readdirSync(layout.runtimeDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      const versions = entries.filter((name) => !name.startsWith("."));
      const app = versions.filter((name) => !name.startsWith("cli-")).sort(compareVersions);
      const newest = new Set(app.slice(-2));
      const named = UNITS.map(namedRuntime).filter(Boolean).map((rt) => pathKey(rt, platform));
      // Windows ignores case and takes both slashes, so a command line can spell a folder in several ways.
      const spelled = (text) => (platform === "win32" ? text.replaceAll("/", "\\").toLowerCase() : text);
      const commands = spelled(system.commandLines());
      const options = { root: layout.runtimeDir, platform, system: system.files };
      const decisions = {};
      for (const version of versions) {
        const rt = join(layout.runtimeDir, version);
        const reasons = [];
        if (version.startsWith("cli-")) reasons.push("CLI-installed runtime");
        if (newest.has(version)) reasons.push("one of the two newest");
        if (named.includes(pathKey(rt, platform))) reasons.push("named by a unit");
        if (commands.includes(spelled(`${rt}/`)) || commands.includes(spelled(`${rt}\\`))) reasons.push("a process runs from it");
        if (reasons.length === 0) {
          const { state } = removeRuntime(rt, options);
          decisions[version] = state === "in use" ? "deferred: in use" : state;
        } else {
          decisions[version] = `kept: ${reasons.join(", ")}`;
        }
      }
      // What an earlier run could not delete completely.
      for (const name of entries.filter((entry) => entry.startsWith(ASIDE))) removeTree(join(layout.runtimeDir, name), options);
      return { decisions };
    },
  };
}

function run(command, args, timeout = 10_000) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { code: result.error ? -1 : result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`.trim() };
}

/**
 * The CLI's entry file in a runtime: in the app's payload every package is in node_modules, in a script
 * install (scripts/install-cli.mjs) the workspace folders are kept. The script install's path when neither is there.
 */
export function cliEntry(rt) {
  const app = join(rt, "node_modules", "@kairos", "cli", "dist", "main.js");
  return existsSync(app) ? app : join(rt, "apps", "cli", "dist", "main.js");
}

/** How to run this runtime's CLI: Windows has no executable bin/kairos wrapper, only its node entry. */
export function runtimeCli(layout, args, platform = process.platform) {
  return platform === "win32"
    ? { command: join(layout.rt, "node", "bin", "node.exe"), args: [cliEntry(layout.rt), ...args] }
    : { command: join(layout.rt, "bin", "kairos"), args };
}

/**
 * Whether Node was started with this very file. Node gives a script its real path, while the command line can
 * name it through a junction, with other slashes or in another case, so real paths are compared: with a plain
 * comparison `ensure` ended with 0 and had done nothing.
 */
export function isStartedDirectly(argument, script = fileURLToPath(import.meta.url), platform = process.platform) {
  return typeof argument === "string" && samePlace(argument, script, platform);
}

export async function main(argv, scriptPath = fileURLToPath(import.meta.url), env = process.env) {
  const layout = inDefaultFolder(layoutOf(scriptPath));
  const labels = labelsForLayout(layout, env);
  const system = {
    kairos: (args) => {
      const cli = runtimeCli(layout, args);
      return run(cli.command, cli.args, 30_000);
    },
    commandLines: () => {
      // Windows has no ps: the same command lines, one per line, from the service manager's list. The
      // program's own path comes with them, because a command line can name the program without its folder.
      if (process.platform === "win32") return manager.listProcesses(ctx).map((row) => `${row.ExecutablePath ?? ""}\n${row.CommandLine ?? ""}`).join("\n");
      const listed = run("/bin/ps", ["-axww", "-o", "command="]);
      if (listed.code !== 0) throw new Error(`cannot list processes, so no runtime was deleted: ${listed.out}`);
      return listed.out;
    },
  };
  const ctx = { support: layout.support, runtime: layout.rt, labels };
  const { manager, reason } = await selectManager(ctx);
  if (reason) process.stderr.write(`kairos-services: no systemd user session (${reason}); the services run as plain processes and do not restart by themselves.\n`);
  // A CLI runtime on macOS keeps its programs at their fixed paths (KAI-113).
  const stable = process.platform === "darwin" && layout.version.startsWith("cli-") && existsSync(stableProgram("host", layout.support));
  const commands = services({ layout, labels, system, manager, stable });
  const [command, ...flags] = argv;
  switch (command) {
    case "ensure": return commands.ensure();
    case "activate": return commands.activate();
    case "status": return commands.status();
    case "remove": return commands.remove({ drain: flags.includes("--drain") });
    case "gc": return commands.gc();
    case "start-host": manager.kick("host", ctx); return { started: "host" };
    default: throw new Error("usage: kairos-services ensure|activate|status|remove [--drain]|gc, or uninstall [--drain | --force] [--purge-data] [--text]");
  }
}

const UNINSTALL_FLAGS = ["--drain", "--force", "--purge-data", "--text"];

/**
 * `kairos-services uninstall`, which the app's uninstaller runs from any folder that holds a payload.
 *
 * @param {string[]} flags of UNINSTALL_FLAGS; any other word is refused, because a misspelled flag must not change what is deleted
 * @param {object} [seams] for tests: `system` replaces Windows, `support` the data folder, the rest what it would read from the process
 * @returns {{ code: number, output: string }} the exit code (EXIT) and what to print: JSON, or lines with --text
 */
export function uninstallCommand(flags, { scriptPath = fileURLToPath(import.meta.url), env = process.env, home = homedir(), platform = process.platform, manager = schtasks, support, system } = {}) {
  let report;
  try {
    if (platform !== "win32") throw new UsageError("uninstall is for Windows only. Use kairos-services remove here");
    const unknown = flags.find((flag) => !UNINSTALL_FLAGS.includes(flag));
    if (unknown !== undefined) throw new UsageError(`unknown option ${unknown}. Usage: kairos-services uninstall [--drain | --force] [--purge-data] [--text]`);
    support ??= dataFolder(env, home, platform);
    // The tasks name the default folder as inDefaultFolder writes it. Another path to the same folder would not find the running services.
    const standard = defaultSupportFor(platform, env, home);
    if (samePlace(support, standard, platform)) support = standard;
    const payload = dirname(dirname(scriptPath));
    const kairos = (args, runtimes) => {
      // The installed program speaks the services' language; this command's own can be newer or older.
      const rt = runtimes.find((one) => existsSync(join(one, "node", "bin", "node.exe")) && existsSync(cliEntry(one)));
      if (rt === undefined) return { code: -1, out: "" };
      const cli = runtimeCli({ rt }, args, platform);
      return run(cli.command, cli.args, 30_000);
    };
    // SECURITY: the user's own services are removed only together with the user's own data folder (labelsForLayout refuses otherwise).
    const labels = labelsForLayout({ support }, env, home, standard);
    report = uninstall({ support, labels, manager, payload, system: { kairos, ...system }, drain: flags.includes("--drain"), force: flags.includes("--force"), purge: flags.includes("--purge-data"), env, home });
  } catch (error) {
    const usage = error instanceof UsageError || error instanceof Refusal;
    report = { ok: false, refused: usage, code: usage ? EXIT.usage : EXIT.incomplete, reason: error.message };
  }
  return { code: report.code, output: flags.includes("--text") ? asText(report, { env, home }) : `${JSON.stringify(report)}\n` };
}

if (isStartedDirectly(process.argv[1]) && process.argv[2] === "uninstall") {
  const { code, output } = uninstallCommand(process.argv.slice(3));
  process.stdout.write(output);
  process.exitCode = code;
} else if (isStartedDirectly(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (result) => {
      process.stdout.write(`${JSON.stringify({ ok: !result.refused, ...result })}\n`);
      process.exitCode = result.refused ? 3 : 0;
    },
    (error) => {
      process.stdout.write(`${JSON.stringify({ ok: false, refused: error instanceof Refusal, error: error.message })}\n`);
      process.exitCode = error instanceof Refusal ? 3 : 1;
    },
  );
}
