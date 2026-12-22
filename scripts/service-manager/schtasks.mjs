// Windows: two per-user tasks in Task Scheduler (M13 section 6.3), registered with
// schtasks.exe and no administrator rights. The interface is described in index.mjs.
//
// - The coordinator starts at logon. A second trigger asks for it every minute; Task
//   Scheduler ignores that while it runs, so a crash is repaired within a minute.
//   (Its own "restart on failure" setting is not documented to cover a program that
//   started and then exited.)
// - The host has no trigger: kairosd runs it through KAIROS_PTY_START_COMMAND.
// - A task cannot set environment variables, so the coordinator's are in a file that
//   Node reads (--env-file).
// - A console program started by a task opens a window; `conhost.exe --headless`
//   gives it a console without one.
// - Windows has no "please stop" signal for another program's process, so stop() ends
//   it at once. The clean-stop marker tells the next kairosd that this was no crash.
//
// The definition on disk is UTF-8, so every reader can read it; schtasks gets a
// UTF-16 copy, the encoding it reads for any user name.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { IDENTITY } from "../fork-identity.mjs";
import { rtNamedByArguments, serviceArguments } from "../service-units.mjs";

const NAMES = { host: "kairos-pty", coordinator: "kairosd" };
const STOP_MS = 15_000;
const SID = /S-1-5-21(?:-\d+){4}|S-1-12-1(?:-\d+){4}/;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const system32 = (env = process.env) => win32.join(env.SystemRoot ?? "C:\\Windows", "System32");
const run = (name, args) => {
  const result = spawnSync(win32.join(system32(), name), args, { encoding: "utf8", timeout: 60_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return { code: result.error ? -1 : result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`.trim() };
};

// schtasks prints its state in the user's language and knows no pid, so ask for the processes.
const PROCESSES = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; ConvertTo-Json -Compress @(Get-CimInstance Win32_Process -Filter \"Name='node.exe' or Name='kairos-pty.exe'\" | Select-Object ProcessId,CommandLine)";

/** ctx.system: { schtasks(args) -> {code,out}, processes() -> {code,out}, whoami() -> {code,out}, kill(pid) }. */
const defaults = {
  schtasks: (args) => run("schtasks.exe", args),
  processes: () => run("WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PROCESSES]),
  whoami: () => run("whoami.exe", ["/user", "/fo", "csv", "/nh"]),
  kill: (pid) => process.kill(pid, "SIGKILL"),
};
const system = (ctx) => ({ ...defaults, ...ctx.system });
const must = (ctx, args) => {
  const result = system(ctx).schtasks(args);
  if (result.code !== 0) throw new Error(`schtasks ${args.join(" ")} failed (${result.code}): ${result.out}`);
  return result;
};

const xml = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const unxml = (text) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

/** One argument as CommandLineToArgvW reads it back: backslashes double only before a quote. */
export function quoteArgument(text) {
  return `"${String(text).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** The arguments of a Windows command line, the reverse of quoteArgument. */
export function splitCommandLine(line) {
  const args = [];
  let current = null, quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === "\\") {
      let end = i;
      while (line[end] === "\\") end += 1;
      const count = end - i, quote = line[end] === '"';
      current = (current ?? "") + "\\".repeat(quote ? Math.floor(count / 2) : count);
      i = end - 1;
      if (quote && count % 2 === 1) { current += '"'; i = end; }
    } else if (line[i] === '"') {
      quoted = !quoted;
      current ??= "";
    } else if (!quoted && (line[i] === " " || line[i] === "\t")) {
      if (current !== null) args.push(current);
      current = null;
    } else current = (current ?? "") + line[i];
  }
  if (current !== null) args.push(current);
  return args;
}

/** The task's name. Labels differ per drill, so tasks do too. */
export const taskName = (unit, labels) => labels[unit];
export const file = (unit, ctx) => join(ctx.support, "run", `${NAMES[unit]}.task.xml`);
const envFile = (ctx) => join(ctx.support, "run", "kairosd.env");
const installIdFile = (ctx) => join(ctx.support, "run", "install.id");

/** The host's pipe name, as kairosd picks it (ptyEndpoint in services/kairosd/src/paths.ts). */
export const hostPipe = (installId) => `\\\\.\\pipe\\${IDENTITY.pipePrefix}-pty-${installId}`;

/** Both services' pipes (kspEndpoint and ptyEndpoint there), or null before the first install. */
export function endpoints(ctx) {
  let id;
  try { id = readFileSync(installIdFile(ctx), "utf8"); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  return { host: hostPipe(id), ksp: `\\\\.\\pipe\\${IDENTITY.pipePrefix}-ksp-${id}` };
}

/** kairosd's install id. kairosd makes it on its first start, in this same form; the host's definition needs it before that. */
function installId(ctx) {
  const path = installIdFile(ctx);
  mkdirSync(join(ctx.support, "run"), { recursive: true, mode: 0o700 });
  try { writeFileSync(path, randomBytes(16).toString("hex"), { flag: "wx", mode: 0o600 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  const id = readFileSync(path, "utf8");
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(`${path} does not hold an install id`);
  return id;
}

export function available(ctx = {}) {
  const result = system(ctx).schtasks(["/Query", "/FO", "LIST"]);
  return result.code === 0 ? { ok: true, reason: null } : { ok: false, reason: `Task Scheduler does not answer (${result.out.split("\n")[0] || `exit ${result.code}`})` };
}

/** The service's own command line, without the console wrapper. */
function command(unit, ctx) {
  const slashes = (text) => text.replaceAll("/", "\\");
  const args = serviceArguments(unit, ctx.runtime, ctx.support, unit === "host" ? { endpoint: hostPipe(installId(ctx)) } : {});
  // Only the paths change; the pipe name already has backslashes.
  const [program, ...rest] = args.map((arg) => (arg.startsWith("--") || arg === "process" ? arg : slashes(arg)));
  if (unit === "host") return [`${program}.exe`, ...rest.map((arg, index) => (rest[index - 1] === "--node-path" ? `${arg}.exe` : arg))];
  return [`${program}.exe`, `--env-file=${slashes(envFile(ctx))}`, ...rest];
}

export function render(unit, ctx) {
  const who = system(ctx).whoami();
  const sid = who.code === 0 ? SID.exec(who.out)?.[0] : undefined;
  if (!sid) throw new Error(`the current user's SID is unknown (whoami: ${who.out})`);
  const triggers = unit === "host" ? "" : `
    <LogonTrigger><Enabled>true</Enabled><UserId>${sid}</UserId></LogonTrigger>
    <TimeTrigger><Repetition><Interval>PT1M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>2026-01-01T00:00:00</StartBoundary><Enabled>true</Enabled></TimeTrigger>
  `;
  return `<?xml version="1.0"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>${unit === "host" ? `${IDENTITY.product} terminal host (kairos-pty)` : `${IDENTITY.product} coordinator (kairosd)`}</Description></RegistrationInfo>
  <Triggers>${triggers}</Triggers>
  <Principals><Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>${xml(win32.join(system32(ctx.env), "conhost.exe"))}</Command>
    <Arguments>${xml(["--headless", ...command(unit, ctx).map(quoteArgument)].join(" "))}</Arguments>
  </Exec></Actions>
</Task>
`;
}

function write(path, data) {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, data, { mode: 0o600 });
  renameSync(temporary, path);
}

/** The variables kairosd needs, in Node's --env-file form; single quotes keep the JSON as written. */
export function coordinatorEnvironment(ctx) {
  const start = JSON.stringify([win32.join(system32(ctx.env), "schtasks.exe"), "/Run", "/TN", taskName("host", ctx.labels)]);
  return `KAIROS_PTY_START_COMMAND='${start}'\n`;
}

export function install(unit, ctx, text = render(unit, ctx)) {
  const path = file(unit, ctx);
  if (unit === "coordinator") write(envFile(ctx), coordinatorEnvironment(ctx));
  write(path, text);
  return path;
}

/** The running process of a unit, { pid, command }, in PowerShell's list, matched by the support folder it serves. */
export function findProcess(unit, ctx, listed) {
  let rows;
  try { rows = JSON.parse(listed); } catch { return null; }
  const path = (text) => win32.normalize(text ?? "").toLowerCase();
  const [flag, value] = unit === "host" ? ["--token-file", join(ctx.support, "run", "pty.token")] : ["--support", ctx.support];
  const program = unit === "host" ? /(^|\\)kairos-pty\.exe$/ : /(^|\\)node\.exe$/;
  for (const row of [rows].flat()) {
    const args = splitCommandLine(row?.CommandLine ?? "");
    if (!program.test(path(args[0])) || path(args[args.indexOf(flag) + 1]) !== path(value) || !args.includes(flag)) continue;
    if (unit === "host" || args.some((arg) => path(arg).endsWith("\\kairosd\\main.js"))) return { pid: row.ProcessId, command: row.CommandLine };
  }
  return null;
}

export function status(unit, ctx) {
  const { schtasks, processes } = system(ctx);
  const shown = schtasks(["/Query", "/TN", taskName(unit, ctx.labels)]);
  const listed = processes();
  // Without the list, "not running" would be a guess, and callers replace a host that is not running.
  if (listed.code !== 0) throw new Error(`cannot list processes: ${listed.out}`);
  const found = findProcess(unit, ctx, listed.out || "[]");
  return { loaded: shown.code === 0, pid: found?.pid ?? null, output: [shown.out, found?.command].filter(Boolean).join("\n") };
}

export function start(unit, ctx) {
  const copy = `${file(unit, ctx)}.utf16`;
  write(copy, Buffer.from(`\ufeff${readFileSync(file(unit, ctx), "utf8")}`, "utf16le"));
  try { must(ctx, ["/Create", "/TN", taskName(unit, ctx.labels), "/XML", copy, "/F"]); } finally { rmSync(copy, { force: true }); }
  if (unit === "coordinator") kick(unit, ctx);
}

// IgnoreNew: a task that is already running is left alone.
export const kick = (unit, ctx) => { must(ctx, ["/Run", "/TN", taskName(unit, ctx.labels)]); };

export function stop(unit, ctx) {
  const name = taskName(unit, ctx.labels), before = status(unit, ctx);
  // Unregister first, or the coordinator's every-minute trigger could start it again.
  if (before.loaded) {
    must(ctx, ["/Change", "/TN", name, "/DISABLE"]);
    if (unit === "coordinator" && before.pid) write(join(ctx.support, "run", "kairosd.clean-stop"), new Date().toISOString());
    system(ctx).schtasks(["/End", "/TN", name]); // An error only means that it is not running.
  }
  // Ending the task ends conhost; the service follows when its console closes. Only the service
  // itself is ended here: its children include QChat turns, which outlive a kairosd restart.
  for (let waited = 0; ; waited += 250) {
    const { pid } = status(unit, ctx);
    if (!pid) break;
    if (waited >= STOP_MS) throw new Error(`${name} (pid ${pid}) did not stop`);
    if (waited >= 1_000) try { system(ctx).kill(pid); } catch { /* it ended meanwhile */ }
    pause(250);
  }
  if (before.loaded) must(ctx, ["/Delete", "/TN", name, "/F"]);
}

export function remove(unit, ctx) {
  rmSync(file(unit, ctx), { force: true });
  if (unit === "coordinator") rmSync(envFile(ctx), { force: true });
}

export function runtimeOf(text) {
  const line = /<Arguments>([^<]*)<\/Arguments>/.exec(text)?.[1];
  if (line === undefined) return null;
  const args = splitCommandLine(unxml(line)).filter((arg) => arg !== "--headless").map((arg) => arg.replaceAll("\\", "/"));
  const runtime = rtNamedByArguments(args);
  return runtime === null ? null : runtime.replaceAll("/", "\\");
}
