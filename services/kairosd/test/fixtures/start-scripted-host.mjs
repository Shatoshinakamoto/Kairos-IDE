// Starts one of the scripted terminal hosts in this folder on Windows, where a script is not a program:
// kairosd can start `tail-host.mjs` itself on Mac and Linux (first line `#!`), but Windows cannot.
// kairosd runs this file the way an installed kairosd starts its host there, as KAIROS_PTY_START_COMMAND.
// Added in this fork on 2026-12-26 (KWB-08).
//
// Inputs: argv[2] a host script of this folder, argv[3] the test's support folder. kairosd has already written
// run\install.id and run\pty.token there. Outputs: a detached host on the pipe of that folder, its log in
// logs\kairos-pty.log, and its process id in run\scripted-host.pid.
// SECURITY: tests only, never part of a package. No shell: the paths are arguments (CWE-78).
// Dependencies: node: modules and conformance/lib/system.mjs for the pipe's name.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ptyAddress } from "../../../../conformance/lib/system.mjs";

const [script, support] = process.argv.slice(2);
// The same arguments as kairosd's own start (spawnDevHost in src/host-link.ts).
const args = [script, "--endpoint", ptyAddress(support), "--token-file", join(support, "run", "pty.token"), "--model", "none", "--log-file", join(support, "logs", "kairos-pty.log")];
const host = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true });
host.on("error", (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
if (host.pid !== undefined) writeFileSync(join(support, "run", "scripted-host.pid"), String(host.pid));
host.unref();
