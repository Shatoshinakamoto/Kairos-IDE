// What the tests need to know about the system they run on, in one place (KWB-08). Added in this fork.
// The tests were written on a Mac and also run on Linux. Three things differ on Windows: programs are not
// found with /usr/bin/which, a server cannot listen on a socket file but only on a named pipe, and a
// process is looked up another way. Nothing here is part of the program: only tests import it.
//
// Inputs: PATH, a test's own support folder. Outputs: names and paths. Dependencies: node: modules and the
// fork's own list of names, so that a wrong pipe name in the program shows up as a red test.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { IDENTITY } from "../../scripts/fork-identity.mjs";

export const IS_WINDOWS = process.platform === "win32";

/**
 * The full path of a program, as `which` prints it. Throws when it is not there.
 * SECURITY: only full folders of PATH are searched, never the current folder (CWE-426).
 * @param {string} name without ".exe"
 */
export function findProgram(name) {
  const names = IS_WINDOWS ? [`${name}.exe`, `${name}.cmd`] : [name];
  for (const folder of (process.env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
    for (const each of names) {
      const path = join(folder, each);
      try { accessSync(path, constants.X_OK); if (statSync(path).isFile()) return path; } catch { /* not here */ }
    }
  }
  throw new Error(`${name} is not in PATH`);
}

/**
 * The address for a server of a test's own. Mac and Linux: the socket file itself. Windows: a named pipe
 * that belongs to this one path, so a server and its client agree without telling each other.
 * @param {string} path where the socket file would be
 */
export function socketAddress(path) {
  if (!IS_WINDOWS || path.startsWith("\\\\.\\pipe\\")) return path;
  // No secret: the name is only unique, and Windows keeps other accounts out of the pipe's write side by default.
  return `\\\\.\\pipe\\kairos-test-${createHash("sha256").update(resolve(path).toLowerCase()).digest("hex").slice(0, 32)}`;
}

const installIdFile = (support) => join(support, "run", "install.id");
const pipeOf = (support, kind) => {
  const id = existsSync(installIdFile(support)) ? readFileSync(installIdFile(support), "utf8").trim() : "not-started-yet";
  return `\\\\.\\pipe\\${IDENTITY.pipePrefix}-${kind}-${id}`;
};

/** Where kairosd listens for a support folder of its own (kspEndpoint in services/kairosd/src/paths.ts). Ask again after its start: on Windows the name needs run\install.id. */
export const kspAddress = (support) => (IS_WINDOWS ? pipeOf(support, "ksp") : join(support, "run", "ksp.sock"));

/** The same for the terminal host (ptyEndpoint there). */
export const ptyAddress = (support) => (IS_WINDOWS ? pipeOf(support, "pty") : join(support, "run", "pty.sock"));

/**
 * For a test that plays kairosd or the terminal host itself: gives the support folder the installation id
 * that the pipe names need. An id that is already there stays. Does nothing on Mac and Linux.
 * @param {string} support
 */
export function prepareAddresses(support) {
  if (!IS_WINDOWS || existsSync(installIdFile(support))) return;
  mkdirSync(dirname(installIdFile(support)), { recursive: true });
  writeFileSync(installIdFile(support), randomBytes(16).toString("hex"));
}

/** The program name of a running process without ".exe", or "" when there is none. */
export function processName(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return "";
  try {
    if (IS_WINDOWS) {
      const line = execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tasklist.exe"), ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
      return /^"([^"]+)"/m.exec(line)?.[1].replace(/\.exe$/i, "") ?? "";
    }
    return basename(execFileSync("/bin/ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch { return ""; }
}

/**
 * Removes a test's scratch folder, for use in an `after` hook. Hooks run in the order they were registered, so the
 * folder's hook often comes before the one that closes the database in it. Mac and Linux delete open files anyway.
 * Windows refuses, and a hook that throws keeps the later ones from closing anything: the test file then never ends.
 * So on Windows the removal runs beside the other hooks and tries again until the files are closed (at most 15 s).
 * @param {string} path a folder that this test made
 */
export function removeFolder(path) {
  if (!IS_WINDOWS) return rmSync(path, { recursive: true, force: true });
  rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 270 }).catch((error) => process.stderr.write(`cleanup: could not remove ${basename(path)}: ${error.code ?? error}\n`));
}
