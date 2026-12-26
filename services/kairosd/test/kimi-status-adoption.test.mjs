// Recovery uses real storage/parser/sink and controlled directory notifications. Native fs.watch
// is checked separately; this fixture verifies that nested-file events require a recursive watch.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { kimiAdapter, unknownEntry } from "@kairos/providers";
import { STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { kimiBinding } from "../dist/launch/kimi.js";
import { LaunchRuntime } from "../dist/launch/runtime.js";
import { HookObservationSink } from "../dist/ksp/observations.js";
import { TranscriptDriver } from "../dist/ksp/status-drivers.js";
import { fakeProgram } from "./fake-program.mjs";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

const SID = "session_9452d486-409a-40c0-ab13-3c8db4428ead";
const line = (record) => `${JSON.stringify(record)}\n`;
const until = async (check) => {
  const end = Date.now() + 3_000;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
};

for (const [resumed, alreadyWaiting] of [[false, false], [true, false], [true, true]]) {
  test(`adopting an existing generic Kimi 2.9 runtime restores review/idle status without spawning (${alreadyWaiting ? "review already pending at coordinator restart" : resumed ? "explicit resumed conversation" : "new conversation"})`, async () => {
    const files = scratch("kimi-status-adoption-");
    const store = await openLaunchStore();
    let sink;
    let driver;
    try {
      const home = join(files.dir, "kimi-home");
      mkdirSync(home);
      const binary = fakeProgram(join(files.dir, "kimi"), 'console.log("2.9.0")');
      const seeded = await seedRepo(store, makeRepo(files.dir));
      const host = fakeHost();
      const binding = kimiBinding({ env: { ...process.env, KIMI_CODE_HOME: home } });
      const oldBinding = { ...binding, prepare: async (input) => ({ ...await binding.prepare(input), entry: unknownEntry("kimi", "2.9.0", "macos") }) };
      const created = await makePipeline(store, { host, providers: { kimi: oldBinding } }).pipeline.create(createBody(seeded, { provider: "kimi", provider_options: { binary, argv: resumed ? ["--session", SID] : [] } }));
      if (resumed) await store.run("agent.bind_provider_identity", { agent_id: created.agent_id, provider_session_id: SID });
      const facts = await store.query("launch.own_identity_source", { session_id: created.session_id });
      const original = await store.all("SELECT recovery_payload FROM operations WHERE kind='session.spawn' AND resource_id=?", created.session_id);
      const startedAt = facts.started_at;
      assert.ok(typeof startedAt === "number" && Number.isFinite(startedAt), `start time: ${JSON.stringify(facts)}`);
      const sessionDir = join(home, "sessions", "wd_fixture_0123456789ab", SID);
      const main = join(sessionDir, "agents", "main", "wire.jsonl");
      mkdirSync(join(sessionDir, "agents", "main"), { recursive: true });
      writeFileSync(main, line({ type: "metadata", protocol_version: "1.5", created_at: resumed ? startedAt - 60_000 : startedAt }));
      if (resumed) appendFileSync(main, line({ type: "turn.ended", reason: "completed", agentId: "main", time: startedAt - 30_000 }));
      writeFileSync(join(home, "session_index.jsonl"), line({ sessionId: SID, sessionDir, workDir: facts.cwd }));
      if (alreadyWaiting) appendFileSync(main, line({ type: "interaction.request", agentId: "main", id: "preexisting-review", kind: "user_tool", time: Date.now() }));
      const state = async () => (await store.all("SELECT state FROM sessions WHERE id=?", created.session_id))[0].state;
      sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, generations: { started: (k, e) => void driver.start(k, e), ended: (k) => driver.end(k) } });
      const watches = [];
      driver = new TranscriptDriver({ sink, now: () => Date.now() + 60_000, adapters: { kimi: kimiAdapter }, facts: (k) => store.query("launch.own_identity_source", { session_id: k.session_id }), watchFn: (dir, options, callback) => {
        const watched = { dir, options, callback, closed: false }; watches.push(watched);
        const handle = { on() { return handle; }, close() { watched.closed = true; } }; return handle;
      } });
      const registered = [];
      const runtime = new LaunchRuntime({ storage: store.storage, installId: "test", runtimesDir: join(store.dir, "runtimes"), supportDir: store.dir, socketPath: join(store.dir, "run/ksp.sock"), host: async () => host.port,
        publish() {}, trace() {}, newId: uuidv7, lifecycle: { launch: (k, e, h) => { registered.push(e); sink.launch(k, e, h); }, end: (k) => sink.end(k) }, providers: { kimi: { ...binding, prepare() { throw new Error("adoption must never probe or relaunch"); } } } });
      await runtime.load();
      assert.equal(registered.length, 1);
      assert.ok(kimiAdapter.transcriptSource(registered[0]), JSON.stringify({ adapter: registered[0].adapter, version: registered[0].version_range }));
      const ctx = { cwd: facts.cwd, provider_home: home, spawned_at: startedAt, provider_session_id: resumed ? SID : null, ...(resumed ? { resumed_provider_session_id: SID } : {}) };
      assert.equal(kimiAdapter.transcriptSource(registered[0]).locate(ctx).ok, true, JSON.stringify(ctx));
      await new Promise((r) => setTimeout(r, 100));
      await driver.settled();
      assert.equal(await state(), alreadyWaiting ? "waiting_input" : "running", "replay this runtime's pending review, excluding older conversation history");
      const notify = () => {
        const watched = watches.find((w) => !w.closed && w.dir === join(sessionDir, "agents") && w.options.recursive === true);
        assert.ok(watched, "an existing log upgrades the same agents directory from a shallow to a recursive watch");
        watched.callback();
      };
      if (alreadyWaiting) {
        appendFileSync(main, line({ type: "interaction.resolved", agentId: "main", id: "preexisting-review", time: Date.now() }));
        notify(); assert.ok(await until(async () => await state() === "running"));
      }
      appendFileSync(main, line({ type: "interaction.request", agentId: "main", id: "review-plan", kind: "user_tool", time: Date.now() }));
      notify();
      assert.ok(await until(async () => await state() === "waiting_input"), "plan/user review waits for input instead of showing running");
      appendFileSync(main, line({ type: "interaction.resolved", agentId: "main", id: "review-plan", time: Date.now() }));
      notify();
      assert.ok(await until(async () => await state() === "running"));
      appendFileSync(main, line({ type: "interaction.request", agentId: "main", id: "approve", kind: "approval", time: Date.now() }));
      notify();
      assert.ok(await until(async () => await state() === "waiting_approval"));
      appendFileSync(main, line({ type: "interaction.resolved", agentId: "main", id: "approve", time: Date.now() }) + line({ type: "turn.ended", agentId: "main", reason: "completed", time: Date.now() }));
      notify();
      assert.ok(await until(async () => await state() === "waiting_input"));
      assert.equal(host.spawns.length, 1, "the existing PTY process is never replaced");
      assert.deepEqual(await store.all("SELECT recovery_payload FROM operations WHERE kind='session.spawn' AND resource_id=?", created.session_id), original, "recorded launch permissions and capabilities are immutable");
    } finally {
      driver?.stop(); sink?.stop();
      await store.close(); files.cleanup();
    }
  });
}
