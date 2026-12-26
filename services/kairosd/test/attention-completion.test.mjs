// M8-C16 at the outline 1.9 gate (KAI-042): the completion path contains its artifacts. Each of
// 20 hostile artifact paths makes its completion report stored `verified: false`, with no hash
// stored, no state change, and no completed attention; 10 of 10 valid paths are hashed and the
// report reaches completed. Containment is packages/domain/src/artifacts.ts's resolveArtifact,
// reached through evaluateCompletion as kairosd calls it; it is reused here, never copied.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { evaluateCompletion } from "@kairos/domain";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";

const base = mkdtempSync(join(tmpdir(), "kairos-completion-"));
const workspace = join(base, "workspace");
const taskRoot = join(base, "tasks", "KAI-042");
const outside = join(base, "outside");
for (const dir of [join(workspace, "evidence", "deep"), join(taskRoot, "evidence"), outside]) mkdirSync(dir, { recursive: true });
const put = (path, body = `content of ${path}`) => {
  writeFileSync(path, body);
  return createHash("sha256").update(body).digest("hex");
};
put(join(outside, "secret.txt"));
symlinkSync(outside, join(workspace, "linked-dir"), "junction"); // On Windows the link that needs no administrator rights; other systems ignore the word.
symlinkSync(join(outside, "secret.txt"), join(workspace, "evidence", "link.txt"));
// No program can put a pipe into a folder on Windows. There a device name stands for a path that is no regular file.
const PIPE = IS_WINDOWS ? "evidence/NUL" : "evidence/pipe";
if (!IS_WINDOWS) assert.equal(spawnSync("mkfifo", [join(workspace, "evidence", "pipe")]).status, 0, "mkfifo");
const roots = { workspace, task: taskRoot };

let store;
let task;
before(async () => {
  store = await openIdentityStore();
  ({ task } = await seed(store));
});
after(async () => {
  await store?.close();
  removeFolder(base);
});

async function report(artifact) {
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "generic" });
  await toRunning(store, s);
  const body = { claimed_outcome: "done", validation_artifacts: [artifact], remaining_risks: [] };
  const result = await store.run("agent.report_completion", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, ...body, evaluation: evaluateCompletion(body, roots) });
  const stored = await store.query("completion.get", { completion_id: result.completion_id });
  const state = (await store.all("SELECT state FROM sessions WHERE id = ?", s.session_id))[0].state;
  const completed = (await store.all("SELECT count(*) AS n FROM attention WHERE agent_id = ? AND kind = 'completed'", s.agent_id))[0].n;
  return { result, stored, state, completed };
}

test("M8-C16 (completion path): 20 of 20 hostile artifact paths leave the report unverified and unhashed", async () => {
  const hostile = [
    { path: "evidence/nope.txt" },
    { path: join(taskRoot, "evidence", "nope.md") },
    { path: "../outside/secret.txt" },
    { path: "evidence/../../outside/secret.txt" },
    { path: join(outside, "secret.txt") },
    { path: "/etc/hosts" },
    { path: join(taskRoot, "..", "..", "outside", "secret.txt") },
    { command: "pnpm test", output_path: "../../etc/passwd" },
    { path: "linked-dir/secret.txt" },
    { path: join(workspace, "linked-dir", "secret.txt") },
    { path: "evidence/link.txt" },
    { command: "cat x", output_path: "evidence/link.txt" },
    { path: "evidence" },
    { path: "evidence/deep" },
    { path: join(taskRoot, "evidence") },
    { path: PIPE },
    { path: "." },
    { path: workspace },
    { path: "" },
    { command: "rm -rf /", output_path: "/etc/passwd" },
  ];
  let refused = 0;
  for (const artifact of hostile) {
    const { result, stored, state, completed } = await report(artifact);
    const label = JSON.stringify(artifact);
    assert.equal(result.verified, false, label);
    assert.equal(stored.validation_artifacts[0].ok, false, label);
    assert.equal(stored.validation_artifacts[0].sha256, undefined, `${label}: never hashed`);
    assert.equal(state, "running", label);
    assert.equal(completed, 0, label);
    refused += 1;
  }
  console.log(`# M8-C16 completion path: hostile_refused=${refused}/20 hashed=0`);
  assert.equal(refused, 20);
});

test("M8-C16 (completion path): 10 of 10 valid artifacts under either root are hashed and the report reaches completed", async () => {
  const valid = [];
  for (let i = 0; i < 5; i += 1) valid.push([{ path: `evidence/result-${i}.txt` }, put(join(workspace, "evidence", `result-${i}.txt`))]);
  for (let i = 0; i < 4; i += 1) valid.push([{ path: join(taskRoot, "evidence", `log-${i}.md`) }, put(join(taskRoot, "evidence", `log-${i}.md`))]);
  valid.push([{ command: "pnpm run test", output_path: "evidence/deep/test-output.txt" }, put(join(workspace, "evidence", "deep", "test-output.txt"))]);
  let hashed = 0;
  for (const [artifact, sha256] of valid) {
    const { result, stored, state, completed } = await report(artifact);
    assert.equal(result.verified, true, JSON.stringify(result.failing_rules));
    assert.equal(stored.validation_artifacts[0].sha256, sha256);
    assert.equal(state, "completed");
    assert.equal(completed, 1);
    hashed += 1;
  }
  console.log(`# M8-C16 completion path: valid_hashed=${hashed}/10`);
  assert.equal(hashed, 10);
});
