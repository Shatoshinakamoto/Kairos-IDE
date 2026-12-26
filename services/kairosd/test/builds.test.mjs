// KAI-246: the heavy-build queue as the Schedule reads it: who runs each job and why, the order,
// times estimated from past runs, dead jobs left out, the change event, and a drain's place in line.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { openIdentityStore, seed } from "./identity-helpers.mjs";
import { socketPath } from "./helpers.mjs";
import { startDaemon } from "../dist/daemon.js";
import { InstallMonitor } from "../dist/install.js";
import { agentIdOf, buildsFrom, createBuildSource, estimateOf, jobName, kindOf, NOMINAL_BUILD_MS, readHistory, readQueue, taskKeyOf, titleOf } from "../dist/schedule/builds.js";
import { createScheduleService } from "../dist/schedule/service.js";
import { BUILD_QUEUE_ID, SCHEDULE_HANDLER_MODULE } from "../dist/schedule/store.js";
import { removeFolder } from "../../../conformance/lib/system.mjs";

const NOW = Date.parse("2026-12-16T23:45:00.000Z");
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const ticket = (job, pid, since, extra = {}) => ({ job, pid, host: hostname(), since: iso(since), cwd: "/tmp", ...extra });
const past = (job, minutes, code = 0) => ({ ...ticket(job, 1, NOW - 600 * MIN), ended: iso(NOW - 600 * MIN + minutes * MIN), code });
const NOBODY = { agents: [], tasks: [] };

function cache(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-builds-"));
  // What watches the folder is closed first, the last opened first, and only then is the folder removed:
  // Windows handles a watched folder that disappears badly.
  const closers = [];
  t.after(async () => { for (const close of closers.reverse()) await close(); removeFolder(dir); });
  mkdirSync(join(dir, "ci-local.lock.queue"));
  return {
    dir,
    closeWith: (close) => closers.push(close),
    hold: (owner) => { mkdirSync(join(dir, "ci-local.lock"), { recursive: true }); writeFileSync(join(dir, "ci-local.lock", "owner.json"), JSON.stringify(owner)); },
    free: () => rmSync(join(dir, "ci-local.lock"), { recursive: true, force: true }),
    wait: (n, row) => writeFileSync(join(dir, "ci-local.lock.queue", `${String(n).padStart(15, "0")}-${row.pid}.json`), JSON.stringify(row)),
    history: (rows) => writeFileSync(join(dir, "heavy-history.jsonl"), rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n"),
  };
}

test("labels and folders name the job, its kind, task and agent", () => {
  const agent = "01a20000-0000-7000-8000-000000000246";
  const ios = ticket("KAI-236 ios build d634d9f", 1, NOW);
  assert.deepEqual([titleOf(ios), kindOf(ios), taskKeyOf(ios)], ["iPhone app build", "ios", "KAI-236"]);
  const tsc = ticket("tsc -b", 1, NOW, { cwd: `/repo/.worktrees/kai-240/agents/${agent}` });
  assert.deepEqual([titleOf(tsc), taskKeyOf(tsc), agentIdOf(tsc)], ["Tsc -b", "KAI-240", agent]);
  const windows = ticket("tsc -b", 1, NOW, { cwd: `C:\\repo\\.worktrees\\kai-240\\agents\\${agent}` });
  assert.deepEqual([taskKeyOf(windows), agentIdOf(windows)], ["KAI-240", agent], "a folder as Windows writes it (KWB-08)");
  const drain = ticket("drain: pause agents, stop kairosd and kairos-pty, install-cli", 1, NOW);
  assert.deepEqual([titleOf(drain), kindOf(drain), taskKeyOf(drain)], ["Drain", "drain", null]);
  assert.equal(kindOf(ticket("KAI-240 lane 3: kairos-pty macOS tests", 1, NOW)), "test");
  assert.equal(kindOf({ commit: "d634d9f0b4ecd612ae3f5d68c0f37e6bb0916066", pid: 1, host: "h", since: iso(NOW) }), "ci", "an older ci:local writes only its commit");
  assert.equal(jobName(ticket("KAI-1 package-mac 0.0.120 d634d9f", 1, NOW)), jobName(ticket("KAI-2 package-mac 0.0.121 af05cc6", 1, NOW)));
});

test("an estimate is the median of the job's successful runs, then of its kind's, then none", () => {
  const history = [past("KAI-1 ios build aaaaaa1", 4), past("KAI-2 ios build bbbbbb2", 6), past("KAI-3 ios build ccccccc3", 8), past("KAI-4 ios build ddddddd4", 1, 1), past("KAI-5 kairosd tests", 10)];
  assert.deepEqual(estimateOf(ticket("KAI-9 ios build eeeeee9", 1, NOW), history), { ms: 6 * MIN, estimate: "own" }, "the failed run does not count");
  assert.deepEqual(estimateOf(ticket("KAI-9 desktop tests", 1, NOW), history), { ms: 10 * MIN, estimate: "similar" });
  assert.deepEqual(estimateOf(ticket("KAI-9 tsc -b", 1, NOW), history), { ms: null, estimate: "none" });
});

test("times chain through the queue, and everything after a job with no estimate says its start is a guess", () => {
  const history = [past("ios build", 8), past("drain: x", 3)];
  const running = ticket("KAI-236 ios build d634d9f", 10, NOW - 6 * MIN);
  const waiting = [ticket("drain: x", 11, NOW - 8 * MIN), ticket("KAI-240 tsc -b", 12, NOW - 7 * MIN), ticket("KAI-240 ios build abc1234", 13, NOW)];
  const [ios, drain, tsc, last] = buildsFrom({ running, waiting }, history, NOBODY, NOW);
  assert.deepEqual([ios.state, ios.ahead, ios.started_at, ios.expected_end], ["running", 0, iso(NOW - 6 * MIN), iso(NOW + 2 * MIN)]);
  assert.deepEqual([drain.state, drain.ahead, drain.started_at, drain.expected_start, drain.expected_end, drain.start_known], ["waiting", 1, null, iso(NOW + 2 * MIN), iso(NOW + 5 * MIN), true]);
  assert.deepEqual([tsc.estimate, tsc.start_known, Date.parse(tsc.expected_end) - Date.parse(tsc.expected_start)], ["none", true, NOMINAL_BUILD_MS]);
  assert.equal(last.start_known, false);
  // Past its estimate, the running job still ends after now.
  const [late] = buildsFrom({ running: { ...running, since: iso(NOW - 60 * MIN) }, waiting: [] }, history, NOBODY, NOW);
  assert.ok(Date.parse(late.expected_end) > NOW);
});

test("the queue reads in arrival order without dead jobs or the holder's leftover ticket; junk is skipped", (t) => {
  const c = cache(t);
  c.hold(ticket("holder", 10, NOW));
  c.wait(3, ticket("third", 13, NOW));
  c.wait(1, ticket("holder", 10, NOW));
  c.wait(2, ticket("dead", 12, NOW));
  writeFileSync(join(c.dir, "ci-local.lock.queue", "000-junk.json"), "{");
  const q = readQueue(c.dir, (pid) => pid !== 12);
  assert.equal(q.running.job, "holder");
  assert.deepEqual(q.waiting.map((w) => w.job), ["third"]);
  assert.equal(readQueue(c.dir, () => false).running, null);
  c.history(["not json", past("a", 1), { ...past("b", 1), code: "x" }]);
  assert.deepEqual(readHistory(c.dir).map((r) => r.job), ["a"]);
  assert.deepEqual(readHistory(join(c.dir, "missing")), []);
});

test("schedule.list names each job's agent and task, filters by task, and a change appends schedule.updated", async (t) => {
  const c = cache(t);
  const store = await openIdentityStore({ modules: [SCHEDULE_HANDLER_MODULE] });
  t.after(() => store.close());
  const { task } = await seed(store);
  const { storage } = store;
  const session = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "claude" });
  const key = (await storage.query("schedule.task", { task_id: task.task_id })).key;
  let changes = 0;
  const source = createBuildSource({ dir: c.dir, owners: (q) => storage.query("schedule.build_owners", q), changed: () => { changes += 1; }, now: () => NOW, isAlive: () => true, watch: false });
  source.start();
  c.hold(ticket("kairosd tests", 10, NOW, { cwd: `/repo/agents/${session.agent_id}`, why: "Checks KAI-246" }));
  source.check();
  source.check();
  assert.equal(changes, 1, "an unchanged queue is not a change");
  c.wait(1, ticket("drain: x", 11, NOW));
  source.check();
  assert.equal(changes, 2);
  const service = createScheduleService({ storage, now: () => NOW, timers: false, createSession: async () => ({}), builds: () => source.list() });
  t.after(() => service.close());
  const { builds } = await service.list({});
  assert.deepEqual([builds[0].agent_id, builds[0].task_key, builds[0].why, builds[0].provider], [session.agent_id, key, "Checks KAI-246", "claude"]);
  assert.deepEqual([builds[1].kind, builds[1].task_id, builds[1].agent_id], ["drain", null, null]);
  // The session a job records names its agent too, wherever the job runs.
  c.hold(ticket("KAI-999 probe", 10, NOW, { session: session.session_id }));
  assert.deepEqual((await service.list({})).builds.slice(0, 1).map((b) => [b.agent_id, b.task_key]), [[session.agent_id, key]], "an unknown label key falls back to the agent's task");
  assert.equal((await service.list({ task_id: task.task_id })).builds.length, 1);
  assert.equal((await service.list({ task_id: uuidv7() })).builds.length, 0);
  await storage.apply("schedule.builds_changed", {});
  assert.deepEqual((await store.all("SELECT aggregate_type, aggregate_id FROM events WHERE type = 'schedule.updated'")).map((r) => [r.aggregate_type, r.aggregate_id]), [["build_queue", BUILD_QUEUE_ID]]);
  // A failed read costs the builds, never the schedule.
  const broken = createScheduleService({ storage, now: () => NOW, timers: false, createSession: async () => ({}), builds: async () => { throw new Error("disk"); } });
  t.after(() => broken.close());
  assert.deepEqual((await broken.list({})).builds, []);
});

test("the watcher reports a job that queues, starts and ends", async (t) => {
  const c = cache(t);
  let changes = 0;
  const source = createBuildSource({ dir: c.dir, owners: async () => NOBODY, changed: () => { changes += 1; }, isAlive: () => true });
  c.closeWith(() => source.close());
  source.start();
  const reaches = async (n) => { for (let i = 0; i < 100 && changes < n; i += 1) await new Promise((r) => setTimeout(r, 50)); assert.equal(changes, n); };
  c.wait(1, ticket("probe", 10, NOW));
  await reaches(1);
  c.hold(ticket("other", 11, NOW));
  await reaches(2);
  c.free();
  await reaches(3);
});

test("a queue folder that is deleted and made again is watched again", async (t) => {
  const c = cache(t);
  let changes = 0;
  const source = createBuildSource({ dir: c.dir, owners: async () => NOBODY, changed: () => { changes += 1; }, isAlive: () => true });
  c.closeWith(() => source.close());
  source.start();
  const reaches = async (n) => { for (let i = 0; i < 100 && changes < n; i += 1) await new Promise((r) => setTimeout(r, 50)); assert.equal(changes, n); };
  c.wait(1, ticket("probe", 10, NOW));
  await reaches(1);
  rmSync(join(c.dir, "ci-local.lock.queue"), { recursive: true });
  source.check();
  await reaches(2);
  // Windows can keep the old folder's name taken until the last handle on it is closed, which takes an event.
  for (let i = 0; ; i += 1) {
    try { mkdirSync(join(c.dir, "ci-local.lock.queue")); break; }
    catch (error) { if (i === 100) throw error; await new Promise((r) => setTimeout(r, 50)); }
  }
  c.wait(2, ticket("again", 12, NOW));
  await reaches(3);
});

// Windows keeps reporting a watched folder that was deleted, and the process then never ends (watch-folder.ts).
test("a process whose watched queue folder was deleted ends by itself", (t) => {
  const c = cache(t);
  const script = `import { rmSync } from "node:fs"; import { createBuildSource } from ${JSON.stringify(new URL("../dist/schedule/builds.js", import.meta.url).href)};
    createBuildSource({ dir: ${JSON.stringify(c.dir)}, owners: async () => ({ agents: [], tasks: [] }) }).start();
    setTimeout(() => rmSync(${JSON.stringify(join(c.dir, "ci-local.lock.queue"))}, { recursive: true }), 300);
    setTimeout(() => {}, 1500);`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 });
  assert.deepEqual([run.error, run.status], [undefined, 0], run.stderr);
});

test("install.status says a queued drain waits, and for what", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-builds-install-"));
  t.after(() => removeFolder(dir));
  const queue = (running, waiting) => async () => buildsFrom({ running, waiting }, [past("ios build", 8)], { agents: [], tasks: [{ id: "t", key: "KAI-236", title: "x", project_id: "p" }] }, NOW);
  const monitor = (running, builds) => new InstallMonitor({ support: dir, home: dir, cli: null, jobRunning: async () => running, builds });
  const ios = ticket("KAI-236 ios build d634d9f", 10, NOW), drain = ticket("drain: x", 11, NOW);
  const waits = (await monitor(true, queue(ios, [drain])).status()).job;
  assert.deepEqual([waits.running, waits.waiting, waits.ahead, waits.expected_start, waits.expected_end], [true, true, ["KAI-236: iPhone app build"], iso(NOW + 8 * MIN), null]);
  assert.equal((await monitor(true, queue(drain, [])).status()).job.waiting, false);
  assert.deepEqual((await monitor(false, queue(ios, [])).status()).job, { running: false, waiting: false, ahead: [], expected_start: null, expected_end: null, log: null });
  assert.equal((await monitor(true, async () => { throw new Error("x"); }).status()).job.running, true);
});

test("over the protocol: a strict kairosd lists the queue and pushes schedule.updated when it moves", { timeout: 90_000 }, async (t) => {
  const c = cache(t);
  const dir = mkdtempSync(join(tmpdir(), "kd-builds-"));
  const daemon = await startDaemon({ support: join(dir, "kd"), supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testBuildsDir: c.dir });
  const client = await ksp.KspClient.connect(socketPath(join(dir, "kd")), { strict: true });
  t.after(() => removeFolder(dir));
  c.closeWith(async () => { client.close(); daemon.stop(); await daemon.stopped; });
  const hello = await client.hello({ token: readFileSync(join(dir, "kd", "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  assert.deepEqual((await client.request("schedule.list", {})).body.builds, []);
  assert.equal((await client.request("event.subscribe", { after: null, types: null })).ok, true);
  c.hold(ticket("KAI-246 kairosd tests", process.pid, Date.now(), { why: "Round trip" }));
  const pushed = () => client.events.some((e) => e.type === "event" && e.body.type === "schedule.updated" && e.body.aggregate_id === BUILD_QUEUE_ID);
  for (let i = 0; i < 200 && !pushed(); i += 1) await new Promise((r) => setTimeout(r, 50));
  assert.ok(pushed(), "the queue change is pushed");
  const reply = await client.request("schedule.list", {});
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  assert.deepEqual(reply.body.builds.map((b) => [b.title, b.state, b.why, b.estimate]), [["Kairosd tests", "running", "Round trip", "none"]]);
});

// A run of this file on a Windows PC passed every test and then did not end. This says what still holds it. The timer
// does not hold it by itself, so it speaks only when something else does.
after(() => { setTimeout(() => console.error(`still open 10 s after the last test: ${process.getActiveResourcesInfo().join(", ")}`), 10_000).unref(); });
