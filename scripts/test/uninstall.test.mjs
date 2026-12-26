// `kairos-services uninstall` (KWB-14, KWB-15) on a Windows PC in memory (fake-windows.mjs): what goes, what
// stays, when it refuses, and what a second run does. Real processes, tasks and junctions are not touched;
// docs/fork/commands/kairos-services.md lists the checks that need a real Windows PC.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { plantLink } from "../../conformance/lib/links.mjs";
import { placeKairosServices } from "../cli-runtime.mjs";
import { IDENTITY } from "../fork-identity.mjs";
import { uninstallCommand } from "../kairos-services.mjs";
import { pathKey } from "../service-manager/remove-files.mjs";
import { ancestors, asText, chatTurns, dangerousFolder, dataFolder, descendants, EXIT, sizeText, uninstall } from "../service-manager/uninstall.mjs";
import { LABELS, labelsFor } from "../service-units.mjs";
import { fakeWindows, filetime, TOKEN } from "./fake-windows.mjs";

const run = (pc, options = {}) => uninstall({ support: pc.support, labels: LABELS, manager: pc.manager, payload: pc.payload, system: pc.system, env: pc.env, home: pc.home, ...options });
const text = (pc, report) => asText(report, { env: pc.env, home: pc.home });
/** What the user made, as it is in a used data folder. */
const DATA = {
  "projects/p1/tasks.json": "{}", "data/history.db": "history", "backups/one.db": "b", "settings.json": "{}", "logs/kairosd.log": "log",
  "recordings/s1.cast": "recorded", "scratch-workspaces/w1/.git/HEAD": "ref", "qchat/settings.json": "{}", "vault/v": "v",
};
const kept = (pc) => Object.keys(DATA).every((name) => pc.has(name));

test("without agents both services, their files, the tokens and the program copies go, and the data stays", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  pc.runtime("0.1.0-fork.4+old");
  pc.put("runtime/.staging-1f/half", "x");
  pc.put("runtime/.removing-0.1-ab/half", "x");
  for (const name of ["kairosd.fault", "kairosd.crash-count", "kairosd.stop-marker.last", "kairosd.task.xml.tmp-12", "kairos-pty.task.xml.utf16"]) pc.put(`run/${name}`);
  const report = run(pc);
  assert.deepEqual([report.code, report.ok, report.services, report.tokens, report.stayed], [EXIT.done, true, 2, 2, []]);
  assert.equal(pc.tasks.size, 0);
  assert.equal(pc.processes.size, 0);
  assert.deepEqual(readdirSync(pc.path("run")), ["install.id"], "it names this computer in the history");
  assert.ok(!pc.has("runtime"));
  assert.deepEqual(report.runtimes.sort(), ["0.1.0-fork.4+old", "0.1.0-fork.5+abc"]);
  assert.ok(kept(pc));
  assert.deepEqual(report.kept.find((one) => one.what.startsWith("Terminal recordings")).bytes, 8);
  const shown = text(pc, report);
  assert.match(shown, /Stopped and removed: 2 background services\.\r\n/);
  assert.match(shown, /Terminal recordings \(they hold what agents printed, which can include passwords\): 8 bytes/);
  assert.match(shown, /Not touched: repositories and worktrees outside the data folder\./);
  assert.match(shown, /Done\.\r\n$/);
  assert.ok(pc.read("logs", "uninstall.log").includes("Stopped and removed: 2 background services."));
});

test("a second run changes nothing and is a success", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  run(pc);
  const report = run(pc);
  assert.deepEqual([report.code, report.services, report.tokens, report.runtimes, report.stayed], [EXIT.done, 0, 0, [], []]);
  assert.ok(kept(pc));
});

test("running agents stop it with exit code 3, and nothing changes", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  pc.agent("s1");
  pc.agent("s2");
  pc.chat("t1");
  const before = JSON.stringify([[...pc.processes.keys()], [...pc.tasks]]);
  const report = run(pc);
  assert.deepEqual([report.code, report.refused, report.running], [EXIT.agents, true, 3], "a chat turn is an agent too");
  assert.equal(JSON.stringify([[...pc.processes.keys()], [...pc.tasks]]), before);
  assert.ok(pc.has("run", "ksp.token") && !pc.has("logs", "uninstall.log"));
  assert.match(text(pc, report), /Stopped: 3 agents or terminals are still running\. Nothing was changed\.\r\nGoing on ends them\./);
});

test("--drain asks every agent to end, then uninstalls", (t) => {
  const pc = fakeWindows(t).installed();
  pc.agent("s1");
  pc.agent("s2");
  const report = run(pc, { drain: true });
  assert.deepEqual([report.code, report.agents], [EXIT.done, 2]);
  assert.deepEqual(pc.kairosCalls.filter(({ args }) => args[1] === "terminate").map(({ args }) => args), ["s1", "s2"].map((id) => ["session", "terminate", id, "--json", "--support", pc.support]));
  assert.deepEqual(pc.kairosCalls[0].runtimes.map((rt) => pathKey(rt, "win32")), [...Array(2).fill(pc.path("runtime", "0.1.0-fork.5+abc")), pc.payload].map((rt) => pathKey(rt, "win32")), "the installed program first, this command's own as a way out");
  assert.equal(pc.processes.size, 0);
});

test("an agent that does not end stops --drain with exit code 4, and --force goes on", (t) => {
  const pc = fakeWindows(t).installed();
  pc.agent("s1");
  pc.stubborn = true;
  const report = run(pc, { drain: true });
  assert.deepEqual([report.code, report.running], [EXIT.noAnswer, 1]);
  assert.match(text(pc, report), /1 of 1 agent or terminal did not end within 30 seconds\. The background services are still installed\./);
  assert.ok(pc.unit("coordinator") && pc.unit("host"));
  const forced = run(pc, { force: true });
  assert.deepEqual([forced.code, forced.agents, pc.processes.size], [EXIT.done, 1, 0]);
});

test("services that do not answer stop it with exit code 4 while a terminal host runs", (t) => {
  const pc = fakeWindows(t).installed();
  pc.agent("s1");
  pc.deaf = true;
  for (const options of [{}, { drain: true }]) {
    const report = run(pc, options);
    assert.deepEqual([report.code, report.refused], [EXIT.noAnswer, true]);
    assert.match(text(pc, report), /do not answer, and agents may still be running in the terminal host \(process \d+\)\. Nothing was changed\./);
  }
  assert.equal(pc.tasks.size, 2);
  assert.equal(run(pc, { force: true }).code, EXIT.done);
  assert.equal(pc.processes.size, 0, "the agent ended with the host");
});

test("a kairosd that hangs without a terminal host cannot have agents, so nobody is asked", (t) => {
  const pc = fakeWindows(t).installed();
  pc.end(pc.unit("host"));
  pc.deaf = true;
  assert.equal(run(pc).code, EXIT.done);
});

test("an answer that is not readable counts as no answer", (t) => {
  const pc = fakeWindows(t).installed();
  for (const answer of [{ code: 0, out: "warning: x" }, { code: 0, out: "{}" }, { code: 1, out: "boom" }]) {
    pc.system.kairos = () => answer;
    assert.equal(run(pc).code, EXIT.noAnswer);
  }
});

test("without a list of processes nothing is changed, and what Windows said is not repeated", (t) => {
  const pc = fakeWindows(t).installed();
  for (const answer of [{ code: 1, out: "secret-command-line" }, { code: 0, out: "secret-command-line" }, { code: 0, out: "" }, { code: 0, out: "[]" }, { code: 0, out: '[{"ProcessId":4,"Name":"System"}]' }]) {
    pc.listFails = answer;
    const report = run(pc, { force: true });
    assert.equal(report.code, EXIT.incomplete);
    assert.match(report.reason, /Nothing was changed$/);
    assert.ok(!JSON.stringify(report).includes("secret"));
  }
  assert.equal(pc.tasks.size, 2);
});

test("only processes that are proven ours are ended", (t) => {
  const pc = fakeWindows(t).installed();
  const host = pc.unit("host");
  const rt = pc.path("runtime", "0.1.0-fork.5+abc");
  const ours = [
    pc.start({ exe: join(rt, "node", "bin", "node.exe").toUpperCase(), args: ["x.js"] }), // a helper from the program copy, in another case
    pc.start({ exe: "C:\\Program Files\\nodejs\\node.exe", args: ["main.js", "--support", `${pc.support}\\`] }), // our service, started by hand
    pc.start({ exe: "C:\\Tools\\server.exe", parent: host }), // left the host's job
  ];
  const others = [
    pc.start({ exe: "C:\\Tools\\node.exe", args: ["other.js", "--support", "C:\\Other"] }),
    pc.start({ exe: "C:\\Tools\\notepad.exe", args: [pc.path("settings.json")] }), // only shows one of our files
    pc.start({ exe: "C:\\Tools\\node.exe", args: ["edit.js", pc.path("run")] }),
    pc.start({ exe: "C:\\Tools\\editor.exe", args: ["--support", pc.support] }), // has an option of the same name
    pc.start({ exe: `${pc.path("runtime")}-other\\node.exe` }), // a folder whose name only starts the same
    pc.start({ exe: "C:\\Tools\\node.exe", args: ["x.js", "--support", `${pc.support}-other`] }),
    pc.start({ exe: "C:\\Tools\\old.exe", parent: host, at: pc.clock - 60_000 }), // older than the host: its parent's id was used again
    pc.start({ exe: join(pc.payload, "node", "bin", "node.exe"), args: ["installer.js"] }), // the uninstaller's own
  ];
  pc.processes.get(others[0]).started = "unknown"; // Windows does not tell everything about every process.
  const report = run(pc);
  assert.deepEqual([report.code, report.processes], [EXIT.done, ours.length]);
  assert.deepEqual([...pc.processes.keys()], others);
  assert.ok(!JSON.stringify(report).includes("server.exe"), "a command line or program of somebody else is not in the report");
});

test("an id that Windows gave to another program meanwhile is not ended", (t) => {
  const pc = fakeWindows(t).installed();
  const pid = pc.start({ exe: pc.path("runtime", "0.1.0-fork.5+abc", "node", "bin", "node.exe") });
  const { endProcesses } = pc.system;
  pc.system.endProcesses = (list) => {
    if (pc.processes.get(pid)?.exe.includes("runtime")) { pc.end(pid); pc.start({ pid, exe: "C:\\Tools\\precious.exe", at: pc.clock + 5 }); }
    endProcesses(list);
  };
  assert.equal(run(pc).code, EXIT.done);
  assert.match(pc.processes.get(pid).exe, /precious/);
});

test("chat turns end after kairosd, with what they started; anything that only looks like one stays", (t) => {
  const pc = fakeWindows(t).installed();
  const shim = "C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd";
  const turns = [
    pc.chat("t1"),
    pc.chat("t2", { executable: shim, exe: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\codex\\bin.js", "exec"] }),
  ];
  const child = pc.start({ exe: "C:\\Tools\\git.exe", parent: turns[0], at: pc.clock + 100 });
  const others = [
    pc.chat("t3", { executable: "C:\\Tools\\codex.exe", exe: "C:\\Tools\\notepad.exe" }), // the id belongs to another program now
    pc.chat("t4", { at: pc.clock - 3_600_000 }), // the same program, started long before the turn
    pc.chat("t5", { executable: shim, exe: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\Work\\server.js"] }),
  ];
  pc.put("qchat/conversations/broken.json", "{");
  pc.put("qchat/conversations/none.json", JSON.stringify({ turn: null }));
  pc.put("qchat/conversations/odd.json", JSON.stringify({ turn: { turn_id: "../../run", pid: others[0], executable: "C:\\Tools\\notepad.exe" } }));
  const coordinator = pc.unit("coordinator");
  let alive = null;
  const { endProcesses } = pc.system;
  pc.system.endProcesses = (list) => { alive ??= pc.processes.has(coordinator); endProcesses(list); };
  const report = run(pc, { drain: true });
  assert.deepEqual([report.code, report.chats, report.processes], [EXIT.done, 2, 1]);
  assert.match(text(pc, report), /Ended: 2 chat answers that were being written\.\r\nEnded: 1 other process of this program\./);
  assert.equal(alive, false, "kairosd would start the next model for a turn that ends");
  assert.ok([...turns, child].every((pid) => !pc.processes.has(pid)));
  assert.deepEqual([...pc.processes.keys()], others);
});

test("it refuses to run in a terminal or a chat turn that it would end", (t) => {
  const pc = fakeWindows(t).installed();
  const agent = pc.agent("s1"), chat = pc.chat("t1");
  for (const parent of [agent, chat]) {
    pc.system.pid = pc.start({ exe: "C:\\Tools\\node.exe", parent });
    const report = run(pc, { force: true, purge: true });
    assert.equal(report.code, EXIT.incomplete);
    assert.match(report.reason, /runs inside a terminal .* Nothing was changed$/);
  }
  assert.equal(pc.tasks.size, 2);
  pc.end(pc.unit("coordinator")); // The chat turn outlives kairosd.
  pc.end(pc.unit("host"));
  assert.match(run(pc, { force: true }).reason, /runs inside a terminal/);
});

test("started from a program copy it deletes everything but that copy, and says so", (t) => {
  const pc = fakeWindows(t).installed();
  pc.runtime("0.1.0-fork.4+old");
  pc.system.pid = pc.start({ exe: pc.path("runtime", "0.1.0-fork.5+abc", "node", "bin", "node.exe"), args: ["kairos-services.js", "uninstall"] });
  const report = run(pc);
  assert.deepEqual([report.code, report.runtimes, pc.tasks.size], [EXIT.incomplete, ["0.1.0-fork.4+old"], 0]);
  assert.deepEqual([...pc.processes.keys()], [pc.system.pid], "it does not end itself");
  assert.equal(report.stayed.length, 1);
});

test("a service that does not stop is reported, stays switched on, and the next run finishes", (t) => {
  const pc = fakeWindows(t).installed();
  const pid = pc.unit("coordinator");
  pc.endWorks = false;
  pc.unkillable.add(pid);
  const report = run(pc);
  assert.equal(report.code, EXIT.incomplete);
  assert.match(text(pc, report), new RegExp(`background service ${LABELS.coordinator.replaceAll(".", "\\.")}: .*did not stop\\. Its task is switched on again\r\n`));
  assert.match(text(pc, report), /then uninstall again\. That is safe\.\r\n/);
  assert.ok(pc.tasks.get(LABELS.coordinator).on && pc.tasks.has(LABELS.host));
  assert.ok(pc.has("run", "ksp.token") && pc.has("runtime"), "nothing is taken from under a running service");
  pc.unkillable.clear();
  assert.equal(run(pc).code, EXIT.done);
  assert.equal(pc.tasks.size + pc.processes.size, 0);
});

test("a run that was cut off is finished by the next one, whatever was already gone", (t) => {
  const files = ["run/kairosd.task.xml", "run/kairos-pty.task.xml", "run/kairosd.env", "run/ksp.token", "run/install.id", "runtime"];
  for (let at = 0; at <= files.length; at += 1) {
    const pc = fakeWindows(t, { files: DATA }).installed();
    if (at % 2 === 0) { pc.end(pc.unit("coordinator")); pc.tasks.delete(LABELS.coordinator); pc.end(pc.unit("host")); }
    for (const name of files.slice(0, at)) { for (const row of [...pc.processes.values()]) if (name === "runtime") pc.end(row.pid); rmSync(pc.path(name), { recursive: true, force: true }); }
    const report = run(pc, { force: true });
    assert.deepEqual([report.code, pc.tasks.size, pc.processes.size], [EXIT.done, 0, 0], `after ${at} files were gone`);
    assert.ok(kept(pc));
  }
});

test("tasks without a data folder are removed", (t) => {
  const pc = fakeWindows(t).installed();
  for (const pid of [...pc.processes.keys()]) pc.end(pid);
  rmSync(pc.support, { recursive: true });
  const report = run(pc, { purge: true });
  assert.deepEqual([report.code, report.services, pc.tasks.size, existsSync(pc.support)], [EXIT.done, 2, 0, false]);
});

test("a damaged install id and a task that was left switched off do not stop it", (t) => {
  const pc = fakeWindows(t).installed();
  pc.put("run/install.id", "\0\0\0");
  pc.tasks.get(LABELS.coordinator).on = false;
  assert.equal(run(pc).code, EXIT.done);
  assert.equal(pc.tasks.size, 0);
});

test("a file that is locked for a moment is tried again; one that stays locked is named", (t) => {
  const pc = fakeWindows(t).installed();
  const locked = pc.path("run", "ksp.token");
  pc.locked.add(locked);
  const { pause } = pc.system;
  let waits = 0;
  pc.system.pause = (ms) => { if ((waits += 1) === 3) pc.locked.clear(); pause(ms); };
  assert.equal(run(pc).code, EXIT.done);

  const other = fakeWindows(t).installed();
  other.locked.add(other.path("runtime", "0.1.0-fork.5+abc", "bin", "kairos-pty.exe"));
  const report = run(other);
  assert.equal(report.code, EXIT.incomplete);
  assert.match(text(other, report), /Could not be removed:\r\n {2}%LOCALAPPDATA%.*0\.1\.0-fork\.5\+abc: another program uses it, or access is denied\r\n/);
  assert.ok(other.has("runtime", "0.1.0-fork.5+abc", "manifest.json"), "whole, not half deleted");
  assert.ok(!other.has("run", "ksp.token"), "the rest is still removed");
  other.locked.clear();
  assert.equal(run(other).code, EXIT.done);
  assert.ok(!other.has("runtime"));
});

test("a leftover process that cannot be ended is named by id and program only", (t) => {
  const pc = fakeWindows(t).installed();
  const pid = pc.start({ exe: "C:\\Tools\\node.exe", args: ["x", "--support", pc.support, "--password", "hunter2"] });
  pc.unkillable.add(pid);
  const report = run(pc);
  assert.equal(report.code, EXIT.incomplete);
  assert.deepEqual(report.stayed, [{ path: `process ${pid} (node.exe)`, reason: "it did not end" }]);
  assert.ok(!JSON.stringify(report).includes("hunter2"));
});

test("services of an install from the source code stay and keep running", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed({ version: "cli-1234" });
  pc.runtime("0.1.0-fork.5+abc");
  pc.runtime("0.1.0-fork.6+def");
  pc.start({ exe: pc.path("runtime", "0.1.0-fork.6+def", "node", "bin", "node.exe") });
  pc.agent("s1");
  const processes = pc.processes.size;
  const report = run(pc, { purge: true, force: true });
  assert.deepEqual([report.code, report.script_install, report.runtimes], [EXIT.done, "cli-1234", ["0.1.0-fork.5+abc"]]);
  assert.deepEqual([pc.tasks.size, pc.processes.size, pc.ended.length], [2, processes, 0]);
  assert.ok(kept(pc) && pc.has("run", "ksp.token") && pc.has("runtime", "cli-1234", "manifest.json") && pc.has("runtime", "0.1.0-fork.6+def", "manifest.json"));
  assert.match(text(pc, report), /Note: The background services belong to an install from the source code/);
  assert.match(text(pc, report), /Note: Your data was not deleted/);
});

test("the coordinator's task says whose the services are, also when the host still runs an older copy", (t) => {
  const pc = fakeWindows(t).installed({ host: "cli-1234" });
  const command = pc.start({ exe: pc.path("runtime", "cli-1234", "node", "bin", "node.exe"), args: ["main.js", "project", "list"] });
  const report = run(pc);
  assert.deepEqual([report.code, report.script_install, pc.tasks.size], [EXIT.done, null, 0]);
  assert.deepEqual([...pc.processes.keys()], [command], "a kairos command of the source install goes on");
  assert.ok(pc.has("runtime", "cli-1234", "manifest.json"), "a source install's program copy is never deleted");
});

test("a running script install is not disturbed, and its old lock is a leftover", (t) => {
  const pc = fakeWindows(t).installed();
  const pid = pc.start({ exe: "C:\\Program Files\\nodejs\\node.exe", args: ["install-cli.mjs"], at: pc.clock - 5_000 });
  pc.put("cli-install.lock", JSON.stringify({ pid }));
  const report = run(pc);
  assert.deepEqual([report.code, report.refused, pc.tasks.size], [EXIT.incomplete, true, 2]);
  pc.end(pid);
  pc.start({ pid, exe: "C:\\Program Files\\nodejs\\node.exe", args: ["later.js"], at: Date.now() + 3_600_000 }); // The id was given away again.
  assert.equal(run(pc).code, EXIT.done);
  assert.ok(!pc.has("cli-install.lock") && pc.processes.has(pid));
});

test("--purge-data deletes everything this program made, and the folder", (t) => {
  const pc = fakeWindows(t, { files: { ...DATA, [`cli-install-${"a".repeat(40)}-17.json`]: "{}" } }).installed();
  pc.runtime("cli-1234");
  const report = run(pc, { purge: true });
  assert.deepEqual([report.code, report.data_deleted, report.kept, report.stayed], [EXIT.done, true, [], []]);
  assert.ok(!existsSync(pc.support));
  assert.match(text(pc, report), new RegExp(`Deleted: the data folder %LOCALAPPDATA%.${IDENTITY.supportFolder}\\.\r\n`));
  assert.equal(run(pc, { purge: true }).code, EXIT.done);
});

test("--purge-data leaves files that this program did not make, and names them", (t) => {
  const pc = fakeWindows(t, { files: { ...DATA, "my notes.txt": "mine", "thesis/one.md": "mine" } }).installed();
  const report = run(pc, { purge: true });
  assert.deepEqual([report.code, report.data_deleted, report.unknown.sort()], [EXIT.done, true, ["my notes.txt", "thesis"]]);
  assert.deepEqual(readdirSync(pc.support).sort(), ["my notes.txt", "thesis"]);
  assert.match(text(pc, report), /Not deleted, because this program did not make them: .*thesis/);
  assert.match(text(pc, report), /Deleted: this program's data in %LOCALAPPDATA%/);
});

test("no link is followed out of the data folder", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  const outside = join(pc.base, "work");
  mkdirSync(join(outside, "deep"), { recursive: true });
  writeFileSync(join(outside, "deep", "precious.txt"), "mine");
  for (const name of ["projects/p1/workspace", "scratch-workspaces/w2", "runtime/.staging-9", "artifacts"]) pc.link(name, outside);
  const report = run(pc, { purge: true });
  assert.equal(report.code, EXIT.done);
  assert.ok(!existsSync(pc.support));
  assert.equal(readFileSync(join(outside, "deep", "precious.txt"), "utf8"), "mine");
});

test("a runtime folder that leads elsewhere loses only the link, and nothing behind it is renamed", (t) => {
  for (const purge of [false, true]) {
    const pc = fakeWindows(t, { files: { ...DATA, "run/install.id": "a".repeat(32) } });
    const outside = join(pc.base, "work");
    mkdirSync(join(outside, "src"), { recursive: true });
    writeFileSync(join(outside, "src", "precious.txt"), "mine");
    pc.link("runtime", outside);
    const report = run(pc, { purge });
    assert.deepEqual([report.code, report.stayed], [EXIT.done, []]);
    assert.equal(readFileSync(join(outside, "src", "precious.txt"), "utf8"), "mine");
    assert.equal(lstatSync(pc.path("runtime"), { throwIfNoEntry: false }), undefined);
    if (!purge) assert.match(text(pc, report), /Note: runtime was a link to another folder\. Only the link was deleted\./);
  }
});

test("a folder in runtime that is no program copy stays, and a runtime folder alone proves nothing", (t) => {
  // A repository that somebody named as the data folder by mistake.
  const repository = fakeWindows(t, { files: { "runtime/src/main.c": "mine", "data/x": "mine", ".git/HEAD": "ref" } });
  const untouched = run(repository, { purge: true, force: true });
  assert.equal(untouched.code, EXIT.done);
  assert.match(text(repository, untouched), /does not look like this program's/);
  for (const name of ["runtime/src/main.c", "data/x", ".git/HEAD"]) assert.ok(repository.has(name), name);

  const pc = fakeWindows(t, { files: { "runtime/my tools/x.js": "mine", "runtime/my tools/manifest.json": "{}" } }).installed();
  mkdirSync(pc.path("runtime", "0.1.0-fork.1+empty"));
  const report = run(pc);
  assert.deepEqual([report.code, report.runtimes.sort()], [EXIT.done, ["0.1.0-fork.1+empty", "0.1.0-fork.5+abc"]]);
  assert.deepEqual(readdirSync(pc.path("runtime")), ["my tools"]);
  assert.match(text(pc, report), /Folder in runtime that is no program copy: 6 bytes/);
});

test("a run folder that leads elsewhere is left alone", (t) => {
  const pc = fakeWindows(t);
  const outside = join(pc.base, "work");
  mkdirSync(outside);
  for (const name of ["install.id", "ksp.token"]) writeFileSync(join(outside, name), TOKEN);
  pc.link("run", outside);
  const report = run(pc);
  assert.equal(report.code, EXIT.incomplete);
  assert.match(text(pc, report), /it is reached through a link/);
  assert.deepEqual(readdirSync(outside).sort(), ["install.id", "ksp.token"]);
});

test("a data folder that the user moved behind a link is cleaned there", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  const moved = join(pc.base, "D", "KairosFork");
  mkdirSync(join(pc.base, "D"));
  renameSync(pc.support, moved);
  pc.link("", moved);
  // Windows reports the programs of the tasks under the real folder.
  const helper = pc.start({ exe: join(moved, "runtime", "0.1.0-fork.5+abc", "node", "bin", "node.exe") });
  const report = run(pc, { purge: true });
  assert.deepEqual([report.code, pc.processes.has(helper)], [EXIT.done, false]);
  assert.ok(!existsSync(moved) && !existsSync(pc.support));
});

test("a terminal host that names the data folder by its real path is not ended without a yes", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  for (const unit of ["coordinator", "host"]) pc.end(pc.unit(unit));
  pc.tasks.get(LABELS.coordinator).on = false;
  const moved = join(pc.base, "D", "KairosFork");
  mkdirSync(join(pc.base, "D"));
  renameSync(pc.support, moved);
  pc.link("", moved);
  const host = pc.start({ exe: join(moved, "runtime", "0.1.0-fork.5+abc", "kairos-pty", "kairos-pty.exe"), args: ["--token-file", join(moved, "run", "pty.token")] });
  const report = run(pc);
  assert.deepEqual([report.code, report.refused], [EXIT.noAnswer, true]);
  assert.ok(report.reason.includes(`(process ${host})`));
  assert.ok(pc.processes.has(host) && pc.tasks.size === 2);
  assert.equal(run(pc, { force: true }).code, EXIT.done);
  assert.ok(!pc.processes.has(host));
});

test("the real path of the default folder means the default folder", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  const moved = join(pc.base, "D", "KairosFork");
  mkdirSync(join(pc.base, "D"));
  renameSync(pc.support, moved);
  pc.link("", moved);
  pc.agent("s1");
  const { code, output } = uninstallCommand([], { scriptPath: join(pc.payload, "bin", "kairos-services.js"), env: pc.env, home: pc.home, platform: "win32", support: moved, system: pc.system });
  assert.equal(code, EXIT.agents, "the services were found by the folder that their tasks name");
  assert.equal(JSON.parse(output).support, pc.support);
});

test("a drill that forgot its own data folder does not touch the real one", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  const labels = labelsFor("dev.drill");
  const report = run(pc, { labels, force: true, purge: true });
  assert.deepEqual([report.code, report.refused], [EXIT.usage, true]);
  assert.match(report.reason, /belongs to the services that are installed without KAIROS_SERVICE_LABEL_PREFIX/);
  assert.ok(kept(pc) && pc.unit("coordinator") && pc.unit("host") && pc.has("run", "ksp.token"));
  pc.tasks.clear(); // On a PC without the real services a drill can use the default folder.
  assert.equal(run(pc, { labels, force: true }).code, EXIT.done);
});

test("on a slow PC leftover processes are ended before anybody gives up", (t) => {
  const pc = fakeWindows(t).installed();
  const helper = pc.start({ exe: pc.path("runtime", "0.1.0-fork.5+abc", "node", "bin", "node.exe"), args: ["x.js"] });
  pc.listTakes = 25_000;
  const report = run(pc);
  assert.deepEqual([report.code, report.processes, pc.processes.has(helper)], [EXIT.done, 1, false]);
});

test("a purge that was cut off knows the folder again, and an open empty folder goes the next time", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  const locked = pc.path("data", "history.db");
  pc.locked.add(locked);
  const report = run(pc, { purge: true });
  assert.equal(report.code, EXIT.incomplete);
  assert.deepEqual(report.stayed.map((one) => one.path), [locked, pc.path("data")].slice(0, report.stayed.length));
  assert.deepEqual([readdirSync(pc.support).sort(), readdirSync(pc.path("run"))], [["data", "run"], ["install.id"]]);
  pc.locked.clear();
  pc.system.files.rmdir = ((rmdir) => (path) => { if (path === pc.support) throw Object.assign(new Error(), { code: "EBUSY" }); rmdir(path); })(pc.system.files.rmdir);
  const second = run(pc, { purge: true });
  assert.deepEqual([second.code, second.data_deleted, readdirSync(pc.support)], [EXIT.incomplete, true, []]);
  delete pc.system.files.rmdir;
  assert.equal(run(pc, { purge: true }).code, EXIT.done);
  assert.ok(!existsSync(pc.support));
});

test("a folder without this program's marks is not touched", (t) => {
  const pc = fakeWindows(t, { files: { "projects/mine.txt": "mine", "data/x": "x" } });
  const report = run(pc, { purge: true, force: true });
  assert.equal(report.code, EXIT.done);
  assert.match(text(pc, report), /Note: The data folder does not look like this program's/);
  assert.deepEqual(readdirSync(pc.support).sort(), ["data", "projects"]);
});

test("a drive, the profile, Windows and everything around them are refused as a data folder", () => {
  const env = { USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files" };
  const at = (path) => dangerousFolder(path, { env, home: "C:\\Users\\u", platform: "win32" });
  for (const path of ["C:\\", "c:/", "D:\\", "\\\\?\\C:\\", "C:\\Users", "C:\\USERS\\U\\", "C:\\Users\\u\\AppData", "C:/Users/u/AppData/Local/KairosFork/..", "c:\\windows", "C:\\Program Files"]) assert.ok(at(path), path);
  for (const path of ["C:\\Users\\u\\AppData\\Local\\KairosFork", "D:\\Kairos data", "C:\\Users\\u2"]) assert.equal(at(path), null, path);
  assert.ok(dangerousFolder("/", { env: {}, home: "/home/u", platform: "linux" }));
});

test("a dangerous folder is refused before anything is asked or changed", (t) => {
  const pc = fakeWindows(t);
  mkdirSync(join(pc.home, "runtime"));
  const report = run(pc, { support: pc.home, force: true, purge: true });
  assert.deepEqual([report.code, report.refused, pc.calls], [EXIT.usage, true, []]);
  assert.match(text(pc, report), /^Kairos Fork: uninstall\r\nNot possible: the data folder cannot be %USERPROFILE%: it holds your user profile or Windows\.\r\n$/);
});

test("the data folder is KAIROS_SUPPORT or the default, always a full path on a drive", () => {
  const at = (env) => dataFolder(env, "C:\\Users\\u", "win32");
  assert.equal(at({ KAIROS_SUPPORT: "D:\\Kairos data" }), "D:\\Kairos data");
  for (const env of [{ KAIROS_SUPPORT: "" }, {}]) assert.match(at({ ...env, LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }), /^C:\\Users\\u\\AppData\\Local[\\/]KairosFork$/);
  for (const path of ["Kairos", ".", "C:Kairos", "\\Kairos", "\\\\server\\share\\Kairos", "\\\\.\\C:\\Kairos", "\\\\?\\C:\\Kairos", "/Kairos"]) assert.throws(() => at({ KAIROS_SUPPORT: path }), /full path/, path);
  assert.throws(() => at({ LOCALAPPDATA: "" }), /full path/);
});

test("no token, no control character and no user name reaches the text or the log", (t) => {
  const pc = fakeWindows(t).installed();
  pc.system.schtasks = ((schtasks) => (args) => (args[0] === "/Delete" ? { code: 1, out: `Zugriff verweigert für Jörg\n${TOKEN}` } : schtasks(args)))(pc.system.schtasks);
  const failed = run(pc, { force: true });
  assert.equal(failed.code, EXIT.incomplete);
  const log = pc.read("logs", "uninstall.log");
  for (const shown of [text(pc, failed), log, text(pc, { ...failed, refused: true, reason: `x\r\n${pc.support} ${TOKEN}` }), text(pc, { ...failed, unknown: [`${TOKEN}\n\u001b[31mred`] })]) {
    assert.ok(!shown.includes(TOKEN) && !shown.includes("\u001b"));
    assert.match(shown, /^[\x20-\x7e\r\n]*$/);
    assert.ok(shown.split("\r\n").every((line) => !line.includes("\n")));
    assert.ok(!shown.includes("??"), "a line break in a message becomes a space");
    assert.ok(!shown.includes(pc.home));
  }
});

test("the log is not written through a link", (t) => {
  const pc = fakeWindows(t).installed();
  const target = join(pc.base, "precious.txt");
  writeFileSync(target, "mine");
  mkdirSync(pc.path("logs"), { recursive: true });
  plantLink(t, target, pc.path("logs", "uninstall.log"));
  assert.equal(run(pc).code, EXIT.done);
  assert.equal(readFileSync(target, "utf8"), "mine");
});

test("the log is not written into a folder outside, and it does not grow for ever", (t) => {
  const pc = fakeWindows(t).installed();
  const outside = join(pc.base, "work");
  mkdirSync(outside);
  pc.link("logs", outside);
  assert.equal(run(pc).code, EXIT.done);
  assert.deepEqual(readdirSync(outside), []);
  const other = fakeWindows(t, { files: { "logs/uninstall.log": "x".repeat(300 * 1024) } }).installed();
  run(other);
  assert.ok(statSync(other.path("logs", "uninstall.log")).size < 10_000);
});

test("an open app window is named, because it starts the services again", (t) => {
  const pc = fakeWindows(t).installed();
  pc.start({ exe: `C:\\Users\\u\\AppData\\Local\\Programs\\${IDENTITY.product}\\${IDENTITY.binary}.exe` });
  assert.match(text(pc, run(pc)), /Note: The window of Kairos Fork was open\./);
});

test("family trees do not mix up ids that were used twice", () => {
  const row = (ProcessId, ParentProcessId, ms) => ({ ProcessId, ParentProcessId, Started: filetime(ms) });
  const rows = [row(1, 0, 10), row(2, 1, 20), row(3, 2, 30), row(4, 1, 5), row(5, 6, 50), row(6, 5, 50), row(7, 7, 1), { ProcessId: 8, ParentProcessId: 1, Started: null }];
  assert.deepEqual(descendants(rows, [rows[0]]).map((one) => one.ProcessId), [2, 3]);
  assert.deepEqual(ancestors(rows, 3).map((one) => one.ProcessId), [3, 2, 1]);
  assert.deepEqual(ancestors(rows, 4).map((one) => one.ProcessId), [4], "its parent is younger, so it is not its parent");
  assert.deepEqual(ancestors(rows, 5).length, 2, "a circle ends");
  assert.deepEqual(ancestors(rows, 99), []);
});

test("a turn record is believed only when id, program and start time fit", (t) => {
  const pc = fakeWindows(t);
  const made = pc.clock - 600_000;
  const pid = pc.chat("t1");
  const row = (over = {}) => ({ ProcessId: pid, Name: "claude.exe", ExecutablePath: "C:\\Tools\\claude.exe", CommandLine: "claude -p", Started: filetime(pc.clock), ...over });
  assert.equal(chatTurns(pc.support, [row()]).length, 1);
  for (const over of [{ ProcessId: pid + 1 }, { ExecutablePath: "C:\\Tools\\other.exe" }, { Started: filetime(made) }, { Started: filetime(pc.clock + 600_000) }, { Started: null }, { Started: "" }]) assert.deepEqual(chatTurns(pc.support, [row(over)]), []);
  // A record that leads out of the folder with the turns.
  rmSync(pc.path("qchat", "conversations", "c-t1.json"));
  pc.put("elsewhere/stdout.log");
  pc.put("qchat/conversations/odd.json", JSON.stringify({ turn: { turn_id: "../../elsewhere", pid, executable: "C:\\Tools\\claude.exe" } }));
  assert.deepEqual(chatTurns(pc.support, [row()]), []);
  assert.deepEqual(chatTurns(join(pc.support, "none"), [row()]), []);
});

test("sizes are in words, and an unfinished count says so", () => {
  assert.deepEqual([[0, true], [1023, true], [1536, true], [20 * 1024 ** 2, true], [3 * 1024 ** 4, false]].map(([bytes, complete]) => sizeText({ bytes, complete })), ["0 bytes", "1023 bytes", "1.5 KB", "20 MB", "more than 3.0 TB"]);
});

/** The command line of the app's uninstaller, on the PC in memory. Its folder is a Linux path here, so it is given; with `env` the command finds it itself. */
const command = (pc, flags, env) => uninstallCommand(flags, { scriptPath: join(pc.payload, "bin", "kairos-services.js"), env: env ?? pc.env, home: pc.home, platform: "win32", support: env ? undefined : pc.support, system: pc.system });

test("the command prints one JSON object, or lines with --text, and its exit code is the report's", (t) => {
  const pc = fakeWindows(t, { files: DATA }).installed();
  pc.agent("s1");
  const refused = command(pc, []);
  assert.equal(refused.code, 3);
  assert.deepEqual([JSON.parse(refused.output).refused, JSON.parse(refused.output).running], [true, 1]);
  const done = command(pc, ["--drain", "--text"]);
  assert.equal(done.code, 0);
  assert.match(done.output, /^Kairos Fork: uninstall\r\n[\x20-\x7e\r\n]*Done\.\r\n$/);
  assert.equal(command(pc, ["--purge-data", "--force", "--drain"]).code, 0);
  assert.ok(!existsSync(pc.support));
});

test("a misspelled option changes nothing and ends with 2", (t) => {
  const pc = fakeWindows(t).installed();
  for (const flags of [["--purge"], ["--force", "--Drain"], ["--text", "C:\\"], ["--support", "C:\\Users"], [""]]) {
    const { code, output } = command(pc, flags);
    assert.equal(code, 2, flags.join(" "));
    assert.match(output, /unknown option/);
  }
  assert.equal(pc.tasks.size, 2);
});

test("the user's services are removed only with the user's own data folder", (t) => {
  const pc = fakeWindows(t).installed();
  const other = { ...pc.env, KAIROS_SUPPORT: "D:\\Kairos data" };
  const refused = command(pc, ["--force", "--text"], other);
  assert.equal(refused.code, 2);
  assert.match(refused.output, /^Kairos Fork: uninstall\r\nNot possible: support folder D:\\Kairos data is not the user's default; set KAIROS_SERVICE_LABEL_PREFIX/);
  assert.equal(command(pc, [], { ...other, KAIROS_SERVICE_LABEL_PREFIX: IDENTITY.identifier }).code, 2, "the default names under another setting");
  assert.equal(command(pc, [], { ...other, KAIROS_SERVICE_LABEL_PREFIX: "dev.drill" }).code, 0);
  assert.equal(pc.tasks.size, 2, "a drill has its own tasks");
});

test("an error nobody expected ends with 1, in the same two forms", (t) => {
  const pc = fakeWindows(t).installed();
  pc.system.schtasks = () => { throw new Error(`broken ${TOKEN}`); };
  const { code, output } = command(pc, ["--text"]);
  assert.deepEqual([code, output], [1, "Kairos Fork: uninstall\r\nStopped: broken <removed>.\r\n"]);
  assert.equal(JSON.parse(command(pc, []).output).ok, false);
});

test("without Task Scheduler nothing is changed", (t) => {
  const pc = fakeWindows(t).installed();
  pc.system.schtasks = () => ({ code: 1, out: "ERROR: The service is not running.\nmore" });
  const { code, output } = command(pc, ["--force", "--purge-data", "--text"]);
  assert.equal(code, 1);
  assert.match(output, /Stopped: Task Scheduler does not answer \(ERROR: The service is not running\.\)\. Nothing was changed\./);
  assert.ok(pc.has("run", "ksp.token"));
});

// The payload's copy, started as the uninstaller starts it. On Windows it would act on this PC, so there only the refusal of a bad option is asked for.
test("the copy in the payload has every file it needs", (t) => {
  const pc = fakeWindows(t);
  placeKairosServices(pc.payload);
  const flags = process.platform === "win32" ? ["--no-such-option"] : [];
  const result = spawnSync(process.execPath, [join(pc.payload, "bin", "kairos-services.js"), "uninstall", ...flags, "--text"], { encoding: "utf8", env: { ...process.env, ...pc.env }, timeout: 30_000 });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stdout, process.platform === "win32" ? /unknown option/ : /Not possible: uninstall is for Windows only\. Use kairos-services remove here\./);
});
