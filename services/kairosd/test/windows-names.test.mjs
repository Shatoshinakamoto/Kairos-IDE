// Purpose: rules of kairosd that read a file or program name, checked for Windows on every system, because a
// Windows computer is not part of the usual test run. Each rule takes the platform as a parameter.
// Input: names only. Output: test results; no file, process or network is touched.
// Security: CWE-22 (path traversal), CWE-67 (device names) and CWE-178 (letter case) in the vault's command
// guard. The rules for project files are in files-api.test.mjs and development-module-files.test.mjs.
// Added in this fork on 2026-12-26 (KWB-08).
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkExecCommand } from "../dist/vault/index.js";

const refused = (input, platform) => checkExecCommand(input, platform).ok === false;

test("vault.exec refuses a program that prints values, however Windows writes its name", () => {
  for (const program of ["env", "env.exe", "ENV.EXE", "C:\\tools\\env.exe", "C:/tools/Env.exe", "C:\\msys\\printenv.EXE"]) {
    assert.equal(refused({ argv: [program] }, "win32"), true, program);
  }
  for (const argv of [["cmd", "/c", "set"], ["C:\\Windows\\System32\\cmd.exe", "/d", "/C", "echo %TOKEN%"], ["cmd.exe", "/k", "dir & set"], ["cmd", "/s/c", "set"], ["cmd", "/cset"], ["cmd", "/r", "set"],
    ["powershell.exe", "-Command", "Get-ChildItem Env:"], ["pwsh", "-c", "$env:TOKEN"], ["C:\\node\\node.exe", "-e", "console.log(process.env)"]]) {
    assert.equal(refused({ argv }, "win32"), true, argv.join(" "));
  }
  for (const argv of [["npm.cmd", "run", "deploy"], ["C:\\Program Files\\GitHub CLI\\gh.exe", "release", "create"], ["cmd", "/c", "npm run deploy"], ["cmd.exe"], ["powershell", "-File", "deploy.ps1"]]) {
    assert.equal(refused({ argv }, "win32"), false, argv.join(" "));
  }
  // Elsewhere "\" and capitals are part of a name, as before.
  assert.equal(refused({ argv: ["/usr/bin/env"] }, "darwin"), true);
  assert.equal(refused({ argv: ["./tools\\env"] }, "linux"), false);
});
