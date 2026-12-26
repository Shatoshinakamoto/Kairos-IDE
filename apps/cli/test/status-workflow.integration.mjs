// New CLI status consumer workflow, not a replay of provider/receipt or hook suites.
// Prepared only: requires its own heavy slot and the reviewed attention dependency.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { evaluateCompletion, formatStatusParts } from "@kairos/domain";
import { ksp } from "@kairos/ksp";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../../../services/kairosd/dist/launch/runtime.js";
import { cacheScratch } from "../../../services/kairosd/test/helpers.mjs";
import { openIdentityStore, toRunning, trigger } from "../../../services/kairosd/test/identity-helpers.mjs";
import { migrationsWithPending } from "../../../services/kairosd/test/migrations-pending.mjs";
import { makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";
import { kspAddress, ptyAddress } from "../../../conformance/lib/system.mjs";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
const inspect = (pid, descriptor) => spawnSync("lsof", ["-a", "-p", String(pid), "-d", descriptor, "-Fn"], { encoding: "utf8" }).stdout;
const argsFor = (pid) => spawnSync("/bin/ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" }).stdout.trim().split(/\s+/);
async function stopOwned(pid, verify) {
  if (!pid || !alive(pid)) return;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    verify();
    try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    const deadline = performance.now() + 3_000;
    while (alive(pid) && performance.now() < deadline) await sleep(20);
    if (!alive(pid)) return;
  }
  assert.fail("owned CLI status fixture process survived cleanup");
}

test("real CLI task-status text reads resolved live and ended generations; unfiltered and JSON retain coarse session views", { timeout: 120_000 }, async (t) => {
  assert.ok(process.env.KAIROS_PTY_BIN, "reviewed native host required; do not skip this workflow");
  const reviewedHost = realpathSync(process.env.KAIROS_PTY_BIN);
  const node = realpathSync(process.execPath);
  const files = scratch("kairos-cli-status-");
  // Short private support keeps macOS socket paths within the production limit.
  // Match the reviewed attention fixture: outside the scratch repository/writable roots.
  const support = cacheScratch("cs-");
  const pidFile = join(files.dir, "provider.pid");
  const cliChildren = [];
  const commands = [];
  const traces = [];
  let schema;
  let daemon;
  let client;
  let hostPid;
  t.after(async () => {
    client?.close();
    for (const proc of cliChildren) {
      if (proc.child.pid && proc.child.exitCode === null && proc.child.signalCode === null) {
        await stopOwned(proc.child.pid, () => {
          assert.ok(inspect(proc.child.pid, "txt").split("\n").includes(`n${node}`), "CLI executable identity changed");
          const args = argsFor(proc.child.pid);
          assert.ok(args.includes(MAIN) && args[args.indexOf("--support") + 1] === support, "CLI fixture identity changed");
        });
      }
      await proc.done.catch(() => undefined); // A spawn failure is reported by the command assertion.
    }
    if (daemon) { daemon.stop(); await daemon.stopped; }
    const providerPid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null;
    await stopOwned(hostPid, () => {
      assert.ok(inspect(hostPid, "txt").split("\n").includes(`n${reviewedHost}`), "host executable identity changed");
      const args = argsFor(hostPid);
      assert.equal(args[args.indexOf("--endpoint") + 1], ptyAddress(support), "host endpoint identity changed");
    });
    if (providerPid !== null) {
      assert.ok(Number.isInteger(providerPid) && providerPid > 1, "invalid fixture provider PID");
      await stopOwned(providerPid, () => {
        assert.ok(inspect(providerPid, "txt").split("\n").includes(`n${node}`), "provider executable identity changed");
        const cwd = inspect(providerPid, "cwd").split("\n").find((line) => line.startsWith("n"))?.slice(1);
        assert.ok(cwd?.startsWith(`${realpathSync(files.dir)}/`), "provider scratch identity changed");
      });
    }
    assert.ok(!hostPid || !alive(hostPid), "host remains after cleanup");
    assert.ok(!providerPid || !alive(providerPid), "provider remains after cleanup");
    const safeKeys = new Set(["event", "session_id", "runtime_epoch", "state", "code", "step"]);
    t.diagnostic(JSON.stringify({ commands, trace: traces.map((event) => Object.fromEntries(Object.entries(event).filter(([key]) => safeKeys.has(key)))), cleanup: { host_pid: hostPid ?? null, provider_pid: providerPid, host_absent: true, provider_absent: true, cli_children_absent: cliChildren.every((proc) => !proc.child.pid || !alive(proc.child.pid)) } }));
    schema?.cleanup();
    files.cleanup();
    rmSync(support, { recursive: true, force: true });
  });
  const repo = makeRepo(files.dir);
  schema = migrationsWithPending();
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE], migrationsDir: schema.dir });
  let task;
  let repository;
  let completedTask;
  let completedSession;
  const artifact = join(files.dir, "checked-result.txt");
  writeFileSync(artifact, "CLI consumer completion fixture\n");
  try {
    const project = await store.run("project.create", { name: "CLI status consumer" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "cli-status-test", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "CLI status consumer" });
    // Explicit precondition: a terminal completion fixture is committed through real
    // domain handlers and containment/hash evaluation before daemon startup. The
    // identity helper supplies its documented workspace-row stand-in and PID 4242;
    // neither is a real process/worktree or asserted provider completion.
    completedTask = await store.run("task.create", { project_id: project.project_id, title: "CLI checked artifact consumer" });
    completedSession = await store.run("session.create", { task_id: completedTask.task_id, agent_id: null, provider: "generic" });
    await toRunning(store, completedSession);
    const report = { claimed_outcome: "CLI consumer checked fixture", validation_artifacts: [{ path: "checked-result.txt" }], remaining_risks: [] };
    const completion = await store.run("agent.report_completion", { ...completedSession, ...report, evaluation: evaluateCompletion(report, { workspace: files.dir, task: null }) });
    assert.equal(completion.verified, true);
    // The internal writer accepts partial exit facts; this explicit synthetic row
    // must also satisfy the wire Exit schema when unfiltered session.list reads it.
    // Nulls mean unknown, and sequence 0 belongs only to this no-process fixture.
    await trigger(store, completedSession, { kind: "exit", reason: "exited" }, {
      exit: { exit_code: null, signal: null, output_complete: null, tree_clean: null, survivors: [], final_seq: 0 },
    });
  } finally { await store.close({ keep: true }); }
  const provider = join(files.dir, "hold-provider.mjs");
  writeFileSync(provider, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
  daemon = await startDaemon({ support, supportOverridden: true, version: "cli-status-test", hostBin: process.env.KAIROS_PTY_BIN, strictKsp: true, migrationsDir: schema.dir, echo: (line) => {
    const event = JSON.parse(line);
    traces.push(event);
    if (event.event === "host.start") hostPid = event.pid;
  } });
  client = await ksp.KspClient.connect(kspAddress(support), { strict: true });
  const hello = await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: [] });
  assert.equal(hello.ok, true);
  const waitFor = async (read) => {
    for (;;) {
      const result = await read();
      if (result) return result;
      await sleep(25, undefined, { signal: t.signal });
    }
  };
  const command = async (args, json = false) => {
    const at = args.indexOf("--");
    const flags = ["--support", support, ...(json ? ["--json"] : [])];
    const full = at === -1 ? [...args, ...flags] : [...args.slice(0, at), ...flags, ...args.slice(at)];
    const child = spawn(process.execPath, [MAIN, ...full], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const done = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code) => resolve({ code, stdout, stderr })); });
    cliChildren.push({ child, done });
    const result = await done;
    commands.push({ command: args.slice(0, 2), ...result });
    assert.equal(result.code, 0, JSON.stringify(result));
    return json ? JSON.parse(result.stdout) : result.stdout;
  };
  const created = await command(["session", "create", "--task", task.task_id, "--repository", repository.repository_id, "--provider", "generic", "--", process.execPath, provider], true);
  const session = created.response.body;
  await waitFor(() => existsSync(pidFile));
  const taskAgent = async () => {
    const response = await client.request("task.get", { task_id: task.task_id });
    assert.equal(response.ok, true);
    const agent = response.body.task.agents?.find((agent) => agent.agent_id === session.agent_id);
    assert.ok(agent, "task snapshot must include the created agent");
    return agent;
  };
  const live = await taskAgent();
  assert.equal(live.status.source, "process");
  assert.equal(live.status_runtime.session_id, session.session_id);
  assert.equal(live.status_runtime.runtime_epoch, session.runtime_epoch);
  const text = await command(["session", "list", "--task", task.task_id]);
  const parts = formatStatusParts(live.status, Date.now());
  assert.ok(text.includes([parts.state, parts.source, ...parts.markers].join(" · ") + " · "));
  assert.match(text, / · \d+ (s|min|h|d)(?:\n|$)/);
  assert.doesNotMatch(text, /age unknown/);
  const unfiltered = await command(["session", "list"]);
  assert.match(unfiltered, /running · kairosd · age unknown/);
  const json = await command(["session", "list", "--task", task.task_id], true);
  assert.deepEqual(Object.keys(json), ["sessions", "next_cursor"]);
  assert.equal(json.sessions[0].session_id, session.session_id);
  assert.equal(Object.hasOwn(json.sessions[0], "status"), false);
  const checked = await client.request("task.get", { task_id: completedTask.task_id });
  assert.equal(checked.ok, true, JSON.stringify(checked.error));
  const completed = checked.body.task.agents.find((agent) => agent.agent_id === completedSession.agent_id);
  assert.ok(completed);
  assert.equal(completed.runtime, null);
  assert.equal(completed.status.state, "completed");
  assert.equal(completed.status_runtime.session_id, completedSession.session_id);
  assert.equal(completed.status_runtime.runtime_epoch, completedSession.runtime_epoch);
  const normalized = completed.latest_completion.validation_artifacts[0];
  assert.equal(normalized.ok, true);
  assert.equal(normalized.path, realpathSync(artifact));
  assert.equal(normalized.ref.path, "checked-result.txt");
  const completedText = await command(["session", "list", "--task", completedTask.task_id]);
  assert.ok(completedText.includes(`CLI consumer checked fixture · evidence: ${normalized.path}`));
  assert.doesNotMatch(completedText, /claimed, not verified|age unknown/);
  await command(["session", "terminate", session.session_id, "--grace-ms", "1000"], true);
  const ended = await waitFor(async () => {
    const agent = await taskAgent();
    return agent.runtime === null && agent.status != null && agent.status.ended !== null ? agent : null;
  });
  assert.equal(ended.status_runtime.session_id, session.session_id);
  assert.equal(ended.status_runtime.runtime_epoch, session.runtime_epoch);
  const endedText = await command(["session", "list", "--task", task.task_id]);
  const endedParts = formatStatusParts(ended.status, Date.now());
  assert.ok(endedText.includes([endedParts.state, endedParts.source, ...endedParts.markers].join(" · ") + " · "));
  assert.doesNotMatch(endedText, /age unknown/);
  assert.deepEqual(client.violations, []);
  t.diagnostic("CLI status workflow: actual generic process live/ended generation, seeded terminal completion with real checked artifact normalization, coarse unfiltered fallback, unchanged session JSON; no authenticated hook/model/network claim");
});
