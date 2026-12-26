// The rules a service payload for Windows must follow, and the steps that make it follow them (KWB-10).
// assemble-daemon-payload.mjs calls this for platform "win32", and `pathProblems` on every system: the
// reader on the other side, the desktop app (src-tauri/src/lifecycle/staging.rs), has the same rules for
// names everywhere. It copies the payload into the data folder.
//
// Inputs: the assembled payload folder. Outputs: changes in that folder, and lists of problems.
// Trust boundary: file names of third-party packages, and programs that others built.
// SECURITY: file names are checked against an allow list of forms before the manifest is written
//   (CWE-22, NIST SI-10), and only programs for this system that need nothing but Windows get in (CWE-427).
// Dependencies: pe-imports.mjs and package-shared.mjs in this folder.
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { removeFolder } from "./package-shared.mjs";
import { checkPrograms } from "./pe-imports.mjs";

/**
 * The longest path in the manifest. The installer accepts an install folder of up to 100 characters
 * (src-tauri/windows/folder-rules.nsh), and the app copies the payload into
 * <data folder>\runtime\.staging-<id>\. With 140 both stay below Windows' limit of 260 characters.
 */
export const MAX_PATH_IN_PAYLOAD = 140;

/** The longest version in a manifest, as MAX_VERSION_CHARS in staging.rs. */
export const MAX_VERSION = 64;

/** The mode of every file in a Windows manifest. Windows has no such modes, and the app does not compare them there. */
export const WINDOWS_MODE = "100644";

/** Names that Windows gives to devices, in every folder, with every ending, and with spaces before it ("nul .js"). */
const DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9]|lpt[0-9]) *(\..*)?$/i;
/** The characters a name may have, as NAME_SIGNS in staging.rs: "é" can be written in two ways, so it is ASCII only. */
const NAME = /^[A-Za-z0-9 !#$%&'()+,\-.;=@[\]^_`{}~]+$/;

/**
 * What is wrong with one path of a manifest, or null.
 * @param {string} path below the payload, with "/"
 * @returns {string | null}
 */
export function pathProblem(path) {
  if (path.length === 0) return "is empty";
  if (path.length > MAX_PATH_IN_PAYLOAD) return `has ${path.length} characters, more than ${MAX_PATH_IN_PAYLOAD}`;
  if (path.toLowerCase() === "manifest.json") return "is the name of the list itself";
  for (const part of path.split("/")) {
    if (part === "") return "has an empty part";
    if (part === "." || part === "..") return `has a part "${part}"`;
    // SECURITY: an allow list. "\" and ":" are missing on purpose: a folder, a drive or a hidden stream on Windows (CWE-22).
    if (!NAME.test(part)) return "holds a character that is not allowed";
    if (/[. ]$/.test(part)) return "has a part that ends with a dot or a space";
    if (DEVICE.test(part)) return `uses the device name ${part}`;
  }
  return null;
}

/**
 * Checks every path of a manifest (design rules in docs/fork/features/windows-installer.md).
 * @param {string[]} paths
 * @returns {string[]} one line per problem
 */
export function pathProblems(paths) {
  const problems = [], seen = new Map();
  for (const path of paths) {
    const problem = pathProblem(path);
    if (problem) problems.push(`${JSON.stringify(path)} ${problem}`);
    // Windows takes "A" and "a" for one file, so the second would replace the first.
    const key = path.toLowerCase();
    if (seen.has(key)) problems.push(`${JSON.stringify(path)} and ${JSON.stringify(seen.get(key))} are one file on Windows`);
    seen.set(key, path);
  }
  return problems;
}

/** Test data of the protocol package, below its hoisted folder. */
const FIXTURES = ["node_modules", "@kairos", "ksp", "schema", "ksp", "v1", "fixtures"];

/**
 * Leaves out about 1,480 small test files. The app copies, hashes and saves every file at its first
 * start, and the virus scanner looks at each, so they would only cost time.
 * Nothing in the shipped programs reads them: only packages/ksp/src/ksp/fixtures.ts does, and only tests
 * call it. apps/desktop/test/windows-payload.test.mjs checks that this stays so.
 * @param {string} rt the hoisted payload
 * @returns {number} how many files were removed
 */
export function dropSchemaFixtures(rt) {
  const dir = join(rt, ...FIXTURES);
  if (!existsSync(dir)) return 0;
  const count = (at) => readdirSync(at, { withFileTypes: true }).reduce((sum, entry) => sum + (entry.isDirectory() ? count(join(at, entry.name)) : 1), 0);
  const files = count(dir);
  removeFolder(dir);
  return files;
}

/** Libraries and programs of other systems. A Windows payload with one of them was put together wrongly. */
const OTHER_SYSTEMS = /\.(so|dylib)(\.[0-9.]+)?$/i;
/** The programs every payload must hold. */
export const REQUIRED_PROGRAMS = ["node/bin/node.exe", "kairos-pty/kairos-pty.exe", "node_modules/better-sqlite3/prebuilds/win32-x64.node"];

/**
 * Checks the finished payload: names, programs, and the entries that must exist.
 * @param {string} out the payload folder, before its manifest is written
 * @param {string[]} paths every file below it, with "/"
 * @throws {Error} with all problems found
 * @returns {{ path: string, imports: string[], delayed: string[] }[]} the programs and their DLLs
 */
export function checkWindowsPayload(out, paths) {
  const { programs, problems } = checkPrograms(out);
  problems.push(...pathProblems(paths));
  problems.push(...paths.filter((path) => OTHER_SYSTEMS.test(path)).map((path) => `${path}: a library of another system`));
  const found = new Set(programs.map(({ path }) => path));
  problems.push(...REQUIRED_PROGRAMS.filter((path) => !found.has(path)).map((path) => `${path}: missing`));
  problems.push(...["bin/kairos.cmd", "bin/kairos-services.js", "kairosd/main.js", "kairos-term/main.js", "node/LICENSE"].filter((path) => !paths.includes(path) || statSync(join(out, path)).size === 0).map((path) => `${path}: missing or empty`));
  if (problems.length) throw new Error(`this payload cannot be used on Windows:\n  ${problems.slice(0, 30).join("\n  ")}`);
  return programs;
}
