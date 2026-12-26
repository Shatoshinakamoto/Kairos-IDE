// KAI-240: a command that ends at once. Its exit reaches kairosd while the launch is still recording
// the host's answer to pty.spawn, and that older answer must not bring the session back to running:
// it would stay in `kairos session list` with no process, and an update would wait for it forever.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { client, scriptedHost, socketPath, startedHostPid, tempSupport, trackHost } from "./helpers.mjs";
import { openIdentityStore } from "./identity-helpers.mjs";
import { makeRepo, migrationsWithPending, scratch } from "./launch-helpers.mjs";

const TAIL_HOST = fileURLToPath(new URL("./fixtures/tail-host.mjs", import.meta.url));
const REAL_HOST = process.env.KAIROS_PTY_BIN;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let commands = 0;

async function boot(t, hostBin) {
  let daemon = null;
  t.after(async () => { if (daemon !== null) { daemon.stop(); await daemon.stopped; } });
  const support = tempSupport(t);
  const files = scratch("kairos-exit-at-once-");
  t.after(files.cleanup);
  const repo = makeRepo(files.dir);
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let task;
  try {
    const project = await store.run("project.create", { name: "Exit at once" });
    await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "exit", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "Exit at once" });
  } finally { await store.close({ keep: true }); }
  const schema = migrationsWithPending();
  t.after(schema.cleanup);
  const host = {};
  trackHost(t, host);
  daemon = await startDaemon({
    support, supportOverridden: true, version: "test", ...scriptedHost(t, support, hostBin), strictKsp: true, testNoContextWatch: true, migrationsDir: schema.dir,
    echo: (line) => { const e = JSON.parse(line); if (e.event === "host.start") host.pid = startedHostPid(support, e); },
    testReports: { timers: false, resultsRoot: null }, testSchedules: { timers: false },
  });
  const c = await client.connect(socketPath(support), { timeoutMs: 20_000 }); // Git and the host start slowly on a busy Windows computer; the order of the answers is the subject.
  t.after(() => c.close());
  assert.equal((await c.request("hello", client.helloBody(client.readToken(support), { role: "cli", capabilities: ["terminal.stream", "event.push"] }))).ok, true);
  const launch = async (body) => {
    for (let i = 0; ; i += 1) {
      const r = await c.request("session.create", { command_id: `exit-at-once-${(commands += 1)}`, cols: 80, rows: 24, ...body });
      if (r.ok) return r.body.session_id;
      assert.ok(i < 100 && ["E_HOST_LOST", "E_STARTING"].includes(r.error.code), JSON.stringify(r.error)); // The host link attaches just after ready.
      await sleep(50);
    }
  };
  return {
    /** The sessions SQLite still holds as live, once kairosd has stopped. */
    storedLive: async () => {
      daemon.stop();
      await daemon.stopped;
      const db = new DatabaseSync(join(support, "data", "kairos.db"), { readOnly: true });
      try { return db.prepare("SELECT id FROM sessions WHERE ended IS NULL AND exit_json IS NULL").all().map((row) => row.id); } finally { db.close(); }
    },
    // As `kairos session create` sends it, through the stored launch; and the older direct form.
    stored: (argv) => launch({ task_id: task.task_id, agent_id: null, provider: "generic", provider_options: { argv } }),
    direct: (argv) => launch({ argv, cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, task_id: "KAI-240", agent_id: "exit-at-once" }),
    list: async () => {
      const r = await c.request("session.list", {});
      assert.equal(r.ok, true, JSON.stringify(r.error));
      return new Map(r.body.sessions.map((s) => [s.session_id, s]));
    },
  };
}

for (const path of ["stored", "direct"]) {
  test(`a command that ends at once is listed as exited, not running (${path} launch)`, { timeout: 60_000 }, async (t) => {
    const d = await boot(t, TAIL_HOST);
    const ids = [];
    for (const marker of ["GATE:exit-before-answer", "GATE:exit-after-answer"]) for (let i = 0; i < 5; i += 1) ids.push(await d[path](["/bin/cat", marker]));
    const open = await d[path](["/bin/cat"]);
    await sleep(300);
    const listed = await d.list();
    assert.deepEqual(ids.map((id) => [listed.get(id).state, listed.get(id).exit?.exit_code]), ids.map(() => ["exited", 3]));
    assert.equal(listed.get(open).state, "running", "a command that goes on stays listed");
    if (path === "stored") assert.deepEqual(await d.storedLive(), [open], "the stored sessions agree");
  });
}

test("the same with the real terminal host", { timeout: 90_000, skip: !REAL_HOST && "needs KAIROS_PTY_BIN" }, async (t) => {
  const d = await boot(t, REAL_HOST);
  const ids = [];
  for (let i = 0; i < 12; i += 1) ids.push(await d.stored(["/bin/sh", "-c", "exit 3"]));
  let listed;
  for (let i = 0; i < 100; i += 1) { listed = await d.list(); if (ids.every((id) => listed.get(id).state === "exited")) break; await sleep(50); }
  assert.deepEqual(ids.map((id) => [listed.get(id).state, listed.get(id).exit?.exit_code]), ids.map(() => ["exited", 3]));
});
