// The version a page says it has, with the commit it was built from (KWB-05). The phone page and the web page
// are built by `pnpm run build` and by the installers; both must offer the source of exactly this version
// (AGPL-3.0 section 13), so their Vite settings ask here.
//
// Inputs: this checkout's Git history, and VITE_KAIROS_APP_VERSION when a packaging script set it.
// Output: for example 0.1.0-dev.7+0123456789ab, with .dirty at the end when the source differs from that
// commit, or "" when Git cannot say. Nothing is written.
// Trust boundary: the environment. A variable that stayed in a terminal could name another commit.
// SECURITY: the text goes into a script of the page, so the caller must quote it with JSON.stringify, and only
// the characters of a version pass (CWE-94, NIST SI-10). A commit is taken from outside only when it is the
// one that is checked out (CWE-345). Git gets an argument list and no shell (CWE-78).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fullVersion, repoVersion } from "./version.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
/** 1: the commit in a version. 2: set when the version already says that the source was changed, with or without a hash of the build. */
const BUILT_FROM = /\+([0-9a-f]{40}|[0-9a-f]{12})(\.dirty(?:\.[0-9a-f]{8})?)?$/;
/** The folders whose files a build reads. Notes and logs elsewhere in a checkout do not change a build. */
const SOURCE_FOLDERS = Object.freeze(["apps", "migrations", "packages", "patches", "scripts", "services"]);

/**
 * Which commit a checkout is at, and whether its source differs from it: a tracked file was changed, or a
 * source folder has a new file that is in no commit and is not ignored. Such a file is easily forgotten,
 * and then nobody can build the program from the commit alone.
 * @param {string} [repo] the checkout
 * @returns {{ commit: string, changed: boolean } | null} null when Git cannot say
 */
export function sourceState(repo = REPO) {
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    // SECURITY: an unpacked archive inside somebody else's repository must not get that repository's commit (CWE-345).
    if (git("rev-parse", "--show-prefix") !== "") return null;
    const changed = git("status", "--porcelain", "--untracked-files=no") !== "" || git("ls-files", "--others", "--exclude-standard", "--directory", "--no-empty-directory", "--", ...SOURCE_FOLDERS) !== "";
    return { commit: git("rev-parse", "HEAD"), changed };
  } catch {
    return null; // No Git, or no history: an unpacked archive.
  }
}

/**
 * @param {{ repo?: string, env?: Record<string, string | undefined> }} [options] the checkout, and the environment
 * @returns {string} the version, or "" when it is not known. The page then says that its exact source is unknown
 * @throws when VITE_KAIROS_APP_VERSION is not a version, or names a commit that is not checked out
 */
export function pageVersion({ repo = REPO, env = process.env } = {}) {
  const given = env.VITE_KAIROS_APP_VERSION?.trim();
  if (given && !VERSION.test(given)) throw new Error("page-version: VITE_KAIROS_APP_VERSION is not a version");
  const state = sourceState(repo);
  if (!given) return state === null ? "" : `${fullVersion(repoVersion(repo).version, state.commit)}${state.changed ? ".dirty" : ""}`;
  const named = BUILT_FROM.exec(given);
  if (named === null || state === null) return given;
  if (!state.commit.startsWith(named[1])) throw new Error("page-version: VITE_KAIROS_APP_VERSION names another commit than the one that is checked out; remove the variable, or check out that commit");
  return state.changed && named[2] === undefined ? `${given}.dirty` : given;
}
