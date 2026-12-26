// Durable provider resume and ordinary termination against real workers/Git and controlled host I/O.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { openStorage, uuidv7 } from "@kairos/storage";
import { unknownEntry } from "@kairos/providers";
import { codexBinding } from "../dist/launch/codex.js";
import { DurableTerminator } from "../dist/launch/terminate.js";
import { LaunchRuntime } from "../dist/launch/runtime.js";
import { inputHash } from "../dist/state.js";
import { connectHost } from "../dist/host-link.js";
import { fakeProgram } from "./fake-cli.mjs";
import { createBody, fakeHost, kspCode, makePipeline, makeRepo, migrationsWithPending, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const session = async (store, id) => (await store.all("SELECT * FROM sessions WHERE id = ?", id))[0];
const resumeBody = (created) => ({ command_id: uuidv7(), session_id: created.session_id });
const terminateBody = (created) => ({ command_id: uuidv7(), session_id: created.session_id, runtime_epoch: created.runtime_epoch, grace_ms: 237 });
const commandMeta = (type, body) => ({ command_id: body.command_id, command_type: type, input_hash: inputHash(body), client_role: "cli" });

async function fixture(t, { host = fakeHost(), waitMs, store: supplied, script = "process.exit(7);" } = {}) {
  const store = supplied ?? await openLaunchStore();
  if (!supplied) t.after(() => store.close());
  const repo = scratch("kairos-lifecycle-");
  t.after(repo.cleanup);
  const seeded = await seedRepo(store, makeRepo(repo.dir));
  const binary = fakeProgram(join(repo.dir, "scripted-codex"), `if (process.argv.includes("--version")) { console.log("codex-cli 0.165.0"); process.exit(0); }\n${script}`);
  const home = join(repo.dir, "codex-home");
  mkdirSync(home);
  const providers = { codex: codexBinding({ supportDir: store.dir, socketPath: join(store.dir, "run", "ksp.sock"), env: process.env }) };
  const options = { host, providers, ...(waitMs === undefined ? {} : { waitMs }) };
  let { pipeline, tokens } = makePipeline(store, { host, providers });
  const created = await pipeline.create(createBody(seeded, { provider: "codex", provider_options: { binary, codex_home: home, argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"] } }), "cli");
  if (waitMs !== undefined) pipeline = makePipeline(store, { ...options, tokens }).pipeline;
  return { store, host, pipeline, tokens, providers, options, created, seeded };
}

async function endAndBind(f) {
  const conversation = uuidv7();
  await f.store.run("agent.bind_provider_identity", { agent_id: f.created.agent_id, provider_session_id: conversation });
  await f.store.apply("session.trigger", { session_id: f.created.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
  f.host.running.clear();
  return conversation;
}

test("twenty open resume retries preserve identity, advance once, replace tokens and never spawn twice", { timeout: 60_000 }, async (t) => {
  const entered = deferred();
  const release = deferred();
  const host = fakeHost({ answer: async (_body, n) => {
    if (n === 2) { entered.resolve(); await release.promise; }
    return { ok: true, body: { state: "running" } };
  } });
  t.after(() => release.resolve());
  const f = await fixture(t, { host, waitMs: 5 });
  const before = await session(f.store, f.created.session_id);
  const conversation = await endAndBind(f);
  const body = resumeBody(f.created);
  const initial = kspCode(f.pipeline.resume(body, "cli"));
  await entered.promise;
  const retries = await Promise.all(Array.from({ length: 20 }, () => kspCode(f.pipeline.resume(body, "cli"))));
  assert.deepEqual(retries, Array(20).fill("E_IN_PROGRESS"));
  assert.equal(host.spawns.length, 2, "one create and exactly one resume");
  release.resolve();
  assert.equal(await initial, "E_IN_PROGRESS");
  // Releasing host I/O is not the writer's terminal commit. Keep the request wait at 5 ms.
  while (await f.store.query("receipt.get", { command_id: body.command_id }) === null) {
    await sleep(20, undefined, { signal: t.signal });
  }
  const resumed = await f.pipeline.resume(body, "cli");
  assert.equal(resumed.session_id, f.created.session_id);
  assert.equal(resumed.runtime_epoch, 2);
  assert.equal(resumed.receipt.replayed, true);
  assert.equal(resumed.receipt.type, "session.resume");
  const after = await session(f.store, f.created.session_id);
  for (const field of ["id", "agent_id", "task_id", "workspace_id"]) assert.equal(after[field], before[field]);
  assert.notEqual(after.runtime_id, before.runtime_id);
  assert.notEqual(after.hook_token_hash, before.hook_token_hash);
  assert.notEqual(after.report_token_hash, before.report_token_hash);
  assert.equal(f.tokens.runtimeToken(before.report_token_hash), null);
  assert.equal(f.tokens.runtimeToken(before.hook_token_hash), null);
  assert.equal(f.tokens.runtimeToken(after.report_token_hash).runtime_epoch, 2);
  assert.deepEqual(host.spawns[1].argv.slice(1, 3), ["resume", conversation]);
  assert.ok(!host.spawns[1].argv.includes("--last"));
  assert.equal(host.spawns[1].cwd, host.spawns[0].cwd);
  const operations = await f.store.all("SELECT * FROM operations WHERE command_id = ?", body.command_id);
  assert.deepEqual(operations.map((o) => [o.kind, o.phase, o.parent_id, o.client_role]), [["session.resume", "applied", null, "cli"]]);
  const [receipt] = await f.store.all("SELECT client_role FROM command_receipts WHERE command_id = ?", body.command_id);
  assert.equal(receipt.client_role, "cli");
  const serialized = JSON.stringify(await f.store.all("SELECT * FROM operations")) + JSON.stringify(await f.store.all("SELECT * FROM events"));
  assert.ok(!serialized.includes(host.spawns[1].env.KAIROS_REPORT_TOKEN));
  assert.ok(!serialized.includes(after.report_token_hash) && !serialized.includes(after.hook_token_hash));
  assert.equal(host.spawns.length, 2);
});

test("lost resume answer reconciles a landed generation without preparing or spawning again", async (t) => {
  const host = fakeHost({ answer: (_body, n) => n === 2 ? "lost" : { ok: true, body: { state: "running" } } });
  const f = await fixture(t, { host });
  await endAndBind(f);
  const body = resumeBody(f.created);
  assert.equal(await kspCode(f.pipeline.resume(body, "cli")), "E_HOST_LOST");
  const noProbe = { ...f.providers.codex, prepare: () => { throw new Error("recovery must not probe current provider"); } };
  const entered = deferred();
  const release = deferred();
  const duplicateReady = deferred();
  t.after(() => release.resolve());
  const list = host.port.list;
  let listCalls = 0;
  host.port.list = async () => { listCalls += 1; entered.resolve(); await release.promise; return list(); };
  let openReads = 0;
  const storage = f.store.storage;
  const observedStore = { ...f.store, storage: {
    command: (...args) => storage.command(...args), apply: (...args) => storage.apply(...args),
    query: async (name, params) => {
      const result = await storage.query(name, params);
      // Resolve on the next event-loop turn, after the duplicate's await continuation joins.
      if (name === "launch.by_command" && ++openReads === 2) setImmediate(duplicateReady.resolve);
      return result;
    },
  } };
  const recovered = makePipeline(observedStore, { host, providers: { codex: noProbe } }).pipeline;
  const adopting = recovered.resume(body, "cli");
  await entered.promise;
  const duplicate = recovered.resume(body, "cli");
  await duplicateReady.promise;
  release.resolve();
  const [answer, joined] = await Promise.all([adopting, duplicate]);
  assert.equal(answer.runtime_epoch, 2);
  assert.equal(answer.receipt.replayed, false, "this request first commits the adopted terminal receipt");
  assert.deepEqual(joined, { ...answer, receipt: { ...answer.receipt, replayed: true } }, "active duplicate joins the same driver");
  assert.deepEqual(await recovered.resume(body, "cli"), joined, "later request replays the stored receipt");
  assert.equal(listCalls, 1);
  await recovered.recover();
  assert.equal(host.spawns.length, 2);
  // Row 4 of a resumed generation (KAI-159): it got no prompt, so it is live at its prompt.
  assert.equal((await session(f.store, f.created.session_id)).state, "waiting_input");
});

test("a resumed child that exited while the coordinator was absent ends atomically with its receipt", async (t) => {
  const host = fakeHost({ answer: (_body, n) => n === 2 ? "lost" : { ok: true, body: { state: "running" } } });
  const f = await fixture(t, { host });
  await endAndBind(f);
  const body = resumeBody(f.created);
  assert.equal(await kspCode(f.pipeline.resume(body, "cli")), "E_HOST_LOST");
  const report = [...host.running.values()].find((r) => r.runtime_epoch === 2);
  report.state = "exited";
  report.exit = { reason: "exited", code: 0, signal: null };
  await makePipeline(f.store, f.options).pipeline.recover();
  const row = await session(f.store, f.created.session_id);
  assert.equal(row.state, "sleeping");
  assert.equal(row.report_token_hash, null);
  assert.equal(row.hook_token_hash, null);
  const [receipt] = await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", body.command_id);
  const [ended] = await f.store.all("SELECT command_id FROM events WHERE type = 'runtime.ended' AND aggregate_id = ? AND json_extract(payload_json, '$.runtime_epoch') = 2", row.id);
  assert.equal(ended.command_id, receipt.command_id);
  assert.equal(receipt.client_role, "cli");
  assert.equal(host.spawns.length, 2);
});

test("unbound, live, unavailable and unverified resume refusals open no operation or spawn", async (t) => {
  const f = await fixture(t);
  assert.equal(await kspCode(f.pipeline.resume(resumeBody(f.created))), "E_RESUME_NOT_AVAILABLE");
  await f.store.apply("session.trigger", { session_id: f.created.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" } });
  f.host.running.clear();
  assert.equal(await kspCode(f.pipeline.resume(resumeBody(f.created))), "E_RESUME_NOT_AVAILABLE");
  await f.store.run("agent.bind_provider_identity", { agent_id: f.created.agent_id, provider_session_id: uuidv7() });
  const before = await session(f.store, f.created.session_id);
  await f.store.sql("UPDATE workspaces SET state = 'missing' WHERE id = ?", before.workspace_id);
  assert.equal(await kspCode(f.pipeline.resume(resumeBody(f.created))), "E_WORKSPACE_UNAVAILABLE");
  await f.store.sql("UPDATE workspaces SET state = 'ready' WHERE id = ?", before.workspace_id);
  await f.store.sql("UPDATE operations SET recovery_payload = json_set(recovery_payload, '$.launch.manifest_entry', json(?)) WHERE kind = 'session.spawn' AND resource_id = ?", JSON.stringify(unknownEntry("codex", "future", "macos")), before.id);
  assert.equal(await kspCode(f.pipeline.resume(resumeBody(f.created))), "E_RESUME_NOT_AVAILABLE");
  assert.equal((await f.store.all("SELECT * FROM operations WHERE kind = 'session.resume'")).length, 0);
  assert.equal(f.host.spawns.length, 1);
  assert.equal((await session(f.store, before.id)).epoch, 1);
});

test("terminate commits state, role, semantic intent and receipt before the host; replay does no I/O", async (t) => {
  const f = await fixture(t);
  const body = terminateBody(f.created);
  const entered = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const seen = [];
  const terminator = new DurableTerminator({ storage: f.store.storage, trace() {}, host: async () => ({
    list: () => f.host.port.list(),
    terminate: async (sent) => {
      const row = await session(f.store, body.session_id);
      const [receipt] = await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", body.command_id);
      const [event] = await f.store.all("SELECT * FROM events WHERE type = 'session.terminate_requested' AND command_id = ?", body.command_id);
      seen.push({ sent, terminating: row.terminating, receipt, event });
      entered.resolve();
      await release.promise;
      return { ok: true, body: { state: "terminating" } };
    },
  }) });
  const answer = await terminator.terminate(body, "cli");
  assert.equal(answer.state, "terminating");
  assert.equal(answer.receipt.replayed, false);
  await entered.promise;
  assert.equal(seen[0].terminating, 1);
  assert.equal(seen[0].receipt.client_role, "cli");
  assert.equal(JSON.parse(seen[0].event.payload_json).grace_ms, body.grace_ms);
  assert.equal(seen[0].event.operation_id, null);
  assert.deepEqual(seen[0].sent, { session_id: body.session_id, runtime_epoch: 1, grace_ms: body.grace_ms });
  assert.deepEqual(await terminator.terminate(body, "cli"), { ...answer, receipt: { ...answer.receipt, replayed: true } });
  assert.equal(await kspCode(terminator.terminate({ ...body, grace_ms: 238 }, "cli")), "E_IDEMPOTENCY_CONFLICT");
  release.resolve();
  await terminator.settled();
  assert.equal(seen.length, 1);
  assert.equal((await f.store.all("SELECT * FROM operations WHERE command_id = ?", body.command_id)).length, 0);
});

test("runtime port preserves resumed launch metadata and ends the terminated generation once", async (t) => {
  const f = await fixture(t);
  await f.store.run("agent.bind_provider_identity", { agent_id: f.created.agent_id, provider_session_id: uuidv7() });
  const published = [];
  const lifecycle = [];
  const runtime = new LaunchRuntime({ storage: f.store.storage, installId: "install-test", supportDir: f.store.dir, socketPath: join(f.store.dir, "run", "ksp.sock"), runtimesDir: join(f.store.dir, "runtimes"),
    host: async () => ({ ...f.host.port, terminate: async () => ({ ok: true, body: { state: "terminating" } }) }), providers: f.providers, newId: uuidv7, publish: (record) => published.push(record), trace() {},
    lifecycle: { launch: (key) => lifecycle.push(["launch", key.runtime_epoch]), launchOutput: () => null, end: (key) => lifecycle.push(["end", key.runtime_epoch]) },
  });
  const [original] = await runtime.load();
  runtime.observe([{ ...original, state: "exited", exit: { reason: "exited", code: 0 } }]);
  await runtime.settled();
  f.host.running.clear();
  const resumed = await runtime.pipeline.resume(resumeBody(f.created), "cli");
  const [record] = await runtime.load();
  assert.equal(record.runtime_epoch, 2);
  assert.equal(record.cwd, original.cwd);
  assert.equal(record.argv[1], "resume");
  assert.equal(published.at(-1).cwd, original.cwd, "terminal launch publication retains the workspace");
  assert.equal(published.at(-1).argv[1], "resume");
  await runtime.terminator.terminate(terminateBody(resumed), "cli");
  await runtime.settled();
  assert.equal(published.at(-1).state, "terminating");
  runtime.observe([{ ...record, state: "exited", exit: { reason: "terminated", code: 0 } }]);
  await runtime.settled();
  assert.equal((await session(f.store, resumed.session_id)).state, "cancelled");
  assert.deepEqual(lifecycle, [["launch", 1], ["end", 1], ["launch", 2], ["end", 2]]);
});

test("starting terminate names its real open operation, has no effect, and the same command succeeds after launch", async (t) => {
  const entered = deferred();
  const release = deferred();
  t.after(() => release.resolve());
  const host = fakeHost({ answer: async (_body, n) => { if (n === 2) { entered.resolve(); await release.promise; } return { ok: true, body: { state: "running" } }; } });
  const f = await fixture(t, { host });
  await endAndBind(f);
  const resume = f.pipeline.resume(resumeBody(f.created), "cli");
  await entered.promise;
  const key = { session_id: f.created.session_id, runtime_epoch: 2 };
  const body = terminateBody(key);
  const effects = [];
  const traces = [];
  const terminator = new DurableTerminator({ storage: f.store.storage, trace: (type, details) => traces.push({ type, details }), host: async () => ({ list: () => host.port.list(), terminate: async (sent) => { effects.push(sent); return { ok: true, body: { state: "terminating" } }; } }) });
  const before = await session(f.store, body.session_id);
  const refusal = await terminator.terminate(body, "cli").catch((error) => error.error);
  assert.equal(refusal.code, "E_OPERATION_OPEN");
  assert.equal(refusal.retryable, true);
  const [operation] = await f.store.all("SELECT id, phase FROM operations WHERE resource_id = ? AND kind = 'session.resume' AND phase = 'applying'", body.session_id);
  assert.equal(refusal.details.operation_id, operation.id);
  assert.equal(refusal.details.phase, operation.phase);
  assert.deepEqual(await session(f.store, body.session_id), before);
  assert.deepEqual(await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", body.command_id), []);
  assert.deepEqual(await f.store.all("SELECT * FROM events WHERE command_id = ?", body.command_id), []);
  assert.deepEqual(effects, []);
  release.resolve();
  await resume;
  // Deliberate invariant-negative: a starting row with no open operation must not claim a busy owner.
  await f.store.sql("UPDATE sessions SET state = 'starting' WHERE id = ?", body.session_id);
  const invalid = { ...body, command_id: uuidv7() };
  assert.equal(await kspCode(terminator.terminate(invalid, "cli")), "E_INTERNAL");
  assert.equal(traces.at(-1).type, "attention.terminate_invariant");
  assert.deepEqual(await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", invalid.command_id), []);
  await f.store.sql("UPDATE sessions SET state = 'running' WHERE id = ?", body.session_id);
  const answer = await terminator.terminate(body, "cli");
  assert.equal(answer.receipt.replayed, false);
  await terminator.settled();
  assert.equal(effects.length, 1);
});

test("the same runtime reconciles pending termination after transient host loss without a startup or resume", async (t) => {
  const f = await fixture(t);
  let attached = false;
  const effects = [];
  const terminator = new DurableTerminator({ storage: f.store.storage, trace() {}, host: async () => {
    if (!attached) throw new Error("transient disconnected link");
    return { list: () => f.host.port.list(), terminate: async (sent) => {
      effects.push(sent);
      f.host.running.get(`${sent.session_id}/${sent.runtime_epoch}`).state = "terminating";
      return { ok: true, body: { state: "terminating" } };
    } };
  } });
  const body = terminateBody(f.created);
  const answer = await terminator.terminate(body, "cli");
  await terminator.settled();
  assert.equal(effects.length, 0);
  attached = true;
  await terminator.recover();
  assert.equal(effects.length, 1);
  await terminator.recover();
  assert.equal(effects.length, 1, "host already terminating: no second effect");
  assert.deepEqual(await terminator.terminate(body, "cli"), { ...answer, receipt: { ...answer.receipt, replayed: true } });
  assert.equal(f.host.spawns.length, 1);
  assert.equal((await session(f.store, body.session_id)).epoch, 1);
  assert.equal((await f.store.all("SELECT * FROM operations WHERE kind = 'session.resume'")).length, 0);
});

test("restart recovers ordinary terminate intent and an intended resume is refused without a spawn", async (t) => {
  const location = scratch("kairos-lifecycle-restart-");
  const migrations = migrationsWithPending();
  let storage;
  const config = { supportDir: location.dir, lock: { path: join(location.dir, "run", "kairosd.lock"), acquiredAt: Date.now() }, appVersion: "test", migrationsDir: migrations.dir,
    handlerModules: [new URL("../../../packages/domain/dist/module.js", import.meta.url).href, new URL("./fixtures/identity-handlers.mjs", import.meta.url).href, new URL("../dist/launch/module.js", import.meta.url).href] };
  t.after(async () => { await storage?.close(); migrations.cleanup(); location.cleanup(); });
  const store = { dir: location.dir, get storage() { return storage; },
    run: async (name, args) => (await storage.command(name, args, commandMeta(name, { command_id: uuidv7(), ...args }))).result,
    apply: async (name, args) => (await storage.apply(name, args)).result,
    all: (sql, ...params) => storage.query("test.all", { sql, params }),
  };
  storage = await openStorage(config);
  const f = await fixture(t, { store });
  const body = terminateBody(f.created);
  const failedHost = new DurableTerminator({ storage, trace() {}, host: async () => { throw new Error("host link absent"); } });
  const first = await failedHost.terminate(body, "cli");
  await failedHost.settled();
  await storage.close();
  storage = await openStorage(config);
  const sent = [];
  const recovered = new DurableTerminator({ storage, trace() {}, host: async () => ({ list: () => f.host.port.list(), terminate: async (key) => { sent.push(key); return { ok: true, body: { state: "terminating" } }; } }) });
  await recovered.recover();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].grace_ms, body.grace_ms);
  assert.deepEqual(await recovered.terminate(body, "cli"), { ...first, receipt: { ...first.receipt, replayed: true } });
  assert.equal(sent.length, 1);
  await store.apply("session.trigger", { session_id: body.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "terminated" } });
  f.host.running.clear();
  await store.run("agent.bind_provider_identity", { agent_id: f.created.agent_id, provider_session_id: uuidv7() });
  const source = await storage.query("launch.resume_source", { session_id: body.session_id });
  const resume = resumeBody(f.created);
  await storage.command("launch.resume_intent", { session_id: body.session_id, expected_epoch: 1, source_operation_id: source.source.operation_id }, commandMeta("session.resume", resume));
  await storage.close();
  storage = await openStorage(config);
  let prepares = 0;
  const driver = makePipeline(store, { host: f.host, providers: { codex: { ...f.providers.codex, prepare() { prepares += 1; throw new Error("startup must never prepare an intended resume"); } } } }).pipeline;
  await driver.recover();
  const refusal = await driver.resume(resume, "cli").catch((error) => error.error);
  assert.equal(refusal.code, "E_SPAWN_FAILED");
  assert.equal(refusal.details.receipt.replayed, true);
  assert.equal(refusal.details.session.runtime_epoch, 2);
  assert.equal((await session(store, body.session_id)).state, "sleeping", "KAI-233: the conversation is intact");
  assert.equal(f.host.spawns.length, 1);
  assert.equal(prepares, 0);
  const [receipt] = await store.all("SELECT client_role FROM command_receipts WHERE command_id = ?", resume.command_id);
  assert.equal(receipt.client_role, "cli");
});

test("native provider child resumes only its observed conversation in the same workspace after durable terminate", { timeout: 60_000, skip: !process.env.KAIROS_PTY_BIN && "requires reviewed native host under the heavy guard" }, async (t) => {
  const store = await openLaunchStore();
  const endpoint = join(store.dir, "pty.sock");
  const tokenFile = join(store.dir, "pty.token");
  const token = randomBytes(32).toString("hex");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const proc = spawn(process.env.KAIROS_PTY_BIN, ["--endpoint", endpoint, "--token-file", tokenFile, "--model", "none", "--log-file", join(store.dir, "host.log")], { stdio: "ignore" });
  let startError;
  proc.on("error", (error) => { startError = error; });
  const stopped = new Promise((resolve) => proc.once("close", resolve));
  let connection;
  let key;
  let events = Promise.resolve();
  const errors = [];
  const output = [];
  const spawns = [];
  t.after(async () => {
    try { if (connection && key) await connection.request("pty.terminate", { ...key, grace_ms: 1_000 }); } finally {
      connection?.close();
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
      await stopped;
      await events;
      await store.close();
    }
  });
  while (!connection) {
    if (startError) throw startError;
    if (proc.exitCode !== null) throw new Error("reviewed host exited before hello");
    try {
      connection = await connectHost(endpoint, { token, controllerEpoch: 1, version: "launch-lifecycle-test" }, {
        onBinary: (frame) => output.push(frame.payload),
        onEvent: (event) => {
          if (event.type !== "session.state" || event.body.state !== "exited") return;
          events = events.then(() => store.apply("session.trigger", { session_id: event.body.session_id, runtime_epoch: event.body.runtime_epoch, trigger: { kind: "exit", reason: event.body.exit?.reason ?? "exited" }, exit: event.body.exit })).catch((error) => { errors.push(error); });
        },
      });
    } catch { await sleep(20, undefined, { signal: t.signal }); }
  }
  const host = { reachable: true, port: {
    spawn: (body) => { key = { session_id: body.session_id, runtime_epoch: body.runtime_epoch }; spawns.push(body); return connection.request("pty.spawn", body); },
    list: async () => { const result = await connection.request("session.list", {}); return result.ok ? result.body.sessions : null; },
    terminate: (body) => connection.request("pty.terminate", body),
  } };
  const conversation = uuidv7();
  // PWD counts only when it names the folder the agent really runs in, as a shell does it.
  const script = `const real = process.getBuiltinModule("node:fs").realpathSync.native;\nconst folder = real(process.cwd()) === real(process.env.PWD) ? process.env.PWD : process.cwd();\nconsole.log(process.argv[2] === "resume" ? ["RESUMED", process.argv[3], process.env.KAIROS_RUNTIME_EPOCH, folder].join(":") : "CONVERSATION:${conversation}");\nprocess.stdin.pipe(process.stdout);`;
  const f = await fixture(t, { host, store, script });
  const subscribe = async (ref) => {
    const result = await connection.request("stream.subscribe", { session_id: ref.session_id, runtime_epoch: ref.runtime_epoch, mode: "lossy", from_seq: "oldest", priority: "focused" });
    assert.equal(result.ok, true, JSON.stringify(result.error));
  };
  const waitFor = async (predicate) => {
    while (!await predicate()) {
      if (errors.length > 0) throw errors[0];
      await sleep(20, undefined, { signal: t.signal });
    }
  };
  await subscribe(f.created);
  await waitFor(() => Buffer.concat(output).toString("utf8").includes(`CONVERSATION:${conversation}`));
  await store.run("agent.bind_provider_identity", { agent_id: f.created.agent_id, provider_session_id: conversation });
  const before = await session(store, f.created.session_id);
  const terminator = new DurableTerminator({ storage: store.storage, trace() {}, host: async () => host.port });
  const terminated = await terminator.terminate(terminateBody(f.created), "cli");
  assert.equal(terminated.receipt.type, "session.terminate");
  await terminator.settled();
  await waitFor(async () => (await session(store, before.id)).exit_json !== null);
  const body = resumeBody(f.created);
  const resumed = await f.pipeline.resume(body, "cli");
  await subscribe(resumed);
  await waitFor(() => Buffer.concat(output).toString("utf8").includes(`RESUMED:${conversation}:2:${spawns[0].cwd}`));
  const after = await session(store, before.id);
  assert.equal(resumed.session_id, f.created.session_id);
  assert.equal(after.workspace_id, before.workspace_id);
  assert.notEqual(after.runtime_id, before.runtime_id);
  assert.equal(f.tokens.runtimeToken(before.report_token_hash), null);
  assert.equal(spawns.length, 2);
  assert.deepEqual(spawns[1].argv.slice(1, 3), ["resume", conversation]);
  assert.deepEqual(errors, []);
  const replay = await f.pipeline.resume(body, "cli");
  assert.equal(replay.receipt.replayed, true);
  assert.equal(spawns.length, 2);
});
