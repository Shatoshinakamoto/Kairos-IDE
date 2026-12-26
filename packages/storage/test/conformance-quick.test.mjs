// Runs the M5 section 9 suite at one trial per point, so `pnpm test` proves the driver, the
// host, and every audit execute. The full volume (1,700 trials, 100 cold starts, 20 disk-full
// trials) runs only through `pnpm run heavy`; disk full needs hdiutil and stays there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const RUN = fileURLToPath(new URL("../conformance/run.mjs", import.meta.url));

for (const mode of ["cold-starts", "faults"]) {
  test(`conformance ${mode} --quick passes every audit`, () => {
    // The limit only ends a run that hangs. Windows starts programs more slowly, and every trial starts several.
    const run = spawnSync(process.execPath, [RUN, mode, "--quick"], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, timeout: 300_000 });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const report = JSON.parse(run.stdout.trim().split("\n").at(-1));
    assert.equal(report.pass, true);
    assert.equal(report.sections.length, 1);
    assert.ok(report.sections[0].trials > 0);
  });
}
