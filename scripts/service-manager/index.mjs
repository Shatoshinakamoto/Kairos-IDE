// Picks how this OS runs the two Kairos services: launchd on macOS, systemd user
// units on Linux, logon tasks on Windows, and plain detached processes on a Linux
// machine without a systemd user session (a container). Node built-ins only: the
// app payload ships this folder beside kairos-services.
//
// Every manager module exports the same functions. `unit` is "host" (kairos-pty)
// or "coordinator" (kairosd). All are synchronous.
//
//   render(unit, ctx) -> string           the unit's definition (plist, unit file, task XML)
//   file(unit, ctx) -> string             where that definition is kept on disk
//   install(unit, ctx, text?) -> file     validate and write the definition; text defaults to render()
//   start(unit, ctx) -> void              register it with the OS. The coordinator runs at once. The host
//                                         is only registered: kairosd starts it once its token exists
//   kick(unit, ctx) -> void               run a registered unit that is not running; never restarts one
//   stop(unit, ctx) -> void               stop it and unregister it; no error when it is not registered. When it
//                                         throws, the unit is registered as before, or the message says what is left
//   status(unit, ctx) -> { loaded, pid, output }   loaded: registered; pid: a number, or null when not running
//   remove(unit, ctx) -> void             delete the definition; call stop() first
//   runtimeOf(text) -> string | null      the runtime folder a definition names
//   available(ctx) -> { ok, reason }      whether this manager can work in this session
//
// Only where the system needs it (Windows), so callers ask first (`manager.repair?.(ctx)`):
//
//   repair(ctx) -> void                   put right what an interrupted write left, before a start
//   enable(unit, ctx) -> boolean          switch on a registered unit that an interrupted stop() left off
//   registeredRuntime(unit, ctx) -> string | null   as runtimeOf, but asked of the OS, for a definition that is gone
//   listProcesses(ctx) -> object[]        every process this user may see; throws when there is no list
//   endProcesses([{ pid, started }], ctx) -> void   end exactly these, by id and start time together
//
// Beside the managers: remove-files.mjs deletes this program's files without following a link, and
// uninstall.mjs is the whole uninstall on Windows (KWB-14).
//
// ctx = { support, runtime, labels, home?, env?, stable?, system? }
//   support  <support>, the per-user Kairos folder     runtime  <support>/runtime/<version>
//   labels   { host, coordinator } from service-units.mjs    system  test seams, per manager
const MODULES = { darwin: "./launchd.mjs", linux: "./systemd.mjs", win32: "./schtasks.mjs", process: "./process.mjs" };

/** The manager module for a platform, or for the name "process". */
export async function managerFor(platform = process.platform) {
  const path = MODULES[platform];
  if (!path) throw new Error(`Kairos has no service manager for ${platform}`);
  return { name: path.slice(2, -4), ...(await import(path)) };
}

/** The manager to use here. Linux without a systemd user session falls back to plain processes. */
export async function selectManager(ctx = {}, platform = process.platform) {
  const manager = await managerFor(platform);
  const check = manager.available(ctx);
  if (check.ok || platform !== "linux") return { manager, reason: check.ok ? null : check.reason };
  return { manager: await managerFor("process"), reason: check.reason };
}
