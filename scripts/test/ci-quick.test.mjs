import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("real quick command snapshots current source, runs selected tests, propagates failure, and frees its guard", (t) => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "kairos-quick-test-")));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const root = join(scratch, "repo"); mkdirSync(root);
  const put = (path, content) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), content); };
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  for (const file of ["ci-quick.mjs", "ci-guard.mjs", "ci-selection.mjs", "ci-snapshot.mjs", "ci-test-budget.mjs", "fork-identity.mjs", "heavy.mjs", "install-tier.mjs", "tap.mjs"]) {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), join(root, "scripts", file));
  }
  // A tiny JavaScript project needs syntax checking rather than TypeScript.
  // The production runner still executes both manifest-defined check commands.
  put("package.json", JSON.stringify({ name: "quick-fixture", private: true, type: "module", scripts: {
    lint: "node --check packages/remote/src/index.mjs",
    typecheck: "node --check packages/remote/src/index.mjs",
    heavy: "node scripts/heavy.mjs",
  } }));
  put(".gitignore", "node_modules/\n");
  put("packages/remote/package.json", JSON.stringify({ name: "@kairos/remote", type: "module" }));
  put("packages/remote/src/index.mjs", "export const value = 0;\n");
  put("packages/remote/test/source.test.mjs", `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { value } from '../src/index.mjs';
test('current source and host environment', () => {
  assert.equal(value, 1);
  assert.equal(process.env.KAIROS_PTY_BIN, undefined);
});\n`);
  git("init", "-q"); git("config", "user.email", "fixture@example.invalid"); git("config", "user.name", "Fixture");
  git("add", "."); git("commit", "-qm", "baseline");
  mkdirSync(join(root, "node_modules"));
  put("packages/remote/src/index.mjs", "export const value = 1;\n");
  const cache = join(scratch, "cache");
  const env = { ...process.env, KAIROS_CI_CACHE: cache, KAIROS_CI_MAX_LOAD: "100000", KAIROS_PTY_BIN: "must-not-leak" };
  if (process.platform === "win32") {
    // There the lanes start pnpm's own script, which `pnpm run` names in npm_execpath. This run was not started
    // by pnpm, so a stand-in plays it: Node itself can run a script of package.json, the only thing asked of pnpm here.
    env.npm_execpath = join(scratch, "pnpm.mjs");
    writeFileSync(env.npm_execpath, `import { spawnSync } from "node:child_process";
const [option, run, script, ...rest] = process.argv.slice(2);
if (option !== "--config.verify-deps-before-run=false" || run !== "run") throw new Error("unexpected pnpm call");
process.exit(spawnSync(process.execPath, ["--run", script, ...rest], { stdio: "inherit" }).status ?? 1);\n`);
  }
  delete env.NODE_TEST_CONTEXT;
  delete env.KAIROS_CI_BACKGROUND;
  const run = () => spawnSync(process.execPath, [join(root, "scripts/ci-quick.mjs"), "--base", "HEAD", "--no-wait"], {
    cwd: root, env, encoding: "utf8", timeout: 60_000,
  });
  const before = git("status", "--porcelain=v1");
  const pass = run();
  assert.equal(pass.status, 0, pass.stdout + pass.stderr);
  assert.match(pass.stdout, /select @kairos\/remote/);
  assert.doesNotMatch(pass.stdout, /select scripts/);
  assert.match(pass.stdout, /@kairos\/remote: 1\/1/);
  assert.match(pass.stdout, /ci:quick: PASS/);
  assert.equal(existsSync(join(cache, "ci-local.lock")), false);
  assert.equal(git("status", "--porcelain=v1"), before);
  put("packages/remote/src/index.mjs", "export const value = 2;\n");
  const fail = run();
  assert.equal(fail.status, 1, fail.stdout + fail.stderr);
  assert.match(fail.stdout + fail.stderr, /ci:quick: FAIL/);
  assert.equal(existsSync(join(cache, "ci-local.lock")), false);
  assert.equal(git("status", "--porcelain=v1"), before);
});
