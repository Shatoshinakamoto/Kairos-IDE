// R2 suite runner plan (KAI-117): parts fit the heavy cap, selection, and
// result-path placeholders. Nothing here runs a harness.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { expectedOf, loadPlan, partsOf, resolveArgv, selectEntries, stampQuietState, validatePlan } from "../../budget/suite.mjs";

const plan = loadPlan();
const SUITE = fileURLToPath(new URL("../../budget/suite.mjs", import.meta.url));

test("the committed plan is sound and every part fits the 60-minute heavy cap", () => {
  assert.deepEqual(validatePlan(plan), []);
  assert.equal(plan.capMin, 60);
  for (const [part, entries] of partsOf(plan)) {
    assert.ok(expectedOf(entries) + plan.preflightOverheadMin <= plan.capMin, `part ${part}`);
  }
});

test("validatePlan reports a part over the cap", () => {
  const big = structuredClone(plan);
  big.entries.filter((e) => e.part === 1).forEach((e) => {
    e.expectedMin = 30;
    e.timeoutMin = 40;
  });
  assert.ok(validatePlan(big).some((p) => /part 1 expects .* over the 60-minute cap/.test(p)));
});

test("manual entries are in no part; --only narrows by row or entry id", () => {
  const automated = [...partsOf(plan).values()].flat();
  assert.ok(automated.every((e) => !e.manual));
  assert.ok(plan.entries.filter((e) => e.manual).every((e) => !automated.includes(e)));
  assert.deepEqual(selectEntries(plan, { only: "idle-cpu" }).map((e) => e.id), ["idle-cpu-1", "idle-cpu-10", "idle-cpu-30"]);
  assert.deepEqual(selectEntries(plan, { part: 2, only: "reconnect" }).map((e) => e.id), ["latency-1", "latency-10", "latency-30"]);
  assert.deepEqual(selectEntries(plan, { only: "wal-commit" }).map((e) => e.id), ["wal-commit"]);
});

test("resolveArgv fills result paths and uses the running node", () => {
  const local = (path) => path.replaceAll("/", sep); // The paths go to a program of this system, so they are spelled its way.
  const ctx = { commit: "0123456789abcdef0123456789abcdef01234567", lane: "local", recordedAt: "2026-12-03T02:04:05.000Z", node: "/pinned/node" };
  const argv = ["node", "x.mjs", "--out", "{result:scoped-data:placement-v1:json}", "--report", "{result:scoped-data:placement-v1:md}"];
  assert.deepEqual(resolveArgv(argv, { ...ctx, exists: () => false }), [
    "/pinned/node",
    "x.mjs",
    "--out",
    local("benchmarks/results/scoped-data/2026-12-03-local-0123456-placement-v1.json"),
    "--report",
    local("benchmarks/results/scoped-data/2026-12-03-local-0123456-placement-v1.md"),
  ]);
  const taken = resolveArgv(argv, { ...ctx, exists: (path) => path.endsWith("placement-v1.json") });
  assert.equal(taken[3], local("benchmarks/results/scoped-data/2026-12-03-local-0123456-placement-v1-020405.json"));
  assert.equal(taken[5], local("benchmarks/results/scoped-data/2026-12-03-local-0123456-placement-v1-020405.md"));
});

test("--plan prints every part and the total; --run of the whole plan is refused", () => {
  const printed = spawnSync(process.execPath, [SUITE, "--plan"], { encoding: "utf8" });
  assert.equal(printed.status, 0, printed.stderr);
  for (const part of partsOf(plan).keys()) assert.match(printed.stdout, new RegExp(`^Part ${part}: about \\d+ min`, "m"));
  assert.match(printed.stdout, /^Total: about \d+ min over \d+ parts/m);
  const refused = spawnSync(process.execPath, [SUITE, "--run", "--dry-run"], { encoding: "utf8" });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /over the 60-minute heavy cap/);
});

test("stampQuietState adds string labels and keeps the rest of the result (KAI-117)", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kai117-stamp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "r.json");
  writeFileSync(path, JSON.stringify({ suite: "latency", labels: { sessions: "10" }, measurements: [{ name: "x", samples: [1] }] }));
  stampQuietState([path], { quietState: "busy", quietFailed: "agent_processes,cpu_idle" });
  const stamped = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(stamped.labels, { sessions: "10", quietState: "busy", quietFailed: "agent_processes,cpu_idle" });
  assert.deepEqual(stamped.measurements, [{ name: "x", samples: [1] }]);
});

test("--no-preflight and --record-preflight are exclusive", () => {
  const done = spawnSync(process.execPath, [SUITE, "--run", "--part", "1", "--no-preflight", "--record-preflight"], { encoding: "utf8" });
  assert.equal(done.status, 2);
  assert.match(done.stderr, /at most one of --no-preflight and --record-preflight/);
});
