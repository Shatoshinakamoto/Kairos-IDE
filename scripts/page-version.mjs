// The version a page says it has, with the commit it was built from (KWB-05). The phone page and the web page
// are built by `pnpm run build` and by the installers; both must offer the source of exactly this version
// (AGPL-3.0 section 13), so their Vite settings ask here.
//
// Inputs: VITE_KAIROS_APP_VERSION when a packaging script set it, otherwise this checkout's Git history.
// Output: for example 0.1.0-dev.7+0123456789ab, with .dirty at the end when tracked files differ from that
// commit, or "" when Git cannot say. Nothing is written.
// SECURITY: the text goes into a script of the page, so the caller must quote it with JSON.stringify, and only
// the characters of a version pass (CWE-94, NIST SI-10). Git gets an argument list and no shell (CWE-78).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fullVersion, repoVersion } from "./version.mjs";

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/**
 * @param {{ repo?: string, env?: Record<string, string | undefined> }} [options] the checkout, and the environment
 * @returns {string} the version, or "" when it is not known
 */
export function pageVersion({ repo = fileURLToPath(new URL("..", import.meta.url)), env = process.env } = {}) {
  const given = env.VITE_KAIROS_APP_VERSION?.trim();
  if (given) {
    if (!VERSION.test(given)) throw new Error("page-version: VITE_KAIROS_APP_VERSION is not a version");
    return given;
  }
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    const version = fullVersion(repoVersion(repo).version, git("rev-parse", "HEAD"));
    // The same rule as the services' manifest (assemble-daemon-payload.mjs): changed tracked files count.
    return git("status", "--porcelain", "--untracked-files=no") === "" ? version : `${version}.dirty`;
  } catch {
    return ""; // An unpacked archive has no history. The page then says that its exact source is unknown.
  }
}
