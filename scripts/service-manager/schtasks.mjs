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
// - stop() switches the task off first. When it cannot finish, it switches the task on
//   again and says so, because a task that is off and still there never starts again.
//
// SECURITY: a process is ended by its id and its start time together, so an id that Windows
// gave to another program meanwhile is never hit (CWE-367). Only numbers and fixed text go
// into the PowerShell commands, so a file name or a command line cannot add to them (CWE-78).
//
// The definition on disk is UTF-8, so every reader can read it; schtasks gets a
// UTF-16 copy, the encoding it reads for any user name.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { IDENTITY } from "../fork-identity.mjs";
import { rtNamedByArguments, serviceArguments } from "../service-units.mjs";
import { pathKey } from "./remove-files.mjs";

const NAMES = { host: "kairos-pty", coordinator: "kairosd" };
const STOP_MS = 15_000;
const SID = /S-1-5-21(?:-\d+){4}|S-1-12-1(?:-\d+){4}/;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const system32 = (env = process.env) => win32.join(env.SystemRoot ?? "C:\\Windows", "System32");
const run = (name, args, env = process.env) => {
  const result = spawnSync(win32.join(system32(), name), args, { encoding: "utf8", env, timeout: 60_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const code = result.error ? -1 : result.status;
  // After a success only the answer itself counts: PowerShell can write progress notes to stderr, which would spoil the JSON.
  return { code, out: (code === 0 ? result.stdout ?? "" : `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`).trim() };
};

/**
 * The arguments and the environment for one command in Windows PowerShell 5.1.
 *
 * SECURITY: 'Stop' makes every error end the command with exit code 1. Without it a query that fails (WMI is
 * off or broken) only prints its error, and the command goes on with an empty list and ends with 0: "no
 * agents run" (fail closed, NIST SI-17).
 * PSModulePath is left out because a PowerShell 7 above this program puts its own modules there, which 5.1
 * cannot load. Windows PowerShell then takes its own default (Microsoft's page about_PSModulePath).
 */
export function powershellCall(script, env = process.env) {
  return {
    args: ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';${script}`],
    env: Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH")),
  };
}
function powershell(script) {
  const { args, env } = powershellCall(script);
  return run("WindowsPowerShell\\v1.0\\powershell.exe", args, env);
}

// schtasks prints its state in the user's language and knows no pid, so ask for the processes.
// Started is the start time as Windows counts it (100 ns since 1601), in digits: JSON would round the number.
// "?" comes first where PowerShell's constrained mode does not let the encoding be set (see readList).
export const processList = (filter = "") => `try{[Console]::OutputEncoding=[Text.Encoding]::UTF8}catch{'?'};ConvertTo-Json -Compress @(Get-CimInstance Win32_Process${filter} | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,@{n='Started';e={if($_.CreationDate){$_.CreationDate.ToFileTimeUtc().ToString()}}})`;
const PROCESSES = processList(" -Filter \"Name='node.exe' or Name='kairos-pty.exe'\"");

/**
 * The PowerShell command that ends exactly these processes, [{ pid, started }] as processList names them.
 *
 * SECURITY: it opens a handle first, which keeps Windows from giving the id away, then asks for the start
 * time again and ends the process through that same handle. A process that is gone or another one is
 * skipped without a word (CWE-367). Throws for anything but digits, so nothing else gets into the command (CWE-78).
 * PowerShell's constrained mode (AppLocker, App Control) allows no .NET call, so there is no handle and
 * Stop-Process ends it right after the start time was compared.
 */
export function endScript(processes) {
  const pairs = processes.map(({ pid, started }) => {
    if (!Number.isSafeInteger(pid) || pid <= 4 || !/^\d{1,20}$/.test(started ?? "")) throw new Error(`process ${Number(pid)} has no known start time, so it was not ended`);
    return `'${pid}:${started}'`;
  });
  return `foreach($pair in @(${pairs.join(",")})){$id,$start=$pair.Split(':');$p=$null;try{$p=[Diagnostics.Process]::GetProcessById([int]$id);$null=$p.Handle}catch{$p=$null};try{$row=Get-CimInstance Win32_Process -Filter "ProcessId=$id";if($row -and $row.CreationDate.ToFileTimeUtc() -eq [long]$start){if($p){$p.Kill()}else{Stop-Process -Id $id -Force}}}catch{}}`;
}

/**
 * ctx.system: { schtasks(args) -> {code,out}, processes() -> {code,out}, whoami() -> {code,out}, kill(pid, started),
 * allProcesses() -> {code,out}, endProcesses([{ pid, started }]) -> {code,out}, now() -> ms, pause(ms) }.
 * processes() lists only the programs the services run; allProcesses() lists everything this user may see.
 */
const defaults = {
  schtasks: (args) => run("schtasks.exe", args),
  processes: () => powershell(PROCESSES),
  whoami: () => run("whoami.exe", ["/user", "/fo", "csv", "/nh"]),
  kill: (pid, started) => powershell(endScript([{ pid, started }])),
  allProcesses: () => powershell(processList()),
  endProcesses: (processes) => powershell(endScript(processes)),
  now: () => Date.now(),
  pause,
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

const INSTALL_ID = /^[0-9a-f]{32}$/;

/** What install.id holds: null when there is no such file. The text can be damaged; the caller checks it. */
function readInstallId(ctx) {
  try { return readFileSync(installIdFile(ctx), "utf8"); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

/** Both services' pipes (kspEndpoint and ptyEndpoint there), or null before the first install. Throws when the id is damaged: a pipe name made from it would only look right. */
export function endpoints(ctx) {
  const id = readInstallId(ctx);
  if (id === null) return null;
  if (!INSTALL_ID.test(id)) throw new Error(`${installIdFile(ctx)} is damaged: it does not hold an install id`);
  return { host: hostPipe(id), ksp: `\\\\.\\pipe\\${IDENTITY.pipePrefix}-ksp-${id}` };
}

/** The install id in the pipe name of the host's definition on disk, or null. */
function idInDefinition(ctx) {
  try { return /-pty-([0-9a-f]{32})"/.exec(unxml(readFileSync(file("host", ctx), "utf8")))?.[1] ?? null; } catch { return null; }
}

/**
 * kairosd's install id. kairosd makes it on its first start, in this same form; the host's definition needs it before that.
 *
 * A power cut can leave the file empty or full of zero bytes, and kairosd then refuses to start. The id is
 * also how kairosd knows this computer in its database, so the old one is taken back from the host's
 * definition where that still names it. A new one is made only when the file is missing or blank and
 * nothing names the old one. Any other text is left alone and named in the error.
 */
function installId(ctx) {
  const path = installIdFile(ctx);
  const current = readInstallId(ctx);
  if (INSTALL_ID.test(current ?? "")) return current;
  const known = idInDefinition(ctx);
  if (known === null && !/^[\0\s]*$/.test(current ?? "")) throw new Error(`${path} is damaged: it does not hold an install id, and no task names the old one`);
  const id = known ?? randomBytes(16).toString("hex");
  if (current !== null) { write(path, id); return id; }
  mkdirSync(join(ctx.support, "run"), { recursive: true, mode: 0o700 });
  // "wx": when kairosd makes the file at this moment, its id counts.
  try { writeFileSync(path, id, { flag: "wx", mode: 0o600 }); } catch (error) { if (error.code !== "EEXIST") throw error; }
  const made = readInstallId(ctx);
  if (!INSTALL_ID.test(made ?? "")) throw new Error(`${path} is damaged: it does not hold an install id`);
  return made;
}

/** Repairs what an interrupted write can leave behind, before the services are started: a missing or blank install id. */
export const repair = (ctx) => { installId(ctx); };

export function available(ctx = {}) {
  const { schtasks } = system(ctx);
  const result = schtasks(["/Query", "/FO", "LIST"]);
  // One damaged task of another program must not count as "no Task Scheduler": an answer about a task of ours is proof enough.
  const answers = result.code === 0 || Object.values(ctx.labels ?? {}).some((name) => schtasks(["/Query", "/TN", name]).code === 0);
  return answers ? { ok: true, reason: null } : { ok: false, reason: `Task Scheduler does not answer (${result.out.split("\n")[0] || `exit ${result.code}`})` };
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

/**
 * The rows of PowerShell's answer. Throws when it cannot be read; the message repeats nothing of it, because
 * it holds command lines (CWE-532).
 *
 * SECURITY: callers replace or remove a service that is not in the list, so an unreadable list must never
 * look like "nothing runs". After a "?" letters outside ASCII are damaged, so a data folder with such a
 * letter would never be found (fail closed, NIST SI-17).
 */
function readList(listed, ctx) {
  const damaged = listed.startsWith("?");
  if (damaged && /[^\x20-\x7e]/.test(ctx.support ?? "")) throw new Error("cannot read the list of processes: PowerShell is restricted on this PC, and the data folder's name has special letters");
  try { return [JSON.parse(listed.slice(damaged ? 1 : 0))].flat().filter((row) => row !== null && typeof row === "object" && Number.isSafeInteger(row.ProcessId)); } catch { throw new Error("cannot read the list of processes"); }
}

/** The running process of a unit, { pid, command, started }, in PowerShell's list, matched by the support folder it serves. */
export function findProcess(unit, ctx, listed) {
  // A path can be written with a slash at its end or in another case, and a service that is not found counts as stopped.
  const path = (text) => pathKey(text ?? "", "win32");
  const [flag, value] = unit === "host" ? ["--token-file", join(ctx.support, "run", "pty.token")] : ["--support", ctx.support];
  const program = unit === "host" ? /(^|\\)kairos-pty\.exe$/ : /(^|\\)node\.exe$/;
  for (const row of readList(listed, ctx)) {
    const args = splitCommandLine(row.CommandLine ?? "");
    if (!program.test(path(args[0])) || path(args[args.indexOf(flag) + 1]) !== path(value) || !args.includes(flag)) continue;
    if (unit === "host" || args.some((arg) => path(arg).endsWith("\\kairosd\\main.js"))) return { pid: row.ProcessId, command: row.CommandLine, started: row.Started ?? null };
  }
  return null;
}

export function status(unit, ctx) {
  const { schtasks, processes } = system(ctx);
  const shown = schtasks(["/Query", "/TN", taskName(unit, ctx.labels)]);
  const listed = processes();
  // Without the list, "not running" would be a guess, and callers replace a host that is not running.
  if (listed.code !== 0) throw new Error(`cannot list processes: ${listed.out}`);
  const found = findProcess(unit, ctx, listed.out);
  return { loaded: shown.code === 0, pid: found?.pid ?? null, started: found?.started ?? null, output: [shown.out, found?.command].filter(Boolean).join("\n") };
}

export function start(unit, ctx) {
  const copy = `${file(unit, ctx)}.utf16`;
  write(copy, Buffer.from(`\ufeff${readFileSync(file(unit, ctx), "utf8")}`, "utf16le"));
  try { must(ctx, ["/Create", "/TN", taskName(unit, ctx.labels), "/XML", copy, "/F"]); } finally { rmSync(copy, { force: true }); }
  if (unit === "coordinator") kick(unit, ctx);
}

// IgnoreNew: a task that is already running is left alone.
export const kick = (unit, ctx) => { must(ctx, ["/Run", "/TN", taskName(unit, ctx.labels)]); };

/** Switches a registered task on again: an interrupted stop() can leave it off, and Windows starts no task that is off. False when Task Scheduler refuses. */
export const enable = (unit, ctx) => system(ctx).schtasks(["/Change", "/TN", taskName(unit, ctx.labels), "/ENABLE"]).code === 0;

/**
 * Stops a unit and unregisters it. Throws when the service does not end in STOP_MS or the task cannot be
 * deleted; a task that was registered is then on again, or the message says that it is off.
 */
export function stop(unit, ctx) {
  const { schtasks, kill, now, pause: wait } = system(ctx);
  const name = taskName(unit, ctx.labels), marker = join(ctx.support, "run", "kairosd.clean-stop"), before = status(unit, ctx);
  // Unregister first, or the coordinator's every-minute trigger could start it again.
  if (before.loaded) must(ctx, ["/Change", "/TN", name, "/DISABLE"]);
  let running = true;
  try {
    if (before.loaded) {
      if (unit === "coordinator" && before.pid) write(marker, new Date().toISOString());
      schtasks(["/End", "/TN", name]); // An error only means that it is not running.
    }
    // Ending the task ends conhost; the service follows when its console closes. Only the service
    // itself is ended here: its children include QChat turns, which outlive a kairosd restart.
    // Real time counts: each look at the processes can take seconds by itself. On a slow PC the first one
    // can take longer than STOP_MS, so nobody gives up before the service was ended once.
    let asked = false;
    for (const begun = now(); ; ) {
      const { pid, started } = status(unit, ctx), waited = now() - begun;
      running = pid !== null;
      if (!running) break;
      if (waited >= STOP_MS && asked) throw new Error(`${name} (process ${pid}) did not stop`);
      if (waited >= 1_000) {
        asked = true;
        try { kill(pid, started); } catch { /* it ended meanwhile, or its start time is unknown */ }
      }
      wait(250);
    }
    if (before.loaded) must(ctx, ["/Delete", "/TN", name, "/F"]);
  } catch (error) {
    if (!before.loaded) throw error;
    if (unit === "coordinator" && running) rmSync(marker, { force: true }); // It was not stopped, so a later crash counts as one.
    throw new Error(`${error.message}. ${enable(unit, ctx) ? "Its task is switched on again" : "Its task is still there and switched off"}`, { cause: error });
  }
}

export function remove(unit, ctx) {
  rmSync(file(unit, ctx), { force: true });
  if (unit === "coordinator") rmSync(envFile(ctx), { force: true });
}

/** The runtime folder that the registered task names, for when its file is gone; null when there is no such task. */
export function registeredRuntime(unit, ctx) {
  const shown = system(ctx).schtasks(["/Query", "/TN", taskName(unit, ctx.labels), "/XML"]);
  return shown.code === 0 ? runtimeOf(shown.out) : null;
}

/** Every process this user may see, as [{ ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine, Started }]. Throws when Windows gives no list. */
export function listProcesses(ctx) {
  const listed = system(ctx).allProcesses();
  if (listed.code !== 0) throw new Error("cannot list processes");
  return readList(listed.out, ctx);
}

/** Ends the given processes, [{ pid, started }], and nothing that has their id by now. In parts, because a command line has a length limit. */
export function endProcesses(processes, ctx) {
  for (let at = 0; at < processes.length; at += 200) system(ctx).endProcesses(processes.slice(at, at + 200));
}

export function runtimeOf(text) {
  const line = /<Arguments>([^<]*)<\/Arguments>/.exec(text)?.[1];
  if (line === undefined) return null;
  const args = splitCommandLine(unxml(line)).filter((arg) => arg !== "--headless").map((arg) => arg.replaceAll("\\", "/"));
  const runtime = rtNamedByArguments(args);
  return runtime === null ? null : runtime.replaceAll("/", "\\");
}
