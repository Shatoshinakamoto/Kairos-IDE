// Outline 2.5 (KAI-061): the J1-J4 journal fault suite at quick volume, so every (point, kind, nth)
// reached by one session.create or session.resume is killed once by a real SIGKILL and audited
// after a restart (M5 section 9, M5-C12, M5-C13). The 400-trial run is
// `node services/kairosd/conformance/journal-faults.mjs` through `pnpm run heavy`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

// About 40 processes, one after the other; Windows starts each of them more slowly. The run is not about time.
const LIMIT_MS = IS_WINDOWS ? 560_000 : 290_000;
const DRIVER = fileURLToPath(new URL("../conformance/journal-faults.mjs", import.meta.url));

test("M5-C12/C13 quick: a SIGKILL at every J1-J4 hit loses no acknowledged state, leaves nothing open, and never spawns after restart", { timeout: LIMIT_MS + 10_000 }, (t) => {
  const run = spawnSync(process.execPath, [DRIVER, "--quick"], { encoding: "utf8", timeout: LIMIT_MS, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(run.signal, null, run.stderr.slice(-3000));
  assert.notEqual(run.stdout, "", `the driver ended without a summary: ${run.stderr.slice(-3000)}`);
  const summary = JSON.parse(run.stdout);
  t.diagnostic(`journal faults ${JSON.stringify({ trials: summary.trials, killed: summary.killed, calibrated: summary.calibrated, seconds: summary.seconds })}`);
  assert.deepEqual(summary.violations, []);
  assert.equal(summary.killed, summary.trials, "every trial died at its fault point");
  assert.ok(summary.trials >= 13, "every hit of J1-J4 across create and resume");
  for (const point of ["J1", "J2", "J3", "J4"]) assert.ok(summary.by_point[point].killed >= 1, `${point} reached`);
  assert.equal(run.status, 0);
});
