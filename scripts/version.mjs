// The one version of this fork, read from the Git tags (KAI-290). A tag fork-vX.Y.Z or fork-vX.Y.Z-rc.N
// is the only place a version is set; every manifest in the repository says 0.0.0, which means "not set
// here". The original's own tags (vX.Y.Z) are ignored: they number another program (KWB-06).
//
//   the commit is tagged fork-v0.2.0                0.2.0
//   5 commits after fork-v0.2.0                     0.2.1-dev.5
//   5 commits after fork-v0.2.0-rc.1                0.2.0-rc.1.dev.5
//   no fork tag yet, 7 commits after the original   0.1.0-dev.7
//   a clone that is too shallow, or no Git          0.0.0, with a note that says why
//
// In SemVer order each of these is above the tag before it and below the next one. A shallow clone can
// count only when the whole way back to the tag, or to the original's last commit, is there; otherwise a
// number made up there could sort above a real release.
//
// Every build for a person needs a higher number than the one before it, because the installer and the
// clean-up of old copies compare them. So the fork's branches are merged, never squashed.
//
// Usage: node scripts/version.mjs [--full]     --full adds the commit: 0.2.1-dev.5+0123456789ab
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDENTITY } from "./fork-identity.mjs";

/** What the manifests say, and what a build reports when Git cannot tell. */
export const UNSET_VERSION = "0.0.0";
/** The fork's first release. Builds before its tag count towards it. */
export const FIRST_VERSION = "0.1.0";

const TAG = new RegExp(`^${IDENTITY.tagPrefix}(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-rc\\.(0|[1-9]\\d*))?$`);

/** A release tag as numbers, with the bare version it names, or null for any other tag. A release sorts above its release candidates. */
export function parseTag(tag) {
  const match = TAG.exec(tag);
  if (!match) return null;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  return { tag, version: tag.slice(IDENTITY.tagPrefix.length), order: [major, minor, patch, match[4] === undefined ? Infinity : Number(match[4])] };
}

const compare = (a, b) => a.order.map((part, i) => Math.sign(part - b.order[i]) || 0).find((sign) => sign !== 0) ?? 0;
const highest = (names) => names.map(parseTag).filter(Boolean).sort(compare).at(-1) ?? null;

/** The version `count` commits after `tag` (no tag: since the original's last commit). */
export function versionAfter(tag, count) {
  if (tag === null) return `${FIRST_VERSION}-dev.${count}`;
  const [major, minor, patch, candidate] = tag.order;
  if (count === 0) return tag.version;
  return candidate === Infinity ? `${major}.${minor}.${patch + 1}-dev.${count}` : `${tag.version}.dev.${count}`;
}

/** The version with its commit, as SemVer build metadata: it names the exact source. */
export const fullVersion = (version, commit) => `${version}+${commit.slice(0, 12)}`;

/** Whether `commit` has `ancestor` in its history. False too when this clone does not hold it. */
function contains(git, ancestor, commit) {
  try { git("merge-base", "--is-ancestor", ancestor, commit); return true; } catch { return false; }
}

/** Whether a shallow clone's edge lies inside `range`. Then commits are missing there and a count would be too low. */
function cutOff(repo, git, range) {
  const edge = new Set(readFileSync(resolve(repo, git("rev-parse", "--git-path", "shallow")), "utf8").split("\n").filter(Boolean));
  return git("rev-list", ...range).split("\n").some((commit) => edge.has(commit));
}

/** The version of `commit` in `repo`. `note` says why when it is not known. `base`: the original's last commit in this history. */
export function repoVersion(repo, commit = "HEAD", { base = IDENTITY.upstreamCommit } = {}) {
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const tags = (...args) => highest(git("tag", "--list", `${IDENTITY.tagPrefix}*`, ...args).split("\n"));
  try {
    const exact = tags("--points-at", commit);
    if (exact) return { version: versionAfter(exact, 0), note: null };
    const last = tags("--merged", commit);
    const from = last?.tag ?? (contains(git, base, commit) ? base : null);
    const range = from ? [`${from}..${commit}`] : [commit];
    if (git("rev-parse", "--is-shallow-repository") === "true" && (from === null || cutOff(repo, git, range))) {
      return { version: UNSET_VERSION, note: "this is a shallow clone, so its place after the last release is not known; run: git fetch --unshallow --tags" };
    }
    return { version: versionAfter(last, Number(git("rev-list", "--count", ...range))), note: null };
  } catch {
    return { version: UNSET_VERSION, note: "Git cannot read this source's history" };
  }
}

// The real path, so that a start through a linked folder also prints the version.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const { version, note } = repoVersion(repo);
  if (note) console.error(`version: ${version}, because ${note}`);
  const full = process.argv.includes("--full");
  console.log(full ? fullVersion(version, execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()) : version);
}
