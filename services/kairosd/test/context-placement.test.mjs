// Outline 1.5 in kairosd (KAI-088 lane 1): the Context group endpoints of M6 section 7 on a
// throwaway kairosd. data.place writes one line to the right scope file (0600), replays its
// receipt by command_id, turns duplicates, over-budget facts, and traversal targets into receipts,
// and its project stage leaves a scoped_placement usage event and a refreshed context_files row
// in kairos.db. context.read returns the placed line; the capture toggle needs no restart.
// Temp support directories only. SQLite is read through storage's own API after the daemon stops.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CONTEXT_HANDLER_MODULE, StorageFileIndex } from "@kairos/context";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { ksp } from "@kairos/ksp";
import { openStorage, uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { PLACEMENT_HANDLER_MODULE, PLACEMENT_USAGE_QUERY } from "../dist/context/store.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";
import { TEST_MODULE, meta } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { PROMPT_MAX_BYTES } from "@kairos/context";
import { USER_PROMPTS_QUERY } from "../dist/context/store.js";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";

const opts = { timeout: 120_000 };
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const file = (support, path) => join(support, ...path.split("/"));

/** Every client a test opened; stop() closes them first, because kairosd's stop waits for its connections. */
const open = new Set();

async function connect(support, token, role) {
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  open.add(c);
  const reply = await c.hello({ token, role, capabilities: [] });
  assert.equal(reply.ok, true, JSON.stringify(reply.error ?? null));
  return c;
}

/** Starts one running generation on a task, as a launched runtime would be, before kairosd starts. */
async function runningSession(support, task) {
  const storage = await openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE],
  });
  try {
    const args = { task_id: task.task_id, agent_id: null, provider: "generic", title: "Completion agent" };
    const session = (await storage.command("session.create", args, meta("session.create", args))).result;
    const key = { session_id: session.session_id, runtime_epoch: session.runtime_epoch };
    await storage.apply("session.apply_trigger", { ...key, trigger: { kind: "spawn_sent" }, pid: 4242 });
    await storage.apply("session.apply_trigger", { ...key, trigger: { kind: "host_running" }, pid: 4242 });
    return { ...key, agent_id: session.agent_id };
  } finally {
    await storage.close();
  }
}

async function boot(t, { running = false, migrationsDir, beforeStart } = {}) {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks: 3 });
  const running_ = running ? await runningSession(support, seed.tasks[0]) : null;
  if (beforeStart) await beforeStart(support);
  const traces = [];
  const tokens = new Map();
  let service = null;
  const daemon = await startDaemon({
    support,
    supportOverridden: true,
    version: "test",
    strictKsp: true,
    testNoContextWatch: true,
    runtimeTokens: { runtimeToken: (hash) => tokens.get(hash) ?? null },
    echo: (line) => traces.push(JSON.parse(line)),
    testContextService: (s) => (service = s),
    ...(migrationsDir === undefined ? {} : { migrationsDir }),
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const c of open) c.close();
    open.clear();
    daemon.stop();
    await daemon.stopped;
  };
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const ready = await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 });
      ready.client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const cli = await connect(support, token, "cli");
  return { support, seed, traces, tokens, token, cli, stop, running: running_, migrationsDir, service: () => service };
}

/** Runs a test body against a booted daemon and always stops it before the temp directory is removed. */
async function withDaemon(t, body, options) {
  const d = await boot(t, options);
  try {
    await body(d);
  } finally {
    await d.stop();
  }
}

/** Reads kairos.db through storage's reader after kairosd released it. */
async function readDb(support, { migrationsDir, taskId } = {}) {
  const storage = await openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [CONTEXT_HANDLER_MODULE, PLACEMENT_HANDLER_MODULE],
    ...(migrationsDir === undefined ? {} : { migrationsDir }),
  });
  try {
    return {
      usage: await storage.query(PLACEMENT_USAGE_QUERY, { limit: 100 }),
      files: await new StorageFileIndex(storage).all(),
      prompts: taskId === undefined ? [] : await storage.query(USER_PROMPTS_QUERY, { task_id: taskId, limit: 100 }),
    };
  } finally {
    await storage.close();
  }
}

async function place(c, body) {
  const response = await c.request("data.place", { command_id: uuidv7(), ...body });
  assert.equal(response.ok, true, JSON.stringify(response.error ?? null));
  return response.body;
}

test("data.place writes user, project and task facts (0600), replays by command_id, and records usage and index rows", opts, (t) => withDaemon(t, async ({ support, seed, cli, stop }) => {
  const project = seed.projects[0].project_id;
  const task = seed.tasks[0];
  const cases = [
    { scope: "user", target_id: "user", text: "the maintainer reviews agent reports in the terminal.", path: "user/data.md", limit: 2000 },
    { scope: "project", target_id: project, text: "This project builds with pnpm.", path: `projects/${project}/data.md`, limit: 3000 },
    { scope: "task", target_id: task.key, text: "QA runs on a throwaway support directory.", path: `tasks/${task.key}/data.md`, limit: 2000 },
  ];
  const placed = [];
  for (const c of cases) {
    const before = readFileSync(file(support, c.path), "utf8");
    const command_id = uuidv7();
    const receipt = await place(cli, { command_id, scope: c.scope, target_id: c.target_id, text: `  ${c.text} ` });
    assert.equal(receipt.outcome, "placed", JSON.stringify(receipt));
    assert.equal(receipt.stage, "project");
    assert.equal(receipt.code, null);
    assert.equal(receipt.added, true);
    assert.equal(receipt.path, c.path);
    assert.equal(receipt.limit_bytes, c.limit);
    assert.equal(receipt.item_id, command_id);
    assert.equal(receipt.receipt.replayed, false);
    const after = readFileSync(file(support, c.path), "utf8");
    assert.equal(after, before + `- ${c.text}\n`, "exactly one line appended, authored bytes untouched");
    assert.equal(receipt.file_bytes, Buffer.byteLength(after));
    if (!IS_WINDOWS) assert.equal(statSync(file(support, c.path)).mode & 0o777, 0o600); // Windows has no file modes: the support folder's access list keeps other accounts out (windows-acl.ts).
    placed.push({ ...c, command_id, receipt, sha: sha(after) });
  }

  // Retry with the same command_id: the original receipt, no second line.
  const first = placed[0];
  const again = await cli.request("data.place", { command_id: first.command_id, scope: "user", target_id: "user", text: `  ${first.text} ` });
  assert.equal(again.ok, true);
  const { receipt: replayReceipt, ...replayBody } = again.body;
  const { receipt: originalReceipt, ...originalBody } = first.receipt;
  assert.deepEqual(replayBody, originalBody);
  assert.equal(replayReceipt.replayed, true);
  assert.equal(replayReceipt.input_hash, originalReceipt.input_hash);
  assert.equal(readFileSync(file(support, first.path), "utf8").split(`- ${first.text}\n`).length, 2);
  // The same command_id with another body is an idempotency conflict, not a second effect.
  const conflict = await cli.request("data.place", { command_id: first.command_id, scope: "user", target_id: "user", text: "Another fact." });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "E_IDEMPOTENCY_CONFLICT");

  // A duplicate fact under a new command_id is a receipt with added:false.
  const duplicate = await place(cli, { scope: "user", target_id: "user", text: first.text });
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.code, "R_DUPLICATE");
  assert.equal(duplicate.added, false);

  // Over budget: an authored task file near 2,000 bytes rejects the next fact before any write.
  const full = seed.tasks[1];
  const fullPath = file(support, `tasks/${full.key}/data.md`);
  writeFileSync(fullPath, `# Notes\n${"x".repeat(1980)}\n`);
  const fullBefore = readFileSync(fullPath);
  const over = await place(cli, { scope: "task", target_id: full.key, text: "This fact does not fit in the task budget." });
  assert.equal(over.outcome, "rejected");
  assert.equal(over.stage, "budget");
  assert.equal(over.code, "R_BUDGET_EXCEEDED");
  assert.equal(over.limit_bytes, 2000);
  assert.ok(over.file_bytes > 2000);
  assert.deepEqual(readFileSync(fullPath), fullBefore);

  // Traversal targets and unknown scopes are receipts, never KSP errors, and write nothing.
  for (const [scope, target_id, code] of [
    ["task", "../user", "R_UNKNOWN_TARGET"],
    ["project", "..", "R_UNKNOWN_TARGET"],
    ["project", "%2e%2e%2fsecrets", "R_UNKNOWN_TARGET"],
    ["task", "/etc/passwd", "R_UNKNOWN_TARGET"],
    ["galaxy", "user", "R_UNKNOWN_SCOPE"],
  ]) {
    const r = await place(cli, { scope, target_id, text: "A fact that must not land." });
    assert.equal(r.outcome, "rejected", `${scope} ${target_id}`);
    assert.equal(r.code, code, `${scope} ${target_id}`);
    assert.equal(r.added, false);
  }
  // A symlinked scope file is refused by the write stage.
  const linked = seed.tasks[2];
  const outside = mkdtempSync(join(tmpdir(), "kd-out-"));
  t.after(() => removeFolder(outside));
  writeFileSync(join(outside, "victim.md"), "victim\n");
  const linkedPath = file(support, `tasks/${linked.key}/data.md`);
  rmSync(linkedPath);
  symlinkSync(join(outside, "victim.md"), linkedPath);
  const link = await place(cli, { scope: "task", target_id: linked.key, text: "Must not follow the link." });
  assert.equal(link.outcome, "failed");
  assert.equal(link.code, "R_PATH_SYMLINK");
  assert.equal(readFileSync(join(outside, "victim.md"), "utf8"), "victim\n");

  // context.read returns the placed lines with the file's hash and the scope limit.
  for (const p of placed) {
    const read = await cli.request("context.read", { scope: p.scope, target_id: p.target_id, kind: "facts" });
    assert.equal(read.ok, true, JSON.stringify(read.error ?? null));
    assert.equal(read.body.path, p.path);
    assert.ok(read.body.lines.includes(`- ${p.text}`));
    assert.equal(read.body.sha256, p.sha);
    assert.equal(read.body.bytes, statSync(file(support, p.path)).size);
    assert.equal(read.body.limit_bytes, p.limit);
  }
  const badScope = await cli.request("context.read", { scope: "galaxy", target_id: "user", kind: "facts" });
  assert.equal(badScope.error.code, "E_UNKNOWN_SCOPE");
  const badTarget = await cli.request("context.read", { scope: "task", target_id: "NOPE-404", kind: "facts" });
  assert.equal(badTarget.error.code, "E_UNKNOWN_TARGET");
  const badProject = await cli.request("context.read", { scope: "project", target_id: "..", kind: "facts" });
  assert.equal(badProject.error.code, "E_UNKNOWN_TARGET");

  await stop();
  const db = await readDb(support);
  // Every placed fact left one scoped_placement usage event; rejections and replays left none.
  assert.equal(db.usage.length, placed.length);
  for (const [i, p] of placed.entries()) {
    const row = db.usage[i];
    const detail = JSON.parse(row.component_detail_json);
    assert.equal(row.component, "scoped_placement");
    assert.equal(row.scope, p.scope);
    assert.equal(row.characters, [...p.text].length);
    assert.equal(row.task_id, p.scope === "task" ? task.task_id : null);
    assert.deepEqual(detail, { scope: p.scope, target_id: p.receipt.target_id, characters: [...p.text].length, estimated_input_tokens: Math.floor(([...p.text].length + 2) / 4), added: true, receipt_code: "R_PLACED" });
    assert.ok(!JSON.stringify(row).includes(p.text), "no fact text in analytics");
    // The touched path's index row follows the disk.
    const indexed = db.files.find((f) => f.path === p.path);
    assert.ok(indexed, p.path);
    assert.equal(indexed.sha256, p.sha);
    assert.equal(indexed.bytes, statSync(file(support, p.path)).size);
  }
}));

test("data.place and context.read resolve a former task key into the current task folder", opts, (t) => withDaemon(t, async ({ support, cli }) => {
  const placed = await place(cli, { scope: "task", target_id: "ecc-005", text: "An old key still names the same task." });
  assert.equal(placed.outcome, "placed");
  assert.equal(placed.target_id, "ECX-005");
  assert.equal(placed.path, "tasks/ECX-005/data.md");
  assert.ok(readFileSync(file(support, "tasks/ECX-005/data.md"), "utf8").includes("- An old key still names the same task.\n"));
  const read = await cli.request("context.read", { scope: "task", target_id: "ECC-005", kind: "facts" });
  assert.equal(read.ok, true, JSON.stringify(read.error ?? null));
  assert.equal(read.body.path, "tasks/ECX-005/data.md");
  assert.ok(read.body.lines.includes("- An old key still names the same task."));
}, { beforeStart: async (support) => {
  const storage = await openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE],
  });
  try {
    const projectId = uuidv7();
    for (const [name, args] of [
      ["project.setup", { project_id: projectId, name: "ECC", task_prefix: "ECC" }],
      ["task.create", { project_id: projectId, title: "Alias task", key: "ECC-005" }],
      ["project.update", { project_id: projectId, task_prefix: "ECX", rekey: true }],
    ]) await storage.command(name, args, meta(name, args));
  } finally {
    await storage.close();
  }
} }));

test("data.place and context.read accept the report token only; data.ensure is desktop and cli only and replays", opts, (t) => withDaemon(t, async ({ support, seed, tokens, cli }) => {
  const task = seed.tasks[0];
  const agent = seed.agents[0];
  const binding = (kind) => ({ kind, task_id: task.task_id, agent_id: agent.agent_id, session_id: uuidv7(), runtime_epoch: 1 });
  tokens.set(sha("report-token-fixture"), binding("report"));
  tokens.set(sha("hook-token-fixture"), binding("hook"));
  const report = await connect(support, "report-token-fixture", "hook");
  const hook = await connect(support, "hook-token-fixture", "hook");

  const placed = await place(report, { scope: "task", target_id: task.key, text: "Placed through the report token." });
  assert.equal(placed.outcome, "placed");
  const read = await report.request("context.read", { scope: "task", target_id: task.key, kind: "facts" });
  assert.ok(read.body.lines.includes("- Placed through the report token."));
  const refused = await hook.request("data.place", { command_id: uuidv7(), scope: "task", target_id: task.key, text: "Hook tokens may not place." });
  assert.equal(refused.error.code, "E_RUNTIME_TOKEN");
  const refusedRead = await hook.request("context.read", { scope: "task", target_id: task.key, kind: "facts" });
  assert.equal(refusedRead.error.code, "E_RUNTIME_TOKEN");
  const ensureByHook = await report.request("data.ensure", { command_id: uuidv7() });
  assert.equal(ensureByHook.error.code, "E_ROLE_FORBIDDEN");

  // data.ensure recreates a deleted user file and an orphan temp from a dead writer goes.
  rmSync(file(support, "user/data.md"));
  const orphan = file(support, "user/.data.md.999999.1.tmp");
  writeFileSync(orphan, "partial");
  const command_id = uuidv7();
  const ensured = await cli.request("data.ensure", { command_id });
  assert.equal(ensured.ok, true, JSON.stringify(ensured.error ?? null));
  assert.ok(ensured.body.created.includes("user/data.md"));
  assert.ok(ensured.body.existing.includes(`tasks/${task.key}/data.md`));
  if (!IS_WINDOWS) assert.equal(statSync(file(support, "user/data.md")).mode & 0o777, 0o600);
  if (!IS_WINDOWS) assert.equal(statSync(support).mode & 0o777, 0o700);
  assert.throws(() => statSync(orphan), { code: "ENOENT" });
  const replay = await cli.request("data.ensure", { command_id });
  assert.deepEqual(replay.body.created, ensured.body.created);
  assert.equal(replay.body.receipt.replayed, true);
  // Existing facts are never changed by ensure.
  assert.ok(readFileSync(file(support, `tasks/${task.key}/data.md`), "utf8").includes("- Placed through the report token.\n"));
}));

test("M6-C11 at the daemon: capture off skips captured items, explicit data.place still writes, and on resumes, with no restart", opts, (t) => withDaemon(t, async ({ support, seed, cli, traces, service }) => {
  const task = seed.tasks[0];
  const item = (n) => ({ item_id: `capture-${n}`, source: "agent_event", origin: "agent", text: `Captured fact ${n}.`, context: { task_id: task.key, project_id: task.project_id, agent_id: null } });
  const receipts = () => traces.filter((line) => line.event === "context.capture_receipt");

  writeFileSync(join(support, "settings.json"), JSON.stringify({ "capture.enabled": false }));
  service().capture(item(1));
  await service().drain();
  assert.deepEqual(receipts().map((r) => [r.item_id, r.stage, r.outcome, r.code]), [["capture-1", "gate", "skipped", "R_CAPTURE_OFF"]]);
  const explicit = await place(cli, { scope: "task", target_id: task.key, text: "Explicit placement works with capture off." });
  assert.equal(explicit.outcome, "placed");

  writeFileSync(join(support, "settings.json"), JSON.stringify({ "capture.enabled": true }));
  service().capture(item(2));
  await service().drain();
  // Past the gate: kairosd's provisional production classify (placement-v1, KAI-088 lane 3) places it.
  assert.deepEqual(receipts().at(-1) && [receipts().at(-1).item_id, receipts().at(-1).placer_id, receipts().at(-1).stage, receipts().at(-1).outcome], ["capture-2", "placement-v1-provisional", "project", "placed"]);
  assert.ok(readFileSync(file(support, `tasks/${task.key}/data.md`), "utf8").includes("- Captured fact 2.\n"));

  // A malformed settings file fails closed: the item is skipped, not captured.
  writeFileSync(join(support, "settings.json"), "{not json");
  service().capture(item(3));
  await service().drain();
  assert.deepEqual([receipts().at(-1).item_id, receipts().at(-1).code], ["capture-3", "R_CAPTURE_OFF"]);
}));

test("agent.report kind completion: report token only, 64 KiB cap, replay by command_id, and the summary reaches the capture feed", opts, (t) => withDaemon(t, async ({ support, seed, tokens, traces, running }) => {
  const task = seed.tasks[0];
  const agent = { agent_id: running.agent_id, runtime: { session_id: running.session_id, runtime_epoch: running.runtime_epoch } };
  const binding = (kind) => ({ kind, task_id: task.task_id, agent_id: agent.agent_id, session_id: agent.runtime.session_id, runtime_epoch: agent.runtime.runtime_epoch });
  tokens.set(sha("completion-report-token"), binding("report"));
  tokens.set(sha("completion-hook-token"), binding("hook"));
  const report = await connect(support, "completion-report-token", "hook");
  const hook = await connect(support, "completion-hook-token", "hook");
  // The evidence lives in the task's M6 folder, one of the two containment roots.
  writeFileSync(file(support, `tasks/${task.key}/evidence.txt`), "ci:quick passed\n");
  const body = (extra = {}) => ({
    kind: "completion", command_id: uuidv7(), session_id: agent.runtime.session_id, runtime_epoch: agent.runtime.runtime_epoch,
    claimed_outcome: "Context endpoints are served and the daemon tests pass.", validation_artifacts: [{ path: "evidence.txt" }], remaining_risks: [], ...extra,
  });

  const byHook = await hook.request("agent.report", body());
  assert.equal(byHook.error.code, "E_RUNTIME_TOKEN");
  const tooBig = await report.request("agent.report", body({ remaining_risks: ["x".repeat(66_000)] }));
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.error.code, "E_INVALID_ARGUMENT");

  const first = body();
  const done = await report.request("agent.report", first);
  assert.equal(done.ok, true, JSON.stringify(done.error ?? null));
  assert.equal(done.body.kind, "completion");
  assert.equal(done.body.verified, true, JSON.stringify(done.body.failing_rules));
  // With no PTY host, startup recovery leaves the seeded generation `sleeping`, so the verified claim is
  // stored without a state change; the running-to-completed transition is attention-completion.test.mjs's.
  assert.equal(typeof done.body.state, "string");
  assert.equal(done.body.receipt.replayed, false);
  const again = await report.request("agent.report", first);
  assert.equal(again.body.completion_id, done.body.completion_id);
  assert.equal(again.body.receipt.replayed, true);

  // An unverified claim is stored, not refused, and also reaches capture.
  const claim = await report.request("agent.report", body({ validation_artifacts: [{ path: "../../outside.txt" }] }));
  assert.equal(claim.ok, true, JSON.stringify(claim.error ?? null));
  assert.equal(claim.body.verified, false);

  // Each fresh completion (not the replay) went to the capture feed as an agent event.
  const fed = async () => traces.filter((line) => line.event === "context.capture_receipt" && String(line.item_id).startsWith("completion:"));
  const deadline = Date.now() + 5_000;
  while ((await fed()).length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual((await fed()).map((r) => r.item_id).sort(), [`completion:${done.body.completion_id}`, `completion:${claim.body.completion_id}`].sort());
}, { running: true }));

const pending = migrationsWithPending();
test.after(() => pending.cleanup());

test("recordUserPrompt stores prompts while capture.store_user_prompts is on, capped by UTF-8 bytes, read per call with no restart", opts, (t) => withDaemon(t, async ({ support, seed, service, stop, running }) => {
  const task = seed.tasks[0];
  const base = { session_id: running.session_id, runtime_epoch: running.runtime_epoch, agent_id: running.agent_id, task_id: task.task_id, project_id: task.project_id, provider: "codex", received_at: Date.now(), truncated: false };
  const settings = (value) => writeFileSync(join(support, "settings.json"), value === undefined ? "{}" : JSON.stringify({ "capture.store_user_prompts": value }));

  settings(undefined); // Missing key: on, the default.
  assert.deepEqual(await service().recordUserPrompt({ ...base, text: "Fix the sidebar spacing." }), { stored: true });
  settings(false);
  assert.deepEqual(await service().recordUserPrompt({ ...base, text: "Not stored while off." }), { stored: false });
  writeFileSync(join(support, "settings.json"), "{broken");
  assert.deepEqual(await service().recordUserPrompt({ ...base, text: "Not stored while malformed." }), { stored: false });
  settings(true);
  const cjk = "漢".repeat(61_440); // 184,320 bytes: a character limit would let it through.
  assert.deepEqual(await service().recordUserPrompt({ ...base, text: cjk }), { stored: true });
  const emoji = "🙂".repeat(20_000); // 80,000 bytes, 40,000 UTF-16 units.
  assert.deepEqual(await service().recordUserPrompt({ ...base, text: emoji, truncated: true }), { stored: true });

  await stop();
  const { prompts } = await readDb(support, { migrationsDir: pending.dir, taskId: task.task_id });
  assert.deepEqual(prompts.map((p) => [p.text.slice(0, 8), p.truncated]), [["Fix the ", 0], ["漢漢漢漢漢漢漢漢", 1], ["🙂🙂🙂🙂", 1]]);
  for (const p of prompts) {
    assert.ok(p.bytes <= PROMPT_MAX_BYTES, `${p.bytes} bytes`);
    assert.equal(p.bytes, Buffer.byteLength(p.text, "utf8"));
    assert.equal(p.sha256, sha(Buffer.from(p.text, "utf8")));
    assert.ok(p.text.isWellFormed());
    assert.equal(p.session_id, running.session_id);
    assert.equal(p.provider, "codex");
  }
  assert.equal(prompts[1].bytes, 61_440);
  assert.equal(prompts[2].bytes, 61_440);
}, { running: true, migrationsDir: pending.dir }));

test("KAI-187: project scope with the All project's ID reads and writes user/data.md, and All gets no project folder", opts, (t) => withDaemon(t, async ({ support, seed, cli }) => {
  const all = seed.builtIn[0].project_id;
  const before = readFileSync(file(support, "user/data.md"), "utf8");
  const receipt = await place(cli, { scope: "project", target_id: all, text: "the maintainer prefers short status lines." });
  assert.equal(receipt.outcome, "placed");
  assert.equal(receipt.scope, "user");
  assert.equal(receipt.path, "user/data.md");
  assert.equal(readFileSync(file(support, "user/data.md"), "utf8"), before + "- the maintainer prefers short status lines.\n");
  const read = await cli.request("context.read", { scope: "project", target_id: all, kind: "facts" });
  assert.equal(read.ok, true, JSON.stringify(read.error ?? null));
  assert.equal(read.body.path, "user/data.md");
  assert.ok(read.body.lines.includes("- the maintainer prefers short status lines."));
  assert.throws(() => statSync(file(support, `projects/${all}`)), /ENOENT/, "All has no project folder");
}));

test("KAI-240: a full scope file says how full it is and how many entries were refused since when, and stores no refused text", opts, (t) => withDaemon(t, async ({ support, seed, cli, traces }) => {
  const task = seed.tasks[1];
  const path = file(support, `tasks/${task.key}/data.md`);
  const read = async (scope, target_id) => {
    const response = await cli.request("context.read", { scope, target_id, kind: "facts" });
    assert.equal(response.ok, true, JSON.stringify(response.error ?? null));
    return response.body;
  };
  assert.equal("full" in (await read("task", task.key)), false, "a file with room carries no notice");

  // Full, nothing refused yet.
  writeFileSync(path, `# Notes\n${"x".repeat(1900)}\n`);
  const quiet = (await read("task", task.key)).full;
  assert.deepEqual([quiet.refused, quiet.since, quiet.last_at], [0, null, null]);
  assert.match(quiet.text, /^This task's data file is full: 1,909 of 2,000 bytes used\. No entry was refused yet/);

  // Two refusals, one of them retried with its own command_id: the retry is not a third.
  const secret = "The refused zebra entry must never be stored anywhere by Kairos, and it is long enough that the rest of this file cannot hold it.";
  const command_id = uuidv7();
  const first = await place(cli, { command_id, scope: "task", target_id: task.key, text: secret });
  assert.equal(first.code, "R_BUDGET_EXCEEDED");
  await place(cli, { command_id, scope: "task", target_id: task.key, text: secret });
  await place(cli, { scope: "task", target_id: task.key, text: `${secret} Again.` });
  const body = await read("task", task.key);
  assert.equal(body.full.refused, 2);
  assert.equal(body.full.since, first.receipt.committed_at);
  assert.ok(body.full.last_at >= body.full.since);
  assert.match(body.full.text, /^This task's data file is full: 1,909 of 2,000 bytes used\. Kairos refused 2 new entries since \d{4}-\d\d-\d\d\. /);
  assert.equal(body.bytes, 1909, "nothing was written or removed");
  assert.equal("full" in (await read("task", seed.tasks[0].key)), false, "another file is not marked");

  // An entry that still fits does not restart the count: the file never had real room.
  assert.equal((await place(cli, { scope: "task", target_id: task.key, text: "Short one." })).outcome, "placed");
  assert.equal((await read("task", task.key)).full.refused, 2);

  // Cleaned up: no notice. Filled again after an entry was placed into the room: a new count.
  writeFileSync(path, "");
  assert.equal("full" in (await read("task", task.key)), false);
  assert.equal((await place(cli, { scope: "task", target_id: task.key, text: "There is room now." })).outcome, "placed");
  writeFileSync(path, `${"x".repeat(1990)}\n`);
  assert.equal((await read("task", task.key)).full.refused, 0);

  // A project, and the user file through the All project.
  const project = seed.projects[0].project_id;
  writeFileSync(file(support, `projects/${project}/data.md`), `${"x".repeat(2990)}\n`);
  assert.match((await read("project", project)).full.text, /^This project's data file is full: 2,991 of 3,000/);
  writeFileSync(file(support, "user/data.md"), `${"x".repeat(1990)}\n`);
  assert.match((await read("project", seed.builtIn[0].project_id)).full.text, /^Your user data file is full: 1,991 of 2,000/);

  // No refused text in the traces, the log, or the database files.
  assert.ok(!JSON.stringify(traces).includes("zebra"));
  for (const dir of ["logs", "data"]) {
    for (const name of readdirSync(join(support, dir))) {
      if (statSync(join(support, dir, name)).isFile()) assert.equal(readFileSync(join(support, dir, name)).includes("zebra"), false, `${dir}/${name}`);
    }
  }
}));

test("KAI-240: a refused entry too big for a file that still has some room is shown until the file changes", opts, (t) => withDaemon(t, async ({ support, seed, cli }) => {
  const task = seed.tasks[1];
  const path = file(support, `tasks/${task.key}/data.md`);
  writeFileSync(path, `${"x".repeat(1699)}\n`);
  utimesSync(path, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const refused = await place(cli, { scope: "task", target_id: task.key, text: "\u6f22".repeat(150) });
  assert.equal(refused.code, "R_BUDGET_EXCEEDED", "150 three-byte characters need 453 bytes; 300 are left");
  const read = () => cli.request("context.read", { scope: "task", target_id: task.key, kind: "facts" });
  assert.equal((await read()).body.full.refused, 1);
  writeFileSync(path, `${"x".repeat(1000)}\n`);
  utimesSync(path, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
  assert.equal("full" in (await read()).body, false);
}));
