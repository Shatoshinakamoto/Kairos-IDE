// NEW CLI consumer seam. A scripted provider and explicitly seeded known conversation
// exercise durable CLI receipts/resume/replay; initial discovery and live Codex are NOT tested.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../../../services/kairosd/dist/launch/runtime.js";
import { cacheScratch } from "../../../services/kairosd/test/helpers.mjs";
import { openIdentityStore } from "../../../services/kairosd/test/identity-helpers.mjs";
import { migrationsWithPending } from "../../../services/kairosd/test/migrations-pending.mjs";
import { git, makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";
import { kspAddress, prepareAddresses, ptyAddress } from "../../../conformance/lib/system.mjs";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
const inspect = (pid, descriptor) => spawnSync("lsof", ["-a", "-p", String(pid), "-d", descriptor, "-Fn"], { encoding: "utf8" }).stdout;
const argsOf = (pid) => spawnSync("/bin/ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" }).stdout.trim().split(/\s+/);
async function stopOwned(pid, verify) {
  if (!pid || !alive(pid)) return;
  // The existing fixture cleanup grace remains three seconds, with identity checked per signal.
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    verify();
    try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
    const deadline = performance.now() + 3_000;
    while (alive(pid) && performance.now() < deadline) await sleep(20);
    if (!alive(pid)) return;
  }
  assert.fail("owned CLI lifecycle fixture survived cleanup");
}

test("actual CLI durable terminate receipt, seeded conversation resume and journal replay survive host reconnect and daemon restart", { timeout: 120_000 }, async (t) => {
  assert.ok(process.env.KAIROS_PTY_BIN, "reviewed native host required; do not skip this case");
  const node = realpathSync(process.execPath);
  const native = realpathSync(process.env.KAIROS_PTY_BIN);
  const files = scratch("kairos-cli-lifecycle-");
  const support = cacheScratch("cl-");
  prepareAddresses(support); // The address is needed before kairosd starts; on Windows it holds an id.
  const endpoint = ptyAddress(support);
  const controlPath = join(support, "proxy-control.json");
  const statsPath = join(support, "proxy.json");
  const providerPids = join(files.dir, "provider-pids.jsonl");
  const wrapper = join(files.dir, "native-proxy.mjs");
  const provider = join(files.dir, "scripted-provider");
  const home = join(files.dir, "provider-home");
  const children = [];
  const clients = [];
  const allClients = [];
  const commands = [];
  const traces = [];
  let daemon;
  let store;
  let schema;
  let proxyPid;
  let instances = 0;
  let diagnostics = {};
  const stats = () => existsSync(statsPath) ? JSON.parse(readFileSync(statsPath, "utf8")) : null;
  const stopDaemon = async () => {
    for (const client of clients.splice(0)) client.close();
    if (daemon) { daemon.stop(); await daemon.stopped; daemon = null; }
  };
  t.after(async () => {
    for (const proc of children) {
      if (proc.child.pid && proc.child.exitCode === null && proc.child.signalCode === null) await stopOwned(proc.child.pid, () => {
        assert.ok(inspect(proc.child.pid, "txt").split("\n").includes(`n${node}`));
        const args = argsOf(proc.child.pid);
        assert.ok(args.includes(MAIN) && args[args.indexOf("--support") + 1] === support, "CLI fixture identity changed");
      });
      await proc.done.catch(() => undefined);
    }
    await stopDaemon();
    await store?.close({ keep: true }); store = null;
    const final = stats();
    proxyPid ??= final?.proxy_pid;
    await stopOwned(proxyPid, () => {
      assert.ok(inspect(proxyPid, "txt").split("\n").includes(`n${node}`));
      const args = argsOf(proxyPid);
      assert.ok(args.includes(wrapper), "proxy fixture identity changed");
      assert.equal(args[args.indexOf("--endpoint") + 1], endpoint);
    });
    const nativePid = final?.native_pid;
    await stopOwned(nativePid, () => {
      assert.ok(inspect(nativePid, "txt").split("\n").includes(`n${native}`));
      const args = argsOf(nativePid);
      assert.equal(args[args.indexOf("--endpoint") + 1], `${endpoint}.native`);
    });
    const marked = existsSync(providerPids) ? readFileSync(providerPids, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).pid) : [];
    const pids = [...new Set([...(final?.provider_pids ?? []), ...marked])];
    for (const pid of pids) {
      assert.ok(Number.isInteger(pid) && pid > 1);
      await stopOwned(pid, () => {
        assert.ok(inspect(pid, "txt").split("\n").includes(`n${node}`));
        assert.ok(argsOf(pid).includes(provider), "scripted provider identity changed");
        const cwd = inspect(pid, "cwd").split("\n").find((line) => line.startsWith("n"))?.slice(1);
        assert.ok(cwd?.startsWith(`${realpathSync(files.dir)}/`), "provider scratch identity changed");
      });
    }
    assert.ok(!proxyPid || !alive(proxyPid));
    assert.ok(!nativePid || !alive(nativePid));
    assert.ok(pids.every((pid) => !alive(pid)));
    assert.ok(children.every((proc) => !proc.child.pid || !alive(proc.child.pid)));
    t.diagnostic(JSON.stringify({ ...diagnostics, commands, traces, cleanup: { proxy_pid: proxyPid ?? null, native_pid: nativePid ?? null, provider_pids: pids,
      unique_endpoint: endpoint, proxy_absent: true, native_absent: true, providers_absent: true, cli_children_absent: true } }));
    schema?.cleanup(); files.cleanup(); rmSync(support, { recursive: true, force: true });
  });
  const repo = makeRepo(files.dir);
  mkdirSync(home);
  schema = migrationsWithPending();
  writeFileSync(controlPath, JSON.stringify({ release: null }), { mode: 0o600 });
  const proxyModule = new URL("../../../services/kairosd/test/fixtures/launch-reconnect-proxy.mjs", import.meta.url).href;
  writeFileSync(wrapper, `#!${node}
import { runProxy } from ${JSON.stringify(proxyModule)};
await runProxy(${JSON.stringify({ native, control: controlPath, statsFile: statsPath })});
`, { mode: 0o700 });
  writeFileSync(provider, `#!${node}
import { appendFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
appendFileSync(${JSON.stringify(providerPids)}, JSON.stringify({ pid: process.pid }) + '\\n');
const conversation = process.argv[2] === 'resume' ? process.argv[3] : 'fresh';
console.log('CLI-DURABLE:' + conversation + ':' + process.env.KAIROS_RUNTIME_EPOCH);
process.stdin.resume();
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const openStore = () => openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE], migrationsDir: schema.dir });
  store = await openStore();
  const project = await store.run("project.create", { name: "CLI durable seeded lifecycle" });
  const repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "cli-lifecycle", common_dir: repo.commonDir, primary_path: repo.primary } });
  const task = await store.run("task.create", { project_id: project.project_id, title: "CLI known conversation lifecycle" });
  await store.close({ keep: true }); store = null;
  const waitFor = async (predicate) => { while (!await predicate()) await sleep(25, undefined, { signal: t.signal }); };
  const start = async () => {
    const instance = ++instances;
    daemon = await startDaemon({ support, supportOverridden: true, version: "cli-lifecycle-test", hostBin: wrapper, strictKsp: true, migrationsDir: schema.dir,
      echo: (line) => { const row = JSON.parse(line); traces.push({ instance, event: row.event, ...(row.mode === undefined ? {} : { mode: row.mode }) }); if (row.event === "host.start") proxyPid = row.pid; } });
  };
  const connect = async () => {
    const client = await ksp.KspClient.connect(kspAddress(support), { strict: true });
    clients.push(client); allClients.push(client);
    const hello = await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: ["terminal.stream"] });
    assert.equal(hello.ok, true); return client;
  };
  const request = async (client, type, body) => {
    const answer = await client.request(type, body);
    assert.equal(answer.ok, true, JSON.stringify(answer.error)); return answer.body;
  };
  const command = async (args) => {
    const at = args.indexOf("--");
    const flags = ["--support", support, "--json"];
    const argv = at < 0 ? [...args, ...flags] : [...args.slice(0, at), ...flags, ...args.slice(at)];
    const child = spawn(process.execPath, [MAIN, ...argv], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk)); child.stderr.on("data", (chunk) => (stderr += chunk));
    const done = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code) => resolve({ code, stdout, stderr })); });
    children.push({ child, done });
    const answer = await done; commands.push({ command: args.slice(0, 2), ...answer });
    assert.equal(answer.code, 0, JSON.stringify(answer)); return JSON.parse(answer.stdout);
  };
  const receipt = (result, type, replayed) => {
    assert.equal(result.status, "done"); assert.equal(result.journaled, true); assert.equal(result.response.ok, true);
    assert.ok(result.receipt, "new durable lifecycle must return a receipt");
    assert.equal(result.receipt.type, type); assert.equal(result.receipt.command_id, result.command_id);
    assert.equal(result.receipt.input_hash, result.input_hash); assert.equal(result.receipt.replayed, replayed);
    assert.deepEqual(result.receipt_problems, []); return result.response.body;
  };
  const journal = (id) => JSON.parse(readFileSync(join(support, "cli", "commands", `${id}.json`), "utf8"));
  const list = async () => (await command(["session", "list", "--task", task.task_id])).sessions;
  await start();
  const created = await command(["session", "create", "--task", task.task_id, "--repository", repository.repository_id, "--provider", "codex", "--binary", provider, "--codex-home", home,
    "--", "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"]);
  const first = receipt(created, "session.create", false);
  await waitFor(() => stats()?.provider_pids.length === 1);
  assert.equal(stats().spawns.length, 1);
  const originalCwd = stats().spawns[0].cwd;
  const firstPid = stats().provider_pids[0]; assert.ok(alive(firstPid));
  await stopDaemon();
  // Explicit, authorized fixture precondition. No coordinator is writing this support.
  // This bypasses discovery only; it never claims a hook, rollout, model or live Codex proof.
  store = await openStore();
  assert.equal((await store.query("agent.get", { agent_id: first.agent_id })).provider_session_id, null);
  const knownConversation = uuidv7();
  await store.run("agent.bind_provider_identity", { agent_id: first.agent_id, provider_session_id: knownConversation });
  const [original] = await store.all("SELECT runtime_id, workspace_id FROM sessions WHERE id = ?", first.session_id);
  await store.close({ keep: true }); store = null;
  await start();
  let reader = await connect();
  assert.equal((await list()).find((row) => row.session_id === first.session_id).state, "running");
  assert.equal(stats().spawns.length, 1, "coordinator restart must adopt without a new runtime");
  const terminated = await command(["session", "terminate", first.session_id, "--epoch", "1", "--grace-ms", "237"]);
  const terminating = receipt(terminated, "session.terminate", false);
  assert.equal(terminating.state, "terminating");
  await waitFor(() => stats().held_terminate !== null);
  assert.equal(stats().forwarded_terminates, 0); assert.ok(alive(firstPid), "CLI receipt precedes the held native effect");
  assert.equal((await list()).find((row) => row.session_id === first.session_id).state, "terminating");
  const retriedTerminate = await command(["retry", terminated.command_id]);
  assert.deepEqual(receipt(retriedTerminate, "session.terminate", true), { ...terminating, receipt: { ...terminating.receipt, replayed: true } });
  assert.equal(stats().forwarded_terminates, 0);
  const sameInstance = instances;
  writeFileSync(controlPath, JSON.stringify({ release: "disconnect" }), { mode: 0o600 });
  await waitFor(() => traces.some((row) => row.instance === sameInstance && row.event === "host.attached" && row.mode === "reconnect"));
  await waitFor(async () => (await list()).every((row) => row.state === "exited"));
  await waitFor(async () => (await request(reader, "agent.get", { agent_id: first.agent_id })).agent.runtime === null);
  assert.equal(instances, sameInstance); assert.equal(stats().forwarded_terminates, 1); assert.equal(stats().spawns.length, 1);
  const resumed = await command(["session", "resume", first.session_id]);
  const second = receipt(resumed, "session.resume", false);
  assert.equal(second.session_id, first.session_id); assert.equal(second.runtime_epoch, 2);
  assert.deepEqual(journal(resumed.command_id).body, { session_id: first.session_id }, "CLI supplies no conversation or provider options");
  assert.equal(stats().spawns.length, 2); assert.equal(stats().spawns[1].resumed_conversation, knownConversation); assert.equal(stats().spawns[1].cwd, originalCwd);
  await request(reader, "session.attach", { session_id: second.session_id, runtime_epoch: 2, after_seq: null, view_id: "cli-durable-read" });
  await waitFor(() => Buffer.concat(reader.binaries.filter((b) => b.sessionId === second.session_id && b.runtimeEpoch === 2 && b.binType === ksp.BIN.output).map((b) => b.payload)).toString("utf8").includes(`CLI-DURABLE:${knownConversation}:2`));
  const retriedResume = await command(["retry", resumed.command_id]);
  assert.deepEqual(receipt(retriedResume, "session.resume", true), { ...second, receipt: { ...second.receipt, replayed: true } });
  assert.equal(stats().spawns.length, 2);
  await stopDaemon();
  store = await openStore();
  const receipts = await store.all("SELECT command_id, command_type, client_role FROM command_receipts WHERE command_id IN (?, ?, ?)", created.command_id, terminated.command_id, resumed.command_id);
  assert.equal(receipts.length, 3); assert.ok(receipts.every((row) => row.client_role === "cli"));
  const [current] = await store.all("SELECT runtime_id, epoch, agent_id, task_id, workspace_id FROM sessions WHERE id = ?", first.session_id);
  assert.equal(current.epoch, 2); assert.equal(current.workspace_id, original.workspace_id); assert.notEqual(current.runtime_id, original.runtime_id);
  assert.equal(current.agent_id, first.agent_id); assert.equal(current.task_id, task.task_id);
  assert.equal((await store.query("agent.get", { agent_id: first.agent_id })).provider_session_id, knownConversation);
  const events = await store.all("SELECT operation_id, payload_json FROM events WHERE type = 'session.terminate_requested' AND command_id = ?", terminated.command_id);
  assert.equal(events.length, 1); assert.equal(events[0].operation_id, null); assert.equal(JSON.parse(events[0].payload_json).grace_ms, 237);
  assert.equal((await store.all("SELECT * FROM operations WHERE command_id = ?", terminated.command_id)).length, 0);
  assert.equal((await store.all("SELECT * FROM workspaces WHERE task_id = ?", task.task_id)).length, 1);
  assert.equal((await store.all("SELECT * FROM agents WHERE task_id = ?", task.task_id)).length, 1);
  assert.equal((await store.all("SELECT * FROM sessions WHERE agent_id = ?", first.agent_id)).length, 1);
  assert.equal((await store.all("SELECT * FROM events WHERE type = 'runtime.started' AND aggregate_id = ?", first.session_id)).length, 2);
  assert.equal(git(repo.primary, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 2);
  await store.close({ keep: true }); store = null;
  await start(); reader = await connect();
  const restartResume = await command(["retry", resumed.command_id]);
  assert.deepEqual(receipt(restartResume, "session.resume", true), { ...second, receipt: { ...second.receipt, replayed: true } });
  const restartTerminate = await command(["retry", terminated.command_id]);
  assert.deepEqual(receipt(restartTerminate, "session.terminate", true), { ...terminating, receipt: { ...terminating.receipt, replayed: true } });
  assert.equal(stats().spawns.length, 2); assert.equal(stats().forwarded_terminates, 1, "old-generation journal replay cannot terminate the resumed process");
  assert.equal((await list()).find((row) => row.session_id === first.session_id).state, "running");
  for (const result of [created, terminated, resumed]) {
    const saved = journal(result.command_id); assert.equal(saved.status, "done"); assert.equal(saved.input_hash, result.input_hash);
    assert.equal(saved.response.body.receipt.command_id, result.command_id);
  }
  const final = await command(["session", "terminate", first.session_id, "--epoch", "2", "--grace-ms", "237"]);
  receipt(final, "session.terminate", false);
  await waitFor(async () => (await list()).every((row) => row.state === "exited"));
  await waitFor(async () => (await request(reader, "agent.get", { agent_id: first.agent_id })).agent.runtime === null);
  assert.equal(stats().forwarded_terminates, 2); assert.equal(stats().disconnects, 1); assert.equal(stats().spawns.length, 2);
  assert.equal(traces.filter((row) => row.event === "host.start").length, 1);
  assert.equal(traces.filter((row) => row.instance === sameInstance && row.event === "host.attached" && row.mode === "reconnect").length, 1);
  for (const client of allClients) assert.deepEqual(client.violations, []);
  diagnostics = { identity_proof: "explicit known-conversation seed; initial discovery NOT tested; scripted provider, no live Codex", daemon_instances: instances,
    same_daemon_reconnects: traces.filter((row) => row.instance === sameInstance && row.event === "host.attached" && row.mode === "reconnect").length,
    provider_spawns: 2, worktrees_including_primary: 2, ordinary_terminate_receipt_before_effect: true, authenticated_receipt_roles: "cli",
    journal_resume_body: "session_id only; no conversation/options", restart_receipt_replays: true, schema_violations: 0 };
});
