// KAI-156 lane E end to end: a real in-process kairosd and PTY host launch three scripted Codex
// fixtures. Each runs one turn (its Stop hook through the packaged hook client, so kairosd's status
// engine sets waiting_input), then idles at its "prompt". With `idle_exit_minutes: 0` kairosd types
// `/quit` (bracketed paste, then Enter) and the fixture exits 0: the session ends, recorded as an
// idle exit (session.list end_cause). A fixture that ignores the quit is ended by the terminate
// path. A session launched without the option keeps running. No model or network is used.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { cacheScratch, socketPath } from "./helpers.mjs";
import { makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";
import { removeFolder } from "../../../conformance/lib/system.mjs";

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
const inspect = (pid, descriptor) => spawnSync("lsof", ["-a", "-p", String(pid), "-d", descriptor, "-Fn"], { encoding: "utf8" }).stdout;
async function stopOwned(pid, verify) {
  if (!pid || !alive(pid)) return;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    verify();
    try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    const deadline = performance.now() + 3_000;
    while (alive(pid) && performance.now() < deadline) await sleep(20);
    if (!alive(pid)) return;
  }
  assert.fail("owned test process survived cleanup");
}

async function until(what, read, ms = 15_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

test("idle exit: /quit ends an idle Codex session, the terminate path ends one that ignores it, a session without the option stays", { timeout: 90_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  let daemon;
  let client;
  let support;
  const host = { pid: null };
  const files = scratch("kairos-idle-exit-daemon-");
  t.after(files.cleanup);
  const pidDir = join(files.dir, "pids");
  mkdirSync(pidDir);
  const reviewedHost = realpathSync(process.env.KAIROS_PTY_BIN);
  t.after(async () => {
    client?.close();
    if (daemon) { daemon.stop(); await daemon.stopped; }
    await stopOwned(host.pid, () => assert.ok(inspect(host.pid, "txt").split("\n").includes(`n${reviewedHost}`), "host executable identity changed; refusing cleanup"));
    for (const name of existsSync(pidDir) ? spawnSync("/bin/ls", [pidDir], { encoding: "utf8" }).stdout.split("\n").filter(Boolean) : []) {
      const pid = Number(readFileSync(join(pidDir, name), "utf8"));
      await stopOwned(pid, () => {
        const cwd = inspect(pid, "cwd").split("\n").find((line) => line.startsWith("n"))?.slice(1);
        assert.ok(cwd?.startsWith(`${realpathSync(files.dir)}/`), "provider scratch identity changed; refusing cleanup");
      });
    }
  });
  const repo = makeRepo(files.dir);
  // The packaged hook client and its socket must be outside every agent-writable temp root.
  support = cacheScratch("ie-");
  t.after(() => removeFolder(support));
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let task;
  let repository;
  try {
    const project = await store.run("project.create", { name: "Idle exit" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "idle", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "Idle exit" });
  } finally {
    await store.close({ keep: true });
  }
  const stages = join(files.dir, "stages.jsonl");
  const binary = join(files.dir, "codex-fixture");
  writeFileSync(binary, `#!${process.execPath}
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, writeFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
const name = process.argv[process.argv.indexOf('--fixture-name') + 1];
const ignoreQuit = process.argv.includes('--ignore-quit');
const stage = (s, d = {}) => appendFileSync(${JSON.stringify(stages)}, JSON.stringify({ name, stage: s, ...d }) + '\\n');
writeFileSync(${JSON.stringify(pidDir)} + '/' + name, String(process.pid));
process.on('uncaughtException', (error) => { stage('error', { message: String(error?.message ?? error) }); process.exit(1); });
// A TUI reads its terminal raw, as Codex does: Enter arrives as a carriage return, not a cooked line.
process.stdin.setRawMode(true);
process.on('SIGTERM', () => { stage('sigterm'); process.exit(143); });
process.on('SIGHUP', () => { stage('sighup'); process.exit(129); });
await once(process.stdin, 'data');
const table = process.argv.find((arg) => arg.startsWith('hooks={'));
const command = JSON.parse(table.match(/command=("(?:\\\\.|[^"\\\\])*")/)[1]);
const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'ignore', 'ignore'] });
child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: '0193a3c4-0000-7000-8000-00000000c0de', turn_id: 'turn-1' }));
await once(child, 'exit');
stage('turn_ended');
let typed = '';
process.stdin.on('data', (d) => {
  typed += d.toString('utf8');
  const quit = typed.indexOf('/quit');
  if (quit !== -1 && typed.indexOf('\\r', quit) !== -1) {
    stage('quit_typed', { typed });
    if (!ignoreQuit) process.exit(0);
  }
});
setInterval(() => {}, 1000);
`);
  chmodSync(binary, 0o755);
  const codexHome = join(files.dir, "codex-home");
  mkdirSync(codexHome);
  const schema = migrationsWithPending();
  t.after(schema.cleanup);
  const traces = [];
  daemon = await startDaemon({
    support, supportOverridden: true, version: "test", hostBin: process.env.KAIROS_PTY_BIN, strictKsp: true, migrationsDir: schema.dir,
    testIdleExit: { sweepMs: 100, inputQuietMs: 300, quitWaitMs: 1_500 },
    echo: (line) => { const event = JSON.parse(line); traces.push(event); if (event.event === "host.start") host.pid = event.pid; },
  });
  client = await ksp.KspClient.connect(socketPath(support), { strict: true });
  const hello = await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: ["terminal.stream", "event.push"] });
  assert.equal(hello.ok, true);
  const launch = async (name, options = {}, args = []) => {
    const response = await client.request("session.create", {
      command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "codex",
      provider_options: { binary, codex_home: codexHome, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "--fixture-name", name, ...args], ...options }, cols: 80, rows: 24,
    });
    assert.equal(response.ok, true, JSON.stringify(response.error));
    const key = { session_id: response.body.session_id, runtime_epoch: response.body.runtime_epoch };
    assert.equal((await client.request("session.attach", { ...key, after_seq: null, view_id: `idle-${name}` })).ok, true);
    const lease = await client.request("lease.acquire", { ...key, view_id: `idle-${name}`, takeover: false });
    assert.equal(lease.ok, true, `${JSON.stringify(lease.error)} ${existsSync(stages) ? readFileSync(stages, "utf8") : ""}`);
    client.input(key, 1, lease.body.lease_gen, "first turn\n");
    return { ...key, agent_id: response.body.agent_id };
  };
  const done = await launch("done", { idle_exit_minutes: 0 });
  const stubborn = await launch("stubborn", { idle_exit_minutes: 0 }, ["--ignore-quit"]);
  const plain = await launch("plain");
  host.pid = traces.find((event) => event.event === "host.start")?.pid ?? host.pid;
  const view = async (s) => (await client.request("session.list", { task_id: task.task_id })).body.sessions.find((v) => v.session_id === s.session_id);
  const stageOf = (name) => (existsSync(stages) ? readFileSync(stages, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []).filter((e) => e.name === name).map((e) => e.stage);

  const ended = await until("the idle session to exit after /quit", async () => { const v = await view(done); return v.state === "exited" && v.end_cause ? v : null; });
  assert.deepEqual(stageOf("done"), ["turn_ended", "quit_typed"], "it finished a turn, then got /quit and left on its own");
  assert.equal(ended.exit?.reason, "exited");
  assert.equal(ended.exit?.exit_code, 0);
  assert.equal(ended.end_cause.reason, "idle_exit");
  assert.equal(ended.end_cause.idle_minutes, 0);
  const typed = readFileSync(stages, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.name === "done" && e.stage === "quit_typed").typed;
  assert.equal(typed, "\u001b[200~/quit\u001b[201~\r", "the provider's quit, as a bracketed paste and then Enter");

  const killed = await until("the stubborn session to be terminated", async () => { const v = await view(stubborn); return v.state === "exited" ? v : null; });
  assert.ok(stageOf("stubborn").includes("quit_typed"));
  assert.equal(killed.end_cause?.reason, "idle_exit");
  assert.equal(killed.exit?.reason, "terminated", "the terminate path ended it");
  assert.ok(traces.some((e) => e.event === "launch.idle_exit_terminate" && e.session_id === stubborn.session_id));

  assert.deepEqual(stageOf("plain"), ["turn_ended"]);
  const kept = await view(plain);
  assert.equal(kept.state, "running", "a session launched without the option never exits for idle");
  assert.equal("end_cause" in kept, false);
  const agent = await client.request("agent.get", { agent_id: plain.agent_id });
  assert.equal(agent.body.agent.status?.state, "waiting_input", "it is idle too");
  assert.equal(traces.filter((e) => e.event === "launch.idle_exit").length, 2);
  assert.deepEqual(client.violations, []);
  const off = await client.request("session.terminate", { command_id: uuidv7(), ...plain, grace_ms: 500 });
  assert.equal(off.ok, true, JSON.stringify(off.error));
  console.log("# idle exit daemon: quit=exited(0) ignored_quit=terminated without_option=running schema_violations=0");
});
