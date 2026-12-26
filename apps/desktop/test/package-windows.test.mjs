// package-windows.mjs (KWB-09, KWB-11, KWB-17): the command line, the names, what Tauri is told, and the
// checks that stop a wrong package. The build itself needs Windows, or Linux with --cross.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";
import { packageWindows, installedFiles, installerDefines, installerName, LICENSE_FILES, packageNames, packageProblems, parse, pathLengthProblem, removeOldOutput, resultName, rustTarget, SCRIPT_DIR, sourceMoved, strayBuildSettings, windowsBuildConfig } from "../scripts/package-windows.mjs";
import { program } from "./fake-program.mjs";

const VERSION = "0.1.0-dev.7", build = { version: VERSION };

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-package-windows-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("the version comes from Git, and only a drill may type one", (t) => {
  t.mock.method(console, "error", () => {});
  // The line that scripts/install.ps1 starts.
  const { out, ...options } = parse(["--version", "0.0.0", "--out", "somewhere"], build);
  assert.deepEqual(options, { cross: false, keepTarget: false, version: VERSION });
  assert.equal(out, resolve("somewhere"));
  assert.match(console.error.mock.calls[0].arguments[0], /"0\.0\.0" is ignored; the Git tags give 0\.1\.0-dev\.7/);
  assert.equal(parse(["--drill", "two", "--version", "9.0.1"], build).version, "9.0.1");
  assert.match(parse([], build).out, /release.0\.1\.0-dev\.7$/);
  assert.match(parse(["--cross", "--host", "x", "--drill", "two"], build).out, /release.NOT-FOR-USE-drill-two-0\.1\.0-dev\.7$/);
});

test("unknown words, missing values and hostile names and versions are refused", () => {
  for (const argv of [["--sign"], ["--out"], ["--out", "--cross"], ["extra"], ["--version"], ["--Drill", "x"]]) assert.throws(() => parse(argv, build), /usage: package-windows/);
  for (const name of ["", "Two", "a b", "../x", "a\\b", "x\"", "$INSTDIR", "x\n!system calc", "a".repeat(13), "1a", "ä"]) assert.throws(() => packageNames(name), /small letters/, name);
  for (const version of ["1", "1.2.3+abc", "1.2.3\"", "1.2.3-$x", "1.2.3 ", "1.2.3\n", "1.2.3-", "1.2.3-a..b", "1.2.3-.a", "1.2.3-a."]) assert.throws(() => parse(["--drill", "two", "--version", version], build), /is not a version/, version);
  // The app takes 64 characters, and the commit and a hash come behind the version.
  assert.throws(() => parse(["--drill", "two", "--version", `1.2.3-${"d".repeat(31)}`], build), /1 characters too long/);
});

test("a drill has names of its own, and a check package says that it is not for use", () => {
  assert.deepEqual(packageNames(), { product: IDENTITY.product, identifier: IDENTITY.identifier });
  const drill = packageNames("two");
  assert.deepEqual(drill, { product: "Kairos Fork Drill two", identifier: `${IDENTITY.identifier}.drill-two` });
  assert.equal(resultName({ ...packageNames(), version: VERSION }), `${IDENTITY.product}_${VERSION}_x64-setup.exe`);
  assert.equal(resultName({ ...packageNames(), version: VERSION, cross: true }), `NOT-FOR-USE_${installerName({ ...packageNames(), version: VERSION })}`);
  assert.deepEqual([rustTarget(false), rustTarget(true)], ["x86_64-pc-windows-msvc", "x86_64-pc-windows-gnu"]);
});

test("Tauri is told: this user only, no downloads, no older version, our script, the pinned tools", () => {
  const config = windowsBuildConfig({ ...packageNames(), version: VERSION, definesFile: "/b/defines.nsh", licenseFile: "/b/LICENSE.txt" });
  const { bundle } = config;
  assert.deepEqual([config.productName, config.identifier, config.version], [IDENTITY.product, IDENTITY.identifier, VERSION]);
  assert.deepEqual(bundle.targets, ["nsis"]);
  assert.deepEqual([bundle.useLocalToolsDir, bundle.createUpdaterArtifacts, bundle.windows.allowDowngrades, bundle.windows.bundleVCRuntime, config.build.windows.staticVCRuntime], [true, false, false, false, true]);
  assert.deepEqual(bundle.windows.webviewInstallMode, { type: "skip" });
  assert.deepEqual(bundle.resources, { "../build/daemon/": "daemon/", "../build/licenses/": "licenses/" });
  assert.deepEqual([bundle.windows.nsis.installMode, bundle.windows.nsis.languages, bundle.windows.nsis.installerHooks], ["currentUser", ["English"], "/b/defines.nsh"]);
  for (const file of [bundle.windows.nsis.template, bundle.windows.nsis.customLanguageFiles.English, bundle.windows.nsis.installerIcon]) assert.ok(readFileSync(file).length > 0);
  // Every key is one that this Tauri knows; it ignores or refuses the others.
  const schema = JSON.parse(readFileSync(new URL("../node_modules/@tauri-apps/cli/config.schema.json", import.meta.url), "utf8")).definitions;
  for (const [name, value] of [["BundleConfig", bundle], ["WindowsConfig", bundle.windows], ["NsisConfig", bundle.windows.nsis], ["WindowsBuildConfig", config.build.windows]]) {
    for (const key of Object.keys(value)) assert.ok(schema[name].properties[key], `${name}.${key}`);
  }
});

test("the constants for the installer script name the data folder, and no path can end a string", () => {
  assert.match(installerDefines(), new RegExp(`^!define SUPPORT_FOLDER "${IDENTITY.supportFolder}"$`, "m"));
  assert.match(installerDefines(), /^!include ".*folder-rules\.nsh"$/m);
  assert.doesNotMatch(installerDefines(), /DRILL/);
  assert.match(installerDefines({ drill: "two" }), /^!define DRILL$/m);
  for (const scriptDir of ['/a"b', "/a$b", "/a`b", "/a\nb"]) assert.throws(() => installerDefines({ scriptDir }), /move the checkout/);
});

test("the finished script is read line by line, and a line of another form is an error", () => {
  const script = ['!define MAINBINARYSRCPATH "C:\\t\\KairosFork.exe"', '  File "${MAINBINARYSRCPATH}"', '    File /a "/oname=daemon\\a$$b.js" "C:\\repo\\a$b.js"', "  ; File nothing", '  FileWrite $1 "x"'].join("\r\n");
  assert.deepEqual([...installedFiles(script)], [["KairosFork.exe", "C:\\t\\KairosFork.exe"], ["daemon/a$b.js", "C:\\repo\\a$b.js"]]);
  assert.throws(() => installedFiles(`${script}\n  File /r "C:\\repo\\*"`), /cannot read/);
  assert.throws(() => installedFiles(`${script}\n  File "\${MAINBINARYSRCPATH}"`), /twice/);
});

test("the files that the script includes copy nothing, because the check reads only the script itself", () => {
  for (const name of readdirSync(SCRIPT_DIR).filter((file) => file.endsWith(".nsh"))) assert.doesNotMatch(readFileSync(join(SCRIPT_DIR, name), "utf8"), /^\s*(File|ReserveFile)\s/im, name);
});

const APP = { imports: ["KERNEL32.dll", "USER32.dll"], details: { ProductName: IDENTITY.product, ProductVersion: VERSION } };

/** A complete small package in a folder, and the list of what the installer would hold. */
function fakePackage(root, { manifest = {} } = {}) {
  const daemon = join(root, "daemon"), licenses = join(root, "licenses"), binary = join(root, `${IDENTITY.binary}.exe`);
  const contents = { "node/bin/node.exe": program({ imports: ["KERNEL32.dll"] }).bytes, "bin/kairos-services.js": Buffer.from("services") };
  const files = [];
  for (const [path, bytes] of Object.entries(contents)) {
    mkdirSync(dirname(join(daemon, path)), { recursive: true });
    writeFileSync(join(daemon, path), bytes);
    files.push({ path, bytes: bytes.length, mode: "100644", sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  writeFileSync(join(daemon, "manifest.json"), JSON.stringify({ version: "1.0.0+abc", files, ...manifest }));
  mkdirSync(licenses);
  for (const name of LICENSE_FILES) writeFileSync(join(licenses, name), "GNU AFFERO GENERAL PUBLIC LICENSE ".repeat(10));
  writeFileSync(binary, program(APP).bytes);
  const installed = new Map([[`${IDENTITY.binary}.exe`, binary], ["daemon/manifest.json", join(daemon, "manifest.json")], ...files.map(({ path }) => [`daemon/${path}`, join(daemon, path)]), ...LICENSE_FILES.map((name) => [`licenses/${name}`, join(licenses, name)])]);
  return { daemon, licenses, binary, files: installed, cross: false, product: IDENTITY.product, version: VERSION };
}

test("a right package has no problems, and its record names every program with its DLLs", (t) => {
  const { problems, payload, programs } = packageProblems(fakePackage(temporary(t)));
  assert.deepEqual(problems, []);
  assert.equal(payload.files, 2);
  assert.deepEqual(programs, [{ path: "KairosFork.exe", dlls: ["KERNEL32.dll", "USER32.dll"] }, { path: "daemon/node/bin/node.exe", dlls: ["KERNEL32.dll"] }]);
});

test("each fault is found: another file, a missing or extra one, a check payload, a foreign DLL, no licences", (t) => {
  const cases = {
    "bin/kairos-services.js: sha256 differs": (fake) => writeFileSync(join(fake.daemon, "bin/kairos-services.js"), "services2".slice(0, 8).replace("s", "S")),
    "bin/extra.js: not in manifest": (fake) => writeFileSync(join(fake.daemon, "bin/extra.js"), "x"),
    "daemon/node/bin/node.exe is not in the installer": (fake) => fake.files.delete("daemon/node/bin/node.exe"),
    "comes from another file": (fake) => fake.files.set("KairosFork.exe", join(fake.daemon, "node/bin/node.exe")),
    "autorun.inf is in the installer, but nothing lists it": (fake) => fake.files.set("autorun.inf", "x"),
    "WebView2Loader.dll is in the installer": (fake) => fake.files.set("WebView2Loader.dll", "x"),
    "KairosFork.exe needs VCRUNTIME140.dll": (fake) => writeFileSync(fake.binary, program({ ...APP, imports: ["VCRUNTIME140.dll"] }).bytes),
    "KairosFork.exe is for x86": (fake) => writeFileSync(fake.binary, program({ ...APP, machine: 0x14c }).bytes),
    // Left in Cargo's folder by a drill, or by the build before.
    [`KairosFork.exe says that it is Kairos Fork Drill two ${VERSION}, not Kairos Fork ${VERSION}`]: (fake) => writeFileSync(fake.binary, program({ ...APP, details: { ...APP.details, ProductName: "Kairos Fork Drill two" } }).bytes),
    "KairosFork.exe says that it is Kairos Fork 0.1.0-dev.6, not": (fake) => writeFileSync(fake.binary, program({ ...APP, details: { ...APP.details, ProductVersion: "0.1.0-dev.6" } }).bytes),
    "KairosFork.exe says that it is null null": (fake) => writeFileSync(fake.binary, program({ ...APP, details: {} }).bytes),
    "KairosFork.exe calls TaskDialogIndirect, but has no manifest": (fake) => writeFileSync(fake.binary, Buffer.concat([readFileSync(fake.binary), Buffer.from("TaskDialogIndirect\0")])),
    "licenses/SOURCE.txt is missing or empty": (fake) => writeFileSync(join(fake.licenses, "SOURCE.txt"), ""),
    "LICENSE.txt is not the AGPL": (fake) => writeFileSync(join(fake.licenses, "LICENSE.txt"), "MIT ".repeat(100)),
  };
  for (const [problem, damage] of Object.entries(cases)) {
    const fake = fakePackage(temporary(t));
    damage(fake);
    const { problems } = packageProblems(fake);
    assert.ok(problems.some((text) => text.includes(problem)), `${problem}: ${JSON.stringify(problems)}`);
  }
  const check = fakePackage(temporary(t), { manifest: { cross_built: true } });
  assert.match(packageProblems(check).problems.join(), /for checks only \(cross_built\)/);
  assert.deepEqual(packageProblems({ ...check, cross: true }).problems, []);
  // Windows' long form of a path names the same file.
  check.files.set("daemon/manifest.json", `\\\\?\\${check.files.get("daemon/manifest.json")}`);
  assert.deepEqual(packageProblems({ ...check, cross: true }).problems, []);
});

test("settings of the PC that change every installer are found, and a path that is too long", (t) => {
  const home = temporary(t);
  for (const platform of ["win32", "linux"]) assert.deepEqual(strayBuildSettings({ platform, env: {}, home }), []);
  mkdirSync(join(home, "AppData", "Roaming"), { recursive: true });
  writeFileSync(join(home, "AppData", "Roaming", "nsisconf.nsh"), "!system calc");
  assert.match(strayBuildSettings({ platform: "win32", env: {}, home })[0], /nsisconf\.nsh/);
  assert.match(strayBuildSettings({ platform: "linux", env: { TAURI_CONFIG: "{}" }, home })[0], /TAURI_CONFIG/);
  assert.equal(pathLengthProblem("d".repeat(120), ["a", "x".repeat(125)], "win32"), null);
  assert.match(pathLengthProblem("d".repeat(120), ["a", "x".repeat(127)], "win32"), /too long by 2 characters/);
});

test("it builds only on Windows, or on Linux for checks with a host program", { skip: process.platform === "win32" && "it asks for the refusal on the other systems" }, async () => {
  await assert.rejects(packageWindows({ version: VERSION, out: "x" }), /builds on Windows only/);
  if (process.platform === "linux") await assert.rejects(packageWindows({ version: VERSION, out: "x", cross: true }), /needs --host/);
});

test("old results of TypeScript are gone before a build, and only those", (t) => {
  const repo = temporary(t);
  const put = (path, text) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  const config = (parts, outDir = "dist") => {
    put("tsconfig.json", JSON.stringify({ references: parts.map((path) => ({ path })) }));
    for (const path of parts) put(`${path}/tsconfig.json`, JSON.stringify({ compilerOptions: { outDir } }));
  };
  config(["packages/domain", "apps/cli"]);
  put("packages/domain/dist/removed-last-week.js", "its source is gone");
  put("packages/domain/tsconfig.tsbuildinfo", "{}");
  for (const kept of ["packages/domain/src/a.ts", "packages/domain/node_modules/x/dist/x.js", "packages/other/dist/b.js"]) put(kept, "x");
  removeOldOutput(repo);
  assert.deepEqual(readdirSync(join(repo, "packages/domain")).sort(), ["node_modules", "src", "tsconfig.json"]);
  assert.ok(existsSync(join(repo, "packages/domain/node_modules/x/dist/x.js")) && existsSync(join(repo, "packages/other/dist/b.js")));
  // A folder that is not plainly a result is never deleted.
  for (const outDir of ["", ".", "..", "src", "dist/../src", "../domain", "/dist"]) { config(["packages/domain"], outDir); assert.throws(() => removeOldOutput(repo), /look at removeOldOutput/, outDir); }
  for (const path of ["..", "packages/..", "/etc/x", "packages/a/../b"]) { put("tsconfig.json", JSON.stringify({ references: [{ path }] })); assert.throws(() => removeOldOutput(repo)); }
  assert.ok(existsSync(join(repo, "packages/domain/src/a.ts")));
});

test("the parts of this checkout all write to a folder that is cleared", () => {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  for (const { path } of JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8")).references) assert.match(JSON.parse(readFileSync(join(root, path, "tsconfig.json"), "utf8")).compilerOptions.outDir, /^dist(-[a-z]+)?$/, path);
});

test("a source that changed during the build is not taken for the one it started from", () => {
  const state = (commit, dirty) => ({ commit: commit.repeat(40), dirty });
  assert.equal(sourceMoved(state("a", false), state("a", false)), null);
  assert.equal(sourceMoved(state("a", true), state("a", true)), null, "its version already has a hash of the files");
  for (const after of [state("a", true), state("b", false)]) assert.match(sourceMoved(state("a", false), after), /changed while it was built \(a{12}, now [ab]{12}/);
});

test("the command also runs through a linked folder, where it would otherwise end without a word", (t) => {
  const link = join(temporary(t), "link");
  symlinkSync(fileURLToPath(new URL("../scripts", import.meta.url)), link, "junction");
  const { status, stderr } = spawnSync(process.execPath, [join(link, "package-windows.mjs"), "--sign"], { encoding: "utf8" });
  assert.match(stderr, /unknown option "--sign"/);
  assert.equal(status, 1);
});
