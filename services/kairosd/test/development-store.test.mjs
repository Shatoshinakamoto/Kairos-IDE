// KAI-110 lane 1: kairosd's DevelopmentStore, the file-backed parts of Focus Queue's
// DevelopmentProcessTests (ensureCreatesFile) plus the spec's storage rules: per-file lock,
// atomic 0600 write, 0700 folder creation, symlink refusal, malformed-never-overwritten, and
// skipped no-op writes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addModule, link, setStepStatus } from "@kairos/domain/development";
import { createDevelopmentStore, DevelopmentStorageRedirected } from "../dist/development/store.js";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";

function fixture(t) {
  const support = mkdtempSync(join(tmpdir(), "kd-dev-"));
  t.after(() => removeFolder(support));
  const writes = [];
  const store = createDevelopmentStore({ support, written: (w) => writes.push(w) });
  return { support, store, writes, id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708101" };
}

test("ensureCreatesFile: mutate creates development.json beside plan.md, 0600 in a 0700 folder; state is kept", async (t) => {
  const { support, store, writes, id } = fixture(t);
  assert.equal(await store.load(id), null);
  const process = await store.mutate(id, () => {});
  assert.ok(process.enabled && process.currentPhase === "planning");
  const file = join(support, "projects", id, "development.json");
  if (!IS_WINDOWS) assert.equal(statSync(file).mode & 0o777, 0o600); // Windows has no file modes: the support folder's access list keeps other accounts out (windows-acl.ts).
  if (!IS_WINDOWS) assert.equal(statSync(join(support, "projects", id)).mode & 0o777, 0o700);
  assert.equal(store.projectDir(id), join(support, "projects", id));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].created, true);
  await store.mutate(id, (p) => setStepStatus(p, "concept", "done"));
  const kept = await store.mutate(id, () => {});
  assert.equal(kept.steps.concept.status, "done");
  assert.equal(writes.length, 2, "the no-op second ensure wrote nothing");
  assert.deepEqual(readdirSync(join(support, "projects", id)), ["development.json"], "no temp files left behind");
});

test("a mutation that changes nothing writes nothing; a refused mutation leaves the file as it was", async (t) => {
  const { support, store, id } = fixture(t);
  await store.mutate(id, (p) => addModule(p, "Core"));
  const file = join(support, "projects", id, "development.json");
  const before = readFileSync(file, "utf8");
  const mtime = statSync(file).mtimeMs;
  await store.mutate(id, (p) => { p.enabled = true; });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal(statSync(file).mtimeMs, mtime);
  await assert.rejects(store.mutate(id, (p) => link(p, "KAI-1", "nope")), (e) => e.code === "unknown_step");
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a malformed file throws and is never overwritten", async (t) => {
  const { support, store, id } = fixture(t);
  mkdirSync(join(support, "projects", id), { recursive: true });
  const file = join(support, "projects", id, "development.json");
  writeFileSync(file, '{"enabled": "yes"}');
  await assert.rejects(store.load(id), (e) => e.code === "malformed_file");
  await assert.rejects(store.mutate(id, (p) => { p.enabled = true; }), (e) => e.code === "malformed_file");
  assert.equal(readFileSync(file, "utf8"), '{"enabled": "yes"}');
});

test("a symlinked project folder or file is refused", async (t) => {
  const { support, store, id } = fixture(t);
  const elsewhere = mkdtempSync(join(tmpdir(), "kd-dev-elsewhere-"));
  t.after(() => removeFolder(elsewhere));
  mkdirSync(join(support, "projects"), { recursive: true });
  symlinkSync(elsewhere, join(support, "projects", id));
  await assert.rejects(store.mutate(id, () => {}), DevelopmentStorageRedirected);
  assert.deepEqual(readdirSync(elsewhere), []);
  const other = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708102";
  mkdirSync(join(support, "projects", other));
  writeFileSync(join(elsewhere, "target.json"), "{}");
  symlinkSync(join(elsewhere, "target.json"), join(support, "projects", other, "development.json"));
  await assert.rejects(store.load(other), DevelopmentStorageRedirected);
  await assert.rejects(store.mutate(other, () => {}), DevelopmentStorageRedirected);
  assert.ok(lstatSync(join(support, "projects", other, "development.json")).isSymbolicLink());
  assert.equal(readFileSync(join(elsewhere, "target.json"), "utf8"), "{}");
});

test("concurrent mutations serialize under the per-file lock and none is lost", async (t) => {
  const { store, id } = fixture(t);
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.mutate(id, async (p) => {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 5));
    addModule(p, `Module ${i}`);
  })));
  const process = await store.load(id);
  assert.equal(process.modules.length, 20);
  assert.equal(new Set(process.modules.map((m) => m.id)).size, 20);
});
