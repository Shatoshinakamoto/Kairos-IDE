// `file.repo_status` (KAI-241, Review's project view): a project's primary checkout and its main
// branch against origin, on real temp repositories with a local bare origin.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Git, gitChildEnvironment } from "@kairos/git";
import { uuidv7 } from "@kairos/storage";
import { cliDiffGit, parseCommits, REPO_COMMITS_MAX } from "../dist/files-api/index.js";
import { findProgram, IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { code, filesFixture } from "./files-helpers.mjs";

const T = { timeout: 120_000 };
const GIT = process.env["KAIROS_GIT"] ?? (IS_WINDOWS ? findProgram("git") : "/usr/bin/git");
const ENV = { ...gitChildEnvironment(process.env, {}, null), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (cwd, ...args) => execFileSync(GIT, args, { cwd, env: ENV, encoding: "utf8" }).trim();

/** The fixture's repository on main, pushed to a bare origin, and a second clone that pushes more. */
async function fixture(t, { remote = true } = {}) {
  const runs = [];
  const runner = new Git({ gitPath: GIT, env: ENV, onRun: (args) => runs.push([...args]) });
  const f = await filesFixture(t, { serviceOptions: { git: cliDiffGit(runner), repoGit: runner } });
  git(f.repo, "init", "-q", "-b", "main");
  writeFileSync(join(f.repo, "README.md"), "one\n");
  git(f.repo, "add", "-A");
  git(f.repo, "commit", "-q", "-m", "base");
  const origin = join(f.base, "origin.git");
  const other = join(f.base, "other");
  if (remote) {
    git(f.base, "init", "-q", "--bare", "-b", "main", origin);
    git(f.repo, "remote", "add", "origin", origin);
    git(f.repo, "push", "-q", "origin", "main");
    git(f.base, "clone", "-q", origin, other);
  }
  const pushElsewhere = (subject) => {
    writeFileSync(join(other, `${subject}.txt`), subject);
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", subject);
    git(other, "push", "-q", "origin", "main");
  };
  const status = (extra = {}) => f.call("file.repo_status", { project_id: f.ids.project, ...extra });
  return { ...f, runs, origin, pushElsewhere, status };
}

test("an up-to-date main says so, with its recent commits and a clean checkout", T, async (t) => {
  const f = await fixture(t);
  const s = await f.status();
  assert.equal(s.path, f.repo);
  assert.deepEqual([s.main_branch, s.checked_out, s.upstream], ["main", "main", "origin/main"]);
  assert.deepEqual([s.ahead, s.behind, s.fetch_error], [0, 0, null]);
  assert.equal(s.main_oid, git(f.repo, "rev-parse", "HEAD"));
  assert.equal(s.head_oid, s.main_oid);
  assert.deepEqual(s.recent.map((c) => [c.subject, c.author]), [["base", "Dev"]]);
  assert.deepEqual([s.incoming, s.outgoing, s.files], [[], [], []]);
});

test("a commit pushed elsewhere shows only after a fetch, and the fetch moves no local branch or file", T, async (t) => {
  const f = await fixture(t);
  f.pushElsewhere("teammate change");
  const before = { head: git(f.repo, "rev-parse", "main"), index: readFileSync(join(f.repo, ".git", "index")) };
  const stale = await f.status();
  assert.equal(stale.behind, 0, "without fetch it compares with the last fetched origin");
  assert.equal(stale.fetched_at_ms, null, "this checkout never fetched");
  assert.ok(!f.runs.some((args) => args[0] === "fetch"), "a plain read never fetches");

  const s = await f.status({ fetch: true });
  assert.deepEqual([s.ahead, s.behind, s.fetch_error], [0, 1, null]);
  assert.deepEqual(s.incoming.map((c) => c.subject), ["teammate change"]);
  assert.ok(s.fetched_at_ms > 0);
  assert.equal(git(f.repo, "rev-parse", "main"), before.head);
  assert.deepEqual(readFileSync(join(f.repo, ".git", "index")), before.index);
  assert.equal(git(f.repo, "status", "--porcelain"), "");
});

test("unpushed commits and uncommitted files both show; another checked-out branch is named while main is still compared", T, async (t) => {
  const f = await fixture(t);
  f.pushElsewhere("theirs");
  writeFileSync(join(f.repo, "README.md"), "one\ntwo\n");
  git(f.repo, "commit", "-q", "-am", "mine");
  writeFileSync(join(f.repo, "new.md"), "draft\n");
  const s = await f.status({ fetch: true });
  assert.deepEqual([s.ahead, s.behind], [1, 1]);
  assert.deepEqual(s.outgoing.map((c) => c.subject), ["mine"]);
  assert.deepEqual(s.files.map((e) => [e.path, e.status, e.additions]), [["new.md", "added", 1]]);

  git(f.repo, "checkout", "-q", "-b", "feature");
  git(f.repo, "commit", "-q", "--allow-empty", "-m", "on the feature branch");
  const branched = await f.status();
  assert.equal(branched.checked_out, "feature");
  assert.notEqual(branched.head_oid, branched.main_oid);
  assert.deepEqual([branched.ahead, branched.behind], [1, 1], "main is compared, not the checked-out branch");
  git(f.repo, "checkout", "-q", "--detach");
  assert.equal((await f.status()).checked_out, null);
});

test("a failed fetch and a repository without origin still answer, saying so", T, async (t) => {
  const f = await fixture(t);
  renameSync(f.origin, `${f.origin}.gone`);
  const offline = await f.status({ fetch: true });
  assert.match(offline.fetch_error, /fetch/);
  assert.deepEqual([offline.ahead, offline.behind, offline.upstream], [0, 0, "origin/main"], "compared with the last fetch");

  const local = await fixture(t, { remote: false });
  const s = await local.status({ fetch: true });
  assert.match(s.fetch_error, /no remote named origin/);
  assert.deepEqual([s.upstream, s.ahead, s.behind], [null, null, null]);
  assert.deepEqual(s.recent.map((c) => c.subject), ["base"]);
});

test("the repository's own integration ref names the main branch", T, async (t) => {
  const f = await fixture(t);
  git(f.repo, "branch", "trunk");
  await f.store.sql("UPDATE repositories SET integration_ref = 'refs/heads/trunk' WHERE id = ?", f.ids.repository);
  const s = await f.status();
  assert.deepEqual([s.main_branch, s.checked_out, s.upstream], ["trunk", "main", null]);
});

test("refusals: no such project, no repository, not a Git checkout", T, async (t) => {
  const f = await filesFixture(t, { serviceOptions: (() => { const g = new Git({ gitPath: GIT, env: ENV }); return { git: cliDiffGit(g), repoGit: g }; })() });
  await assert.rejects(f.call("file.repo_status", { project_id: uuidv7() }), code("E_NOT_FOUND"));
  await assert.rejects(f.call("file.repo_status", { project_id: f.ids.otherProject }), code("E_NOT_FOUND", (e) => { assert.equal(e.details.reason, "no_repository"); return true; }));
  await assert.rejects(f.call("file.repo_status", { project_id: f.ids.project }), code("E_REPO_UNSUPPORTED"));
});

test("many incoming commits keep their true count and list the newest", T, async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < REPO_COMMITS_MAX + 2; i += 1) f.pushElsewhere(`c${i}`);
  const s = await f.status({ fetch: true });
  assert.equal(s.behind, REPO_COMMITS_MAX + 2);
  assert.equal(s.incoming.length, REPO_COMMITS_MAX);
  assert.equal(s.incoming[0].subject, `c${REPO_COMMITS_MAX + 1}`);
});

test("parseCommits cuts long subjects, drops control characters, and skips what is not a commit", () => {
  const oid = "a".repeat(40);
  const [c] = parseCommits(`${oid}\x1f1700000000\x1fA\tB\x1f${"x".repeat(300)}\0\0garbage\0`);
  assert.deepEqual([c.oid, c.author, c.committed_at_ms, c.subject.length], [oid, "A B", 1_700_000_000_000, 200]);
  assert.equal(parseCommits("").length, 0);
});
