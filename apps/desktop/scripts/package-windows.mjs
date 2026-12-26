// Builds the Windows installer that carries the app and both background services (KWB-09, KWB-11, KWB-17).
// Run it on Windows 11 x64 after `pnpm install`. It is the Windows counterpart of package-mac.mjs:
//
//   1. builds TypeScript from scratch and the service payload (the same real runtime as on macOS and Linux)
//   2. writes the licence files (scripts/third-party-notices.mjs)
//   3. runs `tauri build --bundles nsis` with both as bundled resources, our own installer script
//      (src-tauri/windows) and pinned tools (windows-tools.mjs)
//   4. checks what went into the installer: every payload file against the manifest, the DLLs that each
//      program needs, the licence files, the tools, and that the source stayed the same during the build
//
// It installs nothing, uploads nothing and signs nothing. The version comes from the Git tags
// (scripts/version.mjs). Only a drill may type one.
//
//   --out <dir>       where the result goes (default apps/desktop/release/<version>)
//   --drill <name>    a throwaway package with its own name and identifier, for the test in KWB-19. It can
//                     stand beside a real one, and it starts only with KAIROS_SUPPORT and
//                     KAIROS_SERVICE_LABEL_PREFIX set
//   --version <v>     the version of a drill package, to try an update
//   --host <file>     a release kairos-pty.exe built from these Rust sources, instead of building one
//   --cross           on Linux, for checks only: the same steps with the GNU toolchain. Needs --host. The
//                     result is named NOT-FOR-USE and must not be installed or passed on
//   --keep-target     leaves Tauri's own copy of the installer in Cargo's folder
//
// Inputs: this checkout, the command line, the environment, npm and Cargo packages that are locked by hash,
//   and two pinned tools. Outputs: "<out>/Kairos Fork_<version>_x64-setup.exe" and <out>/build-record.json.
// Trust boundary: the command line, and files that other programs of this user could have put where NSIS or
//   Tauri read them.
// SECURITY: names and versions follow allow lists, because they end up in an installer script (CWE-94).
//   Programs start with an argument list (CWE-78); only `pnpm run build`, three fixed words, goes through a
//   shell on Windows, where pnpm is a .cmd file. A check that fails stops the build before anything is
//   copied to <out> (NIST SI-7). The build record names no folder of this PC (CWE-200). Two builds at once
//   would mix their files, so the second one is refused (CWE-362).
// Dependencies: Node's own modules, the locked Tauri CLI, and the files named above.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defaultCacheDir } from "../../../scripts/ci-guard.mjs";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";
import { writeLicenses } from "../../../scripts/third-party-notices.mjs";
import { repoVersion } from "../../../scripts/version.mjs";
import { assembleRealRuntime, sourceRevision, versionProblem } from "./assemble-daemon-payload.mjs";
import { cargoTargetDir, desktopDir, lockBuildFolders, removeFolder, repoRoot, tauriBuildEnv, verifyPayload } from "./package-shared.mjs";
import { checkPrograms, foreignDlls, manifestProblem, readProgram, versionText } from "./pe-imports.mjs";
import { assertOnlyPinnedTools, placeWindowsTools, WINDOWS_TOOLS } from "./windows-tools.mjs";

/** The installer script and what belongs to it. */
export const SCRIPT_DIR = join(desktopDir, "src-tauri", "windows");
/** What `writeLicenses` must have written, by name (design: docs/fork/features/windows-installer.md). */
export const LICENSE_FILES = Object.freeze(["LICENSE.txt", "SOURCE.txt", "THIRD-PARTY-NOTICES.txt"]);
/** Windows' limit for a path in programs that do not ask for longer ones, as NSIS (32 bit). */
const MAX_PATH = 259;
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$/;
const USAGE = "usage: package-windows.mjs [--out <dir>] [--drill <name> [--version <v>]] [--host <file>] [--cross] [--keep-target]";

export const rustTarget = (cross) => (cross ? "x86_64-pc-windows-gnu" : "x86_64-pc-windows-msvc");

/**
 * The names in this package. A drill gets its own, so that its folder, its entry in "Installed apps", its
 * registry keys and its web view's folder are not those of a real installation.
 * @param {string | undefined} drill a short name
 */
export function packageNames(drill) {
  if (drill === undefined) return { product: IDENTITY.product, identifier: IDENTITY.identifier };
  // SECURITY: the name becomes part of a folder, a registry key and the installer script (CWE-94, CWE-22).
  if (!/^[a-z][a-z0-9]{0,11}$/.test(drill)) throw new Error("a drill's name has 1 to 12 small letters or digits and starts with a letter");
  return { product: `${IDENTITY.product} Drill ${drill}`, identifier: `${IDENTITY.identifier}.drill-${drill}` };
}

/**
 * Reads the command line.
 * @param {string[]} argv
 * @param {{ version?: string }} [build] the version from the Git tags, for tests
 */
export function parse(argv, { version = repoVersion(repoRoot).version } = {}) {
  const options = { cross: false, keepTarget: false }, values = { "--out": "out", "--drill": "drill", "--version": "typed", "--host": "host" };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--cross") options.cross = true;
    else if (flag === "--keep-target") options.keepTarget = true;
    else if (values[flag] && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) options[values[flag]] = argv[(i += 1)];
    else throw new Error(`${values[flag] ? `${flag} needs a value` : `unknown option ${JSON.stringify(flag)}`}\n${USAGE}`);
  }
  packageNames(options.drill);
  const { typed, ...rest } = options;
  rest.version = options.drill !== undefined && typed !== undefined ? typed : version;
  if (!VERSION.test(rest.version)) throw new Error(`${JSON.stringify(rest.version)} is not a version like 1.2.3 or 1.2.3-dev.4\n${USAGE}`);
  const tooLong = versionProblem(rest.version);
  if (tooLong) throw new Error(tooLong);
  if (typed !== undefined && typed !== rest.version) console.error(`package-windows: --version ${JSON.stringify(typed)} is ignored; the Git tags give ${rest.version}`);
  const folder = `${rest.cross ? "NOT-FOR-USE-" : ""}${rest.drill ? `drill-${rest.drill}-` : ""}${rest.version}`;
  rest.out = resolve(options.out ?? join(desktopDir, "release", folder));
  return rest;
}

/** The file name that Tauri gives the installer, and the one that <out> gets. */
export const installerName = ({ product, version }) => `${product}_${version}_x64-setup.exe`;
export const resultName = (names) => `${names.cross ? "NOT-FOR-USE_" : ""}${installerName(names)}`;

/** Text for a double-quoted string of an NSIS script. */
function nsisText(text) {
  // SECURITY: these characters end the string or start a variable, and none belongs into a path of a build (CWE-94).
  if (/["`$\r\n\t]/.test(text)) throw new Error(`the installer builder cannot use the path ${JSON.stringify(text)}; move the checkout to a folder without quotes and "$"`);
  return `"${text}"`;
}

/** The small file that Tauri's `installerHooks` names: the constants that Tauri does not know, and the folder rules. */
export function installerDefines({ drill, scriptDir = SCRIPT_DIR, supportFolder = IDENTITY.supportFolder } = {}) {
  return [
    "; Written by apps/desktop/scripts/package-windows.mjs. Read by src-tauri/windows/installer.nsi.",
    `!define SUPPORT_FOLDER ${nsisText(supportFolder)}`,
    ...(drill === undefined ? [] : ["!define DRILL"]),
    `!include ${nsisText(join(scriptDir, "folder-rules.nsh"))}`,
    "",
  ].join("\n");
}

/** The `tauri build --config` overlay. Everything that could be left to a default and matters is written out. */
export function windowsBuildConfig({ version, product, identifier, definesFile, licenseFile, scriptDir = SCRIPT_DIR }) {
  return {
    productName: product,
    identifier,
    version,
    // KWB-17: the C++ runtime becomes part of KairosFork.exe, as it does in kairos-pty.exe.
    build: { windows: { staticVCRuntime: true } },
    bundle: {
      targets: ["nsis"],
      createUpdaterArtifacts: false,
      useLocalToolsDir: true, // windows-tools.mjs puts the pinned tools there.
      licenseFile,
      resources: { "../build/daemon/": "daemon/", "../build/licenses/": "licenses/" },
      windows: {
        allowDowngrades: false,
        bundleVCRuntime: false,
        webviewInstallMode: { type: "skip" }, // No download at install time; the installer says what is missing.
        nsis: {
          template: join(scriptDir, "installer.nsi"),
          installerHooks: definesFile,
          installMode: "currentUser",
          languages: ["English"],
          customLanguageFiles: { English: join(scriptDir, "English.nsh") },
          displayLanguageSelector: false,
          compression: "lzma",
          installerIcon: join(desktopDir, "src-tauri", "icons", "icon.ico"),
          uninstallerIcon: join(desktopDir, "src-tauri", "icons", "icon.ico"),
        },
      },
    },
  };
}

/**
 * What the finished installer script copies into the program folder.
 * @param {string} script the script that Tauri filled in (installer.nsi)
 * @returns {Map<string, string>} the place in the program folder, with "/", and the file it comes from
 */
export function installedFiles(script) {
  const files = new Map();
  const plain = (text) => text.replace(/\$(\$|\\["`])/g, (_, found) => found.at(-1));
  const main = /^!define MAINBINARYSRCPATH "(.*)"$/m.exec(script);
  for (const line of script.split(/\r?\n/)) {
    const command = /^\s*File\s+(.*)$/i.exec(line)?.[1];
    if (command === undefined) continue;
    const resource = /^\/a "\/oname=(.+?)" "(.+)"$/.exec(command);
    let to, from;
    if (resource) [to, from] = [plain(resource[1]).replaceAll("\\", "/"), resource[2]];
    else if (command === '"${MAINBINARYSRCPATH}"' && main) [to, from] = [plain(main[1]).split(/[\\/]/).at(-1), plain(main[1])];
    else throw new Error(`the installer script has a File line that this check cannot read: ${line.trim()}`);
    if (files.has(to)) throw new Error(`the installer script writes ${to} twice`);
    files.set(to, from);
  }
  return files;
}

/**
 * Every reason why these folders must not become a package. Empty when all is well.
 * `product` and `version` are the names of this package.
 */
export function packageProblems({ files, daemon, licenses, binary, cross, product, version }) {
  const problems = [];
  const manifest = JSON.parse(readFileSync(join(daemon, "manifest.json"), "utf8"));
  // SECURITY: a payload that was put together on Linux was never started and has another toolchain's host.
  if (manifest.cross_built === true && !cross) problems.push("the payload was put together on Linux for checks only (cross_built)");
  const payload = verifyPayload(daemon, { modes: false });
  problems.push(...payload.problems.map((problem) => `payload: ${problem}`));

  // The installer holds exactly the program, the payload and the licence files, each from the checked folder.
  const expected = new Map([
    [`${IDENTITY.binary}.exe`, binary],
    ...[...manifest.files.map((file) => file.path), "manifest.json"].map((path) => [`daemon/${path}`, join(daemon, path)]),
    ...LICENSE_FILES.map((name) => [`licenses/${name}`, join(licenses, name)]),
  ]);
  // Tauri adds Microsoft's loader for the web view when the GNU toolchain built the app.
  const loader = "WebView2Loader.dll";
  for (const [to, from] of expected) {
    if (!files.has(to)) problems.push(`${to} is not in the installer`);
    else if (relative(from, files.get(to).replace(/^\\\\\?\\/, "")) !== "") problems.push(`${to} comes from another file than the checked one`);
  }
  for (const to of files.keys()) if (!expected.has(to) && !(cross && to === loader)) problems.push(`${to} is in the installer, but nothing lists it`);

  for (const name of LICENSE_FILES) {
    const path = join(licenses, name);
    if (!existsSync(path) || !lstatSync(path).isFile() || statSync(path).size < 200) problems.push(`licenses/${name} is missing or empty`);
  }
  const licence = join(licenses, "LICENSE.txt");
  if (existsSync(licence) && !/GNU AFFERO GENERAL PUBLIC LICENSE/.test(readFileSync(licence, "utf8"))) problems.push("licenses/LICENSE.txt is not the AGPL-3.0");

  // KWB-17: nothing may need a DLL that a clean Windows 11 does not have.
  const own = cross ? [loader] : [];
  const inside = checkPrograms(daemon, { own });
  problems.push(...inside.problems);
  let app = null;
  try {
    const bytes = readFileSync(binary);
    app = readProgram(bytes);
    // A real package and a drill share Cargo's folder. The one's program in the other's installer would use its data.
    const says = `${versionText(bytes, "ProductName")} ${versionText(bytes, "ProductVersion")}`;
    if (says !== `${product} ${version}`) problems.push(`${IDENTITY.binary}.exe says that it is ${says}, not ${product} ${version}`);
    const foreign = foreignDlls(app, own);
    if (foreign.length) problems.push(`${IDENTITY.binary}.exe needs ${foreign.join(", ")}, which Windows does not bring`);
    if (app.machine !== "x64") problems.push(`${IDENTITY.binary}.exe is for ${app.machine}, not x64`);
    const manifest6 = manifestProblem(bytes);
    if (manifest6) problems.push(`${IDENTITY.binary}.exe ${manifest6}`);
  } catch (error) { problems.push(`${IDENTITY.binary}.exe: ${error.message}`); }
  const programs = [{ path: `${IDENTITY.binary}.exe`, imports: app?.imports ?? [], delayed: app?.delayed ?? [] }, ...inside.programs.map((program) => ({ ...program, path: `daemon/${program.path}` }))];
  return { problems, payload, programs: programs.map(({ path, imports, delayed }) => ({ path, dlls: [...imports, ...delayed] })) };
}

/**
 * Settings of this PC that would change what NSIS or Tauri builds.
 * SECURITY: makensis reads a file nsisconf.nsh from the user's folder before every script (CWE-15, CWE-427).
 */
export function strayBuildSettings({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const found = [];
  const config = platform === "win32" ? join(env.APPDATA || join(home, "AppData", "Roaming"), "nsisconf.nsh") : join(home, ".nsisconf.nsh");
  if (existsSync(config)) found.push("a file nsisconf.nsh in your user folder changes every installer that NSIS builds; move it away first");
  if (env.TAURI_CONFIG) found.push("TAURI_CONFIG is set and would change the app's configuration; clear it first");
  return found;
}

/** Windows' limit applies to the build too: makensis opens every payload file by its full path. */
export function pathLengthProblem(daemon, paths, platform = process.platform) {
  const longest = paths.reduce((a, b) => (b.length > a.length ? b : a), "");
  const length = join(daemon, longest).length + "src-tauri/../".length; // Tauri writes ...\src-tauri\..\build\daemon\...
  return platform === "win32" && length > MAX_PATH ? `the path of this checkout is too long by ${length - MAX_PATH} characters for the installer builder; move it to a shorter folder` : null;
}

/**
 * Deletes what TypeScript made earlier in every part of the checkout, so that the build starts from the source.
 * `tsc -b` keeps the result of a source file that is gone, and does not notice a result that was changed by
 * hand. Both would get into the package, and SOURCE.txt would name a commit that does not have them.
 * @param {string} [repo] the checkout
 */
export function removeOldOutput(repo = repoRoot) {
  const read = (...path) => JSON.parse(readFileSync(join(repo, ...path), "utf8"));
  for (const { path } of read("tsconfig.json").references) {
    const { outDir } = read(path, "tsconfig.json").compilerOptions ?? {};
    // SECURITY: only a folder with such a name, directly in its part, is deleted (CWE-22, CWE-73).
    if (!/^(apps|packages|services)\/[a-z][a-z0-9-]*$/.test(path) || !/^dist(-[a-z]+)?$/.test(outDir)) throw new Error(`${path}/tsconfig.json does not write to a folder "dist"; look at removeOldOutput`);
    removeFolder(join(repo, path, outDir));
    removeFolder(join(repo, path, "tsconfig.tsbuildinfo"));
  }
}

/** Why the source is not the one that the build started from, or null. A build takes minutes, and somebody may work on. */
export const sourceMoved = (before, after) => (before.commit === after.commit && before.dirty === after.dirty ? null
  : `the source changed while it was built (${before.commit.slice(0, 12)}${before.dirty ? " with changes" : ""}, now ${after.commit.slice(0, 12)}${after.dirty ? " with changes" : ""}); build again and leave the checkout alone meanwhile`);

const run = (command, args, cwd, env = process.env) => execFileSync(command, args, { cwd, stdio: "inherit", env });
// On Windows pnpm is often a .cmd file, which only a shell starts; every argument here is a fixed word.
const pnpm = (args, cwd) => (process.platform === "win32" ? execFileSync(["pnpm", ...args].join(" "), [], { cwd, stdio: "inherit", shell: true }) : run("pnpm", args, cwd));
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** Builds and checks the installer. Returns the build record. */
export async function packageWindows({ version, out, drill, host, cross = false, keepTarget = false }) {
  if (cross ? process.platform !== "linux" : process.platform !== "win32") throw new Error(cross ? "--cross is for checks on Linux; on Windows leave it out" : "package-windows.mjs builds on Windows only; use package-mac.mjs or package-linux.mjs");
  if (process.arch !== "x64") throw new Error(`the Windows package is for x64 only, not ${process.arch}`);
  if (cross && !host) throw new Error("--cross needs --host <kairos-pty.exe>, built with cargo build --release --locked -p kairos-pty --target x86_64-pc-windows-gnu");
  if (host !== undefined && !isAbsolute(host)) host = resolve(host);
  const stray = strayBuildSettings();
  if (stray.length) throw new Error(stray.join("; "));

  const names = { ...packageNames(drill), version, cross };
  // Tauri runs in another folder, so a relative CARGO_TARGET_DIR would mean two places.
  const targetDir = resolve(cargoTargetDir());
  const release = lockBuildFolders([join(desktopDir, "build"), targetDir]);
  try {
    return await buildAndCheck({ names, version, out, drill, host, cross, keepTarget, targetDir });
  } finally {
    release();
  }
}

/** The steps of packageWindows, for a build that has the folders for itself. */
async function buildAndCheck({ names, version, out, drill, host, cross, keepTarget, targetDir }) {
  const started = Date.now();
  const target = rustTarget(cross), cache = join(defaultCacheDir(), "windows-tools");
  const build = join(desktopDir, "build"), daemon = join(build, "daemon"), licenses = join(build, "licenses"), installer = join(build, "installer");
  const release = join(targetDir, target, "release"), bundle = join(release, "bundle", "nsis"), staging = join(release, "nsis");

  const source = sourceRevision(repoRoot); // First, so that a checkout without Git stops here and not after the long build.
  removeOldOutput();
  pnpm(["run", "build"], repoRoot);
  const manifest = await assembleRealRuntime({ version, out: daemon, host, cross, source });
  const tooLong = pathLengthProblem(daemon, manifest.files.map((file) => file.path));
  if (tooLong) throw new Error(tooLong);
  removeFolder(licenses);
  // SECURITY: a part without its licence text must not be handed out (licence duty; NIST CM-10).
  const notices = await writeLicenses({ out: licenses, payload: daemon, version: manifest.version, commit: source.commit, dirty: source.dirty, repo: repoRoot });
  if (notices.missingTexts.length) throw new Error(`these parts come without their licence text; add it to scripts/licence-texts: ${notices.missingTexts.join(", ")}`);

  removeFolder(installer);
  mkdirSync(installer, { recursive: true });
  const definesFile = join(installer, "defines.nsh"), configFile = join(installer, "tauri.package.json");
  writeFileSync(definesFile, installerDefines({ drill }));
  writeFileSync(configFile, JSON.stringify(windowsBuildConfig({ ...names, definesFile, licenseFile: join(licenses, "LICENSE.txt") }), null, 2));

  // An old result must not pass for a new one.
  for (const folder of [bundle, staging]) removeFolder(folder);
  await placeWindowsTools({ targetDir, cache });
  const cli = join(desktopDir, "node_modules", "@tauri-apps", "cli");
  const env = tauriBuildEnv({ version: manifest.version, targetDir });
  for (const name of ["NSISDIR", "NSISCONFDIR", "NSIS_PATH"]) delete env[name]; // They name other builder files.
  // Started with Node itself, so no .cmd file and no shell is needed.
  run(process.execPath, [join(cli, "tauri.js"), "build", "--bundles", "nsis", "--target", target, "--config", configFile], desktopDir, env);

  await assertOnlyPinnedTools({ targetDir, cache });
  if (existsSync(join(release, ".tauri"))) throw new Error("Tauri fetched tools into its own folder instead of using the pinned ones");
  const binary = join(release, `${IDENTITY.binary}.exe`);
  const files = installedFiles(readFileSync(join(staging, "x64", "installer.nsi"), "utf8"));
  const { problems, payload, programs } = packageProblems({ files, daemon, licenses, binary, ...names });
  // SECURITY: the commit in SOURCE.txt and in the build record is true only when nothing changed meanwhile (CWE-345).
  const moved = sourceMoved(source, sourceRevision(repoRoot));
  if (moved) problems.push(moved);
  const made = existsSync(bundle) ? readdirSync(bundle) : [];
  if (made.length !== 1 || made[0] !== installerName(names)) problems.push(`tauri build left ${JSON.stringify(made)} instead of ${installerName(names)}`);
  else {
    const setup = readProgram(readFileSync(join(bundle, made[0])));
    const foreign = foreignDlls(setup);
    if (foreign.length) problems.push(`the installer itself needs ${foreign.join(", ")}`);
  }
  if (problems.length) throw new Error(`the package is not right:\n  ${problems.slice(0, 20).join("\n  ")}`);

  mkdirSync(out, { recursive: true });
  // SECURITY: only files that this script writes are replaced. --out can name any folder (CWE-73).
  const result = join(out, resultName(names));
  copyFileSync(join(bundle, made[0]), result);
  const record = {
    ...(cross ? { notForUse: "Put together on Linux for checks only. Never started on Windows. Do not install it and do not pass it on." } : {}),
    product: names.product, identifier: names.identifier, version, runtimeVersion: manifest.version,
    sourceCommit: source.commit, sourceDirty: source.dirty,
    installer: { file: basename(result), bytes: statSync(result).size, sha256: sha256(result), signed: false },
    payload: { files: payload.files, bytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0), longestPath: Math.max(...manifest.files.map((file) => file.path.length)) },
    licences: { files: notices.files, components: notices.components },
    programs,
    build: {
      target, node: process.version,
      // SECURITY: nobody can see in a finished program which source it was made from (CWE-345).
      terminalHost: host === undefined ? "built from this source" : "given with --host; its source was not checked",
      tauriCli: JSON.parse(readFileSync(join(cli, "package.json"), "utf8")).version,
      tools: Object.fromEntries((cross ? [WINDOWS_TOOLS.plugin] : Object.values(WINDOWS_TOOLS)).map(({ file, sha256: hash }) => [file, hash])),
    },
    builtAt: new Date().toISOString(), buildSeconds: Math.round((Date.now() - started) / 1000),
  };
  writeFileSync(join(out, "build-record.json"), `${JSON.stringify(record, null, 2)}\n`);
  if (!keepTarget) removeFolder(bundle);
  return record;
}

// The real path, because Node names this file by it: through a linked folder the script would end here without a word.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const options = parse(process.argv.slice(2));
    const record = await packageWindows(options);
    console.error(`package-windows: ${join(options.out, record.installer.file)}`);
    console.error(`package-windows: SHA-256 ${record.installer.sha256}, ${record.installer.bytes} bytes, not signed. Nothing was installed.`);
    if (record.sourceDirty) console.error("package-windows: built from a checkout with uncommitted changes. SOURCE.txt says so. Do not pass it on: the public source does not match it.");
    if (record.notForUse) console.error(`package-windows: NOT FOR USE. ${record.notForUse}`);
  } catch (error) {
    console.error(`package-windows: ${error.message}`);
    process.exitCode = 1;
  }
}
