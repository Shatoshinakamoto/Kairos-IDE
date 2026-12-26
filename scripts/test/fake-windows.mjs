// A Windows PC in memory for the tests of schtasks.mjs and uninstall.mjs: Task Scheduler, processes with
// parents, start times and job objects, files that another program holds open, a clock that runs only when
// somebody waits, and `kairos session list|terminate`. The data folder is a real temporary folder.
//
// Inputs: the test context, for cleaning up. Outputs: the injected `system` object and handles to change the
// PC during a test. Trust boundary: none; it starts no program and changes nothing outside its folder.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { IDENTITY } from "../fork-identity.mjs";
import * as manager from "../service-manager/schtasks.mjs";
import { LABELS } from "../service-units.mjs";

const SID = "S-1-5-21-1-2-3-1001";
const missing = { code: 1, out: "ERROR: The system cannot find the file specified." };
const ok = (out = "") => ({ code: 0, out });
const fail = (code) => { throw Object.assign(new Error(`${code}: a message that must never be shown`), { code }); };
/** The kind of random text that both token files hold. */
export const TOKEN = "f00dfeed".repeat(8);
/** Windows' own count of time: 100 ns since 1601. */
export const filetime = (ms) => String((BigInt(Math.round(ms)) + 11_644_473_600_000n) * 10_000n);
const key = (path) => path.replaceAll("/", "\\").toLowerCase();

/** @returns the PC. `files` are relative to the data folder; a text ends up in the file. */
export function fakeWindows(t, { files = {} } = {}) {
  const base = mkdtempSync(join(tmpdir(), "kairos-windows-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "Users", "Jörg"), local = join(home, "AppData", "Local");
  const env = { USERPROFILE: home, LOCALAPPDATA: local, APPDATA: join(home, "AppData", "Roaming"), SystemRoot: "C:\\Windows" };
  const support = join(local, IDENTITY.supportFolder), payload = join(local, "Programs", IDENTITY.product, "daemon");
  mkdirSync(local, { recursive: true });

  const pc = {
    base, home, env, support, payload, labels: LABELS, manager,
    tasks: new Map(), processes: new Map(), sessions: [], locked: new Set(), calls: [], ended: [], kairosCalls: [],
    endWorks: true, // schtasks /End ends the service too
    unkillable: new Set(), // process ids that Kill does not end
    deaf: false, // kairosd runs, but does not answer
    stubborn: false, // agents do not end when they are asked
    listFails: null, // the answer instead of the list of processes
    listTakes: 0, // how long one list of processes takes, in ms
    clock: Date.now(), nextPid: 100,

    path: (...parts) => join(support, ...parts),
    put(name, text = "x") { const path = join(support, name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); return path; },
    has: (...parts) => existsSync(join(support, ...parts)),
    read: (...parts) => readFileSync(join(support, ...parts), "utf8"),
    link(name, target) { mkdirSync(dirname(join(support, name)), { recursive: true }); symlinkSync(target, join(support, name), "junction"); },

    /** Starts a process. `job` is the id of the process whose end takes this one with it. */
    start({ exe, args = [], parent = 4, job = null, at = pc.clock, pid = pc.nextPid, command }) {
      pc.nextPid = Math.max(pc.nextPid, pid) + 1;
      pc.processes.set(pid, { pid, parent, job, exe, started: filetime(at), command: command ?? [exe, ...args].map(manager.quoteArgument).join(" ") });
      return pid;
    },
    end(pid) {
      if (!pc.processes.delete(pid)) return;
      pc.sessions = pc.sessions.filter((session) => session.pid !== pid);
      for (const child of [...pc.processes.values()]) if (child.job === pid) pc.end(child.pid);
    },
    unit: (unit) => manager.status(unit, { support, labels: LABELS, env, system }).pid,

    /** A program copy in runtime\, as staging leaves it. */
    runtime(version) {
      for (const file of ["node/bin/node.exe", "bin/kairos-pty.exe", "bin/kairos-services.js", "kairosd/main.js", "manifest.json"]) pc.put(join("runtime", version, file), file);
      return join(support, "runtime", version);
    },
    /** Both services installed and running, as after the first start of the app. */
    installed({ version = "0.1.0-fork.5+abc", host = version } = {}) {
      for (const name of ["ksp.token", "pty.token"]) pc.put(join("run", name), TOKEN);
      for (const [unit, named] of [["host", host], ["coordinator", version]]) {
        const ctx = { support, runtime: pc.runtime(named), labels: LABELS, env, system };
        manager.install(unit, ctx);
        manager.start(unit, ctx);
      }
      system.schtasks(["/Run", "/TN", LABELS.host]);
      return pc;
    },
    /** An agent in a terminal: a process in the host's job, with a child of its own. */
    agent(id) {
      const host = pc.unit("host"), pid = pc.start({ exe: "C:\\Tools\\claude.exe", parent: host, job: host });
      pc.start({ exe: "C:\\Tools\\git.exe", parent: pid, job: host });
      pc.sessions.push({ session_id: id, state: "running", pid });
      return pid;
    },
    /** A chat turn, as kairosd records it (services/kairosd/src/qchat). Its process is a child of kairosd, in no job. */
    chat(id, { exe = "C:\\Tools\\claude.exe", args = ["-p"], executable = exe, at } = {}) {
      pc.put(join("qchat", "turns", id, "stdout.log"));
      pc.clock = Math.max(pc.clock, Date.now()); // The file is real, so its time is too.
      const pid = pc.start({ exe, args, parent: pc.unit("coordinator") ?? 4, at: at ?? pc.clock });
      pc.put(join("qchat", "conversations", `c-${id}.json`), JSON.stringify({ turn: { turn_id: id, pid, executable, started_at: "now" } }));
      return pid;
    },
  };

  const runs = (name) => [...pc.processes.values()].find((row) => row.task === name);
  const run = (name) => {
    const task = pc.tasks.get(name);
    if (!task.on || runs(name)) return;
    const command = /<Arguments>--headless ([^<]*)<\/Arguments>/.exec(task.xml)[1].replaceAll("&amp;", "&");
    const pid = pc.start({ exe: manager.splitCommandLine(command)[0], command });
    pc.processes.get(pid).task = name;
  };
  // The list always holds Windows itself and the program that asks.
  const own = () => ({ pid: system.pid, parent: 4, exe: join(payload, "node", "bin", "node.exe"), started: filetime(pc.clock), command: "node.exe kairos-services.js uninstall" });
  const rows = () => [{ pid: 4, parent: 0, exe: "System", started: filetime(0), command: null }, ...(pc.processes.has(system.pid) ? [] : [own()]), ...pc.processes.values()].map((row) => ({ ProcessId: row.pid, ParentProcessId: row.parent, Name: row.exe.split(/[\\/]/).at(-1), ExecutablePath: row.exe, CommandLine: row.command, Started: row.started }));
  const kill = (pid, started) => {
    const row = pc.processes.get(pid);
    if (row?.started !== started) return;
    pc.ended.push(pid);
    if (!pc.unkillable.has(pid)) pc.end(pid);
  };
  /** Windows deletes and renames no program file that runs, and no file that somebody holds open. */
  const guard = (path) => {
    const inside = (other) => key(other) === key(path) || key(other).startsWith(`${key(path)}\\`);
    if ([...pc.locked].some(inside)) fail("EBUSY");
    if ([...pc.processes.values()].some((row) => inside(row.exe))) fail("EPERM");
  };

  const system = pc.system = {
    pid: 8, // The command's own process, started from the program folder and not below anything of ours.
    now: () => pc.clock,
    pause(ms) {
      const minute = Math.floor(pc.clock / 60_000);
      pc.clock += ms;
      // The coordinator's trigger fires every minute.
      if (Math.floor(pc.clock / 60_000) > minute && pc.tasks.has(LABELS.coordinator)) run(LABELS.coordinator);
    },
    whoami: () => ok(`"pc\\u","${SID}"`),
    schtasks(args) {
      const name = args[args.indexOf("/TN") + 1], task = pc.tasks.get(name);
      pc.calls.push(`${args[0]} ${args.at(-1)}`);
      if (args.includes("/FO")) return ok();
      if (args[0] === "/Create") { pc.tasks.set(name, { xml: readFileSync(args[args.indexOf("/XML") + 1]).toString("utf16le").slice(1), on: true }); return ok(); }
      if (!task) return missing;
      // schtasks writes in the console's code page, so letters outside ASCII are damaged for a reader of UTF-8.
      if (args.at(-1) === "/XML") return ok(task.xml.replace(/[^ -~\r\n\t]/g, "\ufffd"));
      if (args.at(-1) === "/DISABLE") task.on = false;
      if (args.at(-1) === "/ENABLE") task.on = true;
      if (args[0] === "/Run") run(name);
      if (args[0] === "/End" && pc.endWorks && runs(name)) pc.end(runs(name).pid);
      if (args[0] === "/Delete") pc.tasks.delete(name);
      return ok();
    },
    processes: () => { pc.clock += pc.listTakes; return pc.listFails ?? ok(JSON.stringify(rows().filter((row) => /^(?:node|kairos-pty)\.exe$/i.test(row.Name)))); },
    allProcesses: () => { pc.clock += pc.listTakes; return pc.listFails ?? ok(JSON.stringify(rows())); },
    kill,
    endProcesses: (list) => manager.endScript(list) && list.forEach(({ pid, started }) => kill(pid, started)),
    kairos(args, runtimes) {
      pc.kairosCalls.push({ args, runtimes });
      if (pc.deaf || !pc.unit("coordinator")) return { code: 5, out: "" };
      if (args[1] === "terminate") { const found = pc.sessions.find((one) => one.session_id === args[2]); if (found && !pc.stubborn) pc.end(found.pid); return ok(); }
      return ok(JSON.stringify({ sessions: [...pc.sessions.map(({ session_id, state }) => ({ session_id, state })), { session_id: "old", state: "exited" }] }));
    },
    files: {
      unlink: (path) => { guard(path); unlinkSync(path); },
      rmdir: (path) => { guard(path); rmdirSync(path); },
      rename: (from, to) => { guard(from); renameSync(from, to); },
    },
  };
  for (const [name, text] of Object.entries(files)) pc.put(name, text);
  return pc;
}
