// KAI-159 D3 wiring (lanes 2 and 3): a resumed generation's stream starts with the recorded
// history of the one before (kairos-pty seeds it and answers pty.spawn with history_through_seq).
// That history is not the new process's output: it must never decide the new generation's hook
// health. Here generation 1, a scripted Codex, prints Codex's "ignoring hooks" warning, which marks
// its own hook source unavailable. Generation 2 is resumed: its stream replays that warning as
// history, yet its hook source stays trusted (its SessionStart hook is authenticated). No model or
// network. Needs a recording kairos-pty (KAI-159 lane 3); an older KAIROS_PTY_BIN skips.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { openReaderDatabase } from "../../../packages/storage/dist/open.js";
import { startDaemon } from "../dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { IS_WINDOWS, processName, removeFolder } from "../../../conformance/lib/system.mjs";
import { fakeProgram } from "./fake-cli.mjs";
import { openIdentityStore } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { cacheScratch, socketPath } from "./helpers.mjs";
import { makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

const recordingHost = (() => {
  const bin = process.env.KAIROS_PTY_BIN;
  if (!bin || !existsSync(bin)) return false;
  return readFileSync(bin).includes(Buffer.from("history_through_seq"));
})();

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
// Codex runs a hook's command in the system's shell: sh, on Windows PowerShell (codexHookShell in packages/providers).
const HOOK_SHELL = IS_WINDOWS ? [join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-Command"] : ["/bin/sh", "-c"];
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
async function until(what, read, ms = 20_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

const WARNING = "Codex is ignoring 1 unrecognized configuration setting\\r\\n  session-flags: `hooks.SessionStart` is ignored\\r\\n";

test("a resumed generation's seeded history never decides its hook health", { timeout: 90_000, skip: !recordingHost && "needs a recording kairos-pty (KAI-159 lane 3) as KAIROS_PTY_BIN" }, async (t) => {
  let daemon;
  let client;
  let reader;
  const hosts = new Set();
  const files = scratch("kairos-restart-history-");
  t.after(files.cleanup);
  const pidDir = join(files.dir, "pids");
  mkdirSync(pidDir);
  const reviewedHost = realpathSync(process.env.KAIROS_PTY_BIN);
  t.after(async () => {
    reader?.close();
    client?.close();
    if (daemon) { daemon.stop(); await daemon.stopped; }
    // lsof names the running file. Windows has no lsof; the program's name has to do there.
    const isHost = (pid) => (IS_WINDOWS ? processName(pid) === basename(reviewedHost, ".exe") : inspect(pid, "txt").split("\n").includes(`n${reviewedHost}`));
    for (const pid of hosts) await stopOwned(pid, () => assert.ok(isHost(pid), "host executable identity changed; refusing cleanup"));
    // Windows has no lsof to prove whose process a number is, so nothing is stopped by number there: the end of the host closes its terminals, and that ends the agents.
    for (const name of !IS_WINDOWS && existsSync(pidDir) ? readdirSync(pidDir) : []) {
      const pid = Number(readFileSync(join(pidDir, name), "utf8"));
      await stopOwned(pid, () => {
        const cwd = inspect(pid, "cwd").split("\n").find((line) => line.startsWith("n"))?.slice(1);
        assert.ok(cwd?.startsWith(`${realpathSync(files.dir)}/`), "provider scratch identity changed; refusing cleanup");
      });
    }
  });
  const repo = makeRepo(files.dir);
  const support = cacheScratch("rh-");
  t.after(() => removeFolder(support));
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let task;
  let repository;
  try {
    const project = await store.run("project.create", { name: "History" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "history", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "History" });
  } finally {
    await store.close({ keep: true });
  }
  const stages = join(files.dir, "stages.jsonl");
  const conversation = "0193a3c4-0000-7000-8000-0000000000b1";
  const binary = fakeProgram(join(files.dir, "codex-fixture"), `import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, writeFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
const resumed = process.argv.includes('resume');
const stage = (s, d = {}) => appendFileSync(${JSON.stringify(stages)}, JSON.stringify({ stage: s, ...d }) + '\\n');
writeFileSync(${JSON.stringify(pidDir)} + '/' + (resumed ? 'gen2' : 'gen1'), String(process.pid));
process.on('uncaughtException', (error) => { stage('error', { message: String(error?.message ?? error) }); process.exit(1); });
process.stdin.setRawMode(true);
process.on('SIGTERM', () => process.exit(143));
process.on('SIGHUP', () => process.exit(129));
const table = process.argv.find((arg) => arg.startsWith('hooks={'));
const command = JSON.parse(table.match(/command=("(?:\\\\.|[^"\\\\])*")/)[1]);
const hook = async (payload) => {
  const child = spawn(${JSON.stringify(HOOK_SHELL[0])}, [...${JSON.stringify(HOOK_SHELL.slice(1))}, command], { stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(JSON.stringify(payload));
  await once(child, 'exit');
};
await hook({ hook_event_name: 'SessionStart', session_id: ${JSON.stringify(conversation)}, source: resumed ? 'resume' : 'startup' });
if (!resumed) process.stdout.write(${JSON.stringify(WARNING)});
else process.stdout.write('resumed and quiet\\r\\n');
stage(resumed ? 'gen2_ready' : 'gen1_ready');
setInterval(() => {}, 1000);
`);
  const codexHome = join(files.dir, "codex-home");
  mkdirSync(codexHome);
  const schema = migrationsWithPending();
  t.after(schema.cleanup);
  const traces = [];
  daemon = await startDaemon({
    support, supportOverridden: true, version: "test", hostBin: process.env.KAIROS_PTY_BIN, strictKsp: true, migrationsDir: schema.dir,
    echo: (line) => { const event = JSON.parse(line); traces.push(event); if (event.event === "host.start" && event.pid) hosts.add(event.pid); },
  });
  client = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: ["terminal.stream", "event.push"] })).ok, true);
  const created = await client.request("session.create", {
    command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "codex",
    provider_options: { binary, codex_home: codexHome, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] }, cols: 80, rows: 24,
  });
  assert.equal(created.ok, true, JSON.stringify(created.error));
  const sessionId = created.body.session_id;
  // A view (the desktop pane) attaches; kairosd then follows the stream.
  assert.equal((await client.request("session.attach", { session_id: sessionId, runtime_epoch: 1, after_seq: null, view_id: "rh-1" })).ok, true);
  const stageSeen = (s) => existsSync(stages) && readFileSync(stages, "utf8").includes(`"stage":"${s}"`);
  await until("generation 1", async () => stageSeen("gen1_ready"));
  reader = openReaderDatabase({ supportDir: support });
  const healthOf = (epoch) => {
    const row = reader.prepare("SELECT o.recovery_payload FROM operations o JOIN sessions s ON s.id = o.resource_id WHERE o.resource_id = ? AND o.kind IN ('session.spawn','session.resume') AND json_extract(o.recovery_payload, '$.runtime_id') = (SELECT runtime_id FROM sessions WHERE id = ? AND epoch = ?) ORDER BY o.created_at DESC LIMIT 1").get(sessionId, sessionId, epoch);
    return row === undefined ? undefined : JSON.parse(row.recovery_payload).launch?.hook_health?.health;
  };
  // Generation 1's own warning: its hook source is unavailable (the control).
  await until("generation 1's hook source to be marked unavailable", async () => healthOf(1) === "unavailable").catch((error) => {
    const ops = reader.prepare("SELECT kind, json_extract(recovery_payload, '$.launch.hook_health') AS h, json_extract(recovery_payload, '$.runtime_id') AS r FROM operations WHERE resource_id = ?").all(sessionId);
    throw new Error(`${error.message}; ops=${JSON.stringify(ops)}; traces=${JSON.stringify(traces.filter((e) => /hook|history|attention/.test(e.event)).slice(-8))}`);
  });
  const firstHealth = healthOf(1);
  await until("the conversation to bind", async () => (await client.request("agent.get", { agent_id: created.body.agent_id })).body.agent.provider_session_id === conversation);
  const ended = await client.request("session.terminate", { command_id: uuidv7(), session_id: sessionId, runtime_epoch: 1, grace_ms: 500 });
  assert.equal(ended.ok, true, JSON.stringify(ended.error));
  await until("generation 1 to end", async () => (await client.request("session.list", { task_id: task.task_id })).body.sessions.find((v) => v.session_id === sessionId && v.state !== "running" && v.state !== "terminating"));

  const resumed = await client.request("session.resume", { command_id: uuidv7(), session_id: sessionId });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
  assert.equal(resumed.body.runtime_epoch, 2);
  await until("generation 2", async () => stageSeen("gen2_ready"));
  // Generation 2's stream starts with generation 1's recorded output, the warning included.
  const seeded = await until("the seeded history", async () => traces.find((e) => e.event === "launch.history_seeded" && e.session_id === sessionId && e.runtime_epoch === 2));
  assert.ok(seeded.history_through_seq > 0);
  const key = { session_id: sessionId, runtime_epoch: 2 };
  assert.equal((await client.request("session.attach", { ...key, after_seq: null, view_id: "rh-2" })).ok, true);
  // Give the history a moment to have reached kairosd's launch path, then read the durable health.
  await sleep(1_500);
  assert.notEqual(healthOf(2), "unavailable", "generation 2's hook health ignores the seeded history");
  // Row 4 (KAI-159): generation 1, a launch, started running (it never ended a turn); resumed
  // generation 2, which got no prompt, started at its prompt, so kairos agent message can reach it.
  const rowFour = reader.prepare("SELECT json_extract(payload_json, '$.runtime_epoch') AS epoch, json_extract(payload_json, '$.to') AS to_state FROM events WHERE aggregate_id = ? AND type = 'session.state_changed' AND json_extract(payload_json, '$.row') = 4 ORDER BY seq").all(sessionId);
  assert.deepEqual(rowFour.map((r) => [r.epoch, r.to_state]), [[1, "running"], [2, "waiting_input"]]);
  assert.ok(!traces.some((e) => e.event === "launch.hook_health" && e.session_id === sessionId && e.runtime_epoch === 2 && e.health === "unavailable"));
  const agent = (await client.request("agent.get", { agent_id: created.body.agent_id })).body.agent;
  assert.equal(agent.runtime.runtime_epoch, 2);
  console.log(`# seeded history through seq ${seeded.history_through_seq}: generation 1 hook health=${firstHealth}, generation 2 hook health=${healthOf(2) ?? "not unavailable (only unavailable is persisted)"}`);
  await client.request("session.terminate", { command_id: uuidv7(), ...key, grace_ms: 500 });
});
