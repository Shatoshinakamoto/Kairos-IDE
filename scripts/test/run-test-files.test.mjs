// KWB-08: the runner that lists every red test file, and the clean environment it gives the tests.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compare, parse, readTap, testEnvironment, testFiles, workspaceOf } from "../run-test-files.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("it finds the test files, without the live ones", () => {
  const files = testFiles(root);
  assert.ok(files.includes("scripts/test/run-test-files.test.mjs"));
  assert.ok(files.length > 500, String(files.length));
  assert.ok(files.every((file) => !file.includes("/live/") && !file.includes("\\")));
  assert.equal(workspaceOf("services/kairosd/test/a/b.test.mjs"), "services/kairosd");
});

test("a test gets its own folders and none of your settings", () => {
  const base = { SystemRoot: "C:\\Windows", PATH: "C:\\Users\\u\\AppData\\Roaming\\npm", USERPROFILE: "C:\\Users\\u", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ANTHROPIC_API_KEY: "secret", GH_TOKEN: "secret", OS: "Windows_NT" };
  const env = testEnvironment("T:\\run\\home", { platform: "win32", base, git: "C:\\Program Files\\Git\\cmd\\git.exe", node: "T:\\node\\node.exe" });
  assert.equal(env.USERPROFILE, "T:\\run\\home");
  assert.equal(env.LOCALAPPDATA, "T:\\run\\home\\AppData\\Local");
  assert.equal(env.PATH, "T:\\node;C:\\Program Files\\Git\\cmd;C:\\Windows\\System32;C:\\Windows;C:\\Windows\\System32\\WindowsPowerShell\\v1.0");
  assert.equal(env.OS, "Windows_NT");
  // Not one value may name your profile or hold a secret: an agent on your PATH would start with your sign-in.
  assert.ok(!JSON.stringify(env).includes("Users") && !JSON.stringify(env).includes("secret"));
  assert.deepEqual(Object.keys(testEnvironment("/run/home", { platform: "linux", base: { GH_TOKEN: "secret" }, node: "/n/node" })).sort(), ["HOME", "LANG", "PATH", "TMPDIR"]);
});

test("counts and failures are read from TAP, and two runs are compared", () => {
  assert.deepEqual(readTap("ok 1 - a\n    not ok 1 - inner\nnot ok 2 - outer\n# pass 3\n# fail 2\n# skipped 1\n"), { pass: 3, fail: 2, skipped: 1, failed: ["inner", "outer"] });
  assert.deepEqual(readTap(""), { pass: 0, fail: 0, skipped: 0, failed: [] });
  const red = (...failed) => ({ code: 1, failed }), green = { code: 0, failed: [] };
  assert.deepEqual(compare({ a: green, b: red("x"), c: red("x"), d: red("x") }, { a: red("y"), b: green, c: red("x"), d: red("x", "y"), e: red("z") }), { newlyRed: ["a", "e"], newlyGreen: ["b"], stillRed: ["c", "d"], moreFailures: ["d"] });
});

test("wrong options are refused", () => {
  assert.equal(parse(["--out", "x"], 8).jobs, 4);
  assert.equal(parse(["--out", "x"], 1).jobs, 1);
  for (const bad of [[], ["--jobs", "2"], ["--out", "x", "--jobs", "0"], ["--out", "x", "--jobs", "1.5"], ["--out", "x", "--timeout", "5"], ["--out", "x", "--nope", "1"], ["--out"], ["x", "y"]]) assert.throws(() => parse(bad, 8), /^Error: usage/);
});

test("a run writes its results, hides full paths, and never overwrites an older run", () => {
  const out = mkdtempSync(join(tmpdir(), "kairos-run-"));
  try {
    const list = join(out, "list.txt"), target = join(out, "run");
    writeFileSync(list, "scripts/test/version.test.mjs\r\n");
    const args = ["scripts/run-test-files.mjs", "--out", target, "--jobs", "1", "--list", list];
    const first = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" });
    const results = JSON.parse(readFileSync(join(target, "results.json"), "utf8"));
    assert.deepEqual(Object.keys(results), ["scripts/test/version.test.mjs"]);
    assert.equal(first.status, results["scripts/test/version.test.mjs"].code === 0 ? 0 : 1);
    assert.match(readFileSync(join(target, "summary.txt"), "utf8"), /^1 files, \d red\. Tests: \d+ passed/);
    assert.ok(!readFileSync(join(target, "results.json"), "utf8").includes(target));
    assert.equal(spawnSync(process.execPath, args, { cwd: root, encoding: "utf8" }).status, 2);
    writeFileSync(list, "scripts/nothing.test.mjs\n");
    assert.equal(spawnSync(process.execPath, [...args.slice(0, 2), join(out, "other"), ...args.slice(3)], { cwd: root, encoding: "utf8" }).status, 2);
  } finally { rmSync(out, { recursive: true, force: true }); }
});
