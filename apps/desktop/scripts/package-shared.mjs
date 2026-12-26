// What the three package scripts share: package-mac.mjs, package-linux.mjs and package-windows.mjs
// (KWB-09). Importing this file does nothing, so it loads on every system. The helpers used to sit in
// package-mac.mjs, which stopped with an error on a PC without the HOME variable, as Windows is.
//
// Inputs: environment variables and folders, given by the caller. Outputs: paths, an environment, the
// differences between a payload folder and its manifest, and file work that waits for a virus scanner.
// Trust boundary: verifyPayload reads a manifest that this build wrote, and the files next to it.
// SECURITY: every shipped file is compared with its SHA-256 (CWE-494, NIST SI-7). Two builds never work in
// one folder at the same time (CWE-362).
// Dependencies: Node's own modules and scripts/ci-guard.mjs (the fork's cache folder on Windows, the lock).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultCacheDir, tryLock } from "../../../scripts/ci-guard.mjs";

export const desktopDir = fileURLToPath(new URL("..", import.meta.url));
export const repoRoot = join(desktopDir, "..", "..");

/**
 * The folder Cargo builds the desktop app in. It is outside the checkout, so that one cache serves
 * every checkout. macOS and Linux keep the original's folder; Windows uses the fork's cache folder.
 * @param {{ platform?: string, env?: Record<string, string | undefined>, home?: string }} [system] for tests
 * @returns {string}
 */
export function cargoTargetDir({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (env.CARGO_TARGET_DIR) return env.CARGO_TARGET_DIR;
  if (platform === "darwin") return join(home, "Library", "Caches", "kairos", "cargo-target-tauri");
  if (platform === "win32") return join(defaultCacheDir({ platform, env, home }), "cargo-target-tauri");
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "kairos", "cargo-target-tauri");
}

/**
 * The `tauri build` environment. Tauri runs the renderer build (beforeBuildCommand) in it, and Vite
 * hands VITE_ variables to the renderer, so Settings › General › About shows this release's version
 * (KAI-127). CI=true makes the DMG script skip its Finder AppleScript (inventory risk 15).
 */
export function tauriBuildEnv({ version, targetDir, signingEnv = {}, base = process.env }) {
  return { ...base, CARGO_TARGET_DIR: targetDir, CI: "true", VITE_KAIROS_APP_VERSION: version, ...signingEnv };
}

const pauseFor = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Does something with a file or folder that was written a moment ago. On Windows this fails while another
 * program, mostly the virus scanner, has it open. So it tries again for up to 10 seconds, only there.
 * @template T
 * @param {() => T} action
 * @param {{ platform?: string, pause?: (ms: number) => void }} [system] for tests
 * @returns {T}
 */
export function withPatience(action, { platform = process.platform, pause = pauseFor } = {}) {
  for (let left = platform === "win32" ? 40 : 0; ; left -= 1) {
    try {
      return action();
    } catch (error) {
      if (left <= 0 || !["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].includes(error.code)) throw error;
      pause(250);
    }
  }
}

/** Renames a file or folder, with patience. */
export const renameWithPatience = (from, to, { rename = renameSync, ...system } = {}) => withPatience(() => rename(from, to), system);

/** Deletes a folder with everything in it, with patience. One that is not there is fine. */
export const removeFolder = (path, { remove = rmSync, ...system } = {}) => withPatience(() => remove(path, { recursive: true, force: true }), system);

/**
 * Keeps other package builds out of the folders this one writes to. Two at once, as a real one and a drill,
 * would pack each other's files, and every check of a single file would still pass.
 * @param {string[]} folders they are made when they are missing
 * @returns {() => void} gives the folders back
 * @throws {Error} when another build that still runs has one of them
 */
export function lockBuildFolders(folders) {
  const held = [];
  const release = () => { for (const lock of held.splice(0)) lock.release(); };
  for (const folder of folders) {
    mkdirSync(folder, { recursive: true });
    const place = join(folder, ".package-lock");
    // SECURITY: making a folder is one step, so only one of two builds gets it (CWE-362, CWE-367).
    const lock = tryLock(place, { job: "package build" });
    if (!lock.release) {
      release();
      throw new Error(`another package build (process ${lock.owner.pid}) uses ${folder}; wait until it has ended. If none runs, delete ${place}`);
    }
    held.push(lock);
  }
  return release;
}

/**
 * Compares a payload folder with its manifest.json: every listed file is there with the same size,
 * SHA-256 and mode, and nothing else is there (inventory risk 7).
 * @param {string} daemon the payload folder
 * @param {{ modes?: boolean }} [options] modes: compare file modes. Windows has none, so they are not
 *   compared there (docs/fork/features/windows-installer.md)
 * @returns {{ files: number, version: string, sourceCommit?: string, problems: string[] }}
 */
export function verifyPayload(daemon, { modes = process.platform !== "win32" } = {}) {
  const manifest = JSON.parse(readFileSync(join(daemon, "manifest.json"), "utf8"));
  const problems = [];
  for (const file of manifest.files) {
    const path = join(daemon, file.path);
    if (!existsSync(path)) {
      problems.push(`${file.path}: missing`);
      continue;
    }
    const stat = statSync(path);
    const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (stat.size !== file.bytes) problems.push(`${file.path}: ${stat.size} bytes, manifest says ${file.bytes}`);
    if (modes && stat.mode.toString(8) !== file.mode) problems.push(`${file.path}: mode ${stat.mode.toString(8)}, manifest says ${file.mode}`);
    if (sha256 !== file.sha256) problems.push(`${file.path}: sha256 differs`);
  }
  const listed = new Set([...manifest.files.map((f) => f.path), "manifest.json"]);
  const walk = (dir, base = "") => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name), `${base}${e.name}/`) : [`${base}${e.name}`]));
  for (const extra of walk(daemon).filter((path) => !listed.has(path))) problems.push(`${extra}: not in manifest.json`);
  return { files: manifest.files.length, version: manifest.version, sourceCommit: manifest.source_commit, problems };
}
