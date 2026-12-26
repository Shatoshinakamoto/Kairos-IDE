// Outline 1.4 wired into the daemon (KAI-039 F3, M6 section 8): a running kairosd creates the B2
// layout from M5 identity at startup, keeps the path-and-hash index in kairos.db, and rescans on
// startup, client reconnect, and watcher gaps. Temp support directories only. Only packages/storage
// opens SQLite (M5-C9), so mid-run checks read kairosd's `context.rescan` trace, and index rows are
// read through the storage API after the daemon has stopped.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CONTEXT_HANDLER_MODULE, StorageFileIndex } from "@kairos/context";
import { ksp } from "@kairos/ksp";
import { openStorage, uuidv7 } from "@kairos/storage";
import { createLaunchContextSource } from "../dist/launch/context.js";
import { socketPath, startKairosd, startReady, tempSupport } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const opts = { timeout: 120_000 };
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, fn, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(40);
  }
}

const rescans = (proc) => proc.trace().filter((line) => line.event === "context.rescan");
const events = (proc, name) => proc.trace().filter((line) => line.event === name);
const sawFlag = (proc, path, flag) => rescans(proc).some((r) => r.flagged_paths.some((f) => f.path === path && f.flags.includes(flag)));
const abs = (support, path) => join(support, ...path.split("/"));

/** Stops the daemon, then reads the index through storage's own reader (the daemon no longer holds the lock). */
async function stopAndReadIndex(proc, support) {
  proc.child.kill("SIGTERM");
  await proc.exit;
  const storage = await openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [CONTEXT_HANDLER_MODULE],
  });
  try {
    return await new StorageFileIndex(storage).all();
  } finally {
    await storage.close();
  }
}

async function seeded(t, tasks = 6) {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks });
  return { support, seed };
}

async function hello(support, token) {
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  const reply = await c.hello({ token, role: "cli", capabilities: [] });
  assert.equal(reply.ok, true);
  return c;
}

const expectedPaths = (seed) => [
  "user/data.md",
  ...seed.projects.flatMap((p) => ["plan.md", "prd.md", "data.md", "dashboard.json"].map((f) => `projects/${p.project_id}/${f}`)),
  ...seed.tasks.flatMap((task) => ["plan.md", "data.md", "agent-log.md", "context.json"].map((f) => `tasks/${task.key}/${f}`)),
];

test("M6-C13 at the daemon: startup creates every project, task and user file, each parses, and the index holds them", opts, async (t) => {
  const { support, seed } = await seeded(t);
  assert.equal(seed.projects.length, 3);
  assert.equal(seed.tasks.length, 6);
  // A rescan that finds nothing is not logged, so the startup rescan gets one file to find (KAI-240).
  const early = `tasks/${seed.tasks[0].key}/evidence/early.md`;
  mkdirSync(dirname(abs(support, early)), { recursive: true, mode: 0o700 });
  writeFileSync(abs(support, early), "written before the first start\n", { mode: 0o600 });
  const proc = await startReady(t, support);
  const paths = expectedPaths(seed);
  assert.equal(paths.length, 1 + 3 * 4 + 6 * 4);
  // KAI-187: the built-in All project gets no project folder; its only file is user/data.md.
  assert.equal(seed.builtIn.length, 1);
  assert.equal(existsSync(abs(support, `projects/${seed.builtIn[0].project_id}`)), false, "All has no project folder");
  for (const path of paths) {
    const absolute = abs(support, path);
    assert.ok(existsSync(absolute), `${path} exists after startup`);
    if (!IS_WINDOWS) assert.equal(statSync(absolute).mode & 0o777, 0o600, `${path} is 0600`); // Windows has no file modes: the support folder's access list keeps other accounts out (windows-acl.ts).
    if (path.endsWith(".json")) assert.equal(typeof JSON.parse(readFileSync(absolute, "utf8")), "object", `${path} parses`);
  }
  for (const task of seed.tasks) assert.ok(statSync(join(support, "tasks", task.key, "evidence")).isDirectory());
  await until("the ensure rescan", () => rescans(proc).some((r) => r.reason === "ensure"));
  assert.equal(rescans(proc)[0].reason, "startup", "the startup rescan runs first");
  assert.equal(events(proc, "context.ensure").reduce((n, e) => n + e.created, 0), paths.length, "ensure created each file exactly once");
  assert.equal(proc.trace().find((line) => line.event === "startup.step" && line.step === 8).outcome, "ok");
  const rows = await stopAndReadIndex(proc, support);
  assert.deepEqual(rows.map((r) => r.path), [...paths, early].sort());
  assert.ok(rows.every((r) => r.state === "present" && r.sha256 === sha(readFileSync(abs(support, r.path))) && r.flags.length === 0));
});

test("a disk edit is picked up by the rescan on reconnect, without rewriting the file", opts, async (t) => {
  const { support, seed } = await seeded(t);
  // No watcher (--test-no-context-watch), so only a rescan can notice the edit.
  const proc = await startReady(t, support, ["--test-no-context-watch"]);
  const path = `tasks/${seed.tasks[0].key}/plan.md`;
  const absolute = abs(support, path);
  await until("startup rescans", () => rescans(proc).some((r) => r.reason === "ensure"));
  const edited = "# edited by a person\n";
  writeFileSync(absolute, edited);
  const frozen = new Date("2020-01-01T00:00:00Z");
  utimesSync(absolute, frozen, frozen);
  const mtimeBefore = statSync(absolute).mtimeMs;
  const c = await hello(support, proc.token);
  try {
    const report = await until("the reconnect rescan that sees the edit", () => rescans(proc).find((r) => r.reason === "reconnect" && r.changed_paths.includes(path)));
    assert.equal(report.changed, 1, "the reconnect rescan itself reports the one edit");
    assert.equal(rescans(proc).some((r) => r.reason === "watcher-hint"), false, "no watcher ran");
    assert.equal(readFileSync(absolute, "utf8"), edited);
    assert.equal(statSync(absolute).mtimeMs, mtimeBefore, "the rescan did not rewrite the file");
  } finally {
    c.close();
  }
  const row = (await stopAndReadIndex(proc, support)).find((r) => r.path === path);
  assert.equal(row.sha256, sha(edited), "the index holds the edit's hash");
});

test("a forced watcher gap triggers reportGap and a rescan; every one of 1,200 changes is indexed", opts, async (t) => {
  const { support, seed } = await seeded(t);
  // A watcher's burst arrives in batches (measured under load: 5 to 15 hint rescans, none near 1,024
  // names), so the overflow threshold is lowered to force the gap deterministically.
  const proc = await startReady(t, support, ["--test-context-hint-overflow", "40"]);
  await until("startup rescans", () => rescans(proc).some((r) => r.reason === "ensure"));
  const dir = join(support, "tasks", seed.tasks[0].key, "evidence");
  const before = rescans(proc).length;
  for (let n = 0; n < 1200; n += 1) writeFileSync(join(dir, `f${n}.md`), `file ${n}\n`);
  await until("a watcher-gap rescan", () => rescans(proc).slice(before).find((r) => r.reason === "watcher-gap"));
  await until("a rescan that has seen all 1,200 files", () => rescans(proc).some((r) => r.total >= 37 + 1200));
  assert.deepEqual(events(proc, "attention.context_rescan_failed"), []);
  const rows = (await stopAndReadIndex(proc, support)).filter((r) => r.kind === "evidence");
  assert.equal(rows.length, 1200);
  assert.ok(rows.every((r) => r.sha256 === sha(readFileSync(abs(support, r.path)))));
});

test("a single edit under the live watcher is a hint, and a rescan indexes it", opts, async (t) => {
  const { support, seed } = await seeded(t);
  // A readiness hello also queues a reconnect rescan, which can consume the edit
  // before the watcher. Observe readiness without opening a competing connection.
  const proc = startKairosd(t, support);
  await until("the daemon and context watcher to be ready", () =>
    events(proc, "context.watching").length > 0 &&
    events(proc, "startup.step").some((event) => event.step === 9 && event.outcome === "ok"), 15_000);
  await until("startup rescans", () => rescans(proc).some((r) => r.reason === "ensure"));
  await sleep(300);
  const before = rescans(proc).length;
  const path = `tasks/${seed.tasks[1].key}/data.md`;
  appendFileSync(abs(support, path), "- a fact\n");
  await until("a watcher-hint rescan that sees it", () => rescans(proc).slice(before).find((r) => r.reason === "watcher-hint" && r.changed_paths.includes(path)));
  const row = (await stopAndReadIndex(proc, support)).find((r) => r.path === path);
  assert.equal(row.sha256, sha("- a fact\n"));
  assert.equal(row.sha256, sha(readFileSync(abs(support, path))), "the index matches the actual disk bytes");
  assert.deepEqual(rescans(proc).filter((r) => r.reason === "reconnect"), [], "readiness opens no competing reconnect scan");
});

test("M6-C14 at the daemon: edit while down, delete, truncate, hand-edited generated file; zero authored bytes change", opts, async (t) => {
  const { support, seed } = await seeded(t);
  let proc = await startReady(t, support);
  await until("startup rescans", () => rescans(proc).some((r) => r.reason === "ensure"));
  const [a, b] = seed.tasks;
  const human = new Map(); // path -> sha of what a person last wrote
  const write = (path, text) => {
    writeFileSync(abs(support, path), text);
    human.set(path, sha(text));
  };
  const authoredUnchanged = () => {
    for (const [path, hash] of human) assert.equal(existsSync(abs(support, path)) ? sha(readFileSync(abs(support, path))) : null, hash, `${path}: Kairos changed no authored byte`);
  };

  // Delete while running: the row survives shown missing, and Kairos does not recreate the file.
  const deleted = `tasks/${a.key}/agent-log.md`;
  const generatedPath = `tasks/${a.key}/context.json`;
  const originalGenerated = sha(readFileSync(abs(support, generatedPath)));
  rmSync(abs(support, deleted));
  await until("the delete to be seen", () => rescans(proc).some((r) => r.missing_paths.includes(deleted)));
  assert.ok(!existsSync(abs(support, deleted)));

  // Truncate mid-write: flagged partial.
  const plan = `tasks/${b.key}/plan.md`;
  write(plan, "# one\n\nA long line that is cut off in the middle of a sentence by a crash\n");
  await until("the plan to be seen", () => rescans(proc).some((r) => r.changed_paths.includes(plan)));
  truncateSync(abs(support, plan), 30);
  human.set(plan, sha(readFileSync(abs(support, plan))));
  await until("the truncation to be flagged", () => sawFlag(proc, plan, "partial"));

  // Hand edit of a generated file: drift flagged, the edit is kept.
  const handEdit = `${JSON.stringify({ schema_version: 1, hand: "edited" })}\n`;
  const otherGenerated = `tasks/${b.key}/context.json`;
  writeFileSync(abs(support, otherGenerated), handEdit);
  await until("drift to be flagged", () => sawFlag(proc, otherGenerated, "drift"));
  assert.equal(readFileSync(abs(support, otherGenerated), "utf8"), handEdit, "the hand edit was not lost");
  authoredUnchanged();

  // Edit while down: stop, edit an authored file, delete a generated one, restart.
  proc.child.kill("SIGTERM");
  await proc.exit;
  const dataPath = `tasks/${a.key}/data.md`;
  write(dataPath, "- written while the daemon was down\n");
  rmSync(abs(support, generatedPath));
  proc = await startReady(t, support);
  const startup = await until("the startup rescan", () => rescans(proc).find((r) => r.reason === "startup"));
  assert.ok(startup.changed_paths.includes(dataPath), "disk wins: the edit made while down is found at startup");
  assert.ok(startup.missing_paths.includes(generatedPath));
  await until("the generated file to be regenerated", () => existsSync(abs(support, generatedPath)));
  assert.equal(sha(readFileSync(abs(support, generatedPath))), originalGenerated, "regenerated byte for byte");
  assert.ok(!existsSync(abs(support, deleted)), "a deleted authored file is never re-seeded, even across a restart");
  assert.equal(readFileSync(abs(support, otherGenerated), "utf8"), handEdit, "and the hand-edited generated file is still not overwritten");
  authoredUnchanged();

  const rows = await stopAndReadIndex(proc, support);
  const row = (path) => rows.find((r) => r.path === path);
  assert.equal(row(dataPath).sha256, human.get(dataPath), "the index holds the disk's hash");
  assert.equal(row(deleted).state, "missing", "the deleted authored file's row survives, shown missing");
  assert.ok(row(plan).flags.includes("partial"));
  assert.ok(row(otherGenerated).flags.includes("drift"));
  assert.equal(row(generatedPath).state, "present");
});

test("loadLayoutInput skips an ID that is not one safe path component and traces it", async () => {
  const { loadLayoutInput } = await import("../dist/context/index.js");
  const traced = [];
  const identity = {
    projectsAfter: async (after) => (after === null ? [{ project_id: "p1", name: "P" }, { project_id: "../up", name: "bad" }] : []),
    tasksAfter: async (_project, after) =>
      after === null
        ? [
            { task_id: "t1", project_id: "p1", key: "KAI-1", title: "ok" },
            { task_id: "t2", project_id: "p1", key: "../escape", title: "bad key" },
            { task_id: "t3", project_id: "../up", key: "KAI-3", title: "bad project" },
          ]
        : [],
  };
  const input = await loadLayoutInput(identity, (event, fields) => traced.push([event, fields.kind]));
  assert.deepEqual(input, { projects: [{ projectId: "p1" }], tasks: [{ taskId: "KAI-1", projectId: "p1", title: "ok" }] });
  assert.deepEqual(traced, [["context.skipped_id", "project"], ["context.skipped_id", "task key"], ["context.skipped_id", "project"]]);
});

const HOOK_CLIENT = fileURLToPath(new URL("../../../packages/providers/hooks/codex-hook-client.mjs", import.meta.url));
/** A kairosd and `hook()`, which runs the hook client that agents run, with a runtime token this kairosd accepts. */
async function withHook(t, extra = []) {
  const { support, seed } = await seeded(t);
  const token = "ab".repeat(32);
  const ids = { task_id: seed.tasks[0].task_id, agent_id: "0193a6f0-7c1e-7301-9b3c-4d5e6f708101", session_id: "0193a6f0-7c1e-7401-9b3c-4d5e6f708101", runtime_epoch: 1 };
  const tokens = join(dirname(support), "identity-seed.json");
  writeFileSync(tokens, JSON.stringify({ version: 2, runtime_tokens: [{ sha256: sha(token), kind: "hook", ...ids }] }));
  // Readiness is read from the trace: a readiness hello would queue a rescan of its own.
  const started = startKairosd(t, support, ["--test-identity-seed", tokens, ...extra]);
  await until("kairosd to be ready", () => events(started, "startup.step").some((e) => e.step === 9 && e.outcome === "ok"));
  const proc = { ...started, token: readFileSync(join(support, "run", "ksp.token"), "utf8").trim() };
  const opened = () => events(proc, "ksp.connection.opened").filter((e) => e.client === "kairos-codex-hook 1").length;
  const hook = async () => {
    const before = opened();
    const child = spawn(process.execPath, [HOOK_CLIENT, "--socket", socketPath(support), "--token", token, "--session", ids.session_id, "--epoch", "1"], { stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "x", tool_name: "Bash" }));
    await once(child, "exit");
    await until("the hook's connection", () => opened() > before);
  };
  return { support, seed, proc, token, hook };
}

test("KAI-240: a hook connection rescans nothing; the CLI, and an agent's own CLI, still do", opts, async (t) => {
  // No watcher, so the edit stays unseen until something rescans.
  const { support, seed, proc, token, hook } = await withHook(t, ["--test-no-context-watch"]);
  const path = `tasks/${seed.tasks[0].key}/plan.md`;
  const finds = () => rescans(proc).filter((r) => r.changed_paths.includes(path));
  const at = (line) => proc.trace().findIndex((l) => JSON.stringify(l) === JSON.stringify(line));
  const connects = async (role, name, secret) => {
    const before = finds().length;
    writeFileSync(abs(support, path), `# edit ${before}\n`);
    for (let n = 0; n < 3; n += 1) await hook();
    const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
    try {
      assert.equal((await c.hello({ token: secret, role, capabilities: [], client: { name, version: "0" } })).ok, true);
      const found = await until(`the rescan ${name} starts`, () => finds()[before]);
      const line = events(proc, "ksp.connection.opened").filter((e) => e.client === `${name} 0`).at(-1);
      assert.ok(at(found) > at(line), "no hook found the edit first");
      assert.equal(found.reason, "reconnect");
    } finally {
      c.close();
    }
  };
  await connects("cli", "kairos-cli", proc.token);
  await connects("hook", "kairos-cli", token);
});

test("KAI-240: a hook connection still creates the files of a task made since the last one", opts, async (t) => {
  const { support, seed, proc, hook } = await withHook(t, ["--test-no-context-watch"]);
  const c = await hello(support, proc.token);
  try {
    const made = await c.request("task.create", { command_id: uuidv7(), project_id: seed.projects[0].project_id, title: "Made in an open app" });
    assert.equal(made.ok, true, JSON.stringify(made.error));
    const key = made.body.task?.key ?? made.body.key;
    assert.ok(key, JSON.stringify(made.body));
    await hook();
    await until("the new task's files", () => ["plan.md", "data.md", "agent-log.md", "context.json"].every((f) => existsSync(abs(support, `tasks/${key}/${f}`))));
  } finally {
    c.close();
  }
});

test("KAI-240: after an edit and a hook, the watcher finds the edit, and a launch and context.read get the new fact", opts, async (t) => {
  const { support, seed, proc, hook } = await withHook(t);
  const task = seed.tasks[0];
  const path = `tasks/${task.key}/data.md`;
  const launch = createLaunchContextSource({ support });
  const c = await hello(support, proc.token);
  try {
    for (const fact of ["the first fact", "the second fact"]) {
      writeFileSync(abs(support, path), `- ${fact}\n`);
      await hook();
      const selected = await launch({ task_id: task.task_id, task_key: task.key, agent_id: "a", project_id: task.project_id });
      assert.ok(selected.text.includes(fact), "the launch block has the edit");
      const read = await c.request("context.read", { kind: "facts", scope: "task", target_id: task.key });
      assert.equal(read.ok, true, JSON.stringify(read.error));
      assert.ok(JSON.stringify(read.body).includes(fact), "context.read has the edit");
    }
  } finally {
    c.close();
  }
  const row = (await stopAndReadIndex(proc, support)).find((r) => r.path === path);
  assert.equal(row.sha256, sha("- the second fact\n"));
});

test("KAI-240: a rescan is logged only when it found a change or was slow", async () => {
  const { worthLogging } = await import("../dist/context/index.js");
  const quiet = { reason: "reconnect", startedAt: 0, durationMs: 300, total: 9, added: [], changed: [], missing: [], restored: [], unchanged: 9, flagged: [{ path: "tasks/K-1/plan.md", flags: ["partial"] }], skipped: ["tasks/K-1/link"] };
  assert.equal(worthLogging(quiet), false, "old flags and skipped links are not news");
  for (const list of ["added", "changed", "missing", "restored"]) assert.equal(worthLogging({ ...quiet, [list]: ["tasks/K-1/plan.md"] }), true, list);
  assert.equal(worthLogging({ ...quiet, durationMs: 2_001 }), true);
});
