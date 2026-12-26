// The package test for Windows (KWB-19), run against a PC that exists only in memory. A test that first runs on
// somebody's real PC must not have its first mistakes there, and it must notice each fault that it looks for.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { packageNames } from "../../../apps/desktop/scripts/package-windows.mjs";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";
import * as manager from "../../../scripts/service-manager/schtasks.mjs";
import { compareVersions, drill, othersIn, parse, planText, placesOf, readRelease, readReleases, readsOnly, redactor } from "../../packaging/drill-windows.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const ME = "S-1-5-21-1-2-3-1001", MACHINE = "PC-OF-MIA", USER = "miamuster";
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
  const pc = { base, home, env, root, program, webview, processes: new Map(), tasks: new Set(), registry: new Map(), others: { autostart: "none" }, calls: [], clock: Date.UTC(2026, 11, 26), next: 100, projects: [] };
  const support = join(root, "data"), key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${names.product}`;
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
    if (!environment.KAIROS_SUPPORT || !environment.KAIROS_SERVICE_LABEL_PREFIX) return { code: on("runs without its variables") ? 0 : 2, out: "This is a drill package." };
    if (words.some((word) => word.startsWith("/D=") && word.includes(support))) return { code: 2, out: "This folder holds your data." };
    const there = pc.registry.get(key)?.DisplayVersion;
    if (there && compareVersions(version, there) < 0 && !on("goes back to an older version")) return { code: 2, out: `A newer version is installed: ${there}` };
    closeApp();
    if (there && on("an upgrade ends the services")) endAll((row) => row.Name === "kairos-pty.exe");
    if (!(there && on("an upgrade leaves old files"))) rmSync(join(program, "daemon"), { recursive: true, force: true });
    if (there && on("an upgrade leaves old files")) put(join(program, "daemon", "old.js"), "old");
    payload(join(program, "daemon"), version);
    for (const name of ["LICENSE.txt", "SOURCE.txt", "THIRD-PARTY-NOTICES.txt"]) put(join(program, "licenses", name), name);
    put(join(program, `${IDENTITY.binary}.exe`), "app");
    put(join(program, "uninstall.exe"), "uninstall");
    pc.registry.set(key, { DisplayName: names.product, DisplayVersion: version, UninstallString: `"${join(program, "uninstall.exe")}"` });
    if (on("adds an autostart entry")) pc.others.autostart = "app";
    return { code: 0, out: "" };
  }
  function uninstall(words) {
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
    if (!on("leaves the web view's folder")) rmSync(webview, { recursive: true, force: true });
    rmSync(program, { recursive: true, force: true });
    pc.registry.delete(key);
    return { code: 0, out: "" };
  }
  /** The first start: copies the services, makes the keys and starts both services. */
  function firstStart(environment) {
    const version = JSON.parse(readFileSync(join(program, "daemon", "manifest.json"), "utf8")).version, rt = join(support, "runtime", version), prefix = environment.KAIROS_SERVICE_LABEL_PREFIX;
    log({ t: "x", event: "start.begin" });
    if (on("does not start")) return log({ event: "start.end", state: "failed", reason: "no" });
    if (!on("copies nothing")) cpSync(join(program, "daemon"), rt, { recursive: true });
    for (const [name, text] of Object.entries(TOKENS)) put(join(support, "run", name), text);
    put(join(support, "run", "kairosd.env"), "x");
    put(join(support, "run", "install.id"), "0".repeat(32));
    put(join(support, "data", "kairos.db"), "x");
    if (on("writes a token into a log")) put(join(support, "logs", "kairosd.log"), `{"token":"${TOKENS["ksp.token"]}"}\n`);
    const labels = pc.labelsFor(prefix);
    pc.tasks.add(labels.coordinator).add(labels.host);
    start(join(rt, "node", "bin", "node.exe"), [join(rt, "kairosd", "main.js"), "--support", support]);
    start(join(rt, "kairos-pty", "kairos-pty.exe"), ["--token-file", join(support, "run", "pty.token")]);
    log({ event: "start.end", state: "ready" });
  }

  pc.system = {
    env, home, machine: MACHINE, user: USER, manager,
    scheduler: {
      schtasks: ([command, , name]) => {
        if (command === "/Query") return { code: pc.tasks.has(name) ? 0 : 1, out: "" };
        if (command === "/Delete") pc.tasks.delete(name);
        return { code: 0, out: "" };
      },
      processes: () => ({ code: 0, out: JSON.stringify([...pc.processes.values()]) }),
      allProcesses: () => ({ code: 0, out: JSON.stringify([...pc.processes.values()]) }),
      kill: (pid) => { pc.processes.delete(pid); return { code: 0, out: "" }; },
      endProcesses: (rows) => { for (const { pid } of rows) pc.processes.delete(pid); return { code: 0, out: "" }; },
      now: () => (pc.clock += 500),
      pause: (ms) => { pc.clock += ms; },
    },
    nonce: () => "0a1b2c3d",
    now: () => pc.clock,
    sleep: async (ms) => { pc.clock += ms; },
    windows: () => "10.0.26300",
    elevated: () => on("has administrator rights"),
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
      const pid = start(file);
      start("C:\\Program Files (x86)\\EdgeWebView\\msedgewebview2.exe", [`--user-data-dir=${webview}\\EBWebView`, ...(on("takes the web view's sandbox away") ? ["--no-sandbox"] : [])]);
      put(join(webview, "EBWebView", "x"), "x");
      if (!find((row) => row.Name === "kairos-pty.exe").length) firstStart(environment);
      return pid;
    },
    window: (pid) => (pc.processes.has(pid) && !on("shows no window") ? names.product : null),
    close: () => { closeApp(); if (on("closing ends a service")) endAll((row) => row.Name === "node.exe"); },
    rights: (paths) => paths.filter(existsSync).map((path) => ({ path, owner: ME, rules: [{ sid: ME, type: "Allow", rights: "FullControl" }, ...(on("everybody may read the keys") ? [{ sid: "S-1-5-32-545", type: "Allow", rights: "ReadAndExecute, Synchronize" }] : []), ...(on("everybody may change the program") && path.includes("Programs") ? [{ sid: "S-1-5-11", type: "Allow", rights: "Modify" }] : [])] })),
    registry: (name) => pc.registry.get(name) ?? null,
    forget: (name) => pc.registry.delete(name),
    surroundings: () => ({ ...pc.others }),
  };
  return pc;
}

async function runOn(t, faults = [], options = {}) {
  const pc = fakePc(t, new Set(faults)), said = [];
  const { labelsFor } = await import("../../../scripts/service-units.mjs");
  pc.labelsFor = labelsFor;
  const releases = readReleases({ v1: packageFolder(pc.base, "0.0.1-drill.1"), v2: packageFolder(pc.base, "0.0.1-drill.2") });
  const result = await drill({ releases, root: pc.root, system: pc.system, say: (line) => said.push(line), ...options });
  return { pc, said, result, failed: result.steps.flatMap((step) => step.failed) };
}

test("a PC on which everything works passes every step, and nothing is left on it", async (t) => {
  const { pc, result, failed } = await runOn(t);
  assert.deepEqual(failed, []);
  assert.equal(result.pass, true);
  assert.deepEqual(result.steps.map((step) => Number.parseInt(step.name, 10)), Array.from({ length: 14 }, (_, i) => i));
  assert.equal(pc.processes.size + pc.tasks.size + pc.registry.size, 0);
  for (const folder of [pc.program, pc.webview, pc.root]) assert.equal(existsSync(folder), false, folder);
});

test("the result file names no token, no folder of this PC and no user", async (t) => {
  const { result, pc } = await runOn(t, ["writes a token into a log"]);
  const text = JSON.stringify(result);
  for (const secret of [...Object.values(TOKENS), pc.home, pc.root, USER, MACHINE]) assert.equal(text.includes(secret), false, secret);
  assert.match(text, /<scratch>/);
  assert.match(text, /%LOCALAPPDATA%/);
});

test("every fault that the test looks for is noticed, and is cleaned up after", async (t) => {
  const expected = {
    "runs without its variables": "withoutVariablesExit2",
    "everybody may change the program": "onlyThisUserMayChangeIt",
    "everybody may read the keys": "onlyThisUserMayReadTheData",
    "shows no window": "windowOpened",
    "does not start": "startEndedReady",
    "copies nothing": "copiedVersionOne",
    "writes a token into a log": "noTokenInALog",
    "takes the web view's sandbox away": "webViewKeepsItsSandbox",
    "closing ends a service": "sameServices",
    "an upgrade ends the services": "servicesAndProgramGoOn",
    "an upgrade leaves old files": "filesAreTheCheckedOnes",
    "goes back to an older version": "exit2",
    "ends agents without asking": "exit3",
    "deletes the data unasked": "dataIsKept",
    "leaves a token": "tokensAreGone",
    "leaves a task": "tasksAreGone",
    "leaves the web view's folder": "webViewFolderIsGone",
    "adds an autostart entry": "autostart",
  };
  for (const [fault, check] of Object.entries(expected)) {
    const { failed, result, pc } = await runOn(t, [fault]);
    assert.ok(failed.includes(check), `${fault}: ${failed.join(", ") || "not noticed"}`);
    assert.equal(result.pass, false, fault);
    for (const folder of [pc.program, pc.webview, pc.root]) assert.equal(existsSync(folder), false, `${fault}: ${folder} is left`);
    assert.equal(pc.processes.size + pc.registry.size, 0, `${fault}: something is left`);
    assert.equal(pc.tasks.size, 0, `${fault}: a task is left`);
  }
});

test("with administrator rights, or with something in the way, nothing is started and nothing is deleted", async (t) => {
  const admin = await runOn(t, ["has administrator rights"]);
  assert.deepEqual(admin.failed, ["noAdministratorRights"]);
  assert.deepEqual(admin.pc.calls, []);

  const pc = fakePc(t);
  put(join(pc.program, "mine.txt"), "not of this test");
  const releases = readReleases({ v1: packageFolder(pc.base, "0.0.1-drill.1"), v2: packageFolder(pc.base, "0.0.1-drill.2") });
  const result = await drill({ releases, root: pc.root, system: pc.system });
  assert.deepEqual(result.steps[0].failed, ["programFolderIsFree"]);
  assert.deepEqual([pc.calls, result.cleanup], [[], undefined]);
  assert.deepEqual(readdirSync(pc.program), ["mine.txt"]);
});

test("--keep leaves the scratch folder and nothing else", async (t) => {
  const { pc } = await runOn(t, ["does not start"], { keep: true });
  assert.equal(existsSync(join(pc.root, "uninstall-copy.exe")), true);
  assert.equal(existsSync(pc.program), false);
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
});

test("the command line, the versions, and what a person is asked to agree to", () => {
  assert.deepEqual(parse(["--v1", "a", "--v2", "b", "--out", "c"]), { v1: "a", v2: "b", out: "c", keep: false, install: false, look: 0 });
  assert.equal(parse(["--v1", "a", "--v2", "b", "--out", "c", "--look", "30", "--install"]).look, 30);
  for (const bad of [[], ["--v1", "a"], ["--v1", "--v2", "b"], ["--v1", "a", "--v2", "b", "--out", "c", "--look", "x"], ["--v1", "a", "--v2", "b", "--out", "c", "--force"]]) assert.throws(() => parse(bad), /usage/);
  const order = ["0.0.1-dev.2", "0.0.1-dev.10", "0.0.1-dev.10.1", "0.0.1-drill", "0.0.1", "0.0.2-1", "0.0.2-a", "0.10.0"];
  for (let a = 0; a < order.length; a += 1) for (let b = 0; b < order.length; b += 1) assert.equal(Math.sign(compareVersions(order[a], order[b])), Math.sign(a - b), `${order[a]} and ${order[b]}`);
  const release = (version) => ({ record: { version } });
  const text = planText({ names: packageNames("a"), v1: release("1"), v2: release("2"), places: placesOf({ drill: "a", root: "R", env: { LOCALAPPDATA: "L" }, nonce: "n" }) });
  assert.match(text, /installs, starts, upgrades and removes "Kairos Fork Drill a" on this PC/);
  assert.match(text, /removed again, also when something fails/);
});

test("rights of other people, and names that must not get into the result", () => {
  const rule = (sid, rights, type = "Allow") => ({ sid, rights, type });
  assert.deepEqual(othersIn([rule(ME, "FullControl"), rule("S-1-5-18", "FullControl"), rule("S-1-1-0", "Read", "Deny")]), []);
  assert.equal(othersIn([rule("S-1-1-0", "Read"), rule("S-1-5-11", "Modify")]).length, 2);
  for (const rights of ["ReadAndExecute, Synchronize", "Read", "-1610612736"]) assert.equal(readsOnly(rights), true, rights);
  for (const rights of ["Modify, Synchronize", "FullControl", "Write", "AppendData", "268435456", "ReadAndExecute, Delete", ""]) assert.equal(readsOnly(rights), false, rights);
  const clean = redactor({ env: { LOCALAPPDATA: "C:\\Users\\mia\\AppData\\Local", APPDATA: "C:\\Users\\mia\\AppData\\Roaming" }, home: "C:\\Users\\mia", root: "D:\\t\\x", machine: "MIAPC", user: "mia" });
  assert.deepEqual(clean({ a: "c:/users/MIA/appdata/local/y C:\\Users\\mia\\z", b: ["D:\\t\\x\\data", "on MIAPC by Mia, not Miami"], c: 5, d: "f".repeat(70) }), { a: "%LOCALAPPDATA%/y %USERPROFILE%\\z", b: ["<scratch>\\data", "on <pc> by <user>, not Miami"], c: 5, d: "[hidden]" });
});
