// The whole uninstall on Windows (KWB-14, KWB-15): `kairos-services uninstall`. The app's uninstaller
// (NSIS) calls it before it removes the program folder. An upgrade never calls it.
// docs/fork/commands/kairos-services.md describes the command.
//
// Inputs: three yes-or-no switches, the environment (where the data folder is), Task Scheduler, the list
//   of processes, and files in the data folder. Outputs: a report object, the same report as plain ASCII
//   text, and <data folder>\logs\uninstall.log.
// Trust boundary: the data folder and the list of processes. Agents write to the first, and the second
//   holds command lines of any program.
// SECURITY:
// - Nothing is changed before the user agreed to end running agents (exit codes 3 and 4). What cannot be
//   found out counts as "agents may run" (fail closed, NIST SI-17).
// - A process is ended only when it is proven to be this program's: its program file is in this data
//   folder, it names this data folder in an argument of our own services, the terminal host started it,
//   or kairosd wrote it down as a chat turn and its start time fits. Always by id and start time
//   together (CWE-367, CWE-283).
// - A folder that is a drive's root, contains the user's profile or Windows, or does not look like this
//   program's is refused. Only known names in it are deleted, and no link is followed (CWE-59, CWE-73).
// - It refuses to run inside one of the terminals that it would end, so an agent cannot uninstall the
//   program that runs it (CWE-862).
// - The report names no command line of a running process. Of other programs it repeats only what
//   schtasks.exe and PowerShell say about their own errors, and anything that looks like a token is taken
//   out (CWE-532). Text for the window is ASCII without control characters (CWE-117).
// Dependencies: Node built-ins, fork-identity.mjs and the files beside this one.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { IDENTITY } from "../fork-identity.mjs";
import { defaultSupportFor, LABELS } from "../service-units.mjs";
import { ASIDE, isWithin, pathKey, reasonOf, removeRuntime, removeTree, sizeOf } from "./remove-files.mjs";
import { splitCommandLine } from "./schtasks.mjs";
import { liveSessionsIn } from "./sessions.mjs";

export const EXIT = Object.freeze({ done: 0, incomplete: 1, usage: 2, agents: 3, noAnswer: 4 });

const UNITS = ["coordinator", "host"]; // kairosd first: it starts the host and the chat turns.
const DRAIN_MS = 30_000;
const END_MS = 10_000;
const LOG_LIMIT = 256 * 1024;

/** What a kept data folder holds, in words. Every name that this program writes there is here or in PROGRAM; --purge-data deletes only these. */
const DATA = [
  ["Projects, tasks and their files", ["projects", "tasks", "user", "tracking", "archive", "placement-matches.jsonl", "capture-overrides.json", "agent-labels.json", "task-cleaner.json"]],
  ["Repositories made for projects that had none", ["scratch-workspaces"]],
  ["History and its backups", ["data", "backups"]],
  ["Terminal recordings (they hold what agents printed, which can include passwords)", ["recordings"]],
  ["Chats", ["qchat"]],
  ["Documents and exports", ["artifacts", "exports", "canvas", "reports"]],
  ["Vault", ["vault", "keys"]],
  ["Logs", ["logs", "schedules"]],
  ["Settings and helper files", ["settings.json", "nodes.json", "headless.json", "run", "cache", "cli", "hooks", "runtimes", "openrouter", "development-guidelines", "fq-import", "exec"]],
];
const PROGRAM = ["runtime", "staging.lock", "cli-install.lock"];
const RECEIPT = /^cli-install-[0-9a-f]{40}-\d+\.json$/;
const KNOWN = new Set([...PROGRAM, ...DATA.flatMap(([, names]) => names)]);
/** Files in run\ that belong to an installation, not to the data. install.id stays: it is this computer's name in the database. */
const RUN_FILES = ["kairosd.env", "kairosd.clean-stop", "kairosd.fault", "kairosd.crash-count", "kairosd.stop-marker", "kairosd.stop-marker.last", "ksp.token", "pty.token"];
/** What an interrupted write leaves beside them (schtasks.mjs). */
const RUN_LEFTOVER = /^(?:kairosd|kairos-pty|install)\.[\w.-]*\.(?:utf16|tmp-\d+)$/;

/** Whether a name in runtime\ is what an interrupted staging or deletion left there. */
const isLeftoverCopy = (name) => name.startsWith(".staging-") || name.startsWith(ASIDE);
/** Whether a folder in runtime\ is a program copy, whole or damaged: it has one of the copy's own files. manifest.json is no proof, many programs have one. */
const isProgramCopy = (rt) => ["kairosd/main.js", "kairos-pty/kairos-pty.exe", "bin/kairos-services.js", "node/bin/node.exe"].some((file) => existsSync(join(rt, file)));

export class UsageError extends Error {}

/**
 * The data folder: KAIROS_SUPPORT, or the user's default. Throws a UsageError for a path that is not a full
 * path on a drive of this PC: a relative one would depend on where the uninstaller was started, and a
 * network folder is not what the services use.
 */
export function dataFolder(env = process.env, home = homedir(), platform = process.platform) {
  const support = env.KAIROS_SUPPORT || defaultSupportFor(platform, env, home);
  if (!(platform === "win32" ? /^[A-Za-z]:[\\/]/.test(support) : isAbsolute(support))) throw new UsageError("the data folder must be a full path on a drive of this PC");
  return support;
}

/** Why this folder must never be cleaned, or null. `own` are folders that hold more than this program: the profile, Windows, and so on. */
export function dangerousFolder(support, { env = process.env, home = homedir(), platform = process.platform } = {}) {
  const real = (path) => { try { return realpathSync.native(path); } catch { return path; } };
  const own = [home, env.USERPROFILE, env.LOCALAPPDATA, env.APPDATA, env.SystemRoot, env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramData, env.PUBLIC, env.OneDrive].filter(Boolean);
  for (const path of [support, real(support)]) {
    if (/^[a-z]:$/.test(pathKey(path, platform)) || dirname(path) === path || (platform === "win32" && win32.dirname(win32.normalize(path)) === win32.normalize(path))) return "it is the root of a drive";
    // SECURITY: equal to such a folder, or around it (CWE-73).
    if (own.some((folder) => isWithin(path, folder, platform) || isWithin(path, real(folder), platform))) return "it holds your user profile or Windows";
  }
  return null;
}

/** The start of a process in ms since 1970, or null; Windows counts 100 ns since 1601. */
const startedMs = (row) => (/^\d{1,20}$/.test(row.Started ?? "") ? Number(BigInt(row.Started) / 10_000n) - 11_644_473_600_000 : null);
const identity = (row) => `${row.ProcessId}:${row.Started}`;
const notBefore = (child, parent) => /^\d+$/.test(child.Started ?? "") && /^\d+$/.test(parent.Started ?? "") && BigInt(child.Started) >= BigInt(parent.Started);

/** Every process that `roots` started, and theirs. A child that is older than its parent only has a reused id, so it does not count. */
export function descendants(rows, roots) {
  const found = new Map();
  for (const waiting = [...roots]; waiting.length > 0; ) {
    const parent = waiting.pop();
    for (const row of rows) {
      if (row.ParentProcessId !== parent.ProcessId || row.ProcessId === parent.ProcessId || found.has(identity(row)) || !notBefore(row, parent)) continue;
      found.set(identity(row), row);
      waiting.push(row);
    }
  }
  return [...found.values()];
}

/** The processes above `pid`, itself included. */
export function ancestors(rows, pid) {
  const chain = [];
  for (let row = rows.find((one) => one.ProcessId === pid); row && !chain.includes(row); ) {
    chain.push(row);
    const parent = rows.find((one) => one.ProcessId === row.ParentProcessId);
    row = parent && notBefore(row, parent) ? parent : undefined;
  }
  return chain;
}

/**
 * Chat turns that still run. A turn (services/kairosd/src/qchat/runner.ts) is an agent program without a
 * terminal. It outlives kairosd on purpose, and nothing in its command line has to name Kairos. kairosd
 * writes its id and its program into the conversation, and makes the turn's output file right before it
 * starts the program.
 * SECURITY: so a process is a turn when id, program name and start time all fit; a reused id fails the
 * last one (CWE-283).
 */
export function chatTurns(support, rows) {
  const folder = join(support, "qchat", "conversations"), turns = [];
  let names = [];
  try { names = readdirSync(folder).filter((name) => name.endsWith(".json")); } catch { /* no chat was ever used */ }
  for (const name of names) {
    try {
      const turn = JSON.parse(readFileSync(join(folder, name), "utf8"))?.turn;
      if (!Number.isSafeInteger(turn?.pid) || typeof turn.executable !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(turn.turn_id)) continue;
      const row = rows.find((one) => one.ProcessId === turn.pid), started = row && startedMs(row);
      const made = lstatSync(join(support, "qchat", "turns", turn.turn_id, "stdout.log")).birthtimeMs;
      if (!row || started === null || started < made - 2_000 || started > made + 60_000 || !runsProgram(row, turn.executable)) continue;
      turns.push(row);
    } catch { /* damaged, or the turn ended meanwhile: nothing is proven, so nothing is ended */ }
  }
  return turns;
}

/** Whether a process runs `executable`. For an npm .cmd file kairosd starts the program behind it, which is in the same folder (windows-command.ts). */
function runsProgram(row, executable) {
  const args = splitCommandLine(row.CommandLine ?? ""), program = row.ExecutablePath ?? args[0] ?? "";
  if (!/\.(?:cmd|bat)$/i.test(executable)) return win32.basename(program).toLowerCase() === win32.basename(executable).toLowerCase();
  const folder = win32.dirname(executable);
  return [program, args[0], args[1]].some((path) => path && isWithin(folder, path, "win32"));
}

/**
 * Whether a process is this installation's by its own marks: its program file is in `folders`, or it is a
 * Node or a terminal host whose --support or --token-file is in the data folder.
 */
function isOurs(row, folders, supports) {
  if (row.ExecutablePath && folders.some((folder) => isWithin(folder, row.ExecutablePath, "win32"))) return true;
  if (!/^(?:node|kairos-pty)\.exe$/i.test(row.Name ?? "")) return false;
  const args = splitCommandLine(row.CommandLine ?? "");
  return ["--support", "--token-file"].some((flag) => args.includes(flag) && supports.some((folder) => isWithin(folder, args[args.indexOf(flag) + 1] ?? "", "win32")));
}

/**
 * Uninstalls the services and everything that belongs to them, and tells what it did.
 *
 * @param {object} options
 * @param {string} options.support the data folder, from dataFolder()
 * @param {{ host: string, coordinator: string }} options.labels the names of the two tasks
 * @param {object} options.manager the service manager (schtasks.mjs)
 * @param {string} options.payload the folder this command runs from: its `kairos` asks for the agents when the installed one is gone
 * @param {object} options.system the manager's seams, `kairos(args, runtimes)`, and for tests `files`, `now`, `pause`, `pid`
 * @param {boolean} [options.drain] end running agents through kairosd
 * @param {boolean} [options.force] go on although the services do not answer
 * @param {boolean} [options.purge] delete the data folder too
 * @returns {object} { ok, refused, code, reason, support, ... }; asText() turns it into lines
 */
export function uninstall({ support, labels, manager, payload, system, drain = false, force = false, purge = false, env = process.env, home = homedir() }) {
  const ctx = { support, runtime: payload, labels, env, system };
  const now = system.now ?? (() => Date.now());
  const pause = system.pause ?? ((ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); });
  const report = {
    ok: false, refused: false, code: EXIT.incomplete, reason: null, support, purge, script_install: null,
    running: 0, services: 0, agents: 0, chats: 0, processes: 0, tokens: 0, runtimes: [], data_deleted: false, stayed: [], kept: [], unknown: [], notes: [],
  };
  const refuse = (code, reason, running = 0) => Object.assign(report, { refused: true, code, reason, running });
  const options = { root: support, platform: "win32", system: { ...system.files, now, pause } };
  const removeFrom = (...parts) => {
    const left = removeTree(join(support, ...parts), options);
    report.stayed.push(...left);
    return left.length === 0;
  };

  const danger = dangerousFolder(support, { env, home, platform: "win32" });
  if (danger) return refuse(EXIT.usage, `the data folder cannot be ${support}: ${danger}`);
  const scheduler = manager.available(ctx); // Without it every task would look as if it were not there.
  if (!scheduler.ok) return refuse(EXIT.incomplete, `${scheduler.reason}. Nothing was changed`);
  // SECURITY: a test that sets its own service names and forgets its own data folder must not reach the user's data (CWE-73).
  if (labels.coordinator !== LABELS.coordinator && pathKey(realOf(support), "win32") === pathKey(realOf(defaultSupportFor("win32", env, home)), "win32")
    && UNITS.some((unit) => manager.registeredRuntime(unit, { ...ctx, labels: LABELS }) !== null)) {
    return refuse(EXIT.usage, "this data folder belongs to the services that are installed without KAIROS_SERVICE_LABEL_PREFIX. Remove that variable, or set KAIROS_SUPPORT to the folder of the test. Nothing was changed");
  }
  const isFolder = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };
  const names = (path) => { try { return readdirSync(path); } catch { return []; } };
  const present = isFolder(support);
  const isLink = (path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  // SECURITY: without one of these marks the folder is somebody else's, whatever its name is (CWE-73). A folder with the
  // plain name "runtime" proves nothing: many repositories have one. A program copy in it does.
  const marked = present && (existsSync(join(support, "run", "install.id"))
    || (!isLink(join(support, "runtime")) && names(join(support, "runtime")).some((name) => isLeftoverCopy(name) || isProgramCopy(join(support, "runtime", name)))));

  // Whose services are they? Task Scheduler says which program copy a task runs, and the file on disk when there is no task.
  // The coordinator decides: the host's task can still name the copy that was replaced (activate() waits for a running host).
  const named = UNITS.map((unit) => {
    let onDisk = null;
    try { onDisk = manager.runtimeOf(readFileSync(manager.file(unit, ctx), "utf8")); } catch { /* no such file */ }
    return [manager.registeredRuntime(unit, ctx), onDisk].filter(Boolean);
  });
  const [ofCoordinator = null, ofHost = null] = named.map(([first]) => first);
  // Both sources count here: schtasks can damage letters outside ASCII in its answer, and then only the file has the right path.
  const supports = [support, realOf(support)];
  const runtimes = named.flat().filter((rt) => supports.some((folder) => isWithin(join(folder, "runtime"), rt, "win32")));
  const owner = win32.basename((ofCoordinator ?? ofHost ?? "").replaceAll("/", "\\"));
  const script = owner.startsWith("cli-") && isFolder(join(support, "runtime", owner)) ? owner : null;

  let rows, coordinator, host;
  try {
    rows = manager.listProcesses(ctx);
    // SECURITY: this program itself is always in a real list. A list without it says nothing about agents either (fail closed, NIST SI-17).
    if (!rows.some((row) => row.ProcessId === (system.pid ?? process.pid))) throw new Error("the list of processes is not complete");
    [coordinator, host] = UNITS.map((unit) => {
      const found = manager.status(unit, ctx);
      // SECURITY: a service can name this folder by its real path when the folder was moved behind a link. It must count as
      // running, because its agents may only be ended after a yes.
      const other = () => supports.map((folder) => manager.findProcess(unit, { ...ctx, support: folder }, JSON.stringify(rows))).find(Boolean);
      return found.pid ? found : { ...found, pid: other()?.pid ?? null };
    });
  } catch (error) { return refuse(EXIT.incomplete, `${error.message}, so it is unknown whether agents run. Nothing was changed`); }
  const above = new Set(ancestors(rows, system.pid ?? process.pid).map(identity));
  const installer = scriptInstallRunning();
  if (installer) return refuse(EXIT.incomplete, `an install from the source code is running (process ${installer}). Let it finish, then try again. Nothing was changed`);

  if (script) {
    report.script_install = script;
    report.notes.push("The background services belong to an install from the source code (scripts/install-cli.mjs), so they stay and keep running.");
    if (purge) report.notes.push("Your data was not deleted, because that install uses the same folder.");
    const used = rows.map((row) => `${row.ExecutablePath ?? ""}\n${row.CommandLine ?? ""}`).join("\n").replaceAll("/", "\\").toLowerCase();
    // Only the copy's name is compared: a task can name the same folder through a link.
    const inUse = (name) => used.includes(`\\runtime\\${name.toLowerCase()}\\`) || [ofCoordinator, ofHost].some((rt) => rt && pathKey(rt, "win32").endsWith(`\\${name.toLowerCase()}`));
    removeRuntimes((name) => name.startsWith("cli-") || inUse(name));
    return finish();
  }

  const chats = chatTurns(support, rows);
  // SECURITY: an agent must not be able to end its own host and delete the user's data (CWE-862).
  if (chats.some((row) => above.has(identity(row))) || rows.some((row) => above.has(identity(row)) && [host.pid, coordinator.pid].includes(row.ProcessId))) {
    return refuse(EXIT.incomplete, `this command runs inside a terminal of ${IDENTITY.product}, which it would end. Start it from the Start menu or from another window. Nothing was changed`);
  }

  // Agents live in the terminal host or are chat turns, so without a host kairosd need not be asked.
  const kairos = (args) => system.kairos(args, [...runtimes, payload]);
  const live = () => { try { return liveSessionsIn(support, kairos); } catch { return null; } };
  let sessions = coordinator.pid ? live() : null;
  if (sessions === null && host.pid && !force) {
    return refuse(EXIT.noAnswer, `the background services do not answer, and agents may still be running in the terminal host (process ${host.pid}). Nothing was changed`);
  }
  const running = (sessions?.length ?? 0) + chats.length;
  if (running > 0 && !drain && !force) {
    return refuse(EXIT.agents, `${count(running, "agent or terminal is", "agents or terminals are")} still running. Nothing was changed`, running);
  }
  const asked = sessions?.length ?? 0;
  if (asked > 0) {
    for (const { session_id: id } of sessions) kairos(["session", "terminate", id, "--json", "--support", support]);
    for (const until = now() + DRAIN_MS; ; pause(500)) {
      sessions = live();
      if (sessions === null || sessions.length === 0 || now() >= until) break;
    }
    if ((sessions === null || sessions.length > 0) && !force) {
      const what = sessions === null ? "the background services stopped answering while agents were being ended" : `${sessions.length} of ${count(asked, "agent or terminal", "agents and terminals")} did not end within ${DRAIN_MS / 1000} seconds`;
      return refuse(EXIT.noAnswer, `${what}. The background services are still installed`, sessions?.length ?? asked);
    }
  }

  report.agents = asked - (sessions?.length ?? 0);
  // What the terminal host started. Windows ends it together with the host; this is for what is left then.
  try { rows = manager.listProcesses(ctx); } catch { /* the first list still counts */ }
  const hosted = new Set(descendants(rows, rows.filter((row) => row.ProcessId === host.pid)).map(identity));
  for (const unit of UNITS) {
    const { loaded, pid } = unit === "host" ? host : coordinator;
    try { manager.stop(unit, ctx); } catch (error) {
      report.stayed.push({ path: `background service ${labels[unit]}`, reason: error.message });
      return finish(); // Its files are in use. The other service may be gone already; running this again goes on from here.
    }
    if (loaded || pid) report.services += 1;
  }
  report.agents = asked; // Those that did not listen ended with the host.
  endLeftovers();

  if (present && !marked) {
    if (purge && names(support).length === 0) removeEmptyFolder(); // An earlier run emptied it while another program had it open.
    else report.notes.push("The data folder does not look like this program's (it has neither run\\install.id nor a program copy in runtime), so nothing in it was deleted.");
    return finish();
  }
  if (present) {
    const run = names(join(support, "run")).filter((name) => RUN_FILES.includes(name) || RUN_LEFTOVER.test(name) || UNITS.some((unit) => name === basename(manager.file(unit, ctx))));
    for (const name of run) if (removeFrom("run", name) && name.endsWith(".token")) report.tokens += 1;
    for (const name of ["staging.lock", "cli-install.lock"]) removeFrom(name);
    removeRuntimes((name) => name.startsWith("cli-") && !purge);
    if (purge) purgeData();
  }
  return finish();

  /** The id of a running script install that holds cli-install.lock, or null. A lock without its process is a leftover. */
  function scriptInstallRunning() {
    try {
      const path = join(support, "cli-install.lock"), { pid } = JSON.parse(readFileSync(path, "utf8")), row = rows.find((one) => one.ProcessId === pid);
      return row && /^node\.exe$/i.test(row.Name ?? "") && startedMs(row) !== null && startedMs(row) <= statSync(path).mtimeMs + 2_000 ? pid : null;
    } catch { return null; }
  }

  /** Ends what outlives both services: chat turns, hosted programs, and anything that still runs from the program copies. */
  function endLeftovers() {
    const folders = purge ? supports : supports.map((folder) => join(folder, "runtime"));
    const scripts = supports.map((folder) => join(folder, "runtime", "cli-")); // Script installs keep their programs, unless everything goes.
    const isScript = (row) => !purge && scripts.some((start) => pathKey(row.ExecutablePath ?? "", "win32").startsWith(pathKey(start, "win32")));
    const ended = new Map(), turns = new Set(chats.map(identity));
    let tries = 0;
    for (const until = now() + END_MS; ; pause(300)) {
      let left;
      try {
        const listed = manager.listProcesses(ctx);
        const talking = chatTurns(support, listed); // Again: kairosd can have started one after the first look.
        for (const row of talking) turns.add(identity(row));
        // A chat turn's own programs: found while the turn lives, and remembered when it is gone.
        for (const row of descendants(listed, talking)) hosted.add(identity(row));
        left = listed.filter((row) => !above.has(identity(row)) && startedMs(row) !== null && !isScript(row) && (turns.has(identity(row)) || hosted.has(identity(row)) || isOurs(row, folders, supports)));
      } catch (error) { report.stayed.push({ path: "running programs", reason: error.message }); break; }
      if (left.length === 0) break;
      // On a slow PC one look can take longer than END_MS, so nobody gives up before the processes were ended once.
      if (now() >= until && tries > 0) { report.stayed.push(...left.map((row) => ({ path: `process ${row.ProcessId} (${row.Name})`, reason: "it did not end" }))); break; }
      // SECURITY: endProcesses asks for the start time again right before it ends anything (CWE-367).
      manager.endProcesses(left.map((row) => ({ pid: row.ProcessId, started: row.Started })), ctx);
      tries += 1;
      for (const row of left) ended.set(identity(row), row);
    }
    const stayed = new Set(report.stayed.map((one) => one.path));
    const gone = [...ended.values()].filter((row) => !stayed.has(`process ${row.ProcessId} (${row.Name})`));
    report.chats = gone.filter((row) => turns.has(identity(row))).length;
    report.processes = gone.length - report.chats;
    if (rows.some((row) => row.Name?.toLowerCase() === `${IDENTITY.binary}.exe`.toLowerCase())) report.notes.push(`The window of ${IDENTITY.product} was open. Close it: when it is used again, it installs the services again.`);
  }

  /** Deletes the program copies in runtime\, except those that `keep` names, and what broken copies left there. */
  function removeRuntimes(keep) {
    const folder = join(support, "runtime");
    // SECURITY: the app never makes a link here, so what is behind it is not this program's (CWE-59).
    if (isLink(folder)) {
      if (!script && removeFrom("runtime")) report.notes.push("runtime was a link to another folder. Only the link was deleted.");
      return;
    }
    for (const name of names(folder)) {
      const rt = join(folder, name);
      if (isLeftoverCopy(name)) { removeFrom("runtime", name); continue; }
      if (!lstatSync(rt, { throwIfNoEntry: false })?.isDirectory()) continue; // A file or a link: not a program copy.
      if (keep(name)) { report.kept.push({ what: name.startsWith("cli-") ? "Program copy of an install from the source code" : "Program copy that is in use", path: rt, ...sizeOf(rt) }); continue; }
      // A folder that somebody else put here. An empty one holds nothing to lose.
      if (!purge && names(rt).length > 0 && !isProgramCopy(rt)) { report.kept.push({ what: "Folder in runtime that is no program copy", path: rt, ...sizeOf(rt) }); continue; }
      const { state, stayed } = removeRuntime(rt, options);
      report.stayed.push(...stayed);
      if (state === "deleted") report.runtimes.push(name);
    }
    try { rmdirSync(folder); } catch { /* Windows deletes only an empty folder this way */ }
  }

  /** --purge-data: every known entry, then the folder. run\install.id goes last, because it marks the folder as ours for another try. */
  function purgeData() {
    const all = names(support), known = all.filter((name) => KNOWN.has(name) || RECEIPT.test(name));
    report.unknown = all.filter((name) => !known.includes(name));
    for (const name of known) if (name !== "run") removeFrom(name);
    for (const name of names(join(support, "run"))) if (name !== "install.id") removeFrom("run", name);
    if (report.stayed.length > 0 || !removeFrom("run")) return;
    report.data_deleted = true;
    if (report.unknown.length === 0) removeEmptyFolder();
  }

  /** Deletes the data folder itself, which must be empty: rmdir never deletes a file. A folder that the user made a link of goes with its link. */
  function removeEmptyFolder() {
    for (const until = now() + 8_000; ; pause(250)) {
      try {
        const target = realOf(support);
        (system.files?.rmdir ?? rmdirSync)(target);
        if (lstatSync(support, { throwIfNoEntry: false })) unlinkSync(support);
        report.data_deleted = true;
        return;
      } catch (error) {
        if (error.code === "ENOENT") return;
        if (now() >= until) { report.stayed.push({ path: support, reason: reasonOf(error) }); return; }
      }
    }
  }

  /** Names what is still there, sets the exit code, and writes the log when the folder is still ours to write to. */
  function finish() {
    if (present && !report.data_deleted && marked) {
      const until = now() + 10_000;
      for (const [what, entries] of DATA) {
        const found = entries.filter((name) => existsSync(join(support, name)));
        const sizes = found.map((name) => sizeOf(join(support, name), { limitMs: Math.max(0, until - now()) }));
        if (found.length > 0) report.kept.push({ what, path: support, entries: found, bytes: sizes.reduce((sum, one) => sum + one.bytes, 0), complete: sizes.every((one) => one.complete) });
      }
    }
    report.ok = report.stayed.length === 0;
    report.code = report.ok ? EXIT.done : EXIT.incomplete;
    if (!report.ok) report.reason = "something could not be removed";
    if (marked && (!purge || script)) writeLog();
    return report;
  }

  function writeLog() {
    try {
      const folder = join(support, "logs"), path = join(folder, "uninstall.log");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      // SECURITY: a link in place of the log or its folder is left alone, so the report never goes into another file (CWE-59).
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (pathKey(realOf(folder), "win32") !== pathKey(join(realOf(support), "logs"), "win32") || (stat && !stat.isFile())) return;
      if (stat && stat.size > LOG_LIMIT) unlinkSync(path);
      appendFileSync(path, `${new Date(now()).toISOString()}\r\n${asText(report, { env, home })}\r\n`, { mode: 0o600 });
    } catch { /* the report is on the screen too */ }
  }
}

const realOf = (path) => { try { return realpathSync.native(path); } catch { return path; } };
const count = (number, one, many) => `${number} ${number === 1 ? one : many}`;

/** A size in words. */
export function sizeText({ bytes, complete }) {
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${complete ? "" : "more than "}${unit === 0 || value >= 10 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/**
 * The report as plain ASCII lines for the installer's window and the log. Paths start with %LOCALAPPDATA% or
 * %USERPROFILE%, so they do not show the user's name. An error before there was a report needs only `code` and `reason`.
 */
export function asText(report, { env = process.env, home = homedir() } = {}) {
  // The longer folder first: %LOCALAPPDATA% is inside %USERPROFILE%.
  const folders = [[env.LOCALAPPDATA, "%LOCALAPPDATA%"], [env.USERPROFILE || home, "%USERPROFILE%"]].filter(([folder]) => folder);
  const shown = (text) => folders.reduce((line, [folder, name]) => line.replace(new RegExp(folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), () => name), text);
  const lines = [`${IDENTITY.product}: uninstall`];
  const add = (line) => lines.push(line);
  if (report.refused || !report.stayed) {
    add(`${report.code === EXIT.usage ? "Not possible" : "Stopped"}: ${report.reason}.`);
    if (report.code === EXIT.agents) add("Going on ends them. What they wrote to files stays.");
    if (report.code === EXIT.noAnswer) add("Going on ends the terminal host with everything that runs in it. What agents wrote to files stays.");
  } else {
    if (report.services > 0) add(`Stopped and removed: ${count(report.services, "background service", "background services")}.`);
    if (report.agents > 0) add(`Ended: ${count(report.agents, "agent or terminal", "agents and terminals")}.`);
    if (report.chats > 0) add(`Ended: ${count(report.chats, "chat answer that was being written", "chat answers that were being written")}.`);
    if (report.processes > 0) add(`Ended: ${count(report.processes, "other process of this program", "other processes of this program")}.`);
    if (report.tokens > 0) add("Removed: the access tokens of the services.");
    for (const name of report.runtimes) add(`Removed: program copy ${name}.`);
    if (report.data_deleted) add(`Deleted: ${report.unknown.length === 0 && report.ok ? "the data folder" : "this program's data in"} ${report.support}.`);
    for (const note of report.notes) add(`Note: ${note}`);
    if (report.stayed.length > 0) {
      add("Could not be removed:");
      for (const { path, reason } of report.stayed.slice(0, 10)) add(`  ${path}: ${reason}`);
      if (report.stayed.length > 10) add(`  and ${report.stayed.length - 10} more`);
      add("Close programs that use these files, then uninstall again. That is safe.");
    }
    if (report.kept.length > 0) {
      add(`Kept in ${report.support}:`);
      for (const kept of report.kept) add(`  ${kept.what}: ${sizeText(kept)}`);
    }
    if (report.unknown.length > 0) add(`Not deleted, because this program did not make them: ${report.unknown.slice(0, 10).join(", ")}${report.unknown.length > 10 ? ` and ${report.unknown.length - 10} more` : ""}.`);
    add("Not touched: repositories and worktrees outside the data folder.");
    add(report.ok ? "Done." : "Not finished.");
  }
  // SECURITY: last, for every line: no control character, nothing that looks like a token (CWE-117, CWE-532).
  return lines.map((line) => `${shown(line).replace(/[\r\n\t]+/g, " ").replace(/[0-9a-f]{64,}/gi, "<removed>").replace(/[^\x20-\x7e]/g, "?")}\r\n`).join("");
}
