// Release builds ignore kairosd's test-only --test-identity-seed (KAI-033, KAI-021 follow-up;
// the outline 5.x rule for the app's probe hooks such as KAIROS_PROBE_REPORT). The build-time
// flag lives in src/build-flags.ts; scripts/release-flags.mjs turns it off in dist/. Each case
// stages kairosd exactly as the survival harness does, so the copy under test is a whole build.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { removeFolder } from "../../../conformance/lib/system.mjs";
import { socketPath, tempSupport } from "./helpers.mjs";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const SEED = fileURLToPath(new URL("./fixtures/identity-seed.json", import.meta.url));
const { stageKairosd } = await import(new URL("../../../conformance/survival/launchd.mjs", import.meta.url).href);
const { applyReleaseFlags } = await import(new URL("../scripts/release-flags.mjs", import.meta.url).href);
const opts = { timeout: 60_000 };

function stage(t, { release }) {
  const dir = mkdtempSync(join(tmpdir(), "kr-"));
  t.after(() => removeFolder(dir));
  const main = stageKairosd(REPO, join(dir, "kairosd"));
  if (release) applyReleaseFlags(join(dir, "kairosd", "dist"));
  return { main, dist: join(dir, "kairosd", "dist") };
}

/** Starts a staged kairosd, waits for ready, and returns its trace and token. */
async function startStaged(t, main, args) {
  const support = tempSupport(t);
  const env = { ...process.env, KAIROS_KSP_STRICT: "1" };
  delete env.KAIROS_PTY_BIN; // No host: this row is about startup flags only.
  delete env.KAIROS_PTY_LAUNCHD_LABEL;
  const child = spawn(process.execPath, [main, "--support", support, ...args], { stdio: ["ignore", "ignore", "pipe"], env });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => child.on("exit", resolve));
  t.after(async () => {
    child.kill("SIGTERM");
    await exited;
  });
  const trace = () => stderr.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const deadline = performance.now() + 15_000;
  while (!trace().some((l) => l.event === "startup.step" && l.step === 9)) {
    if (child.exitCode !== null) throw new Error(`staged kairosd exited ${child.exitCode}: ${stderr}`);
    if (performance.now() > deadline) throw new Error(`staged kairosd never reached ready: ${stderr}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  return { support, trace };
}

async function reportHello(support) {
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  const hello = await c.hello({ token: "fixture-report-token-0", role: "hook", capabilities: [] });
  c.close();
  return hello;
}

test("a development build honours --test-identity-seed: a fixture report token reaches active (the control)", opts, async (t) => {
  const { main } = stage(t, { release: false });
  const { support, trace } = await startStaged(t, main, ["--test-identity-seed", SEED]);
  assert.equal((await reportHello(support)).ok, true);
  assert.equal(trace().some((l) => l.event === "startup.test_hooks_ignored"), false);
});

test("a release build ignores --test-identity-seed: the same fixture token gets E_AUTH, and startup says the hook was ignored", opts, async (t) => {
  const { main } = stage(t, { release: true });
  const { support, trace } = await startStaged(t, main, ["--test-identity-seed", SEED]);
  const hello = await reportHello(support);
  assert.equal(hello.error?.code, "E_AUTH", "no runtime token source exists in a release build");
  const ignored = trace().find((l) => l.event === "startup.test_hooks_ignored");
  assert.deepEqual(ignored?.flags, ["--test-identity-seed"]);
  assert.equal(JSON.stringify(trace()).includes(SEED), false, "the seed path is never read or echoed");
});

test("the release step changes exactly the flag line, and refuses a file it does not recognise", (t) => {
  const { dist } = stage(t, { release: false });
  const file = join(dist, "build-flags.js");
  const before = readFileSync(file, "utf8");
  applyReleaseFlags(dist);
  const after = readFileSync(file, "utf8");
  assert.equal(after, before.replace("{ testHooks: true }", "{ testHooks: false }"));
  assert.throws(() => applyReleaseFlags(dist), /exactly once; refusing/, "a second run, or an edited flag line, fails loudly");
  assert.equal(readFileSync(file, "utf8"), after, "and leaves the file as it was");
});
