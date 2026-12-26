// What the three package scripts share: package-mac.mjs, package-linux.mjs and package-windows.mjs
// (KWB-09). Importing this file does nothing, so it loads on every system. The helpers used to sit in
// package-mac.mjs, which stopped with an error on a PC without the HOME variable, as Windows is.
//
// Inputs: environment variables and folders, given by the caller. Outputs: paths, an environment, and
// the differences between a payload folder and its manifest.
// Trust boundary: verifyPayload reads a manifest that this build wrote, and the files next to it.
// SECURITY: every shipped file is compared with its SHA-256 (CWE-494, NIST SI-7).
// Dependencies: Node's own modules and scripts/ci-guard.mjs (the fork's cache folder on Windows).
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultCacheDir } from "../../../scripts/ci-guard.mjs";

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
