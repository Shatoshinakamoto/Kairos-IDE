import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFERRED_TESTS, FAST_TESTS, NEEDS, orphanOutputs, parseFastArgs, selectTests, splitTestPath, TRIGGERS } from "../ci-fast.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("every core and deferred entry names an existing test file, and none is both", () => {
  assert.ok(FAST_TESTS.length > 0);
  for (const { path, why, seconds } of FAST_TESTS) {
    assert.ok(splitTestPath(path), `${path} is not a workspace test file`);
    assert.ok(seconds > 0 && seconds <= 40, `${path}: ${seconds}s does not fit a two-minute lane`);
    assert.ok(existsSync(`${root}${path}`), `${path} does not exist`);
    assert.ok(why?.length > 10, `${path} needs a reason`);
    assert.equal(DEFERRED_TESTS.has(path), false, `${path} is both core and deferred`);
  }
  for (const path of DEFERRED_TESTS) assert.ok(existsSync(`${root}${path}`), `deferred entry ${path} does not exist`);
  for (const { prefixes, files } of TRIGGERS) {
    for (const prefix of prefixes) assert.ok(existsSync(`${root}${prefix}`), `trigger prefix ${prefix} does not exist`);
    for (const path of files) assert.ok(existsSync(`${root}${path}`), `trigger file ${path} does not exist`);
  }
  assert.equal(new Set(FAST_TESTS.map((entry) => entry.path)).size, FAST_TESTS.length, "duplicate core entry");
});

test("the core set skips files that need a vite bundle, a release host, or Rust", () => {
  for (const { path } of FAST_TESTS) {
    const source = readFileSync(`${root}${path}`, "utf8");
    for (const { pattern, reason } of NEEDS) assert.doesNotMatch(source, pattern, `${path} ${reason}`);
    assert.doesNotMatch(source, /(?:spawn|exec|execFile)(?:Sync)?\(\s*["']cargo["']/, `${path} drives cargo`);
  }
});

test("test paths split into workspace and file; other paths do not", () => {
  assert.deepEqual(splitTestPath("services/kairosd/test/state.test.mjs"), { workspace: "services/kairosd", file: "test/state.test.mjs" });
  assert.deepEqual(splitTestPath("conformance/test/terminal/corpus.test.mjs"), { workspace: "conformance", file: "test/terminal/corpus.test.mjs" });
  assert.deepEqual(splitTestPath("scripts/test/tap.test.mjs"), { workspace: "scripts", file: "test/tap.test.mjs" });
  assert.equal(splitTestPath("services/kairosd/src/daemon.ts"), null);
  assert.equal(splitTestPath("docs/test/x.test.mjs"), null);
  assert.equal(splitTestPath("services/kairosd/test/helpers.mjs"), null);
});

test("changed test files run first, then the core set slowest first; deferred and deleted ones do not run", () => {
  const core = [
    { path: "packages/domain/test/a.test.mjs", seconds: 1 },
    { path: "packages/domain/test/c.test.mjs", seconds: 9 },
  ];
  const defer = new Set(["services/kairosd/test/slow.test.mjs"]);
  const changed = [
    "packages/domain/test/a.test.mjs",
    "packages/domain/src/a.ts",
    "packages/git/test/b.test.mjs",
    "services/kairosd/test/slow.test.mjs",
    "packages/git/test/deleted.test.mjs",
  ];
  const exists = (path) => !path.includes("deleted");
  assert.deepEqual(selectTests(changed, { core, defer, triggers: [], exists }), {
    run: ["packages/git/test/b.test.mjs", "packages/domain/test/c.test.mjs", "packages/domain/test/a.test.mjs"],
    added: ["packages/git/test/b.test.mjs"],
    deferred: [{ path: "services/kairosd/test/slow.test.mjs", reason: "slow or load-bound" }],
  });
});

test("a changed test file that needs the release host or the vite bundle is deferred with its reason", () => {
  // Built by concatenation so this file never matches the patterns itself.
  const sources = {
    "services/kairos-term/test/native-host.test.mjs": `if (process.env.${"KAIROS_PTY_BIN"} === undefined) {}`,
    "apps/desktop/test/renderer.test.mjs": `new URL("../${"dist-renderer"}/index.html", import.meta.url)`,
    "scripts/test/tap.test.mjs": '"needs a PTY host binary in KAIROS_PTY_BIN"',
  };
  const result = selectTests(Object.keys(sources), { core: [], defer: new Set(), triggers: [], read: (path) => sources[path] });
  assert.deepEqual(result.added, ["scripts/test/tap.test.mjs"]);
  assert.deepEqual(result.deferred.map(({ path }) => path), ["services/kairos-term/test/native-host.test.mjs", "apps/desktop/test/renderer.test.mjs"]);
  assert.match(result.deferred[0].reason, /KAIROS_PTY_BIN/);
  assert.match(result.deferred[1].reason, /vite bundle/);
});

test("orphanOutputs names dist files whose source is gone and keeps the rest", (t) => {
  const project = mkdtempSync(join(tmpdir(), "kairos-fast-orphans-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const put = (path) => { mkdirSync(join(project, path, ".."), { recursive: true }); writeFileSync(join(project, path), ""); };
  for (const path of ["src/kept.ts", "src/ui/View.tsx", "src/types.generated.ts"]) put(path);
  for (const path of ["dist/kept.js", "dist/kept.d.ts", "dist/ui/View.js", "dist/types.generated.js", "dist/gone.js", "dist/gone.d.ts", "dist/ui/Old.js", "dist/data.json"]) put(path);
  assert.deepEqual(orphanOutputs(project).map((path) => path.slice(project.length + 1).replaceAll(sep, "/")).sort(), ["dist/gone.d.ts", "dist/gone.js", "dist/ui/Old.js"]);
  assert.deepEqual(orphanOutputs(join(project, "missing")), []);
});

test("a trigger runs its slow file only when a path under its prefix changed", () => {
  const triggers = [{ prefixes: ["migrations/"], files: ["packages/storage/test/migrations.test.mjs"] }];
  const defer = new Set(["packages/storage/test/migrations.test.mjs"]);
  const options = { core: [], defer, triggers };
  assert.deepEqual(selectTests(["packages/domain/src/a.ts"], options).run, []);
  const hit = selectTests(["migrations/0007_x.sql", "packages/storage/test/migrations.test.mjs"], options);
  assert.deepEqual(hit.run, ["packages/storage/test/migrations.test.mjs"]);
  assert.deepEqual(hit.deferred, []);
});

test("arguments accept --base and --plan and refuse anything else", () => {
  assert.deepEqual(parseFastArgs([]), { base: "origin/main", plan: false });
  assert.deepEqual(parseFastArgs(["--", "--base", "HEAD~1", "--plan"]), { base: "HEAD~1", plan: true });
  assert.throws(() => parseFastArgs(["--base"]), /--base needs a value/);
  assert.throws(() => parseFastArgs(["--fast"]), /unknown option --fast/);
});
