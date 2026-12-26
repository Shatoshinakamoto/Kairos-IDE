// KAI-031: the per-step wall-clock cap, as a unit and through a real ci:local
// run. The integration runs clone the repository but never reach verify.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findProgram, IS_WINDOWS } from "../../conformance/lib/system.mjs";
import { runCapped } from "../ci-guard.mjs";

const script = fileURLToPath(new URL("../ci-local.mjs", import.meta.url));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-cap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("runCapped passes a fast command through", async () => {
  const result = await runCapped(process.execPath, ["-e", "console.log('hello')"], { capMs: 10_000 });
  assert.equal(result.ok, true);
  assert.equal(result.timedOut, false);
  assert.match(result.output, /hello/);
});

test("runCapped kills an overrunning command and says so", async () => {
  const result = await runCapped(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { capMs: 500 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.ok(result.seconds < 30, `took ${result.seconds}s`);
});

test("runCapped ends what an overrunning command started as well", async () => {
  // The grandchild holds the output pipe open: were it left alive, this would wait for its whole minute.
  const inner = "console.log('started'); setTimeout(() => {}, 60_000)";
  const outer = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(inner)}], { stdio: "inherit" }); setTimeout(() => {}, 60_000)`;
  const result = await runCapped(process.execPath, ["-e", outer], { capMs: 3_000 });
  assert.equal(result.timedOut, true);
  assert.ok(result.seconds < 30, `took ${result.seconds}s`);
  assert.match(result.output, /started/, "the grandchild was at work");
});

// Each spawned ci:local starts as a fresh top-level run, even inside ci:local.
function ciLocal(cache, out, extraEnv = {}) {
  const env = { ...process.env, KAIROS_CI_CACHE: cache, KAIROS_CI_MAX_LOAD: "100000", ...extraEnv };
  delete env.KAIROS_CI_BACKGROUND;
  return spawnSync(process.execPath, [script, "--no-wait", "--out", out], { encoding: "utf8", env, timeout: 120_000 });
}

test("a step that overruns its cap fails the run and names the step", (t) => {
  // The cap override makes the rust-host build the first casualty.
  // 30s so the clone and checkout still pass on a loaded machine (2026-11-18:
  // a 10s override killed the checkout under gate load before rust-host ran).
  // A stand-in cargo that never ends in time: the real build can take 5 s on a fast machine.
  // Windows starts no shell script as cargo, and ci:local clears the settings with which another program could play
  // it. There a cap that no program start can keep makes the clone the casualty; the cap is the same for every step.
  const [step, cap] = IS_WINDOWS ? ["clone", "0.01"] : ["rust-host", "30"];
  const bin = scratch(t);
  if (!IS_WINDOWS) writeFileSync(join(bin, "cargo"), "#!/bin/sh\nexec sleep 90\n", { mode: 0o755 });
  const run = ciLocal(scratch(t), scratch(t), { KAIROS_CI_MAX_STEP_SECONDS: cap, ...(IS_WINDOWS ? {} : { PATH: `${bin}:${process.env.PATH}` }) });
  assert.equal(run.status, 1);
  assert.ok(run.stdout.includes(`step "${step}" exceeded its ${cap}s cap`), run.stdout);
  assert.ok(run.stdout.includes(`failed step: ${step}`), run.stdout);
});

test("a rust host that cannot build fails the run at the rust-host step", (t) => {
  // git without cargo: the build can never start, so the run must fail there.
  const bin = scratch(t);
  if (!IS_WINDOWS) symlinkSync("/usr/bin/git", join(bin, "git"));
  // Git for Windows keeps nothing but Git's own programs in the folder of git.exe, so there that folder serves as it is.
  const run = ciLocal(scratch(t), scratch(t), { PATH: IS_WINDOWS ? dirname(findProgram("git")) : `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /rust-host/);
  assert.match(run.stdout, /failed step: rust-host/);
});
