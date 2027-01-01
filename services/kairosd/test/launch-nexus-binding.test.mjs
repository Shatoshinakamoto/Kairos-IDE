// NEXUS daemon launch binding unit tests (mirrors launch-kimi-binding.test.mjs conventions).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NEXUS_CONTEXT_FILE, isRefusal, resolveLaunch, storedArgv } from "@kairos/providers";
import { nexusAdapter, nexusBinding, parseNexusVersion, resolveNexusSecretRef } from "../dist/launch/nexus.js";
import { installHint, providerProgram } from "../dist/launch/resolve-binary.js";

const SESSION_ID = "0193a0c0-0000-7000-8000-0000000000aa";
const CWD = process.platform === "win32" ? "C:\\work\\repo" : "/work/repo";
const RUNTIME_DIR = process.platform === "win32" ? "C:\\kairos\\runtimes\\rt-nexus" : "/tmp/kairos/runtimes/rt-nexus";

function fakePosixNexus(output) {
  const dir = mkdtempSync(join(tmpdir(), "fake-nexus-"));
  const bin = join(dir, "nexus-runtime");
  writeFileSync(bin, `#!/bin/sh\necho "${output}"\n`);
  chmodSync(bin, 0o755);
  return { bin, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("parseNexusVersion extracts reviewed semver from runtime/router output", () => {
  assert.equal(parseNexusVersion("nexus-runtime 0.1.0 (0878ed5d4fcc)\n"), "0.1.0");
  assert.equal(parseNexusVersion("nexus-router 0.1.4\n"), "0.1.4");
  assert.equal(parseNexusVersion("0.1.2"), "0.1.2");
  assert.equal(parseNexusVersion("not-a-version"), null);
});

test("prepare probes version, keeps unknownEntry (process-only), and builds launch spec with report env", async () => {
  const binary = process.platform === "win32" ? "C:\\Nexus\\bin\\nexus-runtime.exe" : "/opt/nexus/bin/nexus-runtime";
  const binding = nexusBinding({
    env: { PATH: process.platform === "win32" ? "C:\\Nexus\\bin" : "/opt/nexus/bin" },
    resolveBinary: () => binary,
    runProbe: async () => ({ code: 0, stdout: "nexus-runtime 0.1.0 (0878ed5d4fcc)\n", stderr: "", timedOut: false }),
  });

  const prepared = await binding.prepare({
    session_id: SESSION_ID,
    runtime_epoch: 1,
    cwd: CWD,
    options: {
      model: "nexus-local",
      endpoint: "http://127.0.0.1:8080/v1",
      model_summary: "Read-only summary",
    },
  });

  assert.equal(prepared.version, "0.1.0");
  assert.equal(prepared.entry.provider, "nexus");
  assert.equal(prepared.entry.adapter, "generic-pty");
  assert.equal(prepared.entry.status_sources.find((s) => s.kind === "hook")?.available.value, "unknown");
  assert.equal(prepared.entry.status_sources.find((s) => s.kind === "process")?.available.value, true);

  const spec = binding.adapter.launchSpec(
    {
      session_id: SESSION_ID,
      runtime_epoch: 1,
      cwd: CWD,
      runtime_dir: RUNTIME_DIR,
      permissions: "plan",
      start_args: ["--", "--dash-prompt"],
      context: { text: "NEXUS-CTX-" + "x".repeat(70_000), path: join(RUNTIME_DIR, "kairos-context.md") },
      ...prepared.request,
    },
    prepared.entry,
  );

  assert.equal(isRefusal(spec), false);
  assert.equal(spec.runtime.provider, "nexus");
  assert.equal(spec.runtime.version, "0.1.0");
  assert.equal(spec.runtime.hooks, "none");
  assert.deepEqual(spec.env.KAIROS_REPORT_TOKEN, { runtime_report_token: true });
  assert.deepEqual(spec.env.KAIROS_SESSION_ID, { literal: SESSION_ID });
  assert.deepEqual(spec.env.KAIROS_RUNTIME_EPOCH, { literal: "1" });
  assert.deepEqual(spec.env.NEXUS_ENDPOINT, { literal: "http://127.0.0.1:8080/v1" });
  assert.equal(spec.files.length, 1);
  assert.equal(spec.files[0].name, NEXUS_CONTEXT_FILE);
  assert.equal(spec.files[0].mode, 0o600);
  const argv = spec.argv.map((p) => p.literal);
  assert.equal(argv[0], binary);
  assert.ok(argv.includes("--permission-mode"));
  assert.ok(argv.includes("--instructions-file"));
  const sep = argv.indexOf("--");
  assert.ok(sep > 0);
  assert.equal(argv[sep + 1], "--dash-prompt");
  assert.ok(spec.approval_preview.lines.at(-1).startsWith("Model-written summary (untrusted): "));
});

test("prepare and launchSpec fail closed on unreviewed or unreadable versions", async () => {
  const binary = process.platform === "win32" ? "C:\\Nexus\\bin\\nexus-runtime.exe" : "/opt/nexus/bin/nexus-runtime";

  for (const probeOut of [
    { code: 0, stdout: "nexus-runtime 0.2.0 (deadbeef)\n", stderr: "", timedOut: false },
    { code: 1, stdout: "", stderr: "boom", timedOut: false },
    { code: null, stdout: "", stderr: "", timedOut: true },
  ]) {
    const binding = nexusBinding({
      env: {},
      resolveBinary: () => binary,
      runProbe: async () => probeOut,
    });
    const prepared = await binding.prepare({ session_id: SESSION_ID, runtime_epoch: 1, cwd: CWD, options: {} });
    const spec = binding.adapter.launchSpec({ session_id: SESSION_ID, runtime_epoch: 1, cwd: CWD, ...prepared.request }, prepared.entry);
    assert.equal(isRefusal(spec), true);
    assert.equal(spec.code, "E_LAUNCH_UNSUPPORTED");
  }

  // Direct adapter call with missing runtime_version must not silently default to 0.1.0.
  const direct = nexusAdapter.launchSpec(
    { session_id: SESSION_ID, runtime_epoch: 1, cwd: CWD, binary },
    { provider: "nexus", adapter: "generic-pty", version_range: "*", os: "macos", status_sources: [] },
  );
  assert.equal(isRefusal(direct), true);
  assert.equal(direct.code, "E_LAUNCH_UNSUPPORTED");
});

test("resumeSpec resumes by provider_session_id without replaying prompt or start_args", async () => {
  const binary = process.platform === "win32" ? "C:\\Nexus\\bin\\nexus-runtime.exe" : "/opt/nexus/bin/nexus-runtime";
  const binding = nexusBinding({
    env: {},
    resolveBinary: () => binary,
    runProbe: async () => ({ code: 0, stdout: "nexus-runtime 0.1.0\n", stderr: "", timedOut: false }),
  });

  const prepared = await binding.prepare({
    session_id: SESSION_ID,
    runtime_epoch: 2,
    cwd: CWD,
    provider_session_id: "conv-123",
    options: {
      prompt: "DO_NOT_REPLAY_PROMPT",
      api_key_secret_ref: "vault:nexus-remote",
      endpoint: "https://peer.example.test/v1",
    },
  });

  const resumed = binding.adapter.resumeSpec(
    {
      session_id: SESSION_ID,
      runtime_epoch: 2,
      cwd: CWD,
      provider_session_id: "conv-123",
      start_args: ["--", "DO_NOT_REPLAY_START_ARG"],
      ...prepared.request,
    },
    prepared.entry,
  );

  assert.equal(isRefusal(resumed), false);
  const argv = resumed.argv.map((p) => p.literal);
  assert.equal(argv[argv.indexOf("--resume") + 1], "conv-123");
  assert.equal(argv.includes("DO_NOT_REPLAY_PROMPT"), false);
  assert.equal(argv.includes("DO_NOT_REPLAY_START_ARG"), false);
  assert.deepEqual(resumed.env.NEXUS_API_KEY, { secret_ref: "vault:nexus-remote" });
  assert.deepEqual(resumed.env.KAIROS_REPORT_TOKEN, { runtime_report_token: true });
  assert.equal(resumed.context_in_conversation, true);
  assert.ok(resumed.notices.some((n) => n.includes("omitted on resume")));
  assert.equal(nexusAdapter.normalizeHook({}, prepared.entry, { session_id: SESSION_ID, runtime_epoch: 2, received_at: 1 }).rejected, true);
});

test("prepare rejects missing binary and non-string binary options; resolve-binary exposes hint and program", async () => {
  const missing = nexusBinding({ env: { PATH: "" }, platform: "win32" });
  await assert.rejects(
    missing.prepare({ session_id: SESSION_ID, runtime_epoch: 1, cwd: CWD, options: {} }),
    /nexus is not installed/,
  );

  const nonString = nexusBinding({ env: {}, platform: "win32" });
  await assert.rejects(
    nonString.prepare({ session_id: SESSION_ID, runtime_epoch: 1, cwd: CWD, options: { binary: 42 } }),
    /absolute path string/,
  );

  assert.equal(providerProgram("nexus"), "nexus-runtime");
  assert.match(installHint("nexus", "win32"), /nexus-runtime or nexus-router/);
});

test("live POSIX shim probe executes --version without shell", { skip: process.platform === "win32" }, async (t) => {
  const { bin, done } = fakePosixNexus("nexus-runtime 0.1.0 (0878ed5d4fcc)");
  t.after(done);
  const binding = nexusBinding({ env: { PATH: "" }, platform: "linux" });
  const prepared = await binding.prepare({ session_id: SESSION_ID, runtime_epoch: 1, cwd: CWD, options: { binary: bin } });
  assert.equal(prepared.version, "0.1.0");
  assert.equal(prepared.entry.provider, "nexus");
});

test("resolveNexusSecretRef resolves env and injected broker refs and fails closed on bad refs or non-HTTPS remote endpoints", async () => {
  const binary = process.platform === "win32" ? "C:\\Nexus\\bin\\nexus-runtime.exe" : "/opt/nexus/bin/nexus-runtime";
  const secretValue = "nx-super-secret-value-9f8e7d";
  const makeContext = (endpoint, allowInsecureHttp = false) => ({
    provider: "nexus",
    env_name: "NEXUS_API_KEY",
    allow_insecure_http: allowInsecureHttp,
    base_env: {},
    spec: {
      argv: [{ literal: binary }],
      cwd: CWD,
      env: { NEXUS_ENDPOINT: { literal: endpoint }, NEXUS_API_KEY: { secret_ref: "vault:nexus-remote" } },
      files: [],
      expects: { identity: [SESSION_ID], status: ["process"] },
      runtime: { provider: "nexus", version: "0.1.0", hooks: "none", hook_problems: [] },
      notices: [],
    },
  });

  // env:<VAR> resolution (including Windows case-insensitive lookup).
  assert.equal(
    resolveNexusSecretRef("env:NEXUS_REMOTE_API_KEY", makeContext("https://peer.example.test/v1"), {
      env: { nexus_remote_api_key: secretValue },
      platform: "win32",
    }),
    secretValue,
  );
  // Loopback HTTP allows secret_ref without HTTPS opt-in.
  assert.equal(
    resolveNexusSecretRef("env:NEXUS_LOCAL_KEY", makeContext("http://127.0.0.1:8080/v1"), {
      env: { NEXUS_LOCAL_KEY: secretValue },
      platform: "linux",
    }),
    secretValue,
  );
  // Missing env var fails closed.
  assert.throws(
    () => resolveNexusSecretRef("env:MISSING_KEY", makeContext("https://peer.example.test/v1"), { env: {} }),
    /is not set in environment/,
  );
  // allowEnvSecrets: false blocks env fallback.
  assert.throws(
    () => resolveNexusSecretRef("env:NEXUS_LOCAL_KEY", makeContext("http://127.0.0.1:8080/v1"), {
      env: { NEXUS_LOCAL_KEY: secretValue },
      allowEnvSecrets: false,
    }),
    /requires a configured secret broker/,
  );
  // Empty / CR-LF / NUL secrets fail closed without echoing the value.
  for (const badSecret of ["", "bad\nsecret", "bad\rsecret", "bad\0secret"]) {
    assert.throws(
      () => resolveNexusSecretRef("env:BAD_KEY", makeContext("https://peer.example.test/v1"), { env: { BAD_KEY: badSecret } }),
      (err) => /empty or invalid value/.test(err.message) && (badSecret === "" || !err.message.includes(badSecret)),
    );
  }
  // vault: and keychain: require an injected broker.
  assert.throws(
    () => resolveNexusSecretRef("vault:nexus-remote", makeContext("https://peer.example.test/v1"), { env: {} }),
    /requires a configured secret broker/,
  );
  assert.throws(
    () => resolveNexusSecretRef("vault:nexus-remote", makeContext("https://peer.example.test/v1"), { env: {}, secretBroker: () => undefined }),
    /was not found in the secret broker/,
  );
  assert.equal(
    resolveNexusSecretRef("vault:nexus-remote", makeContext("https://peer.example.test/v1"), { env: {}, secretBroker: (ref) => (ref === "vault:nexus-remote" ? secretValue : undefined) }),
    secretValue,
  );
  assert.equal(
    resolveNexusSecretRef("keychain:nexus-peer", makeContext("https://peer.example.test/v1"), { env: {}, secretBroker: (ref) => (ref === "keychain:nexus-peer" ? secretValue : undefined) }),
    secretValue,
  );
  // Invalid / raw secret strings fail closed without echoing input.
  for (const badRef of ["sk-raw-secret-123", "Bearer token", "vault:../escape", ""]) {
    assert.throws(
      () => resolveNexusSecretRef(badRef, makeContext("https://peer.example.test/v1"), { env: {} }),
      (err) => /Invalid NEXUS secret_ref format/.test(err.message) && (badRef === "" || !err.message.includes(badRef)),
    );
  }
  // Remote non-loopback HTTP fails closed BEFORE calling the broker.
  let brokerCalled = false;
  assert.throws(
    () => resolveNexusSecretRef("vault:nexus-remote", makeContext("http://192.168.1.50:8080/v1", false), {
      env: {},
      secretBroker: () => { brokerCalled = true; return secretValue; },
    }),
    /HTTPS/,
  );
  assert.equal(brokerCalled, false);
  // Explicit allow_insecure_http opt-in permits remote HTTP with broker.
  assert.equal(
    resolveNexusSecretRef("vault:nexus-remote", makeContext("http://192.168.1.50:8080/v1", true), {
      env: {},
      secretBroker: () => secretValue,
    }),
    secretValue,
  );
  // Non-literal NEXUS_ENDPOINT fails closed.
  assert.throws(
    () => resolveNexusSecretRef("env:NEXUS_LOCAL_KEY", {
      ...makeContext("https://peer.example.test/v1"),
      spec: {
        ...makeContext("https://peer.example.test/v1").spec,
        env: { NEXUS_ENDPOINT: { secret_ref: "env:ENDPOINT_URL" } },
      },
    }, { env: { NEXUS_LOCAL_KEY: secretValue } }),
    /must be a literal URL/,
  );

  // End-to-end binding + resolveLaunch keeps secret solely in launch.env.NEXUS_API_KEY.
  const binding = nexusBinding({
    env: { NEXUS_REMOTE_API_KEY: secretValue, PATH: "" },
    resolveBinary: () => binary,
    runProbe: async () => ({ code: 0, stdout: "nexus-runtime 0.1.0\n", stderr: "", timedOut: false }),
  });
  const prepared = await binding.prepare({
    session_id: SESSION_ID,
    runtime_epoch: 1,
    cwd: CWD,
    options: {
      endpoint: "http://192.168.1.50:8080/v1",
      api_key_secret_ref: "env:NEXUS_REMOTE_API_KEY",
      allow_insecure_http: true,
    },
  });
  assert.equal(prepared.request.allow_insecure_http, true);
  const spec = binding.adapter.launchSpec({ session_id: SESSION_ID, runtime_epoch: 1, cwd: CWD, ...prepared.request }, prepared.entry);
  assert.equal(isRefusal(spec), false);
  assert.deepEqual(spec.env.NEXUS_API_KEY, { secret_ref: "env:NEXUS_REMOTE_API_KEY" });
  const resolvedSecret = binding.resolveSecret("env:NEXUS_REMOTE_API_KEY", {
    provider: "nexus",
    env_name: "NEXUS_API_KEY",
    spec,
    base_env: { NEXUS_REMOTE_API_KEY: secretValue },
    allow_insecure_http: true,
  });
  const launch = resolveLaunch(spec, prepared.entry, { NEXUS_REMOTE_API_KEY: secretValue, PATH: "" }, {
    hookToken: "a".repeat(64),
    reportToken: "b".repeat(64),
    secret: () => resolvedSecret,
  });
  assert.equal(launch.env.NEXUS_API_KEY, secretValue);
  assert.equal("NEXUS_REMOTE_API_KEY" in launch.env, false);
  assert.equal(launch.argv.some((a) => a.includes(secretValue)), false);
  assert.equal(storedArgv(spec).some((a) => a.includes(secretValue)), false);
  assert.equal(spec.approval_preview.lines.some((l) => l.includes(secretValue)), false);
});
