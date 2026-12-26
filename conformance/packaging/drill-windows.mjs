// The package test for Windows (KWB-19): installs, starts, upgrades, stops and removes the app under throwaway
// names, and writes down what happened. It is the Windows counterpart of drill-update-uninstall.mjs.
//
// Without --install it only checks the two packages and says what it would do. With --install it changes this
// PC for a few minutes: it needs the yes of the person whose PC it is. It never touches a real installation:
//   - it takes only drill packages (package-windows.mjs --drill <name>), which have their own name, identifier,
//     program folder and entry in "Installed apps", and refuse to start without the two variables below
//   - the data folder is a scratch folder (KAIROS_SUPPORT), and both tasks have a throwaway name
//     (KAIROS_SERVICE_LABEL_PREFIX)
//   - tasks, start menu, desktop, search path and autostart entries are compared before and after
// At the end, also after a failure, it removes everything that it made.
//
//   --v1 <folder> --v2 <folder>  what package-windows.mjs left for the same drill name; v2 is the newer one
//   --out <file>                 the result, as JSON. Names of this PC's folders and of its user are replaced
//   --root <folder>              an empty or new scratch folder on a drive with NTFS (default: a new one in the
//                                user's folder for temporary files)
//   --look <seconds>             leaves the first window open that long, for a look or a picture of it
//   --keep                       leaves the scratch folder with the logs. The program is removed all the same
//   --install                    really do it
// Exit codes: 0 all passed, 1 something failed, 2 wrong usage or a package that this test does not take.
//
// Inputs: two folders with a package and its build record, the command line, and the answers of Windows.
// Outputs: the result file, and for a few minutes a program, two tasks and a scratch folder.
// Trust boundary: the packages. They are programs that were built on this PC, and they are started.
// SECURITY: a package is started only when its SHA-256 is the one in its build record and its names are those of
//   a drill (NIST SI-7, CM-5). It refuses to run with administrator rights (NIST AC-6). Programs get an argument
//   list, PowerShell gets fixed text and its data as JSON in a variable (CWE-78). Processes are ended by id and
//   start time (CWE-367). The result holds no token, no command line of other programs and no user name
//   (CWE-532, CWE-200).
// Dependencies: Node's own modules, the service manager in scripts/, and the packaging scripts.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, release, tmpdir, userInfo } from "node:os";
import { basename, isAbsolute, join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyPayload } from "../../apps/desktop/scripts/package-shared.mjs";
import { packageNames } from "../../apps/desktop/scripts/package-windows.mjs";
import { IDENTITY } from "../../scripts/fork-identity.mjs";
import { isWithin } from "../../scripts/service-manager/remove-files.mjs";
import * as schtasks from "../../scripts/service-manager/schtasks.mjs";
import { labelsFor, LABELS } from "../../scripts/service-units.mjs";

const USAGE = "usage: drill-windows.mjs --v1 <folder> --v2 <folder> --out <file> [--root <folder>] [--look <seconds>] [--keep] [--install]";
/** Groups that hold more people than the user: Everyone, anonymous, signed-in users, Users, guests, apps from the store. */
const OTHERS = new Set(["S-1-1-0", "S-1-5-7", "S-1-5-11", "S-1-5-32-545", "S-1-5-32-546", "S-1-15-2-1", "S-1-15-2-2"]);
/** .NET's names for rights that change nothing. The number is "generic read and execute". */
const READING = new Set(["Read", "ReadAndExecute", "ReadData", "ListDirectory", "ReadAttributes", "ReadExtendedAttributes", "ReadPermissions", "ExecuteFile", "Traverse", "Synchronize", "-1610612736"]);
const HEX = /^[0-9a-f]{64}$/;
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
    else if (Object.hasOwn(values, flag) && value !== undefined && !value.startsWith("--")) options[values[flag]] = argv[(i += 1)];
    else throw new Error(`${Object.hasOwn(values, flag) ? `${flag} needs a value` : `unknown option ${JSON.stringify(flag)}`}\n${USAGE}`);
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
  try { record = JSON.parse(readFileSync(join(folder, "build-record.json"), "utf8")); } catch { return { problems: ["it has no readable build-record.json"] }; }
  const problems = [], drill = /\.drill-([a-z][a-z0-9]{0,11})$/.exec(record.identifier ?? "")?.[1];
  // SECURITY: a package with the real names would replace, and at the end remove, a real installation.
  if (drill === undefined) problems.push("it is not a drill package; build one with package-windows.mjs --drill <name>");
  else if (packageNames(drill).product !== record.product || packageNames(drill).identifier !== record.identifier) problems.push("its names are not those of a drill package of this checkout");
  if (record.notForUse) problems.push("it was put together on Linux for checks only");
  const file = record.installer?.file ?? "", setup = join(folder, file);
  if (basename(file) !== file || !file.endsWith("_x64-setup.exe") || !existsSync(setup)) problems.push("the installer that its build record names is not there");
  // SECURITY: exactly the file that the build checked is started (NIST SI-7).
  else if (createHash("sha256").update(readFileSync(setup)).digest("hex") !== record.installer.sha256) problems.push("the installer is not the one that its build record describes (SHA-256)");
  if (typeof record.version !== "string" || typeof record.runtimeVersion !== "string") problems.push("its build record names no version");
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
    `  windows       the app opens four times; do not click into it`,
    "It asks for no administrator rights. Your real installation, your projects and your settings are not used.",
    "At the end everything above is removed again, also when something fails.",
  ].join("\n");
}

/** The access rules that let more people than this user in. */
export const othersIn = (rules) => rules.filter((rule) => rule.type === "Allow" && OTHERS.has(rule.sid));
/** Whether rights like "ReadAndExecute, Synchronize" change nothing. A word that is not known counts as a change. */
export const readsOnly = (rights) => rights.split(",").every((word) => READING.has(word.trim()));

/** Text without this PC's folders and names, for the result file. SECURITY: CWE-200. */
export function redactor({ env, home, root, machine, user }) {
  const pairs = [[root, "<scratch>"], [env.LOCALAPPDATA, "%LOCALAPPDATA%"], [env.APPDATA, "%APPDATA%"], [home, "%USERPROFILE%"]]
    .filter(([from]) => from && from.length > 3)
    .flatMap(([from, to]) => [from, from.replaceAll("\\", "/"), from.replaceAll("\\", "\\\\")].map((spelled) => [spelled, to]));
  const names = [[machine, "<pc>"], [user, "<user>"]].filter(([name]) => name && name.length > 2);
  const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const clean = (text) => {
    for (const [from, to] of pairs) text = text.replace(new RegExp(escaped(from), "gi"), () => to);
    for (const [from, to] of names) text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(from)}(?![\\p{L}\\p{N}])`, "giu"), () => to);
    return text.replace(/[0-9a-f]{64,}/gi, "[hidden]");
  };
  const walk = (value) => {
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [clean(key), walk(inner)]));
    return value;
  };
  return walk;
}

const lines = (path) => {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
};
const names = (folder) => (existsSync(folder) ? readdirSync(folder).sort() : []);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Runs the whole test. It returns the result and throws nothing for a check that fails.
 *
 * @param {object} options
 * @param {ReturnType<typeof readReleases>} options.releases
 * @param {string} options.root the scratch folder: empty, or not there yet
 * @param {ReturnType<typeof windowsSystem>} options.system how to reach Windows; tests pass their own
 * @param {number} [options.look] seconds to leave the first window open
 * @param {boolean} [options.keep] leave the scratch folder
 * @param {(line: string) => void} [options.say]
 */
export async function drill({ releases, root, system, look = 0, keep = false, say = () => {} }) {
  const { env, manager } = system, { v1, v2 } = releases;
  const product = packageNames(releases.drill), places = placesOf({ drill: releases.drill, root, env, nonce: system.nonce() });
  const labels = labelsFor(places.prefix), ctx = { support: places.support, labels, env, system: system.scheduler };
  const drillEnv = { ...env, KAIROS_SUPPORT: places.support, KAIROS_SERVICE_LABEL_PREFIX: places.prefix };
  const key = `${UNINSTALL_KEY}\\${product.product}`, app = join(places.program, `${IDENTITY.binary}.exe`), daemon = join(places.program, "daemon");
  const agentSeconds = 3_000 + Number.parseInt(system.nonce().slice(0, 2), 16);
  const steps = [], result = { startedAt: new Date(system.now()).toISOString(), windows: system.windows(), drill: releases.drill, versions: [v1.record.version, v2.record.version], installers: [v1.record.installer.sha256.slice(0, 16), v2.record.installer.sha256.slice(0, 16)], steps };

  // Every step records its checks, so one failure does not hide the rest.
  const step = (name, checks, data = {}) => {
    const failed = Object.entries(checks).filter(([, value]) => value !== true).map(([check]) => check);
    steps.push({ name, pass: failed.length === 0, failed, checks: Object.keys(checks).length, data });
    say(`${failed.length ? "FAIL" : "PASS"} ${name}${failed.length ? ` (${failed.join(", ")})` : ""}`);
    return failed.length === 0;
  };
  const until = async (wanted, limitMs, everyMs = 500) => {
    for (const begun = system.now(); ; await system.sleep(everyMs)) {
      const found = await wanted();
      if (found || system.now() - begun >= limitMs) return { found: found || null, ms: system.now() - begun };
    }
  };
  const setup = (release, words = []) => system.installer(release.setup, ["/S", ...words], drillEnv);
  // SECURITY: a copy outside the program folder, started for exactly that folder, so that its exit code can be read.
  const uninstall = (words) => {
    const copy = join(places.root, "uninstall-copy.exe");
    copyFileSync(join(places.program, "uninstall.exe"), copy);
    return system.installer(copy, ["/S", ...words, `_?=${places.program}`], drillEnv);
  };
  const services = () => Object.fromEntries(["coordinator", "host"].map((unit) => { const { loaded, pid } = manager.status(unit, ctx); return [unit, { loaded, pid }]; }));
  const running = (path) => manager.listProcesses(ctx).filter((row) => row.ExecutablePath && win32.normalize(row.ExecutablePath).toLowerCase() === win32.normalize(path).toLowerCase());
  const inside = (folder) => manager.listProcesses(ctx).filter((row) => row.ExecutablePath && isWithin(folder, row.ExecutablePath, "win32"));
  const agent = () => manager.listProcesses(ctx).find((row) => /ping\.exe$/i.test(row.ExecutablePath ?? row.Name ?? "") && schtasks.splitCommandLine(row.CommandLine ?? "").includes(String(agentSeconds))) ?? null;
  const webViews = () => manager.listProcesses(ctx).filter((row) => /msedgewebview2\.exe$/i.test(row.Name ?? "") && (row.CommandLine ?? "").toLowerCase().includes(product.identifier.toLowerCase()));
  const runtime = (release) => join(places.support, "runtime", release.record.runtimeVersion);
  const kairos = (rt, words) => system.program(join(rt, "node", "bin", "node.exe"), [join(rt, "node_modules", "@kairos", "cli", "dist", "main.js"), ...words, "--json", "--support", places.support], drillEnv);
  const answer = (made) => { try { return JSON.parse(made.out).response?.body ?? {}; } catch { return {}; } };
  /** The program folder holds exactly this version. */
  const installed = (release) => {
    const problems = existsSync(join(daemon, "manifest.json")) ? verifyPayload(daemon, { modes: false }).problems : ["no manifest"];
    const manifest = existsSync(join(daemon, "manifest.json")) ? JSON.parse(readFileSync(join(daemon, "manifest.json"), "utf8")) : {};
    const entry = system.registry(key);
    return {
      checks: {
        filesAreTheCheckedOnes: problems.length === 0 && manifest.version === release.record.runtimeVersion,
        nothingElseIsThere: same(names(places.program), [`${IDENTITY.binary}.exe`, "daemon", "licenses", "uninstall.exe"].sort()),
        licencesAreThere: ["LICENSE.txt", "SOURCE.txt", "THIRD-PARTY-NOTICES.txt"].every((name) => existsSync(join(places.program, "licenses", name))),
        listedInInstalledApps: entry?.DisplayName === product.product && entry?.DisplayVersion === release.record.version,
      },
      data: { problems: problems.slice(0, 5), files: names(places.program) },
    };
  };
  /** Starts the app and waits for its window. */
  const openWindow = async () => {
    const pid = system.launch(app, drillEnv);
    const shown = await until(() => system.window(pid), 60_000);
    return { pid, windowMs: shown.found ? shown.ms : null };
  };
  const closeWindow = async (pid) => {
    system.close(pid);
    return (await until(() => running(app).length === 0, 20_000)).found === true;
  };

  const before = system.surroundings(places), realLabels = Object.values(LABELS);
  let pid = null;
  try {
    // ---- 0. Nothing of an earlier test, and no more rights than needed.
    const rootWasEmpty = names(places.root).length === 0;
    mkdirSync(places.root, { recursive: true });
    if (!step("0 before the start", {
      noAdministratorRights: system.elevated() === false,
      scratchFolderIsEmpty: rootWasEmpty,
      programFolderIsFree: !existsSync(places.program),
      webViewFolderIsFree: !existsSync(places.webview),
      notInInstalledApps: system.registry(key) === null,
      taskNamesAreFree: !Object.values(labels).some((label) => realLabels.includes(label)) && !services().coordinator.loaded && !services().host.loaded,
    })) return finish();
    result.touched = true;

    // ---- 1. The installer refuses what it must refuse.
    const bare = { ...env };
    delete bare.KAIROS_SUPPORT;
    delete bare.KAIROS_SERVICE_LABEL_PREFIX;
    const unnamed = system.installer(v1.setup, ["/S"], bare);
    const inData = setup(v1, [`/D=${join(places.support, "program")}`]);
    step("1 the installer refuses a start without the drill's variables, and a program folder inside the data folder", {
      withoutVariablesExit2: unnamed.code === 2, insideDataExit2: inData.code === 2,
      nothingWasMade: !existsSync(places.program) && !existsSync(places.support) && system.registry(key) === null,
    }, { unnamed: unnamed.code, inData: inData.code, said: inData.out.slice(0, 300) });

    // ---- 2. Install.
    const begun = system.now(), first = setup(v1), rightsOfProgram = system.rights([places.program, app]);
    const fresh = installed(v1);
    step("2 install the first version", {
      exit0: first.code === 0, ...fresh.checks,
      nothingWasStarted: !services().coordinator.loaded && running(app).length === 0 && !existsSync(places.support),
      onlyThisUserMayChangeIt: rightsOfProgram.length === 2 && rightsOfProgram.every(({ rules }) => rules.length > 0 && othersIn(rules).every(({ rights }) => readsOnly(rights))),
    }, { ...fresh.data, exit: first.code, said: first.out.slice(0, 300), ms: system.now() - begun, rights: rightsOfProgram });

    // ---- 3. The first start.
    const firstWindow = await openWindow();
    pid = firstWindow.pid;
    const log = join(places.support, "logs", "desktop.log");
    const ended = await until(() => lines(log).findLast((line) => line.event === "start.end"), 600_000, 1_000);
    if (look > 0) { say(`The window stays open for ${look} seconds.`); await system.sleep(look * 1_000); }
    const rt1 = runtime(v1), afterFirst = services(), views = webViews(), events = lines(log);
    const tokens = ["ksp.token", "pty.token"].map((name) => join(places.support, "run", name)).filter(existsSync);
    const secrets = tokens.map((path) => readFileSync(path, "utf8").trim()).filter((text) => HEX.test(text));
    const logs = names(join(places.support, "logs")).map((name) => join(places.support, "logs", name));
    const rightsOfData = system.rights([places.support, ...tokens]);
    step("3 the first start copies the services, sets them up and opens the window", {
      windowOpened: firstWindow.windowMs !== null, startEndedReady: ended.found?.state === "ready",
      noCrashInTheLog: !events.some((line) => line.event === "app.crash"),
      copiedVersionOne: existsSync(join(rt1, "manifest.json")) && verifyPayload(rt1, { modes: false }).problems.length === 0,
      bothTasksAreThere: afterFirst.coordinator.loaded && afterFirst.host.loaded, servicesRun: afterFirst.coordinator.pid !== null && afterFirst.host.pid !== null,
      webViewRuns: views.length > 0, webViewKeepsItsSandbox: views.every((row) => !/--no-sandbox|--disable-web-security|--remote-debugging/i.test(row.CommandLine ?? "")),
      tokensAreThere: secrets.length === 2, noTokenInALog: logs.length > 0 && secrets.every((secret) => logs.every((path) => !readFileSync(path, "utf8").includes(secret))),
      onlyThisUserMayReadTheData: rightsOfData.length === 1 + tokens.length && rightsOfData.every(({ rules }) => rules.length > 0 && othersIn(rules).length === 0),
    }, { windowMs: firstWindow.windowMs, startMs: ended.ms, start: events.filter((line) => /^start\./.test(line.event ?? "")).slice(-8), services: afterFirst, logs: logs.map((path) => basename(path)), rights: rightsOfData });

    // ---- 4. Closing the window ends nothing. The next start is quick.
    const closed = await closeWindow(pid);
    await system.sleep(2_000);
    const afterClose = services(), second = await openWindow();
    pid = second.pid;
    step("4 closing the window leaves the services alone, and the next start is quick", {
      closed, sameServices: same(afterFirst, afterClose), opensAgain: second.windowMs !== null && second.windowMs <= 15_000,
    }, { windowMs: second.windowMs, services: afterClose });

    // ---- 5. Something that runs in the terminal host, as an agent would.
    const project = answer(kairos(rt1, ["project", "create", "--name", "kwb-19-drill"]));
    const task = answer(kairos(rt1, ["task", "create", "--project", project.project_id ?? "none", "--title", "drill"]));
    const ping = win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "PING.EXE");
    const session = system.program(join(rt1, "node", "bin", "node.exe"), [join(rt1, "node_modules", "@kairos", "cli", "dist", "main.js"), "session", "create", "--task", task.task_id ?? "none", "--agent", "drill-agent", "--cwd", places.root, "--json", "--support", places.support, "--", ping, "-n", String(agentSeconds), "127.0.0.1"], drillEnv);
    const agentStarted = await until(agent, 15_000);
    step("5 a program runs in the terminal host", { projectMade: typeof project.project_id === "string", taskMade: typeof task.task_id === "string", sessionMade: session.code === 0, programRuns: agentStarted.found !== null }, { said: session.code === 0 ? "" : session.out.slice(0, 600) });
    const working = { ...services(), agent: agent()?.ProcessId ?? null };

    // ---- 6. Upgrade with the window open and the program running.
    const upgrade = setup(v2), upgraded = installed(v2);
    const afterUpgrade = { ...services(), agent: agent()?.ProcessId ?? null };
    step("6 the second version replaces the first, and what runs goes on", { exit0: upgrade.code === 0, ...upgraded.checks, windowIsClosed: running(app).length === 0, servicesAndProgramGoOn: same(working, afterUpgrade), dataIsKept: existsSync(join(places.support, "run", "install.id")) }, { ...upgraded.data, exit: upgrade.code, said: upgrade.out.slice(0, 300), before: working, after: afterUpgrade });

    // ---- 7. An older version over a newer one is refused.
    const older = setup(v1), still = installed(v2);
    step("7 an older version over a newer one is refused", { exit2: older.code === 2, ...still.checks }, { exit: older.code, said: older.out.slice(0, 300) });

    // ---- 8. The second version starts with the services that run already.
    const third = await openWindow();
    pid = third.pid;
    await system.sleep(5_000);
    step("8 the second version opens and uses the running services", { windowOpened: third.windowMs !== null, windowStays: running(app).length === 1, noCrashInTheLog: !lines(log).some((line) => line.event === "app.crash"), sameServices: same({ coordinator: working.coordinator, host: working.host }, services()) }, { windowMs: third.windowMs, programCopies: names(join(places.support, "runtime")) });

    // ---- 9. Uninstalling with a running program asks first: silently that means a refusal.
    const refused = uninstall([]), afterRefusal = installed(v2);
    step("9 the uninstaller refuses while a program runs, and changes nothing", { exit3: refused.code === 3, ...afterRefusal.checks, servicesAndProgramGoOn: same(working, { ...services(), agent: agent()?.ProcessId ?? null }) }, { exit: refused.code, said: refused.out.slice(0, 400) });

    // ---- 10. Uninstall, keep the data.
    const drained = uninstall(["/DRAIN"]);
    const gone = await until(() => !existsSync(places.program), 20_000);
    const left = services();
    step("10 uninstalling ends the program, removes everything of the app and keeps the data", {
      exit0: drained.code === 0, programFolderIsGone: gone.found === true, notInInstalledApps: system.registry(key) === null, webViewFolderIsGone: !existsSync(places.webview),
      programEnded: agent() === null, tasksAreGone: !left.coordinator.loaded && !left.host.loaded, servicesEnded: left.coordinator.pid === null && left.host.pid === null && inside(places.support).length === 0,
      tokensAreGone: ["ksp.token", "pty.token", "kairosd.env"].every((name) => !existsSync(join(places.support, "run", name))), programCopiesAreGone: names(join(places.support, "runtime")).length === 0,
      dataIsKept: existsSync(join(places.support, "run", "install.id")) && names(join(places.support, "data")).length > 0, reportIsThere: existsSync(join(places.support, "logs", "uninstall.log")),
    }, { exit: drained.code, said: drained.out.slice(-1_200), left: names(places.support), runtime: names(join(places.support, "runtime")) });

    // ---- 11. Install again over the kept data, then remove it all the way "Installed apps" does it.
    const again = setup(v2), fourth = await openWindow();
    pid = fourth.pid;
    const readyAgain = await until(() => lines(log).filter((line) => line.event === "start.end" && line.state === "ready").length >= 2, 600_000, 1_000);
    const projects = kairos(runtime(v2), ["project", "list"]);
    step("11 a new installation finds the kept data", { exit0: again.code === 0, windowOpened: fourth.windowMs !== null, startEndedReady: readyAgain.found === true, projectIsThere: projects.code === 0 && projects.out.includes("kwb-19-drill") }, { startMs: readyAgain.ms });
    const named = String(system.registry(key)?.UninstallString ?? "").replaceAll('"', "");
    // SECURITY: the registry's text is only compared. What is started is the known path (CWE-78).
    const known = join(places.program, "uninstall.exe"), right = win32.normalize(named).toLowerCase() === win32.normalize(known).toLowerCase();
    system.installer(known, ["/S", "/FORCE", "/PURGEDATA"], drillEnv); // It copies itself first and answers at once.
    const away = await until(() => !existsSync(places.program) && !existsSync(places.support) && system.registry(key) === null, 180_000, 1_000);
    const end = services();
    step("12 uninstalling with the data leaves nothing", { installedAppsNamesTheUninstaller: right, everythingIsGone: away.found === true, webViewFolderIsGone: !existsSync(places.webview), tasksAreGone: !end.coordinator.loaded && !end.host.loaded, nothingRuns: inside(places.root).length === 0 && inside(places.program).length === 0 }, { ms: away.ms, left: names(places.support) });
  } catch (error) {
    steps.push({ name: "stopped by an error", pass: false, failed: ["error"], data: { error: String(error?.message ?? error).slice(0, 600) } });
    say(`FAIL stopped by an error: ${error?.message ?? error}`);
  }
  return finish();

  /** Removes what this test made, then compares the rest of the PC. */
  function finish() {
    if (result.touched) result.cleanup = cleanUp();
    const after = system.surroundings(places);
    const changed = Object.keys(before).filter((part) => !same(before[part], after[part]));
    // The contents stay out of the result: they are names of the user's other programs and settings.
    step("13 the rest of the PC is as before", Object.fromEntries(Object.keys(before).map((part) => [part, !changed.includes(part)])));
    result.pass = steps.every((entry) => entry.pass);
    result.finishedAt = new Date(system.now()).toISOString();
    return redactor({ env, home: system.home, root: places.root, machine: system.machine, user: system.user })(result);
  }

  function cleanUp() {
    const done = [], attempt = (what, action) => { try { if (action() !== false) done.push(what); } catch (error) { done.push(`${what}: NOT DONE, ${String(error?.message ?? error).slice(0, 200)}`); } };
    if (existsSync(join(places.program, "uninstall.exe"))) attempt("ran the uninstaller again", () => { uninstall(["/FORCE", "/PURGEDATA"]); });
    for (const unit of ["coordinator", "host"]) attempt(`removed the task of ${unit}`, () => { const state = manager.status(unit, ctx); if (!state.loaded && state.pid === null) return false; manager.stop(unit, ctx); return true; });
    attempt("ended programs that were left", () => {
      const rest = [...inside(places.root), ...inside(places.program), agent()].filter((row) => row?.Started);
      if (!rest.length) return false;
      manager.endProcesses(rest.map((row) => ({ pid: row.ProcessId, started: row.Started })), ctx);
      return true;
    });
    // These folders did not exist before the test (step 0), and Node removes a link in them without following it.
    for (const [what, folder] of [["program folder", places.program], ["web view's folder", places.webview], ...(keep ? [] : [["scratch folder", places.root]])]) {
      attempt(`deleted the ${what}`, () => { if (!existsSync(folder)) return false; rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); return true; });
    }
    attempt("removed the entry in Installed apps", () => (system.registry(key) === null ? false : system.forget(key)));
    return done;
  }
}

/** Every place that the test uses. */
export function placesOf({ drill: name, root, env, nonce }) {
  const { product, identifier } = packageNames(name), local = env.LOCALAPPDATA;
  if (!local) throw new Error("LOCALAPPDATA is not set");
  return { root, support: join(root, "data"), program: join(local, "Programs", product), webview: join(local, identifier), prefix: `${identifier}.${nonce}` };
}

/** Windows itself. Every program is started from its own folder in System32, without a shell. */
export function windowsSystem({ env = process.env, home = homedir() } = {}) {
  const system32 = (name) => win32.join(env.SystemRoot ?? "C:\\Windows", "System32", name);
  const start = (file, args, options = {}) => {
    const made = spawnSync(file, args, { encoding: "utf8", timeout: 600_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env, ...options });
    return { code: made.error ? -1 : made.status, out: `${made.stdout ?? ""}${made.error ? made.error.message : ""}` };
  };
  // PowerShell 7 leaves a list of modules in the environment that Windows PowerShell 5.1 cannot load.
  const own = Object.fromEntries(Object.entries(env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
  // SECURITY: an error ends the script, so it never looks like an empty answer (NIST SI-17). The script is fixed text. Data goes through a variable as JSON, so it is never read as a command (CWE-78).
  const powershell = (script, data = null) => {
    const made = start(system32("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$data=$env:KAIROS_DRILL_DATA|ConvertFrom-Json;${script}`], { env: { ...own, KAIROS_DRILL_DATA: JSON.stringify(data) } });
    if (made.code !== 0) throw new Error("PowerShell gave no answer");
    return JSON.parse(made.out.trim() || "null");
  };
  const listing = (folder) => { try { return readdirSync(folder, { recursive: true }).map(String).sort(); } catch { return []; } };
  /** The values of a registry key as an object, or null when there is no such key. "v" stands before each name, because the default value has none. */
  const registry = (key) => powershell("$k=Get-Item -LiteralPath ('Registry::'+$data) -ErrorAction SilentlyContinue;$h=$null;if($k){$h=[ordered]@{};foreach($n in $k.GetValueNames()){$h['v'+$n]=[string]$k.GetValue($n)}};ConvertTo-Json -Compress $h", key.replace(/^HKCU/, "HKEY_CURRENT_USER"));
  return {
    env, home, machine: hostname(), user: userInfo().username, manager: schtasks, scheduler: undefined,
    nonce: () => randomBytes(4).toString("hex"),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    windows: () => release(),
    /** Whether this process has administrator rights (a high or higher integrity level). */
    elevated: () => { const made = start(system32("whoami.exe"), ["/groups", "/fo", "csv", "/nh"]); return made.code === 0 ? /S-1-16-(12288|16384)/.test(made.out) : null; },
    /** NSIS takes "/D=" and "_?=" only as the last words and without quotes, so the words go in as they stand. */
    installer: (file, words, environment) => start(file, words, { env: environment, windowsVerbatimArguments: true, argv0: `"${file}"` }),
    program: (file, args, environment) => start(file, args, { env: environment, timeout: 60_000 }),
    launch(file, environment) {
      const child = spawn(file, [], { env: environment, detached: true, stdio: "ignore" });
      child.on("error", () => {}); // The missing window says it.
      child.unref();
      return child.pid ?? null;
    },
    /** The title of the main window of a process, or null while it has none. */
    window: (pid) => (Number.isSafeInteger(pid) ? powershell("$p=Get-Process -Id ([int]$data) -ErrorAction SilentlyContinue; ConvertTo-Json -Compress $(if($p -and $p.MainWindowHandle -ne 0){[string]$p.MainWindowTitle+' '}else{$null})", pid) : null),
    close: (pid) => Number.isSafeInteger(pid) && powershell("$p=Get-Process -Id ([int]$data) -ErrorAction SilentlyContinue; ConvertTo-Json -Compress $(if($p){$p.CloseMainWindow()}else{$false})", pid),
    /** Who may do what with these files: the owner and the access rules, as ids and not as names. */
    rights: (paths) => [powershell("$sid=[Security.Principal.SecurityIdentifier];$all=foreach($p in @($data)){$a=Get-Acl -LiteralPath $p;[pscustomobject]@{path=$p;owner=$a.GetOwner($sid).Value;rules=@($a.GetAccessRules($true,$true,$sid)|ForEach-Object{[pscustomobject]@{sid=$_.IdentityReference.Value;type=[string]$_.AccessControlType;rights=[string]$_.FileSystemRights}})}};ConvertTo-Json -Compress -Depth 5 @($all)", paths.filter(existsSync))].flat().filter(Boolean),
    registry: (key) => { const found = registry(key); return found && Object.fromEntries(Object.entries(found).map(([name, value]) => [name.slice(1), value])); },
    forget: (key) => { const made = start(system32("reg.exe"), ["delete", key, "/f"]); if (made.code !== 0) throw new Error("reg.exe refused"); return true; },
    /** What must be the same before and after, without what this test makes itself. */
    surroundings(places) {
      const tasks = start(system32("schtasks.exe"), ["/Query", "/FO", "CSV", "/NH"]).out.split(/\r?\n/).map((line) => line.split('","')[0].replace(/^"/, "")).filter((name) => name && !name.includes(places.prefix));
      const local = env.LOCALAPPDATA, own = (name) => name !== basename(places.program) && name !== basename(places.webview);
      return {
        taskNames: [...new Set(tasks)].sort(),
        realServices: Object.values(LABELS).map((label) => { const shown = start(system32("schtasks.exe"), ["/Query", "/TN", label, "/XML"]); return shown.code === 0 ? shown.out : null; }),
        realInstallation: [registry(`${UNINSTALL_KEY}\\${IDENTITY.product}`), listing(join(local, "Programs", IDENTITY.product)).length],
        dataFolders: ["Kairos", IDENTITY.supportFolder].map((name) => names(join(local, name))),
        programs: names(join(local, "Programs")).filter(own),
        startMenuAndDesktop: [listing(join(env.APPDATA ?? join(home, "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu")), names(join(home, "Desktop"))],
        searchPath: registry("HKCU\\Environment")?.vPath ?? null,
        autostart: registry("HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"),
      };
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let options, releases;
  try {
    options = parse(process.argv.slice(2));
    releases = readReleases(options);
    if (process.platform !== "win32") throw new Error("the packages are fine, but this test runs on Windows only");
    if (options.root !== undefined && (!isAbsolute(options.root) || names(options.root).length > 0)) throw new Error("--root must be a full path to an empty or new folder");
  } catch (error) {
    console.error(`drill-windows: ${error.message}`);
    process.exit(2);
  }
  const system = windowsSystem(), root = options.root ?? (options.install ? mkdtempSync(join(tmpdir(), "kairos-drill-")) : join(tmpdir(), "kairos-drill-..."));
  console.error(planText({ names: packageNames(releases.drill), ...releases, places: placesOf({ drill: releases.drill, root, env: process.env, nonce: "" }) }));
  if (!options.install) console.error("\nNothing was changed. Add --install to do it, with the yes of the person whose PC this is.");
  else {
    const result = await drill({ releases, root, system, look: options.look, keep: options.keep, say: (line) => console.error(line) });
    writeFileSync(options.out, `${JSON.stringify(result, null, 2)}\n`);
    console.error(`drill-windows: ${result.pass ? "all passed" : "FAILED"}, see ${options.out}`);
    process.exitCode = result.pass ? 0 : 1;
  }
}
