// KAI-240 lane 3: the Windows service manager over a fake Task Scheduler. The XML, the
// quoting and the order of the calls are checked; no real schtasks has read them.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseEnv } from "node:util";
import { IDENTITY } from "../fork-identity.mjs";
import * as schtasks from "../service-manager/schtasks.mjs";
import { LABELS } from "../service-units.mjs";

const SID = "S-1-5-21-1-2-3-1001";
const raw = String.raw;

/** A scheduler that knows its tasks and which of them run. */
function setup(t) {
  const support = mkdtempSync(join(tmpdir(), "kairos-schtasks-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  const tasks = new Map(), running = new Map(), calls = [], killed = [];
  const ok = { code: 0, out: "" }, missing = { code: 1, out: "ERROR: The system cannot find the file specified." };
  const state = { endWorks: true, killWorks: true, refuse: null, off: new Set() };
  const ctx = {
    support, runtime: join(support, "runtime", "cli-1"), labels: LABELS, env: { SystemRoot: raw`C:\Windows` },
    system: {
      whoami: () => ({ code: 0, out: `"pc\\u","${SID}"` }),
      processes: () => ({ code: 0, out: JSON.stringify([...running].map(([ProcessId, CommandLine]) => ({ ProcessId, CommandLine }))) }),
      kill: (pid) => { killed.push(pid); if (state.killWorks) running.delete(pid); },
      schtasks: (args) => {
        const name = args[args.indexOf("/TN") + 1];
        calls.push(`${args[0]} ${name}`);
        if (args[0] === "/Create") {
          const bytes = readFileSync(args[args.indexOf("/XML") + 1]);
          assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe], "UTF-16 with a byte order mark");
          tasks.set(name, bytes.toString("utf16le").slice(1));
          return ok;
        }
        if (!tasks.has(name)) return missing;
        if (state.refuse === args.at(-1) || state.refuse === args[0]) return { code: 1, out: "ERROR: Access is denied." };
        if (args.at(-1) === "/DISABLE") state.off.add(name);
        if (args.at(-1) === "/ENABLE") state.off.delete(name);
        if (args.at(-1) === "/XML") return { code: 0, out: tasks.get(name) };
        const unit = name === LABELS.host ? "host" : "coordinator";
        const pid = unit === "host" ? 71 : 70;
        if (args[0] === "/Run" && !running.has(pid)) running.set(pid, commandOf(tasks.get(name)));
        if (args[0] === "/End" && state.endWorks) running.delete(pid);
        if (args[0] === "/Delete") tasks.delete(name);
        return ok;
      },
    },
  };
  return { ctx, tasks, running, calls, killed, state };
}
const commandOf = (text) => /<Arguments>--headless ([^<]*)<\/Arguments>/.exec(text)[1].replaceAll("&amp;", "&");

test("an argument survives Windows quoting, whatever it holds", () => {
  assert.equal(schtasks.quoteArgument(raw`C:\a b\\`), raw`"C:\a b\\\\"`);
  assert.equal(schtasks.quoteArgument('say "hi"'), raw`"say \"hi\""`);
  const hard = ["", "plain", "a b", raw`C:\dir\ `, raw`C:\dir\\`, raw`\"`, raw`\\"x`, 'a"b c"', "tab\there", raw`\\.\pipe\kairos`];
  assert.deepEqual(schtasks.splitCommandLine(hard.map(schtasks.quoteArgument).join(" ")), hard);
  assert.deepEqual(schtasks.splitCommandLine(raw`C:\x\node.exe  a\b "c d"`), [raw`C:\x\node.exe`, raw`a\b`, "c d"]);
});

test("the coordinator starts at this user's logon, without elevation, a time limit or a window", (t) => {
  const { ctx } = setup(t);
  const text = schtasks.render("coordinator", ctx);
  assert.match(text, new RegExp(`<LogonTrigger><Enabled>true</Enabled><UserId>${SID}</UserId></LogonTrigger>`));
  assert.match(text, /<Interval>PT1M<\/Interval>/);
  assert.match(text, /<LogonType>InteractiveToken<\/LogonType><RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(text, /<MultipleInstancesPolicy>IgnoreNew</);
  assert.match(text, /<ExecutionTimeLimit>PT0S</);
  assert.match(text, /<Command>C:\\Windows\\System32\\conhost\.exe<\/Command>/);
  const args = schtasks.splitCommandLine(commandOf(text));
  assert.match(args[0], /\\node\\bin\\node\.exe$/);
  assert.match(args[1], /^--env-file=.*\\run\\kairosd\.env$/);
  assert.match(args[2], /\\kairosd\\main\.js$/);
  assert.equal(args[3], "--support");
});

test("the host has no trigger and serves the pipe kairosd looks for", (t) => {
  const { ctx } = setup(t);
  const text = schtasks.render("host", ctx);
  assert.match(text, /<Triggers><\/Triggers>/);
  const id = readFileSync(join(ctx.support, "run", "install.id"), "utf8");
  assert.match(id, /^[0-9a-f]{32}$/, "the form kairosd's readOrCreateSecret accepts");
  const args = schtasks.splitCommandLine(commandOf(text));
  assert.equal(args[args.indexOf("--endpoint") + 1], `\\\\.\\pipe\\${IDENTITY.pipePrefix}-pty-${id}`);
  assert.match(args[args.indexOf("--node-path") + 1], /node\.exe$/);
  assert.equal(args[args.indexOf("--model") + 1], "process");
  assert.equal(schtasks.render("host", ctx), text, "a second render keeps the id");
  assert.deepEqual(schtasks.endpoints(ctx), { host: `\\\\.\\pipe\\${IDENTITY.pipePrefix}-pty-${id}`, ksp: `\\\\.\\pipe\\${IDENTITY.pipePrefix}-ksp-${id}` });
  assert.equal(schtasks.endpoints({ support: join(ctx.support, "none") }), null);
});

test("a path with & and % is escaped, and the runtime is read back from the definition", (t) => {
  const { ctx } = setup(t);
  for (const unit of ["host", "coordinator"]) {
    const text = schtasks.render(unit, { ...ctx, runtime: "C:/Users/A & B%x%/Kairos/runtime/cli-1" });
    assert.ok(text.includes("A &amp; B%x%"));
    assert.equal(schtasks.runtimeOf(text), raw`C:\Users\A & B%x%\Kairos\runtime\cli-1`);
  }
  assert.equal(schtasks.runtimeOf("<Task/>"), null);
});

test("kairosd gets the host's start command through a file Node reads", (t) => {
  const { ctx } = setup(t);
  schtasks.install("coordinator", ctx);
  const env = parseEnv(readFileSync(join(ctx.support, "run", "kairosd.env"), "utf8"));
  assert.deepEqual(JSON.parse(env.KAIROS_PTY_START_COMMAND), [raw`C:\Windows\System32\schtasks.exe`, "/Run", "/TN", LABELS.host]);
});

test("install, start, report, stop and remove", (t) => {
  const { ctx, tasks, calls } = setup(t);
  for (const unit of ["host", "coordinator"]) {
    assert.deepEqual([schtasks.status(unit, ctx).loaded, schtasks.status(unit, ctx).pid], [false, null]);
    assert.equal(schtasks.install(unit, ctx), schtasks.file(unit, ctx));
    schtasks.start(unit, ctx);
    assert.equal(tasks.get(LABELS[unit]), readFileSync(schtasks.file(unit, ctx), "utf8"));
  }
  assert.equal(schtasks.status("host", ctx).pid, null, "the host is only registered");
  assert.equal(schtasks.status("coordinator", ctx).pid, 70);
  assert.ok(schtasks.status("coordinator", ctx).output.includes("\\runtime\\cli-1\\kairosd\\main.js"), "the output names the running runtime");
  schtasks.kick("host", ctx);
  assert.equal(schtasks.status("host", ctx).pid, 71);
  calls.length = 0;
  schtasks.stop("coordinator", ctx);
  assert.deepEqual(calls.filter((call) => !call.startsWith("/Query")).map((call) => call.split(" ")[0]), ["/Change", "/End", "/Delete"]);
  assert.ok(existsSync(join(ctx.support, "run", "kairosd.clean-stop")), "the next start is not counted as after a crash");
  assert.deepEqual([schtasks.status("coordinator", ctx).loaded, schtasks.status("host", ctx).pid], [false, 71]);
  schtasks.stop("coordinator", ctx);
  schtasks.remove("coordinator", ctx);
  assert.equal(existsSync(schtasks.file("coordinator", ctx)), false);
});

test("a service that outlives its task is ended, and only that one", (t) => {
  const { ctx, state, killed, running } = setup(t);
  for (const unit of ["host", "coordinator"]) { schtasks.install(unit, ctx); schtasks.start(unit, ctx); schtasks.kick(unit, ctx); }
  running.set(99, raw`"C:\other\node.exe" "C:\other\kairosd\main.js" --support "C:\other"`);
  state.endWorks = false;
  schtasks.stop("coordinator", ctx);
  assert.deepEqual(killed, [70]);
  assert.deepEqual([...running.keys()].sort(), [71, 99]);
});

test("an unreadable process list is an error, never 'not running'", (t) => {
  const { ctx } = setup(t);
  ctx.system.processes = () => ({ code: 1, out: "denied" });
  assert.throws(() => schtasks.status("host", ctx), /cannot list processes: denied/);
});

test("a refused registration names the command and the reason", (t) => {
  const { ctx } = setup(t);
  schtasks.install("coordinator", ctx);
  ctx.system.schtasks = () => ({ code: 1, out: "ERROR: Access is denied." });
  assert.throws(() => schtasks.start("coordinator", ctx), /\/Create .* failed \(1\): ERROR: Access is denied/);
  assert.deepEqual(schtasks.available(ctx), { ok: false, reason: "Task Scheduler does not answer (ERROR: Access is denied.)" });
});

/** A clock that only the manager's own waiting moves. */
function clock(ctx) {
  let time = 0;
  Object.assign(ctx.system, { now: () => time, pause: (ms) => { time += ms; } });
}

test("a stop that takes too long switches the task on again and says so", (t) => {
  const { ctx, state, tasks, running } = setup(t);
  clock(ctx);
  schtasks.install("coordinator", ctx);
  schtasks.start("coordinator", ctx);
  Object.assign(state, { endWorks: false, killWorks: false });
  assert.throws(() => schtasks.stop("coordinator", ctx), /\(process 70\) did not stop\. Its task is switched on again$/);
  assert.ok(tasks.has(LABELS.coordinator) && running.has(70));
  assert.equal(state.off.size, 0, "the logon and every-minute triggers work again");
  assert.equal(existsSync(join(ctx.support, "run", "kairosd.clean-stop")), false, "kairosd still runs, so its next crash counts");
  state.refuse = "/ENABLE";
  assert.throws(() => schtasks.stop("coordinator", ctx), /Its task is still there and switched off$/);
  state.refuse = null;
  assert.equal(schtasks.enable("coordinator", ctx), true);
  assert.equal(state.off.size, 0);
});

test("the stop's time limit counts the time that each look at the processes takes", (t) => {
  const { ctx, state, killed } = setup(t);
  let time = 0, looks = 0;
  Object.assign(ctx.system, { now: () => time, pause: (ms) => { time += ms; } });
  const processes = ctx.system.processes;
  ctx.system.processes = () => { time += 5_000; looks += 1; return processes(); };
  schtasks.install("coordinator", ctx);
  schtasks.start("coordinator", ctx);
  Object.assign(state, { endWorks: false, killWorks: false });
  assert.throws(() => schtasks.stop("coordinator", ctx), /did not stop/);
  assert.ok(looks <= 5, `${looks} looks of 5 s each`);
  assert.ok(killed.length > 0);
});

test("a task that Windows does not delete is not left switched off", (t) => {
  const { ctx, state, tasks } = setup(t);
  clock(ctx);
  schtasks.install("coordinator", ctx);
  schtasks.start("coordinator", ctx);
  state.refuse = "/Delete";
  // The fake refuses by the first word, and /Delete ends with /F.
  assert.throws(() => schtasks.stop("coordinator", ctx), /\/Delete .* Access is denied\.\. Its task is switched on again/);
  assert.ok(tasks.has(LABELS.coordinator) && state.off.size === 0);
  assert.ok(existsSync(join(ctx.support, "run", "kairosd.clean-stop")), "kairosd was stopped on purpose");
});

test("a process is ended by its id and its start time together", (t) => {
  const { ctx, state } = setup(t);
  clock(ctx);
  schtasks.install("coordinator", ctx);
  schtasks.start("coordinator", ctx);
  state.endWorks = false;
  const { processes, kill } = ctx.system, ended = [];
  ctx.system.processes = () => ({ code: 0, out: JSON.stringify(JSON.parse(processes().out).map((row) => ({ ...row, Started: "133790000000000001" }))) });
  ctx.system.kill = (pid, started) => { ended.push([pid, started]); kill(pid); };
  schtasks.stop("coordinator", ctx);
  assert.deepEqual(ended, [[70, "133790000000000001"]]);
});

test("the command that ends processes takes digits only and asks for the start time again", () => {
  const script = schtasks.endScript([{ pid: 4711, started: "133790000000000001" }, { pid: 12, started: "5" }]);
  assert.match(script, /@\('4711:133790000000000001','12:5'\)/);
  assert.ok(script.indexOf("$p.Handle") < script.indexOf("CreationDate") && script.indexOf("CreationDate") < script.indexOf("$p.Kill()"), "handle first, then the question, then the end");
  for (const bad of [{ pid: "1);calc;(", started: "1" }, { pid: 0, started: "1" }, { pid: 4, started: "1" }, { pid: -7, started: "1" }, { pid: 1.5, started: "1" }, { pid: 77, started: "1');calc;('" }, { pid: 77, started: "" }, { pid: 77, started: null }, { pid: 77 }]) {
    assert.throws(() => schtasks.endScript([bad]), /no known start time/, JSON.stringify(bad));
  }
});

test("an unreadable list of processes is an error that repeats no command line", (t) => {
  const { ctx } = setup(t);
  ctx.system.processes = () => ({ code: 0, out: "#< CLIXML" });
  assert.throws(() => schtasks.status("host", ctx), /cannot read the list of processes/);
  for (const answer of [{ code: 0, out: "secret-prompt" }, { code: 1, out: "secret-prompt" }]) {
    ctx.system.allProcesses = () => answer;
    assert.throws(() => schtasks.listProcesses(ctx), (error) => /list/.test(error.message) && !error.message.includes("secret"));
  }
  ctx.system.allProcesses = () => ({ code: 0, out: '{"ProcessId":5}' });
  assert.deepEqual(schtasks.listProcesses(ctx), [{ ProcessId: 5 }], "PowerShell writes a list of one as an object");
});

test("PowerShell ends with an error when a query fails, and does not get the modules of PowerShell 7", () => {
  const { args, env } = schtasks.powershellCall("Get-Something", { Path: "C:\\x", PSModulePath: raw`C:\Program Files\PowerShell\7\Modules`, psmodulepath: "y" });
  assert.match(args.at(-1), /^\$ErrorActionPreference='Stop';.*;Get-Something$/, "without 'Stop' a failed query prints [] and ends with 0");
  assert.deepEqual(env, { Path: "C:\\x" });
});

test("a restricted PowerShell still gives the list, but not for a folder whose letters it damages", (t) => {
  const { ctx } = setup(t);
  assert.match(schtasks.processList(), /^try\{\[Console\]::OutputEncoding=[^}]*\}catch\{'\?'\};ConvertTo-Json/);
  ctx.system.processes = ctx.system.allProcesses = () => ({ code: 0, out: '?\r\n[{"ProcessId":5,"CommandLine":"J\ufffdrg"}]' });
  assert.deepEqual(schtasks.listProcesses(ctx).map((row) => row.ProcessId), [5]);
  assert.equal(schtasks.status("host", ctx).pid, null);
  const special = { ...ctx, support: raw`C:\Users\Jörg\AppData\Local\KairosFork` };
  for (const read of [schtasks.listProcesses, (one) => schtasks.status("host", one)]) assert.throws(() => read(special), /PowerShell is restricted/, "not found would mean not running");
});

test("an empty answer is an error too", (t) => {
  const { ctx } = setup(t);
  for (const read of [schtasks.listProcesses, (one) => schtasks.status("host", one)]) {
    ctx.system.processes = ctx.system.allProcesses = () => ({ code: 0, out: "" });
    assert.throws(() => read(ctx), /cannot read the list of processes/);
  }
});

test("a service is found whatever way its data folder is written", (t) => {
  const { ctx } = setup(t);
  schtasks.install("coordinator", ctx);
  schtasks.start("coordinator", ctx);
  for (const support of [`${ctx.support}/`, ctx.support.replaceAll("/", "\\"), `${ctx.support.toUpperCase()}\\`]) {
    assert.equal(schtasks.findProcess("coordinator", { ...ctx, support }, ctx.system.processes().out)?.pid, 70, support);
  }
});

test("on a PC where one look takes longer than the limit, the service is ended before anybody gives up", (t) => {
  const { ctx, state, killed } = setup(t);
  let time = 0;
  const processes = ctx.system.processes;
  Object.assign(ctx.system, { now: () => time, pause: (ms) => { time += ms; }, processes: () => { time += 20_000; return processes(); } });
  schtasks.install("coordinator", ctx);
  schtasks.start("coordinator", ctx);
  state.endWorks = false;
  schtasks.stop("coordinator", ctx);
  assert.deepEqual(killed, [70]);
});

test("a damaged task of another program does not look like a missing Task Scheduler", (t) => {
  const { ctx } = setup(t);
  const { schtasks: answer } = ctx.system;
  ctx.system.schtasks = (args) => (args.includes("/FO") ? { code: 1, out: "ERROR: The task image is corrupt or has been tampered with." } : answer(args));
  assert.equal(schtasks.available(ctx).ok, false, "without a task of ours nothing is proven");
  schtasks.install("host", ctx);
  schtasks.start("host", ctx);
  assert.deepEqual(schtasks.available(ctx), { ok: true, reason: null });
});

// The only test that runs the real commands. It touches nothing but a Node that it starts itself.
test("the real PowerShell lists processes and ends one only with the right start time", { skip: process.platform !== "win32" && "Windows only" }, async (t) => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)", "--", "ä ö"], { stdio: "ignore", windowsHide: true });
  t.after(() => child.kill());
  await once(child, "spawn");
  const find = () => schtasks.listProcesses({}).find((row) => row.ProcessId === child.pid);
  const row = find();
  assert.equal(row.ParentProcessId, process.pid);
  assert.match(row.CommandLine, /ä ö/);
  assert.match(row.Started, /^\d+$/);
  schtasks.endProcesses([{ pid: child.pid, started: String(BigInt(row.Started) + 10n) }], {});
  assert.ok(find(), "another start time: another process");
  schtasks.endProcesses([{ pid: child.pid, started: row.Started }], {});
  assert.equal(find(), undefined);
  assert.deepEqual(schtasks.available({}), { ok: true, reason: null });
});

test("the runtime of a registered task is known when its file is gone", (t) => {
  const { ctx } = setup(t);
  assert.equal(schtasks.registeredRuntime("coordinator", ctx), null);
  schtasks.install("coordinator", ctx);
  schtasks.start("coordinator", ctx);
  schtasks.remove("coordinator", ctx);
  assert.match(schtasks.registeredRuntime("coordinator", ctx), /\\runtime\\cli-1$/);
});

test("a damaged install id is taken back from the host's task, made new only when it is blank, and else named", (t) => {
  const { ctx } = setup(t);
  const path = join(ctx.support, "run", "install.id"), read = () => readFileSync(path, "utf8");
  schtasks.install("host", ctx);
  const id = read();
  for (const damage of ["", "\0".repeat(32), "half", `${id}\n`]) {
    writeFileSync(path, damage);
    assert.throws(() => schtasks.endpoints(ctx), /install\.id is damaged/, "no pipe name is made from it");
    schtasks.repair(ctx);
    assert.equal(read(), id, JSON.stringify(damage));
  }
  rmSync(path);
  schtasks.repair(ctx);
  assert.equal(read(), id, "the host still listens on the old pipe");
  schtasks.remove("host", ctx);
  writeFileSync(path, "half an id");
  assert.throws(() => schtasks.repair(ctx), /is damaged/);
  assert.equal(read(), "half an id", "a text that nobody can explain is left alone");
  writeFileSync(path, "\0\0\0");
  schtasks.repair(ctx);
  assert.match(read(), /^[0-9a-f]{32}$/);
  assert.notEqual(read(), id);
});
