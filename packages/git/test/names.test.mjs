// M9-C3: layout and names are exact. Slug vectors (section 3.1), path and branch shape
// (section 3.2), and every branch passes `git check-ref-format --branch`.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { branchName, taskSlug, worktreePath } from "@kairos/git";
import { testGit, uuid } from "./helpers.mjs";

const TASK = "0194f5c2-7a3b-7c1d-8e2f-0123456789ab";
const FALLBACK = "task-0194f5c27a3b";

// [key, expected slug]. Rule 2's order is lowercase, replace, collapse, trim, then truncate to 32.
const VECTORS = [
  ["KAI-023", "kai-023"],
  ["", FALLBACK],
  [null, FALLBACK],
  [undefined, FALLBACK],
  ["Ünïcode Tåsk", "n-code-t-sk"],
  ["my task  key", "my-task-key"],
  ["abcdefghijklmnopqrstuvwxyz0123456789abcd", "abcdefghijklmnopqrstuvwxyz012345"],
  ["---leading", "leading"],
  ["trailing---", "trailing"],
  ["-KAI-1-", "kai-1"],
  ["日本語", FALLBACK],
  ["!!!", FALLBACK],
  ["a/b\\c", "a-b-c"],
  ["KAI_040", "kai-040"],
  ["A.B.C", "a-b-c"],
  ["  spaced  ", "spaced"],
  [`${"x".repeat(31)}-y`, `${"x".repeat(31)}-`],
  ["UPPER", "upper"],
  ["emoji😀key", "emoji-key"],
  ["tab\tkey\nnl", "tab-key-nl"],
  ["123", "123"],
  ["--", FALLBACK],
];

test("M9-C3: every slug vector gives the section 3.1 slug", () => {
  assert.ok(VECTORS.length >= 20, "at least the 20 vectors the criterion names");
  for (const [key, expected] of VECTORS) {
    assert.equal(taskSlug(key, TASK), expected, `slug of ${JSON.stringify(key)}`);
    assert.ok(taskSlug(key, TASK).length <= 32);
  }
});

test("M9-C3: path and branch follow section 3.2, and every branch passes check-ref-format", async () => {
  const git = testGit();
  for (const [key] of VECTORS) {
    const agent = uuid();
    const slug = taskSlug(key, TASK);
    assert.equal(worktreePath("/repo", slug, agent), join("/repo", ".worktrees", slug, "agents", agent));
    const branch = branchName(slug, agent);
    assert.equal(branch, `kairos/${slug}-${agent}`);
    assert.equal(await git.checkRefFormat(branch), true, branch);
  }
});

test("the agent ID is the lowercase UUID; anything else is refused", () => {
  const agent = "0194F5C2-7A3B-7C1D-8E2F-0123456789AB";
  assert.equal(branchName("kai-1", agent), `kairos/kai-1-${agent.toLowerCase()}`);
  assert.throws(() => branchName("kai-1", "../escape"));
  assert.throws(() => worktreePath("/repo", "kai-1", "not-a-uuid"));
});
