// The Windows installer script in src-tauri/windows (KWB-11, KWB-14, KWB-15).
//
// Three kinds of tests:
// - The text of the script: what it must never do. They run everywhere.
// - The script builds: with makensis, when it and Tauri's plug-in are there. After one package build they are
//   (package-windows.mjs puts them into <cargo target>/.tauri). KAIROS_NSIS_TOOLS can name another folder.
// - The installer really runs, on Windows, or on Linux in Wine when KAIROS_TEST_WINE names a program that starts
//   it and KAIROS_TEST_WINE_C the folder that Wine shows as C:. It never installs the product: the package holds
//   a few small text files and a stand-in for node.exe, under a name of its own, in a temporary folder. Its
//   registry keys (HKCU\Software\Kairos installer test) are gone afterwards.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { cargoTargetDir } from "../scripts/package-shared.mjs";
import { installedFiles, installerDefines, SCRIPT_DIR } from "../scripts/package-windows.mjs";
import { WINDOWS_TOOLS } from "../scripts/windows-tools.mjs";

const template = readFileSync(join(SCRIPT_DIR, "installer.nsi"), "utf8");
const rules = readFileSync(join(SCRIPT_DIR, "folder-rules.nsh"), "utf8");
const english = readFileSync(join(SCRIPT_DIR, "English.nsh"), "utf8");
/** What a part of the program is called while a new one takes its place. */
const ASIDE = /^!define ASIDE "(.+)"$/m.exec(template)[1];
/** The scripts without their comments. */
const code = [template, rules].join("\n").split("\n").filter((line) => !/^\s*[;#]/.test(line)).join("\n");

const PRODUCT = "Kairos installer test", ID = "io.example.kairos-installer-test", SUPPORT = "KairosInstallerTest", BINARY = "KairosFork";

/** Fills in the template as Tauri's handlebars does, for the few forms that the template uses. */
export function render(text, data) {
  const escape = (value) => String(value ?? "").replaceAll("$", "$$$$").replaceAll('"', '$\\"').replaceAll("`", "$\\`");
  const block = (source, scope) => {
    const open = /\{\{#(if|each) ([\w.]+)\}\}/.exec(source);
    if (!open) return source.replaceAll("\\\\{{", "\\{{").replace(/\{\{(no-escape )?([^}]+)\}\}/g, (_, raw, name) => {
      const value = name === "this" ? scope.this : name === "this.[1]" ? scope.this[1] : name === "@key" ? scope.key : data[name];
      return raw ? String(value) : escape(value);
    });
    const end = source.indexOf(`{{/${open[1]}}}`, open.index);
    assert.ok(end > 0, `no end of ${open[0]}`);
    const inner = source.slice(open.index + open[0].length, end), value = data[open[2]];
    const items = open[1] === "if" ? (value ? [scope] : []) : Array.isArray(value) ? value.map((item) => ({ this: item })) : Object.entries(value ?? {}).map(([key, item]) => ({ this: item, key }));
    return block(source.slice(0, open.index), scope) + items.map((item) => block(inner, item)).join("") + block(source.slice(end + open[1].length + 5), scope);
  };
  return block(text, {});
}

describe("what the installer script says", () => {
  test("it deletes folders only through the checked walk, and never as a whole", () => {
    assert.doesNotMatch(code, /RMDir\s+\/r|\/REBOOTOK/i);
    // Plain RMDir removes an empty folder only. Delete with a wildcard would remove files of others.
    for (const [, target] of code.matchAll(/^\s*Delete\s+(.*)$/gm)) assert.doesNotMatch(target, /[*?]/, target);
  });

  test("it asks for no administrator rights and changes nothing outside this user's part of the registry", () => {
    assert.match(code, /^RequestExecutionLevel user$/m);
    for (const [line] of code.matchAll(/^.*\b(?:WriteReg\w+|DeleteReg\w+)\b.*$/gm)) assert.match(line, /\bHKCU\b/, line);
    assert.doesNotMatch(code, /SHCTX|CurrentVersion\\Run\b|Software\\Classes|\\Environment|URL Protocol|nsisfirewall|SimpleSC|schtasks|regsvr/i);
  });

  test("it downloads nothing, and touches no protection of Windows", () => {
    assert.doesNotMatch(code, /NSISdl|inetc|https?:|powershell|Set-MpPreference|SmartScreen|Zone\.Identifier|netsh/i);
    const texts = english.split("\n").filter((line) => line.startsWith("LangString")).join("\n");
    assert.doesNotMatch(texts, /SmartScreen|Defender|run anyway|switch off|turn off/i);
  });

  test("it starts only the services' own uninstall command, with full quoted paths and fixed words", () => {
    const started = [...code.matchAll(/^\s*(?:nsExec::\w+|Exec\w*)\b.*$/gm)].map(([line]) => line.trim());
    assert.deepEqual(started, ["ExecToStack", "ExecToLog"].map((how) => `nsExec::${how} /MBCS /TIMEOUT=900000 '\${REMOVE_SERVICES}'`)); // Without and with a window.
    const command = /^\s*!define REMOVE_SERVICES `(.*)`$/m.exec(code)[1];
    assert.equal(command, String.raw`"$INSTDIR\daemon\node\bin\node.exe" "$INSTDIR\daemon\bin\kairos-services.js" uninstall --text$ServiceSwitches`);
    const switches = [...code.matchAll(/StrCpy \$ServiceSwitches "([^"]*)"/g)].map(([, value]) => value);
    assert.deepEqual(switches, ["", " --force", " --drain", "$ServiceSwitches --purge-data"]);
  });

  test("the program goes only after the services' command ended with 0", () => {
    const section = code.slice(code.indexOf("Section Uninstall"), code.indexOf("SectionEnd", code.indexOf("Section Uninstall")));
    const order = ["Call un.ResolveFolder", "Call un.CheckDataIsApart", "CheckIfAppIsRunning", "Call un.RemoveServices", "Call un.DeletePatiently", 'StrCpy $R8 "daemon"', String.raw`Delete "$INSTDIR\uninstall.exe"`, 'DeleteRegKey HKCU "${UNINSTKEY}"'].map((text) => section.indexOf(text));
    assert.ok(order.every((at) => at > 0), String(order));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    const services = code.slice(code.indexOf("Function un.RemoveServices"));
    assert.equal([...services.slice(0, services.indexOf("FunctionEnd")).matchAll(/^\s*Return$/gm)].length, 1);
    assert.match(services, /\$\{If\} \$0 == "0"\s+Return/);
  });

  test("the welcome page says what this build is and what it does not protect", () => {
    const welcome = /LangString welcomeText .*/.exec(english)[0], update = /LangString updateText .*/.exec(english)[0];
    for (const text of [welcome, update]) for (const part of [/test build/, /not signed/, /no sandbox/, /Other accounts on this PC/, /secret key/]) assert.match(text, part);
    assert.match(english, /licenseBottom .*do not have to accept this licence .*section 9/);
    assert.match(code, /MUI_LICENSEPAGE_BUTTON "\$\(\^NextBtn\)"/);
    assert.doesNotMatch(code, /MUI_LICENSEPAGE_(CHECKBOX|RADIOBUTTONS)|LicenseForceSelection/);
  });

  test("every text exists once, is used, fits into NSIS, and has no long dash or arrow", () => {
    const names = [...english.matchAll(/^LangString (\w+) \$\{LANG_ENGLISH\} "(.*)"$/gm)];
    assert.equal(names.length, english.split("\n").filter((line) => line.startsWith("LangString")).length);
    assert.equal(new Set(names.map(([, name]) => name)).size, names.length);
    const fromTauri = ["appRunning", "appRunningOkKill", "failedToKillApp", "noPermissionToCloseApp"]; // utils.nsh of the bundler
    for (const [, name, text] of names) {
      assert.ok(fromTauri.includes(name) || code.includes(`$(${name})`), `${name} is not used`);
      // NSIS cuts a text after 1023 characters. The longest names and paths are put in here.
      const shown = text.replaceAll("${PRODUCTNAME}", "x".repeat(32)).replaceAll("${VERSION}", "x".repeat(20)).replace(/\$(INSTDIR|EarlierInstall)/g, "x".repeat(100)).replaceAll("$\\n", "\n").replaceAll('$\\"', '"');
      assert.ok(shown.length < 1000, `${name} has ${shown.length} characters`);
      assert.match(shown, /^[\x20-\x7e\n]*$/, `${name} is not plain text`);
    }
    for (const [, name] of code.matchAll(/\$\((\w+)\)/g)) assert.ok(names.some(([, known]) => known === name), `${name} has no text`);
  });
});

// From here on the script is built.

const tools = process.env.KAIROS_NSIS_TOOLS ?? join(cargoTargetDir(), ".tauri", "NSIS");
const plugin = join(tools, ...WINDOWS_TOOLS.plugin.path.split("/"));
const makensis = process.platform === "win32" ? join(tools, "makensis.exe") : "makensis";
const canBuild = existsSync(plugin) && spawnSync(makensis, ["-VERSION"]).status === 0;
const wine = process.env.KAIROS_TEST_WINE, wineC = process.env.KAIROS_TEST_WINE_C;
const canRun = canBuild && (process.platform === "win32" || Boolean(wine && wineC));
/** Tauri's helper script, from which the template takes a few macros. A package build leaves it beside the script. */
const utils = [process.env.KAIROS_NSIS_UTILS, ...["msvc", "gnu"].map((abi) => join(cargoTargetDir(), `x86_64-pc-windows-${abi}`, "release", "nsis", "x64", "utils.nsh"))].find((file) => file && existsSync(file));
const skipBuild = canBuild && utils ? false : "needs makensis and the plug-in; run package-windows.mjs once";

/**
 * Stands in for node.exe: writes its command line and two variables into %KAIROS_TEST_DIR%\calls.txt, says one
 * line, and ends with the number in the first file answer-<n>.txt there, which it deletes. No file means 0.
 */
const FAKE_NODE = String.raw`Unicode true
SilentInstall silent
RequestExecutionLevel user
OutFile "node.exe"
!include LogicLib.nsh
Section
  ReadEnvStr $9 KAIROS_TEST_DIR
  ReadEnvStr $1 NODE_OPTIONS
  ReadEnvStr $2 NODE_PATH
  FileOpen $0 "$9\calls.txt" a
  FileSeek $0 0 END
  FileWriteUTF16LE $0 "$CMDLINE|$1|$2$\r$\n"
  FileClose $0
  System::Call 'kernel32::GetStdHandle(i -11) i .r0'
  FileWrite $0 "The stand-in was here.$\r$\n"
  StrCpy $3 0
  ${"$"}{ForEach} $4 1 9 + 1
    ${"$"}{If} ${"$"}{FileExists} "$9\answer-$4.txt"
      FileOpen $0 "$9\answer-$4.txt" r
      FileRead $0 $3
      FileClose $0
      Delete "$9\answer-$4.txt"
      ${"$"}{ExitFor}
    ${"$"}{EndIf}
  ${"$"}{Next}
  SetErrorLevel $3
SectionEnd
`;

/** Keeps the folder that "/D=" names in use, as a window or a terminal in it does, until %KAIROS_TEST_DIR%\let-go.txt is there. */
const HOLDER = String.raw`Unicode true
SilentInstall silent
RequestExecutionLevel user
OutFile "holder.exe"
InstallDir "placeholder"
!include LogicLib.nsh
Section
  SetOutPath $INSTDIR
  ReadEnvStr $9 KAIROS_TEST_DIR
  FileOpen $0 "$9\holding.txt" w
  FileClose $0
  ${"$"}{ForEach} $1 1 600 + 1
    ${"$"}{If} ${"$"}{FileExists} "$9\let-go.txt"
      ${"$"}{ExitFor}
    ${"$"}{EndIf}
    Sleep 100
  ${"$"}{Next}
SectionEnd
`;

/** Says who owns the folder that "/D=" names, and who may do what with it, in Windows' own short form (SDDL). */
const RIGHTS = String.raw`Unicode true
SilentInstall silent
RequestExecutionLevel user
OutFile "rights.exe"
InstallDir "placeholder"
Section
  StrCpy $R7 $INSTDIR
  System::Call 'advapi32::GetNamedSecurityInfoW(w R7, i 1, i 5, p 0, p 0, p 0, p 0, *p .R1) i .r0'
  System::Call 'advapi32::ConvertSecurityDescriptorToStringSecurityDescriptorW(p R1, i 1, i 5, *w .r2, p 0) i .r0'
  System::Call 'kernel32::GetStdHandle(i -11) i .r1'
  FileWrite $1 $2
SectionEnd
`;

/** Builds a script. A warning is an error, except 5050: makensis on Linux cannot copy the attributes of a Windows file. */
function nsis(script) {
  const { status, stdout, stderr } = spawnSync(makensis, ["-INPUTCHARSET", "UTF8", "-V2", script], { encoding: "utf8" });
  const warnings = stdout.split("\n").filter((line) => /warning/i.test(line) && !/warning 5050|warnings?:/i.test(line));
  if (status !== 0 || warnings.length) throw new Error([...warnings, ...`${stdout}\n${stderr}`.split("\n").filter((line) => /error/i.test(line))].join("\n") || `makensis ended with ${status}`);
}

/** Builds a small installer. Returns its path. */
function buildInstaller(root, { version = "1.0.0", extra = {}, defines = {}, change = (text) => text, data = {} } = {}) {
  const dir = join(root, `build-${version}-${readdirSync(root).length}`), daemon = join(dir, "daemon");
  mkdirSync(join(daemon, "node", "bin"), { recursive: true });
  mkdirSync(join(daemon, "bin"), { recursive: true });
  writeFileSync(join(dir, "fake.nsi"), FAKE_NODE);
  nsis(join(dir, "fake.nsi"));
  cpSync(join(dir, "node.exe"), join(daemon, "node", "bin", "node.exe"));
  cpSync(join(dir, "node.exe"), join(dir, `${BINARY}.exe`));
  const files = { "daemon/manifest.json": "{}", "daemon/bin/kairos-services.js": "// stand-in", "daemon/version.txt": version, "licenses/LICENSE.txt": "GNU AFFERO GENERAL PUBLIC LICENSE", ...extra };
  const resources = { [join(daemon, "node", "bin", "node.exe")]: ["daemon\\node\\bin", "daemon\\node\\bin\\node.exe"] };
  for (const [name, text] of Object.entries(files)) {
    const path = join(dir, name), windows = name.replaceAll("/", "\\");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
    resources[path] = [windows.slice(0, windows.lastIndexOf("\\")), windows];
  }
  cpSync(utils, join(dir, "utils.nsh"));
  writeFileSync(join(dir, "defines.nsh"), installerDefines({ supportFolder: SUPPORT, ...defines }));
  const script = render(change(template), {
    compression: "zlib", manufacturer: PRODUCT, product_name: PRODUCT, version, version_with_build: `${version.split("-")[0]}.0`, homepage: "https://example.invalid/",
    install_mode: "currentUser", license: join(dir, "licenses", "LICENSE.txt"), main_binary_name: BINARY, main_binary_path: join(dir, `${BINARY}.exe`), bundle_id: ID,
    copyright: "Copyright (c) 2026", out_file: "setup.exe", arch: "x64", additional_plugins_path: join(plugin, ".."), allow_downgrades: false, install_webview2_mode: "",
    estimated_size: 100, installer_hooks: join(dir, "defines.nsh"), languages: ["English"], language_files: [join(SCRIPT_DIR, "English.nsh")], resources,
    resources_dirs: [...new Set(Object.values(resources).map(([folder]) => folder))], ...data,
  });
  writeFileSync(join(dir, "installer.nsi"), script);
  nsis(join(dir, "installer.nsi"));
  return { setup: join(dir, "setup.exe"), script };
}

describe("the installer script builds", { skip: skipBuild }, () => {
  let root;
  before(() => { root = mkdtempSync(join(tmpdir(), "kairos-nsis-")); });
  after(() => rmSync(root, { recursive: true, force: true }));

  test("without a warning, and package-windows.mjs can read what it copies", () => {
    const { setup, script } = buildInstaller(root);
    assert.ok(existsSync(setup));
    assert.deepEqual([...installedFiles(script).keys()].sort(), ["KairosFork.exe", "daemon/bin/kairos-services.js", "daemon/manifest.json", "daemon/node/bin/node.exe", "daemon/version.txt", "licenses/LICENSE.txt"]);
    buildInstaller(root, { defines: { drill: "one" } });
  });

  test("not with a setting that it was not made for", () => {
    const wrong = { install_mode: "perMachine", install_webview2_mode: "downloadBootstrapper", allow_downgrades: true, arch: "arm64", bundle_id: SUPPORT, license: "", deep_link_protocols: ["kairos"], file_associations: [{}], binaries: { "/x": "y" } };
    for (const [name, value] of Object.entries(wrong)) assert.throws(() => buildInstaller(root, { data: { [name]: value } }), /!error/, name);
  });
});

describe("the installer runs", { skip: skipBuild || (canRun ? false : "needs Windows, or Wine (KAIROS_TEST_WINE)") }, () => {
  const windows = process.platform === "win32";
  /** root: everything of this test. app: where the program goes. data: what KAIROS_SUPPORT names. */
  let root, app, data, one, two, local, holder, rights;
  /** A path as Windows sees it. */
  const win = (path) => (windows ? path : `C:\\${relative(wineC, path).replaceAll("/", "\\")}`);
  const start = (exe, args = [], env = {}, run = spawnSync) => {
    const options = { encoding: "utf8", timeout: 120_000, env: { ...process.env, KAIROS_TEST_DIR: win(root), KAIROS_SUPPORT: win(data), NODE_OPTIONS: "--require evil.js", ...env }, windowsVerbatimArguments: true };
    const started = windows ? run(exe, args, { ...options, argv0: `"${exe}"` }) : run(wine, [win(exe), ...args.flatMap((arg) => (arg.startsWith('"') ? [arg.slice(1, -1)] : arg.split(" ")))], options); // Wine quotes what has a space.
    if (run !== spawnSync) return started;
    const { status, stdout, error } = started;
    if (error) throw error;
    return { status, text: stdout };
  };
  // NSIS takes everything after "/D=" and "_?=" as the folder, without quotes, so each must be the last argument.
  const install = (setup, folder, env) => start(setup, ["/S", "/NS", ...(folder === undefined ? [] : [`/D=${folder}`])], env);
  const uninstallWith = (env, ...switches) => start(join(app, "uninstall.exe"), ["/S", ...switches, `_?=${win(app)}`], env);
  const uninstall = (...switches) => uninstallWith({}, ...switches);
  /** Does `work` while another program has `folder` as its current folder. Windows then lets nobody rename or delete it. */
  const whileInUse = async (folder, work) => {
    const holding = join(root, "holding.txt"), letGo = join(root, "let-go.txt");
    const ended = new Promise((resolve, reject) => { const child = start(holder, [`/D=${win(folder)}`], {}, spawn); child.on("exit", resolve); child.on("error", reject); });
    try {
      for (let i = 0; !existsSync(holding); i += 1) { assert.ok(i < 300, "the program that holds the folder did not start"); await pause(100); }
      return work();
    } finally {
      writeFileSync(letGo, "");
      await ended;
      for (const file of [holding, letGo]) rmSync(file, { force: true });
    }
  };
  const registry = (key, name) => {
    const { status, stdout } = windows ? spawnSync("reg", ["query", key, "/v", name], { encoding: "utf8" }) : spawnSync(wine, ["reg", "query", key, "/v", name], { encoding: "utf8" });
    return status === 0 ? /REG_\w+\s+(.*?)\s*$/m.exec(stdout)?.[1] ?? "" : null;
  };
  const UNINSTALL = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCT}`, OWN = `HKCU\\Software\\${PRODUCT}\\${PRODUCT}`;
  const calls = () => { const file = join(root, "calls.txt"); const lines = existsSync(file) ? readFileSync(file, "utf16le").trim().split(/\r?\n/) : []; rmSync(file, { force: true }); return lines; };
  const answer = (...codes) => codes.forEach((code, i) => writeFileSync(join(root, `answer-${i + 1}.txt`), String(code)));
  /** A folder that leads somewhere else: a junction on Windows, which needs no special rights. */
  const link = (target, path) => (windows ? symlinkSync(target, path, "junction") : symlinkSync(relative(dirname(path), target), path));
  /** Wine sees a link but cannot delete it, so there it stays behind and is taken away here. What counts is that nothing went through it. */
  const linkGone = (path) => { if (windows) assert.equal(existsSync(path), false); else rmSync(path, { recursive: true, force: true }); };
  const whole = () => ["KairosFork.exe", "uninstall.exe", "daemon/manifest.json", "daemon/node/bin/node.exe", "licenses/LICENSE.txt"].filter((name) => !existsSync(join(app, name)));

  before(() => {
    root = mkdtempSync(join(windows ? tmpdir() : wineC, "kairos-setup-"));
    app = join(root, "Programs", "Kairos tést 名");
    data = join(root, "data");
    mkdirSync(data);
    one = buildInstaller(root).setup;
    two = buildInstaller(root, { version: "1.1.0-dev.2" }).setup;
    for (const [name, script] of [["holder", HOLDER], ["rights", RIGHTS]]) {
      writeFileSync(join(root, `${name}.nsi`), script);
      nsis(join(root, `${name}.nsi`));
    }
    holder = join(root, "holder.exe");
    rights = join(root, "rights.exe");
    local = windows ? process.env.LOCALAPPDATA : join(wineC, "users", process.env.USER ?? "root", "AppData", "Local");
  });
  after(() => {
    if (existsSync(join(app, "uninstall.exe"))) uninstall("/FORCE");
    rmSync(root, { recursive: true, force: true });
    rmSync(join(local, ID), { recursive: true, force: true });
  });

  test("a folder that could cost the user files is refused, and nothing is written", () => {
    mkdirSync(join(root, "mine"));
    writeFileSync(join(root, "mine", "thesis.txt"), "years of work");
    link(data, join(root, "looks-harmless"));
    const refused = {
      "the data folder": win(data), "a folder in it": win(join(data, "app")), "the folder around it": win(root), "through a link": win(join(root, "looks-harmless", "app")),
      "other letters": win(join(data, "APP")).toUpperCase(), "with dots": `${win(join(root, "mine"))}\\..\\data\\app`, "a full folder": win(join(root, "mine")),
      "a file": win(join(root, "mine", "thesis.txt")), "a drive": "C:\\", "a network folder": "\\\\server\\share\\app", "too long": win(join(root, "x".repeat(100))),
    };
    for (const [what, folder] of Object.entries(refused)) {
      const { status, text } = install(one, folder);
      assert.equal(status, 2, `${what}: ${folder} gave ${status} ${text}`);
      assert.match(text, /folder|drive/i, what);
    }
    for (const support of ["not-a-full-path", `${win(data)}:stream`]) assert.equal(install(one, win(app), { KAIROS_SUPPORT: support }).status, 2, support);
    assert.deepEqual(readdirSync(data), []);
    assert.deepEqual(readdirSync(join(root, "mine")), ["thesis.txt"]);
    assert.equal(existsSync(app), false);
    assert.equal(registry(OWN, "State"), null);
  });

  /** Puts `line` before the last file that the installer writes: the installation ends there. */
  const lastFile = 'WriteUninstaller "$INSTDIR\\uninstall.exe"';
  const breaking = (line) => (text) => { assert.ok(text.includes(lastFile)); return text.replace(lastFile, () => `${line}\n  ${lastFile}`); };
  const version = () => readFileSync(join(app, "daemon", "version.txt"), "utf8");

  test("a first installation that fails leaves nothing", () => {
    const { setup } = buildInstaller(root, { change: breaking('Abort "as when the drive is full"') });
    const { status, text } = install(setup, win(app));
    assert.equal(status, 2, text);
    assert.match(text, /is not installed/);
    assert.deepEqual([existsSync(app), registry(OWN, "State"), registry(UNINSTALL, "DisplayName")], [false, null, null]);
  });

  test("it installs, and an update replaces the program as a whole without touching the services", () => {
    // With quotes around it, as PowerShell writes it. NSIS alone would ignore the folder and take the default one.
    // What comes after the quotes is no part of it.
    assert.deepEqual([start(one, [`"/D=${win(app)}"`, "/S", "/NS"]).status, whole()], [0, []]);
    assert.deepEqual(readdirSync(dirname(app)), [basename(app)]);
    assert.equal(registry(UNINSTALL, "DisplayVersion"), "1.0.0");
    assert.equal(registry(OWN, "State"), null);

    // An old file, a link that leads out of the folder, and a file of the user's.
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "precious.txt"), "keep");
    writeFileSync(join(app, "daemon", "old.js"), "old");
    link(outside, join(app, "daemon", "link"));
    writeFileSync(join(app, "note.txt"), "of the user");
    const { status, text } = install(two); // Without a folder: it finds the earlier one.
    assert.equal(status, 0, text);
    assert.deepEqual(whole(), []);
    assert.equal(readFileSync(join(app, "daemon", "version.txt"), "utf8"), "1.1.0-dev.2");
    assert.deepEqual(readdirSync(join(app, "daemon")).sort(), ["bin", "manifest.json", "node", "version.txt"]);
    assert.equal(readFileSync(join(outside, "precious.txt"), "utf8"), "keep");
    linkGone(join(app, `daemon${ASIDE}`));
    assert.ok(existsSync(join(app, "note.txt")));
    assert.equal(registry(UNINSTALL, "DisplayVersion"), "1.1.0-dev.2");
    assert.deepEqual(calls(), []);
  });

  test("it refuses an older version, and a second copy somewhere else", () => {
    const older = install(one);
    assert.equal(older.status, 2);
    assert.match(older.text, /newer version .* 1\.1\.0-dev\.2/);
    const second = install(two, win(join(root, "second")));
    assert.equal(second.status, 2);
    assert.match(second.text, /already installed in/);
    assert.equal(readFileSync(join(app, "daemon", "version.txt"), "utf8"), "1.1.0-dev.2");
  });

  test("an update that fails puts the installed version back", () => {
    // A folder in the place of a file: Windows refuses to write it, and NSIS stops by itself.
    const files = "{{#each resources}}", blocked = (text) => { assert.ok(text.includes(files)); return text.replace(files, () => `CreateDirectory "$INSTDIR\\daemon\\version.txt"\n  ${files}`); };
    const { setup } = buildInstaller(root, { version: "1.2.0", change: blocked });
    writeFileSync(join(app, "licenses", "old.txt"), "old");
    const { status, text } = install(setup);
    assert.equal(status, 2, text);
    assert.match(text, /put back/);
    assert.deepEqual([whole(), version(), registry(UNINSTALL, "DisplayVersion"), registry(OWN, "State")], [[], "1.1.0-dev.2", "1.1.0-dev.2", null]);
    assert.deepEqual(readdirSync(app).sort(), ["KairosFork.exe", "daemon", "licenses", "note.txt", "uninstall.exe"]);
    assert.ok(existsSync(join(app, "licenses", "old.txt")));
    assert.deepEqual(calls(), []);
  });

  test("an update that was cut off can still be undone, and is finished by the next one", () => {
    const { setup } = buildInstaller(root, { version: "1.2.0", change: breaking("System::Call 'kernel32::ExitProcess(i 9)'") });
    assert.equal(install(setup).status, 9);
    assert.equal(registry(OWN, "State"), "copying");
    // The next one fails too: what it puts back is the version that worked, not the half one.
    const failing = buildInstaller(root, { version: "1.2.1", change: breaking('Abort "as when the drive is full"') }).setup;
    assert.match(install(failing).text, /put back/);
    assert.deepEqual([whole(), version(), registry(OWN, "State")], [[], "1.1.0-dev.2", null]);
    assert.equal(install(setup).status, 9);
    assert.equal(install(two).status, 0);
    assert.deepEqual([whole(), version(), registry(OWN, "State")], [[], "1.1.0-dev.2", null]);
    assert.deepEqual(readdirSync(app).sort(), ["KairosFork.exe", "daemon", "licenses", "note.txt", "uninstall.exe"]);
  });

  test("while a folder of the program is in use nothing is changed", async () => {
    await whileInUse(join(app, "licenses"), () => {
      const { status, text } = install(two);
      assert.equal(status, 2, text);
      assert.match(text, /in use/);
      assert.deepEqual([whole(), registry(OWN, "State")], [[], null]);
    });
    assert.deepEqual([install(two).status, whole()], [0, []]);
  });

  test("an interrupted installation is finished by the next one", () => {
    rmSync(join(app, "daemon", "manifest.json"));
    writeFileSync(join(app, "daemon", "half.js"), "half");
    const add = ["add", OWN, "/v", "State", "/d", "copying", "/f"];
    assert.equal((windows ? spawnSync("reg", add) : spawnSync(wine, ["reg", ...add])).status, 0);
    assert.deepEqual([install(two).status, whole()], [0, []]);
    assert.equal(existsSync(join(app, "daemon", "half.js")), false);
    assert.equal(registry(OWN, "State"), null);
  });

  test("a drill package starts only with its own data folder and its own service names", () => {
    const drill = buildInstaller(root, { version: "1.1.0-dev.2", defines: { drill: "one" } }).setup;
    for (const env of [{ KAIROS_SUPPORT: "" }, {}, { KAIROS_SUPPORT: "", KAIROS_SERVICE_LABEL_PREFIX: "drill" }]) {
      const { status, text } = install(drill, undefined, env);
      assert.equal(status, 2);
      assert.match(text, /drill package/);
    }
    assert.equal(install(drill, undefined, { KAIROS_SERVICE_LABEL_PREFIX: "drill" }).status, 0);
    assert.equal(install(two).status, 0);
  });

  // In Wine the program is outside the profile anyway. On Windows only the public folder is, and is writable, on every PC.
  test("outside the user's profile only this user, Windows and administrators may write, and the user owns the folder", () => {
    const shared = windows ? mkdtempSync(join(process.env.PUBLIC, "kairos-setup-")) : root, folder = windows ? join(shared, "app") : app;
    try {
      if (windows) {
        uninstall("/FORCE");
        rmSync(app, { recursive: true, force: true });
        assert.equal(install(two, folder).status, 0);
      }
      const { text } = start(rights, [`/D=${win(folder)}`]);
      assert.match(text, /^O:(S-1-[\d-]+|LA)D:[A-Z]*(\(A;OICI;FA;;;(SY|BA|\1)\)){2,3}\s*$/);
      assert.ok(text.includes(`;;;${/^O:(.+?)D:/.exec(text)[1]})`), text);
      if (windows) {
        assert.equal(start(join(folder, "uninstall.exe"), ["/S", `_?=${folder}`]).status, 0);
        assert.equal(install(two, win(app)).status, 0);
        // The tests after this one expect the user's own file of the earlier ones, which the removal above took with it.
        writeFileSync(join(app, "note.txt"), "of the user");
      }
      calls();
    } finally {
      if (windows) rmSync(shared, { recursive: true, force: true });
    }
  });

  test("a silent uninstall stops with 3, 4 or 1 and keeps everything, until it is told to go on", () => {
    for (const [codes, switches, expected] of [[[3], [], 3], [[4], [], 4], [[4], ["/DRAIN"], 4], [[1], [], 1], [[2], ["/FORCE"], 1], [[3], ["/FORCE"], 1]]) {
      answer(...codes);
      const { status, text } = uninstall(...switches);
      assert.equal(status, expected, `${codes} ${switches}: ${text}`);
      assert.match(text, /The stand-in was here/); // Without a window the report of the services goes to the console.
      assert.deepEqual(whole(), []);
      const [call, ...more] = calls();
      assert.deepEqual(more, []);
      // Our own program with its full path, our switches, and neither NODE_OPTIONS nor NODE_PATH.
      const extra = { "/DRAIN": " --drain", "/FORCE": " --force" }[switches[0]] ?? "";
      assert.equal(call, `"${win(app)}\\daemon\\node\\bin\\node.exe" "${win(app)}\\daemon\\bin\\kairos-services.js" uninstall --text${extra}||`);
    }
    assert.equal(registry(UNINSTALL, "DisplayVersion"), "1.1.0-dev.2");
  });

  test("the uninstaller touches only its own folder", () => {
    const other = join(root, "other");
    cpSync(app, other, { recursive: true });
    const { status, text } = start(join(app, "uninstall.exe"), ["/S", `_?=${win(other)}`]);
    assert.equal(status, 2, text);
    assert.ok(existsSync(join(other, "daemon", "manifest.json")));
    assert.deepEqual(calls(), []);
  });

  test("the uninstaller stops when the user's data lies in a folder that it deletes", () => {
    for (const support of [join(app, "daemon", "data"), app, join(local, ID, "data")]) {
      const { status, text } = uninstallWith({ KAIROS_SUPPORT: win(support) }, "/UPDATE");
      assert.equal(status, 2, `${support}: ${text}`);
      assert.match(text, /KAIROS_SUPPORT/);
      assert.deepEqual([whole(), calls()], [[], []]);
    }
  });

  test("for an update the uninstaller leaves the services and the registry alone", () => {
    assert.equal(uninstall("/UPDATE").status, 0);
    assert.deepEqual(calls(), []);
    assert.equal(existsSync(join(app, "daemon")), false);
    assert.equal(registry(UNINSTALL, "DisplayVersion"), "1.1.0-dev.2");
    assert.deepEqual([install(two).status, whole()], [0, []]);
    rmSync(join(app, "note.txt"));
  });

  test("an uninstall that cannot delete everything says so with 5", async () => {
    const pages = join(local, ID);
    mkdirSync(pages, { recursive: true });
    const { status, text } = await whileInUse(pages, () => uninstall());
    assert.equal(status, 5, text);
    assert.match(text, /something is left in this folder/);
    assert.deepEqual(calls().length, 1);
    // Started with _?=, uninstall.exe cannot delete itself, and a folder with something in it is not used again.
    assert.deepEqual(readdirSync(app), ["uninstall.exe"]);
    assert.match(install(two, win(app)).text, /already holds something else/);
    rmSync(join(app, "uninstall.exe"));
    assert.deepEqual([install(two, win(app)).status, whole()], [0, []]);
    assert.equal(uninstall().status, 0);
    rmSync(join(app, "uninstall.exe"));
    assert.deepEqual([install(two, win(app)).status, whole()], [0, []]);
    calls();
  });

  test("a finished uninstall removes the program, its registry keys and the web view's folder, and follows no link", () => {
    const pages = join(local, ID), outside = join(root, "outside");
    mkdirSync(join(pages, "EBWebView"), { recursive: true });
    writeFileSync(join(pages, "EBWebView", "cache"), "x");
    link(outside, join(pages, "EBWebView", "link"));
    link(outside, join(app, "daemon", "link"));
    const { status, text } = uninstall("/PURGEDATA", "/DRAIN");
    assert.equal(status, windows ? 0 : 5, text); // Wine cannot delete the links.
    assert.match(calls()[0], /uninstall --text --drain --purge-data\|/);
    linkGone(join(app, `daemon${ASIDE}`));
    linkGone(pages);
    // Started with _?=, uninstall.exe cannot delete itself. Without it, it starts a copy of itself and can.
    assert.deepEqual(readdirSync(app).filter((name) => name !== "uninstall.exe"), []);
    assert.equal(registry(UNINSTALL, "DisplayName"), null);
    assert.equal(readFileSync(join(outside, "precious.txt"), "utf8"), "keep");
  });
});
