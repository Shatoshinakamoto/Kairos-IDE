// KAI-240 lane 3: the Windows parts of the installer that run on any OS. A real
// Windows install (junctions, schtasks, cmd.exe) has not been run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { plantLink } from "../../conformance/lib/links.mjs";
import { stageRuntime } from "../cli-runtime.mjs";
import { assertManagedCommands, onPath, windowsCommands } from "../install-cli.mjs";

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-win-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const put = (path, body) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };

test("a Windows runtime has .exe programs and a command for cmd and for Git Bash", (t) => {
  const root = temp(t), repo = join(root, "repo"), out = join(root, "runtime");
  mkdirSync(join(repo, "packages"), { recursive: true });
  for (const [path, name] of [["apps/cli", "@kairos/cli"], ["services/kairosd", "@kairos/kairosd"], ["services/kairos-term", "@kairos/kairos-term"]]) {
    put(join(repo, path, "package.json"), JSON.stringify({ name }));
    put(join(repo, path, "dist/main.js"), "");
  }
  put(join(repo, "services/kairosd/dist/build-flags.js"), "export const BUILD_FLAGS = { testHooks: true };\n");
  put(join(repo, "migrations/kairos/1.sql"), "");
  put(join(repo, "apps/remote-web/dist/index.html"), "");
  put(join(repo, "target/release/kairos-pty.exe"), "host");
  stageRuntime({ repo, out, commit: "a".repeat(40), platform: "win32" });
  for (const file of ["node/bin/node.exe", "kairos-pty/kairos-pty.exe", "bin/kairos"]) assert.ok(existsSync(join(out, file)), file);
  assert.equal(existsSync(join(out, "node/bin/node")), false);
  assert.equal(readFileSync(join(out, "bin/kairos.cmd"), "utf8").split("\r\n").at(-2), '"%here%..\\node\\bin\\node.exe" "%here%..\\apps\\cli\\dist\\main.js" %*');
});

test("the installed command points at one runtime, and only our own files are replaced", (t) => {
  const bin = temp(t), files = windowsCommands("cli-1");
  assert.match(files["kairos.cmd"], /^@rem .*\r\n@"%LOCALAPPDATA%\\KairosFork\\runtime\\cli-1\\bin\\kairos\.cmd" %\*\r\n$/);
  assert.doesNotThrow(() => assertManagedCommands(bin));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(bin, name), text);
  assert.doesNotThrow(() => assertManagedCommands(bin));
  writeFileSync(join(bin, "kairos"), "#!/bin/sh\necho mine\n");
  assert.throws(() => assertManagedCommands(bin), /unmanaged command/);
  rmSync(join(bin, "kairos"));
  plantLink(t, join(bin, "kairos.cmd"), join(bin, "kairos")); // Without the right to make a link, a stand-in takes its place.
  assert.throws(() => assertManagedCommands(bin), /unmanaged command/);
});

test("PATH is read as each OS writes it", () => {
  assert.equal(onPath("/a/b", "/x:/a/b", "darwin"), true);
  assert.equal(onPath("/a/B", "/x:/a/b", "linux"), false);
  assert.equal(onPath("C:\\Users\\U\\.local\\bin", "C:\\x;c:/users/u/.local/bin\\", "win32"), true);
  assert.equal(onPath("C:\\b", "C:\\x;C:\\bb", "win32"), false);
});

// PowerShell comes with Windows. Elsewhere the test runs when PowerShell 7 is installed.
const powershell = process.platform === "win32" ? "powershell" : "pwsh";
test("the last lines of install.ps1 name the installer that was just built, not an older one", { skip: spawnSync(powershell, ["-NoProfile", "-Command", "exit 0"]).status !== 0 && "no PowerShell" }, (t) => {
  const out = join(temp(t), "it's here"), script = fileURLToPath(new URL("../install.ps1", import.meta.url));
  const quote = (text) => `'${text.replaceAll("'", "''")}'`;
  const says = () => spawnSync(powershell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `. ${quote(script)}; $AppOut = ${quote(out)}; Get-BuiltInstaller`], { encoding: "utf8" }).stdout.trim();
  assert.equal(says(), `in ${out}`);
  for (const version of ["0.1.0", "0.2.0"]) put(join(out, `Kairos-Fork_${version}_x64-setup.exe`), version);
  put(join(out, "build-record.json"), JSON.stringify({ installer: { file: "Kairos-Fork_0.2.0_x64-setup.exe" } }));
  assert.equal(says(), `at ${join(out, "Kairos-Fork_0.2.0_x64-setup.exe")}`);
});
