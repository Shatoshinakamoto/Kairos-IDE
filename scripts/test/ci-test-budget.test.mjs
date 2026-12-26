import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { testBudget } from "../ci-test-budget.mjs";

// The lane also runs one Python suite. A Windows PC often has no Python, and nothing can stand in for it there.
// Then the lane must fail for that one suite, and for nothing else.
const PYTHON = process.platform !== "win32" || spawnSync("python3", ["--version"]).status === 0;
/** Checks the exit code and that exactly the named lines failed, besides the Python suite where there is no Python. */
function checkLane(run, failed = []) {
  const expected = [...failed, ...(PYTHON ? [] : [/^FAIL benchmarks\/preflight: 0\/0$/])];
  const lines = run.stdout.match(/^FAIL .*$/gm) ?? [];
  assert.equal(lines.length, expected.length, run.stdout + run.stderr);
  expected.forEach((pattern, index) => assert.match(lines[index], pattern));
  assert.equal(run.status, expected.length ? 1 : 0, run.stdout + run.stderr);
}

test("workspace and file fanout share one finite budget", () => {
  for (const total of [1, 2, 3, 4, 8]) for (const count of [0, 1, 2, 3, 17]) {
    const budget = testBudget(String(total), count);
    assert.equal(budget.total, total);
    assert.ok(budget.workspaces * budget.filesPerWorkspace <= total);
    assert.ok(budget.filesPerWorkspace >= 1);
  }
  // undefined consumes the environment; null exercises the explicit fallback.
  for (const value of [null, "", "invalid", "0", "-1", "Infinity"]) assert.equal(testBudget(value).total, 3);
  assert.equal(testBudget("2.9").total, 2);
});

test("default budget is three when unset and honors an inherited environment budget of two", () => {
  const inherited = process.env.KAIROS_TEST_CONCURRENCY;
  try {
    delete process.env.KAIROS_TEST_CONCURRENCY;
    assert.deepEqual(testBudget(undefined, 17), { total: 3, workspaces: 3, filesPerWorkspace: 1 });
    process.env.KAIROS_TEST_CONCURRENCY = "2";
    assert.deepEqual(testBudget(undefined, 17), { total: 2, workspaces: 2, filesPerWorkspace: 1 });
    assert.deepEqual(testBudget(), { total: 2, workspaces: 1, filesPerWorkspace: 2 });
    assert.deepEqual(testBudget("3", 17), { total: 3, workspaces: 3, filesPerWorkspace: 1 });
  } finally {
    if (inherited === undefined) delete process.env.KAIROS_TEST_CONCURRENCY;
    else process.env.KAIROS_TEST_CONCURRENCY = inherited;
  }
});

test("actual runner bounds file workers across workspaces and keeps conformance exclusive", (t) => {
  const root = mkdtempSync(join(tmpdir(), "kairos-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, value) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), value); };
  for (const file of ["run-tests.mjs", "ci-guard.mjs", "ci-test-budget.mjs", "fork-identity.mjs", "tap.mjs"]) {
    mkdirSync(join(root, "scripts"), { recursive: true });
    copyFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), join(root, "scripts", file));
  }
  for (const group of ["apps", "services", "packages"]) mkdirSync(join(root, group));
  const events = join(root, "events.jsonl");
  const source = `import { appendFileSync } from 'node:fs';
import { test } from 'node:test';
test('file worker executes', async () => {
  const write = (event) => appendFileSync(process.env.KAIROS_BUDGET_EVENTS, JSON.stringify({event, file: import.meta.url}) + '\\n');
  write('start');
  await new Promise(resolve => setTimeout(resolve, 50));
  write('end');
});\n`;
  for (const workspace of ["conformance", "benchmarks", "scripts", "packages/fixture"]) {
    for (let i = 0; i < 4; i += 1) put(`${workspace}/test/${i}.test.mjs`, source);
  }
  put("benchmarks/preflight/test_fixture.py", "import unittest\nclass Fixture(unittest.TestCase):\n    def test_runs(self): self.assertTrue(True)\n");
  const env = { ...process.env, KAIROS_TEST_CONCURRENCY: "3", KAIROS_BUDGET_EVENTS: events };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [join(root, "scripts/run-tests.mjs")], {
    encoding: "utf8", timeout: 60_000,
    env,
  });
  checkLane(run);
  assert.match(run.stdout, /pool 3 workspaces x 1 files/);
  assert.match(run.stdout, /conformance: 4\/4/);
  if (PYTHON) assert.match(run.stdout, /benchmarks\/preflight: 1\/1/);
  const rows = readFileSync(events, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 32, "all 16 test files ran");
  const active = new Set();
  for (const row of rows) {
    if (row.event === "start") active.add(row.file); else active.delete(row.file);
    assert.ok(active.size <= 3, `file-worker budget exceeded: ${[...active]}`);
    if ([...active].some((file) => file.includes("/conformance/"))) {
      assert.ok([...active].every((file) => file.includes("/conformance/")), "conformance overlaps another workspace");
    } else {
      for (const workspace of ["benchmarks", "scripts", "packages/fixture"]) {
        assert.ok([...active].filter((file) => file.includes(`/${workspace}/`)).length <= 1, `${workspace} file fanout`);
      }
    }
  }
  assert.equal(active.size, 0);
});

// KAI-088 lane D: a large workspace splits into per-file runs that share the pool.
function fixture(t) {
  // realpath: junit names files by real path, and macOS tmpdir is a symlink.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kairos-split-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, value) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), value); };
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const file of ["run-tests.mjs", "ci-guard.mjs", "ci-test-budget.mjs", "fork-identity.mjs", "tap.mjs"]) copyFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), join(root, "scripts", file));
  for (const group of ["apps", "services", "packages"]) mkdirSync(join(root, group));
  put("benchmarks/preflight/test_fixture.py", "import unittest\nclass Fixture(unittest.TestCase):\n    def test_runs(self): self.assertTrue(True)\n");
  return { root, put, events: join(root, "events.jsonl") };
}
const source = (body = "") => `import { appendFileSync } from 'node:fs';
import { test } from 'node:test';
test('file worker executes', async () => {
  const write = (event) => appendFileSync(process.env.KAIROS_BUDGET_EVENTS, JSON.stringify({event, file: import.meta.url}) + '\\n');
  write('start');
  await new Promise(resolve => setTimeout(resolve, 50));
  write('end');
  ${body}
});\n`;
function run(root, events) {
  const env = { ...process.env, KAIROS_TEST_CONCURRENCY: "3", KAIROS_BUDGET_EVENTS: events };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [join(root, "scripts/run-tests.mjs")], { encoding: "utf8", timeout: 120_000, env });
}

test("a workspace of 32 or more files splits into file runs that use idle pool workers within the budget", (t) => {
  const { root, put, events } = fixture(t);
  for (const workspace of ["conformance", "benchmarks", "scripts", "packages/fixture"]) {
    for (let i = 0; i < 4; i += 1) put(`${workspace}/test/${i}.test.mjs`, source());
  }
  for (let i = 0; i < 32; i += 1) put(`services/big/test/${i < 10 ? "" : "nested/"}${i}.test.mjs`, source());
  put("services/big/test/skipped.test.mjs", "import { test } from 'node:test';\ntest('needs a host', { skip: 'no host' }, () => {});\n");
  put("packages/small/test/0.test.mjs", source());
  const result = run(root, events);
  checkLane(result);
  assert.match(result.stdout, /pool 3 workspaces x 1 files/);
  assert.match(result.stdout, /services\/big splits into 33 file runs/);
  assert.doesNotMatch(result.stdout, /packages\/fixture splits/);
  assert.match(result.stdout, /pass services\/big: 32\/33 \(1 skipped; /);
  assert.match(result.stdout, /skip services\/big: needs a host — no host \(.*[\\/]services[\\/]big[\\/]test[\\/]skipped\.test\.mjs\)$/m);
  assert.match(result.stdout, /pass packages\/fixture: 4\/4 \(0 skipped; /);
  const rows = readFileSync(events, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 2 * (4 * 4 + 32 + 1), "every counted file ran once");
  const active = new Set();
  let bigOverlap = 0;
  for (const row of rows) {
    if (row.event === "start") active.add(row.file); else active.delete(row.file);
    assert.ok(active.size <= 3, `file-worker budget exceeded: ${[...active]}`);
    if ([...active].some((file) => file.includes("/conformance/"))) {
      assert.ok([...active].every((file) => file.includes("/conformance/")), "conformance overlaps another workspace");
    }
    for (const workspace of ["benchmarks", "scripts", "packages/fixture", "packages/small"]) {
      assert.ok([...active].filter((file) => file.includes(`/${workspace}/`)).length <= 1, `${workspace} file fanout`);
    }
    bigOverlap = Math.max(bigOverlap, [...active].filter((file) => file.includes("/services/big/")).length);
  }
  assert.ok(bigOverlap >= 2, `split files never shared the pool (max overlap ${bigOverlap})`);
  assert.equal(active.size, 0);
});

test("a failing file in a split workspace fails the lane and prints that file's output", (t) => {
  const { root, put, events } = fixture(t);
  for (const workspace of ["conformance", "benchmarks", "scripts"]) put(`${workspace}/test/0.test.mjs`, source());
  for (let i = 0; i < 32; i += 1) put(`services/big/test/${i}.test.mjs`, source(i === 7 ? "throw new Error('split file 7 broke');" : ""));
  const result = run(root, events);
  checkLane(result, [/^FAIL services\/big: 31\/32 /]);
  assert.match(result.stderr, /--- services\/big\/test\/7\.test\.mjs \(exit 1\)/);
  assert.match(result.stderr, /split file 7 broke/);
  assert.doesNotMatch(result.stderr, /test\/8\.test\.mjs \(exit/, "passing split files stay out of the failure dump");
  assert.match(result.stdout, /pass benchmarks: 1\/1/);
});
