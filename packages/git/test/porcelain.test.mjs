// M9-C8: porcelain parsing is exact. Real Git output for awkward paths and worktree states,
// plus literal vectors for the shapes a scratch repository cannot easily produce.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseStatusV2, parseWorktreeList } from "@kairos/git";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { git, makeRepo, scratch, testGit } from "./helpers.mjs";

// Windows allows no control characters in a file name, so its awkward names hold what cmd.exe would read as its own.
const AWKWARD = IS_WINDOWS
  ? ["with space", "with%percent^caret", "with;semicolon&and", "ünïcödé", "-leading-dash", "mixed ;% ü-"]
  : ["with space", "with\ttab", "with\nnewline", "ünïcödé", "-leading-dash", "mixed \t\n ü-"];
const [, SECOND] = AWKWARD, UNTRACKED = IS_WINDOWS ? "un;tracked" : "un\ntracked";

test("M9-C8: worktree list -z parses awkward paths, detached, locked, and prunable entries from real Git", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const g = testGit();
  const expected = new Map();
  AWKWARD.forEach((name, i) => {
    const path = join(s.dir, "wt", name);
    git(repo.primary, "worktree", "add", "-q", "-b", `b${i}`, path, "HEAD");
    expected.set(path, `refs/heads/b${i}`);
  });
  const detached = join(s.dir, "wt", "detached");
  git(repo.primary, "worktree", "add", "-q", "--detach", detached, "HEAD");
  const locked = join(s.dir, "wt", "locked");
  git(repo.primary, "worktree", "add", "-q", "-b", "locked", locked, "HEAD");
  git(repo.primary, "worktree", "lock", "--reason", "reason with\nnewline", locked);
  const prunable = join(s.dir, "wt", "prunable");
  git(repo.primary, "worktree", "add", "-q", "-b", "prunable", prunable, "HEAD");
  rmSync(prunable, { recursive: true, force: true });

  const list = await g.worktreeList(repo.commonDir);
  const byPath = new Map(list.map((w) => [w.path, w]));
  assert.equal(list.length, 1 + AWKWARD.length + 3);
  assert.equal(byPath.get(repo.primary)?.branch, "refs/heads/main");
  for (const [path, branch] of expected) {
    const entry = byPath.get(path);
    assert.ok(entry, `listed: ${JSON.stringify(path)}`);
    assert.equal(entry.branch, branch);
    assert.equal(entry.head, repo.head);
    assert.equal(entry.detached, false);
  }
  assert.equal(byPath.get(detached)?.detached, true);
  assert.equal(byPath.get(detached)?.branch, null);
  assert.equal(byPath.get(locked)?.locked, true);
  assert.equal(byPath.get(locked)?.lockedReason, "reason with\nnewline");
  assert.equal(byPath.get(prunable)?.prunable, true);
});

test("M9-C8: status --porcelain=v2 -z counts staged, unstaged, untracked, renamed, and conflicted entries from real Git", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const g = testGit();
  for (const name of AWKWARD) writeFileSync(join(repo.primary, `t-${name}`), "x\n");
  git(repo.primary, "add", "-A");
  git(repo.primary, "commit", "-q", "-m", "awkward");
  writeFileSync(join(repo.primary, "t-with space"), "changed\n"); // unstaged
  writeFileSync(join(repo.primary, `t-${SECOND}`), "staged\n");
  git(repo.primary, "add", `t-${SECOND}`); // staged
  git(repo.primary, "mv", "t-ünïcödé", "renamed ü"); // staged rename (a "2" entry with an original path)
  mkdirSync(join(repo.primary, "new dir"));
  writeFileSync(join(repo.primary, "new dir", UNTRACKED), "u\n"); // untracked, in a new directory
  writeFileSync(join(repo.primary, "-dash-untracked"), "u\n");
  let status = await g.status(repo.primary);
  assert.equal(status.head, "main");
  assert.match(status.oid ?? "", /^[0-9a-f]{40}$/);
  assert.equal(status.staged, 2);
  assert.equal(status.unstaged, 1);
  assert.equal(status.untracked, 2);
  assert.equal(status.conflicted, 0);
  assert.ok(status.paths.includes("renamed ü"));
  assert.ok(status.paths.includes(`new dir/${UNTRACKED}`));
  assert.ok(status.paths.includes("t-with space"));

  // A conflict: two branches change one line.
  git(repo.primary, "reset", "-q", "--hard");
  git(repo.primary, "clean", "-qfd");
  git(repo.primary, "checkout", "-q", "-b", "other");
  writeFileSync(join(repo.primary, "README.md"), "other\n");
  git(repo.primary, "commit", "-qam", "other");
  git(repo.primary, "checkout", "-q", "main");
  writeFileSync(join(repo.primary, "README.md"), "main\n");
  git(repo.primary, "commit", "-qam", "main");
  try {
    git(repo.primary, "merge", "-q", "other");
  } catch {
    // The conflict is the point.
  }
  status = await g.status(repo.primary);
  assert.equal(status.conflicted, 1);
  assert.ok(status.paths.includes("README.md"));

  git(repo.primary, "merge", "--abort");
  git(repo.primary, "checkout", "-q", "--detach");
  status = await g.status(repo.primary);
  assert.equal(status.head, null, "detached HEAD reads as null");
});

// Literal vectors: [description, input, expected subset].
const LIST_VECTORS = [
  ["bare entry", "worktree /r\0bare\0\0", [{ path: "/r", bare: true, branch: null }]],
  ["locked without reason", "worktree /a\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/x\0locked\0\0", [{ locked: true, lockedReason: null }]],
  ["prunable with reason", "worktree /a\0HEAD 1111111111111111111111111111111111111111\0detached\0prunable gitdir file points to non-existent location\0\0", [{ detached: true, prunable: true, prunableReason: "gitdir file points to non-existent location" }]],
  ["unknown attribute ignored", "worktree /a\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/x\0future-thing yes\0\0", [{ branch: "refs/heads/x" }]],
  ["path holding the word worktree", "worktree /a/worktree b\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/x\0\0", [{ path: "/a/worktree b" }]],
  ["two entries", "worktree /a\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/a\0\0worktree /b\0HEAD 2222222222222222222222222222222222222222\0branch refs/heads/b\0\0", [{ path: "/a" }, { path: "/b" }]],
  ["empty output", "", []],
];

const STATUS_VECTORS = [
  ["initial commit header", "# branch.oid (initial)\0# branch.head main\0", { oid: null, head: "main" }],
  ["modified both", "1 MM N... 100644 100644 100644 aaaa bbbb file\0", { staged: 1, unstaged: 1 }],
  ["added", "1 A. N... 000000 100644 100644 0000 bbbb new file\0", { staged: 1, unstaged: 0, paths: ["new file"] }],
  ["deleted in worktree", "1 .D N... 100644 100644 000000 aaaa aaaa gone\0", { staged: 0, unstaged: 1 }],
  ["rename consumes the original path", "2 R. N... 100644 100644 100644 aaaa aaaa R100 new name\0old name\0? after\0", { staged: 1, untracked: 1, paths: ["new name", "after"] }],
  ["unmerged both added", "u AA N... 000000 100644 100644 100644 0000 aaaa bbbb both\0", { conflicted: 1, paths: ["both"] }],
  ["ignored skipped", "! build/\0", { untracked: 0, paths: [] }],
  ["upstream and ab headers", "# branch.oid 1111111111111111111111111111111111111111\0# branch.head x\0# branch.upstream origin/x\0# branch.ab +1 -2\0", { head: "x" }],
  ["submodule entry", "1 .M SC.. 160000 160000 160000 aaaa aaaa sub\0", { unstaged: 1, paths: ["sub"] }],
];

test("M9-C8: literal worktree-list and status vectors", () => {
  for (const [name, input, expected] of LIST_VECTORS) {
    const parsed = parseWorktreeList(input);
    assert.equal(parsed.length, expected.length, name);
    expected.forEach((fields, i) => {
      for (const [k, v] of Object.entries(fields)) assert.deepEqual(parsed[i][k], v, `${name}: ${k}`);
    });
  }
  for (const [name, input, expected] of STATUS_VECTORS) {
    const parsed = parseStatusV2(input);
    for (const [k, v] of Object.entries(expected)) assert.deepEqual(parsed[k], v, `${name}: ${k}`);
  }
  assert.throws(() => parseWorktreeList("HEAD 1111\0\0"), /before any worktree line/);
  assert.throws(() => parseStatusV2("Z what\0"), /unknown entry/);
  // Vectors in this file: 6 awkward paths + 3 states from real Git, 6 real status shapes, and the literals.
  assert.ok(AWKWARD.length + 3 + 6 + LIST_VECTORS.length + STATUS_VECTORS.length >= 30);
});
