import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findProgram, IS_WINDOWS } from "../../conformance/lib/system.mjs";
import { appendHistory, previousRun, readHistory, recordRun } from "../ci-history.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const row = (result = "fail") => ({ commit: sha, result, time: "2026-11-19T00:00:00Z", log: "/earlier/run.log" });
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function run(cache, out, args = [], extraEnv = {}) {
  const env = { ...process.env, KAIROS_CI_CACHE: cache, ...extraEnv };
  delete env.KAIROS_CI_BACKGROUND;
  return spawnSync(process.execPath, [join(root, "scripts/ci-local.mjs"), sha, "--no-wait", "--out", out, ...args], { encoding: "utf8", env, timeout: 120_000 });
}

test("missing history is empty; corrupt and invalid rows warn without hiding valid records", (t) => {
  const path = join(scratch(t), "ci-local-history.jsonl");
  assert.deepEqual(readHistory(path), []);
  writeFileSync(path, `{bad\n${JSON.stringify(row())}\nnull\n{}\n`);
  const warnings = [];
  assert.deepEqual(readHistory(path, (warning) => warnings.push(warning)), [row()]);
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /line 1/);
});

test("append repairs a truncated tail and lookup returns latest result", (t) => {
  const path = join(scratch(t), "ci-local-history.jsonl");
  appendHistory(path, row());
  writeFileSync(path, `${readFileSync(path, "utf8")}{truncated`);
  appendHistory(path, { ...row("pass"), rerunReason: "load-bound timeout" });
  assert.equal(readHistory(path, () => {}).length, 2);
  assert.equal(previousRun(path, sha, () => {}).result, "pass");
});

test("history append failure publishes FAIL JSON and cannot claim a passing gate", (t) => {
  const cache = scratch(t);
  const historyPath = join(cache, "unwritable-history"); mkdirSync(historyPath);
  const resultPath = join(cache, "result.json");
  const errors = [];
  const outcome = recordRun({ historyPath, resultPath, row: row("pass"),
    result: { labels: { result: "pass", failedStep: "none" } }, passed: true,
    log: (error) => errors.push(error) });
  assert.deepEqual(outcome, { ok: false, recorded: true, historyRecorded: false });
  const artifact = JSON.parse(readFileSync(resultPath, "utf8"));
  assert.equal(artifact.labels.result, "fail");
  assert.equal(artifact.labels.failedStep, "history");
  assert.equal(artifact.labels.historyRecorded, "false");
  assert.match(errors[0], /could not append shared history/);
});

test("successful result finalization publishes matching history and JSON", (t) => {
  const cache = scratch(t);
  const historyPath = join(cache, "history.jsonl"); const resultPath = join(cache, "result.json");
  const outcome = recordRun({ historyPath, resultPath, row: row("pass"),
    result: { labels: { result: "pass", failedStep: "none" } }, passed: true });
  assert.equal(outcome.ok, true);
  assert.equal(readHistory(historyPath)[0].result, "pass");
  assert.equal(JSON.parse(readFileSync(resultPath, "utf8")).labels.result, "pass");
});

test("result publication failure records one FAIL history row without claiming a passing gate", (t) => {
  const cache = scratch(t);
  const historyPath = join(cache, "history.jsonl");
  const resultPath = join(cache, "unwritable-result"); mkdirSync(resultPath);
  const errors = [];
  const outcome = recordRun({ historyPath, resultPath, row: row("pass"),
    result: { labels: { result: "pass", failedStep: "none" } }, passed: true,
    log: (error) => errors.push(error) });
  assert.deepEqual(outcome, { ok: false, recorded: false, historyRecorded: true });
  assert.equal(readHistory(historyPath).length, 1);
  assert.equal(previousRun(historyPath, sha).result, "fail");
  assert.match(errors[0], /could not record the result/);
});

test("a failed history correction removes its earlier PASS artifact", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  const cache = scratch(t);
  const historyPath = join(cache, "unwritable-history"); mkdirSync(historyPath);
  const resultPath = join(cache, "result.json");
  const outcome = recordRun({ historyPath, resultPath, row: row("pass"),
    result: { labels: { result: "pass", failedStep: "none" } }, passed: true,
    log: (error) => {
      if (error.startsWith("could not append")) chmodSync(resultPath, 0o444);
    } });
  assert.deepEqual(outcome, { ok: false, recorded: false, historyRecorded: false });
  assert.equal(existsSync(resultPath), false);
});

for (const result of ["pass", "fail"]) test(`real CLI refuses a recorded ${result} before the load guard, recording nothing`, (t) => {
  const cache = scratch(t); const out = join(cache, "out");
  const history = join(cache, "ci-local-history.jsonl");
  appendHistory(history, row(result));
  const before = readFileSync(history, "utf8");
  const child = run(cache, out, [], { KAIROS_CI_MAX_LOAD: "0" });
  assert.equal(child.status, 75, child.stdout + child.stderr);
  assert.match(child.stderr, /earlier log \/earlier\/run.log/);
  assert.equal(readFileSync(history, "utf8"), before);
  assert.equal(existsSync(out), false);
  assert.equal(existsSync(join(cache, "ci-local.lock")), false);
});

test("real CLI override executes, records reason in result and shared history, then refuses next bare run", (t) => {
  const cache = scratch(t); const out = join(cache, "out");
  const history = join(cache, "ci-local-history.jsonl");
  appendHistory(history, row());
  // A deterministic failure before verify: git is available but cargo is absent.
  // Git for Windows keeps nothing but Git's own programs in the folder of git.exe, so there that folder serves as it is.
  const bin = join(cache, "bin"); mkdirSync(bin);
  if (!IS_WINDOWS) symlinkSync("/usr/bin/git", join(bin, "git"));
  const PATH = IS_WINDOWS ? dirname(findProgram("git")) : `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`;
  const child = run(cache, out, ["--rerun", "load-bound timeout on untouched code"], { PATH, KAIROS_CI_MAX_LOAD: "100000" });
  assert.equal(child.status, 1, child.stdout + child.stderr);
  assert.match(child.stdout, /failed step: rust-host/);
  const rows = readHistory(history);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].rerunReason, "load-bound timeout on untouched code");
  // Result filename is printed by the CLI, independent of timestamp formatting.
  const resultPath = /^ci:local: result (.+)$/m.exec(child.stdout)?.[1];
  assert.ok(resultPath);
  const result = JSON.parse(readFileSync(resultPath, "utf8"));
  assert.equal(result.labels.rerunReason, rows[1].rerunReason);
  assert.equal(run(cache, out).status, 75);
  assert.equal(readHistory(history).length, 2);
});

test("empty --rerun reason is rejected without history", (t) => {
  const cache = scratch(t);
  const child = run(cache, join(cache, "out"), ["--rerun", " "]);
  assert.equal(child.status, 2);
  assert.equal(existsSync(join(cache, "ci-local-history.jsonl")), false);
});
