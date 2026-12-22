// KAI-240 lane 3: the Windows service manager over a fake Task Scheduler. The XML, the
// quoting and the order of the calls are checked; no real schtasks has read them.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  const state = { endWorks: true };
  const ctx = {
    support, runtime: join(support, "runtime", "cli-1"), labels: LABELS, env: { SystemRoot: raw`C:\Windows` },
    system: {
      whoami: () => ({ code: 0, out: `"pc\\u","${SID}"` }),
      processes: () => ({ code: 0, out: JSON.stringify([...running].map(([ProcessId, CommandLine]) => ({ ProcessId, CommandLine }))) }),
      kill: (pid) => { killed.push(pid); running.delete(pid); },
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
