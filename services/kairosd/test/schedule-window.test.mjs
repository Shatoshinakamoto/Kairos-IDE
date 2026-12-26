// KAI-156 lane A (M8 section 3.7): the schedule service over real storage workers (migration 0021)
// with an injected clock. Launch provider options reach session.create; launch windows skip a late
// fire or move it to the next day (and a row with no window still fires late, as before); a command
// schedule launches a generic session wrapped in script(1), and when that session ends its run
// records the exit code and output tail.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandArgv } from "@kairos/domain/schedule";
import { uuidv7 } from "@kairos/storage";
import { removeFolder } from "../../../conformance/lib/system.mjs";
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";
import { createScheduleService } from "../dist/schedule/service.js";
import { SCHEDULE_HANDLER_MODULE } from "../dist/schedule/store.js";

const T0 = Math.floor(Date.now() / 60_000) * 60_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NY = "America/New_York";
const iso = (ms) => new Date(ms).toISOString();

async function boot(t, { createSession, logDir = null } = {}) {
  const store = await openIdentityStore({ modules: [SCHEDULE_HANDLER_MODULE] });
  let clock = T0;
  const launches = [];
  const service = createScheduleService({
    storage: store.storage,
    now: () => clock,
    timers: false,
    trace: () => {},
    timeZone: NY,
    commandLogDir: logDir,
    createSession: createSession ?? (async (body) => {
      launches.push(body);
      return { agent_id: uuidv7(), session_id: uuidv7(), created: true };
    }),
    recordPrompt: async () => {},
    deliver: async () => ({ outcome: "sent" }),
  });
  t.after(async () => {
    await service.close();
    await store.close();
  });
  return {
    store,
    service,
    launches,
    setClock: (ms) => { clock = ms; },
    add: (schedule) => service.add({ command_id: uuidv7(clock), schedule }, "cli"),
    retime: (schedule_id, fire_at) => service.retime({ command_id: uuidv7(clock), schedule_id, fire_at: iso(fire_at) }, "cli"),
    list: () => service.list({}),
  };
}

const launch = (task_id, extra = {}) => ({ action: "launch", task_id, title: "Nightly gate", prompt: "Run the gate.", fire_at: iso(T0 + HOUR), provider: "claude", ...extra });
const refused = (pattern) => (error) => {
  assert.equal(error?.error?.code, "E_INVALID_ARGUMENT", JSON.stringify(error?.error ?? String(error)));
  assert.match(error.error.message, pattern);
  return true;
};

test("provider options: argv, role, permissions, and codex_home ride the fired session.create", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const argv = ["-c", "sandbox_workspace_write.network_access=true", "--add-dir", "/Users/me/Documents/ECC"];
  const s = (await d.add(launch(task.task_id, { provider: "codex", provider_options: { argv, role: "orchestrator", permissions: "auto", codex_home: "/Users/me/.codex" } }))).schedule;
  assert.deepEqual(s.provider_options, { argv, role: "orchestrator", permissions: "auto", codex_home: "/Users/me/.codex" });
  assert.equal(s.window_end, null);
  assert.equal(s.on_late, null);
  d.setClock(T0 + HOUR);
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.launches.length, 1);
  assert.deepEqual(d.launches[0].provider_options, { argv, role: "orchestrator", permissions: "auto", codex_home: "/Users/me/.codex", start_args: ["Run the gate."] });
  // Bad options are refused at add, not at 2 AM.
  await assert.rejects(d.add(launch(task.task_id, { provider_options: { permissions: "yolo" } })), refused(/permissions must be one of/));
  await assert.rejects(d.add(launch(task.task_id, { provider_options: { role: "boss" } })), refused(/role must be one of/));
  await assert.rejects(d.add(launch(task.task_id, { provider_options: { codex_home: "/x" } })), refused(/codex_home is an absolute path, for provider codex only/));
});

test("windows: the wire shows window_end and on_late; retime keeps the window's length; refusals", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const s = (await d.add(launch(task.task_id, { window_end: iso(T0 + HOUR + 30 * MIN) }))).schedule;
  assert.equal(s.window_end, iso(T0 + HOUR + 30 * MIN));
  assert.equal(s.on_late, "skip", "skip is the default once a window is given");
  const moved = (await d.retime(s.id, T0 + 3 * HOUR)).schedule;
  assert.equal(moved.window_end, iso(T0 + 3 * HOUR + 30 * MIN), "the window moves with the fire time");
  const listed = (await d.list()).schedules.find((x) => x.id === s.id);
  assert.equal(listed.window_end, iso(T0 + 3 * HOUR + 30 * MIN));

  await assert.rejects(d.add(launch(task.task_id, { window_end: iso(T0 + HOUR + 30_000) })), refused(/1 minute to 31 days after fire_at/));
  await assert.rejects(d.add(launch(task.task_id, { window_end: iso(T0 + 30 * MIN) })), refused(/1 minute to 31 days after fire_at/));
  await assert.rejects(d.add(launch(task.task_id, { on_late: "skip" })), refused(/on_late needs schedule.window_end/));
  await assert.rejects(d.add(launch(task.task_id, { window_end: iso(T0 + 2 * HOUR), on_late: "later" })), refused(/on_late must be one of skip, next_day/));
  await assert.rejects(d.add(launch(task.task_id, { window_end: iso(T0 + 2 * HOUR), on_late: "next_day", repeat_every_ms: DAY })), refused(/next_day is for a one-shot/));
  await assert.rejects(d.add(launch(task.task_id, { window_end: iso(T0 + 3 * HOUR), repeat_every_ms: HOUR })), refused(/no longer than its interval/));
});

test("a one-shot fired after its window is skipped: a skipped run with the late text, no launch, the schedule failed", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const s = (await d.add(launch(task.task_id, { window_end: iso(T0 + HOUR + 30 * MIN) }))).schedule;
  // kairosd was down (or the Mac asleep) until 42 minutes after the fire time.
  d.setClock(T0 + HOUR + 42 * MIN);
  assert.equal(await d.service.runDue(), 0, "nothing launched");
  assert.equal(d.launches.length, 0);
  const { schedules, runs } = await d.list();
  const row = schedules.find((x) => x.id === s.id);
  assert.equal(row.state, "failed");
  const late = `Late: kairosd fired at ${stamp(T0 + HOUR + 42 * MIN)}, after the window ended at ${stamp(T0 + HOUR + 30 * MIN)}. Skipped.`;
  assert.equal(row.outcome_detail, late);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].outcome, "skipped");
  assert.equal(runs[0].detail, late);
  assert.equal(runs[0].scheduled_at, iso(T0 + HOUR));
  assert.equal(runs[0].command, false);
});

test("within the window it fires as before; a row with no window still fires however late (existing schedules unchanged)", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const windowed = (await d.add(launch(task.task_id, { window_end: iso(T0 + HOUR + 30 * MIN) }))).schedule;
  const plain = (await d.add(launch(task.task_id, { title: "Old style", fire_at: iso(T0 + HOUR) }))).schedule;
  d.setClock(T0 + HOUR + 30 * MIN);
  assert.equal(await d.service.runDue(), 2);
  assert.equal(d.launches.length, 2);
  // A legacy row (no window) one day late still fires once.
  const legacy = (await d.add(launch(task.task_id, { title: "Legacy", fire_at: iso(T0 + 2 * HOUR) }))).schedule;
  d.setClock(T0 + 2 * HOUR + DAY);
  assert.equal(await d.service.runDue(), 1);
  const { schedules } = await d.list();
  for (const id of [windowed.id, plain.id, legacy.id]) assert.equal(schedules.find((x) => x.id === id).state, "completed");
});

test("next_day: a late one-shot moves to the same local time the next day, stays pending, and records the move", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const s = (await d.add(launch(task.task_id, { window_end: iso(T0 + HOUR + 30 * MIN), on_late: "next_day" }))).schedule;
  d.setClock(T0 + HOUR + 42 * MIN);
  assert.equal(await d.service.runDue(), 0);
  let { schedules, runs } = await d.list();
  let row = schedules.find((x) => x.id === s.id);
  const nextFire = row.fire_at;
  assert.equal(row.state, "pending");
  assert.equal(nextFire, iso(localNextDay(T0 + HOUR, 1)));
  assert.equal(row.window_end, iso(Date.parse(nextFire) + 30 * MIN), "the window moves too");
  assert.match(row.outcome_detail, /^Late: kairosd fired at .*\. Moved to /);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].outcome, "skipped");
  assert.equal(runs[0].detail, row.outcome_detail);
  // The next day, on time: it launches.
  d.setClock(Date.parse(nextFire) + MIN);
  assert.equal(await d.service.runDue(), 1);
  ({ schedules, runs } = await d.list());
  row = schedules.find((x) => x.id === s.id);
  assert.equal(row.state, "completed");
  assert.equal(runs.length, 2);
});

test("next_day: two days late but inside that day's window, it moves and fires now", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const s = (await d.add(launch(task.task_id, { window_end: iso(T0 + HOUR + 30 * MIN), on_late: "next_day" }))).schedule;
  const second = localNextDay(T0 + HOUR, 2);
  d.setClock(second + 10 * MIN);
  assert.equal(await d.service.runDue(), 1);
  const { schedules, runs } = await d.list();
  const row = schedules.find((x) => x.id === s.id);
  assert.equal(row.state, "completed");
  assert.equal(row.fire_at, iso(second));
  assert.deepEqual(runs.map((r) => [r.outcome, r.scheduled_at]).sort(), [["completed", iso(second)], ["skipped", iso(T0 + HOUR)]].sort());
});

test("a repeating launch skips a late occurrence and keeps its series; the window applies to each occurrence", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const s = (await d.add(launch(task.task_id, { repeat_every_ms: DAY, window_end: iso(T0 + HOUR + 30 * MIN) }))).schedule;
  d.setClock(T0 + HOUR + 2 * HOUR);
  assert.equal(await d.service.runDue(), 0);
  let row = (await d.list()).schedules.find((x) => x.id === s.id);
  assert.equal(row.state, "pending");
  assert.equal(row.fire_at, iso(T0 + HOUR + DAY));
  assert.equal(row.window_end, iso(T0 + HOUR + DAY + 30 * MIN));
  assert.match(row.outcome_detail, /Skipped; the next fire is /);
  // The next occurrence, inside its window: it launches and advances.
  d.setClock(T0 + HOUR + DAY + 20 * MIN);
  assert.equal(await d.service.runDue(), 1);
  row = (await d.list()).schedules.find((x) => x.id === s.id);
  assert.equal(row.fire_at, iso(T0 + HOUR + 2 * DAY));
  const runs = (await d.list()).runs;
  assert.deepEqual(runs.map((r) => r.outcome).sort(), ["completed", "skipped"]);
  assert.ok(runs.every((r) => r.kind === "interval"));
});

test("a command schedule: no prompt, argv and cwd stored, the command line as its prompt; refusals", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const s = (await d.add({ action: "launch", task_id: task.task_id, title: "PR gate", fire_at: iso(T0 + HOUR), provider: "generic", provider_options: { argv: ["./gate.sh", "--dry run"], cwd: "/Users/me/Documents/bot" } })).schedule;
  assert.equal(s.provider, "generic");
  assert.equal(s.prompt, "cd /Users/me/Documents/bot && ./gate.sh '--dry run'");
  assert.deepEqual(s.provider_options, { argv: ["./gate.sh", "--dry run"], cwd: "/Users/me/Documents/bot" });
  const cmd = (extra) => ({ action: "launch", task_id: task.task_id, title: "PR gate", fire_at: iso(T0 + HOUR), provider: "generic", provider_options: { argv: ["/bin/true"] }, ...extra });
  await assert.rejects(d.add(cmd({ prompt: "Run it." })), refused(/takes no prompt/));
  await assert.rejects(d.add(cmd({ provider_options: { argv: [] } })), refused(/non-empty array/));
  await assert.rejects(d.add(cmd({ provider_options: { argv: ["/bin/true"], cwd: "relative" } })), refused(/absolute/));
  await assert.rejects(d.add(cmd({ provider_options: { argv: ["/bin/true"], role: "orchestrator" } })), refused(/not role/));
  await assert.rejects(d.add(cmd({ provider_options: undefined })), refused(/provider_options must be an object/));
});

test("a command run: a generic session in script(1); its exit code and output tail are recorded when the session ends", async (t) => {
  const logDir = mkdtempSync(join(tmpdir(), "kairos-schedule-logs-"));
  t.after(() => removeFolder(logDir));
  let store;
  const sessions = [];
  const d = await boot(t, {
    logDir,
    // The provider path of session.create, as far as storage goes: a real generic session row.
    createSession: async (body) => {
      const session = await store.run("session.create", { task_id: body.task_id, agent_id: null, provider: body.provider, provider_options: body.provider_options });
      await toRunning(store, session);
      sessions.push({ body, session });
      return { agent_id: session.agent_id, session_id: session.session_id, runtime_epoch: session.runtime_epoch, created: true };
    },
  });
  store = d.store;
  const { task } = await seed(d.store);
  const once = (await d.add({ action: "launch", task_id: task.task_id, title: "Gate", fire_at: iso(T0 + HOUR), provider: "generic", provider_options: { argv: ["/bin/sh", "./gate.sh"], cwd: "/srv/bot" } })).schedule;
  const repeat = (await d.add({ action: "launch", task_id: task.task_id, title: "Hourly", fire_at: iso(T0 + HOUR), repeat_every_ms: HOUR, window_end: iso(T0 + HOUR + 10 * MIN), provider: "generic", provider_options: { argv: ["/usr/bin/true"] } })).schedule;
  d.setClock(T0 + HOUR);
  assert.equal(await d.service.runDue(), 2);
  assert.equal(sessions.length, 2);
  assert.deepEqual(readdirSync(logDir), [], "kairosd made the folder; the session writes the logs");

  const first = sessions.find((x) => x.body.title === "Gate");
  const argv = first.body.provider_options.argv;
  const logPath = `${logDir}/${first.body.command_id}.log`;
  assert.deepEqual(argv, commandArgv({ argv: ["/bin/sh", "./gate.sh"], cwd: "/srv/bot" }, logPath, process.platform), "this system's script(1)");
  assert.ok(argv.includes("/usr/bin/script") && argv.includes(logPath));
  assert.equal(first.body.provider_options.start_args, undefined, "a command takes no prompt");

  // Running: the run is completed (it started) with the session, and the schedule says so.
  let { schedules, runs } = await d.list();
  const run = runs.find((r) => r.schedule_id === once.id);
  assert.equal(run.command, true);
  assert.equal(run.session_id, first.session.session_id);
  assert.equal(run.ended_at, null);
  assert.equal(run.exit_code, null);
  assert.match(run.detail, /^Started the command for .*; it is running: cd \/srv\/bot && \/bin\/sh \.\/gate\.sh$/);
  assert.equal(schedules.find((x) => x.id === once.id).state, "completed");

  // The command fails with exit 3 after printing; the host records the exit.
  writeFileSync(logPath, "\x04\b\bchecking 4 PRs\r\nPR 12: \x1b[31mblocked\x1b[0m\r\ngate: 1 blocked\r\n");
  d.setClock(T0 + HOUR + 95_000);
  await trigger(d.store, first.session, { kind: "exit", reason: "exited" }, { exit: { exit_code: 3, signal: null } });
  await d.service.runDue();
  ({ schedules, runs } = await d.list());
  const ended = runs.find((r) => r.schedule_id === once.id);
  assert.equal(ended.outcome, "failed");
  assert.equal(ended.exit_code, 3);
  assert.equal(ended.signal, null);
  assert.equal(ended.output_tail, "checking 4 PRs\nPR 12: blocked\ngate: 1 blocked");
  assert.equal(ended.ended_at, iso(T0 + HOUR + 95_000));
  assert.equal(ended.detail, "The command failed with exit code 3 after 1m 35s. Output: checking 4 PRs ⏎ PR 12: blocked ⏎ gate: 1 blocked");
  const onceRow = schedules.find((x) => x.id === once.id);
  assert.equal(onceRow.state, "failed");
  assert.equal(onceRow.outcome_detail, ended.detail);

  // The hourly command exits 0 without a log: completed; the repeat stays pending with the detail.
  const second = sessions.find((x) => x.body.title === "Hourly");
  await trigger(d.store, second.session, { kind: "exit", reason: "exited" }, { exit: { exit_code: 0, signal: null } });
  await d.service.runDue();
  ({ schedules, runs } = await d.list());
  const hourly = runs.find((r) => r.schedule_id === repeat.id);
  assert.equal(hourly.outcome, "completed");
  assert.equal(hourly.exit_code, 0);
  assert.equal(hourly.output_tail, null);
  const repeatRow = schedules.find((x) => x.id === repeat.id);
  assert.equal(repeatRow.state, "pending");
  assert.equal(repeatRow.fire_at, iso(T0 + 2 * HOUR));
  assert.equal(repeatRow.outcome_detail, "The command exited 0 after 1m 35s.");

  // Settled once: another pass changes nothing.
  await d.service.runDue();
  assert.deepEqual((await d.list()).runs.find((r) => r.schedule_id === once.id), ended);

  // Retention drops the runs after 2 days, and kairosd deletes their logs.
  d.setClock(T0 + HOUR + 3 * DAY);
  await d.service.start();
  assert.deepEqual(readdirSync(logDir), []);
});

test("a running command's run is never pruned, and its schedule's events go out", async (t) => {
  let store;
  const d = await boot(t, {
    createSession: async (body) => {
      const session = await store.run("session.create", { task_id: body.task_id, agent_id: null, provider: body.provider, provider_options: body.provider_options });
      await toRunning(store, session);
      return { agent_id: session.agent_id, session_id: session.session_id, created: true };
    },
  });
  store = d.store;
  const { task } = await seed(d.store);
  await d.add({ action: "launch", task_id: task.task_id, title: "Long job", fire_at: iso(T0 + HOUR), provider: "generic", provider_options: { argv: ["/bin/sleep", "999999"] } });
  d.setClock(T0 + HOUR);
  await d.service.runDue();
  d.setClock(T0 + HOUR + 5 * DAY);
  await d.service.start();
  const rows = await d.store.all("SELECT is_command, ended_at, session_id FROM schedule_runs");
  assert.equal(rows.length, 1, "still running after 5 days: kept");
  assert.equal(rows[0].is_command, 1);
  assert.equal(rows[0].ended_at, null);
});

/** kairosd's run-detail stamp in New York time. */
function stamp(ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: NY, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${parts.timeZoneName}`;
}

/** The same New York wall-clock time `days` later (what next_day moves to). */
function localNextDay(ms, days) {
  const offset = (at) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: NY, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(new Date(at)).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) - Math.floor(at / 1000) * 1000;
  };
  const guess = ms + days * DAY;
  return guess - (offset(guess) - offset(ms));
}
