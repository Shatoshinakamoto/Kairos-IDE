// Linux: two systemd user units in ~/.config/systemd/user (M13 section 6.2).
// The interface is described in index.mjs.
//
// kairosd.service starts at login and after a crash. kairos-pty.service is never
// started by systemd itself: kairosd starts it through KAIROS_PTY_START_COMMAND
// when a session first needs it, as launchd's kickstart does on macOS. The two are
// separate units, so a kairosd restart never reaches the terminal host. KillMode=process
// ends kairosd alone, as launchd does: QChat turns it started outlive its restart.
// OOMPolicy=continue: when the kernel kills one agent or QChat turn for memory, systemd's
// default would stop the whole unit, and every other agent with it.
//
// systemd stops retrying kairosd after five starts in a minute, and at once for the exits a retry
// cannot fix: 20 another kairosd runs, 21 unsafe endpoint, 22 data error (EXIT in kairosd's files.ts).
// `kairos-services ensure`, the app and the next login start it again.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { IDENTITY, SERVICE_LABELS, SYSTEMD_UNITS } from "../fork-identity.mjs";
import { isDefaultSupport, rtNamedByArguments, runtimeDirectory, serviceArguments } from "../service-units.mjs";

// A `su` shell or a cron job has no XDG_RUNTIME_DIR, which is how systemctl finds the user's systemd.
const run = (args, env = process.env) => {
  const runtimeDir = runtimeDirectory(env);
  const result = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 60_000, env: { ...env, ...(runtimeDir ? { XDG_RUNTIME_DIR: runtimeDir } : {}) } });
  return { code: result.error ? -1 : result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`.trim() };
};
/** ctx.system: { systemctl(args without --user) -> {code,out} }. */
const systemctl = (ctx, args) => (ctx.system?.systemctl ?? run)(args, ctx.env);
const must = (ctx, args) => {
  const result = systemctl(ctx, args);
  if (result.code !== 0) throw new Error(`systemctl --user ${args.join(" ")} failed (${result.code}): ${result.out}`);
  return result;
};

/** The short names of SYSTEMD_UNITS for the user's own install; drills get their prefix. */
export function unitName(unit, labels) {
  const label = labels[unit] === SERVICE_LABELS[unit] ? SYSTEMD_UNITS[unit] : labels[unit];
  return `${label}.service`;
}

// systemd expands % specifiers everywhere, and $ in ExecStart only.
const quote = (text) => `"${String(text).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
const execQuote = (text) => quote(text).replaceAll("$", () => "$$");
const unquote = (text) => text.replaceAll("$$", () => "$").replaceAll("%%", "%").replaceAll(/\\(["\\])/g, "$1");
/** A path in a directive that takes the rest of the line, unquoted. */
const plain = (text) => String(text).replaceAll("%", "%%");

export function available(ctx = {}) {
  const result = systemctl(ctx, ["show-environment"]);
  return result.code === 0 ? { ok: true, reason: null } : { ok: false, reason: `systemctl --user does not work in this session (${result.out.split("\n")[0] || `exit ${result.code}`})` };
}

export function file(unit, ctx) {
  const env = ctx.env ?? process.env;
  const config = ctx.unitsDir ?? join(env.XDG_CONFIG_HOME || join(ctx.home ?? homedir(), ".config"), "systemd", "user");
  return join(config, unitName(unit, ctx.labels));
}

export function render(unit, ctx) {
  // %t is the user's runtime directory. kairosd puts both sockets there for the default support folder (paths.ts).
  const byDefault = isDefaultSupport(ctx.support, "linux", ctx.env ?? process.env, ctx.home);
  const args = serviceArguments(unit, ctx.runtime, ctx.support).map((arg, index, all) => (all[index - 1] === "--endpoint" && byDefault ? `"%t/${IDENTITY.unixFolder}/pty.sock"` : execQuote(arg)));
  const log = plain(join(ctx.support, "logs", unit === "coordinator" ? "kairosd.stderr.log" : "kairos-pty.stderr.log"));
  if (unit === "host") {
    return `[Unit]
Description=${IDENTITY.product} terminal host (kairos-pty)
Documentation=${IDENTITY.repository}

[Service]
ExecStart=${args.join(" ")}
Restart=no
OOMPolicy=continue
StandardError=append:${log}
`;
  }
  // systemd does not read the shell's profile. Without this, kairosd would not see <support> as the default folder.
  const dataHome = (ctx.env ?? process.env).XDG_DATA_HOME;
  const start = JSON.stringify(["systemctl", "--user", "start", unitName("host", ctx.labels)]);
  return `[Unit]
Description=${IDENTITY.product} coordinator (kairosd)
Documentation=${IDENTITY.repository}
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
ExecStart=${args.join(" ")}
Environment=${quote(`KAIROS_PTY_START_COMMAND=${start}`)}
${dataHome ? `Environment=${quote(`XDG_DATA_HOME=${dataHome}`)}\n` : ""}Restart=on-failure
RestartSec=5
RestartPreventExitStatus=20 21 22
KillMode=process
OOMPolicy=continue
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
}

export function install(unit, ctx, text = render(unit, ctx)) {
  const path = file(unit, ctx);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, text, { mode: 0o644 });
  renameSync(temporary, path);
  must(ctx, ["daemon-reload"]);
  return path;
}

// "Loaded" means registered, as on macOS: enabled for the coordinator, present for the host.
export function status(unit, ctx) {
  const name = unitName(unit, ctx.labels);
  const shown = systemctl(ctx, ["show", name, "--property=LoadState,ActiveState,UnitFileState,MainPID"]);
  if (shown.code !== 0) return { loaded: false, pid: null, output: shown.out };
  const value = (key) => new RegExp(`^${key}=(.*)$`, "m").exec(shown.out)?.[1] ?? "";
  const pid = Number(value("MainPID"));
  const active = ["active", "activating", "reloading", "deactivating"].includes(value("ActiveState"));
  const registered = unit === "host" ? value("LoadState") === "loaded" : value("UnitFileState") === "enabled";
  return { loaded: value("LoadState") === "loaded" && (registered || active), pid: pid > 0 ? pid : null, output: shown.out };
}

/** A unit that hit its start limit refuses to start until reset-failed, which also sets its count to zero. */
function startAfresh(ctx, args) {
  systemctl(ctx, ["reset-failed", args.at(-1)]);
  must(ctx, args);
}

export function start(unit, ctx) {
  if (unit === "host") return;
  startAfresh(ctx, ["enable", "--now", unitName(unit, ctx.labels)]);
}

export function kick(unit, ctx) {
  startAfresh(ctx, ["start", unitName(unit, ctx.labels)]);
}

// systemctl waits for the process to end, so a restart may follow at once.
export function stop(unit, ctx) {
  const name = unitName(unit, ctx.labels);
  const now = status(unit, ctx);
  if (now.loaded || now.pid) must(ctx, ["stop", name]);
  if (unit === "coordinator" && existsSync(file(unit, ctx))) must(ctx, ["disable", name]);
}

export function remove(unit, ctx) {
  rmSync(file(unit, ctx), { force: true });
  must(ctx, ["daemon-reload"]);
}

export function runtimeOf(text) {
  const line = /^ExecStart=(.*)$/m.exec(text)?.[1];
  if (!line) return null;
  return rtNamedByArguments([...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => unquote(match[1])));
}
