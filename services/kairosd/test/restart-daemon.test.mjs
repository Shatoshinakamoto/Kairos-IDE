// KAI-159 lane 2 end to end: a real in-process kairosd and PTY host run scripted Codex fixtures (no
// model, no network). Each writes its own rollout and reports SessionStart (which binds its
// conversation) and Stop through the packaged hook client. session.suspend_for_restart interrupts each
// (Esc), types /quit, and ends the one that ignores both through the terminate path, all before its
// deadline. Then a simulated restart: kairosd stops on SIGTERM (its stop marker), the host is killed
// outright with one agent mid-turn, and a new kairosd resumes them on its own, each as a new
// generation of the same session running `codex resume <its conversation>`. With the host's session
// cap shrunk to 2, the mid-turn agent and the newest idle one go first and the third waits in the
// queue until a slot frees. Only the mid-turn agent gets the D5 note. KAI-220: a pause closes the
// agents but not a shell, nothing resumes it while kairosd runs, session.resume_paused brings both back
// (the mid-turn one with the pause's note), and a pause right before a stop resumes at the next start.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { MID_TURN_NOTE, PAUSE_MID_TURN_NOTE } from "../dist/launch/restart.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { IS_WINDOWS, processName, removeFolder } from "../../../conformance/lib/system.mjs";
import { fakeProgram } from "./fake-cli.mjs";
import { openIdentityStore } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { cacheScratch, socketPath } from "./helpers.mjs";
import { makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { if (error.code === "ESRCH") return false; throw error; }
};
// Codex runs a hook's command in the system's shell: sh, on Windows PowerShell (codexHookShell in packages/providers).
const HOOK_SHELL = IS_WINDOWS ? [join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), "-NoProfile", "-Command"] : ["/bin/sh", "-c"];
const inspect = (pid, descriptor) => spawnSync("lsof", ["-a", "-p", String(pid), "-d", descriptor, "-Fn"], { encoding: "utf8" }).stdout;
async function stopOwned(pid, verify, signals = ["SIGTERM", "SIGKILL"]) {
  if (!pid || !alive(pid)) return;
  for (const signal of signals) {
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

test("suspend for restart closes every agent safely; a simulated restart resumes them on their own", { timeout: 120_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  let daemon;
  let client;
  const hosts = new Set();
  const files = scratch("kairos-restart-daemon-");
  t.after(files.cleanup);
  const pidDir = join(files.dir, "pids");
  mkdirSync(pidDir);
  const reviewedHost = realpathSync(process.env.KAIROS_PTY_BIN);
  // lsof names the running file. Windows has no lsof; the program's name has to do there.
  const isHost = (pid) => (IS_WINDOWS ? processName(pid) === basename(reviewedHost, ".exe") : inspect(pid, "txt").split("\n").includes(`n${reviewedHost}`));
  const hostIdentity = (pid) => () => assert.ok(isHost(pid), "host executable identity changed; refusing cleanup");
  t.after(async () => {
    client?.close();
    if (daemon) { daemon.stop(); await daemon.stopped; }
    for (const pid of hosts) await stopOwned(pid, hostIdentity(pid));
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
  const support = cacheScratch("rs-");
  t.after(() => removeFolder(support));
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let task;
  let repository;
  try {
    const project = await store.run("project.create", { name: "Restart" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "restart", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "Restart" });
  } finally {
    await store.close({ keep: true });
  }
  const stages = join(files.dir, "stages.jsonl");
  const codexHome = join(files.dir, "codex-home");
  mkdirSync(codexHome);
  // Each fixture names its own conversation in its Stop hook, so kairosd binds it (codex resume <id>).
  const script = join(files.dir, "codex-fixture");
  const binary = fakeProgram(script, `import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }
const name = process.argv[process.argv.indexOf('--fixture-name') + 1];
const stubborn = process.argv.includes('--stubborn');
const resumed = process.argv.includes('resume');
const stage = (s, d = {}) => appendFileSync(${JSON.stringify(stages)}, JSON.stringify({ name, stage: s, ...d }) + '\\n');
writeFileSync(${JSON.stringify(pidDir)} + '/' + name + (resumed ? '-resumed' : ''), String(process.pid));
process.on('uncaughtException', (error) => { stage('error', { message: String(error?.message ?? error) }); process.exit(1); });
process.stdin.setRawMode(true);
process.on('SIGTERM', () => { stage('sigterm'); process.exit(143); });
process.on('SIGHUP', () => { stage('sighup'); process.exit(129); });
if (resumed) {
  stage('resumed', { conversation: process.argv[process.argv.indexOf('resume') + 1] });
  let typed = '';
  process.stdin.on('data', (d) => { typed += d.toString('utf8'); if (typed.endsWith('\\r')) stage('typed', { typed }); });
  setInterval(() => {}, 1000);
}
else {
  // Codex's own rollout (the turn state auto-resume reads) and its hooks: SessionStart binds the
  // conversation (lane 1, KAI-159), Stop marks the turn's end.
  const conversation = process.argv[process.argv.indexOf('--conversation') + 1];
  const table = process.argv.find((arg) => arg.startsWith('hooks={'));
  const command = JSON.parse(table.match(/command=("(?:\\\\.|[^"\\\\])*")/)[1]);
  const hook = async (payload) => {
    const child = spawn(${JSON.stringify(HOOK_SHELL[0])}, [...${JSON.stringify(HOOK_SHELL.slice(1))}, command], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify(payload));
    await once(child, 'exit');
  };
  const now = new Date();
  const date = [String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')];
  const dir = join(${JSON.stringify(codexHome)}, 'sessions', ...date);
  mkdirSync(dir, { recursive: true });
  const rollout = join(dir, 'rollout-' + date.join('-') + 'T00-00-00-' + conversation + '.jsonl');
  const event = (type) => appendFileSync(rollout, JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type } }) + '\\n');
  writeFileSync(rollout, JSON.stringify({ type: 'session_meta', timestamp: now.toISOString(), payload: { id: conversation, cwd: process.cwd() } }) + '\\n', { mode: 0o600 });
  await hook({ hook_event_name: 'SessionStart', session_id: conversation, source: 'startup' });
  await once(process.stdin, 'data');
  event('task_started');
  if (process.argv.includes('--mid-turn')) { stage('turn_ended'); stage('working'); setInterval(() => {}, 1000); }
  else {
  await hook({ hook_event_name: 'Stop', session_id: conversation, turn_id: 'turn-1' });
  event('task_complete');
  stage('turn_ended');
  let typed = '';
  let quitSeen = false;
  process.stdin.on('data', (d) => {
    typed += d.toString('utf8');
    if (d.toString('utf8') === '\\u001b') stage('interrupted');
    const quit = typed.indexOf('/quit');
    if (quit !== -1 && typed.indexOf('\\r', quit) !== -1 && !quitSeen) {
      quitSeen = true;
      stage('quit_typed', { typed });
      if (!stubborn) process.exit(0);
    }
  });
  setInterval(() => {}, 1000);
  }
}
`);
  const syntax = spawnSync(process.execPath, ["--check", script], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const schema = migrationsWithPending();
  t.after(schema.cleanup);
  const traces = [];
  const start = async (extra = {}) => {
    daemon = await startDaemon({
      support, supportOverridden: true, version: "test", hostBin: process.env.KAIROS_PTY_BIN, strictKsp: true, migrationsDir: schema.dir, ...extra,
      echo: (line) => { const event = JSON.parse(line); traces.push(event); if (event.event === "host.start" && event.pid) hosts.add(event.pid); },
    });
    client = await ksp.KspClient.connect(socketPath(support), { strict: true });
    const hello = await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: ["terminal.stream", "event.push"] });
    assert.equal(hello.ok, true);
  };
  await start();
  const launch = async (name, conversation, args = []) => {
    const response = await client.request("session.create", {
      command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "codex",
      provider_options: { binary, codex_home: codexHome, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true", "--fixture-name", name, "--conversation", conversation, ...args] }, cols: 80, rows: 24,
    });
    assert.equal(response.ok, true, JSON.stringify(response.error));
    const key = { session_id: response.body.session_id, runtime_epoch: response.body.runtime_epoch };
    assert.equal((await client.request("session.attach", { ...key, after_seq: null, view_id: `rs-${name}` })).ok, true);
    const lease = await client.request("lease.acquire", { ...key, view_id: `rs-${name}`, takeover: false });
    assert.equal(lease.ok, true, JSON.stringify(lease.error));
    client.input(key, 1, lease.body.lease_gen, "first turn\n");
    return { ...key, agent_id: response.body.agent_id, conversation };
  };
  const stageOf = (name) => (existsSync(stages) ? readFileSync(stages, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []).filter((e) => e.name === name);
  const quits = await launch("quits", "0193a3c4-0000-7000-8000-0000000000a1");
  const stubborn = await launch("stubborn", "0193a3c4-0000-7000-8000-0000000000a2", ["--stubborn"]);
  for (const name of ["quits", "stubborn"]) {
    await until(`${name}'s first turn`, async () => stageOf(name).some((e) => e.stage === "turn_ended")).catch((error) => {
      throw new Error(`${error.message}; stages: ${existsSync(stages) ? readFileSync(stages, "utf8") : "none"}; traces: ${JSON.stringify(traces.filter((e) => /launch|refus|fail|error/.test(e.event)).slice(-8))}`);
    });
  }


  // ---- The setting (criterion 1): off by default in this fork (KWB-18), and settings.update (kairos settings set) turns it off and on.
  const setting = async () => (await client.request("settings.get", {})).body.settings["sessions.resume_after_restart"];
  assert.equal(await setting(), false);
  for (const value of [false, true]) {
    const set = await client.request("settings.update", { command_id: uuidv7(), changes: { "sessions.resume_after_restart": value } });
    assert.equal(set.ok, true, JSON.stringify(set.error));
    assert.equal(await setting(), value);
  }

  // ---- D4: the suspend, as Kairos.app sends it when macOS is about to restart.
  const began = performance.now();
  const answer = await client.request("session.suspend_for_restart", { command_id: "suspend-1", reason: "restart", deadline_ms: 6_000 });
  const took = performance.now() - began;
  assert.equal(answer.ok, true, JSON.stringify(answer.error));
  assert.deepEqual(answer.body, { suspended: 1, forced: 1, already_ended: 0 });
  assert.ok(took < 6_000, `answered in ${Math.round(took)} ms`);
  const again = await client.request("session.suspend_for_restart", { command_id: "suspend-1", reason: "restart", deadline_ms: 6_000 });
  assert.deepEqual(again.body, answer.body, "idempotent by command_id");
  assert.deepEqual(stageOf("quits").map((e) => e.stage), ["turn_ended", "interrupted", "quit_typed"], "interrupt first, then the provider's own quit");
  assert.equal(stageOf("quits").find((e) => e.stage === "quit_typed").typed, "\u001b\u001b[200~/quit\u001b[201~\r");
  assert.deepEqual(stageOf("stubborn").map((e) => e.stage).slice(0, 3), ["turn_ended", "interrupted", "quit_typed"]);
  assert.ok(stageOf("stubborn").some((e) => e.stage === "sighup" || e.stage === "sigterm"), "the terminate path ended the one that stayed");
  console.log(`# suspend_for_restart: ${JSON.stringify(answer.body)} in ${Math.round(took)} ms`);

  // A session started after the suspend is still live when the "machine" stops.
  const survivor = await launch("survivor", "0193a3c4-0000-7000-8000-0000000000a3", ["--mid-turn"]);
  await until("survivor's first turn", async () => stageOf("survivor").some((e) => e.stage === "turn_ended"));
  for (const s of [quits, stubborn, survivor]) {
    const agent = (await client.request("agent.get", { agent_id: s.agent_id })).body.agent;
    assert.equal(agent.provider_session_id, s.conversation, "Codex's SessionStart hook bound its conversation");
  }

  // ---- The simulated restart: kairosd gets SIGTERM, then the host is killed outright.
  client.close();
  client = null;
  daemon.stop("SIGTERM");
  assert.equal(existsSync(join(support, "run", "kairosd.stop-marker")), true, "the stop marker is written first");
  await daemon.stopped;
  daemon = null;
  for (const pid of hosts) await stopOwned(pid, hostIdentity(pid), ["SIGKILL"]);
  const first = new Set(hosts);
  hosts.clear();
  const mark = traces.length;
  // The PTY host's cap, shrunk from 64 to 2 (test seam): two resume now, the third waits for a slot.
  await start({ testRestart: { capacity: 2, queueRetryMs: 1_000 } });

  const pass = await until("the auto-resume pass", async () => traces.slice(mark).find((e) => e.event === "restart.auto_resume"), 60_000);
  assert.ok(traces.slice(mark).some((e) => e.event === "restart.stop_marker" && e.signal === "SIGTERM"));
  assert.ok(!traces.slice(mark).some((e) => /^crash_loop\./.test(e.event)), "a requested stop is not a crash");
  assert.equal(pass.live_at_stop, 3, JSON.stringify(pass));
  assert.equal(pass.resumed, 2, JSON.stringify(pass));
  assert.equal(pass.queued, 1);
  assert.deepEqual(pass.failed, []);
  const nameOf = (s) => (s === quits ? "quits" : s === stubborn ? "stubborn" : "survivor");
  const running = async (s) => until(`${nameOf(s)}'s new generation`, async () => (await client.request("session.list", { task_id: task.task_id })).body.sessions.find((v) => v.session_id === s.session_id && v.runtime_epoch >= 2 && v.state === "running"));
  // Priority: the mid-turn agent first, then the newer of the two idle ones (stubborn ended last, terminated).
  assert.deepEqual(pass.sessions, [survivor.session_id, stubborn.session_id], JSON.stringify(pass));
  assert.deepEqual(pass.queued_sessions, [quits.session_id]);
  for (const s of [survivor, stubborn]) {
    const resumed = await until(`${nameOf(s)} resumed`, async () => stageOf(nameOf(s)).find((e) => e.stage === "resumed"));
    assert.equal(resumed.conversation, s.conversation, "the same conversation");
    assert.equal((await running(s)).session_id, s.session_id, "the same session (pane), a new generation");
  }
  assert.equal(stageOf("quits").some((e) => e.stage === "resumed"), false, "the queued agent waits; nothing failed");
  assert.ok([...hosts].every((pid) => !first.has(pid)), "a new host was started for the resumes");
  // D5: only the agent that was mid-turn gets the note, once, after its TUI settled.
  const note = await until("the mid-turn note", async () => stageOf("survivor").find((e) => e.stage === "typed"), 60_000);
  assert.match(MID_TURN_NOTE, /^A (Mac|computer|PC) restart interrupted your last turn; check what was running \(tests, builds, git state\) and continue\.$/);
  assert.equal(note.typed, `\u001b[200~${MID_TURN_NOTE}\u001b[201~\r`);
  assert.equal(stageOf("stubborn").some((e) => e.stage === "typed"), false, "an idle agent gets nothing");
  // A slot frees: the queue's next retry resumes the waiting agent.
  const ended = await client.request("session.terminate", { command_id: uuidv7(), session_id: stubborn.session_id, runtime_epoch: 2, grace_ms: 500 });
  assert.equal(ended.ok, true, JSON.stringify(ended.error));
  const later = await until("the queued resume", async () => traces.slice(mark).find((e) => e.event === "restart.auto_resume" && e.mode === "queue" && e.resumed === 1), 30_000);
  assert.deepEqual(later.sessions, [quits.session_id]);
  assert.equal(later.queued, 0);
  const resumed = await until("quits resumed", async () => stageOf("quits").find((e) => e.stage === "resumed"));
  assert.equal(resumed.conversation, quits.conversation);
  await running(quits);
  assert.equal(stageOf("quits").some((e) => e.stage === "typed"), false, "an idle agent gets nothing");
  console.log(`# simulated restart: live_at_stop=${pass.live_at_stop} resumed=${pass.resumed} queued=${pass.queued} (cap 2), then queue resumed=${later.resumed}`);

  // ---- KAI-220: a pause (a drain) closes the agents only; nothing resumes it while kairosd runs;
  // session.resume_paused brings each back into its own conversation; a pause right before kairosd
  // stops resumes at its next start.
  const latest = async (s) => (await client.request("session.list", { task_id: task.task_id })).body.sessions
    .filter((v) => v.session_id === s.session_id).sort((a, b) => b.runtime_epoch - a.runtime_epoch)[0];
  const at = async (s, epoch, state) => {
    let seen;
    await until(`${s.session_id} at epoch ${epoch} ${state}`, async () => { seen = await latest(s); return seen?.runtime_epoch === epoch && seen.state === state; }, 30_000)
      .catch((error) => { throw new Error(`${error.message}; latest: ${JSON.stringify(seen)}`); });
  };
  const count = (name, stage) => stageOf(name).filter((e) => e.stage === stage).length;
  // A generation's first typed line is exactly the note; later ones add the next pause's /quit.
  const pauseNotes = () => stageOf("survivor").filter((e) => e.stage === "typed" && e.typed === `\u001b[200~${PAUSE_MID_TURN_NOTE}\u001b[201~\r`).length;
  const quitsNoted = () => stageOf("quits").some((e) => e.stage === "typed" && e.typed.replaceAll("\u001b\u001b[200~/quit\u001b[201~\r", "") !== "");
  const shellAnswer = await client.request("session.create", {
    command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "generic",
    provider_options: { argv: IS_WINDOWS ? [process.env.ComSpec, "/d", "/k"] : ["/bin/sh", "-c", "sleep 600"] }, cols: 80, rows: 24,
  });
  assert.equal(shellAnswer.ok, true, JSON.stringify(shellAnswer.error));
  const shell = { session_id: shellAnswer.body.session_id, runtime_epoch: shellAnswer.body.runtime_epoch };
  await at(shell, shell.runtime_epoch, "running");
  const pauseMark = traces.length;
  const pause = await client.request("session.suspend_for_restart", { command_id: uuidv7(), reason: "pause", deadline_ms: 3_000 });
  assert.equal(pause.ok, true, JSON.stringify(pause.error));
  assert.equal(pause.body.suspended + pause.body.forced, 2, `both agents, not the shell: ${JSON.stringify(pause.body)}`);
  for (const s of [quits, survivor]) await at(s, 2, "exited");
  assert.equal((await latest(shell)).state, "running", "a shell keeps running through a pause");
  const before = { quits: count("quits", "resumed"), survivor: count("survivor", "resumed") };
  await sleep(2_500);
  assert.equal(traces.slice(pauseMark).some((e) => e.event === "restart.auto_resume"), false, "nothing resumes a pause while kairosd runs");
  assert.deepEqual({ quits: count("quits", "resumed"), survivor: count("survivor", "resumed") }, before);
  // The shell ends first, so the test cap of 2 resumes both agents in one pass.
  await client.request("session.terminate", { command_id: uuidv7(), ...shell, grace_ms: 500 });
  await until("the shell ended", async () => (await latest(shell)).state !== "running");
  const byHandAnswer = await client.request("session.resume_paused", { command_id: uuidv7() });
  assert.equal(byHandAnswer.ok, true, JSON.stringify(byHandAnswer.error));
  assert.deepEqual(byHandAnswer.body, { paused: 2 }, "both sleep with a pause record (session.list shows the host view, exited)");
  const byHand = await until("the resume_paused pass", async () => traces.slice(pauseMark).find((e) => e.event === "restart.auto_resume" && e.mode === "paused"), 30_000);
  assert.equal(byHand.resumed, 2, JSON.stringify(byHand));
  assert.deepEqual([...byHand.sessions].sort(), [quits.session_id, survivor.session_id].sort());
  for (const s of [quits, survivor]) {
    await until(`${nameOf(s)} resumed from the pause`, async () => count(nameOf(s), "resumed") === before[nameOf(s)] + 1);
    assert.equal(stageOf(nameOf(s)).filter((e) => e.stage === "resumed").at(-1).conversation, s.conversation, "the same conversation");
    await at(s, 3, "running");
  }
  // The agent paused mid-turn gets the pause's note (not the restart's), once; the idle one gets none.
  await until("the pause note", async () => pauseNotes() === 1, 60_000);
  assert.equal(quitsNoted(), false, "an idle agent gets nothing");
  console.log(`# pause: ${JSON.stringify(pause.body)}; resume_paused: ${JSON.stringify(byHandAnswer.body)}, resumed=${byHand.resumed}`);

  const pause2 = await client.request("session.suspend_for_restart", { command_id: uuidv7(), reason: "pause", deadline_ms: 3_000 });
  assert.equal(pause2.body.suspended + pause2.body.forced, 2, JSON.stringify(pause2.body));
  for (const s of [quits, survivor]) await at(s, 3, "exited");
  client.close();
  client = null;
  daemon.stop("SIGTERM");
  await daemon.stopped;
  daemon = null;
  for (const pid of hosts) await stopOwned(pid, hostIdentity(pid), ["SIGKILL"]);
  hosts.clear();
  const startMark = traces.length;
  await start();
  const startup = await until("the startup pass after a pause", async () => traces.slice(startMark).find((e) => e.event === "restart.auto_resume"), 60_000);
  assert.equal(startup.mode, "startup");
  assert.deepEqual([...startup.sessions].sort(), [quits.session_id, survivor.session_id].sort(), JSON.stringify(startup));
  for (const s of [quits, survivor]) await at(s, 4, "running");
  await until("the pause note after the restart", async () => pauseNotes() === 2, 60_000);
  assert.equal(quitsNoted(), false);
  console.log(`# pause then restart: startup resumed=${startup.resumed}`);

  // ---- KAI-220: the user pauses one agent (session.pause). Only that agent closes; resume_paused and a
  // kairosd restart leave it paused; session.resume (Play) continues its conversation with one note.
  const one = await client.request("session.pause", { command_id: uuidv7(), session_id: survivor.session_id, deadline_ms: 3_000 });
  assert.equal(one.ok, true, JSON.stringify(one.error));
  assert.ok(["suspended", "forced"].includes(one.body.outcome), JSON.stringify(one.body));
  assert.equal(one.body.runtime_epoch, 4);
  await at(survivor, 4, "exited");
  assert.equal((await latest(quits)).state, "running", "the other agent keeps running");
  // Agent rows read the cause from agent.get and task.get, for the ended generation only.
  const views = async () => {
    const agents = (await client.request("task.get", { task_id: task.task_id })).body.task.agents;
    const of = (s) => agents.find((a) => a.status_runtime?.session_id === s.session_id);
    const one = (await client.request("agent.get", { agent_id: of(survivor).agent_id })).body.agent;
    assert.deepEqual(one.end_cause, of(survivor).end_cause);
    return { survivor: of(survivor).end_cause, quits: of(quits).end_cause };
  };
  const seen = await views();
  assert.deepEqual([seen.survivor.reason, seen.survivor.by, seen.quits], ["paused", "user", undefined]);
  const cause = (await latest(survivor)).end_cause;
  assert.deepEqual([cause.reason, cause.by], ["paused", "user"]);
  assert.deepEqual((await client.request("session.resume_paused", { command_id: uuidv7() })).body, { paused: 0 });
  client.close();
  client = null;
  daemon.stop("SIGTERM");
  await daemon.stopped;
  daemon = null;
  for (const pid of hosts) await stopOwned(pid, hostIdentity(pid), ["SIGKILL"]);
  hosts.clear();
  const againMark = traces.length;
  await start();
  const pass3 = await until("the startup pass after a user pause", async () => traces.slice(againMark).find((e) => e.event === "restart.auto_resume"), 60_000);
  assert.deepEqual(pass3.sessions, [quits.session_id], `only the running agent resumes: ${JSON.stringify(pass3)}`);
  await at(quits, 5, "running");
  const still = await latest(survivor);
  assert.deepEqual([still.runtime_epoch, still.state, still.end_cause.by], [4, "exited", "user"], "still paused after the restart");
  assert.equal((await views()).survivor.by, "user");
  const notesBefore = pauseNotes();
  const play = await client.request("session.resume", { command_id: uuidv7(), session_id: survivor.session_id });
  assert.equal(play.ok, true, JSON.stringify(play.error));
  await at(survivor, 5, "running");
  assert.equal(stageOf("survivor").filter((e) => e.stage === "resumed").at(-1).conversation, survivor.conversation, "the same conversation");
  assert.equal((await latest(survivor)).end_cause, undefined);
  assert.equal((await views()).survivor, undefined, "played: no cause on the row");
  await until("Play's note", async () => pauseNotes() === notesBefore + 1, 60_000);
  console.log(`# one agent paused: ${JSON.stringify(one.body)}; startup resumed=${pass3.resumed} (not it); Play resumed it with the note`);
  for (const s of [quits, survivor]) await client.request("session.terminate", { command_id: uuidv7(), session_id: s.session_id, runtime_epoch: 5, grace_ms: 500 });
});
