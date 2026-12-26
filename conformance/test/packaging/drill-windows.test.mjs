// The package test for Windows (KWB-19), run against a PC that exists only in memory. A test that first runs on
// somebody's real PC must not have its first mistakes there, and it must notice each fault that it looks for.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { packageNames } from "../../../apps/desktop/scripts/package-windows.mjs";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";
import * as manager from "../../../scripts/service-manager/schtasks.mjs";
import { labelsFor } from "../../../scripts/service-units.mjs";
import { cleanDrill, cleanEnvironment, compareSurroundings, compareVersions, drill, othersIn, parse, planText, placesOf, readRelease, readReleases, readsOnly, redactor, windowsSystem } from "../../packaging/drill-windows.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const ME = "S-1-5-21-1-2-3-1001", SOMEBODY = "S-1-5-21-1-2-3-1002", MACHINE = "PC-OF-MIA", USER = "miamuster";
const TOKENS = { "ksp.token": "a1".repeat(32), "pty.token": "b2".repeat(32) };
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

/** A package folder as package-windows.mjs leaves it. The "installer" is a text that names its version. */
function packageFolder(base, version, { drillName = "a", change = {} } = {}) {
  const folder = join(base, `package-${version}-${drillName}`), names = packageNames(drillName), file = `${names.product}_${version}_x64-setup.exe`, text = `setup ${version}`;
  put(join(folder, file), text);
  put(join(folder, "build-record.json"), JSON.stringify({ ...names, version, runtimeVersion: `${version}+0123456789ab`, installer: { file, sha256: sha256(text) }, ...change }));
  return folder;
}

/**
 * The PC. `faults` names what goes wrong on it; every name is used in the test at the end.
 */
function fakePc(t, faults = new Set()) {
  const base = mkdtempSync(join(tmpdir(), "drill-windows-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "Users", USER), env = { LOCALAPPDATA: join(home, "AppData", "Local"), APPDATA: join(home, "AppData", "Roaming"), SystemRoot: "C:\\Windows" };
  mkdirSync(env.LOCALAPPDATA, { recursive: true });
  const root = join(base, "scratch"), names = packageNames("a"), program = join(env.LOCALAPPDATA, "Programs", names.product), webview = join(env.LOCALAPPDATA, names.identifier);
  const pc = { base, home, env, root, program, webview, processes: new Map(), tasks: new Map(), registry: new Map(), others: { autostart: "none" }, foreignTasks: ["\\Another program"], calls: [], clock: Date.UTC(2026, 11, 26), later: [], next: 100, projects: [], frozen: null };
  const support = join(root, "data"), { keys: [key, folderKey] } = placesOf({ drill: "a", root, env, nonce: "" });
  /** Time goes on, and what was to happen in that time happens: a copy of the services takes a while, and so does the uninstaller. */
  const wait = (ms) => {
    pc.clock += ms;
    for (const due of pc.later.filter(({ at }) => at <= pc.clock)) { pc.later.splice(pc.later.indexOf(due), 1); due.action(); }
  };
  const after = (ms, action) => pc.later.push({ at: pc.clock + ms, action });
  const on = (name) => faults.has(name);
  const start = (exe, args = []) => { pc.next += 1; pc.processes.set(pc.next, { ProcessId: pc.next, ParentProcessId: 4, Name: basename(exe.replaceAll("\\", "/")), ExecutablePath: exe, CommandLine: [exe, ...args].map(manager.quoteArgument).join(" "), Started: String(pc.next) }); return pc.next; };
  const find = (wanted) => [...pc.processes.values()].filter(wanted);
  const agent = () => find((row) => row.Name === "PING.EXE")[0];
  const endAll = (wanted) => { for (const row of find(wanted)) pc.processes.delete(row.ProcessId); };
  const closeApp = () => endAll((row) => row.Name === `${IDENTITY.binary}.exe` || row.Name === "msedgewebview2.exe");
  const log = (line) => { const path = join(support, "logs", "desktop.log"); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `${JSON.stringify(line)}\n`, { flag: "a" }); };

  function payload(folder, version) {
    const files = { "node/bin/node.exe": "node", "bin/kairos-services.js": "services", "kairosd/main.js": `kairosd ${version}` };
    for (const [path, text] of Object.entries(files)) put(join(folder, path), text);
    put(join(folder, "manifest.json"), JSON.stringify({ version: `${version}+0123456789ab`, files: Object.entries(files).map(([path, text]) => ({ path, sha256: sha256(text), bytes: text.length, mode: "100644" })) }));
  }
  function install(version, words, environment) {
    if (on("blocks every installer")) return { code: -1, out: "" };
    if (!environment.KAIROS_SUPPORT || !environment.KAIROS_SERVICE_LABEL_PREFIX) return { code: on("runs without its variables") ? 0 : 2, out: "This is a drill package." };
    if (words.some((word) => word.startsWith("/D=") && word.includes(support))) return { code: 2, out: "This folder holds your data." };
    const there = pc.registry.get(key)?.DisplayVersion;
    if (there && compareVersions(version, there) < 0 && !on("goes back to an older version")) return { code: 2, out: `A newer version is installed: ${there}` };
    closeApp();
    if (there && on("an upgrade ends the services")) endAll((row) => row.Name === "kairos-pty.exe");
    // Before the renaming below: Windows refuses that while a file is open, and this fault has to happen there, too.
    if (there === version && on("breaks the program when a file is in use")) { rmSync(join(program, "uninstall.exe")); return { code: 2, out: "A file is in use." }; }
    if (there && !on("an upgrade leaves old files")) {
      // As in installer.nsi. A folder with an open file in it cannot be renamed, and then nothing is changed. Or it can
      // (Linux and Wine), and what cannot be deleted stays until later.
      const aside = join(program, "daemon.replaced-by-setup"), remove = () => { try { rmSync(aside, { recursive: true, force: true }); } catch { /* it stays */ } };
      remove();
      try { renameSync(join(program, "daemon"), aside); } catch { return { code: 2, out: "Files of the installed version are in use." }; }
      remove();
    }
    if (there && on("an upgrade leaves old files")) put(join(program, "daemon", "old.js"), "old");
    payload(join(program, "daemon"), version);
    for (const name of ["LICENSE.txt", "SOURCE.txt", "THIRD-PARTY-NOTICES.txt"]) put(join(program, "licenses", name), name);
    put(join(program, `${IDENTITY.binary}.exe`), "app");
    put(join(program, "uninstall.exe"), "uninstall");
    pc.registry.set(key, { DisplayName: names.product, DisplayVersion: version, UninstallString: `"${join(program, "uninstall.exe")}"` }).set(folderKey, { "": program, ...(on("never finishes the installation") ? { State: "copying" } : {}) });
    if (there && on("leaves an old part")) put(join(program, `${IDENTITY.binary}.exe.replaced-by-setup`), "app");
    if (on("adds an autostart entry")) pc.others.autostart = "app";
    return { code: 0, out: "" };
  }
  function uninstall(words) {
    if (on("the uninstaller does nothing")) return { code: 1, out: "Another program uses a file." };
    closeApp();
    if (agent() && !words.includes("/DRAIN") && !words.includes("/FORCE")) {
      if (!on("ends agents without asking")) return { code: 3, out: "Agents are running." };
    }
    endAll((row) => row.Name === "PING.EXE" || row.Name === "node.exe" || row.Name === "kairos-pty.exe");
    if (!on("leaves a task")) pc.tasks.clear();
    for (const name of [...Object.keys(TOKENS), "kairosd.env"]) if (!(on("leaves a token") && name === "pty.token")) rmSync(join(support, "run", name), { force: true });
    rmSync(join(support, "runtime"), { recursive: true, force: true });
    if (existsSync(support)) put(join(support, "logs", "uninstall.log"), "done");
    if (words.includes("/PURGEDATA") || on("deletes the data unasked")) rmSync(support, { recursive: true, force: true });
    rmSync(program, { recursive: true, force: true });
    pc.registry.delete(key);
    if (!on("leaves a registry key")) pc.registry.delete(folderKey);
    // As in installer.nsi: this folder goes last. Without "_?=" the uninstaller works in a copy of itself, and nobody waits for that.
    const last = () => { if (!on("leaves the web view's folder")) rmSync(webview, { recursive: true, force: true }); };
    if (words.some((word) => word.startsWith("_?="))) last(); else after(3_000, last);
    return { code: 0, out: "" };
  }
  /** The end of the first start: the services are copied, the keys are made, and both services run. */
  function firstStart(environment) {
    if (find((row) => row.Name === `${IDENTITY.binary}.exe`).length === 0) return; // The window was closed before that.
    const version = JSON.parse(readFileSync(join(program, "daemon", "manifest.json"), "utf8")).version, rt = join(support, "runtime", version), prefix = environment.KAIROS_SERVICE_LABEL_PREFIX;
    if (on("does not start")) return log({ event: "start.end", state: "failed", reason: "no" });
    if (!on("copies nothing")) cpSync(join(program, "daemon"), rt, { recursive: true });
    for (const [name, text] of Object.entries(TOKENS)) put(join(support, "run", name), text);
    put(join(support, "run", "kairosd.env"), "x");
    put(join(support, "run", "install.id"), "0".repeat(32));
    put(join(support, "data", "kairos.db"), "x");
    if (on("writes a token into a log")) put(join(support, "logs", "kairosd.log"), `{"token":"${TOKENS["ksp.token"]}"}\n`);
    const labels = labelsFor(prefix), named = on("the tasks start another copy") ? join(support, "runtime", "0.0.0") : rt;
    for (const label of [labels.coordinator, labels.host]) pc.tasks.set(label, `<Task><Exec><Arguments>"--headless" "${join(named, "node", "bin", "node.exe")}" "${join(named, "kairosd", "main.js")}" "--support" "${support}"</Arguments></Exec></Task>`);
    start(join(rt, "node", "bin", "node.exe"), [join(rt, "kairosd", "main.js"), "--support", support]);
    start(join(rt, "kairos-pty", "kairos-pty.exe"), ["--token-file", join(support, "run", "pty.token")]);
    log({ event: "start.end", state: "ready" });
  }

  pc.system = {
    env, home, machine: MACHINE, user: USER, pid: 7, manager,
    scheduler: {
      schtasks: ([command, , name]) => {
        if (command === "/Query") return { code: pc.tasks.has(name) ? 0 : 1, out: pc.tasks.get(name) ?? "" };
        if (command === "/Delete") pc.tasks.delete(name);
        return { code: 0, out: "" };
      },
      processes: () => ({ code: 0, out: JSON.stringify([...pc.processes.values()]) }),
      allProcesses: () => ({ code: 0, out: JSON.stringify([...pc.processes.values()]) }),
      kill: (pid) => { pc.processes.delete(pid); return { code: 0, out: "" }; },
      endProcesses: (rows) => { for (const { pid } of rows) pc.processes.delete(pid); return { code: 0, out: "" }; },
      now: () => (pc.clock += 500),
      pause: wait,
    },
    nonce: () => "0a1b2c3d",
    now: () => pc.clock,
    sleep: (ms) => { wait(ms); return pc.frozen?.() ? new Promise(() => {}) : Promise.resolve(); }, // Frozen: the PC went off, and nothing comes after this.
    windows: () => "10.0.26300",
    elevated: () => on("has administrator rights"),
    usualFolder: () => !on("has a moved user folder"),
    installer(file, words, environment) {
      pc.calls.push([basename(file), ...words]);
      const text = readFileSync(file, "utf8");
      return text === "uninstall" ? uninstall(words) : install(text.replace("setup ", ""), words, environment);
    },
    program(file, args) {
      assert.ok(existsSync(file), `${file} is started and not there`);
      const words = args.slice(1), answer = (body) => ({ code: 0, out: JSON.stringify({ response: { body } }) });
      if (words[0] === "project" && words[1] === "create") { pc.projects.push(words[3]); return answer({ project_id: "p1" }); }
      if (words[0] === "project") return { code: 0, out: JSON.stringify(pc.projects) };
      if (words[0] === "task") return answer({ task_id: "t1" });
      start(words[words.indexOf("--") + 1], words.slice(words.indexOf("--") + 2));
      return answer({});
    },
    launch(file, environment) {
      assert.ok(existsSync(file), `${file} is started and not there`);
      const pid = start(file);
      start("C:\\Program Files (x86)\\EdgeWebView\\msedgewebview2.exe", [`--user-data-dir=${webview}\\EBWebView`, ...(on("takes the web view's sandbox away") ? ["--no-sandbox"] : [])]);
      put(join(webview, "EBWebView", "x"), "x");
      // The app writes "start.end" at every start, also when the services run already (start_and_log in daemon.rs).
      if (find((row) => row.Name === "kairos-pty.exe").length) log({ event: "start.end", state: "ready", started_by: "already-running" });
      else { log({ t: "x", event: "start.begin" }); after(20_000, () => firstStart(environment)); }
      return pid;
    },
    window(pid, file) {
      if (pc.processes.get(pid)?.ExecutablePath !== file || on("shows no window")) return null;
      return on("shows an error box") ? "Problem" : IDENTITY.product;
    },
    close: (pid, file) => { if (pc.processes.get(pid)?.ExecutablePath === file) closeApp(); if (on("closing ends a service")) endAll((row) => row.Name === "node.exe"); },
    rights: (paths) => paths.filter((path) => existsSync(path)).map((path) => ({ path, me: ME, owner: on("somebody else owns the program") ? SOMEBODY : ME, rules: [{ sid: ME, type: "Allow", rights: "FullControl" }, { sid: "S-1-5-18", type: "Allow", rights: "FullControl" }, ...(on("another account may change the program") && path.includes("Programs") ? [{ sid: SOMEBODY, type: "Allow", rights: "Modify, Synchronize" }] : []), ...(on("everybody may read the keys") ? [{ sid: "S-1-5-32-545", type: "Allow", rights: "ReadAndExecute, Synchronize" }] : []), ...(on("everybody may change the program") && path.includes("Programs") ? [{ sid: "S-1-5-11", type: "Allow", rights: "Modify" }] : [])] })),
    registry: (name) => pc.registry.get(name) ?? null,
    forget: (name) => { if (on("the registry refuses")) throw new Error("reg.exe refused"); return pc.registry.delete(name); },
    surroundings: () => ({ ...pc.others, tasks: [...pc.foreignTasks, ...[...pc.tasks.keys()].map((name) => `\\${name}`)] }),
  };
  return pc;
}

const releasesOn = (pc) => readReleases({ v1: packageFolder(pc.base, "0.0.1-drill.1"), v2: packageFolder(pc.base, "0.0.1-drill.2") });

async function runOn(t, faults = [], { prepare = () => {}, ...options } = {}) {
  const pc = fakePc(t, new Set(faults)), said = [];
  const more = prepare(pc) ?? {};
  const result = await drill({ releases: releasesOn(pc), root: pc.root, system: pc.system, say: (line) => said.push(line), ...options, ...more });
  return { pc, said, result, failed: result.steps.flatMap((step) => step.failed) };
}

/** Nothing of the test is on the PC any more. */
function assertClean(pc, why = "") {
  for (const folder of [pc.program, pc.webview, pc.root]) assert.equal(existsSync(folder), false, `${why}: ${folder} is left`);
  assert.deepEqual([[...pc.processes.values()].map((row) => row.Name), [...pc.tasks.keys()], [...pc.registry.keys()]], [[], [], []], `${why}: something is left`);
}

test("a PC on which everything works passes every step, and nothing is left on it", async (t) => {
  const { pc, result, failed } = await runOn(t);
  assert.deepEqual(failed, []);
  assert.equal(result.pass, true);
  assert.deepEqual(result.steps.map((step) => Number.parseInt(step.name, 10)), Array.from({ length: 15 }, (_, i) => i));
  assertClean(pc);
});

test("the result file names no token, no folder of this PC and no user", async (t) => {
  const { result, pc } = await runOn(t, ["writes a token into a log"]);
  const text = JSON.stringify(result);
  for (const secret of [...Object.values(TOKENS), pc.home, pc.root, USER, MACHINE, ME]) assert.equal(text.includes(secret), false, secret);
  assert.match(text, /<scratch>/);
  assert.match(text, /%LOCALAPPDATA%/);
});

test("every fault that the test looks for is noticed, and is cleaned up after", async (t) => {
  const expected = {
    "runs without its variables": "withoutVariablesExit2",
    "everybody may change the program": "onlyThisUserMayChangeIt",
    "another account may change the program": "onlyThisUserMayChangeIt",
    "somebody else owns the program": "onlyThisUserMayChangeIt",
    "everybody may read the keys": "onlyThisUserMayReadTheData",
    "shows no window": "windowOpened",
    "shows an error box": "windowOpened",
    "does not start": "startEndedReady",
    "copies nothing": "copiedVersionOne",
    "the tasks start another copy": "tasksStartTheCopy",
    "writes a token into a log": "noKeyInALog",
    "takes the web view's sandbox away": "webViewKeepsItsSandbox",
    "closing ends a service": "sameServices",
    "an upgrade ends the services": "servicesAndProgramGoOn",
    "an upgrade leaves old files": "filesAreTheCheckedOnes",
    "never finishes the installation": "installationIsFinished",
    "goes back to an older version": "exit2",
    "breaks the program when a file is in use": "programIsStillWhole",
    "ends agents without asking": "exit3",
    "deletes the data unasked": "dataIsKept",
    "leaves a token": "keysAreGone",
    "leaves a registry key": "registryIsFree",
    "the uninstaller does nothing": "programFolderIsGone",
    "leaves a task": "tasksAreGone",
    "leaves the web view's folder": "webViewFolderIsGone",
    "adds an autostart entry": "autostart",
  };
  for (const [fault, check] of Object.entries(expected)) {
    const { failed, result, pc } = await runOn(t, [fault]);
    assert.ok(failed.includes(check), `${fault}: ${failed.join(", ") || "not noticed"}`);
    assert.equal(result.pass, false, fault);
    assertClean(pc, fault);
  }
});

test("an old part that an update could not delete yet is written down and is no failure", async (t) => {
  const { pc, result, failed } = await runOn(t, ["leaves an old part"]);
  assert.deepEqual(failed, []);
  assert.match(JSON.stringify(result.steps[6].data.files), /replaced-by-setup/);
  assertClean(pc);
});

test("a clean-up that does not work is a failure of the test, and --clean finishes it later", async (t) => {
  const { pc, result, failed } = await runOn(t, ["leaves a registry key", "the registry refuses"]);
  assert.ok(result.steps.find((step) => step.name.startsWith("13")).failed.includes("registry"), failed.join(", "));
  assert.match(result.cleanup.join("\n"), /registry key: NOT DONE, reg\.exe refused/);
  assert.deepEqual(readdirSync(pc.root), ["kairos-drill.json"]);
  assert.deepEqual(cleanDrill({ root: pc.root, system: pc.system }).left, ["registry"]);
  pc.system.forget = (name) => pc.registry.delete(name);
  assert.deepEqual(cleanDrill({ root: pc.root, system: pc.system }).left, []);
  assertClean(pc);
});

test("Ctrl+C ends the test after the running step, and everything is removed", async (t) => {
  for (const calls of [1, 3, 5]) {
    const { pc, result } = await runOn(t, [], { prepare: (one) => ({ stopped: () => one.calls.length >= calls }) });
    assert.match(JSON.stringify(result.steps), /stopped with Ctrl\+C/);
    assert.equal(result.pass, false);
    assertClean(pc, `after ${calls} installers`);
  }
});

test("a test that was cut off is found at the next start, and --clean removes it", async (t) => {
  const pc = fakePc(t), releases = releasesOn(pc);
  await new Promise((cut) => {
    pc.frozen = () => { if (pc.processes.size && [...pc.processes.values()].some((row) => row.Name === "PING.EXE")) cut(); else return false; return true; };
    void drill({ releases, root: pc.root, system: pc.system });
  });
  pc.frozen = null;
  assert.equal(pc.tasks.size, 2);

  // A second test makes no change, and leaves no scratch folder of its own behind.
  const started = pc.calls.length, second = join(pc.base, "scratch-2");
  const next = await drill({ releases, root: second, system: { ...pc.system, nonce: () => "11111111" } });
  assert.deepEqual(next.steps[0].failed, ["programFolderIsFree", "webViewFolderIsFree", "registryIsFree", "noTaskOfAnEarlierTest"]);
  assert.deepEqual([pc.calls.length, existsSync(second), pc.tasks.size], [started, false, 2]);

  assert.throws(() => cleanDrill({ root: pc.root, system: { ...pc.system, elevated: () => true } }), /administrator/);
  const { done, left } = cleanDrill({ root: pc.root, system: pc.system });
  assert.deepEqual(left, [], done.join(", "));
  assertClean(pc);
});

test("--clean does not touch a test that still runs, a damaged mark, or a file of somebody else", (t) => {
  const pc = fakePc(t), mark = join(pc.root, "kairos-drill.json"), good = { drill: "a", nonce: "0a1b2c3d", pid: 5 };
  put(join(pc.program, "x"), "x");
  assert.throws(() => cleanDrill({ root: pc.root, system: pc.system }), /no mark/);
  // SECURITY: the names in the mark become folders that are deleted.
  for (const bad of ["{", "null", JSON.stringify({ ...good, drill: "../../x" }), JSON.stringify({ ...good, drill: undefined }), JSON.stringify({ ...good, drill: ["a"] }), JSON.stringify({ ...good, nonce: "..\\x" }), JSON.stringify({ drill: "a" })]) {
    put(mark, bad);
    assert.throws(() => cleanDrill({ root: pc.root, system: pc.system }), /mark|name/, bad);
  }
  put(mark, JSON.stringify(good));
  pc.processes.set(5, { ProcessId: 5, Name: "node.exe", ExecutablePath: "C:\\node.exe", CommandLine: "node conformance/packaging/drill-windows.mjs --install", Started: "5" });
  assert.throws(() => cleanDrill({ root: pc.root, system: pc.system }), /still runs/);
  assert.equal(existsSync(join(pc.program, "x")), true);

  // The id belongs to another program by now, and somebody put a file of his own into the scratch folder.
  pc.processes.get(5).CommandLine = "node something-else.mjs";
  put(join(pc.root, "mine.txt"), "not of this test");
  put(join(pc.root, "data", "run", "install.id"), "x");
  assert.deepEqual(cleanDrill({ root: pc.root, system: pc.system }).left, ["scratchFolder"]);
  assert.deepEqual([readdirSync(pc.root).sort(), existsSync(pc.program), pc.processes.size], [["kairos-drill.json", "mine.txt"], false, 1]);
});

test("with administrator rights, or with something in the way, nothing is started and nothing is deleted", async (t) => {
  const admin = await runOn(t, ["has administrator rights"]);
  assert.deepEqual(admin.failed, ["noAdministratorRights"]);
  assert.deepEqual(admin.pc.calls, []);
  assert.equal(existsSync(admin.pc.root), false, "the scratch folder is left");
  assert.deepEqual((await runOn(t, ["has a moved user folder"])).failed, ["userFolderIsTheUsualOne"]);

  const pc = fakePc(t);
  put(join(pc.program, "mine.txt"), "not of this test");
  const result = await drill({ releases: releasesOn(pc), root: pc.root, system: pc.system });
  assert.deepEqual(result.steps[0].failed, ["programFolderIsFree"]);
  assert.deepEqual([pc.calls, result.cleanup], [[], undefined]);
  assert.deepEqual(readdirSync(pc.program), ["mine.txt"]);
});

test("--keep leaves the logs and nothing else, after a failure and after a success", async (t) => {
  for (const [faults, logs] of [[["does not start"], ["desktop.log"]], [[], ["desktop.log", "uninstall.log"]]]) {
    const { pc, result } = await runOn(t, faults, { keep: true });
    assert.deepEqual(readdirSync(pc.root, { recursive: true }).sort(), ["logs", ...logs.map((name) => join("logs", name))]);
    assert.ok(readFileSync(join(pc.root, "logs", "desktop.log"), "utf8").includes("start.end"));
    assert.deepEqual([existsSync(pc.program), existsSync(pc.webview), pc.processes.size, result.pass], [false, false, 0, faults.length === 0]);
  }
});

test("a scratch folder that was there before is emptied and stays", async (t) => {
  const { pc, result } = await runOn(t, [], { made: false, prepare: (one) => { mkdirSync(one.root); } });
  assert.equal(result.pass, true);
  assert.deepEqual(readdirSync(pc.root), []);
});

test("when nothing can be installed, the rest is not tried", async (t) => {
  const { pc, result } = await runOn(t, ["blocks every installer"]);
  assert.match(result.stopped, /not installed/);
  assert.deepEqual(result.steps.map((step) => Number.parseInt(step.name, 10)), [0, 1, 2, 13, 14]);
  assertClean(pc);
});

test("tasks of other programs may come and go meanwhile, tasks of Kairos may not", () => {
  // The original program's task. Joined here, because fork-identity.test.mjs refuses its name in any file that runs.
  const original = ["\\io.github", "haelyra.kairos.kairosd"].join(".");
  const before = { tasks: ["\\A", original], autostart: { x: 1 } };
  assert.deepEqual(compareSurroundings(before, { ...before, tasks: ["\\B", "\\C", original] }), { checks: { tasks: true, autostart: true }, otherTasks: { added: 2, gone: 1 } });
  assert.equal(compareSurroundings(before, { ...before, tasks: ["\\A"] }).checks.tasks, false);
  assert.equal(compareSurroundings(before, { ...before, tasks: [...before.tasks, "\\x.kairos-fork.drill-a.0a1b2c3d.kairosd"] }).checks.tasks, false);
  assert.equal(compareSurroundings(before, { ...before, autostart: { x: 2 } }).checks.autostart, false);
  // SECURITY: "could not be read" twice is not "the same".
  for (const [one, two] of [[null, null], [before, null], [{ ...before, tasks: null }, { ...before, tasks: null }], [{ ...before, autostart: null }, { ...before, autostart: null }]]) assert.ok(Object.values(compareSurroundings(one, two).checks).includes(false));
});

test("only two packages of the same drill are taken, and only the files that were checked", (t) => {
  const base = mkdtempSync(join(tmpdir(), "drill-packages-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const one = packageFolder(base, "0.0.1-drill.1"), two = packageFolder(base, "0.0.1-drill.2");
  assert.equal(readReleases({ v1: one, v2: two }).drill, "a");
  const refused = (v1, v2, reason) => assert.throws(() => readReleases({ v1, v2 }), reason);
  // SECURITY: a package with the real names is never started.
  refused(packageFolder(base, "0.1.0", { change: { product: IDENTITY.product, identifier: IDENTITY.identifier } }), two, /not a drill package/);
  refused(packageFolder(base, "0.1.1", { change: { product: IDENTITY.product } }), two, /names are not those/);
  refused(one, packageFolder(base, "0.0.1-drill.3", { drillName: "b" }), /different drill names/);
  refused(two, one, /newer/);
  refused(one, one, /newer/);
  refused(one, packageFolder(base, "0.0.1-drill.4", { change: { notForUse: "x" } }), /for checks only/);
  refused(one, packageFolder(base, "0.0.1-drill.5", { change: { installer: { file: "../x_x64-setup.exe", sha256: "" } } }), /is not there/);
  const changed = packageFolder(base, "0.0.1-drill.6"), record = JSON.parse(readFileSync(join(changed, "build-record.json"), "utf8"));
  writeFileSync(join(changed, record.installer.file), "something else");
  refused(one, changed, /SHA-256/);
  assert.deepEqual(readRelease(join(base, "nothing")).problems, ["it has no readable build-record.json"]);
  put(join(base, "empty", "build-record.json"), "null");
  assert.deepEqual(readRelease(join(base, "empty")).problems, ["it has no readable build-record.json"]);
  // SECURITY: the version names a folder in which a program is started, and "x" is neither newer nor older than anything.
  for (const change of [{ runtimeVersion: "../../x" }, { runtimeVersion: "1\\..\\x" }, { version: "x" }, { version: undefined }]) refused(one, packageFolder(base, "0.0.1-drill.7", { change }), /names no version/);
});

test("the command line, the versions, and what a person is asked to agree to", () => {
  assert.deepEqual(parse(["--v1", "a", "--v2", "b", "--out", "c"]), { v1: "a", v2: "b", out: "c", keep: false, install: false, look: 0 });
  assert.equal(parse(["--v1", "a", "--v2", "b", "--out", "c", "--look", "30", "--install"]).look, 30);
  for (const bad of [[], ["--v1", "a"], ["--v1", "--v2", "b"], ["--v1", "a", "--v2", "b", "--out", "c", "--look", "x"], ["--v1", "a", "--v2", "b", "--out", "c", "--force"], ["--clean", "--install"], ["--clean", "--v1", "a"]]) assert.throws(() => parse(bad), /usage/);
  assert.equal(parse(["--clean"]).clean, true);
  assert.equal(parse(["--clean", "--root", "r"]).root, "r");
  const order = ["0.0.1-dev.2", "0.0.1-dev.10", "0.0.1-dev.10.1", "0.0.1-drill", "0.0.1", "0.0.2-1", "0.0.2-a", "0.10.0"];
  for (let a = 0; a < order.length; a += 1) for (let b = 0; b < order.length; b += 1) assert.equal(Math.sign(compareVersions(order[a], order[b])), Math.sign(a - b), `${order[a]} and ${order[b]}`);
  const release = (version) => ({ record: { version } });
  const text = planText({ names: packageNames("a"), v1: release("1"), v2: release("2"), places: placesOf({ drill: "a", root: "R", env: { LOCALAPPDATA: "L" }, nonce: "n" }) });
  assert.match(text, /installs, starts, upgrades and removes "Kairos Fork Drill a" on this PC/);
  assert.match(text, /removed again, also when something fails/);
  assert.match(text, /asks their makers with your sign-in/); // The app does that, so the person must know it before the yes.
  assert.match(text, /--clean/);
});

test("the program says what is wrong and changes nothing, also when it is started through a linked folder", (t) => {
  const base = mkdtempSync(join(tmpdir(), "drill-windows-")), script = fileURLToPath(new URL("../../packaging/drill-windows.mjs", import.meta.url));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const link = join(base, "link"), out = join(base, "result.json");
  symlinkSync(join(dirname(script), "..", ".."), link, "junction"); // On Windows this kind needs no special rights.
  const start = (...args) => { const made = spawnSync(process.execPath, [join(link, "conformance", "packaging", "drill-windows.mjs"), ...args], { encoding: "utf8" }); return [made.status, made.stderr]; };
  assert.match(start().join(" "), /^2 drill-windows: .*usage/s);
  assert.match(start("--v1", join(base, "a"), "--v2", join(base, "b"), "--out", out, "--install").join(" "), /^2 drill-windows: .*build-record/s);
  assert.deepEqual(readdirSync(base), ["link"]);
});

test("rights of other people, and names that must not get into the result", () => {
  const rule = (sid, rights, type = "Allow") => ({ sid, rights, type });
  assert.deepEqual(othersIn([rule(ME, "FullControl"), rule("S-1-5-18", "FullControl"), rule("S-1-1-0", "Read", "Deny")], [ME, "S-1-5-18"]), []);
  assert.equal(othersIn([rule(ME, "FullControl"), rule("S-1-1-0", "Read"), rule(SOMEBODY, "Modify")], [ME]).length, 2);
  for (const rights of ["ReadAndExecute, Synchronize", "Read", "-1610612736"]) assert.equal(readsOnly(rights), true, rights);
  for (const rights of ["Modify, Synchronize", "FullControl", "Write", "AppendData", "268435456", "ReadAndExecute, Delete", ""]) assert.equal(readsOnly(rights), false, rights);
  const clean = redactor({ env: { LOCALAPPDATA: "C:\\Users\\mia\\AppData\\Local", APPDATA: "C:\\Users\\mia\\AppData\\Roaming" }, home: "C:\\Users\\mia", root: "D:\\t\\x", machine: "MIAPC", user: "mia" });
  assert.deepEqual(clean({ a: "c:/users/MIA/appdata/local/y C:\\Users\\mia\\z", b: ["D:\\t\\x\\data", "on MIAPC by Mia, not Miami"], c: 5, d: "f".repeat(70) }), { a: "%LOCALAPPDATA%/y %USERPROFILE%\\z", b: ["<scratch>\\data", "on <pc> by <user>, not Miami"], c: 5, d: "[hidden]" });
  // A short name, and an "ö" that did not survive the way from the installer.
  assert.equal(clean("C:\\Users\\MIAMUS~1\\x c:/Users/J\ufffdrg/y D:\\\\Users\\\\Jo Do\\\\z"), "<user folder>\\x <user folder>/y <user folder>\\\\z");
  assert.equal(clean(`${ME}, S-1-12-1-11-22-33-44, S-1-5-18`), "<account>, <account>, S-1-5-18");
});

test("nothing of the environment leads the test to a real installation", () => {
  const env = cleanEnvironment({ Path: "p", SYSTEMROOT: "D:\\Windows", LocalAppData: "L", KAIROS_KSP_SOCKET: "real", kairos_support: "real", WebView2_User_Data_Folder: "real", NODE_OPTIONS: "--require x", Kairosity: "stays" });
  assert.deepEqual(env, { Path: "p", Kairosity: "stays", SystemRoot: "D:\\Windows", LOCALAPPDATA: "L" });
});

/** The way to Windows with a stand-in for its programs. `answer` gets the program's name, the words and the data for PowerShell. */
function wired(answer, env = {}) {
  const calls = [];
  const run = (file, args, options) => {
    calls.push({ file, args, options });
    const data = options.env.KAIROS_DRILL_DATA;
    return { status: 0, stdout: "", ...answer(win32.basename(file), args.join(" "), data === undefined ? undefined : JSON.parse(data).value) };
  };
  return { calls, system: windowsSystem({ home: "C:\\Users\\mia", env: { SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\mia\\AppData\\Local", ...env }, run }) };
}

test("how Windows is asked: full paths, fixed scripts, and an error is no empty answer", () => {
  const { calls, system } = wired(() => ({ stdout: "null" }), { PSModulePath: "of PowerShell 7", KAIROS_SUPPORT: "real" });
  const evil = "C:\\x\\'; Remove-Item C:\\ '$(1)";
  system.window(5, evil);
  system.close(5, evil);
  system.registry(`HKCU\\Software\\${evil}`);
  for (const { file, args, options } of calls) {
    assert.equal(file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    // SECURITY: the data is not in the script (CWE-78), and a window is only taken from the right program (CWE-367).
    assert.equal(args.join(" ").includes("Remove-Item"), false);
    assert.equal(args.at(-1).includes('"'), false); // Quotes in quotes do not survive the way to a Windows program in every case.
    assert.equal(options.env.KAIROS_DRILL_DATA.includes("Remove-Item"), true);
    assert.deepEqual([options.env.PSModulePath, options.env.KAIROS_SUPPORT, options.shell], [undefined, undefined, undefined]);
  }
  for (const { args } of calls.slice(0, 2)) assert.match(args.at(-1), /\$p\.Path -ne \$data\.file/);
  assert.equal(system.close(null, evil), false);

  const broken = wired(() => ({ status: 1, stdout: "" })).system;
  assert.throws(() => broken.registry("HKCU\\Software\\x"), /no answer/);
  assert.equal(broken.elevated(), null);
  const parts = broken.surroundings();
  for (const part of ["tasks", "realProgram", "realInstallation", "shortcuts", "searchPath", "autostart", "registryNames"]) assert.equal(parts[part], null, part);

  // The installer's own words: "/D=" and "_?=" must arrive without quotes, and the program's path with them.
  const { calls: started, system: starter } = wired(() => ({}));
  starter.installer("C:\\a b\\setup.exe", ["/S", "/D=C:\\c d"], {});
  assert.deepEqual([started[0].args, started[0].options.windowsVerbatimArguments, started[0].options.argv0], [["/S", "/D=C:\\c d"], true, '"C:\\a b\\setup.exe"']);
});

test("what is compared around the test: tasks also next to a damaged one, the search path in any spelling", () => {
  const { system } = wired((file, words) => {
    if (file === "schtasks.exe") return words.includes("/XML") ? { status: 1 } : { status: 1, stdout: '"\\B","N/A","Ready"\r\n"\\A","1/1/2027","Bereit"\r\n"\\A","2/1/2027","Bereit"\r\n' };
    return { stdout: words.includes("GetValueNames") ? '{"vPATH":"C:\\\\bin","vTEMP":"t"}' : words.includes("GetSubKeyNames") ? JSON.stringify(["HKEY_CURRENT_USER\\Software\\Adobe", "HKEY_CURRENT_USER\\Software\\Classes\\kairos", `HKEY_CURRENT_USER\\Software\\${IDENTITY.publisher}`]) : "null" };
  });
  const parts = system.surroundings();
  assert.deepEqual(parts.tasks, ["\\A", "\\B"]);
  assert.deepEqual(parts.searchPath, ["C:\\bin"]);
  assert.deepEqual(parts.registryNames, ["HKEY_CURRENT_USER\\Software\\Classes\\kairos", `HKEY_CURRENT_USER\\Software\\${IDENTITY.publisher}`]);
});

test("only a registry key of a drill can be deleted", () => {
  const { calls, system } = wired(() => ({ stdout: "" })), { keys } = placesOf({ drill: "a", root: "R", env: { LOCALAPPDATA: "L" }, nonce: "" });
  // SECURITY: the entries of a real installation, and everything above them (CWE-73).
  for (const key of [keys[0].replace(" Drill a", ""), keys[1].replace(" Drill a", ""), dirname(keys[1].replaceAll("\\", "/")).replaceAll("/", "\\"), "HKLM\\Software\\X Drill a", "HKCU\\Software"]) assert.throws(() => system.forget(key), /not a key of a drill/, key);
  assert.equal(calls.length, 0);
  for (const key of keys) assert.equal(system.forget(key), true);
  assert.deepEqual(calls.filter(({ file }) => file.endsWith("reg.exe")).map(({ args }) => args), keys.map((key) => ["delete", key, "/f"]));
});

// Only reads, so it can run on any Windows PC, and it finds out before the real test whether Windows answers as expected.
test("the real Windows answers every question of the test", { skip: process.platform !== "win32" && "it asks PowerShell 5.1, Task Scheduler and the registry" }, (t) => {
  const system = windowsSystem(), folder = mkdtempSync(join(tmpdir(), "drill-windows-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  assert.equal(typeof system.elevated(), "boolean");
  assert.equal(system.usualFolder(), true);
  assert.equal(system.registry("HKCU\\Software\\There is no such key"), null);
  assert.equal(typeof system.registry("HKCU\\Environment"), "object");
  const [rights] = system.rights([folder]);
  assert.match(rights.me, /^S-1-(5-21|12-1)-/);
  assert.match(rights.owner, /^S-1-/);
  // The temporary folder can lie on a drive where no rule names the user: there a group that everybody is in does.
  const mine = [rights.me, "S-1-1-0", "S-1-5-11", "S-1-5-32-545"];
  assert.ok(rights.rules.some((rule) => rule.type === "Allow" && mine.includes(rule.sid)), JSON.stringify(rights.rules));
  assert.equal(system.window(process.pid, "C:\\another.exe"), null);
  const before = system.surroundings();
  for (const [part, value] of Object.entries(before)) assert.notEqual(value, null, part);
  assert.deepEqual(Object.values(compareSurroundings(before, system.surroundings()).checks).includes(false), false);
  assert.ok(before.tasks.length > 10);
  assert.ok(system.manager.listProcesses({ env: system.env }).some((row) => row.ProcessId === process.pid));
  assert.equal(system.home, homedir());
  const said = system.program(process.execPath, ["-p", "process.env.KAIROS_DRILL_TEST"], { ...system.env, KAIROS_DRILL_TEST: "it runs" });
  assert.deepEqual([said.code, said.out.trim()], [0, "it runs"]);
});
