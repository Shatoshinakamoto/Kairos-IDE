// The package test for Windows (KWB-19): installs, starts, upgrades, stops and removes the app under throwaway
// names, and writes down what happened. It is the Windows counterpart of drill-update-uninstall.mjs.
//
// Without --install it only checks the two packages and says what it would do. With --install it changes this
// PC for a few minutes: it needs the yes of the person whose PC it is. It never touches a real installation:
//   - it takes only drill packages (package-windows.mjs --drill <name>), which have their own name, identifier,
//     program folder and entry in "Installed apps", and refuse to start without the two variables below
//   - the data folder is a scratch folder (KAIROS_SUPPORT), and both tasks have a throwaway name
//     (KAIROS_SERVICE_LABEL_PREFIX)
//   - variables that could lead it to a real installation are left out (cleanEnvironment)
//   - tasks, start menu, desktop, search path and autostart entries are compared before and after
// At the end, also after a failure and after Ctrl+C, it removes everything that it made. When it cannot, because
// its window was closed or the PC went off, --clean does it later.
//
//   --v1 <folder> --v2 <folder>  what package-windows.mjs left for the same drill name; v2 is the newer one
//   --out <file>                 the result, as JSON. Names of this PC's folders and of its user are replaced
//   --root <folder>              an empty or new scratch folder on a drive with NTFS (default: a new one in the
//                                user's folder for temporary files)
//   --look <seconds>             leaves the first window open that long, for a look or a picture of it
//   --keep                       leaves the scratch folder with the logs. The program is removed all the same
//   --install                    really do it
//   --clean [--root <folder>]    remove what a test left that was cut off, and do nothing else
// Exit codes: 0 all passed, or everything is removed; 1 something failed, or is left; 2 wrong usage or a package
// that this test does not take.
//
// Inputs: two folders with a package and its build record, the command line, and the answers of Windows.
// Outputs: the result file, and for a few minutes a program, two tasks, two registry keys and a scratch folder
//   with a mark in it (kairos-drill.json), so that --clean knows the folder and the names of the test again.
// Trust boundary: the packages. They are programs that were built on this PC, and they are started.
// SECURITY: a package is started only when its SHA-256 is the one in its build record and its names are those of
//   a drill (NIST SI-7, CM-5). It refuses to run with administrator rights (NIST AC-6). Programs get an argument
//   list, PowerShell gets fixed text and its data as JSON in a variable (CWE-78). Processes are ended by id and
//   start time, and windows are closed by id and program file (CWE-367). Only names of this test are deleted, and
//   no link is followed (CWE-59, CWE-73). The result holds no token, no command line of other programs and no user
//   name (CWE-532, CWE-200).
// Dependencies: Node's own modules, the service manager in scripts/, and the packaging scripts.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir, hostname, release, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyPayload } from "../../apps/desktop/scripts/package-shared.mjs";
import { packageNames } from "../../apps/desktop/scripts/package-windows.mjs";
import { IDENTITY } from "../../scripts/fork-identity.mjs";
import { isWithin, pathKey, removeTree } from "../../scripts/service-manager/remove-files.mjs";
import * as schtasks from "../../scripts/service-manager/schtasks.mjs";
import { defaultSupportFor, labelsFor, LABELS } from "../../scripts/service-units.mjs";

const USAGE = `usage: drill-windows.mjs --v1 <folder> --v2 <folder> --out <file> [--root <folder>] [--look <seconds>] [--keep] [--install]
       drill-windows.mjs --clean [--root <folder>]`;
/** Windows itself and its administrators. They can reach every file on the PC in any case. */
const SYSTEM = "S-1-5-18", ADMINISTRATORS = "S-1-5-32-544";
/** .NET's names for rights that change nothing. The number is "generic read and execute". */
const READING = new Set(["Read", "ReadAndExecute", "ReadData", "ListDirectory", "ReadAttributes", "ReadExtendedAttributes", "ReadPermissions", "ExecuteFile", "Traverse", "Synchronize", "-1610612736"]);
const HEX = /^[0-9a-f]{64}$/;
/** What stands in the scratch folder while the test runs. */
const MARK = "kairos-drill.json";
/** The only names that the test puts into its scratch folder, besides the mark. */
const OWN_NAMES = /^(?:data|logs|uninstall-copy-\d+\.exe)$/;
const UNINSTALL_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall";

/**
 * Reads the command line.
 * @param {string[]} argv
 */
export function parse(argv) {
  const values = { "--v1": "v1", "--v2": "v2", "--out": "out", "--root": "root", "--look": "look" }, options = { keep: false, install: false, look: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i], value = argv[i + 1];
    if (flag === "--keep") options.keep = true;
    else if (flag === "--install") options.install = true;
    else if (flag === "--clean") options.clean = true;
    else if (Object.hasOwn(values, flag) && value !== undefined && !value.startsWith("--")) options[values[flag]] = argv[(i += 1)];
    else throw new Error(`${Object.hasOwn(values, flag) ? `${flag} needs a value` : `unknown option ${JSON.stringify(flag)}`}\n${USAGE}`);
  }
  if (options.clean) {
    if (argv.some((word) => word !== "--clean" && word !== "--root" && word !== options.root)) throw new Error(`--clean goes only with --root\n${USAGE}`);
    return options;
  }
  if (!options.v1 || !options.v2 || !options.out) throw new Error(USAGE);
  if (!/^\d{1,3}$/.test(String(options.look))) throw new Error(`--look takes 0 to 999 seconds\n${USAGE}`);
  return { ...options, look: Number(options.look) };
}

/** Which of two versions like 0.1.0-dev.12 is newer: below 0 when `a` is older, 0 when both are the same. */
export function compareVersions(a, b) {
  const parts = (text) => { const [core, ...rest] = text.split("-"); return [core.split(".").map(Number), rest.join("-")]; };
  const [coreA, preA] = parts(a), [coreB, preB] = parts(b);
  for (let i = 0; i < 3; i += 1) if (coreA[i] !== coreB[i]) return coreA[i] - coreB[i];
  if (!preA || !preB) return preA === preB ? 0 : preA ? -1 : 1; // 1.0.0-dev.1 comes before 1.0.0.
  const [listA, listB] = [preA.split("."), preB.split(".")];
  for (let i = 0; i < Math.max(listA.length, listB.length); i += 1) {
    const [x, y] = [listA[i], listB[i]];
    if (x === y) continue;
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const digits = [x, y].map((part) => /^\d+$/.test(part));
    if (digits[0] && digits[1]) return Number(x) - Number(y);
    if (digits[0] !== digits[1]) return digits[0] ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Reads one package folder and says why it cannot be used.
 * @returns {{ problems: string[], drill?: string, record?: object, setup?: string }}
 */
export function readRelease(folder) {
  let record;
  try { record = JSON.parse(readFileSync(join(folder, "build-record.json"), "utf8")); } catch { /* the next line says it */ }
  if (record === null || typeof record !== "object") return { problems: ["it has no readable build-record.json"] };
  const problems = [], drill = /\.drill-([a-z][a-z0-9]{0,11})$/.exec(record.identifier ?? "")?.[1];
  // SECURITY: a package with the real names would replace, and at the end remove, a real installation.
  if (drill === undefined) problems.push("it is not a drill package; build one with package-windows.mjs --drill <name>");
  else if (packageNames(drill).product !== record.product || packageNames(drill).identifier !== record.identifier) problems.push("its names are not those of a drill package of this checkout");
  if (record.notForUse) problems.push("it was put together on Linux for checks only");
  const file = String(record.installer?.file ?? ""), setup = join(folder, file);
  if (basename(file) !== file || !file.endsWith("_x64-setup.exe") || !existsSync(setup)) problems.push("the installer that its build record names is not there");
  // SECURITY: exactly the file that the build checked is started (NIST SI-7).
  else if (createHash("sha256").update(readFileSync(setup)).digest("hex") !== record.installer.sha256) problems.push("the installer is not the one that its build record describes (SHA-256)");
  // SECURITY: the version becomes the name of a folder in which a program is started (CWE-22).
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]{1,40})?$/.test(record.version) || !/^\d[0-9A-Za-z.+-]{0,63}$/.test(record.runtimeVersion)) problems.push("its build record names no version");
  return { problems, drill, record, setup };
}

/** Both packages, checked together. Throws with every reason when they do not fit. */
export function readReleases({ v1, v2 }) {
  const [first, second] = [readRelease(v1), readRelease(v2)];
  const problems = [...first.problems.map((text) => `--v1: ${text}`), ...second.problems.map((text) => `--v2: ${text}`)];
  if (!problems.length) {
    if (first.drill !== second.drill) problems.push("the packages have different drill names, so the second would not upgrade the first");
    if (compareVersions(first.record.version, second.record.version) >= 0) problems.push("--v2 must be the newer version");
  }
  if (problems.length) throw new Error(`these packages cannot be used:\n  ${problems.join("\n  ")}`);
  return { drill: first.drill, v1: first, v2: second };
}

/** What `--install` will do to this PC, for the person who has to say yes. */
export function planText({ names, v1, v2, places }) {
  return [
    `This test installs, starts, upgrades and removes "${names.product}" on this PC. It takes a few minutes.`,
    `  packages      ${v1.record.version}, then ${v2.record.version}, not signed`,
    `  program       ${places.program}`,
    `  data          ${places.support}`,
    `  web view      ${places.webview}`,
    `  tasks         two in Task Scheduler, named ${places.prefix}...`,
    `  registry      two keys of this test below HKEY_CURRENT_USER\\Software`,
    `  windows       the app opens four times; do not click into it`,
    "It asks for no administrator rights. It does not use your real installation or its projects. If Kairos runs, leave it as it is until the test has ended.",
    "The app does what it does at every start: it looks for agent programs such as Claude and Codex, and asks their makers with your sign-in how much of your plan is used. No agent is started.",
    "At the end everything above is removed again, also when something fails or you press Ctrl+C. If the window is closed or the PC goes off, run this test with --clean afterwards.",
  ].join("\n");
}

/** The access rules that let anybody in except the given accounts. */
export const othersIn = (rules, allowed) => rules.filter((rule) => rule.type === "Allow" && !allowed.includes(rule.sid));
/** Whether rights like "ReadAndExecute, Synchronize" change nothing. A word that is not known counts as a change. */
export const readsOnly = (rights) => rights.split(",").every((word) => READING.has(word.trim()));

/** Text without this PC's folders, names and account ids, for the result file. SECURITY: CWE-200. */
export function redactor({ env, home, root, machine, user }) {
  const pairs = [[root, "<scratch>"], [env.LOCALAPPDATA, "%LOCALAPPDATA%"], [env.APPDATA, "%APPDATA%"], [home, "%USERPROFILE%"]]
    .filter(([from]) => from && from.length > 3)
    .flatMap(([from, to]) => [from, from.replaceAll("\\", "/"), from.replaceAll("\\", "\\\\")].map((spelled) => [spelled, to]));
  const names = [[machine, "<pc>"], [user, "<user>"]].filter(([name]) => name && name.length > 2);
  const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const clean = (text) => {
    // Only the whole name of a folder: "C:\Users\mia" is not the beginning of "C:\Users\miami".
    for (const [from, to] of pairs) text = text.replace(new RegExp(`${escaped(from)}(?![\\p{L}\\p{N}~]|[._-][\\p{L}\\p{N}])`, "giu"), () => to);
    // Short names (MIAMUS~1) and damaged letters: NSIS writes in the code page of the PC, so an "ö" does not arrive as one.
    text = text.replace(/[a-z]:(\\{1,2}|\/)Users\1[^\\/:*?"<>|\r\n]+/gi, "<user folder>");
    for (const [from, to] of names) text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(from)}(?![\\p{L}\\p{N}])`, "giu"), () => to);
    return text.replace(/S-1-(?:5-21|12-1)(?:-\d+){3,}/g, "<account>").replace(/[0-9a-f]{64,}/gi, "[hidden]");
  };
  const walk = (value) => {
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [clean(key), walk(inner)]));
    return value;
  };
  return walk;
}

/**
 * The environment for every program of the test.
 * SECURITY: the variables of Kairos, of the web view and of Node are left out. A terminal of Kairos sets some of them,
 * and they name a pipe, a folder or code. The test must not reach a real installation through them (CWE-15, CWE-427).
 * Windows ignores the case of these names, a copy of the environment does not, so the needed ones get one spelling.
 */
export function cleanEnvironment(env) {
  const known = ["SystemRoot", "LOCALAPPDATA", "APPDATA"], same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const kept = Object.entries(env).filter(([name]) => !/^(?:KAIROS_|WEBVIEW2_|NODE_)/i.test(name) && !known.some((one) => same(one, name)));
  const found = known.flatMap((one) => Object.entries(env).filter(([name]) => same(one, name)).slice(0, 1).map(([, value]) => [one, value]));
  return Object.fromEntries([...kept, ...found]);
}

const there = (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined; // A broken link is there, too.
const names = (folder) => (existsSync(folder) ? readdirSync(folder).sort() : []);
const filesIn = (folder) => names(folder).map((name) => join(folder, name)).filter((path) => lstatSync(path).isFile());
const lines = (path) => {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const reason = (error) => String(error?.message ?? error).slice(0, 600);

/** Every place that the test uses. */
export function placesOf({ drill: name, root, env, nonce }) {
  const { product, identifier } = packageNames(name), local = env.LOCALAPPDATA;
  if (!local) throw new Error("LOCALAPPDATA is not set");
  return {
    root, support: join(root, "data"), program: join(local, "Programs", product), webview: join(local, identifier), prefix: `${identifier}.${nonce}`,
    // The entry in "Installed apps", and the key in which the installer remembers its folder (MANUPRODUCTKEY in installer.nsi).
    keys: [`${UNINSTALL_KEY}\\${product}`, `HKCU\\Software\\${IDENTITY.publisher}\\${product}`],
  };
}

/** What the test and its clean-up both need: the names, and ways to reach what the test made and nothing else. */
function bench({ drill: name, root, nonce, system }) {
  const { env, manager } = system, product = packageNames(name), places = placesOf({ drill: name, root, env, nonce });
  const labels = labelsFor(places.prefix), ctx = { support: places.support, labels, env, system: system.scheduler };
  const drillEnv = { ...env, KAIROS_SUPPORT: places.support, KAIROS_SERVICE_LABEL_PREFIX: places.prefix };
  const app = join(places.program, `${IDENTITY.binary}.exe`), kept = join(places.root, "logs");
  // How the "agent" is known again: this number is a time limit that is never reached, and no other ping has it.
  const agentMark = String(100_000 + (Number.parseInt(nonce, 16) % 900_000));
  const rows = (wanted) => manager.listProcesses(ctx).filter(wanted);
  let copies = 0;
  return {
    product, places, labels, ctx, drillEnv, app,
    agentCommand: [win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "PING.EXE"), "-n", "3000", "-w", agentMark, "127.0.0.1"],
    agent: () => rows((row) => /ping\.exe$/i.test(row.ExecutablePath ?? row.Name ?? "") && schtasks.splitCommandLine(row.CommandLine ?? "").includes(agentMark))[0] ?? null,
    services: () => Object.fromEntries(["coordinator", "host"].map((unit) => { const { loaded, pid } = manager.status(unit, ctx); return [unit, { loaded, pid }]; })),
    /** The version folder that each task starts, by name. */
    versionsInTasks: () => ["coordinator", "host"].map((unit) => win32.basename(manager.registeredRuntime(unit, ctx) ?? "")),
    running: (path) => rows((row) => row.ExecutablePath && pathKey(row.ExecutablePath, "win32") === pathKey(path, "win32")),
    inside: (folder) => rows((row) => row.ExecutablePath && isWithin(folder, row.ExecutablePath, "win32")),
    webViews: () => rows((row) => /msedgewebview2\.exe$/i.test(row.Name ?? "") && (row.CommandLine ?? "").toLowerCase().includes(`${product.identifier}\\`.toLowerCase())),
    // SECURITY: a copy outside the program folder, started for exactly that folder, so that its exit code can be read.
    uninstall(words) {
      const copy = join(places.root, `uninstall-copy-${(copies += 1)}.exe`); // A new name each time: a virus scanner can still read the one before.
      copyFileSync(join(places.program, "uninstall.exe"), copy);
      return system.installer(copy, ["/S", ...words, `_?=${places.program}`], drillEnv);
    },
    /** For --keep: the uninstaller deletes the logs with the data, so they are copied before that. */
    keepLogs() {
      const found = filesIn(join(places.support, "logs"));
      if (found.length) mkdirSync(kept, { recursive: true });
      for (const path of found) copyFileSync(path, join(kept, basename(path)));
      return found.length > 0;
    },
  };
}

/** Whether nothing of a test is there any more, found out by looking. */
function whatIsGone(b, system, keep) {
  const { places } = b, { coordinator, host } = b.services();
  return {
    programFolder: !there(places.program), webViewFolder: !there(places.webview), dataFolder: !there(places.support),
    tasks: !coordinator.loaded && !host.loaded,
    processes: coordinator.pid === null && host.pid === null && b.agent() === null && [b.inside(places.root), b.inside(places.program), b.webViews()].every((rows) => rows.length === 0),
    registry: places.keys.every((key) => system.registry(key) === null),
    scratchFolder: keep || names(places.root).every((name) => name === MARK),
  };
}

/**
 * Removes what a test made. Every part is tried, whatever happened to the one before, and at the end it looks for
 * itself what is still there. The mark goes last, so that --clean can go on where this stopped.
 * SECURITY: only the names of this one test are deleted. In the scratch folder these are the names that the test puts
 * there, so a file that somebody else left in it stays (CWE-73). removeTree follows no link (CWE-59).
 * @param {{ keep?: boolean, made?: boolean }} options keep the logs; `made` is false when the scratch folder was there before the test, so it is emptied and stays
 * @returns {{ done: string[], gone: Record<string, boolean> }} what was done, and what is really gone
 */
function cleanUp(b, system, { keep = false, made = true }) {
  const { places, ctx } = b, done = [], { manager } = system;
  const attempt = (what, action) => { try { if (action() !== false) done.push(what); } catch (error) { done.push(`${what}: NOT DONE, ${reason(error).slice(0, 200)}`); } };
  const remove = (target, folder) => {
    if (!there(target)) return false;
    const stayed = removeTree(target, { root: folder });
    if (stayed.length) throw new Error(`${stayed.length} files or folders stayed: ${stayed[0].reason}`);
    return true;
  };
  if (keep) attempt("kept the logs", b.keepLogs);
  if (existsSync(join(places.program, "uninstall.exe"))) attempt("ran the uninstaller again", () => { const { code } = b.uninstall(["/FORCE", "/PURGEDATA"]); if (code !== 0) throw new Error(`exit code ${code}`); });
  for (const unit of ["coordinator", "host"]) attempt(`removed the task of ${unit}`, () => { const state = manager.status(unit, ctx); if (!state.loaded && state.pid === null) return false; manager.stop(unit, ctx); return true; });
  attempt("ended programs that were left", () => {
    const rest = [...b.inside(places.root), ...b.inside(places.program), ...b.webViews(), b.agent()].filter((row) => row?.Started);
    if (!rest.length) return false;
    manager.endProcesses(rest.map((row) => ({ pid: row.ProcessId, started: row.Started })), ctx);
    return true;
  });
  attempt("deleted the program folder", () => remove(places.program, dirname(places.program)));
  attempt("deleted the web view's folder", () => remove(places.webview, dirname(places.webview)));
  for (const name of names(places.root)) if (OWN_NAMES.test(name) && !(keep && name === "logs")) attempt(`deleted ${name.startsWith("uninstall") ? "the uninstaller's copy" : name} in the scratch folder`, () => remove(join(places.root, name), places.root));
  for (const key of places.keys) attempt("removed a registry key", () => (system.registry(key) === null ? false : system.forget(key)));

  let gone;
  try { gone = whatIsGone(b, system, keep); } catch { gone = { couldLook: false }; }
  if (Object.values(gone).every(Boolean)) {
    attempt("removed the mark", () => remove(join(places.root, MARK), places.root));
    if (made && !keep) {
      attempt("deleted the scratch folder", () => {
        for (let tries = 1; ; tries += 1) {
          // Works only on an empty folder. A program that has just ended can hold it for a moment.
          try { return rmdirSync(places.root); } catch (error) { if (tries === 20) throw error; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }
        }
      });
      gone.scratchFolder = !there(places.root);
    }
  }
  return { done, gone };
}

/**
 * Removes what a test left that was cut off (--clean).
 * SECURITY: the mark is only data. The names in it follow the allow list of packageNames and a fixed form (CWE-20), and
 * everything that is deleted is worked out from them, so a mark can only name things of a drill (CWE-73).
 * @returns {{ done: string[], left: string[] }}
 */
export function cleanDrill({ root, system }) {
  let mark;
  try { mark = JSON.parse(readFileSync(join(root, MARK), "utf8")); } catch { throw new Error(`there is no mark of this test (${MARK}) in that folder`); }
  if (typeof mark?.drill !== "string" || !/^[0-9a-f]{8}$/.test(mark.nonce)) throw new Error(`the mark (${MARK}) is damaged`);
  if (system.elevated() !== false) throw new Error("start it from a normal terminal, without administrator rights");
  const b = bench({ drill: mark.drill, nonce: mark.nonce, root, system });
  // A test that still runs in another window cleans up by itself.
  if (system.manager.listProcesses(b.ctx).some((row) => row.ProcessId === mark.pid && row.ProcessId !== system.pid && /drill-windows\.mjs/i.test(row.CommandLine ?? ""))) throw new Error("the test still runs; end it with Ctrl+C in its own window");
  const { done, gone } = cleanUp(b, system, { made: mark.made !== false });
  return { done, left: Object.keys(gone).filter((what) => gone[what] !== true) };
}

/**
 * Compares two looks at the rest of the PC (windowsSystem().surroundings). A part that could not be read counts as
 * changed (fail closed, NIST SI-17). Other programs and Windows itself add and remove tasks at any time, so of the tasks
 * only those with "kairos" in their name must be the same. The others are counted.
 * @returns {{ checks: Record<string, boolean>, otherTasks: { added: number, gone: number } | null }}
 */
export function compareSurroundings(before, after) {
  if (!before || !after) return { checks: { restOfThePcCouldBeRead: false }, otherTasks: null };
  const checks = Object.fromEntries(Object.keys(before).map((part) => [part, before[part] !== null && same(before[part], after[part])]));
  if (!Array.isArray(before.tasks) || !Array.isArray(after.tasks)) return { checks: { ...checks, tasks: false }, otherTasks: null };
  const ours = (list) => list.filter((name) => /kairos/i.test(name)), missing = (list, other) => list.filter((name) => !other.includes(name) && !/kairos/i.test(name)).length;
  checks.tasks = same(ours(before.tasks), ours(after.tasks));
  return { checks, otherTasks: { added: missing(after.tasks, before.tasks), gone: missing(before.tasks, after.tasks) } };
}

/**
 * Runs the whole test. It returns the result and throws nothing for a check that fails.
 *
 * @param {object} options
 * @param {ReturnType<typeof readReleases>} options.releases
 * @param {string} options.root the scratch folder: empty, or not there yet. Its real path, without links and short names
 * @param {ReturnType<typeof windowsSystem>} options.system how to reach Windows; tests pass their own
 * @param {number} [options.look] seconds to leave the first window open
 * @param {boolean} [options.keep] leave the scratch folder with the logs
 * @param {boolean} [options.made] whether the scratch folder is made for this test. Another one is emptied and stays
 * @param {(line: string) => void} [options.say]
 * @param {() => boolean} [options.stopped] whether somebody pressed Ctrl+C. The test then cleans up and ends
 */
export async function drill({ releases, root, system, look = 0, keep = false, made = true, say = () => {}, stopped = () => false }) {
  const { env } = system, { v1, v2 } = releases, nonce = system.nonce(), b = bench({ drill: releases.drill, root, nonce, system });
  const { product, places, labels, drillEnv, app, agent, services, running, inside } = b, [key] = places.keys, daemon = join(places.program, "daemon");
  const steps = [], result = { pass: false, startedAt: new Date(system.now()).toISOString(), windows: system.windows(), drill: releases.drill, versions: [v1.record.version, v2.record.version], installers: [v1.record.installer.sha256.slice(0, 16), v2.record.installer.sha256.slice(0, 16)], steps };

  // Every step records its checks, so one failure does not hide the rest.
  const step = (name, checks, data = {}) => {
    const failed = Object.entries(checks).filter(([, value]) => value !== true).map(([check]) => check);
    steps.push({ name, pass: failed.length === 0, failed, checks: Object.keys(checks).length, data });
    say(`${failed.length ? "FAIL" : "PASS"} ${name}${failed.length ? ` (${failed.join(", ")})` : ""}`);
    return failed.length === 0;
  };
  /** Waits. Ctrl+C is heard only while this program waits and not while it runs an installer, so each part begins with a wait. */
  const goOn = async (ms = 0) => { await system.sleep(ms); if (stopped()) throw new Error("stopped with Ctrl+C"); };
  const until = async (wanted, limitMs, everyMs = 500) => {
    for (const begun = system.now(); ; await goOn(everyMs)) {
      const found = await wanted();
      if (found || system.now() - begun >= limitMs) return { found: found || null, ms: system.now() - begun };
    }
  };
  const setup = (release, words = []) => system.installer(release.setup, ["/S", ...words], drillEnv);
  const runtime = (release) => join(places.support, "runtime", release.record.runtimeVersion);
  /** The copy of the services holds exactly the files of this version. */
  const copied = (release) => existsSync(join(runtime(release), "manifest.json")) && verifyPayload(runtime(release), { modes: false }).problems.length === 0;
  /** Runs the `kairos` command of a version. What stands after "--" goes to the program that it starts. */
  const kairos = (release, words, rest = []) => system.program(join(runtime(release), "node", "bin", "node.exe"), [join(runtime(release), "node_modules", "@kairos", "cli", "dist", "main.js"), ...words, "--json", "--support", places.support, ...rest], drillEnv);
  const answer = (made) => { try { return JSON.parse(made.out).response?.body ?? {}; } catch { return {}; } };
  const log = join(places.support, "logs", "desktop.log");
  /** The app writes one such line each time its window has found out how the services are. */
  const starts = () => lines(log).filter((line) => line.event === "start.end");
  /** Waits for the end of a start after the first `known` lines, or until the app is gone. A first start copies the services, which takes a while. */
  const nextStart = (known) => until(() => starts().slice(known).find((line) => !["starting", "recovering"].includes(line.state)) ?? (running(app).length === 0 ? { state: "the app has ended" } : null), 600_000, 1_000);
  const crashed = () => lines(log).some((line) => line.event === "app.crash");
  const secrets = [], logHasKey = () => filesIn(join(places.support, "logs")).some((path) => { const text = readFileSync(path, "utf8"); return secrets.some((secret) => text.includes(secret)); });
  /** Access rules for the result, without the id of the account. */
  const shown = (list) => list.map(({ path, me, owner, rules }) => ({ path, owner: owner === me ? "this user" : owner, rules: rules.map((rule) => ({ ...rule, sid: rule.sid === me ? "this user" : rule.sid })) }));
  /** The program folder holds exactly this version, and the installer is done with it. */
  const installed = (release) => {
    const problems = existsSync(join(daemon, "manifest.json")) ? verifyPayload(daemon, { modes: false }).problems : ["no manifest"];
    const manifest = existsSync(join(daemon, "manifest.json")) ? JSON.parse(readFileSync(join(daemon, "manifest.json"), "utf8")) : {};
    const entry = system.registry(key), known = system.registry(places.keys[1]);
    // ASIDE in installer.nsi: an old part that something still held when the new version was ready. It goes at the next
    // installation, or with the uninstaller, and step 10 looks for that. So it is no failure here, only written down.
    const all = names(places.program), oldParts = all.filter((name) => name.endsWith(".replaced-by-setup"));
    return {
      checks: {
        filesAreTheCheckedOnes: problems.length === 0 && manifest.version === release.record.runtimeVersion,
        nothingElseIsThere: same(all.filter((name) => !oldParts.includes(name)), [`${IDENTITY.binary}.exe`, "daemon", "licenses", "uninstall.exe"].sort()),
        licencesAreThere: ["LICENSE.txt", "SOURCE.txt", "THIRD-PARTY-NOTICES.txt"].every((name) => existsSync(join(places.program, "licenses", name))),
        listedInInstalledApps: entry?.DisplayName === product.product && entry?.DisplayVersion === release.record.version,
        // "State" is there from the first old file that is moved until the last new one is written.
        installationIsFinished: known !== null && known.State === undefined && pathKey(String(known[""] ?? ""), "win32") === pathKey(places.program, "win32"),
      },
      data: { problems: problems.slice(0, 5), files: all },
    };
  };
  /** Starts the app and waits for its window. The page in it asks for that window, so it also shows that the page runs. */
  const openWindow = async () => {
    const pid = system.launch(app, drillEnv);
    const seen = pid === null ? { found: null } : await until(() => { const title = system.window(pid, app); return title?.includes(IDENTITY.product) ? title : null; }, 60_000);
    return { pid, windowMs: seen.found ? seen.ms : null };
  };
  const closeWindow = async (pid) => {
    system.close(pid, app);
    return (await until(() => running(app).length === 0, 20_000)).found === true;
  };
  const lookAround = () => { try { return system.surroundings(); } catch { return null; } };

  const before = lookAround();
  let touched = false, rootIsNew = false;
  try {
    // ---- 0. Nothing of an earlier test, and no more rights than needed.
    rootIsNew = names(places.root).length === 0;
    mkdirSync(places.root, { recursive: true });
    if (!step("0 before the start", {
      noAdministratorRights: system.elevated() === false,
      restOfThePcCouldBeRead: before !== null && Object.values(before).every((part) => part !== null),
      userFolderIsTheUsualOne: system.usualFolder() === true,
      scratchFolderIsEmpty: rootIsNew,
      programFolderIsFree: !there(places.program),
      webViewFolderIsFree: !there(places.webview),
      registryIsFree: places.keys.every((name) => system.registry(name) === null),
      noTaskOfAnEarlierTest: !(before?.tasks ?? []).some((name) => name.toLowerCase().includes(`${product.identifier}.`.toLowerCase())),
      taskNamesAreFree: !Object.values(labels).some((label) => Object.values(LABELS).includes(label)) && !services().coordinator.loaded && !services().host.loaded,
    })) return finish();
    // Before anything is changed: from here on --clean can find and remove everything.
    writeFileSync(join(places.root, MARK), JSON.stringify({ what: "A test of the Kairos Fork installer uses this folder. If it was cut off, run: node conformance/packaging/drill-windows.mjs --clean", drill: releases.drill, nonce, pid: system.pid, made }), { flag: "wx" });
    touched = true;

    // ---- 1. The installer refuses what it must refuse. Step 2 shows that it refuses nothing else.
    await goOn();
    const unnamed = system.installer(v1.setup, ["/S"], env), inData = setup(v1, [`/D=${join(places.support, "program")}`]);
    step("1 the installer refuses a start without the drill's variables, and a program folder inside the data folder", {
      withoutVariablesExit2: unnamed.code === 2, insideDataExit2: inData.code === 2,
      nothingWasMade: !there(places.program) && !there(places.support) && places.keys.every((name) => system.registry(name) === null),
    }, { unnamed: unnamed.code, inData: inData.code, said: [unnamed, inData].map(({ out }) => out.slice(0, 300)) });

    // ---- 2. Install.
    await goOn();
    const begun = system.now(), first = setup(v1), rightsOfProgram = system.rights([places.program, app, daemon]);
    const fresh = installed(v1);
    step("2 install the first version", {
      exit0: first.code === 0, ...fresh.checks,
      nothingWasStarted: !services().coordinator.loaded && running(app).length === 0 && !there(places.support),
      onlyThisUserMayChangeIt: rightsOfProgram.length === 3 && rightsOfProgram.every(({ me, owner, rules }) => rules.length > 0 && [me, SYSTEM, ADMINISTRATORS].includes(owner) && othersIn(rules, [me, SYSTEM, ADMINISTRATORS]).every(({ rights }) => readsOnly(rights))),
    }, { ...fresh.data, exit: first.code, said: first.out.slice(0, 300), ms: system.now() - begun, rights: shown(rightsOfProgram) });
    if (first.code !== 0 || !existsSync(app)) {
      result.stopped = "The first version was not installed, so there was nothing to try the rest with.";
      return finish();
    }

    // ---- 3. The first start.
    await goOn();
    const firstWindow = await openWindow(), ended = await nextStart(0);
    if (look > 0) { say(`The window stays open for ${look} seconds.`); await until(() => false, look * 1_000); }
    const afterFirst = services(), views = b.webViews(), events = lines(log);
    const tokens = ["ksp.token", "pty.token"].map((name) => join(places.support, "run", name)).filter(existsSync);
    secrets.push(...tokens.map((path) => readFileSync(path, "utf8").trim()).filter((text) => HEX.test(text)));
    const rightsOfData = system.rights([places.support, ...tokens]), logs = filesIn(join(places.support, "logs"));
    step("3 the first start copies the services, sets them up and opens the window", {
      windowOpened: firstWindow.windowMs !== null, startEndedReady: ended.found?.state === "ready", noCrashInTheLog: !crashed(),
      copiedVersionOne: copied(v1),
      bothTasksAreThere: afterFirst.coordinator.loaded && afterFirst.host.loaded, servicesRun: afterFirst.coordinator.pid !== null && afterFirst.host.pid !== null,
      tasksStartTheCopy: b.versionsInTasks().every((version) => version === v1.record.runtimeVersion),
      webViewRuns: views.length > 0, webViewKeepsItsSandbox: views.every((row) => !/--no-sandbox|--disable-web-security|--remote-debugging/i.test(row.CommandLine ?? "")),
      keysAreThere: secrets.length === 2, noKeyInALog: logs.length > 0 && !logHasKey(),
      // As services/kairosd/src/windows-acl.ts sets them: this user and Windows itself, and not even administrators.
      onlyThisUserMayReadTheData: rightsOfData.length === 1 + tokens.length && rightsOfData.every(({ me, rules }) => rules.length > 0 && othersIn(rules, [me, SYSTEM]).length === 0),
    }, { windowMs: firstWindow.windowMs, startMs: ended.ms,
      // Which part of the web view carries which of these switches. Only the kind and the switch, no command line (CWE-532).
      webViewSwitches: [...new Set(views.flatMap(({ CommandLine: line = "" }) => (line.match(/--no-sandbox|--disable-web-security|--remote-debugging[a-z-]*/gi) ?? []).map((flag) => `${/--type=([a-z-]+)/.exec(line)?.[1] ?? "main"} ${flag}`)))], start: events.filter((line) => /^start\./.test(line.event ?? "")).slice(-8), services: afterFirst, logs: logs.map((path) => basename(path)), rights: shown(rightsOfData) });

    // ---- 4. Closing the window ends nothing. The next start is quick.
    const closed = await closeWindow(firstWindow.pid);
    await goOn(2_000);
    const afterClose = services(), second = await openWindow();
    step("4 closing the window leaves the services alone, and the next start is quick", {
      closed, sameServices: same(afterFirst, afterClose), opensAgain: second.windowMs !== null && second.windowMs <= 15_000,
    }, { windowMs: second.windowMs, services: afterClose });

    // ---- 5. Something that runs in the terminal host, as an agent would.
    const project = answer(kairos(v1, ["project", "create", "--name", "kwb-19-drill"]));
    const task = answer(kairos(v1, ["task", "create", "--project", project.project_id ?? "none", "--title", "drill"]));
    const session = kairos(v1, ["session", "create", "--task", task.task_id ?? "none", "--agent", "drill-agent", "--cwd", places.root], ["--", ...b.agentCommand]);
    const agentStarted = await until(agent, 15_000);
    step("5 a program runs in the terminal host", { projectMade: typeof project.project_id === "string", taskMade: typeof task.task_id === "string", sessionMade: session.code === 0, programRuns: agentStarted.found !== null }, { said: session.code === 0 ? "" : session.out.slice(0, 600) });
    const working = { ...services(), agent: agent()?.ProcessId ?? null }, stillWorking = () => ({ ...services(), agent: agent()?.ProcessId ?? null });

    // ---- 6. Upgrade with the window open and the program running.
    await goOn();
    const upgrade = setup(v2), upgraded = installed(v2), afterUpgrade = stillWorking();
    step("6 the second version replaces the first, and what runs goes on", { exit0: upgrade.code === 0, ...upgraded.checks, windowIsClosed: running(app).length === 0, servicesAndProgramGoOn: same(working, afterUpgrade), dataIsKept: existsSync(join(places.support, "run", "install.id")) }, { ...upgraded.data, exit: upgrade.code, said: upgrade.out.slice(0, 300), before: working, after: afterUpgrade });

    // ---- 7. An older version over a newer one is refused. And a file that is in use must not leave half a program:
    // the installer stops with 2 and puts the old files back, or Windows lets it replace them, and it ends with 0.
    await goOn();
    const older = setup(v1), still = installed(v2), held = openSync(join(daemon, "manifest.json"), "r");
    let repair;
    try { repair = setup(v2); } finally { closeSync(held); }
    const whole = installed(v2);
    step("7 an older version is refused, and a file in use does not leave half a program", {
      exit2: older.code === 2, ...still.checks,
      fileInUseEndsWith0Or2: [0, 2].includes(repair.code), programIsStillWhole: Object.values(whole.checks).every(Boolean), servicesAndProgramGoOn: same(working, stillWorking()),
    }, { exit: older.code, said: older.out.slice(0, 300), fileInUse: { exit: repair.code, said: repair.out.slice(0, 300), files: whole.data.files } });

    // ---- 8. The second version starts with the services that run already.
    await goOn();
    const third = await openWindow();
    await goOn(5_000);
    step("8 the second version opens and uses the running services", {
      windowOpened: third.windowMs !== null, windowStays: running(app).length === 1, noCrashInTheLog: !crashed(), sameServices: same({ coordinator: working.coordinator, host: working.host }, services()),
      tasksStillStartTheFirstCopy: b.versionsInTasks().every((version) => version === v1.record.runtimeVersion),
    }, { windowMs: third.windowMs, programCopies: names(join(places.support, "runtime")) });

    // ---- 9. Uninstalling with a running program asks first: silently that means a refusal.
    await goOn();
    const refused = b.uninstall([]), afterRefusal = installed(v2);
    step("9 the uninstaller refuses while a program runs, and changes nothing", { exit3: refused.code === 3, ...afterRefusal.checks, servicesAndProgramGoOn: same(working, stillWorking()), keysAreThere: tokens.length === 2 && tokens.every((path) => existsSync(path)) }, { exit: refused.code, said: refused.out.slice(0, 400) });

    // ---- 10. Uninstall, keep the data.
    await goOn();
    const drained = b.uninstall(["/DRAIN"]), report = join(places.support, "logs", "uninstall.log");
    await until(() => !there(places.program), 20_000);
    const left = services(), run = names(join(places.support, "run"));
    step("10 uninstalling ends the program, removes everything of the app and keeps the data", {
      exit0: drained.code === 0, programFolderIsGone: !there(places.program), registryIsFree: places.keys.every((name) => system.registry(name) === null), webViewFolderIsGone: !there(places.webview),
      programEnded: agent() === null, tasksAreGone: !left.coordinator.loaded && !left.host.loaded, servicesEnded: left.coordinator.pid === null && left.host.pid === null && inside(places.support).length === 0,
      // As RUN_FILES in scripts/service-manager/uninstall.mjs.
      keysAreGone: !run.some((name) => /\.token$|\.task\.xml|^kairosd\.(?:env|clean-stop|fault|crash-count|stop-marker)/.test(name)), programCopiesAreGone: names(join(places.support, "runtime")).length === 0,
      dataIsKept: run.includes("install.id") && existsSync(join(places.support, "data", "kairos.db")),
      reportIsThere: existsSync(report), reportNamesNoUserFolder: !existsSync(report) || !readFileSync(report, "utf8").toLowerCase().includes(system.home.toLowerCase()), noKeyInALog: !logHasKey(),
    }, { exit: drained.code, said: drained.out.slice(-1_200), left: names(places.support), run, runtime: names(join(places.support, "runtime")) });

    // ---- 11. Install again over the kept data.
    await goOn();
    const known = starts().length, again = setup(v2), fourth = await openWindow(), readyAgain = await nextStart(known);
    const projects = kairos(v2, ["project", "list"]);
    step("11 a new installation finds the kept data", {
      exit0: again.code === 0, windowOpened: fourth.windowMs !== null, startEndedReady: readyAgain.found?.state === "ready", copiedVersionTwo: copied(v2),
      tasksStartTheCopy: b.versionsInTasks().every((version) => version === v2.record.runtimeVersion), projectIsThere: projects.code === 0 && projects.out.includes("kwb-19-drill"),
    }, { startMs: readyAgain.ms, start: lines(log).filter((line) => /^start\./.test(line.event ?? "")).slice(-4) });

    // ---- 12. Remove it all, the way "Installed apps" does it.
    await goOn();
    if (keep) b.keepLogs();
    // SECURITY: the registry's text is only compared. What is started is the known path (CWE-78).
    const uninstaller = join(places.program, "uninstall.exe"), entry = String(system.registry(key)?.UninstallString ?? "").replaceAll('"', "");
    system.installer(uninstaller, ["/S", "/FORCE", "/PURGEDATA"], drillEnv); // It goes on in a copy of itself in the folder for temporary files, and answers at once.
    // The web view's folder goes last, so everything is waited for before anything is judged.
    const away = await until(() => [places.program, places.support, places.webview].every((path) => !there(path)) && places.keys.every((name) => system.registry(name) === null), 180_000, 1_000);
    const end = services();
    step("12 uninstalling with the data leaves nothing", { installedAppsNamesTheUninstaller: pathKey(entry, "win32") === pathKey(uninstaller, "win32"), programFolderIsGone: !there(places.program), dataIsGone: !there(places.support), webViewFolderIsGone: !there(places.webview), registryIsFree: places.keys.every((name) => system.registry(name) === null), tasksAreGone: !end.coordinator.loaded && !end.host.loaded, nothingRuns: inside(places.root).length === 0 && inside(places.program).length === 0 }, { ms: away.ms, left: names(places.support) });
  } catch (error) {
    steps.push({ name: "stopped by an error", pass: false, failed: ["error"], data: { error: reason(error) } });
    say(`FAIL stopped by an error: ${reason(error)}`);
  }
  return finish();

  /** Removes what this test made, then compares the rest of the PC. */
  function finish() {
    if (touched) {
      say("Cleaning up. Please wait.");
      const { done, gone } = cleanUp(b, system, { keep, made });
      result.cleanup = done;
      if (!step("13 nothing of the test is left", gone, { scratchFolder: names(places.root) })) say("Something is left. Run this test with --clean, or read docs/fork/commands/drill-windows.md.");
    } else if (rootIsNew && made) { try { rmdirSync(places.root); } catch { /* it was not made, or somebody else uses it already */ } }
    // The contents stay out of the result: they are names of the user's other programs and settings.
    const { checks, otherTasks } = compareSurroundings(before, lookAround());
    step("14 the rest of the PC is as before", checks, { otherTasks });
    result.pass = steps.every((entry) => entry.pass);
    result.finishedAt = new Date(system.now()).toISOString();
    return redactor({ env, home: system.home, root: places.root, machine: system.machine, user: system.user })(result);
  }
}

/**
 * Windows itself. Every program is started from its own folder in System32, without a shell.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string, run?: typeof spawnSync }} [options] for tests
 */
export function windowsSystem({ env: given = process.env, home = homedir(), run = spawnSync } = {}) {
  const env = cleanEnvironment(given), system32 = (name) => win32.join(env.SystemRoot ?? "C:\\Windows", "System32", name);
  const start = (file, args, options = {}) => {
    const made = run(file, args, { encoding: "utf8", timeout: 600_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env, ...options });
    return { code: made.error ? -1 : made.status, out: `${made.stdout ?? ""}${made.error ? made.error.message : ""}` };
  };
  // PowerShell 7 leaves a list of modules in the environment that Windows PowerShell 5.1 cannot load.
  const own = Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
  // SECURITY: an error ends the script, so it never looks like an empty answer (NIST SI-17). The script is fixed text. Data goes through a variable as JSON, so it is never read as a command (CWE-78).
  const powershell = (script, data = null) => {
    const made = start(system32("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$data=($env:KAIROS_DRILL_DATA|ConvertFrom-Json).value;${script}`], { env: { ...own, KAIROS_DRILL_DATA: JSON.stringify({ value: data }) } });
    if (made.code !== 0) throw new Error("PowerShell gave no answer");
    return JSON.parse(made.out.trim() || "null");
  };
  const listing = (folder) => { try { return readdirSync(folder, { recursive: true }).map(String).sort(); } catch { return []; } };
  const full = (key) => key.replace(/^HKCU/, "HKEY_CURRENT_USER");
  /** The values of a registry key as an object, or null when there is no such key. "v" stands before each name, because the default value has none. */
  const values = (key) => powershell("$k=Get-Item -LiteralPath ('Registry::'+$data) -ErrorAction SilentlyContinue;$h=$null;if($k){$h=[ordered]@{};foreach($n in $k.GetValueNames()){$h['v'+$n]=[string]$k.GetValue($n)}};ConvertTo-Json -Compress $h", full(key));
  /** The names of the keys below some keys, as one list. */
  const keysBelow = (keys) => powershell("$all=@(foreach($p in @($data)){$k=Get-Item -LiteralPath ('Registry::'+$p) -ErrorAction SilentlyContinue;if($k){foreach($n in $k.GetSubKeyNames()){$p+'\\'+$n}}});ConvertTo-Json -Compress $all", keys.map(full)) ?? [];
  /** Windows' own answer for three folders. The desktop can lie in OneDrive, and a variable can say anything. */
  const folders = () => powershell("ConvertTo-Json -Compress ([pscustomobject]@{local=[Environment]::GetFolderPath('LocalApplicationData');desktop=[Environment]::GetFolderPath('DesktopDirectory');menu=[Environment]::GetFolderPath('StartMenu')})");
  // SECURITY: an id alone can belong to another program by now, so the program file is compared, too (CWE-367).
  const ownWindow = "$p=Get-Process -Id ([int]$data.pid) -ErrorAction SilentlyContinue;if($p -and $p.Path -ne $data.file){$p=$null};";
  return {
    env, home, machine: hostname(), user: userInfo().username, pid: process.pid, manager: schtasks, scheduler: undefined,
    nonce: () => randomBytes(4).toString("hex"),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    windows: () => release(),
    /** Whether this process has administrator rights (a high or higher integrity level). */
    elevated: () => { const made = start(system32("whoami.exe"), ["/groups", "/fo", "csv", "/nh"]); return made.code === 0 && /S-1-16-\d/.test(made.out) ? /S-1-16-(12288|16384)/.test(made.out) : null; },
    /**
     * Whether %LOCALAPPDATA% is the folder that Windows uses, without a link on the way. The installer asks Windows and
     * the services read the variable. With two answers the test would look for the program in the wrong place.
     */
    usualFolder: () => { const key = (path) => pathKey(path, "win32"), local = env.LOCALAPPDATA; return key(local) === key(folders().local) && key(realpathSync.native(local)) === key(local); },
    /** NSIS takes "/D=" and "_?=" only as the last words and without quotes, so the words go in as they stand. */
    installer: (file, words, environment) => start(file, words, { env: environment, windowsVerbatimArguments: true, argv0: `"${file}"` }),
    program: (file, args, environment) => start(file, args, { env: environment, timeout: 60_000 }),
    launch(file, environment) {
      const child = spawn(file, [], { env: environment, detached: true, stdio: "ignore" });
      child.on("error", () => {}); // The missing window says it.
      child.unref();
      return child.pid ?? null;
    },
    /** The title of the main window of a process that runs this program file, or null while it has none. */
    window: (pid, file) => powershell(`${ownWindow}ConvertTo-Json -Compress $(if($p -and $p.MainWindowHandle -ne 0){[string]$p.MainWindowTitle}else{$null})`, { pid, file }),
    close: (pid, file) => Number.isSafeInteger(pid) && powershell(`${ownWindow}ConvertTo-Json -Compress $(if($p){$p.CloseMainWindow()}else{$false})`, { pid, file }),
    /** Who may do what with these files: this user, the owner and the access rules, as ids and not as names. */
    rights: (paths) => [powershell("$sid=[Security.Principal.SecurityIdentifier];$me=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$all=foreach($p in @($data)){$a=Get-Acl -LiteralPath $p;[pscustomobject]@{path=$p;me=$me;owner=$a.GetOwner($sid).Value;rules=@($a.GetAccessRules($true,$true,$sid)|ForEach-Object{[pscustomobject]@{sid=$_.IdentityReference.Value;type=[string]$_.AccessControlType;rights=[string]$_.FileSystemRights}})}};ConvertTo-Json -Compress -Depth 5 @($all)", paths.filter(existsSync))].flat().filter(Boolean),
    registry: (key) => { const found = values(key); return found && Object.fromEntries(Object.entries(found).map(([name, value]) => [name.slice(1), value])); },
    /** Deletes a key of a drill, and the publisher's key above it when nothing else is in that. */
    forget(key) {
      // SECURITY: only a key that ends with the name of a drill package. A real installation has none (CWE-73).
      if (!key.startsWith("HKCU\\Software\\") || !/ Drill [a-z][a-z0-9]{0,11}$/.test(key)) throw new Error("this is not a key of a drill");
      const made = start(system32("reg.exe"), ["delete", key, "/f"]);
      if (made.code !== 0) throw new Error("reg.exe refused");
      powershell("$u=[Microsoft.Win32.Registry]::CurrentUser;$k=$u.OpenSubKey($data);if($k){$empty=$k.SubKeyCount -eq 0 -and $k.ValueCount -eq 0;$k.Close();if($empty){$u.DeleteSubKey($data)}}", `Software\\${IDENTITY.publisher}`);
      return true;
    },
    /** What must be the same before and after. A part that cannot be read is null. */
    surroundings() {
      const local = env.LOCALAPPDATA, part = (read) => { try { return read(); } catch { return null; } }, where = part(folders);
      return {
        tasks: part(() => {
          // One damaged task of another program makes schtasks end with 1 after it has listed the rest. No name at all is no answer.
          const found = start(system32("schtasks.exe"), ["/Query", "/FO", "CSV", "/NH"]).out.split(/\r?\n/).filter((line) => line.startsWith('"\\')).map((line) => line.slice(1).split('","')[0]);
          return found.length ? [...new Set(found)].sort() : null;
        }),
        realTasks: part(() => Object.values(LABELS).map((label) => { const shown = start(system32("schtasks.exe"), ["/Query", "/TN", label, "/XML"]); return shown.code === 0 ? shown.out : ""; })),
        realProgram: part(() => {
          // The same way of asking as everything else here, so a test can stand in for Windows, and a failed question is no answer.
          const ask = (script) => { const call = schtasks.powershellCall(script, env); return start(system32("WindowsPowerShell\\v1.0\\powershell.exe"), call.args, { env: call.env }); };
          const scheduler = { schtasks: (args) => start(system32("schtasks.exe"), args), processes: () => ask(schtasks.processList()), allProcesses: () => ask(schtasks.processList()) };
          const ctx = { support: defaultSupportFor("win32", env, home), labels: LABELS, env, system: scheduler }, app = join(local, "Programs", IDENTITY.product, `${IDENTITY.binary}.exe`);
          const windows = schtasks.listProcesses(ctx).filter((row) => row.ExecutablePath && pathKey(row.ExecutablePath, "win32") === pathKey(app, "win32")).map((row) => row.ProcessId);
          return [windows, ["coordinator", "host"].map((unit) => schtasks.status(unit, ctx).pid)];
        }),
        realInstallation: part(() => [values(`${UNINSTALL_KEY}\\${IDENTITY.product}`), listing(join(local, "Programs", IDENTITY.product))]),
        dataFolders: ["Kairos", IDENTITY.supportFolder].map((name) => names(join(local, name))),
        programs: names(join(local, "Programs")),
        shortcuts: where && [listing(where.menu), names(where.desktop)].map((list) => list.filter((name) => /\.(?:lnk|url)$/i.test(name))),
        searchPath: part(() => Object.entries(values("HKCU\\Environment") ?? {}).filter(([name]) => /^vPath$/i.test(name)).map(([, value]) => value)),
        autostart: part(() => ["Run", "RunOnce"].map((name) => values(`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\${name}`) ?? {})),
        // File types and link types are registered in the second key, names for notices in the third.
        registryNames: part(() => keysBelow(["HKCU\\Software", "HKCU\\Software\\Classes", "HKCU\\Software\\Classes\\AppUserModelId", `HKCU\\Software\\${IDENTITY.publisher}`]).filter((name) => /kairos/i.test(name) || name.endsWith(IDENTITY.publisher)).sort()),
      };
    },
  };
}

/** --clean: every test that was cut off in the folder for temporary files, or the one in --root. Returns the exit code. */
function cleanAll({ root }, system) {
  // The form of mkdtemp below. SECURITY: a folder counts only with the mark in it, and only its own names are deleted (CWE-73).
  const roots = root !== undefined ? [root] : names(tmpdir()).filter((name) => /^kairos-drill-[A-Za-z0-9]{6}$/.test(name)).map((name) => join(tmpdir(), name)).filter((folder) => existsSync(join(folder, MARK)));
  if (!roots.length) console.error("drill-windows: no test was cut off in your folder for temporary files. If you used --root, name that folder here, too.");
  let code = 0;
  for (const folder of roots) {
    try {
      const { done, left } = cleanDrill({ root: realpathSync.native(folder), system });
      console.error(`drill-windows: ${folder}\n${done.map((line) => `  ${line}`).join("\n")}\n  ${left.length ? `STILL THERE: ${left.join(", ")}. Try again in a minute.` : "Nothing is left."}`);
      if (left.length) code = 1;
    } catch (error) { console.error(`drill-windows: ${folder}: ${reason(error)}`); code = 1; }
  }
  return code;
}

/**
 * The scratch folder by its real path, and whether it was made now.
 * SECURITY: Windows and the services name files by their real path, so a link or a short name (MIAMUS~1) on the way would
 * hide processes from the test. A link as the folder itself was refused before, because the test deletes in it (CWE-59).
 */
function scratchFolder(root) {
  if (root === undefined) return { root: realpathSync.native(mkdtempSync(join(tmpdir(), "kairos-drill-"))), made: true };
  const made = !there(root);
  if (made) mkdirSync(root); // Only the last part, so nothing is left behind above it.
  return { root: realpathSync.native(root), made };
}

/** Checks everything that can be checked before the first change. Throws with the reason for exit code 2. */
function prepare(argv) {
  const options = parse(argv), releases = options.clean ? null : readReleases(options), { root, out } = options;
  if (process.platform !== "win32") throw new Error(`${releases ? "the packages are fine, but " : ""}this test runs on Windows only`);
  if (root !== undefined && !isAbsolute(root)) throw new Error("--root must be a full path");
  if (root !== undefined && there(root) && !(lstatSync(root).isDirectory() && (options.clean || names(root).length === 0))) throw new Error("--root must be an empty or new folder, and not a link");
  if (root !== undefined && !options.clean && isWithin(root, resolve(out))) throw new Error("--out must not be in the scratch folder");
  const system = windowsSystem();
  if (options.clean) return { options, system };
  let scratch = { root: root ?? join(tmpdir(), "kairos-drill-...") };
  const places = (folder) => placesOf({ drill: releases.drill, root: folder, env: system.env, nonce: "" });
  places(scratch.root); // It throws when a variable is missing.
  if (options.install) {
    // Now, and not after ten minutes: whether the result can be written. An old result must not pass for this one.
    writeFileSync(out, `${JSON.stringify({ pass: false, unfinished: true, note: "This test did not reach its end. To remove what it made: node conformance/packaging/drill-windows.mjs --clean" }, null, 2)}\n`);
    scratch = scratchFolder(root);
  }
  console.error(planText({ names: packageNames(releases.drill), ...releases, places: places(scratch.root) }));
  return { options, system, releases, ...scratch };
}

// The real path, because Node names this file by it: started through a linked folder, the script would end here without a word.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  let ready;
  try { ready = prepare(process.argv.slice(2)); } catch (error) {
    console.error(`drill-windows: ${reason(error)}`);
    process.exit(2);
  }
  const { options, system, releases, root, made } = ready;
  if (options.clean) process.exitCode = cleanAll(options, system);
  else if (!options.install) console.error("\nNothing was changed. Add --install to do it, with the yes of the person whose PC this is.");
  else {
    let asked = false;
    // Windows gives a closed window about ten seconds, which is too short to clean up. The mark stays for --clean then.
    for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"]) process.on(signal, () => { if (!asked) console.error("The test stops after the step that runs now, and cleans up. Please wait."); asked = true; });
    const result = await drill({ releases, root, made, system, look: options.look, keep: options.keep, say: (line) => console.error(line), stopped: () => asked });
    const text = `${JSON.stringify(result, null, 2)}\n`;
    try { writeFileSync(options.out, text); } catch (error) { console.error(`drill-windows: the result could not be written (${error.code}), so here it is:`); console.log(text); }
    console.error(`drill-windows: ${result.pass ? "all passed" : "FAILED"}, see ${options.out}${options.keep ? `. The logs are in ${join(root, "logs")}` : ""}`);
    process.exitCode = result.pass ? 0 : 1;
  }
}
