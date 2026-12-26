// The actual daemon and PTY host launch a scripted provider, which executes the packaged
// hook command. No model or network is used. Both domain and launch reader modules load.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { formatStatus } from "@kairos/domain";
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
  // Keep the shared helper's existing three-second cleanup grace. Recheck identity before
  // each signal, so a PID reused by another process is never killed by this fixture.
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    verify();
    try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    const deadline = performance.now() + 3_000;
    while (alive(pid) && performance.now() < deadline) await sleep(20);
    if (!alive(pid)) return;
  }
  assert.fail("owned test process survived cleanup");
}

test("daemon provider launch -> authenticated packaged hook -> resolved identity status and exactly one attention record", { timeout: 60_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  let daemon;
  let client;
  let files;
  let support;
  let providerPidFile;
  let providerStageFile;
  const host = { pid: null };
  const reviewedHost = realpathSync(process.env.KAIROS_PTY_BIN);
  // In-process daemons are absent from helpers.runCleanup's allowed-binary set. Stop our
  // uniquely identified host and provider explicitly, before either scratch root is removed.
  t.after(async () => {
    client?.close();
    if (daemon) { daemon.stop(); await daemon.stopped; }
    const provider = providerPidFile && existsSync(providerPidFile) ? Number(readFileSync(providerPidFile, "utf8")) : null;
    if (providerStageFile && existsSync(providerStageFile)) {
      t.diagnostic(JSON.stringify({ provider_stages: readFileSync(providerStageFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)) }));
    }
    if (provider !== null) assert.ok(Number.isInteger(provider) && provider > 1, "invalid test provider PID marker");
    const hostIdentity = () => {
      assert.ok(inspect(host.pid, "txt").split("\n").includes(`n${reviewedHost}`), "host executable identity changed; refusing cleanup");
      const args = spawnSync("/bin/ps", ["-p", String(host.pid), "-o", "args="], { encoding: "utf8" }).stdout.trim().split(/\s+/);
      assert.equal(args[args.indexOf("--endpoint") + 1], join(support, "run", "pty.sock"), "host endpoint identity changed; refusing cleanup");
    };
    await stopOwned(host.pid, hostIdentity);
    await stopOwned(provider, () => {
      assert.ok(inspect(provider, "txt").split("\n").includes(`n${realpathSync(process.execPath)}`), "provider executable identity changed; refusing cleanup");
      const cwd = inspect(provider, "cwd").split("\n").find((line) => line.startsWith("n"))?.slice(1);
      assert.ok(cwd?.startsWith(`${realpathSync(files.dir)}/`), "provider scratch identity changed; refusing cleanup");
    });
    assert.ok(!host.pid || !alive(host.pid), "test host remains after teardown");
    assert.ok(!provider || !alive(provider), "test provider remains after teardown");
    t.diagnostic(JSON.stringify({ cleanup: "verified executable and unique test endpoint", host_pid: host.pid, provider_pid: provider, host_binary: reviewedHost, endpoint: join(support, "run", "pty.sock"), host_absent: true, provider_absent: true }));
  });
  files = scratch("kairos-attention-launch-");
  t.after(files.cleanup);
  const repo = makeRepo(files.dir);
  // The packaged client and its socket must be outside every agent-writable temp root.
  // Keep the production trust checks intact, using a unique owner-only support directory.
  support = cacheScratch("ah-");
  t.after(() => removeFolder(support));
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let task;
  let repository;
  try {
    const project = await store.run("project.create", { name: "Hook lifecycle sanity" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "sanity", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "Hook lifecycle sanity" });
  } finally {
    await store.close({ keep: true });
  }
  const binary = join(files.dir, "codex-fixture");
  providerPidFile = join(files.dir, "provider.pid");
  providerStageFile = join(files.dir, "provider-stages.jsonl");
  writeFileSync(binary, `#!${process.execPath}
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, writeFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
const stage = (name, detail = {}) => appendFileSync(${JSON.stringify(providerStageFile)}, JSON.stringify({ stage: name, ...detail }) + '\\n');
process.on('uncaughtException', (error) => { stage('error', { name: error.name }); process.exit(1); });
process.on('unhandledRejection', (error) => { stage('error', { name: error?.name ?? 'unknown' }); process.exit(1); });
writeFileSync(${JSON.stringify(providerPidFile)}, String(process.pid));
// Codex's first turn follows user input. Wait for the test's actual terminal input too.
stage('waiting_input');
await once(process.stdin, 'data');
stage('input_received');
const table = process.argv.find((arg) => arg.startsWith('hooks={'));
stage('table_checked', { found: Boolean(table) });
const match = table?.match(/command=("(?:\\\\.|[^"\\\\])*")/);
stage('command_checked', { matched: Boolean(match) });
if (!match) throw new Error('scripted provider did not receive a hook command');
const command = JSON.parse(match[1]);
stage('command_decoded');
const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'ignore', 'ignore'] });
child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: '0193a3c4-0000-7000-8000-00000000c0de', turn_id: 'sanity-turn' }));
const [code, signal] = await once(child, 'exit');
stage('hook_child_exited', { code, signal });
stage('keepalive');
setInterval(() => {}, 1000);
`);
  chmodSync(binary, 0o755);
  const codexHome = join(files.dir, "codex-home");
  mkdirSync(codexHome);
  const schema = migrationsWithPending();
  t.after(schema.cleanup);
  const traces = [];
  daemon = await startDaemon({ support, supportOverridden: true, version: "test", hostBin: process.env.KAIROS_PTY_BIN, strictKsp: true, migrationsDir: schema.dir, echo: (line) => { const event = JSON.parse(line); traces.push(event); if (event.event === "host.start") host.pid = event.pid; } });
  client = await ksp.KspClient.connect(socketPath(support), { strict: true });
  const hello = await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: ["terminal.stream", "event.push"] });
  assert.equal(hello.ok, true);
  const response = await client.request("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "codex", provider_options: { binary, codex_home: codexHome, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] }, cols: 80, rows: 24 });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  host.pid = traces.find((event) => event.event === "host.start")?.pid ?? null;
  const session = response.body;
  const key = { session_id: session.session_id, runtime_epoch: session.runtime_epoch };
  const attached = await client.request("session.attach", { ...key, after_seq: null, view_id: "hook-sanity" });
  assert.equal(attached.ok, true, JSON.stringify(attached.error));
  const lease = await client.request("lease.acquire", { ...key, view_id: "hook-sanity", takeover: false });
  assert.equal(lease.ok, true, JSON.stringify(lease.error));
  client.input(key, 1, lease.body.lease_gen, "first turn\n");
  let agent;
  const deadline = performance.now() + 10_000;
  do {
    const read = await client.request("agent.get", { agent_id: session.agent_id });
    assert.equal(read.ok, true, JSON.stringify(read.error));
    agent = read.body.agent;
    if (agent.status?.state === "waiting_input") break;
    await sleep(25);
  } while (performance.now() < deadline);
  assert.equal(agent.status?.state, "waiting_input", "authenticated hook must change the effective status");
  assert.equal(agent.status.source, "hook");
  assert.equal(agent.status_runtime.session_id, session.session_id);
  assert.equal(agent.status_runtime.runtime_epoch, session.runtime_epoch);
  assert.equal(agent.attention.filter((record) => record.kind === "waiting_input").length, 1);
  assert.match(formatStatus(agent.status, Date.now()), /idle · hook/);
  const taskRead = await client.request("task.get", { task_id: task.task_id });
  assert.equal(taskRead.ok, true, JSON.stringify(taskRead.error));
  assert.deepEqual(taskRead.body.task.agents.find((a) => a.agent_id === agent.agent_id).attention, agent.attention);
  assert.equal(traces.some((event) => event.event === "ksp.auth.runtime_token_refused"), false);
  assert.deepEqual(client.violations, []);
  console.log("# authenticated daemon seam: provider_spawns=1 hook_status=waiting_input open_attention=1 schema_violations=0");
});
