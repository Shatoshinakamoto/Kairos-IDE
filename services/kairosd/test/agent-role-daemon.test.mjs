// KAI-236 end to end: a real in-process kairosd and PTY host launch three scripted Codex fixtures on
// one task. The first is launched as the orchestrator. Moving the role to the second types the built-in
// orchestrator prompt into it, a hand-over note into the first, and who to follow into the third, each
// as one bracketed paste and Enter at its prompt. An agent that was not running when the role moved is
// told after it resumes, because a Codex resume never re-reads its launch context. No model or network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { KAIROS_ORCHESTRATOR_RULES } from "@kairos/domain/development";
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

test("moving the orchestrator role tells every agent of the task once, and a resumed one when it is back", { timeout: 90_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  let daemon;
  let client;
  let support;
  const host = { pid: null };
  const files = scratch("kairos-agent-role-daemon-");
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
  support = cacheScratch("ar-");
  t.after(() => removeFolder(support));
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let task;
  let repository;
  try {
    const project = await store.run("project.create", { name: "Agent role" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "role", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "Agent role" });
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
const ids = { first: '0193a3c4-0000-7000-8000-00000000c0d1', second: '0193a3c4-0000-7000-8000-00000000c0d2', third: '0193a3c4-0000-7000-8000-00000000c0d3' };
const resumed = process.argv.includes('resume');
const stage = (s, d = {}) => appendFileSync(${JSON.stringify(stages)}, JSON.stringify({ name, resumed, stage: s, ...d }) + '\\n');
writeFileSync(${JSON.stringify(pidDir)} + '/' + name, String(process.pid));
process.on('uncaughtException', (error) => { stage('error', { message: String(error?.message ?? error) }); process.exit(1); });
process.stdin.setRawMode(true);
process.on('SIGTERM', () => process.exit(143));
process.on('SIGHUP', () => process.exit(129));
stage('start', { context: process.argv.join(' ').includes('Kairos orchestrator rules:') });
const table = process.argv.find((arg) => arg.startsWith('hooks={'));
const command = JSON.parse(table.match(/command=("(?:\\\\.|[^"\\\\])*")/)[1]);
// Each Enter ends one turn: the Stop hook tells kairosd the agent waits for input again.
let typed = '';
let started = false;
process.stdin.on('data', async (d) => {
  typed += d.toString('utf8');
  // The test's own first line can arrive before raw mode is on, as a newline.
  if (!/[\\r\\n]$/.test(typed)) return;
  stage('typed', { typed }); typed = '';
  // A new conversation starts with the first prompt, which is how kairosd learns its id.
  for (const event of started ? ['Stop'] : ['SessionStart', 'Stop']) {
    const child = spawn('/bin/sh', ['-c', command], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: ids[name], ...(event === 'Stop' ? { turn_id: 'turn-' + Date.now() } : { source: resumed ? 'resume' : 'startup' }) }));
    await once(child, 'exit');
  }
  started = true;
  stage('turn_ended');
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
    testRoleNotices: { sweepMs: 100, quietMs: 300 },
    echo: (line) => { const event = JSON.parse(line); traces.push(event); if (event.event === "host.start") host.pid = event.pid; },
  });
  client = await ksp.KspClient.connect(socketPath(support), { strict: true });
  const hello = await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "cli", capabilities: ["terminal.stream", "event.push"] });
  assert.equal(hello.ok, true);
  const call = async (type, body) => { const r = await client.request(type, body); assert.equal(r.ok, true, `${type}: ${JSON.stringify(r.error)}`); return r.body; };
  const turn = async (key, name) => {
    await call("session.attach", { ...key, after_seq: null, view_id: `role-${name}` });
    const lease = await call("lease.acquire", { ...key, view_id: `role-${name}`, takeover: true });
    client.input(key, 1, lease.lease_gen, "first turn\r");
  };
  const launch = async (name, options = {}) => {
    const made = await call("session.create", {
      command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "codex", title: name,
      provider_options: { binary, codex_home: codexHome, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "--fixture-name", name], ...options }, cols: 80, rows: 24,
    });
    const key = { session_id: made.session_id, runtime_epoch: made.runtime_epoch };
    await turn(key, name);
    return { ...key, agent_id: made.agent_id };
  };
  const log = (name) => (existsSync(stages) ? readFileSync(stages, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []).filter((e) => e.name === name);
  const typed = (name) => log(name).filter((e) => e.stage === "typed" && !e.typed.startsWith("first turn")).map((e) => e.typed);
  const agent = async (a) => (await call("agent.get", { agent_id: a.agent_id })).agent;
  const idle = (a, name) => until(`${name} to wait for input`, async () => (await agent(a)).status?.state === "waiting_input");

  const first = await launch("first", { role: "orchestrator" });
  const second = await launch("second");
  const third = await launch("third");
  for (const [a, name] of [[first, "first"], [second, "second"], [third, "third"]]) await idle(a, name);
  assert.deepEqual(await Promise.all([first, second, third].map(async (a) => { const v = await agent(a); return [v.role, v.role_source, v.role_notice]; })),
    [["orchestrator", "explicit", null], ["engineering", "default", null], ["engineering", "default", null]], "each launch recorded its role and told its agent");
  assert.deepEqual([...typed("first"), ...typed("second"), ...typed("third")], [], "a launch types nothing into anyone");

  const move = async (to, from) => call("agent.update", { command_id: uuidv7(), agent_id: to.agent_id, expected_revision: (await agent(to)).revision, role: "orchestrator", role_from: from.agent_id });
  // The third agent is not running while the role moves.
  await call("session.terminate", { command_id: uuidv7(), session_id: third.session_id, runtime_epoch: third.runtime_epoch, grace_ms: 500 });
  await until("the third session to end", async () => (await agent(third)).runtime === null);
  await move(second, first);
  await until("the first two agents to be told", async () => typed("first").length === 1 && typed("second").length === 1);
  const [toSecond] = typed("second");
  assert.ok(toSecond.startsWith("\u001b[200~Kairos: the user made you the orchestrator of ") && toSecond.endsWith("\u001b[201~\r"), "one bracketed paste, then Enter");
  assert.ok(toSecond.includes(KAIROS_ORCHESTRATOR_RULES), "with the built-in orchestrator prompt");
  assert.match(typed("first")[0], new RegExp(`no longer the orchestrator .*"second" \\(agent ${second.agent_id}\\)`));
  await until("their notices to clear", async () => (await agent(first)).role_notice === null && (await agent(second)).role_notice === null);
  assert.deepEqual([(await agent(first)).role, (await agent(second)).role, (await agent(third)).role_notice], ["engineering", "orchestrator", "follow"]);

  const back = await call("session.resume", { command_id: uuidv7(), session_id: third.session_id });
  const again = { ...third, runtime_epoch: back.runtime_epoch };
  await until("the resumed fixture", async () => log("third").some((e) => e.stage === "start" && e.resumed));
  assert.equal((await agent(third)).role_notice, "follow", "a Codex resume carries no launch context, so it is still owed");
  await turn(again, "third");
  await until("the resumed agent to be told", async () => typed("third").length === 1);
  assert.match(typed("third")[0], new RegExp(`"second" \\(agent ${second.agent_id}\\) is now the orchestrator`));
  await sleep(1_000);
  assert.deepEqual([typed("first").length, typed("second").length, typed("third").length], [1, 1, 1], "each once");
  assert.equal((await call("agent.get", { agent_id: second.agent_id })).launch_role.source, "appointed");
  assert.deepEqual(client.violations, []);
});
