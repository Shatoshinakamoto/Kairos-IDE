// KAI-240: the dependency list, the doctor that checks it, and install.sh that installs from it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NODE_VERSION } from "../cli-runtime.mjs";
import { detectSystem, diagnose, findCommand, loadDependencies, nodeFolder, packageCommand, parseArgs, render } from "../doctor.mjs";
import { selectSteps, STEPS, table, unmet } from "../install-check/plan.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const spec = loadDependencies();
const posix = { skip: process.platform === "win32" ? "bash script" : false };

test("the pins equal package.json, rust-toolchain.toml and the staged runtime", () => {
  const manifest = JSON.parse(read("package.json"));
  assert.equal(spec.pins.node, manifest.devEngines.runtime.version);
  assert.equal(spec.pins.node, manifest.engines.node);
  assert.equal(spec.pins.node, NODE_VERSION);
  assert.equal(spec.pins.pnpm, manifest.packageManager.split("@")[1]);
  assert.equal(spec.pins.rust, /^channel = "(.+)"$/m.exec(read("rust-toolchain.toml"))[1]);
});

test("every dependency says why it is needed and how it is found and installed", () => {
  const ids = spec.dependencies.map((dependency) => dependency.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const dependency of spec.dependencies) {
    assert.ok(["build", "run", "optional"].includes(dependency.need), dependency.id);
    assert.ok(["services", "app"].includes(dependency.part), dependency.id);
    assert.ok(dependency.reason.length > 10, dependency.id);
    assert.ok(dependency.pin ? spec.pins[dependency.pin] : dependency.probe, dependency.id);
    for (const system of [...(dependency.systems ?? []), ...Object.keys(dependency.packages ?? {}), ...Object.keys(dependency.install ?? {})]) assert.ok(spec.systems[system], `${dependency.id}: ${system}`);
  }
});

test("the install guide names every required dependency and pin", () => {
  const guide = read("docs/install.md");
  for (const dependency of spec.dependencies) if (dependency.need !== "optional" && !dependency.pin) assert.ok(guide.includes(dependency.name), dependency.name);
  for (const version of Object.values(spec.pins)) assert.ok(guide.includes(version), version);
  for (const { packages } of spec.dependencies) for (const name of packages?.debian ?? []) if (name !== "gh" && name !== "zsh" && name !== "python3") assert.ok(guide.includes(name), name);
});

test("a system is recognised from os-release, including derivatives", () => {
  assert.equal(detectSystem(spec, "linux", 'NAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n'), "debian");
  assert.equal(detectSystem(spec, "linux", "ID=linuxmint\nID_LIKE=\"ubuntu debian\"\n"), "debian");
  assert.equal(detectSystem(spec, "linux", "ID=fedora\n"), "fedora");
  assert.equal(detectSystem(spec, "linux", "ID=arch\n"), null);
  assert.equal(detectSystem(spec, "darwin"), "macos");
  assert.equal(detectSystem(spec, "win32"), "windows");
});

const bare = { spec, env: { PATH: "/nowhere" }, home: "/home/someone", root: false, run: () => ({ ok: false, text: "" }), locate: () => null };

test("a bare Ubuntu gets one package command, then Node, pnpm and Rust in order", () => {
  const report = diagnose({ ...bare, system: "debian", platform: "linux", arch: "x64" });
  assert.equal(report.ok, false);
  // The certificate file is looked for on this computer, so it may or may not be in the list.
  assert.match(report.commands[0], /^sudo apt-get update && sudo apt-get install -y --no-install-recommends curl (ca-certificates )?gcc libc6-dev git procps pkg-config libwebkit2gtk-4\.1-dev$/);
  assert.match(report.commands[1], /node-v24\.24\.0-linux-x64\.tar\.gz.*dde10a3a9dc4b3a9.*sha256sum -c/);
  assert.match(report.commands[2], /npm install --global --prefix .* pnpm@11\.28\.9/);
  assert.match(report.commands[3], /rustup\.rs.*--default-toolchain 1\.99\.1/);
  assert.equal(report.commands.length, 4);
});

test("a Linux that cannot take the app gets the services, and one sentence saying why", () => {
  const linux = ({ system = "debian", glibc = "2.39", offered = true, lists = true }) => diagnose({
    ...bare, system, platform: "linux", arch: "x64", hasPackageLists: () => lists,
    locate: (name) => (["getconf", "apt-cache"].includes(name) ? name : null),
    run: (file) => (file === "getconf" ? { ok: true, text: `glibc ${glibc}` } : { ok: file === "apt-cache" && offered, text: "" }),
  });
  const installsApp = (report) => report.commands.join(" ").includes("webkit");
  for (const glibc of ["2.39", "2.41", "3.0"]) assert.deepEqual([linux({ glibc }).app.status, installsApp(linux({ glibc }))], ["yes", true], glibc);
  for (const [options, why] of [
    [{ glibc: "2.36" }, /needs glibc 2\.39 or newer and this system has 2\.36;/],
    [{ offered: false }, /does not offer WebKitGTK 4\.1/],
    [{ system: "fedora" }, /no package of it for this Linux yet/],
  ]) {
    const report = linux(options);
    assert.equal(report.app.status, "no");
    assert.match(report.app.reason, why);
    assert.ok(!installsApp(report) && !report.checks.some((check) => check.part === "app"));
    assert.match(render(report), why);
  }
  // A fresh container has no package lists: that is not the same as a system without the package.
  assert.deepEqual(linux({ offered: false, lists: false }).app, { status: "package-lists-empty", reason: null });
  assert.equal(detectSystem(spec, "linux", 'ID="rocky"\nID_LIKE="rhel centos fedora"\n'), "fedora");
  // The same floor as the package itself declares.
  assert.ok(read("apps/desktop/scripts/package-linux.mjs").includes(`"libc6 (>= ${spec.systems.debian.app.glibc})"`));
});

test("--skip-app leaves out what only the desktop app needs; optional gaps never fail", () => {
  const report = diagnose({ ...bare, system: "debian", platform: "linux", arch: "arm64", skipApp: true });
  assert.ok(!report.checks.some((check) => check.part === "app"));
  assert.ok(!report.commands.join(" ").includes("webkit"));
  const versions = { node: "v24.24.0", pnpm: "11.28.9", rustc: "rustc 1.99.1 (x)" };
  const all = diagnose({
    ...bare, system: "macos", platform: "darwin", arch: "arm64",
    locate: (name) => (versions[name] ? `/bin/${name}` : null),
    run: (file) => ({ ok: true, text: versions[file.split("/").pop()] ?? "" }),
  });
  assert.equal(all.ok, true);
  assert.ok(all.checks.some((check) => check.need === "optional" && check.status === "missing"));
  assert.match(render(all), /Nothing required is missing/);
});

test("a wrong version is told apart from a missing tool", () => {
  const report = diagnose({ ...bare, system: "windows", platform: "win32", arch: "x64", locate: (name) => (name === "node" ? "C:\\node.exe" : null), run: () => ({ ok: true, text: "v20.1.0" }) });
  const node = report.checks.find((check) => check.id === "node");
  assert.deepEqual([node.status, node.found, node.wanted], ["wrong-version", "20.1.0", "24.24.0"]);
  assert.match(node.command, /Get-FileHash.*97cde0e6f2bfc444/);
  assert.equal(report.ok, false);
});

test("small doctor pieces", () => {
  assert.equal(nodeFolder("1.2.3", "win32", "x64"), "node-v1.2.3-win-x64");
  assert.equal(packageCommand("dnf", ["git"], true), "dnf install -y --setopt=install_weak_deps=False git");
  assert.equal(findCommand("no-such-program", [root]), null);
  assert.deepEqual(parseArgs(["--skip", "a,b", "--json"]).skip, ["a", "b"]);
  assert.throws(() => parseArgs(["--nope"]), /Unknown/);
});

test("the doctor imports only node: modules, since it runs before anything is installed", () => {
  const imports = [...read("scripts/doctor.mjs").matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
  assert.ok(imports.length > 3);
  // The fork's name is the one exception, and that file must stay free of imports itself.
  for (const name of imports) assert.match(name, /^(node:.*|\.\/fork-identity\.mjs)$/);
  assert.doesNotMatch(read("scripts/fork-identity.mjs"), /^\s*import\b|\bimport\(|\brequire\(/m);
});

/** A copy of the scripts with stand-in programs, and an empty home folder. */
function fixture(t, { pnpm = "exit 0" } = {}) {
  const base = mkdtempSync(join(tmpdir(), "kairos-install-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"), repo = join(base, "repo"), tools = join(base, "tools");
  for (const directory of [home, join(repo, "scripts"), join(tools, "bin")]) mkdirSync(directory, { recursive: true });
  for (const name of ["install.sh", "dependencies.json", "doctor.mjs", "fork-identity.mjs", "report-failure.mjs"]) cpSync(join(root, "scripts", name), join(repo, "scripts", name));
  const program = (name, body) => { const file = join(tools, "bin", name); writeFileSync(file, `#!/bin/sh\n${body}\n`); chmodSync(file, 0o755); };
  program("node", `[ "$1" = --version ] && { echo v${spec.pins.node}; exit 0; }\nexec ${JSON.stringify(process.execPath)} "$@"`);
  program("pnpm", `echo "pnpm $*" >> "${base}/calls"\n${pnpm}`);
  program("gh", `echo "gh $*" >> "${base}/calls"\nexit 1`);
  const run = (...args) => {
    const env = { HOME: home, PATH: `${join(tools, "bin")}:/usr/bin:/bin`, KAIROS_TOOLCHAIN: tools, KAIROS_REPORT_DRY_RUN: "1", KAIROS_GH: join(tools, "bin", "gh"), KAIROS_SUPPORT: join(base, "support") };
    const result = spawnSync("/bin/bash", [join(repo, "scripts", "install.sh"), ...args], { encoding: "utf8", env, timeout: 60_000, stdio: ["ignore", "pipe", "pipe"], detached: true });
    return { ...result, all: `${result.stdout}${result.stderr}`, calls: existsSync(join(base, "calls")) ? readFileSync(join(base, "calls"), "utf8") : "" };
  };
  return { run, home, repo, program };
}

test("install.sh reads the same values from the list as a JSON parser does", posix, () => {
  const value = (key) => spawnSync("sed", ["-n", `s|^ *"${key}": *"\\(.*\\)",\\{0,1\\}$|\\1|p`, join(root, "scripts/dependencies.json")], { encoding: "utf8" }).stdout.split("\n")[0];
  assert.equal(value("node"), spec.pins.node);
  for (const [key, sha] of Object.entries(spec.nodeSha256)) assert.equal(value(key), sha);
  for (const [key, packages] of Object.entries(spec.bootstrap)) assert.equal(value(key), packages);
  assert.ok(read("scripts/install.sh").includes('s|^ *\\"$1\\": *\\"\\\\(.*\\\\)\\",'));
});

test("install.sh runs one step and stops with the step, the log and the report when it fails", posix, (t) => {
  const { run } = fixture(t, { pnpm: 'echo "ERR_PNPM_BROKEN the registry said no" >&2; exit 7' });
  const result = run("--from", "packages", "--yes");
  assert.equal(result.status, 7, result.all);
  // The report asks pnpm for its version; no later step runs, and a dry run never calls GitHub.
  assert.deepEqual(result.calls.split("\n").filter((line) => line && line !== "pnpm --version"), ["pnpm install --frozen-lockfile"]);
  const log = /^Log: (.+)$/m.exec(result.stderr)[1];
  assert.match(result.stderr, /^FAILED: step "packages" \(exit 7\)$/m);
  assert.match(result.stderr, /--from packages/);
  assert.match(readFileSync(log, "utf8"), /ERR_PNPM_BROKEN/);
  assert.match(result.stderr, /^Title: Install step packages failed/m);
});

test("install.sh changes nothing when nobody can agree", posix, (t) => {
  const { home } = fixture(t);
  // No toolchain here: it must ask for the Node download and stop.
  const bareRun = spawnSync("/bin/bash", [join(root, "scripts/install.sh"), "--only", "dependencies", "--no-report"], {
    encoding: "utf8", detached: true, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, env: { HOME: home, PATH: "/usr/bin:/bin", KAIROS_TOOLCHAIN: join(home, "tools") },
  });
  assert.equal(bareRun.status, 1, bareRun.stdout + bareRun.stderr);
  assert.match(bareRun.stdout, /Nobody is at the terminal to agree/);
  assert.equal(existsSync(join(home, "tools")), false);
});

// Never on a Mac: the services and app steps are for replacing a real installation there, even when
// this test's home folder is a temporary one. On Linux, stand-ins play macOS.
const asMac = { skip: process.platform !== "linux" ? "runs on Linux only, with stand-ins for uname and ditto" : false };
test("install.sh swaps the Mac app without deleting the old one, and keeps it when the copy fails", asMac, (t) => {
  const { run, home, repo, program } = fixture(t);
  program("uname", '[ "$1" = -m ] && echo arm64 || echo Darwin');
  program("ditto", 'exec cp -R "$1" "$2"');
  program("rustc", "echo host: stand-in");
  const app = join(home, "Applications", "Kairos Fork.app");
  const scripts = join(repo, "apps/desktop/scripts");
  mkdirSync(scripts, { recursive: true });
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "version"), "old");
  writeFileSync(join(scripts, "package-mac.mjs"), "");
  assert.equal(run("--only", "app", "--yes", "--no-report").status, 1, "there is no built app to copy");
  assert.equal(readFileSync(join(app, "version"), "utf8"), "old");
  const built = join(repo, "apps/desktop/release/local/Kairos Fork.app");
  mkdirSync(built, { recursive: true });
  writeFileSync(join(built, "version"), "new");
  const result = run("--only", "app", "--yes", "--no-report");
  assert.equal(result.status, 0, result.all);
  assert.equal(readFileSync(join(app, "version"), "utf8"), "new");
  const trash = join(home, ".Trash"), kept = readdirSync(trash);
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(join(trash, kept[0], "version"), "utf8"), "old");
  assert.deepEqual(readdirSync(join(home, "Applications")), ["Kairos Fork.app"]);
});

test("an unattended install.sh is 0 only when the services run and the app is installed", asMac, (t) => {
  const { run, repo, program } = fixture(t);
  program("cargo", "exit 0");
  program("rustc", "echo host: stand-in");
  const installer = (body) => writeFileSync(join(repo, "scripts", "install-cli.mjs"), body);
  const services = () => run("--from", "packages", "--yes", "--skip-app", "--no-report");
  installer('console.log(JSON.stringify({ status: "installed" }, null, 2));');
  assert.equal(services().status, 0);
  installer('console.log(JSON.stringify({ status: "installed-not-started" }, null, 2)); console.error("start it with: this command");');
  const stopped = services();
  assert.equal(stopped.status, 3);
  assert.match(stopped.stdout, /start it with: this command[\s\S]*services are NOT running/);
  installer("process.exit(1);");
  assert.equal(services().status, 1);
  program("cargo", "exit 101");
  assert.equal(services().status, 101);
});

test("every removal in install.sh stops on an empty variable", () => {
  const removals = read("scripts/install.sh").split("\n").filter((line) => /\brm\s+-/.test(line));
  assert.equal(removals.length, 1);
  for (const line of removals) assert.ok(!/\$(?!\{\w+:\?\})/.test(line), line);
});

test("install.sh rejects unknown options and steps", posix, (t) => {
  const { run } = fixture(t);
  assert.equal(run("--only", "nope").status, 2);
  assert.equal(run("--bogus").status, 2);
});

test("install checks: a step that did not run is never shown as passed", () => {
  const results = { dependencies: { status: "passed", ms: 61_000, diskBytes: 2 ** 20, commit: "a".repeat(40) }, packages: { status: "failed", ms: 5, note: "exit 1" }, build: { status: "blocked", note: "needs packages" } };
  const text = table(results);
  assert.match(text, /\| dependencies \| passed \| 1 m 1 s \| \+1 MiB \| aaaaaaaa \|/);
  assert.match(text, /\| packages \| FAILED \|/);
  assert.match(text, /\| build \| NOT RUN \| .*needs packages/);
  assert.match(text, /\| services \| NOT RUN \|/);
  assert.equal((text.match(/ passed /g) ?? []).length, 1);
  assert.deepEqual(unmet(STEPS.find((step) => step.name === "build"), results), ["packages"]);
});

test("install checks: every need is an earlier step, and steps can be selected", () => {
  const seen = new Set();
  for (const step of STEPS) {
    for (const need of step.needs) assert.ok(seen.has(need), `${step.name} needs ${need}`);
    seen.add(step.name);
    assert.ok(step.script.length > 20);
  }
  assert.deepEqual(selectSteps({ only: ["build"] }).map((step) => step.name), ["build"]);
  assert.equal(selectSteps({ from: "services" })[0].name, "services");
  assert.throws(() => selectSteps({ from: "nope" }), /Unknown step/);
  assert.ok(readdirSync(join(root, "scripts/install-check/guest")).length === STEPS.length);
});
