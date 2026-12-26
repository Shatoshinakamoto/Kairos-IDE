// Per-user launchd helpers for survival harnesses (KAI-010 R2, M13 section 6.1).
// Every unit is a test unit: its label starts with io.github.shatoshinakamoto.kairos-fork.test-,
// and its plist lives in the run's temp root, never in ~/Library/LaunchAgents,
// so nothing reloads at the next login. A ServicePair installs kairosd and the
// Rust host as two jobs; kairosd starts the host with launchctl kickstart
// (M1 section 6.2, KAIROS_PTY_LAUNCHD_LABEL).
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { IDENTITY } from "../../scripts/fork-identity.mjs";

export const TEST_LABEL_ROOT = `${IDENTITY.identifier}.test-`;

const domain = () => `gui/${process.getuid()}`;
export const launchctl = (args) => spawnSync("launchctl", args, { encoding: "utf8" });
export const target = (label) => `${domain()}/${label}`;
export const loaded = (label) => launchctl(["print", target(label)]).status === 0;

export function jobPid(label) {
  const printed = launchctl(["print", target(label)]);
  const pid = /^\s*pid = (\d+)$/m.exec(printed.stdout ?? "");
  return pid ? Number(pid[1]) : null;
}

export function parentOf(pid) {
  try {
    return Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
  } catch {
    return null;
  }
}

/** Direct children of a process, by PID. */
export function childrenOf(pid) {
  const out = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout ?? "";
  return out.split("\n").filter(Boolean).map(Number);
}

/**
 * The agents a Rust host runs. The host starts each command under a session
 * keeper (`kairos-pty --kairos-session-keeper`, services/kairos-pty/rust/src/keeper.rs):
 * the keeper is the PTY's session leader, and the command is the keeper's
 * child. So an agent is a keeper's child, or a direct child for a host without
 * keepers.
 */
export function agentsOf(hostPid) {
  return childrenOf(hostPid).flatMap((pid) => {
    const command = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "";
    return command.includes("--kairos-session-keeper") ? childrenOf(pid) : [pid];
  });
}

/**
 * Real sleeps from `pmset -g log` since a time: only "Entering Sleep state
 * due to '<reason>'". A DarkWake line carries the same "Sleep" event tag
 * ("Entering DarkWake state due to ..."), and is not a sleep. Each entry keeps
 * its reason (Maintenance Sleep, Idle Sleep, Software Sleep, ...).
 */
export function parseSleeps(log, sinceMs = 0) {
  return log
    .split("\n")
    .map((line) => /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2}) Sleep\s+Entering Sleep state due to '([^']+)'/.exec(line))
    .filter(Boolean)
    .map(([, day, time, tzh, tzm, reason]) => ({ at: Date.parse(`${day}T${time}${tzh}:${tzm}`), reason }))
    .filter((e) => e.at >= sinceMs);
}

export function sleepsSince(sinceMs) {
  const log = spawnSync("pmset", ["-g", "log"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "";
  return parseSleeps(log, sinceMs).map((e) => ({ at: new Date(e.at).toISOString(), reason: e.reason }));
}

const xml = (v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** M13 section 6.1 keys. `keepAlive` true means { SuccessfulExit: false }, as kairosd's unit has. */
export function plist({ label, args, env = {}, runAtLoad, keepAlive, throttle, stderr, abandonProcessGroup = false }) {
  const envXml = Object.keys(env).length
    ? `\t<key>EnvironmentVariables</key>\n\t<dict>\n${Object.entries(env).map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t<string>${xml(v)}</string>`).join("\n")}\n\t</dict>\n`
    : "";
  const throttleXml = throttle ? `\t<key>ThrottleInterval</key>\n\t<integer>${throttle}</integer>\n` : "";
  // M13 section 6.1 leaves AbandonProcessGroup at its default (false); only the SC10 control sets it.
  const abandonXml = abandonProcessGroup ? "\t<key>AbandonProcessGroup</key>\n\t<true/>\n" : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${xml(label)}</string>
\t<key>ProgramArguments</key>
\t<array>
${args.map((a) => `\t\t<string>${xml(a)}</string>`).join("\n")}
\t</array>
${envXml}\t<key>RunAtLoad</key>
\t${runAtLoad ? "<true/>" : "<false/>"}
\t<key>KeepAlive</key>
\t${keepAlive ? "<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>" : "<false/>"}
${throttleXml}${abandonXml}\t<key>ProcessType</key>
\t<string>Interactive</string>
\t<key>LimitLoadToSessionType</key>
\t<string>Aqua</string>
\t<key>StandardErrorPath</key>
\t<string>${xml(stderr)}</string>
</dict>
</plist>
`;
}

/**
 * Copies kairosd and what it loads at run time into `dest`, outside the repo.
 * A launchd job cannot read ~/Documents without a macOS privacy grant (TCC):
 * on 2026-11-16 a test job's open() of the repo's package.json blocked with
 * no answer, while a file in the temp folder read at once. The product runs
 * from Application Support, so the harness stages the same way. kairosd
 * imports only @kairos/ksp, and requires better-sqlite3 lazily.
 * Returns the staged main.js.
 */
export function stageKairosd(repo, dest) {
  mkdirSync(dest, { recursive: true });
  cpSync(join(repo, "services", "kairosd", "package.json"), join(dest, "package.json"));
  cpSync(join(repo, "services", "kairosd", "dist"), join(dest, "dist"), { recursive: true });
  const modules = join(dest, "node_modules");
  for (const part of ["package.json", "dist", "schema"]) {
    cpSync(join(repo, "packages", "ksp", part), join(modules, "@kairos", "ksp", part), { recursive: true });
  }
  // kairosd opens M5 storage at startup step 4 (KAI-033, decision D3): storage and M8's domain
  // handlers load at runtime, and storage finds its migrations at ../../../migrations/kairos
  // from its dist, which is node_modules/migrations/kairos here. Central context files
  // and the launch module load at the same step. Providers reads manifest/ and hooks/ at runtime.
  const parts = { analytics: ["package.json", "dist"], storage: ["package.json", "dist"], domain: ["package.json", "dist"], context: ["package.json", "dist"], git: ["package.json", "dist"], providers: ["package.json", "dist", "manifest", "hooks"], library: ["package.json", "dist"], remote: ["package.json", "dist"], reports: ["package.json", "dist"] };
  // kairosd imports remote (M12) and reports as it loads.
  // KAI-115: M7's library service and storage handler module load at the same step.
  for (const pkg of ["storage", "domain", "context", "analytics", "git", "providers", "library", "remote", "reports"]) {
    for (const part of parts[pkg]) {
      cpSync(join(repo, "packages", pkg, part), join(modules, "@kairos", pkg, part), { recursive: true });
    }
  }
  cpSync(join(repo, "migrations", "kairos"), join(modules, "migrations", "kairos"), { recursive: true });
  // pnpm keeps a package's dependencies beside it in node_modules/.pnpm/<id>/node_modules.
  const sqliteSiblings = dirname(realpathSync(join(repo, "services", "kairosd", "node_modules", "better-sqlite3")));
  for (const name of readdirSync(sqliteSiblings)) {
    cpSync(join(sqliteSiblings, name), join(modules, name), { recursive: true, dereference: true });
  }
  return join(dest, "dist", "main.js");
}

/** Labels of loaded test units under `prefix` (a run that died hard leaves these). */
export function testUnits(prefix) {
  if (!prefix.startsWith(TEST_LABEL_ROOT)) throw new Error(`refusing a non-test label prefix: ${prefix}`);
  return (launchctl(["list"]).stdout ?? "")
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[2])
    .filter((label) => label?.startsWith(`${prefix}.`));
}

/** Boots units out and waits up to 5 s for launchd to drop them. Returns labels still loaded. */
export function bootout(labels) {
  for (const label of labels) launchctl(["bootout", target(label)]);
  for (let i = 0; i < 50 && labels.some(loaded); i += 1) spawnSync("sleep", ["0.1"]);
  return labels.filter(loaded);
}

/**
 * kairosd plus the Rust host as two per-user jobs. `root` is a temp folder the
 * caller owns; the support folder, a copy of the host binary, and both plists
 * live in it.
 */
export class ServicePair {
  constructor({ root, prefix, tag, hostBin, kairosdMain, nodePath = process.execPath, model = "none", throttle = 5, kairosdKeepAlive = true, plistDir = root }) {
    if (!prefix.startsWith(TEST_LABEL_ROOT)) throw new Error(`refusing a non-test label prefix: ${prefix}`);
    this.root = root;
    this.support = join(root, "s");
    this.labels = { kairosd: `${prefix}.${tag}.kairosd`, host: `${prefix}.${tag}.kairos-pty` };
    // Plists stay in the run's root, so nothing reloads at login, unless a drill that spans a login names
    // ~/Library/LaunchAgents (human-drill.mjs, logout and reboot).
    this.files = { kairosd: join(plistDir, `${this.labels.kairosd}.plist`), host: join(plistDir, `${this.labels.host}.plist`) };
    this.sourceHostBin = hostBin;
    this.hostBin = join(root, "bin", "kairos-pty");
    this.kairosdMain = kairosdMain;
    this.nodePath = nodePath;
    this.model = model;
    this.throttle = throttle;
    // M13 section 6.1 gives kairosd KeepAlive; only a harness that relaunches kairosd itself turns it off.
    this.kairosdKeepAlive = kairosdKeepAlive;
    this.installed = false;
  }

  install() {
    const logs = join(this.support, "logs");
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    mkdirSync(join(this.support, "run"), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.root, "bin"), { recursive: true });
    copyFileSync(this.sourceHostBin, this.hostBin); // The unit never names a build tree that may change mid-run.
    chmodSync(this.hostBin, 0o755);
    writeFileSync(
      this.files.host,
      plist({
        label: this.labels.host,
        args: [this.hostBin, "--endpoint", join(this.support, "run", "pty.sock"), "--token-file", join(this.support, "run", "pty.token"), "--model", this.model, "--log-file", join(logs, "kairos-pty.log")],
        runAtLoad: false,
        keepAlive: false, // M13 section 6: the host never restarts on its own.
        stderr: join(logs, "kairos-pty.stderr.log"),
      }),
    );
    this.writeKairosdPlist();
    this.installed = true;
    for (const unit of ["host", "kairosd"]) {
      const boot = launchctl(["bootstrap", domain(), this.files[unit]]);
      if (boot.status !== 0) throw new Error(`launchctl bootstrap ${this.labels[unit]} failed: ${(boot.stderr || boot.stdout).trim()}`);
    }
  }

  writeKairosdPlist() {
    writeFileSync(
      this.files.kairosd,
      plist({
        label: this.labels.kairosd,
        args: [this.nodePath, this.kairosdMain, "--support", this.support],
        env: { KAIROS_PTY_LAUNCHD_LABEL: this.labels.host },
        runAtLoad: true,
        keepAlive: this.kairosdKeepAlive,
        throttle: this.throttle,
        stderr: join(this.support, "logs", "kairosd.stderr.log"),
      }),
    );
  }

  /**
   * M13 section 7, rule U4 (activation): point kairosd's unit at another
   * runtime folder and restart that unit only. The host's unit is untouched.
   */
  activateKairosd(kairosdMain) {
    this.kairosdMain = kairosdMain;
    this.writeKairosdPlist();
    const left = bootout([this.labels.kairosd]);
    if (left.length) throw new Error(`kairosd's unit did not boot out: ${left.join(", ")}`);
    const boot = launchctl(["bootstrap", domain(), this.files.kairosd]);
    if (boot.status !== 0) throw new Error(`launchctl bootstrap ${this.labels.kairosd} failed: ${(boot.stderr || boot.stdout).trim()}`);
  }

  pid(unit) {
    return jobPid(this.labels[unit]);
  }

  /** `launchctl kill <signal>`: the job's own process only, as launchd delivers it. */
  kill(unit, signal) {
    return launchctl(["kill", signal, target(this.labels[unit])]).status === 0;
  }

  /** `kickstart -k` stops a running job and starts it again; without it, starts it if stopped. */
  kickstart(unit, { restart = false } = {}) {
    return launchctl(["kickstart", ...(restart ? ["-k"] : []), target(this.labels[unit])]).status === 0;
  }

  /** kairosd first, so it never kickstarts the host again; the host drains on its SIGTERM. */
  uninstall() {
    if (!this.installed) return [];
    this.installed = false;
    return bootout([this.labels.kairosd, this.labels.host]);
  }
}
