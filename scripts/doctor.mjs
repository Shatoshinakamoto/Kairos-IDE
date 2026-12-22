#!/usr/bin/env node
// KAI-240: checks this computer against scripts/dependencies.json and says what is missing, with
// the command that installs it. It changes nothing. It imports only node: modules and avoids
// newer syntax, because it also has to run on the old Node it is about to report (14 or later).
//
// Usage: node scripts/doctor.mjs [--json] [--commands] [--skip-app] [--skip <id>,...] [--app-support]
//   --json       one JSON object for scripts
//   --commands   only the install commands for what is required and missing, one per line
//   --skip-app   leave out what only the desktop app needs
//   --skip       leave out named dependencies
//   --app-support only why this system cannot take the desktop app (nothing if it can), or
//                "package-lists-empty" if that is not known until the package lists are downloaded
// Exit: 0 nothing required is missing; 1 something is; 2 wrong usage or an unsupported system.
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDENTITY } from "./fork-identity.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
export const USAGE = "Usage: node scripts/doctor.mjs [--json] [--commands] [--skip-app] [--skip <id>,...] [--app-support]\n";

export function loadDependencies(file = join(REPO, "scripts", "dependencies.json")) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Which entry of `systems` this computer is, or null. */
export function detectSystem(spec, platform = process.platform, osRelease = null) {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform !== "linux") return null;
  let text = osRelease;
  if (text === null) {
    try { text = readFileSync("/etc/os-release", "utf8"); } catch { return null; }
  }
  const value = (key) => {
    const match = new RegExp(`^${key}=(.*)$`, "m").exec(text);
    return match ? match[1].replace(/"/g, "").toLowerCase().split(/\s+/) : [];
  };
  const ids = value("ID").concat(value("ID_LIKE"));
  for (const id of ids) {
    for (const key of Object.keys(spec.systems)) {
      if ((spec.systems[key].osRelease || []).includes(id)) return key;
    }
  }
  return null;
}

/** Where install.sh and install.ps1 put the pinned Node and pnpm: the user's own folder, never a system one. */
export function toolchainDir(platform = process.platform, env = process.env, home = homedir()) {
  if (env.KAIROS_TOOLCHAIN) return env.KAIROS_TOOLCHAIN;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), IDENTITY.unixFolder, "toolchain");
  return join(home, ".local", "share", "kairos-toolchain");
}

export const nodeFolder = (version, platform, arch) => `node-v${version}-${platform === "win32" ? "win" : platform}-${arch}`;

function applies(dependency, system) {
  return (dependency.systems || []).includes(system)
    || Boolean(dependency.packages && dependency.packages[system])
    || Boolean(dependency.install && dependency.install[system]);
}

function searchPath(context) {
  const { platform, arch, env, home, spec } = context;
  const tools = toolchainDir(platform, env, home);
  const node = join(tools, nodeFolder(spec.pins.node, platform, arch));
  const ours = platform === "win32" ? [node, join(tools, "pnpm")] : [join(node, "bin"), join(tools, "bin")];
  // Our own toolchain wins, as it does in the installers; cargo is found even before a new login.
  return ours.concat((env.PATH || env.Path || "").split(delimiter).filter(Boolean), [join(env.CARGO_HOME || join(home, ".cargo"), "bin")]);
}

export function findCommand(name, directories, platform = process.platform) {
  const names = platform === "win32" ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  for (const directory of directories) {
    for (const file of names) {
      const path = join(directory, file);
      try {
        if (!statSync(path).isFile()) continue;
        if (platform !== "win32") accessSync(path, constants.X_OK);
        return path;
      } catch { /* not here */ }
    }
  }
  return null;
}

function runner(context) {
  const path = searchPath(context).join(delimiter);
  const env = Object.assign({}, context.env, { PATH: path, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" });
  delete env.Path;
  return (command, args, options) => {
    const windowsScript = context.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    const result = spawnSync(windowsScript ? `"${command}"` : command, args, Object.assign({ encoding: "utf8", timeout: 20000, env, shell: windowsScript, windowsHide: true }, options));
    return { ok: !result.error && result.status === 0, text: `${result.stdout || ""}`.trim() };
  };
}

const found = (version, detail) => ({ status: "ok", found: version || null, detail: detail || null });
const missing = (detail) => ({ status: "missing", found: null, detail: detail || null });

function checkPin(dependency, context) {
  const { run, locate, spec } = context;
  const want = spec.pins[dependency.pin];
  if (dependency.pin === "rust") {
    if (locate("rustup")) {
      const list = run(locate("rustup"), ["toolchain", "list"]).text;
      if (list.split("\n").some((line) => line.startsWith(`${want}-`))) return found(want, "through rustup");
    }
    // Homebrew and distribution compilers ignore rust-toolchain.toml, so ask for the version itself.
    const rustc = locate("rustc");
    const version = rustc && !locate("rustup") ? (/^rustc (\S+)/.exec(run(rustc, ["--version"]).text) || [])[1] : null;
    if (version === want) return found(want, rustc);
    return version ? { status: "wrong-version", found: version, detail: rustc } : missing(locate("rustup") ? `rustup is here, toolchain ${want} is not` : null);
  }
  const file = locate(dependency.pin);
  if (!file) return missing();
  // Outside the repository, so pnpm reports itself and does not download the version package.json names.
  const version = run(file, ["--version"], { cwd: tmpdir() }).text.replace(/^v/, "").split("\n").pop();
  if (version === want) return found(version, file);
  if (dependency.pin === "pnpm" && Number(version.split(".")[0]) >= 10) return found(version, `switches itself to ${want} inside the repository`);
  return { status: "wrong-version", found: version || "unknown", detail: file };
}

function compiles(compiler, run) {
  const directory = mkdtempSync(join(tmpdir(), "kairos-doctor-"));
  try {
    writeFileSync(join(directory, "probe.c"), "#include <stdio.h>\nint main(void) { return puts(\"ok\") < 0; }\n");
    return run(compiler, [join(directory, "probe.c"), "-o", join(directory, "probe")]).ok;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function checkProbe(probe, context) {
  const { run, locate, arch, env } = context;
  if (probe.command) return locate(probe.command) ? found(null, locate(probe.command)) : missing();
  if (probe.anyCommand) {
    const names = probe.anyCommand.filter((name) => locate(name));
    return names.length ? found(null, names.join(", ")) : missing();
  }
  if (probe.anyFile) return probe.anyFile.some((file) => existsSync(file)) ? found() : missing();
  if (probe.succeeds) {
    const file = probe.succeeds[0].startsWith("/") ? probe.succeeds[0] : locate(probe.succeeds[0]);
    return file && run(file, probe.succeeds.slice(1)).ok ? found() : missing();
  }
  if (probe.compiles) {
    if (!locate(probe.compiles)) return missing();
    return compiles(locate(probe.compiles), run) ? found(null, locate(probe.compiles)) : missing(`${probe.compiles} is here but cannot build a small program`);
  }
  if (probe.pkgConfig) {
    const pkgConfig = locate("pkg-config");
    if (!pkgConfig) return missing("pkg-config is needed to look for it");
    const version = run(pkgConfig, ["--modversion", probe.pkgConfig]);
    return version.ok ? found(version.text) : missing();
  }
  if (probe.vswhere) {
    const vswhere = join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft Visual Studio", "Installer", "vswhere.exe");
    if (!existsSync(vswhere)) return missing();
    const at = run(vswhere, ["-latest", "-products", "*", "-requires", probe.vswhere[arch] || probe.vswhere.x64, "-property", "installationPath"]);
    return at.ok && at.text ? found(null, at.text) : missing("Visual Studio is here without the C++ tools");
  }
  if (probe.webview2) {
    const client = "Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    for (const key of [`HKLM\\SOFTWARE\\WOW6432Node\\${client}`, `HKLM\\SOFTWARE\\${client}`, `HKCU\\Software\\${client}`]) {
      const version = /pv\s+REG_SZ\s+(\S+)/.exec(run("reg", ["query", key, "/v", "pv"]).text);
      if (version && version[1] !== "0.0.0.0") return found(version[1]);
    }
    return missing();
  }
  throw new Error(`Unknown probe ${JSON.stringify(probe)}`);
}

function hasPackageLists() {
  try { return readdirSync("/var/lib/apt/lists").some((name) => /_Packages(\.\w+)?$/.test(name)); } catch { return false; }
}

/**
 * Whether this system can take the desktop app, asked before anything is built for it. On Linux the
 * package needs a new enough C library, and WebKitGTK 4.1 from the system's own package manager.
 */
export function appSupport(needs, context) {
  if (!needs) return { status: "yes", reason: null };
  const no = (why) => ({ status: "no", reason: `The desktop app cannot be installed on this system because ${why}; the background services and the kairos command can.` });
  if (needs.none) return no("there is no package of it for this Linux yet");
  const { run, locate } = context;
  const glibc = locate("getconf") ? (/^glibc (\d+)\.(\d+)/.exec(run(locate("getconf"), ["GNU_LIBC_VERSION"]).text) || null) : null;
  if (glibc) {
    const want = needs.glibc.split(".").map(Number);
    const major = Number(glibc[1]), minor = Number(glibc[2]);
    if (major < want[0] || (major === want[0] && minor < want[1])) return no(`it needs glibc ${needs.glibc} or newer and this system has ${major}.${minor}`);
  }
  if (locate("apt-cache") && !run(locate("apt-cache"), ["show", needs.package]).ok) {
    if (!(context.hasPackageLists || hasPackageLists)()) return { status: "package-lists-empty", reason: null };
    return no(`its package manager does not offer WebKitGTK 4.1 (${needs.package})`);
  }
  return { status: "yes", reason: null };
}

const quote = (text) => `"${text}"`;

function pinCommand(pin, context) {
  const { spec, platform, arch, env, home, locate } = context;
  const want = spec.pins[pin];
  const tools = toolchainDir(platform, env, home);
  const folder = nodeFolder(want, platform, arch);
  if (pin === "node") {
    const archive = `${folder}.${platform === "win32" ? "zip" : "tar.gz"}`;
    const sha = spec.nodeSha256[archive.slice(`node-v${want}-`.length)];
    if (!sha) return null;
    const url = `https://nodejs.org/dist/v${want}/${archive}`;
    const file = join(tools, archive);
    if (platform === "win32") {
      return `New-Item -ItemType Directory -Force '${tools}' | Out-Null; Invoke-WebRequest -UseBasicParsing '${url}' -OutFile '${file}'; if ((Get-FileHash '${file}' -Algorithm SHA256).Hash -ne '${sha}') { throw 'Node checksum does not match' }; Expand-Archive -Force '${file}' '${tools}'; Remove-Item '${file}'`;
    }
    const check = platform === "darwin" ? "shasum -a 256 -c -" : "sha256sum -c -";
    return `mkdir -p ${quote(tools)} && curl -fsSL -o ${quote(file)} ${url} && echo "${sha}  ${file}" | ${check} && tar -xzf ${quote(file)} -C ${quote(tools)} && rm ${quote(file)}`;
  }
  if (pin === "pnpm") return platform === "win32"
    ? `npm install --global --prefix '${join(tools, "pnpm")}' pnpm@${want}`
    : `npm install --global --prefix ${quote(tools)} pnpm@${want}`;
  const toolchain = `toolchain install ${want} --profile minimal`;
  if (locate("rustup")) return `rustup ${toolchain}`;
  if (platform === "win32") return `winget install --exact --id Rustlang.Rustup; & "$env:USERPROFILE\\.cargo\\bin\\rustup.exe" ${toolchain}`;
  return `curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain ${want}`;
}

export function packageCommand(manager, packages, root) {
  const sudo = root ? "" : "sudo ";
  if (manager === "apt") return `${sudo}apt-get update && ${sudo}apt-get install -y --no-install-recommends ${packages.join(" ")}`;
  if (manager === "dnf") return `${sudo}dnf install -y --setopt=install_weak_deps=False ${packages.join(" ")}`;
  throw new Error(`No package command for ${manager}`);
}

/** Everything the report prints. `overrides` are test seams. */
export function diagnose(overrides = {}) {
  const context = Object.assign({ spec: loadDependencies(), platform: process.platform, arch: process.arch, env: process.env, home: homedir(), root: typeof process.getuid === "function" && process.getuid() === 0, skipApp: false, skip: [] }, overrides);
  const { spec } = context;
  const system = context.system || detectSystem(spec, context.platform);
  if (!system) return { system: null, ok: false, checks: [], commands: [] };
  const manager = spec.systems[system].manager;
  const directories = searchPath(context);
  if (!context.locate) context.locate = (name) => findCommand(name, directories, context.platform);
  if (!context.run) context.run = runner(context);
  const app = context.skipApp ? null : appSupport(spec.systems[system].app, context);
  const withApp = app !== null && app.status !== "no";
  const checks = [];
  for (const dependency of spec.dependencies) {
    if (!applies(dependency, system) || context.skip.includes(dependency.id)) continue;
    if (!withApp && dependency.part === "app") continue;
    const result = dependency.pin ? checkPin(dependency, context) : checkProbe(dependency.probe, context);
    const packages = (dependency.packages && dependency.packages[system]) || null;
    let command = null;
    if (result.status !== "ok") {
      if (dependency.pin) command = pinCommand(dependency.pin, context);
      else if (packages) command = packageCommand(manager, packages, context.root);
      else command = (dependency.install && dependency.install[system]) || null;
    }
    checks.push({
      id: dependency.id, name: dependency.name, need: dependency.need, part: dependency.part, reason: dependency.reason,
      wanted: dependency.pin ? spec.pins[dependency.pin] : null, status: result.status, found: result.found, detail: result.detail,
      packages: result.status === "ok" ? null : packages, command, hint: result.status === "ok" ? null : dependency.hint || null,
    });
  }
  const broken = checks.filter((check) => check.status !== "ok" && check.need !== "optional");
  // One package-manager call for all system packages, then the rest in list order (Node before pnpm).
  const packages = [].concat(...broken.map((check) => check.packages || []));
  const commands = packages.length ? [packageCommand(manager, packages, context.root)] : [];
  for (const check of broken) if (!check.packages && check.command && !commands.includes(check.command)) commands.push(check.command);
  return { system, systemName: spec.systems[system].name, arch: context.arch, ok: broken.length === 0, app, checks, commands };
}

export function render(report) {
  const lines = [`Kairos needs, on ${report.systemName} (${report.arch}):`, ""];
  const mark = { ok: "ok     ", missing: "MISSING", "wrong-version": "WRONG  " };
  for (const check of report.checks) {
    const state = check.status !== "ok" && check.need === "optional" ? "not set" : mark[check.status];
    const version = check.status === "wrong-version" ? ` (found ${check.found}, needs ${check.wanted})` : check.found ? ` ${check.found}` : check.wanted ? ` ${check.wanted}` : "";
    const need = check.need === "optional" ? "optional" : `to ${check.need}${check.part === "app" ? ", desktop app only" : ""}`;
    lines.push(`  ${state} ${check.name}${version}  [${need}]`);
    if (check.status !== "ok") {
      lines.push(`          ${check.reason}`);
      if (check.detail) lines.push(`          ${check.detail}`);
      if (check.command) lines.push(`          install: ${check.command}`);
      if (check.hint) lines.push(`          ${check.hint}`);
    }
  }
  if (report.app && report.app.reason) lines.push("", report.app.reason);
  lines.push("", report.ok ? "Nothing required is missing." : "Something required is missing. `scripts/install.sh` (macOS, Linux) or `scripts/install.ps1` (Windows) can install it, and asks first.");
  return `${lines.join("\n")}\n`;
}

export function parseArgs(argv) {
  const options = { json: false, commands: false, skipApp: false, skip: [], appSupport: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--json") options.json = true;
    else if (argv[i] === "--commands") options.commands = true;
    else if (argv[i] === "--skip-app") options.skipApp = true;
    else if (argv[i] === "--app-support") options.appSupport = true;
    else if (argv[i] === "--help") options.help = true;
    else if (argv[i] === "--skip" && argv[i + 1]) options.skip = argv[(i += 1)].split(",");
    else throw new Error(`Unknown or incomplete option ${argv[i]}`);
  }
  return options;
}

function main(argv) {
  let options;
  try { options = parseArgs(argv); } catch (error) { process.stderr.write(`kairos doctor: ${error.message}\n${USAGE}`); return 2; }
  if (options.help) { process.stdout.write(USAGE); return 0; }
  const report = diagnose({ skipApp: options.skipApp, skip: options.skip });
  if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else if (!report.system) process.stderr.write("kairos doctor: this system is not one Kairos has a dependency list for (macOS, Ubuntu, Debian, Fedora, Windows).\n");
  else if (options.appSupport) process.stdout.write(report.app && report.app.status !== "yes" ? `${report.app.reason || report.app.status}\n` : "");
  else if (options.commands) process.stdout.write(report.commands.map((command) => `${command}\n`).join(""));
  else process.stdout.write(render(report));
  return report.system ? (report.ok ? 0 : 1) : 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) process.exitCode = main(process.argv.slice(2));
