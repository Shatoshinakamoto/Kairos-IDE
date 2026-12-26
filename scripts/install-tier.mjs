#!/usr/bin/env node
// KAI-195: the one place that decides how a change installs on a Mac (install scripts, the batched
// drain, kairosd's install.status and the ci:quick trailer guard all ask this file):
//   drain        replace the PTY host: pause every agent, stop kairosd and kairos-pty, install-cli.
//                kairos-pty and its Rust inputs, and migrations (an older kairosd refuses a newer
//                schema, so a coordinator-only activation cannot roll back; KAI-156).
//   coordinator  restart kairosd only (stable-plist activation); agents keep running.
//   frontend     swap Kairos.app (and the iPhone app); agents keep running.
//   none         docs, tests, benchmarks, conformance, CI scripts.
// A commit trailer `Install-Tier: <tier>` may raise a commit's tier, never lower it. ci:quick
// requires `Install-Tier: drain` on every commit whose files need a drain, so the marker is visible
// in `git log` and checked rather than remembered.
// Usage:
//   node scripts/install-tier.mjs classify <from> <to> [--repo <dir>] [--json]
//   node scripts/install-tier.mjs pending [--repo <dir>] [--support <dir>] [--target <ref>] [--fetch] [--json]
//   node scripts/install-tier.mjs guard [--base <ref>] [--repo <dir>]
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDENTITY, SERVICE_LABELS } from "./fork-identity.mjs";

export const TIERS = ["none", "frontend", "coordinator", "drain"];
export const TRAILER = "Install-Tier";
const rank = (tier) => TIERS.indexOf(tier);
export const maxTier = (...tiers) => tiers.reduce((a, b) => (rank(b) > rank(a) ? b : a), "none");

const DRAIN_FILES = new Set(["Cargo.toml", "Cargo.lock", "rust-toolchain.toml"]);
const COORDINATOR_FILES = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json",
  "scripts/install-cli.mjs", "scripts/cli-runtime.mjs", "scripts/service-units.mjs", "scripts/kairos-services.mjs"]);
const COORDINATOR_DIRS = ["services/", "packages/", "apps/cli/", "apps/remote-web/", "patches/"];
// Inside a shipped directory these never reach an installed build.
const UNSHIPPED = /(^|\/)(test|tests|checks|fixtures|__tests__)\/|\.test\.[cm]?[jt]sx?$|\.md$/;

/** The tier one repository path needs. */
export function tierOfPath(path) {
  if (UNSHIPPED.test(path)) return "none";
  if (DRAIN_FILES.has(path) || path.startsWith("migrations/") || path.startsWith("services/kairos-pty/")) return "drain";
  if (COORDINATOR_FILES.has(path) || COORDINATOR_DIRS.some((dir) => path.startsWith(dir))) return "coordinator";
  if (path.startsWith("apps/desktop/")) return "frontend";
  return "none";
}

/** Parses `Install-Tier:` values; an unknown value is an error, so a typo cannot pass the guard. */
export function trailerTier(values) {
  let tier = null;
  for (const raw of values) {
    const value = raw.trim().toLowerCase();
    if (value === "") continue;
    if (!TIERS.includes(value)) throw new Error(`${TRAILER}: "${raw.trim()}" is not one of ${TIERS.join(", ")}`);
    tier = tier === null ? value : maxTier(tier, value);
  }
  return tier;
}

/** One commit's tier: its files' highest tier, raised (never lowered) by its trailer. */
export function classifyCommit({ files, trailers = [] }) {
  const byPath = files.map((path) => ({ path, tier: tierOfPath(path) }));
  const computed = maxTier(...byPath.map((f) => f.tier));
  const declared = trailerTier(trailers);
  return {
    computed,
    declared,
    tier: declared === null ? computed : maxTier(computed, declared),
    reasons: byPath.filter((f) => f.tier === computed && computed !== "none").map((f) => f.path),
  };
}

/** The ci:quick rule: a drain commit must say so, and no trailer may claim less than its files need. */
export function guardCommit(commit) {
  const c = classifyCommit(commit);
  if (c.declared !== null && rank(c.declared) < rank(c.computed)) {
    return `${commit.sha.slice(0, 8)} declares ${TRAILER}: ${c.declared} but its files need ${c.computed} (${c.reasons.slice(0, 3).join(", ")})`;
  }
  if (c.computed === "drain" && c.declared !== "drain") {
    return `${commit.sha.slice(0, 8)} "${commit.subject}" changes ${c.reasons.slice(0, 3).join(", ")}, which install with a drain: add the trailer "${TRAILER}: drain" (git commit --amend --trailer "${TRAILER}: drain")`;
  }
  return null;
}

const TASK_KEY = /\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/g;
export const tasksOf = (text) => [...new Set(text.match(TASK_KEY) ?? [])];

const git = (repo, args, options = {}) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 60_000, ...options });
const RS = "\x1e", US = "\x1f";

/** Non-merge commits in from..to, oldest first, each with its files and Install-Tier trailers. */
export function readCommits(repo, from, to) {
  const out = git(repo, ["log", "--no-merges", "--reverse", "--name-only", "--no-renames",
    `--format=${RS}%H${US}%s${US}%(trailers:key=${TRAILER},valueonly,separator=%x1d)${US}`, `${from}..${to}`]);
  return out.split(RS).slice(1).map((chunk) => {
    const [sha, subject, trailers, rest] = chunk.split(US);
    return { sha, subject, trailers: trailers.split("\x1d").filter((t) => t.trim() !== ""), files: rest.split("\n").map((l) => l.trim()).filter(Boolean) };
  });
}

/**
 * Roots in from..to when the history was rewritten (KAI-249): `from` is no ancestor of `to`, and git
 * lists every file of a parentless commit as changed. Such a root counts only for what differs from
 * `from`; the commits after it count as usual.
 */
function rewrittenRoots(repo, from, to) {
  try { git(repo, ["merge-base", "--is-ancestor", from, to], { stdio: "ignore" }); return new Map(); } catch (error) { if (error.status !== 1) throw error; }
  const roots = git(repo, ["rev-list", "--max-parents=0", `${from}..${to}`]).split("\n").filter(Boolean);
  return new Map(roots.map((root) => [root, git(repo, ["diff", "--name-only", "--no-renames", from, root]).split("\n").filter(Boolean)]));
}

/** What installing `to` over `from` needs: the overall tier (from the whole diff, so a merge's own changes count) and the commits that force it. */
export function classifyRange(repo, from, to) {
  const files = git(repo, ["diff", "--name-only", "--no-renames", from, to]).split("\n").filter(Boolean);
  const overall = classifyCommit({ files });
  const roots = rewrittenRoots(repo, from, to);
  const commits = readCommits(repo, from, to)
    .map((commit) => ({ ...commit, files: roots.get(commit.sha) ?? commit.files }))
    .map((commit) => ({ ...commit, ...classifyCommit(commit), tasks: tasksOf(commit.subject) }));
  const tier = maxTier(overall.tier, ...commits.map((c) => c.tier));
  return {
    from, to, tier,
    count: commits.length,
    reasons: overall.reasons,
    commits: commits.filter((c) => c.tier === tier && tier !== "none").map(({ sha, subject, tier: t, declared, reasons, tasks }) => ({ sha, subject, tier: t, declared, reasons, tasks })),
    all: commits.map(({ sha, subject, tier: t, tasks }) => ({ sha, subject, tier: t, tasks })),
  };
}

const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

/**
 * The last drain: the newest install-cli receipt that reached "installed" (install-cli is the only
 * route that replaces kairos-pty; a coordinator-only activation writes none).
 */
export function lastDrain(support) {
  let best = null;
  let names = [];
  try { names = readdirSync(support); } catch { return null; }
  for (const name of names) {
    const match = /^cli-install-([0-9a-f]{40})-(\d+)\.json$/.exec(name);
    if (!match) continue;
    const receipt = readJson(join(support, name));
    if (receipt?.status !== "installed") continue;
    const at = Number(match[2]);
    if (best === null || at > best.at) best = { commit: match[1], at, finished: receipt.finished ?? null, repository: receipt.source?.repository ?? null, receipt: join(support, name) };
  }
  return best;
}

/** The coordinator's runtime commit, read from the kairosd LaunchAgent's runtime manifest. */
export function runningCoordinator(home = homedir()) {
  try {
    const plist = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(home, `Library/LaunchAgents/${SERVICE_LABELS.coordinator}.plist`)], { encoding: "utf8", timeout: 10_000 });
    const main = (JSON.parse(plist).ProgramArguments ?? []).find((arg) => /\/kairosd\/main\.js$/.test(arg));
    if (!main) return null;
    return readJson(join(main, "..", "..", "manifest.json"))?.source_commit ?? null;
  } catch { return null; }
}

/**
 * What is owed on this Mac: the drain tier from the last drain to the target, and the coordinator
 * tier from the running coordinator. Stateless: recomputed from git and the receipts every time.
 */
export function pending({ repo, support, target = "refs/remotes/origin/main", fetch = false, coordinator = runningCoordinator() }) {
  if (fetch) git(repo, ["fetch", "-q", "origin"], { timeout: 120_000 });
  const to = git(repo, ["rev-parse", "--verify", `${target}^{commit}`]).trim();
  const drain = lastDrain(support);
  const known = (sha) => sha !== null && sha !== undefined && (() => { try { git(repo, ["cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" }); return true; } catch { return false; } })();
  const range = (from) => (known(from) ? classifyRange(repo, from, to) : null);
  const full = drain === null ? null : range(drain.commit);
  const drainRange = full === null ? null : (({ all: _all, ...rest }) => rest)(full);
  return {
    repository: resolve(repo),
    target: to,
    checked_at: new Date().toISOString(),
    last_drain: drain === null ? null : { commit: drain.commit, finished: drain.finished, receipt: drain.receipt },
    coordinator: coordinator ?? null,
    drain_owed: drainRange !== null && drainRange.tier === "drain",
    drain: drainRange === null ? null : { ...drainRange, commits: drainRange.tier === "drain" ? drainRange.commits : [] },
    coordinator_range: coordinator ? (() => { const r = range(coordinator); return r === null ? null : { from: r.from, tier: r.tier, count: r.count }; })() : null,
  };
}

export function guard(repo, base) {
  const mergeBase = git(repo, ["merge-base", base, "HEAD"]).trim();
  const problems = [];
  for (const commit of readCommits(repo, mergeBase, "HEAD")) {
    let problem;
    try { problem = guardCommit(commit); } catch (error) { problem = `${commit.sha.slice(0, 8)}: ${error.message}`; }
    if (problem !== null) problems.push(problem);
  }
  const dirty = git(repo, ["status", "--porcelain", "--no-renames"]).split("\n").filter(Boolean).map((line) => line.slice(3));
  const uncommitted = dirty.filter((path) => tierOfPath(path) === "drain");
  return { base: mergeBase, problems, uncommittedDrain: uncommitted };
}

function parseFlags(argv) {
  const flags = { json: false, fetch: false, repo: fileURLToPath(new URL("..", import.meta.url)), support: join(homedir(), "Library", "Application Support", IDENTITY.supportFolder), target: "refs/remotes/origin/main", base: "origin/main", positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--json") flags.json = true;
    else if (flag === "--fetch") flags.fetch = true;
    else if (["--repo", "--support", "--target", "--base"].includes(flag)) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${flag} needs a value`);
      flags[flag.slice(2)] = value;
    } else if (flag.startsWith("--")) throw new Error(`unknown option ${flag}`);
    else flags.positional.push(flag);
  }
  return flags;
}

const describe = (c) => `  ${c.sha.slice(0, 8)} ${c.subject}${c.declared ? "" : " (no trailer)"}\n      ${c.reasons.slice(0, 4).join(", ")}`;

export function main(argv = process.argv.slice(2), out = process.stdout) {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);
  if (command === "classify") {
    const [from, to = "HEAD"] = flags.positional;
    if (!from) throw new Error("usage: install-tier classify <from> [<to>]");
    const result = classifyRange(flags.repo, from, to);
    out.write(flags.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.tier} (${result.count} commits ${from.slice(0, 8)}..${to.slice(0, 8)})\n${result.commits.map(describe).join("\n")}\n`);
    return 0;
  }
  if (command === "pending") {
    const result = pending({ repo: flags.repo, support: flags.support, target: flags.target, fetch: flags.fetch });
    if (flags.json) out.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (result.drain === null) out.write(`No drain receipt found in ${flags.support}; cannot tell what the last drain installed.\n`);
    else out.write(result.drain_owed
      ? `Drain owed: ${result.drain.commits.length} commit(s) since the last drain ${result.last_drain.commit.slice(0, 8)} need it (target ${result.target.slice(0, 8)}):\n${result.drain.commits.map(describe).join("\n")}\n`
      : `No drain owed: ${result.drain.count} commit(s) since the last drain ${result.last_drain.commit.slice(0, 8)}, highest tier ${result.drain.tier}.\n`);
    return 0;
  }
  if (command === "guard") {
    const result = guard(flags.repo, flags.base);
    for (const path of result.uncommittedDrain) out.write(`install-tier: note: uncommitted ${path} installs with a drain; commit it with the trailer "${TRAILER}: drain"\n`);
    if (result.problems.length === 0) { out.write(`install-tier: guard ok (commits since ${result.base.slice(0, 8)})\n`); return 0; }
    for (const problem of result.problems) out.write(`install-tier: ${problem}\n`);
    return 1;
  }
  throw new Error("usage: install-tier classify <from> [<to>] | pending | guard [--base <ref>]");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = main(); } catch (error) { process.stderr.write(`install-tier: ${error.message}\n`); process.exitCode = 2; }
}
