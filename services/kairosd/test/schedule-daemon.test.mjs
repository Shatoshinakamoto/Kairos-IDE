// KAI-128 lane 1 (M8 section 3.7): the Schedules group through a real in-process kairosd.
// The wire round trips under strict schemas, a resume reaches the agent rules (kairosd types its
// prompt itself since KAI-128 lane 5, so only an unknown agent refuses it here), a due launch fires once at startup (catch-up after a stop, its fire time passing
// while kairosd was down), and a paired device reads at observe and writes at operate, scoped to
// its projects (M12).
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { removeFolder } from "../../../conformance/lib/system.mjs";
import { client, socketPath, tempSupport } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";
import { cmd, fakeAdapter, http, ownSupport, pairDevice, remoteSocket, webDir } from "./remote-helpers.mjs";

const opts = { timeout: 90_000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const live = [];
async function stopAll() {
  while (live.length > 0) await live.pop()();
}

async function boot(t, support, testSchedules = {}) {
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testReports: { timers: false, resultsRoot: null }, testSchedules: { timers: false, ...testSchedules } });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  await c.hello({ token, role: "desktop", capabilities: ["event.push"] });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    c.close();
    daemon.stop();
    await daemon.stopped;
  };
  live.push(stop);
  return { c, stop };
}

const ok = (response) => {
  assert.equal(response.ok, true, JSON.stringify(response.error ?? response).slice(0, 600));
  return response.body;
};

async function until(read, done, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out; last ${JSON.stringify(v).slice(0, 400)}`);
    await sleep(25);
  }
}

test("schedule.* over the wire: add, list, retime, cancel under strict schemas; resume reaches the agent check", opts, async (t) => {
  const support = tempSupport(t);
  try {
    const c = await boot(t, support).then((b) => b.c);
    const subscribed = await c.request("event.subscribe", { after: null, types: null });
    assert.equal(subscribed.ok, true, JSON.stringify(subscribed.error));
    const projectId = ok(await c.request("project.create", cmd({ name: "Schedules wire" }))).project_id;
    const taskId = ok(await c.request("task.create", cmd({ project_id: projectId, title: "Wire task" }))).task_id;
    const fire = new Date(Date.now() + 3_600_000).toISOString();

    const added = ok(await c.request("schedule.add", cmd({ schedule: {
      action: "launch", task_id: taskId, title: "Nightly checks", prompt: "Run the nightly checks.", fire_at: fire, provider: "claude", provider_options: { argv: ["claude"] }, repeat_every_ms: 86_400_000,
    } })));
    assert.equal(added.schedule.state, "pending");
    assert.equal(added.schedule.repeat_every_ms, 86_400_000);
    assert.equal(added.receipt.type, "schedule.add");
    assert.equal(added.receipt.replayed, false);

    // kairosd delivers resumes itself (KAI-128 lane 5): add reaches the agent check, and an agent
    // this task does not have is refused there (E_NOT_FOUND), not as unavailable.
    const resume = await c.request("schedule.add", cmd({ schedule: {
      action: "resume", task_id: taskId, agent_id: uuidv7(), title: "Follow-up", prompt: "Continue.", fire_at: fire, expires_at: new Date(Date.now() + 7_200_000).toISOString(),
    } }));
    assert.equal(resume.error.code, "E_NOT_FOUND", JSON.stringify(resume.error));

    const listed = ok(await c.request("schedule.list", { task_id: taskId }));
    assert.deepEqual(listed.schedules.map((s) => s.id), [added.schedule.id]);
    assert.equal(listed.truncated, false);

    const retimed = ok(await c.request("schedule.retime", cmd({ schedule_id: added.schedule.id, fire_at: new Date(Date.now() + 7_200_000).toISOString(), revision: 0 })));
    assert.equal(retimed.schedule.revision, 1);
    const conflict = await c.request("schedule.retime", cmd({ schedule_id: added.schedule.id, fire_at: new Date(Date.now() + 9_000_000).toISOString(), revision: 0 }));
    assert.equal(conflict.error.code, "E_REVISION_CONFLICT");

    const cancelled = ok(await c.request("schedule.cancel", cmd({ schedule_id: added.schedule.id, revision: 1 })));
    assert.equal(cancelled.schedule.state, "pending", "the row as it was");
    assert.deepEqual(ok(await c.request("schedule.list", {})).schedules, []);

    // The desktop heard every write.
    const heard = await until(
      async () => c.events.filter((e) => e.type === "event" && e.body.type === "schedule.updated"),
      (rows) => rows.length === 3,
    );
    assert.deepEqual(heard.map((e) => e.body.payload.state), ["pending", "pending", "pending"], "add, retime, cancel");
    assert.equal(heard[2].body.payload.deleted, true);
  } finally {
    await stopAll();
  }
});

test("startup catch-up: a launch due while kairosd was down fires once after boot; a future one waits", opts, async (t) => {
  const support = tempSupport(t);
  try {
    const first = await boot(t, support, { createSession: async () => ({ agent_id: uuidv7(), session_id: uuidv7(), created: true }), recordPrompt: async () => {} });
    const projectId = ok(await first.c.request("project.create", cmd({ name: "Catch-up" }))).project_id;
    const taskId = ok(await first.c.request("task.create", cmd({ project_id: projectId, title: "Catch-up task" }))).task_id;
    // Due 5 s from now: kairosd stops first, so the fire time passes while it is down.
    const dueAt = Date.now() + 5_000;
    const due = ok(await first.c.request("schedule.add", cmd({ schedule: {
      action: "launch", task_id: taskId, title: "Missed run", prompt: "Run what was missed.", fire_at: new Date(dueAt).toISOString(), provider: "codex",
    } }))).schedule;
    const future = ok(await first.c.request("schedule.add", cmd({ schedule: {
      action: "launch", task_id: taskId, title: "Later run", prompt: "Run later.", fire_at: new Date(Date.now() + 86_400_000).toISOString(), provider: "codex",
    } }))).schedule;
    await first.stop();
    const wait = dueAt - Date.now();
    if (wait > 0) await sleep(wait + 250);

    // The next kairosd fires it once, through its own clock, with no client asking.
    const launches = [];
    const second = await boot(t, support, {
      createSession: async (body) => {
        launches.push(body);
        return { agent_id: uuidv7(), session_id: uuidv7(), created: true };
      },
      recordPrompt: async () => {},
    });
    const listed = await until(
      () => second.c.request("schedule.list", {}).then((r) => r.body),
      // The claim already marks a one-shot completed (with its run interrupted until the launch
      // answers), so wait for the run's own outcome, not only the schedule state.
      (b) => b.schedules.find((s) => s.id === due.id)?.state === "completed" && b.runs.some((r) => r.schedule_id === due.id && r.outcome !== "interrupted"),
    );
    assert.equal(launches.length, 1, "the due launch fired exactly once");
    assert.equal(launches[0].task_id, taskId);
    assert.equal(launches[0].provider, "codex");
    assert.deepEqual(launches[0].provider_options.start_args, ["Run what was missed."]);
    assert.equal(typeof launches[0].command_id, "string");
    const missed = listed.schedules.find((s) => s.id === due.id);
    assert.equal(missed.outcome_detail, `Launched the Codex agent for ${missed.task_key}.`);
    assert.equal(listed.runs.length, 1);
    assert.equal(listed.runs[0].outcome, "completed");
    assert.equal(listed.schedules.find((s) => s.id === future.id).state, "pending", "the future schedule waits");
    await second.stop();

    // A third boot fires nothing again: the one-shot is done.
    const thirdLaunches = [];
    const third = await boot(t, support, { createSession: async (body) => { thirdLaunches.push(body); return { agent_id: uuidv7(), session_id: uuidv7(), created: true }; }, recordPrompt: async () => {} });
    await sleep(1_000);
    assert.equal(thirdLaunches.length, 0, "no relaunch on the next start");
    const rest = ok(await third.c.request("schedule.list", {}));
    assert.equal(rest.schedules.find((s) => s.id === due.id).state, "completed");
  } finally {
    await stopAll();
  }
});

test("a paired device lists at observe and mutates at operate, scoped to its projects (M12)", opts, async (t) => {
  const support = ownSupport();
  const seed = await seedIdentityStore(support, { tasks: 2 });
  const adapter = fakeAdapter();
  let parts = null;
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true,
    echo: () => {},
    remoteAdapter: adapter.adapter,
    remoteWebDir: webDir(support),
    remoteProbe: async () => {
      const port = parts?.service.gatewayPort;
      if (!port) return null;
      const res = await http(port, "GET", "/.well-known/kairos");
      return res.json?.environment_id ?? null;
    },
    testRemote: (p) => (parts = p),
    testSchedules: { timers: false },
    testReports: { timers: false, resultsRoot: null },
  });
  t.after(async () => {
    daemon.stop();
    await daemon.stopped;
    removeFolder(dirname(support));
  });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const desk = await ksp.KspClient.connect(socketPath(support), { strict: true });
  await desk.hello({ token, role: "desktop", capabilities: [] });
  t.after(() => desk.close());

  const on = await desk.request("remote.configure", cmd({ enabled: true }));
  assert.equal(on.ok, true, JSON.stringify(on.error));
  const onDeadline = Date.now() + 10_000;
  for (;;) {
    const status = (await desk.request("remote.status", {})).body;
    if (status.phase === "on") break;
    if (Date.now() > onDeadline) throw new Error(`remote never turned on: ${JSON.stringify(status)}`);
    await sleep(25);
  }
  const port = parts.service.gatewayPort;
  const store = parts.store;

  // A schedule on the first seed task (project A), added by the desktop.
  const taskA = seed.tasks[0];
  const taskB = seed.tasks.find((task) => task.project_id !== taskA.project_id);
  const added = ok(await desk.request("schedule.add", cmd({ schedule: {
    action: "launch", task_id: taskA.task_id, title: "Scoped launch", prompt: "Run scoped.", fire_at: new Date(Date.now() + 3_600_000).toISOString(), provider: "claude",
  } })));

  // observe reads schedule.list but may not add.
  const observe = await remoteSocket(port, await pairDevice(port, store, { access: "observe" }));
  const listed = await observe.request("schedule.list", {});
  assert.equal(listed.ok, true, JSON.stringify(listed.error));
  assert.equal(listed.body.schedules.length, 1);
  const refused = await observe.request("schedule.add", cmd({ schedule: {
    action: "launch", task_id: taskA.task_id, title: "Phone launch", prompt: "No.", fire_at: new Date(Date.now() + 3_600_000).toISOString(), provider: "claude",
  } }));
  assert.equal(refused.error.code, "E_ACCESS_LEVEL");
  assert.deepEqual(refused.error.details, { needed: "operate", access: "observe" });
  observe.close();

  // operate scoped to task B's project: task A's schedule is invisible and unreachable.
  const scoped = await remoteSocket(port, await pairDevice(port, store, { access: "operate", project_scope: [taskB.project_id] }));
  const filtered = await scoped.request("schedule.list", {});
  assert.equal(filtered.ok, true);
  assert.deepEqual(filtered.body.schedules, [], "the other project's schedule is filtered out");
  const outOfScope = await scoped.request("schedule.add", cmd({ schedule: {
    action: "launch", task_id: taskA.task_id, title: "Phone launch", prompt: "No.", fire_at: new Date(Date.now() + 3_600_000).toISOString(), provider: "claude",
  } }));
  assert.equal(outOfScope.error.code, "E_NOT_FOUND", "an out-of-scope task does not exist for this device");
  const cancelOutOfScope = await scoped.request("schedule.cancel", cmd({ schedule_id: added.schedule.id }));
  assert.equal(cancelOutOfScope.error.code, "E_NOT_FOUND");
  // In scope, operate may add.
  const inScope = await scoped.request("schedule.add", cmd({ schedule: {
    action: "launch", task_id: taskB.task_id, title: "Phone launch", prompt: "Yes.", fire_at: new Date(Date.now() + 3_600_000).toISOString(), provider: "claude",
  } }));
  assert.equal(inScope.ok, true, JSON.stringify(inScope.error));
  scoped.close();
});
