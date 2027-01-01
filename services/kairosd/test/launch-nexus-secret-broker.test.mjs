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
import {
  DAEMON_SECRET_KEYCHAIN_SERVICE,
  createLaunchSecretBroker,
  createOsKeychainReader,
} from "../dist/launch/secret-broker.js";
import { RuntimeTokenCache } from "../dist/launch/tokens.js";
import { createVaultService, memoryKeyStore } from "../dist/vault/index.js";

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
function makeMemoryStorage(cwd, { projectId = "proj-1", taskProjectId = projectId, taskKey = "NX-1" } = {}) {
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
          task: { project_id: projectId },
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
        task: { id: args.task_id, project_id: taskProjectId, key: taskKey },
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

function makeHarness({ env = {}, bindingBroker, pipelineBroker, spawnImpl, projectId, taskProjectId, taskKey } = {}) {
  const cwd = makeTempDir("kairos-nexus-cwd-");
  const runtimesDir = makeTempDir("kairos-nexus-rt-");
  const mem = makeMemoryStorage(cwd, { projectId, taskProjectId, taskKey });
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

function makeVaultFixture() {
  const support = makeTempDir("kairos-nexus-vault-");
  const projectA = "11111111-1111-4111-8111-111111111111";
  const projectB = "22222222-2222-4222-8222-222222222222";
  const projects = new Set([projectA, projectB]);
  const tasks = new Map([
    ["task-a", { id: "task-a", key: "NXA-1", project_id: projectA }],
    ["task-b", { id: "task-b", key: "NXB-1", project_id: projectB }],
  ]);
  const vault = createVaultService({
    support,
    storage: {
      async query(name, params) {
        assert.equal(name, "files.root");
        if (params.kind === "project") {
          return projects.has(params.project_id) ? { kind: "project", project: { id: params.project_id } } : { kind: "project", project: null };
        }
        if (params.kind === "task") {
          return { kind: "task", task: tasks.get(params.task_id) ?? null };
        }
        return null;
      },
    },
    keyStore: memoryKeyStore(),
    verifySystemPassword: null,
  });
  return { vault, projectA, projectB };
}

test("async VaultService secret broker resolves strictly within the task's project_id, audits as exec, and refuses cross-project or unauthorized launches", async () => {
  const { vault, projectA, projectB } = makeVaultFixture();
  const secretA = "nx-vault-project-a-secret-5512";
  const secretB = "nx-vault-project-b-secret-9988";

  await vault.set(
    { role: "desktop", binding: null },
    { command_id: randomUUID(), project_id: projectA, key: "NEXUS_REMOTE_TOKEN", kind: "secret", value: secretA },
  );
  await vault.set(
    { role: "desktop", binding: null },
    { command_id: randomUUID(), project_id: projectB, key: "NEXUS_B_ONLY_TOKEN", kind: "secret", value: secretB },
  );

  const daemonBroker = createLaunchSecretBroker({ vault: () => vault });

  // 1) Happy path: desktop launch resolves projectA's vault:<KEY> strictly into host.spawn env.
  const okA = makeHarness({ projectId: projectA, taskProjectId: projectA, taskKey: "NXA-1", pipelineBroker: daemonBroker });
  const resA = await okA.pipeline.create({
    ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:NEXUS_REMOTE_TOKEN" }),
    task_id: "task-a",
  });
  assert.equal(resA.created, true);
  assert.equal(okA.spawns.length, 1);
  assert.equal(okA.spawns[0].env.NEXUS_API_KEY, secretA);
  assert.equal(okA.spawns[0].argv.some((a) => a.includes(secretA)), false);
  assert.equal(JSON.stringify(okA.mem.applied).includes(secretA), false);
  assert.equal(JSON.stringify([...okA.mem.receipts.values()]).includes(secretA), false);
  assert.equal(JSON.stringify(okA.traces).includes(secretA), false);
  assert.equal(JSON.stringify(okA.emitted).includes(secretA), false);

  const auditA = await vault.audit({ role: "desktop", binding: null }, { project_id: projectA });
  assert.equal(auditA.entries[0].action, "exec");
  assert.equal(auditA.entries[0].actor_role, "desktop");
  assert.deepEqual(auditA.entries[0].keys, ["NEXUS_REMOTE_TOKEN"]);
  assert.equal(JSON.stringify(auditA).includes(secretA), false);

  // 2) CLI launch also works cleanly.
  const okCli = makeHarness({ projectId: projectA, taskProjectId: projectA, taskKey: "NXA-1", pipelineBroker: daemonBroker });
  const resCli = await okCli.pipeline.create(
    {
      ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:NEXUS_REMOTE_TOKEN" }),
      task_id: "task-a",
    },
    "cli",
  );
  assert.equal(resCli.created, true);
  assert.equal(okCli.spawns[0].env.NEXUS_API_KEY, secretA);

  // 3) Cross-project lookup: task-a cannot read projectB's key.
  const crossKey = makeHarness({ projectId: projectA, taskProjectId: projectA, taskKey: "NXA-1", pipelineBroker: daemonBroker });
  let errCrossKey;
  await crossKey.pipeline
    .create({
      ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:NEXUS_B_ONLY_TOKEN" }),
      task_id: "task-a",
    })
    .catch((e) => (errCrossKey = e.error));
  assert.equal(errCrossKey.code, "E_SPAWN_FAILED");
  assert.match(errCrossKey.message, /was not found in the secret broker/);
  assert.equal(crossKey.spawns.length, 0);
  assert.equal(JSON.stringify([...crossKey.mem.receipts.values()]).includes(secretB), false);

  // 4) Cross-project mismatch: task-a belongs to projectA, view claims projectB -> refused / null with zero side effects on projectB.
  const auditBBefore = await vault.audit({ role: "desktop", binding: null }, { project_id: projectB });
  const mismatch = makeHarness({ projectId: projectB, taskProjectId: projectB, taskKey: "NXB-1", pipelineBroker: daemonBroker });
  let errMismatch;
  await mismatch.pipeline
    .create({
      ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:NEXUS_B_ONLY_TOKEN" }),
      task_id: "task-a",
    })
    .catch((e) => (errMismatch = e.error));
  assert.equal(errMismatch.code, "E_SPAWN_FAILED");
  assert.match(errMismatch.message, /was not found in the secret broker/);
  assert.equal(mismatch.spawns.length, 0);
  assert.equal(JSON.stringify([...mismatch.mem.receipts.values()]).includes(secretB), false);
  const auditBAfter = await vault.audit({ role: "desktop", binding: null }, { project_id: projectB });
  assert.equal(auditBAfter.entries.length, auditBBefore.entries.length);

  // 5) Disallowed roles (remote, peer, hook) fail closed for both vault: and keychain:.
  for (const role of ["remote", "peer", "hook"]) {
    for (const ref of ["vault:NEXUS_REMOTE_TOKEN", "keychain:nexus-peer"]) {
      const denied = makeHarness({
        projectId: projectA,
        taskProjectId: projectA,
        pipelineBroker: createLaunchSecretBroker({
          vault: () => vault,
          keychain: async () => "nx-should-never-be-read",
        }),
      });
      let errRole;
      await denied.pipeline
        .create(
          {
            ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: ref }),
            task_id: "task-a",
          },
          role,
        )
        .catch((e) => (errRole = e.error));
      assert.equal(errRole.code, "E_SPAWN_FAILED");
      assert.match(errRole.message, /only allowed for desktop or cli launches/);
      assert.equal(denied.spawns.length, 0);
      assert.equal(JSON.stringify([...denied.mem.receipts.values()]).includes(secretA), false);
      assert.equal(JSON.stringify([...denied.mem.receipts.values()]).includes("nx-should-never-be-read"), false);
    }
  }

  // 6) Locked passphrase-protected vault fails closed with vault_locked and zero leakage.
  await vault.configure(
    { role: "desktop", binding: null },
    { command_id: randomUUID(), project_id: projectA, protection: "passphrase", password: "correct horse battery" },
  );
  await vault.lock({ role: "desktop", binding: null }, { command_id: randomUUID(), project_id: projectA });
  const locked = makeHarness({ projectId: projectA, taskProjectId: projectA, pipelineBroker: daemonBroker });
  let errLocked;
  await locked.pipeline
    .create({
      ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:NEXUS_REMOTE_TOKEN" }),
      task_id: "task-a",
    })
    .catch((e) => (errLocked = e.error));
  assert.equal(errLocked.code, "E_SPAWN_FAILED");
  assert.match(errLocked.message, /vault is locked/);
  assert.equal(locked.spawns.length, 0);
  assert.equal(JSON.stringify([...locked.mem.receipts.values()]).includes(secretA), false);

  // 7) Spawn error after async vault resolution still scrubs secret to [REDACTED].
  await vault.unlock(
    { role: "desktop", binding: null },
    { command_id: randomUUID(), project_id: projectA, password: "correct horse battery" },
  );
  const asyncThrow = makeHarness({
    projectId: projectA,
    taskProjectId: projectA,
    pipelineBroker: daemonBroker,
    spawnImpl: async () => {
      throw new Error(`boom ${secretA}`);
    },
  });
  let errScrub;
  await asyncThrow.pipeline
    .create({
      ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:NEXUS_REMOTE_TOKEN" }),
      task_id: "task-a",
    })
    .catch((e) => (errScrub = e.error));
  assert.equal(errScrub.code, "E_SPAWN_FAILED");
  assert.equal(errScrub.message.includes(secretA), false);
  assert.match(errScrub.message, /\[REDACTED\]/);
  assert.equal(JSON.stringify([...asyncThrow.mem.receipts.values()]).includes(secretA), false);

  // 8) Direct VaultService.readForLaunch rejects non-desktop/cli roles.
  await assert.rejects(
    vault.readForLaunch({ project_id: projectA, task_id: "task-a", key: "NEXUS_REMOTE_TOKEN", client_role: "remote" }),
    /desktop or cli/,
  );

  vault.close();
});

test("missing vault:/keychain: refs fail closed cleanly, env:<NAME> continues working, and OS keychain reader handles darwin/non-darwin", async () => {
  const envSecret = "nx-env-alongside-broker-4411";
  const keychainSecret = "nx-keychain-secret-7733";
  const { vault, projectA } = makeVaultFixture();

  const daemonBroker = createLaunchSecretBroker({
    vault: () => vault,
    keychain: createOsKeychainReader({ platform: "win32" }),
  });

  // Missing vault:<KEY> fails closed cleanly.
  const missingVault = makeHarness({ projectId: projectA, taskProjectId: projectA, pipelineBroker: daemonBroker });
  let errMissingVault;
  await missingVault.pipeline
    .create({
      ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:DOES_NOT_EXIST" }),
      task_id: "task-a",
    })
    .catch((e) => (errMissingVault = e.error));
  assert.equal(errMissingVault.code, "E_SPAWN_FAILED");
  assert.match(errMissingVault.message, /was not found in the secret broker/);
  assert.equal(missingVault.spawns.length, 0);

  // Missing / unsupported keychain:<KEY> fails closed cleanly on non-macOS hosts.
  const missingKeychain = makeHarness({ projectId: projectA, taskProjectId: projectA, pipelineBroker: daemonBroker });
  let errMissingKeychain;
  await missingKeychain.pipeline
    .create({
      ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "keychain:nexus-peer" }),
      task_id: "task-a",
    })
    .catch((e) => (errMissingKeychain = e.error));
  assert.equal(errMissingKeychain.code, "E_SPAWN_FAILED");
  assert.match(errMissingKeychain.message, /was not found in the secret broker/);
  assert.equal(missingKeychain.spawns.length, 0);

  // env:<NAME> continues working cleanly alongside the async daemon broker (which returns Promise<null>).
  const withEnv = makeHarness({
    projectId: projectA,
    taskProjectId: projectA,
    env: { NEXUS_PEER_TOKEN: envSecret },
    pipelineBroker: daemonBroker,
  });
  const okEnv = await withEnv.pipeline.create({
    ...nexusCreateBody({ endpoint: "https://peer.example.test/v1", api_key_secret_ref: "env:NEXUS_PEER_TOKEN" }),
    task_id: "task-a",
  });
  assert.equal(okEnv.created, true);
  assert.equal(withEnv.spawns[0].env.NEXUS_API_KEY, envSecret);
  assert.equal("NEXUS_PEER_TOKEN" in withEnv.spawns[0].env, false);
  assert.equal(JSON.stringify([...withEnv.mem.receipts.values()]).includes(envSecret), false);

  // OS keychain reader: darwin mock runner behavior & non-darwin short-circuit.
  let called = 0;
  const nonDarwin = createOsKeychainReader({
    platform: "linux",
    run: async () => {
      called += 1;
      return { code: 0, stdout: keychainSecret, timedOut: false };
    },
  });
  assert.equal(await nonDarwin("nexus-peer"), null);
  assert.equal(called, 0);

  const calls = [];
  const darwinOk = createOsKeychainReader({
    platform: "darwin",
    run: async (bin, args) => {
      calls.push({ bin, args });
      return { code: 0, stdout: `${keychainSecret}\n`, timedOut: false };
    },
  });
  assert.equal(await darwinOk("nexus-peer"), keychainSecret);
  assert.deepEqual(calls, [
    {
      bin: "/usr/bin/security",
      args: ["find-generic-password", "-s", DAEMON_SECRET_KEYCHAIN_SERVICE, "-a", "nexus-peer", "-w"],
    },
  ]);

  assert.equal(await darwinOk("../bad-key"), null);
  assert.equal(calls.length, 1);

  const darwinNotFound = createOsKeychainReader({
    platform: "darwin",
    run: async () => ({ code: 44, stdout: "", timedOut: false }),
  });
  assert.equal(await darwinNotFound("nexus-peer"), null);

  const darwinNoBin = createOsKeychainReader({
    platform: "darwin",
    run: async () => ({ code: "ENOENT", stdout: "", timedOut: false }),
  });
  assert.equal(await darwinNoBin("nexus-peer"), null);

  const darwinErr = createOsKeychainReader({
    platform: "darwin",
    run: async () => ({ code: 36, stdout: keychainSecret, timedOut: false }),
  });
  await assert.rejects(darwinErr("nexus-peer"), (err) => /exit 36/.test(err.message) && !err.message.includes(keychainSecret));

  const darwinTimeout = createOsKeychainReader({
    platform: "darwin",
    run: async () => ({ code: null, stdout: keychainSecret, timedOut: true }),
  });
  await assert.rejects(darwinTimeout("nexus-peer"), (err) => /timed out/.test(err.message) && !err.message.includes(keychainSecret));

  vault.close();
});
