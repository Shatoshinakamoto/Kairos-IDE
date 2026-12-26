// KAI-105: the Kimi binding hands the transcript driver the Kimi home and selects the 2.8 entry.
// A fake binary prints the version, so no real Kimi runs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { kimiBinding } from "../dist/launch/kimi.js";
import { fakeProgram } from "./fake-program.mjs";

function fakeKimi(version) {
  const dir = mkdtempSync(join(tmpdir(), "fake-kimi-"));
  const bin = fakeProgram(join(dir, "kimi"), `console.log("${version}")`);
  return { bin, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const input = (bin) => ({ session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1, cwd: "/tmp", options: { binary: bin } });

test("prepare names the Kimi home: KIMI_CODE_HOME when set, else ~/.kimi-code", async (t) => {
  const { bin, done } = fakeKimi("2.8.1");
  t.after(done);
  const env = { PATH: "/usr/bin:/bin", HOME: "/Users/someone" };
  const plain = await kimiBinding({ env }).prepare(input(bin));
  assert.equal(plain.provider_home, join("/Users/someone", ".kimi-code"));
  assert.equal(plain.version, "2.8.1");
  assert.equal(plain.entry.version_range, ">=2.8.1 <2.9.0");
  assert.ok(plain.entry && kimiBinding({ env }).adapter.transcriptSource(plain.entry), "2.8.1 launches read the wire log");
  const custom = await kimiBinding({ env: { ...env, KIMI_CODE_HOME: "/Volumes/k/kimi" } }).prepare(input(bin));
  assert.equal(custom.provider_home, "/Volumes/k/kimi");
});

test("an unreviewed Kimi version gets no transcript source (manifest rule 2)", async (t) => {
  const { bin, done } = fakeKimi("2.11.0");
  t.after(done);
  const prepared = await kimiBinding({ env: { PATH: "/usr/bin:/bin", HOME: "/Users/someone" } }).prepare(input(bin));
  assert.equal(prepared.entry.adapter, "generic-pty");
  assert.equal(kimiBinding({ env: {} }).adapter.transcriptSource(prepared.entry), null);
});

test("KAI-242: an effort Kimi's own config lists launches; any other is refused", async (t) => {
  const { bin, done } = fakeKimi("2.8.1");
  const home = mkdtempSync(join(tmpdir(), "kimi-home-"));
  t.after(() => { done(); rmSync(home, { recursive: true, force: true }); });
  writeFileSync(join(home, "config.toml"), '[models."kimi-code/k4"]\nsupport_efforts = [ "low", "medium" ]\n');
  const prepare = (effort) => { const i = input(bin); return kimiBinding({ env: { PATH: "/usr/bin:/bin", KIMI_CODE_HOME: home } }).prepare({ ...i, options: { ...i.options, effort } }); };
  for (const effort of ["medium", "max"]) assert.deepEqual((await prepare(effort)).env.KIMI_MODEL_THINKING_EFFORT, { literal: effort });
  await assert.rejects(prepare("hyper"), /must be one of low, high, max, medium/);
});
