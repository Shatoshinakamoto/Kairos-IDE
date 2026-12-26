// A program of a test's own, written as a Node script, that starts under a given name on every system.
// Mac and Linux start a script by its first line. Windows starts only real programs, and Kairos looks for
// `<name>.exe` there. So on Windows the fake is Node itself under that name, and NODE_OPTIONS loads the script
// before Node would open the first argument as a file. Added in this fork on 2026-12-26 (KWB-08).
//
// Inputs: a folder of the test's own, a name, the script (CommonJS, it must end the process itself).
// Outputs: the program's path, and the variables it must be started with.
// Limits on Windows: the first argument must be a word, because Node reads an option there as its own.
// Security: only tests import this. The script is the test's own text; nothing from outside is run.
// Dependencies: node: modules, and conformance/lib/system.mjs for the system.
import { chmodSync, copyFileSync, linkSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

/**
 * Undoes what the way in changed, so that the script sees the same as on Mac and Linux: programs that the fake starts are not fakes, and
 * process.argv holds the script before the arguments. Node took the first argument for a file and made a path of it.
 */
const WINDOWS_START = `delete process.env.NODE_OPTIONS;
process.argv.splice(1, 1, __filename, ...(process.argv.length > 1 ? [require("node:path").basename(process.argv[1])] : []));
`;

/**
 * @param {string} dir where to put it, made when it is not there
 * @param {string} name without ".exe"
 * @param {string} script the text without a first line `#!`
 * @returns {{ path: string, env: Record<string, string> }}
 */
export function installFakeProgram(dir, name, script) {
  mkdirSync(dir, { recursive: true });
  if (!IS_WINDOWS) {
    const path = join(dir, name);
    writeFileSync(path, `#!${process.execPath}\n${script}`);
    chmodSync(path, 0o755);
    return { path, env: {} };
  }
  const path = join(dir, `${name}.exe`), text = join(dir, `${name}.cjs`);
  writeFileSync(text, WINDOWS_START + script);
  // A second name for the same file; a copy when the test's folder is on another drive.
  try { linkSync(process.execPath, path); } catch { copyFileSync(process.execPath, path); }
  return { path, env: { NODE_OPTIONS: `--require "${text.replaceAll("\\", "/")}"` } };
}
