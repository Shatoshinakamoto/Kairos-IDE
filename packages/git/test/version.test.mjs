// M9-C14 (packages/git half): with a shim reporting Git 2.30 and with no Git at all, workspace
// operations return E_GIT_UNSUPPORTED, 10 of 10 each. The kairosd half (reaches `ready`, launches
// fail with remediation) is in services/kairosd/test.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Git, parseGitVersion, versionSupported } from "@kairos/git";
import { installFakeProgram } from "./fake-program.mjs";
import { makeRepo, scratch } from "./helpers.mjs";

test("parseGitVersion and the 2.36 minimum", () => {
  assert.deepEqual(parseGitVersion("git version 2.50.1 (Apple Git-155)"), [2, 50, 1]);
  assert.deepEqual(parseGitVersion("git version 2.36.0.windows.1"), [2, 36, 0]);
  assert.deepEqual(parseGitVersion("git version 3.0"), [3, 0, 0]);
  assert.equal(parseGitVersion("not git"), null);
  assert.equal(versionSupported([2, 35, 9]), false);
  assert.equal(versionSupported([2, 36, 0]), true);
  assert.equal(versionSupported([3, 0, 0]), true);
  assert.equal(versionSupported(null), false);
});

test("M9-C14: an old Git shim and a missing Git each refuse workspace operations 10 of 10", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const shim = installFakeProgram(join(s.dir, "old"), "git", 'if (process.argv[2] === "version") console.log("git version 2.30.0");\nprocess.exit(0);\n');
  for (const gitPath of [shim.path, join(s.dir, "no-such-git")]) {
    let refused = 0;
    for (let i = 0; i < 10; i += 1) {
      const g = new Git({ gitPath, env: { PATH: "/usr/bin:/bin", ...shim.env } });
      await assert.rejects(g.repoInfo(repo.primary), { code: "E_GIT_UNSUPPORTED" });
      await assert.rejects(g.worktreeAdd(repo, join(s.dir, `wt-${i}`), `kairos/x-${i}`, repo.head), { code: "E_GIT_UNSUPPORTED" });
      refused += 1;
    }
    assert.equal(refused, 10, gitPath);
    const v = await new Git({ gitPath, env: { ...shim.env } }).version();
    assert.equal(v.supported, false);
    assert.equal(v.text, gitPath === shim.path ? "git version 2.30.0" : "", "the shim really answered");
  }
});
