// Cross-platform LaunchPipeline tests for NEXUS secret_ref broker resolution and zero-leak invariants.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { RepoMutex } from "@kairos/git";
import { LaunchPipeline } from "../dist/launch/pipeline.js";
import { nexusBinding } from "../dist/launch/nexus.js";
import { RuntimeTokenCache } from "../dist/launch/tokens.js";

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const fakeBinary = process.platform === "win32" ? "C:\\Nexus\\bin\\nexus-runtime.exe" : "/opt/nexus/bin/nexus-runtime";

/** Minimal in-memory LaunchStorage driving LaunchPipeline.create through spawn_start and launch.finish. */
function makeMemoryStorage(cwd) {
  const ops = new Map();
  const children = new Map();
  const receipts = new Map();
  const views = new Map();
  const applied = [];

  const storage = {
    async query(name, params) {
      if (name === "receipt.get") return receipts.get(params.command_id) ?? null;
      if (name === "launch.by_command") return null;
      if (name === "launch.preflight") {
        return {
          task: { project_id: "proj-1" },
          repositories: [],
          workspace: {
            id: "ws-1",
            kind: "folder",
            state: "ready",
            immutable_path: cwd,
            machine_id: "install-test",
            repository_id: null,
            base_oid: null,
          },
        };
      }
      if (name === "launch.get") return views.get(params.operation_id) ?? null;
      throw new Error(`unexpected query: ${name}`);
    },
    async command(name, args, meta) {
      assert.equal(name, "launch.intent");
      const opId = `op-${randomUUID()}`;
      const spawnId = `sp-${randomUUID()}`;
      const sessionId = randomUUID();
      const agentId = args.new_agent_id;
      const parent = {
        id: opId,
        kind: "agent.launch",
        phase: "intended",
        step: null,
        resource_id: sessionId,
        parent_id: null,
        command_id: meta.command_id,
        input_hash: meta.input_hash,
        recovery_payload: JSON.stringify({
          task_id: args.task_id,
          provider: args.provider,
          provider_options: args.provider_options,
          cols: args.cols,
          rows: args.rows,
          relaunch: false,
          agent_id: agentId,
          session_id: sessionId,
          created: true,
        }),
      };
      const spawnOp = {
        id: spawnId,
        kind: "session.spawn",
        phase: "intended",
        step: null,
        resource_id: sessionId,
        parent_id: opId,
        command_id: null,
        recovery_payload: JSON.stringify({ cols: args.cols, rows: args.rows }),
      };
      const view = {
        parent,
        children: [spawnOp],
        session: {
          session_id: sessionId,
          task_id: args.task_id,
          agent_id: agentId,
          workspace_id: "ws-1",
          runtime_id: `rt-${randomUUID()}`,
          runtime_epoch: 1,
          state: "starting",
          terminating: 0,
          ended: null,
          exit_json: null,
          remediation: null,
          host_instance_id: null,
        },
        workspace: { id: "ws-1", state: "ready", immutable_path: cwd, repository_id: null },
        agent: { id: agentId, task_id: args.task_id, provider: args.provider },
        task: { id: args.task_id, project_id: "proj-1", key: "NX-1" },
      };
      ops.set(opId, parent);
      children.set(spawnId, spawnOp);
      views.set(opId, view);
      return { pending: { operation_id: opId } };
    },
    async apply(name, args) {
      applied.push({ name, args });
      if (name === "launch.spawn_start") {
        const spawnOp = children.get(args.operation_id);
        spawnOp.phase = "applying";
        spawnOp.recovery_payload = JSON.stringify({ launch: args.stored });
        return { result: {} };
      }
      if (name === "launch.finish") {
        const parent = ops.get(args.operation_id);
        parent.phase = args.outcome;
        const view = views.get(args.operation_id);
        view.session.state = args.outcome === "applied" ? "running" : "failed";
        receipts.set(parent.command_id, {
          command_type: "session.create",
          input_hash: parent.input_hash,
          result_json: JSON.stringify(args.result),
          committed_at: Date.now(),
        });
        return { result: {} };
      }
      throw new Error(`unexpected apply: ${name}`);
    },
  };

  return { storage, applied, receipts, ops, children };
}

function makeHarness({ env = {}, bindingBroker, pipelineBroker, spawnImpl } = {}) {
  const cwd = makeTempDir("kairos-nexus-cwd-");
  const runtimesDir = makeTempDir("kairos-nexus-rt-");
  const mem = makeMemoryStorage(cwd);
  const spawns = [];
  const traces = [];
  const emitted = [];
  const pipeline = new LaunchPipeline({
    storage: mem.storage,
    git: {},
    mutex: new RepoMutex(),
    host: async () => ({
      async spawn(body) {
        spawns.push(body);
        return spawnImpl ? spawnImpl(body) : { ok: true, body: { state: "running" } };
      },
      async list() {
        return [];
      },
    }),
    newId: () => randomUUID(),
    provider: (name) =>
      name === "nexus"
        ? nexusBinding({
            env,
            ...(bindingBroker === undefined ? {} : { secretBroker: bindingBroker }),
            resolveBinary: () => fakeBinary,
            runProbe: async () => ({ code: 0, stdout: "nexus-runtime 0.1.0\n", stderr: "", timedOut: false }),
          })
        : null,
    tokens: new RuntimeTokenCache(),
    installId: "install-test",
    runtimesDir,
    baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME, TERM: "xterm-256color", ...env },
    ...(pipelineBroker === undefined ? {} : { secretBroker: pipelineBroker }),
    events: { session: (row, launch) => emitted.push({ row, launch }) },
    trace: (event, fields) => traces.push({ event, ...fields }),
  });
  return { pipeline, mem, spawns, traces, emitted };
}

function nexusCreateBody(options) {
  return {
    command_id: randomUUID(),
    task_id: "task-1",
    agent_id: null,
    provider: "nexus",
    provider_options: options,
    cols: 80,
    rows: 24,
  };
}

test("LaunchPipeline resolves NEXUS secret_ref only into host.spawn env (zero leaks in argv, stored metadata, traces, or receipts)", async () => {
  const secretValue = "nx-live-broker-secret-7744";

  // 1) No broker configured -> fails closed for vault: refs.
  const noBroker = makeHarness();
  let err0;
  await noBroker.pipeline
    .create(nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:nexus-remote" }))
    .catch((e) => (err0 = e.error));
  assert.equal(err0.code, "E_SPAWN_FAILED");
  assert.match(err0.message, /requires a configured secret broker/);
  assert.equal(noBroker.spawns.length, 0);

  // 2) Pipeline-level secretBroker flows through nexusBinding guards.
  const seen = [];
  const withPipelineBroker = makeHarness({
    env: { NEXUS_REMOTE_API_KEY: "ambient-must-not-leak" },
    pipelineBroker: (ref, ctx) => {
      seen.push({ ref, provider: ctx.provider, env_name: ctx.env_name });
      return ref === "vault:nexus-remote" ? secretValue : undefined;
    },
  });
  const res1 = await withPipelineBroker.pipeline.create(
    nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:nexus-remote" }),
  );
  assert.equal(res1.created, true);
  assert.deepEqual(seen, [{ ref: "vault:nexus-remote", provider: "nexus", env_name: "NEXUS_API_KEY" }]);
  assert.equal(withPipelineBroker.spawns.length, 1);
  assert.equal(withPipelineBroker.spawns[0].env.NEXUS_API_KEY, secretValue);
  assert.equal("NEXUS_REMOTE_API_KEY" in withPipelineBroker.spawns[0].env, false);
  assert.equal(withPipelineBroker.spawns[0].argv.some((a) => a.includes(secretValue)), false);

  // 3) env:<VAR> resolves through LaunchPipeline without leaking source env var name or value.
  const envSecret = "nx-env-secret-3311";
  const withEnv = makeHarness({ env: { NEXUS_PEER_TOKEN: envSecret } });
  const res2 = await withEnv.pipeline.create(
    nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "env:NEXUS_PEER_TOKEN" }),
  );
  assert.equal(res2.created, true);
  assert.equal(withEnv.spawns[0].env.NEXUS_API_KEY, envSecret);
  assert.equal("NEXUS_PEER_TOKEN" in withEnv.spawns[0].env, false);

  for (const [h, secret] of [[withPipelineBroker, secretValue], [withEnv, envSecret]]) {
    assert.equal(JSON.stringify(h.mem.applied).includes(secret), false);
    assert.equal(JSON.stringify([...h.mem.receipts.values()]).includes(secret), false);
    assert.equal(JSON.stringify(h.traces).includes(secret), false);
    assert.equal(JSON.stringify(h.emitted).includes(secret), false);
  }
});

test("LaunchPipeline enforces HTTPS by default for remote NEXUS endpoints and redacts secrets from spawn error receipts", async () => {
  const secretValue = "nx-scrub-me-8811";
  let brokerCalled = false;

  const remoteHttp = makeHarness({
    bindingBroker: () => {
      brokerCalled = true;
      return secretValue;
    },
  });
  let errHttp;
  await remoteHttp.pipeline
    .create(nexusCreateBody({ endpoint: "http://192.168.1.50:8080/v1", api_key_secret_ref: "vault:nexus-remote" }))
    .catch((e) => (errHttp = e.error));
  assert.equal(errHttp.code, "E_SPAWN_FAILED");
  assert.match(errHttp.message, /HTTPS/);
  assert.equal(brokerCalled, false);
  assert.equal(remoteHttp.spawns.length, 0);

  // Explicit opt-in allows remote HTTP with broker.
  const remoteHttpOptIn = makeHarness({
    bindingBroker: (ref) => (ref === "vault:nexus-remote" ? secretValue : undefined),
  });
  const ok = await remoteHttpOptIn.pipeline.create(
    nexusCreateBody({
      endpoint: "http://192.168.1.50:8080/v1",
      api_key_secret_ref: "vault:nexus-remote",
      allow_insecure_http: true,
    }),
  );
  assert.equal(ok.created, true);
  assert.equal(remoteHttpOptIn.spawns[0].env.NEXUS_API_KEY, secretValue);

  // Error thrown after secret resolution redacts the resolved secret before receipt/events storage.
  const hostThrow = makeHarness({
    bindingBroker: () => secretValue,
    spawnImpl: async () => {
      throw new Error(`upstream rejected ${secretValue}`);
    },
  });
  let errThrow;
  await hostThrow.pipeline
    .create(nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:nexus-remote" }))
    .catch((e) => (errThrow = e.error));
  assert.equal(errThrow.code, "E_SPAWN_FAILED");
  assert.equal(errThrow.message.includes(secretValue), false);
  assert.match(errThrow.message, /\[REDACTED\]/);
  assert.equal(JSON.stringify([...hostThrow.mem.receipts.values()]).includes(secretValue), false);
});
