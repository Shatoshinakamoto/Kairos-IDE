// Assembles the daemon payload that the app bundle carries in
// Contents/Resources/daemon (M13 section 4): the Tauri bundler copies it through
// bundle.resources (package-mac.mjs). The layout matches one
// <support>/runtime/<version>/ folder, so staging is a verified copy.
//
// Two payloads:
//
// --payload real (the Tauri app, KAI-079 decision A, KAI-081): the real CLI and
// service runtime from scripts/cli-runtime.mjs stageRuntime, hoisted so it has
// no symlink (Rust staging copies regular files only):
//
//   daemon/
//     manifest.json            version, source_commit, pins, every file's sha256, size, mode
//     package.json             {"type":"module"}
//     node/bin/node            standalone Node 24.24.0 (D2: A + T1), official archive pinned by hash
//     node_modules/@kairos/*   kairosd, kairos-term, the CLI, and their workspace packages
//     node_modules/<package>   better-sqlite3 13.0.3 and the other runtime dependencies, one copy each
//     node_modules/migrations  the SQL migrations, where @kairos/storage's default finds them
//     kairosd/main.js          imports the real coordinator entry
//     kairos-term/main.js      imports the real terminal model entry
//     kairos-pty/kairos-pty    the Rust PTY host
//     bin/kairos               the CLI, relative to its own runtime folder
//     bin/kairos-services      unit installer (sh wrapper), bin/kairos-services.js, bin/service-units.mjs, bin/service-manager/
//     bin/report-failure.mjs   files a GitHub issue for a failed step, when the user agreed to it
//
// On Windows the programs end in .exe, bin/kairos.cmd is the CLI for cmd and PowerShell, and the payload
// follows the rules in windows-payload.mjs (KWB-10). `--cross` on Linux puts together a Windows payload
// for checks only: it needs --host <kairos-pty.exe>, its Node cannot be started here (the archive's hash
// is checked instead), and its manifest says "cross_built": true, so that package-windows.mjs refuses it
// for a real package.
//
// --payload stub (the CLI default; the payload tests use it):
// the KAI-008 stub daemons from conformance/packaging/stubs. The app's Rust
// staging refuses it (no source_commit), because its kairos-services uses the
// real launchd label.
//
//     package.json             {"type":"module"} for the stubs
//     lib/common.js            stub helpers
//     kairosd/main.js          stub coordinator; loads better-sqlite3
//     kairos-pty/kairos-pty    the Rust PTY host (default); with --pty-host node, instead
//                              kairos-pty/main.js, the stub host that loads node-pty
//     kairos-term/main.js      stub terminal model (D1: C)
//     native/node-pty/         node-pty 1.2.0-beta.18, own layout, this target's prebuilds only
//                              (only with --pty-host node: nothing else loads it)
//     native/better-sqlite3/   better-sqlite3 13.0.3, own layout, this target's prebuild only
//     bin/kairos-services      unit installer (sh wrapper) and bin/kairos-services.js
//
// On macOS it signs inside out (addons, other Mach-O, node) before hashing, so
// the manifest records the signed bytes.
// KAIROS_MAC_IDENTITY picks the identity: "-" (ad hoc, the Phase 0 default),
// a Developer ID name or hash, or "none" to leave binaries as shipped.
//
// The PTY host (stub payload): --pty-host rust (the default) or node, or
// KAIROS_PAYLOAD_PTY_HOST. rust builds the kairos-pty binary from this checkout
// (cargo build --release --locked) and ships it with manifest host_impl
// "portable-pty" (M13 section 4). The real payload always ships the Rust host;
// --host <file> reuses a release binary built from the same Rust sources.
//
// Usage: node scripts/assemble-daemon-payload.mjs [--payload stub|real] [--version <v>] [--out <dir>]
//        [--pty-host node|rust] [--host <kairos-pty>] [--cross]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultCacheDir } from "../../../scripts/ci-guard.mjs";
import { placeKairosServices, placeReportFailure, runtimeDirPrelude, runtimeWrapper, SERVICES_WRAPPER, stageRuntime, windowsCommand } from "../../../scripts/cli-runtime.mjs";
import { sourceState } from "../../../scripts/page-version.mjs";
import { WINDOWS_TARGET } from "../../../scripts/rust-checks.mjs";
import { fullVersion, repoVersion } from "../../../scripts/version.mjs";
import { removeFolder, renameWithPatience, withPatience } from "./package-shared.mjs";
import { unzip } from "./unzip.mjs";
import { checkWindowsPayload, dropSchemaFixtures, MAX_VERSION, pathProblems, WINDOWS_MODE } from "./windows-payload.mjs";

export { placeKairosServices };

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(desktopDir, "..", "..");
const stubsDir = join(repoRoot, "conformance", "packaging", "stubs");
const entitlementsDir = join(desktopDir, "build-resources");

export const NODE_VERSION = "24.24.0";
export const PAYLOAD_PINS = { node: NODE_VERSION, "node-pty": "1.2.0-beta.18", "better-sqlite3": "13.0.3" };

// The lockfile already pins the official Node archive per platform with a
// sha256 integrity, so it is the one source of truth for the D2 runtime.
export function nodeArchiveFromLockfile(lockText, platform = process.platform, arch = process.arch) {
  const nodePlatform = platform === "win32" ? "win" : platform;
  const file = `node-v${NODE_VERSION}-${nodePlatform}-${arch}.${platform === "win32" ? "zip" : "tar.gz"}`;
  const url = `https://nodejs.org/download/release/v${NODE_VERSION}/${file}`;
  const at = lockText.indexOf(`url: ${url}\n`);
  // The integrity line precedes the url inside the same variant block.
  const integrity = at < 0 ? null : /integrity: sha256-([A-Za-z0-9+/=]+)\n(?:(?!archive:)[^]*?)$/.exec(lockText.slice(Math.max(0, at - 400), at));
  if (!integrity) {
    throw new Error(`pnpm-lock.yaml pins no Node ${NODE_VERSION} archive for ${platform}-${arch}`);
  }
  return { url, sha256: Buffer.from(integrity[1], "base64").toString("hex"), file };
}

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

/** The pinned Node archive, from the fork's cache folder or from nodejs.org. SECURITY: used only when its SHA-256 is the pinned one (CWE-494, NIST SI-7). */
async function fetchNodeArchive(archive, log) {
  const dir = join(defaultCacheDir(), "node-archives");
  mkdirSync(dir, { recursive: true });
  const target = join(dir, archive.file);
  if (existsSync(target) && (await sha256File(target)) === archive.sha256) {
    log(`node archive: reusing ${target}`);
    return target;
  }
  log(`node archive: downloading ${archive.url}`);
  const response = await fetch(archive.url);
  if (!response.ok) {
    throw new Error(`GET ${archive.url} returned ${response.status}`);
  }
  const partial = `${target}.partial-${process.pid}`;
  writeFileSync(partial, Buffer.from(await response.arrayBuffer()));
  const actual = await sha256File(partial);
  if (actual !== archive.sha256) {
    rmSync(partial, { force: true });
    throw new Error(`${archive.file} has sha256 ${actual}; pnpm-lock.yaml pins ${archive.sha256}`);
  }
  renameWithPatience(partial, target);
  return target;
}

function copyTree(from, to, keep = () => true) {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const dest = join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(source, dest, keep);
    } else if (entry.isFile() && keep(source)) {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(source, dest);
      chmodSync(dest, statSync(source).mode & 0o777);
    }
  }
}

function packageDir(name) {
  // node-pty is a kairos-pty dependency; better-sqlite3 belongs to packages/storage.
  const owner = name === "node-pty" ? "services/kairos-pty" : "packages/storage";
  const require = createRequire(join(repoRoot, owner, "package.json"));
  return dirname(require.resolve(`${name}/package.json`));
}

function assertVersion(dir, name) {
  const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (version !== PAYLOAD_PINS[name]) {
    throw new Error(`${name} resolved to ${version}; master plan §0 pins ${PAYLOAD_PINS[name]}`);
  }
}

export const PTY_HOSTS = { node: "node-pty", rust: "portable-pty" };
export const DEFAULT_PTY_HOST = "rust";

export function ptyHostFrom(value) {
  const host = value ?? DEFAULT_PTY_HOST;
  if (!Object.hasOwn(PTY_HOSTS, host)) {
    throw new Error(`--pty-host must be ${Object.keys(PTY_HOSTS).join(" or ")}, got ${host}`);
  }
  return host;
}

// The Rust host, built from this checkout so the payload never carries a stale
// binary. Cargo.lock pins every crate (--locked); the binary is its own session
// keeper, so this one file is the whole host.
function buildRustHost(platform, log) {
  const { args, env, file } = rustHostBuild(platform);
  log(`kairos-pty: cargo ${args.join(" ")}`);
  execFileSync("cargo", args, { cwd: repoRoot, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, ...env } });
  return file;
}

/**
 * How to build the host. On Windows its C runtime is built in (KWB-17): a clean Windows 11 has no
 * VCRUNTIME140.dll, and without it the terminal host would not start. The target is named, so that the
 * setting reaches this program only and not the helpers that Cargo builds and runs on the way.
 * @param {string} platform "darwin", "linux" or "win32"
 * @returns {{ args: string[], env: Record<string, string>, file: string }} for cargo, and the program it makes
 */
export function rustHostBuild(platform) {
  const args = ["build", "--release", "--locked", "-p", "kairos-pty"];
  if (platform !== "win32") return { args, env: {}, file: join(repoRoot, "target", "release", "kairos-pty") };
  const target = join(repoRoot, "target");
  return {
    args: [...args, "--target", WINDOWS_TARGET, "--target-dir", target],
    // Cargo reads the first of these before all other settings, so a flag set elsewhere cannot switch this off by accident.
    env: { CARGO_ENCODED_RUSTFLAGS: ["-C", "target-feature=+crt-static"].join("\u001f") },
    file: join(target, WINDOWS_TARGET, "release", "kairos-pty.exe"),
  };
}

function copyRustHost(out, platform, log) {
  const exe = platform === "win32" ? "kairos-pty.exe" : "kairos-pty";
  const from = buildRustHost(platform, log);
  const to = join(out, "kairos-pty", exe);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  chmodSync(to, 0o755);
}

const runtimeJs = (file) => file.endsWith(".js") && !file.endsWith(".test.js");

function copyNodePty(out, platform, arch) {
  const from = packageDir("node-pty");
  assertVersion(from, "node-pty");
  const to = join(out, "native", "node-pty");
  mkdirSync(to, { recursive: true });
  copyFileSync(join(from, "package.json"), join(to, "package.json"));
  copyFileSync(join(from, "LICENSE"), join(to, "LICENSE"));
  copyTree(join(from, "lib"), join(to, "lib"), runtimeJs);
  const prebuilds = join(from, "prebuilds", `${platform}-${arch}`);
  if (existsSync(prebuilds)) {
    copyTree(prebuilds, join(to, "prebuilds", `${platform}-${arch}`), (file) => !file.endsWith(".pdb"));
  } else {
    // Linux has no node-pty prebuild; the install compiled build/Release.
    copyTree(join(from, "build", "Release"), join(to, "build", "Release"), (file) => file.endsWith(".node"));
  }
  const helper = join(to, "prebuilds", `${platform}-${arch}`, "spawn-helper");
  if (platform === "darwin") {
    if (!existsSync(helper)) {
      throw new Error(`node-pty spawn-helper missing for ${platform}-${arch}`);
    }
    // node-pty 1.1.0 shipped it 0644 (M13 section 4); every macOS spawn needs it executable.
    chmodSync(helper, 0o755);
  }
}

function copyBetterSqlite3(out, platform, arch) {
  const from = packageDir("better-sqlite3");
  assertVersion(from, "better-sqlite3");
  const to = join(out, "native", "better-sqlite3");
  mkdirSync(to, { recursive: true });
  copyFileSync(join(from, "package.json"), join(to, "package.json"));
  copyFileSync(join(from, "LICENSE"), join(to, "LICENSE"));
  copyTree(join(from, "lib"), join(to, "lib"), runtimeJs);
  const targets = platform === "linux" ? [`linux-${arch}`, `linuxmusl-${arch}`] : [`${platform}-${arch}`];
  for (const target of targets) {
    const addon = join(from, "prebuilds", `${target}.node`);
    if (!existsSync(addon)) {
      throw new Error(`better-sqlite3 ships no prebuild ${target}.node`);
    }
    mkdirSync(join(to, "prebuilds"), { recursive: true });
    copyFileSync(addon, join(to, "prebuilds", `${target}.node`));
  }
}

export function copyStubs(out, { ptyHost = DEFAULT_PTY_HOST } = {}) {
  const place = [
    ["common.mjs", "lib/common.js", 0o644],
    ["kairosd.mjs", "kairosd/main.js", 0o755],
    ...(ptyHost === "node" ? [["kairos-pty.mjs", "kairos-pty/main.js", 0o755]] : []),
    ["kairos-term.mjs", "kairos-term/main.js", 0o755],
    ["kairos-services.mjs", "bin/kairos-services.js", 0o755],
  ];
  // Stubs are ES modules; native/<package>/package.json keeps each addon CommonJS.
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`);
  for (const [from, to, mode] of place) {
    mkdirSync(dirname(join(out, to)), { recursive: true });
    copyFileSync(join(stubsDir, from), join(out, to));
    chmodSync(join(out, to), mode);
  }
  const wrapper = join(out, "bin", "kairos-services");
  writeFileSync(wrapper, SERVICES_WRAPPER);
  chmodSync(wrapper, 0o755);
}

function walk(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full, base) : [relative(base, full).split(sep).join("/")];
  });
}

function isMachO(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 4) return false;
  const head = bytes.readUInt32BE(0);
  return [0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcefaedfe].includes(head);
}

// Hardened runtime turns on library validation, which only accepts code from
// the process's own Team ID (M13 section 4 rule 4). Ad hoc signatures carry no
// Team ID, so on 2026-11-10 an ad hoc hardened node refused both addons with
// "mapping process and mapped file (non-platform) have different Team IDs".
// Ad hoc builds therefore sign without it; any real identity turns it on.
export const hardenedFor = (identity) => identity !== "-";

// M13 section 4, macOS signing rules 1 to 3: inside out, hardened runtime on
// every Mach-O, and exactly one entitlement (allow-jit) on the Node binary.
export function signMacPayload(out, identity, log) {
  const machO = walk(out).filter((file) => isMachO(join(out, file)));
  const node = "node/bin/node";
  const order = [...machO.filter((file) => file.endsWith(".node")), ...machO.filter((file) => !file.endsWith(".node") && file !== node), node];
  for (const file of order) {
    const args = ["--force", "--sign", identity];
    if (hardenedFor(identity)) {
      args.push("--options", "runtime", "--timestamp");
    }
    if (file === node) {
      args.push("--entitlements", join(entitlementsDir, "entitlements.node.plist"));
    }
    execFileSync("codesign", [...args, join(out, file)], { stdio: ["ignore", "ignore", "inherit"] });
    log(`signed ${file}${hardenedFor(identity) ? " (hardened runtime)" : ""}${file === node ? " (allow-jit)" : ""}`);
  }
  return order;
}

/**
 * The modes a .deb gives its files: 644, or 755 for programs. A clone made under umask 0002, which Ubuntu
 * uses, has 664, and then the packaged files would not match the manifest (KAI-240).
 */
export function standardModes(out) {
  for (const file of walk(out)) {
    const full = join(out, file), mode = statSync(full).mode & 0o777, standard = mode & 0o111 ? 0o755 : 0o644;
    if (mode !== standard) chmodSync(full, standard);
  }
}

export async function buildManifest(out, version, ptyHost = DEFAULT_PTY_HOST) {
  const files = [];
  for (const file of walk(out).filter((name) => name !== "manifest.json").sort()) {
    const full = join(out, file);
    const stat = statSync(full);
    files.push({ path: file, sha256: await sha256File(full), bytes: stat.size, mode: stat.mode.toString(8) });
  }
  return { version, node_version: NODE_VERSION, host_impl: PTY_HOSTS[ptyHostFrom(ptyHost)], ksp_major: 1, pty_ipc_major: 1, files };
}

// The pinned official Node binary and its LICENSE, into <out>/node/.
async function placeNode(out, platform, arch, log) {
  const archive = nodeArchiveFromLockfile(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"), platform, arch);
  const tarball = await fetchNodeArchive(archive, log);
  const top = archive.file.replace(/\.(tar\.gz|zip)$/, "");
  const scratch = join(out, "..", `.node-extract-${process.pid}`);
  removeFolder(scratch);
  mkdirSync(scratch, { recursive: true });
  mkdirSync(join(out, "node", "bin"), { recursive: true });
  // Windows keeps node.exe at the archive root; the payload uses bin/ everywhere.
  const nodeBinary = platform === "win32" ? "node.exe" : "bin/node";
  const nodeTarget = join(out, "node", "bin", platform === "win32" ? "node.exe" : "node");
  const wanted = [`${top}/${nodeBinary}`, `${top}/LICENSE`];
  // Our own reader for the Windows archive: which tar runs there, and whether it reads ZIP files, depends on PATH (unzip.mjs).
  if (tarball.endsWith(".zip")) unzip(readFileSync(tarball), scratch, { only: wanted });
  else execFileSync("tar", ["-xf", tarball, "-C", scratch, ...wanted]);
  copyFileSync(join(scratch, top, nodeBinary), nodeTarget);
  chmodSync(nodeTarget, 0o755);
  copyFileSync(join(scratch, top, "LICENSE"), join(out, "node", "LICENSE"));
  removeFolder(scratch);
  return nodeTarget;
}

export async function assemble({ version, out, platform = process.platform, arch = process.arch, identity = process.env.KAIROS_MAC_IDENTITY ?? "-", ptyHost = process.env.KAIROS_PAYLOAD_PTY_HOST, log = console.error }) {
  const host = ptyHostFrom(ptyHost);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "node", "bin"), { recursive: true });

  await placeNode(out, platform, arch, log);

  copyStubs(out, { ptyHost: host });
  if (host === "rust") {
    copyRustHost(out, platform, log);
  } else {
    copyNodePty(out, platform, arch);
  }
  copyBetterSqlite3(out, platform, arch);

  let signed = [];
  if (platform === "darwin" && identity !== "none") {
    signed = signMacPayload(out, identity, log);
  }
  const manifest = await buildManifest(out, version, host);
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  log(`payload ${version} (${manifest.host_impl}): ${manifest.files.length} files, ${manifest.files.reduce((sum, f) => sum + f.bytes, 0)} bytes, ${signed.length} Mach-O signed with ${platform === "darwin" ? identity : "n/a"}`);
  return manifest;
}

// ---- The real runtime payload (--payload real).

function symlinksUnder(root) {
  const links = [];
  const walkLinks = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) links.push(full);
      else if (entry.isDirectory()) walkLinks(full);
    }
  };
  walkLinks(root);
  return links;
}

function removeEmptyDirs(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirs(join(dir, entry.name));
  }
  if (readdirSync(dir).length === 0) withPatience(() => rmdirSync(dir));
}

const packageName = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;

// Rewrites stageRuntime's linked tree (workspace paths plus vendor/ with
// node_modules symlinks) into one node_modules/ folder with exactly one real
// copy of each package, as a hoisting package manager lays it out. Node's
// resolution walks up to <rt>/node_modules from every package, so the graph
// resolves without links, and no module or native addon loads twice. The SQL
// migrations move to node_modules/migrations, where @kairos/storage's default
// (`../../../migrations/` from its dist/) finds them. Two packages that claim
// one name fail assembly instead of shadowing each other.
export function hoistRuntime(rt, roots) {
  const byName = new Map();
  const claim = (name, dir) => {
    const prior = byName.get(name);
    if (prior && prior !== dir) throw new Error(`two packages claim ${name}: ${relative(rt, prior)} and ${relative(rt, dir)}`);
    byName.set(name, dir);
  };
  for (const root of roots) claim(packageName(join(rt, root)), realpathSync(join(rt, root)));
  const links = symlinksUnder(rt);
  for (const link of links) {
    const target = realpathSync(link);
    if (!target.startsWith(`${realpathSync(rt)}${sep}`)) throw new Error(`runtime link escapes the payload: ${relative(rt, link)}`);
    claim(packageName(target), target);
  }
  // unlink removes the link alone, on Windows too, where these are junctions (CWE-59).
  for (const link of links) unlinkSync(link);
  const realRt = realpathSync(rt);
  const moved = new Map();
  for (const [name, dir] of byName) {
    const dest = join(realRt, "node_modules", ...name.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    renameWithPatience(dir, dest);
    moved.set(relative(realRt, dir).split(sep).join("/"), `node_modules/${name}`);
  }
  renameWithPatience(join(realRt, "migrations"), join(realRt, "node_modules", "migrations"));
  for (const group of ["apps", "services", "packages", "vendor"]) removeEmptyDirs(join(realRt, group));
  for (const node of ["node_modules"]) removeEmptyDirs(join(realRt, node));
  const left = ["apps", "services", "packages", "vendor"].filter((group) => existsSync(join(realRt, group)));
  if (left.length) throw new Error(`hoisting left files outside node_modules: ${left.join(", ")}`);
  if (symlinksUnder(rt).length) throw new Error("hoisting left a symlink");
  return moved;
}

// Points the fixed entry files at the hoisted packages. Windows has two for the CLI: bin/kairos for Git
// Bash, and bin/kairos.cmd for cmd and PowerShell.
export function rewriteEntries(rt, moved, platform = process.platform) {
  const relocate = (path) => {
    for (const [from, to] of moved) if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`;
    throw new Error(`entry ${path} is in no hoisted package`);
  };
  const cli = relocate("apps/cli/dist/main.js"), entries = [cli];
  for (const directory of ["kairosd", "kairos-term"]) {
    const file = join(rt, directory, "main.js");
    const entry = JSON.parse(/^import (".*");\n$/.exec(readFileSync(file, "utf8"))[1]).replace(/^\.\.\//, "");
    writeFileSync(file, `import ${JSON.stringify(`../${relocate(entry)}`)};\n`);
    entries.push(relocate(entry));
  }
  writeFileSync(join(rt, "bin", "kairos"), runtimeWrapper(cli, runtimeDirPrelude(platform)), { mode: 0o755 });
  if (platform === "win32") writeFileSync(join(rt, "bin", "kairos.cmd"), windowsCommand(cli));
  for (const entry of entries) if (!existsSync(join(rt, entry))) throw new Error(`hoisting lost ${entry}`);
}

// better-sqlite3 ships every platform's prebuild and its C sources; the
// runtime loads only prebuilds/<platform>-<arch>.node (as the stub payload's
// copyBetterSqlite3 does). Drops the rest, and fails if this target's is missing.
export function pruneForeignPrebuilds(rt, platform = process.platform, arch = process.arch) {
  const dir = join(rt, "node_modules", "better-sqlite3");
  const keep = `${platform}-${arch}.node`;
  if (!existsSync(join(dir, "prebuilds", keep))) throw new Error(`better-sqlite3 ships no prebuild ${keep}`);
  const removed = [];
  for (const name of readdirSync(join(dir, "prebuilds")).filter((name) => name !== keep)) {
    withPatience(() => rmSync(join(dir, "prebuilds", name)));
    removed.push(`prebuilds/${name}`);
  }
  for (const name of ["deps", "src"]) {
    if (existsSync(join(dir, name))) {
      removeFolder(join(dir, name));
      removed.push(`${name}/`);
    }
  }
  return removed;
}

/**
 * The full commit and whether the source differs from it: a changed file, or a new one that is in no commit.
 * The same question as for the pages (scripts/page-version.mjs), so all parts of a build give one answer.
 * @throws when Git cannot say. SECURITY: a build must not name the commit of a repository around it (CWE-345)
 */
export function sourceRevision(repo = repoRoot) {
  const state = sourceState(repo);
  if (state === null) throw new Error("Git cannot say which commit this is. Build from a clone, not from an unpacked archive");
  return { commit: state.commit, dirty: state.changed };
}

/**
 * The manifest version: the app version plus the source commit, so two builds of one version never share a
 * runtime folder. A checkout with changes adds ".dirty." and a short hash of the payload's files. Otherwise
 * the app would take the second such build for the first, which is already in the data folder, and go on
 * with the old services.
 * @param {string} version
 * @param {string} commit
 * @param {{ path: string, sha256: string }[]} [changedFiles] every file of the payload, when the source was changed
 */
export function runtimeVersion(version, commit, changedFiles) {
  const full = fullVersion(version, commit);
  if (changedFiles === undefined) return full;
  return `${full}.dirty.${createHash("sha256").update(JSON.stringify(changedFiles.map(({ path, sha256 }) => [path, sha256]))).digest("hex").slice(0, 8)}`;
}

/**
 * Why the app would refuse a payload of this version at its first start, or null. The version is the name of a
 * folder in the data folder. Asked before a build, for the longest form: with the commit and ".dirty.<hash>".
 * @param {string} version the version without a commit
 * @returns {string | null}
 */
export function versionProblem(version) {
  const longest = runtimeVersion(version, "0".repeat(40), []).length;
  return longest <= MAX_VERSION ? null : `the version ${JSON.stringify(version)} is ${longest - MAX_VERSION} characters too long: with the commit behind it the app would refuse it`;
}

/**
 * Whether a payload may be built here. A payload is for the system it is built on, because its Node is
 * started once to check it. The one exception is a Windows payload on Linux, for checks only.
 * @throws {Error} for every other pair, for another processor on Windows, and for a check payload without a host program
 */
export function assertCanAssemble({ platform, arch, cross, host, on = process.platform }) {
  if (platform === "win32" && arch !== "x64") throw new Error(`the Windows payload is for x64 only, not ${arch}`);
  if (cross ? platform === "win32" && on === "linux" : platform === on && ["darwin", "linux", "win32"].includes(platform)) {
    if (cross && !host) throw new Error("a Windows payload that is put together on Linux needs --host <kairos-pty.exe>");
    return;
  }
  throw new Error(`the real runtime payload is built on macOS, Linux or Windows, for the same system; not for ${platform} on ${on}`);
}

export async function assembleRealRuntime({ version, out, cross = false, platform = cross ? "win32" : process.platform, arch = cross ? "x64" : process.arch, identity = process.env.KAIROS_MAC_IDENTITY ?? "-", host, source = sourceRevision(), repo = repoRoot, log = console.error }) {
  assertCanAssemble({ platform, arch, cross, host });
  const tooLong = versionProblem(version);
  if (tooLong) throw new Error(tooLong);
  const scratch = `${out}.assemble-${process.pid}`;
  removeFolder(scratch);
  mkdirSync(scratch, { recursive: true });
  try {
    const node = await placeNode(join(scratch, "node-src"), platform, arch, log);
    const hostBinary = host ?? buildRustHost(platform, log);
    const rt = join(scratch, "rt");
    // `runtime` is unused with relocatable; entries are rewritten after hoisting.
    stageRuntime({ repo, out: rt, commit: source.commit, version, node, host: hostBinary, relocatable: true, platform, runNode: !cross, changed: source.dirty });
    copyFileSync(join(scratch, "node-src", "node", "LICENSE"), join(rt, "node", "LICENSE"));
    const moved = hoistRuntime(rt, ["apps/cli", "services/kairosd", "services/kairos-term"]);
    rewriteEntries(rt, moved, platform);
    pruneForeignPrebuilds(rt, platform, arch);
    if (platform === "win32") log(`left out ${dropSchemaFixtures(rt)} test files of the protocol package`);
    placeKairosServices(rt);
    placeReportFailure(rt, repo);
    removeFolder(out);
    mkdirSync(dirname(out), { recursive: true });
    renameWithPatience(rt, out);
  } finally {
    // Node ran from here a moment ago, and Windows keeps a program's file locked for a little longer.
    removeFolder(scratch);
  }
  if (process.platform !== "win32") standardModes(out);
  let signed = [];
  if (platform === "darwin" && identity !== "none") signed = signMacPayload(out, identity, log);
  const listed = await buildManifest(out, version, "rust");
  listed.version = runtimeVersion(version, source.commit, source.dirty ? listed.files : undefined);
  const paths = listed.files.map((file) => file.path);
  if (platform === "win32") {
    for (const file of listed.files) file.mode = WINDOWS_MODE;
    checkWindowsPayload(out, paths);
  } else {
    // The app has the same rules for names on every system, and would refuse the payload at its first start.
    const problems = pathProblems(paths);
    if (problems.length) throw new Error(`the app would refuse this payload:\n  ${problems.slice(0, 30).join("\n  ")}`);
  }
  const manifest = {
    ...listed,
    source_commit: source.commit,
    ...(source.dirty ? { source_dirty: true } : {}),
    ...(cross ? { cross_built: true } : {}),
  };
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  log(`payload ${manifest.version} (real runtime, ${manifest.host_impl}${source.dirty ? ", dirty tree" : ""}): ${manifest.files.length} files, ${manifest.files.reduce((sum, f) => sum + f.bytes, 0)} bytes, ${signed.length} Mach-O signed with ${identity}`);
  return manifest;
}

function parseArgs(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const payload = value("--payload") ?? "stub";
  if (!["stub", "real"].includes(payload)) throw new Error(`--payload must be stub or real, got ${payload}`);
  return { payload, version: value("--version") ?? repoVersion(repoRoot).version, out: value("--out") ?? join(desktopDir, "build", "daemon"), ptyHost: value("--pty-host") ?? process.env.KAIROS_PAYLOAD_PTY_HOST, host: value("--host"), cross: argv.includes("--cross") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { payload, ...options } = parseArgs(process.argv.slice(2));
  if (options.cross && payload !== "real") throw new Error("--cross needs --payload real");
  await (payload === "real" ? assembleRealRuntime(options) : assemble(options));
}
