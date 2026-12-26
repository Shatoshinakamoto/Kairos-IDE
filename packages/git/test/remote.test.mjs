// M9 section 7.6 (KAI-088 lane C): remote Git against a local bare repository as `origin`, and the
// GitHub CLI against a fake `gh` on PATH. No test reaches a network or GitHub.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import {
  Gh,
  assertAgentBranch,
  deleteRemoteBranch,
  fetchRemote,
  findGh,
  githubRepoOf,
  parsePushPorcelain,
  pushBranch,
  redactSecrets,
  remoteHead,
  remoteUrl,
} from "@kairos/git";
import { GIT_PATH, IDENTITY, git, makeRepo, scratch, testGit } from "./helpers.mjs";
import { installFakeGh } from "./fake-gh.mjs";

/** A primary repository whose `origin` is a bare repository, with `main` pushed, and an agent branch with one commit. */
function withOrigin(s) {
  const repo = makeRepo(s.dir);
  const origin = join(s.dir, "origin.git");
  execFileSync(GIT_PATH, ["init", "-q", "--bare", "-b", "main", origin]);
  git(repo.primary, "remote", "add", "origin", origin);
  git(repo.primary, "push", "-q", "origin", "refs/heads/main:refs/heads/main");
  const branch = "kairos/kai-1-0e1b6a1e-2d4c-4c7e-9d0a-111111111111";
  git(repo.primary, "switch", "-q", "-c", branch);
  writeFileSync(join(repo.primary, "agent.txt"), "agent work\n");
  git(repo.primary, "add", "agent.txt");
  git(repo.primary, "commit", "-q", "-m", "agent work");
  const tip = git(repo.primary, "rev-parse", "HEAD");
  git(repo.primary, "switch", "-q", "main");
  return { ...repo, origin, branch, tip, r: { primary: repo.primary, commonDir: repo.commonDir, integrationRef: "refs/heads/main" } };
}

const originRef = (origin, ref) => {
  try {
    return execFileSync(GIT_PATH, ["--git-dir", origin, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

test("parsePushPorcelain reads Git 2.50.1's ref lines and skips To/Done", () => {
  const lines = parsePushPorcelain("To /tmp/o.git\n*\tHEAD:refs/heads/x\t[new branch]\nDone\n!\t(delete):refs/heads/y\t[rejected] (stale info)\n");
  assert.deepEqual(lines, [
    { flag: "*", from: "HEAD", to: "refs/heads/x", summary: "[new branch]" },
    { flag: "!", from: "(delete)", to: "refs/heads/y", summary: "[rejected] (stale info)" },
  ]);
});

test("assertAgentBranch refuses the integration ref, protected names, and non-agent branches before Git runs", () => {
  assert.doesNotThrow(() => assertAgentBranch("kairos/kai-1-a", "refs/heads/main"));
  for (const bad of ["main", "master", "release/1.0", "feature/x", "kairos/", "HEAD"]) {
    assert.throws(() => assertAgentBranch(bad, "refs/heads/main"), { code: "E_REF_PROTECTED" }, bad);
  }
  assert.throws(() => assertAgentBranch("kairos/integ", "refs/heads/kairos/integ"), { code: "E_REF_PROTECTED" });
  assert.throws(() => assertAgentBranch("-kairos/x", "refs/heads/main"), { code: "E_INVALID_ARGUMENT" });
});

test("pushBranch pushes the agent branch with upstream, is idempotent, and never forces", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const f = withOrigin(s);
  const runs = [];
  const g = testGit({ onRun: (args) => runs.push(args) });
  const first = await pushBranch(g, f.r, { branch: f.branch, remote: "origin" });
  assert.deepEqual(first, { remote: "origin", branch: f.branch, oid: f.tip, status: "new", upstream: `refs/remotes/origin/${f.branch}` });
  assert.equal(originRef(f.origin, `refs/heads/${f.branch}`), f.tip);
  assert.equal(git(f.primary, "config", "--get", `branch.${f.branch}.remote`), "origin", "--set-upstream recorded the upstream");
  const again = await pushBranch(g, f.r, { branch: f.branch, remote: "origin" });
  assert.equal(again.status, "up-to-date");
  const pushes = runs.filter((a) => a[0] === "push");
  for (const argv of pushes) {
    assert.ok(!argv.some((a) => a === "--force" || a === "-f" || a.startsWith("--force") || a.startsWith("+")), `no force in ${argv.join(" ")}`);
    assert.deepEqual(argv, ["push", "--porcelain", "--set-upstream", "origin", `refs/heads/${f.branch}:refs/heads/${f.branch}`]);
  }

  // Someone else moves the remote branch: the next push is a non-fast-forward and is refused, not forced.
  const other = join(s.dir, "other");
  execFileSync(GIT_PATH, ["clone", "-q", "-b", f.branch, f.origin, other]);
  writeFileSync(join(other, "theirs.txt"), "theirs\n");
  git(other, "add", "theirs.txt");
  git(other, "commit", "-q", "-m", "theirs");
  git(other, "push", "-q", "origin", f.branch);
  const theirs = git(other, "rev-parse", "HEAD");
  git(f.primary, "switch", "-q", f.branch);
  writeFileSync(join(f.primary, "mine.txt"), "mine\n");
  git(f.primary, "add", "mine.txt");
  git(f.primary, "commit", "-q", "-m", "mine");
  git(f.primary, "switch", "-q", "main");
  await assert.rejects(pushBranch(g, f.r, { branch: f.branch, remote: "origin" }), { code: "E_PUSH_REJECTED" });
  assert.equal(originRef(f.origin, `refs/heads/${f.branch}`), theirs, "the remote kept their commit");
});

test("pushBranch refuses main, a protected name, an unknown remote, and a missing branch, and pushes nothing", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const f = withOrigin(s);
  const runs = [];
  const g = testGit({ onRun: (args) => runs.push(args) });
  await assert.rejects(pushBranch(g, f.r, { branch: "main", remote: "origin" }), { code: "E_REF_PROTECTED" });
  await assert.rejects(pushBranch(g, f.r, { branch: "release/2", remote: "origin" }), { code: "E_REF_PROTECTED" });
  await assert.rejects(pushBranch(g, { ...f.r, integrationRef: `refs/heads/${f.branch}` }, { branch: f.branch, remote: "origin" }), { code: "E_REF_PROTECTED" });
  await assert.rejects(pushBranch(g, f.r, { branch: f.branch, remote: "upstream" }), { code: "E_INVALID_ARGUMENT" });
  await assert.rejects(pushBranch(g, f.r, { branch: f.branch, remote: "--mirror" }), { code: "E_INVALID_ARGUMENT" });
  await assert.rejects(pushBranch(g, f.r, { branch: "kairos/kai-1-none", remote: "origin" }), { code: "E_INVALID_ARGUMENT" });
  assert.equal(runs.filter((a) => a[0] === "push").length, 0, "every refusal is a preflight");
});

test("fetch prunes, skips tags, and reports created, updated, and pruned remote-tracking refs", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const f = withOrigin(s);
  const g = testGit();
  const other = join(s.dir, "other");
  execFileSync(GIT_PATH, ["clone", "-q", f.origin, other]);
  git(other, "switch", "-q", "-c", "topic");
  git(other, "commit", "-q", "--allow-empty", "-m", "topic");
  git(other, "push", "-q", "origin", "topic");
  git(other, "tag", "v1");
  git(other, "push", "-q", "origin", "v1");
  // refs/remotes/origin/main exists from the fixture's push. Git 2.48+ may also create the
  // symbolic refs/remotes/origin/HEAD (remote.<name>.followRemoteHEAD), so it is left out here.
  const noHead = (rows) => rows.map((r) => r.ref).filter((ref) => ref !== "refs/remotes/origin/HEAD").sort();
  const first = await fetchRemote(g, f.r, "origin");
  assert.deepEqual(noHead(first.created), ["refs/remotes/origin/topic"]);
  assert.equal(git(f.primary, "tag", "--list"), "", "--no-tags fetched no tag");

  git(other, "switch", "-q", "main");
  git(other, "commit", "-q", "--allow-empty", "-m", "main moves");
  git(other, "push", "-q", "origin", "main");
  git(other, "push", "-q", "origin", ":topic");
  const second = await fetchRemote(g, f.r, "origin");
  assert.deepEqual(noHead(second.updated), ["refs/remotes/origin/main"]);
  assert.deepEqual(noHead(second.pruned), ["refs/remotes/origin/topic"]);
  assert.equal(git(f.primary, "rev-parse", "refs/heads/main"), f.head, "fetch never moves a local branch");
  await assert.rejects(fetchRemote(g, f.r, "nope"), { code: "E_INVALID_ARGUMENT" });
});

test("deleteRemoteBranch: off by default, refuses an unintegrated head, deletes an integrated one, and is idempotent", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const f = withOrigin(s);
  const g = testGit();
  await pushBranch(g, f.r, { branch: f.branch, remote: "origin" });
  const opts = { remote: "origin", branch: f.branch, expectedOid: f.tip };
  await assert.rejects(deleteRemoteBranch(g, f.r, { ...opts, optedIn: false }), { code: "E_REMOTE_DELETE_OFF" });
  await assert.rejects(deleteRemoteBranch(g, f.r, { ...opts, optedIn: true }), { code: "E_NOT_INTEGRATED" });
  assert.equal(originRef(f.origin, `refs/heads/${f.branch}`), f.tip, "nothing deleted while unintegrated");
  await assert.rejects(deleteRemoteBranch(g, f.r, { ...opts, branch: "main", optedIn: true }), { code: "E_REF_PROTECTED" });

  git(f.primary, "merge", "-q", "--ff-only", f.branch);
  const deleted = await deleteRemoteBranch(g, f.r, { ...opts, optedIn: true });
  assert.deepEqual(deleted, { remote: "origin", branch: f.branch, deleted: true, expected_oid: f.tip });
  assert.equal(originRef(f.origin, `refs/heads/${f.branch}`), null);
  assert.equal(await remoteHead(g, f.r, "origin", f.branch), null);
  const again = await deleteRemoteBranch(g, f.r, { ...opts, optedIn: true });
  assert.equal(again.deleted, false, "an absent remote branch is a no-op");
  // The injected integration check (outline 5.1's isIntegrated) is the one used when given.
  await assert.rejects(deleteRemoteBranch(g, f.r, { ...opts, optedIn: true, isIntegrated: async () => false }), { code: "E_NOT_INTEGRATED" });
});

test("deleteRemoteBranch: a remote that moved is a lease mismatch, both at preflight and in the race after it", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const f = withOrigin(s);
  await pushBranch(testGit(), f.r, { branch: f.branch, remote: "origin" });
  git(f.primary, "merge", "-q", "--ff-only", f.branch);
  const other = join(s.dir, "other");
  execFileSync(GIT_PATH, ["clone", "-q", "-b", f.branch, f.origin, other]);
  const advance = (name) => {
    writeFileSync(join(other, name), `${name}\n`);
    execFileSync(GIT_PATH, ["add", name], { cwd: other, env: { ...process.env, ...IDENTITY } });
    execFileSync(GIT_PATH, ["commit", "-q", "-m", name], { cwd: other, env: { ...process.env, ...IDENTITY } });
    execFileSync(GIT_PATH, ["push", "-q", "origin", f.branch], { cwd: other });
    return execFileSync(GIT_PATH, ["rev-parse", "HEAD"], { cwd: other, encoding: "utf8" }).trim();
  };

  // Preflight: ls-remote already shows another commit.
  const moved = advance("one.txt");
  await assert.rejects(deleteRemoteBranch(testGit(), f.r, { remote: "origin", branch: f.branch, expectedOid: f.tip, optedIn: true }), (e) => e.code === "E_LEASE_MISMATCH" && e.details.observed_oid === moved);
  assert.equal(originRef(f.origin, `refs/heads/${f.branch}`), moved);

  // The race: the remote moves after the preflight read and before the push. Git's lease refuses it.
  git(f.primary, "fetch", "-q", "origin");
  git(f.primary, "merge", "-q", "--ff-only", `refs/remotes/origin/${f.branch}`);
  let raced = null;
  const g = testGit({ onRun: (args) => { if (args[0] === "push" && raced === null) raced = advance("two.txt"); } });
  await assert.rejects(deleteRemoteBranch(g, f.r, { remote: "origin", branch: f.branch, expectedOid: moved, optedIn: true }), (e) => e.code === "E_LEASE_MISMATCH" && e.details.observed_oid === raced);
  assert.equal(originRef(f.origin, `refs/heads/${f.branch}`), raced, "the lease kept the newer commit");
});

test("remoteUrl redacts credentials; githubRepoOf reads GitHub URL forms only", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const f = withOrigin(s);
  git(f.primary, "remote", "add", "secret", "https://user:hunter2@github.com/acme/widgets.git");
  const url = await remoteUrl(testGit(), f.r, "secret");
  assert.ok(!url.includes("hunter2"), url);
  assert.equal(githubRepoOf(url), "acme/widgets");
  assert.equal(githubRepoOf("git@github.com:acme/widgets.git"), "acme/widgets");
  assert.equal(githubRepoOf("ssh://git@github.com/acme/widgets"), "acme/widgets");
  assert.equal(githubRepoOf("/tmp/origin.git"), null);
  assert.equal(githubRepoOf("https://gitlab.com/acme/widgets.git"), null);
  assert.equal(redactSecrets("token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 and github_pat_11ABCDEFG0123456789_abcdefghijklmnop"), "token [redacted] and [redacted]");
});

test("gh: missing, logged out, then create and view a pull request through a fake gh on PATH", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const f = withOrigin(s);
  const fake = installFakeGh(s.dir, { auth: false, prs: [] });
  const bare = { PATH: ["/usr/bin", "/bin"].join(delimiter), HOME: s.dir };
  assert.equal(findGh(bare), null);
  assert.throws(() => Gh.detect(bare), { code: "E_GH_MISSING" });
  assert.throws(() => Gh.detect(bare, join(s.dir, "no-gh")), { code: "E_GH_MISSING" });
  const env = { PATH: [fake.bin, "/usr/bin", "/bin"].join(delimiter), HOME: s.dir, ...fake.env };
  assert.equal(findGh(env), fake.gh);
  const gh = Gh.detect(env);
  await assert.rejects(gh.requireAuth(f.primary), { code: "E_GH_AUTH" });

  fake.set({ auth: true, prs: [] });
  await gh.requireAuth(f.primary);
  assert.equal(await gh.prView(f.primary, { head: f.branch }), null);
  const created = await gh.prCreate(f.primary, { base: "main", head: f.branch, title: "-KAI-1: a title that starts with a dash", body: "What, why, how.\n" });
  assert.deepEqual(created, { number: 1, url: "https://github.invalid/fixture/repo/pull/1", state: "OPEN", merged: false, draft: false, head: f.branch, base: "main", title: "-KAI-1: a title that starts with a dash" });
  const state = JSON.parse(readFileSync(fake.state, "utf8"));
  assert.equal(state.prs[0].body, "What, why, how.\n", "the body rode on stdin");

  state.prs[0].state = "MERGED";
  state.prs[0].mergedAt = "2026-11-26T00:00:00Z";
  fake.set(state);
  const merged = await gh.prView(f.primary, { head: f.branch });
  assert.equal(merged.state, "MERGED");
  assert.equal(merged.merged, true);

  const log = readFileSync(fake.log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  for (const entry of log) {
    assert.ok(!entry.args.some((a) => /token/i.test(a)), `no token flag: ${entry.args.join(" ")}`);
    assert.equal(entry.env.GH_PROMPT_DISABLED, "1");
  }
});

test("gh: a failure's stderr is redacted, so a token in gh's message never reaches the error", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const f = withOrigin(s);
  const fake = installFakeGh(s.dir, { auth: true, prs: [], failCreate: true });
  const gh = Gh.detect({ PATH: [fake.bin, "/usr/bin", "/bin"].join(delimiter), HOME: s.dir, ...fake.env });
  await assert.rejects(gh.prCreate(f.primary, { base: "main", head: f.branch, title: "t", body: "b" }), (e) => {
    assert.equal(e.code, "E_GH_FAILED");
    assert.ok(!JSON.stringify(e.details).includes("ghp_"), JSON.stringify(e.details));
    assert.ok(!e.message.includes("ghp_"));
    return true;
  });
});

test("gh: a stopped clone ends what gh started too, so nothing writes into the folder afterwards", async (t) => {
  const s = scratch();
  const go = join(s.dir, "go"), path = join(s.dir, "clone"), writing = join(path, "writing");
  t.after(() => {
    writeFileSync(go, ""); // Ends the writer should the stop have missed it.
    s.cleanup();
  });
  const fake = installFakeGh(s.dir, { auth: true, prs: [], cloneWaits: go });
  const gh = Gh.detect({ PATH: [fake.bin, "/usr/bin", "/bin"].join(delimiter), HOME: s.dir, ...fake.env });
  const stop = new AbortController();
  const clone = assert.rejects(gh.repoClone(s.dir, "acme/widgets", path, { signal: stop.signal }), (e) => e.code === "E_GH_FAILED" && e.details.error_class === "aborted");
  for (let i = 0; i < 400 && !existsSync(writing); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(existsSync(writing), "the program below gh writes");
  stop.abort();
  await clone;
  const last = readFileSync(writing, "utf8");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(readFileSync(writing, "utf8"), last, "it stopped with gh");
});
