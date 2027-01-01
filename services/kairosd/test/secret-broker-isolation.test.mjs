// NXH-ENT-08: cross-project isolation and secret-scrubbing invariants for
// VaultService, createLaunchSecretBroker, and createOsKeychainReader.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { RepoMutex } from "@kairos/git";
import { nexusBinding } from "../dist/launch/nexus.js";
import { LaunchPipeline } from "../dist/launch/pipeline.js";
import {
  DAEMON_SECRET_KEYCHAIN_SERVICE,
  createLaunchSecretBroker,
  createOsKeychainReader,
} from "../dist/launch/secret-broker.js";
import { RuntimeTokenCache } from "../dist/launch/tokens.js";
import { createVaultService, memoryKeyStore, scrubSecretOutput } from "../dist/vault/index.js";

const PROJECT_A = "aaaa1111-1111-4111-8111-111111111111";
const PROJECT_B = "bbbb2222-2222-4222-8222-222222222222";
const TASK_A = "1111aaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TASK_B = "2222bbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT_A = "3333cccc-cccc-4ccc-8ccc-cccccccccccc";
const SESSION_A = "4444dddd-dddd-4ddd-8ddd-dddddddddddd";

// Built at runtime so static scanners do not flag synthetic test values (CWE-798).
const SECRET_A = ["sk", "projA", "isolation", "9f8e7d6c5b4a"].join("-");
const SECRET_B = ["ghp", "projB0123456789abcdefghijklmnopqrstuvwxyz"].join("_");
const KEYCHAIN_SECRET = ["kc", "isolated", "token", "77441122"].join("-");

const desktop = { role: "desktop", binding: null };
const hookA = {
  role: "hook",
  binding: { kind: "report", task_id: TASK_A, agent_id: AGENT_A, session_id: SESSION_A, runtime_epoch: 1 },
};

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeVaultHarness() {
  const support = makeTempDir("kairos-sec-iso-");
  const projects = new Set([PROJECT_A, PROJECT_B]);
  const tasks = new Map([
    [TASK_A, { id: TASK_A, key: "ISO-A1", project_id: PROJECT_A }],
    [TASK_B, { id: TASK_B, key: "ISO-B1", project_id: PROJECT_B }],
  ]);
  const vault = createVaultService({
    support,
    storage: {
      async query(name, params) {
        assert.equal(name, "files.root");
        if (params.kind === "project") {
          return { kind: "project", project: projects.has(params.project_id) ? { id: params.project_id } : null };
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
  return vault;
}

function makeLaunchHarness({ projectId, taskId, taskKey, broker, spawnImpl }) {
  const cwd = makeTempDir("kairos-sec-cwd-");
  const runtimesDir = makeTempDir("kairos-sec-rt-");
  const receipts = new Map();
  const applied = [];
  const ops = new Map();
  const children = new Map();
  const views = new Map();
  const traces = [];
  const emitted = [];
  const fakeBinary = process.platform === "win32" ? "C:\\Nexus\\bin\\nexus-runtime.exe" : "/opt/nexus/bin/nexus-runtime";

  const storage = {
    async query(name, params) {
      if (name === "receipt.get") return receipts.get(params.command_id) ?? null;
      if (name === "launch.by_command") return null;
      if (name === "launch.preflight") {
        return {
          task: { project_id: projectId },
          repositories: [],
          workspace: {
            id: "ws-iso",
            kind: "folder",
            state: "ready",
            immutable_path: cwd,
            machine_id: "install-iso",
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
      ops.set(opId, parent);
      children.set(spawnId, spawnOp);
      views.set(opId, {
        parent,
        children: [spawnOp],
        session: {
          session_id: sessionId,
          task_id: args.task_id,
          agent_id: agentId,
          workspace_id: "ws-iso",
          runtime_id: `rt-${randomUUID()}`,
          runtime_epoch: 1,
          state: "starting",
          terminating: 0,
          ended: null,
          exit_json: null,
          remediation: null,
          host_instance_id: null,
        },
        workspace: { id: "ws-iso", state: "ready", immutable_path: cwd, repository_id: null },
        agent: { id: agentId, task_id: args.task_id, provider: args.provider },
        task: { id: args.task_id, project_id: projectId, key: taskKey },
      });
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
        views.get(args.operation_id).session.state = args.outcome === "applied" ? "running" : "failed";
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

  const pipeline = new LaunchPipeline({
    storage,
    git: {},
    mutex: new RepoMutex(),
    host: async () => ({
      async spawn(body) {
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
            env: {},
            resolveBinary: () => fakeBinary,
            runProbe: async () => ({ code: 0, stdout: "nexus-runtime 0.1.0\n", stderr: "", timedOut: false }),
          })
        : null,
    tokens: new RuntimeTokenCache(),
    installId: "install-iso",
    runtimesDir,
    baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME ?? process.env.USERPROFILE ?? cwd, TERM: "xterm-256color" },
    secretBroker: broker,
    events: { session: (row, launch) => emitted.push({ row, launch }) },
    trace: (event, fields) => traces.push({ event, ...fields }),
  });

  return { pipeline, taskId, receipts, applied, traces, emitted };
}

test("VaultService isolates secrets strictly per project and denies cross-project or unauthorized reads", async () => {
  const vault = makeVaultHarness();
  try {
    await vault.set(desktop, { command_id: randomUUID(), project_id: PROJECT_A, key: "SHARED_TOKEN", kind: "secret", value: SECRET_A });
    await vault.set(desktop, { command_id: randomUUID(), project_id: PROJECT_A, key: "ONLY_A", kind: "secret", value: SECRET_A });
    await vault.set(desktop, { command_id: randomUUID(), project_id: PROJECT_B, key: "SHARED_TOKEN", kind: "secret", value: SECRET_B });
    await vault.set(desktop, { command_id: randomUUID(), project_id: PROJECT_B, key: "ONLY_B", kind: "secret", value: SECRET_B });

    // Same-project launch reads only its own value.
    assert.equal(
      await vault.readForLaunch({ project_id: PROJECT_A, task_id: TASK_A, key: "SHARED_TOKEN", client_role: "desktop" }),
      SECRET_A,
    );
    assert.equal(
      await vault.readForLaunch({ project_id: PROJECT_B, task_id: TASK_B, key: "SHARED_TOKEN", client_role: "cli" }),
      SECRET_B,
    );

    const auditBBefore = (await vault.audit(desktop, { project_id: PROJECT_B })).entries.length;

    // Cross-project key read and forged project_id/task_id pair return null with zero side effects on project B.
    assert.equal(
      await vault.readForLaunch({ project_id: PROJECT_A, task_id: TASK_A, key: "ONLY_B", client_role: "desktop" }),
      null,
    );
    assert.equal(
      await vault.readForLaunch({ project_id: PROJECT_B, task_id: TASK_A, key: "ONLY_B", client_role: "desktop" }),
      null,
    );
    assert.equal(
      await vault.readForLaunch({ project_id: "../not-a-uuid", task_id: TASK_A, key: "ONLY_A", client_role: "desktop" }),
      null,
    );
    assert.equal((await vault.audit(desktop, { project_id: PROJECT_B })).entries.length, auditBBefore);

    // Non-desktop/cli roles fail closed on readForLaunch and cross-project hook RPCs are denied.
    for (const role of ["hook", "remote", "peer"]) {
      await assert.rejects(
        vault.readForLaunch({ project_id: PROJECT_A, task_id: TASK_A, key: "ONLY_A", client_role: role }),
        (err) => err.error?.code === "E_ROLE_FORBIDDEN" && !JSON.stringify(err).includes(SECRET_A),
      );
    }
    for (const op of [
      vault.status(hookA, { project_id: PROJECT_B }),
      vault.list(hookA, { project_id: PROJECT_B }),
      vault.request(hookA, { command_id: randomUUID(), project_id: PROJECT_B, key: "ONLY_B", reason: "cross-project" }),
    ]) {
      await assert.rejects(op, (err) => err.error?.code === "E_ROLE_FORBIDDEN" && !JSON.stringify(err).includes(SECRET_B));
    }

    // Audit trail never contains secret plaintext.
    const auditA = await vault.audit(desktop, { project_id: PROJECT_A });
    assert.equal(JSON.stringify(auditA).includes(SECRET_A), false);
    assert.equal(JSON.stringify(auditA).includes(SECRET_B), false);
  } finally {
    vault.close();
  }
});

test("createLaunchSecretBroker and createOsKeychainReader enforce platform/key bounds and scrub secrets from errors", async () => {
  const vault = makeVaultHarness();
  try {
    await vault.set(desktop, { command_id: randomUUID(), project_id: PROJECT_A, key: "NEXUS_TOKEN", kind: "secret", value: SECRET_A });
    await vault.set(desktop, { command_id: randomUUID(), project_id: PROJECT_B, key: "NEXUS_ONLY_B", kind: "secret", value: SECRET_B });

    const broker = createLaunchSecretBroker({
      vault: () => vault,
      keychain: createOsKeychainReader({ platform: "win32" }),
    });

    // Cross-project lookup through broker returns null.
    assert.equal(
      await broker("vault:NEXUS_ONLY_B", {
        project_id: PROJECT_B,
        task_id: TASK_A,
        client_role: "desktop",
        provider: "nexus",
        env_name: "NEXUS_API_KEY",
      }),
      null,
    );

    // Keychain reader returns null off macOS and rejects traversal/invalid account names without invoking runner.
    let invocations = 0;
    const winReader = createOsKeychainReader({
      platform: "win32",
      run: async () => {
        invocations += 1;
        return { code: 0, stdout: KEYCHAIN_SECRET, timedOut: false };
      },
    });
    assert.equal(await winReader("nexus-iso"), null);
    assert.equal(invocations, 0);

    const darwinCalls = [];
    const darwinReader = createOsKeychainReader({
      platform: "darwin",
      run: async (bin, args) => {
        darwinCalls.push({ bin, args });
        return { code: 0, stdout: `${KEYCHAIN_SECRET}\n`, timedOut: false };
      },
    });
    for (const bad of ["", "../escape", "proj/secret", "bad key"]) {
      assert.equal(await darwinReader(bad), null);
    }
    assert.equal(darwinCalls.length, 0);
    assert.equal(await darwinReader("proj-a-key"), KEYCHAIN_SECRET);
    assert.deepEqual(darwinCalls[0], {
      bin: "/usr/bin/security",
      args: ["find-generic-password", "-s", DAEMON_SECRET_KEYCHAIN_SERVICE, "-a", "proj-a-key", "-w"],
    });

    // Keychain failures and timeouts never leak stdout secrets in error messages.
    const failingReader = createOsKeychainReader({
      platform: "darwin",
      run: async () => ({ code: 36, stdout: `leaked ${KEYCHAIN_SECRET}`, timedOut: false }),
    });
    await assert.rejects(
      failingReader("proj-a-key"),
      (err) => /exit 36/.test(err.message) && !err.message.includes(KEYCHAIN_SECRET),
    );
    const timeoutReader = createOsKeychainReader({
      platform: "darwin",
      run: async () => ({ code: null, stdout: `leaked ${KEYCHAIN_SECRET}`, timedOut: true }),
    });
    await assert.rejects(
      timeoutReader("proj-a-key"),
      (err) => /timed out/.test(err.message) && !err.message.includes(KEYCHAIN_SECRET),
    );

    // LaunchPipeline scrubs resolved vault secrets to [REDACTED] on spawn errors across error, receipts, traces, and events.
    const harness = makeLaunchHarness({
      projectId: PROJECT_A,
      taskId: TASK_A,
      taskKey: "ISO-A1",
      broker,
      spawnImpl: async () => {
        throw new Error(`upstream rejected token=${SECRET_A}`);
      },
    });
    let thrown;
    await harness.pipeline
      .create({
        command_id: randomUUID(),
        task_id: TASK_A,
        agent_id: null,
        provider: "nexus",
        provider_options: { endpoint: "https://peer.example.test/v1", api_key_secret_ref: "vault:NEXUS_TOKEN" },
        cols: 80,
        rows: 24,
      })
      .catch((err) => (thrown = err.error));
    assert.equal(thrown.code, "E_SPAWN_FAILED");
    assert.equal(thrown.message.includes(SECRET_A), false);
    assert.match(thrown.message, /\[REDACTED\]/);
    for (const sink of [harness.receipts.values(), harness.applied, harness.traces, harness.emitted]) {
      const serialized = JSON.stringify(sink instanceof Map || typeof sink[Symbol.iterator] === "function" ? [...sink] : sink);
      assert.equal(serialized.includes(SECRET_A), false);
    }

    // scrubSecretOutput redacts both literal vault secrets and unknown token shapes.
    const scrubbed = scrubSecretOutput(`err=${SECRET_A} alt=${SECRET_B}`, [{ key: "NEXUS_TOKEN", value: SECRET_A }]);
    assert.equal(scrubbed.text.includes(SECRET_A), false);
    assert.equal(scrubbed.text.includes(SECRET_B), false);
    assert.match(scrubbed.text, /\[REDACTED:VAULT:NEXUS_TOKEN\]/);
    assert.match(scrubbed.text, /\[REDACTED:github_token\]/);
  } finally {
    vault.close();
  }
});
