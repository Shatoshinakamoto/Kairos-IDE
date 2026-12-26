// package-windows.mjs (KWB-09, KWB-11, KWB-17): the command line, the names, what Tauri is told, and the
// checks that stop a wrong package. The build itself needs Windows, or Linux with --cross.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";
import { packageWindows, installedFiles, installerDefines, installerName, LICENSE_FILES, packageNames, packageProblems, parse, pathLengthProblem, resultName, rustTarget, strayBuildSettings, windowsBuildConfig } from "../scripts/package-windows.mjs";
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
  for (const version of ["1", "1.2.3+abc", "1.2.3\"", "1.2.3-$x", "1.2.3 ", "1.2.3\n", `1.2.3-${"9".repeat(41)}`]) assert.throws(() => parse(["--drill", "two", "--version", version], build), /is not a version/, version);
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
  writeFileSync(binary, program({ imports: ["KERNEL32.dll", "USER32.dll"] }).bytes);
  const installed = new Map([[`${IDENTITY.binary}.exe`, binary], ["daemon/manifest.json", join(daemon, "manifest.json")], ...files.map(({ path }) => [`daemon/${path}`, join(daemon, path)]), ...LICENSE_FILES.map((name) => [`licenses/${name}`, join(licenses, name)])]);
  return { daemon, licenses, binary, files: installed, cross: false };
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
    "KairosFork.exe needs VCRUNTIME140.dll": (fake) => writeFileSync(fake.binary, program({ imports: ["VCRUNTIME140.dll"] }).bytes),
    "KairosFork.exe is for x86": (fake) => writeFileSync(fake.binary, program({ machine: 0x14c }).bytes),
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

test("it builds only on Windows, or on Linux for checks with a host program", { skip: process.platform === "win32" }, async () => {
  await assert.rejects(packageWindows({ version: VERSION, out: "x" }), /builds on Windows only/);
  if (process.platform === "linux") await assert.rejects(packageWindows({ version: VERSION, out: "x", cross: true }), /needs --host/);
});
