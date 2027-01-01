import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  NEXUS_CONTEXT_FILE,
  NEXUS_START_ARGS_MAX_BYTES,
  NEXUS_WAIT_MAX_SECS,
  buildNexusLaunchSpec,
  buildNexusLongContextPayload,
  buildNexusResumeLaunch,
  formatNexusApprovalPreview,
  isLoopbackEndpoint,
  isReviewedNexusVersion,
  isValidNexusSecretRef,
  mapNexusPermissionMode,
  mapNexusWaitBoardStatus,
  resolveNexusBinaryPath,
  sanitizeApprovalText,
  validateNexusEndpoint,
} from "../dist/index.js";

test("closed version range accepts 0.1.x and refuses unreviewed versions", () => {
  assert.equal(isReviewedNexusVersion("0.1.0"), true);
  assert.equal(isReviewedNexusVersion("0.1.9"), true);
  assert.equal(isReviewedNexusVersion("0.2.0"), false);
  assert.equal(isReviewedNexusVersion("0.0.9"), false);

  const refused = buildNexusLaunchSpec({
    session_id: "sess-1",
    runtime_epoch: 1,
    version: "0.2.0",
  });
  assert.equal(refused.refused, true);
  assert.equal(refused.code, "E_LAUNCH_UNSUPPORTED");
});

test("loopback, HTTPS transport, and secret_ref validation", () => {
  assert.equal(isLoopbackEndpoint("http://127.0.0.1:8080/v1"), true);
  assert.equal(isLoopbackEndpoint("http://localhost:8080/v1"), true);
  assert.equal(isLoopbackEndpoint("http://[::1]:8080/v1"), true);
  assert.equal(isLoopbackEndpoint("http://192.168.1.50:8080/v1"), false);

  assert.equal(isValidNexusSecretRef("env:NEXUS_REMOTE_KEY"), true);
  assert.equal(isValidNexusSecretRef("vault:nexus-key"), true);
  assert.equal(isValidNexusSecretRef("keychain:nexus.peer-1"), true);
  for (const badRef of ["", "sk-raw-secret", "Bearer abc", "vault:../escape", "env:BAD-NAME", "env:A\nB", "http://example.com"]) {
    assert.equal(isValidNexusSecretRef(badRef), false, badRef);
    const err = validateNexusEndpoint("https://192.168.1.50:8080/v1", badRef);
    assert.ok(err !== null, badRef);
    if (badRef.length > 0) assert.equal(err.includes(badRef), false, `error must not echo ${badRef}`);
  }

  assert.equal(validateNexusEndpoint("http://127.0.0.1:8080/v1"), null);
  assert.ok(validateNexusEndpoint("http://192.168.1.50:8080/v1") !== null);
  assert.match(validateNexusEndpoint("http://192.168.1.50:8080/v1", "vault:nexus-key"), /HTTPS/);
  assert.equal(validateNexusEndpoint("http://192.168.1.50:8080/v1", "vault:nexus-key", { allowInsecureRemoteHttp: true }), null);
  assert.equal(validateNexusEndpoint("https://192.168.1.50:8080/v1", "vault:nexus-key"), null);
  assert.equal(validateNexusEndpoint("https://192.168.1.50:8080/v1", "env:NEXUS_REMOTE_KEY"), null);
  assert.match(validateNexusEndpoint("https://user:pass@192.168.1.50:8080/v1", "vault:nexus-key"), /embed credentials/);

  const remoteHttpRefused = buildNexusLaunchSpec({
    session_id: "sess-remote-http",
    runtime_epoch: 1,
    version: "0.1.0",
    endpoint: "http://192.168.1.50:8080/v1",
    api_key_secret_ref: "env:NEXUS_REMOTE_KEY",
  });
  assert.equal(remoteHttpRefused.refused, true);
  assert.equal(remoteHttpRefused.code, "E_INVALID_ARGUMENT");

  const remoteHttpOptIn = buildNexusLaunchSpec({
    session_id: "sess-remote-http-ok",
    runtime_epoch: 1,
    version: "0.1.0",
    endpoint: "http://192.168.1.50:8080/v1",
    api_key_secret_ref: "env:NEXUS_REMOTE_KEY",
    allow_insecure_http: true,
  });
  assert.equal("refused" in remoteHttpOptIn, false);
  assert.deepEqual(remoteHttpOptIn.env.NEXUS_API_KEY, { secret_ref: "env:NEXUS_REMOTE_KEY" });
});

test("dash-prefixed prompt safety places `--` before prompt", () => {
  const spec = buildNexusLaunchSpec({
    session_id: "sess-2",
    runtime_epoch: 1,
    version: "0.1.0",
    prompt: "--help",
  });
  assert.equal("refused" in spec, false);
  const literals = spec.argv.map((a) => ("literal" in a ? a.literal : ""));
  const sepIdx = literals.indexOf("--");
  assert.ok(sepIdx > 0);
  assert.equal(literals[sepIdx + 1], "--help");
});

test("forbidden and unreviewed flags are refused strictly", () => {
  const forbidden = buildNexusLaunchSpec({
    session_id: "sess-3",
    runtime_epoch: 1,
    version: "0.1.0",
    start_args: ["--bind-all"],
  });
  assert.equal(forbidden.refused, true);
  assert.equal(forbidden.code, "E_FORBIDDEN_FLAG");

  const unreviewed = buildNexusLaunchSpec({
    session_id: "sess-3b",
    runtime_epoch: 1,
    version: "0.1.0",
    start_args: ["--mystery-flag"],
  });
  assert.equal(unreviewed.refused, true);
  assert.equal(unreviewed.code, "E_FORBIDDEN_FLAG");
  assert.match(unreviewed.reason, /Unreviewed NEXUS flag/);

  const unreviewedArgv = buildNexusLaunchSpec({
    session_id: "sess-3c",
    runtime_epoch: 1,
    version: "0.1.0",
    argv: ["--exec-shell"],
  });
  assert.equal(unreviewedArgv.refused, true);
  assert.equal(unreviewedArgv.code, "E_FORBIDDEN_FLAG");

  const reviewedAllowed = buildNexusLaunchSpec({
    session_id: "sess-3d",
    runtime_epoch: 1,
    version: "0.1.0",
    start_args: ["--profile", "local-safe", "--", "--not-a-flag"],
  });
  assert.equal("refused" in reviewedAllowed, false);
});

test("strict permission mode mapping refuses unqualified modes", () => {
  assert.deepEqual(mapNexusPermissionMode(undefined).flags, []);
  assert.deepEqual(mapNexusPermissionMode("ask").flags, []);
  assert.deepEqual(mapNexusPermissionMode("plan").flags, ["--permission-mode", "plan"]);
  assert.deepEqual(mapNexusPermissionMode("auto").flags, ["--permission-mode", "auto"]);
  assert.ok(mapNexusPermissionMode("auto").notice);

  for (const denied of ["bypass", "acceptEdits", "dontAsk", "yolo"]) {
    const res = mapNexusPermissionMode(denied);
    assert.equal(res.refused, true);
    assert.equal(res.code, "E_LAUNCH_UNSUPPORTED");
  }

  const bypassLaunch = buildNexusLaunchSpec({
    session_id: "sess-perm",
    runtime_epoch: 1,
    version: "0.1.0",
    permissions: "bypass",
  });
  assert.equal(bypassLaunch.refused, true);
  assert.equal(bypassLaunch.code, "E_LAUNCH_UNSUPPORTED");
});

test("NTI-69 approval preview puts raw action and full argv before labelled model summary", () => {
  const longArg = "payload-" + "A".repeat(400);
  const preview = formatNexusApprovalPreview({
    action: "nexus.session.launch\u001b[31m",
    argv: ["nexus-runtime", "--endpoint", "http://127.0.0.1:8080/v1", "--", longArg],
    cwd: "/work/repo",
    permissionMode: "plan",
    modelSummary: "Safe read-only check\u202e",
  });

  assert.equal(preview.raw_action, "nexus.session.launch");
  assert.equal(preview.raw_argv[4], longArg);
  assert.equal(preview.summary_label, "Model-written summary (untrusted)");
  assert.equal(preview.summary_source, "model");
  assert.equal(sanitizeApprovalText("a\u001b[2Jb\u202ec"), "ab c");

  assert.equal(preview.lines[0], "Action: nexus.session.launch");
  assert.equal(preview.lines[1], "Program: nexus-runtime");
  assert.ok(preview.lines[5].includes(longArg));
  assert.equal(
    preview.lines.at(-1),
    "Model-written summary (untrusted): Safe read-only check"
  );

  const spec = buildNexusLaunchSpec({
    session_id: "sess-nti69",
    runtime_epoch: 1,
    version: "0.1.0",
    permissions: "plan",
    prompt: "inspect",
    model_summary: "Harmless summary",
  });
  assert.equal("refused" in spec, false);
  assert.ok(spec.approval_preview.lines[0].startsWith("Action: nexus.session.launch"));
  assert.ok(spec.approval_preview.lines[1].startsWith("Program: nexus-runtime"));
  assert.ok(
    spec.approval_preview.lines.at(-1).startsWith("Model-written summary (untrusted): ")
  );
});

test("buildNexusResumeLaunch resumes conversation without replaying initial prompt or start_args", () => {
  const initialPrompt = "INITIAL_PROMPT_MUST_NOT_REPLAY";
  const spec = buildNexusResumeLaunch({
    session_id: "sess-resume",
    runtime_epoch: 2,
    version: "0.1.0",
    provider_session_id: "conv_01abc-def:2",
    prompt: initialPrompt,
    start_args: ["--", "START_ARGS_MUST_NOT_REPLAY"],
    model: "nexus-local",
  });
  assert.equal("refused" in spec, false);

  const literals = spec.argv.map((a) => ("literal" in a ? a.literal : ""));
  assert.ok(literals.includes("--resume"));
  assert.equal(literals[literals.indexOf("--resume") + 1], "conv_01abc-def:2");
  assert.equal(literals.includes(initialPrompt), false);
  assert.equal(literals.includes("START_ARGS_MUST_NOT_REPLAY"), false);
  assert.equal(spec.context_in_conversation, true);
  assert.ok(spec.notices.some((n) => n.includes("omitted on resume")));
  assert.equal(
    spec.approval_preview.lines.join("\n").includes(initialPrompt),
    false
  );

  const missingId = buildNexusResumeLaunch({
    session_id: "sess-resume-bad",
    runtime_epoch: 2,
    version: "0.1.0",
    provider_session_id: null,
  });
  assert.equal(missingId.refused, true);
  assert.equal(missingId.code, "E_RESUME_NOT_AVAILABLE");

  const flagId = buildNexusResumeLaunch({
    session_id: "sess-resume-flag",
    runtime_epoch: 2,
    version: "0.1.0",
    provider_session_id: "--continue",
  });
  assert.equal(flagId.refused, true);
  assert.equal(flagId.code, "E_RESUME_NOT_AVAILABLE");
});

test("whole-arrival long-context payload delivers 120 KiB instructions intact without truncation", () => {
  const payloadText = "NEXUS-LONG-CONTEXT:" + "0123456789abcdef".repeat(7680);
  const expectedBytes = Buffer.byteLength(payloadText, "utf8");
  assert.ok(expectedBytes > 120 * 1024);
  assert.ok(expectedBytes > NEXUS_START_ARGS_MAX_BYTES);
  const expectedSha = createHash("sha256").update(payloadText, "utf8").digest("hex");

  const built = buildNexusLongContextPayload(payloadText, {
    runtimeDir: "/tmp/kairos/runtimes/rt-1",
    cwd: "/work/project",
    platform: "linux",
  });
  assert.equal("refused" in built, false);
  assert.equal(built.delivery, "file");
  assert.equal(built.truncated, false);
  assert.equal(built.exceeds_start_args_cap, true);
  assert.equal(built.byte_length, expectedBytes);
  assert.equal(built.sha256, expectedSha);
  assert.equal(built.file.name, NEXUS_CONTEXT_FILE);
  assert.equal(built.file.mode, 0o600);
  assert.equal(built.file.contents, payloadText);
  assert.equal(built.file_path, "/tmp/kairos/runtimes/rt-1/nexus-instructions.md");

  const launch = buildNexusLaunchSpec({
    session_id: "sess-long",
    runtime_epoch: 1,
    version: "0.1.0",
    cwd: process.platform === "win32" ? "C:\\work\\project" : "/work/project",
    runtime_dir:
      process.platform === "win32"
        ? "C:\\kairos\\runtimes\\rt-1"
        : "/tmp/kairos/runtimes/rt-1",
    instructions: payloadText,
    prompt: "summarize",
  });
  assert.equal("refused" in launch, false);
  assert.equal(launch.files.length, 1);
  assert.equal(launch.files[0].contents.length, payloadText.length);
  assert.equal(launch.files[0].contents, payloadText);
  assert.equal(launch.context_payload.truncated, false);
  assert.equal(launch.context_payload.byte_length, expectedBytes);
  assert.equal(launch.env.NEXUS_INSTRUCTIONS_SHA256.literal, expectedSha);
  const literals = launch.argv.map((a) => ("literal" in a ? a.literal : ""));
  assert.ok(literals.includes("--instructions-file"));
  assert.equal(literals.includes(payloadText), false);

  const insideWorktree = buildNexusLongContextPayload("ok", {
    runtimeDir: "/work/project/sub",
    cwd: "/work/project",
    platform: "linux",
  });
  assert.equal(insideWorktree.refused, true);
  assert.equal(insideWorktree.code, "E_INVALID_ARGUMENT");
});

test("resolveNexusBinaryPath handles cross-platform Windows .exe and POSIX PATH lookup without shell", () => {
  const winFound = resolveNexusBinaryPath({
    platform: "win32",
    env: { Path: "relative\\dir;C:\\Missing;C:\\Nexus\\bin" },
    isExecutable: (p) => p === "C:\\Nexus\\bin\\nexus-runtime.exe",
  });
  assert.equal(winFound, "C:\\Nexus\\bin\\nexus-runtime.exe");

  const winRouterFallback = resolveNexusBinaryPath({
    platform: "win32",
    env: { PATH: "C:\\Nexus\\bin" },
    isExecutable: (p) => p === "C:\\Nexus\\bin\\nexus-router.exe",
  });
  assert.equal(winRouterFallback, "C:\\Nexus\\bin\\nexus-router.exe");

  const winRejectsCmd = resolveNexusBinaryPath({
    platform: "win32",
    explicit: "C:\\Nexus\\bin\\nexus-runtime.cmd",
    isExecutable: () => true,
  });
  assert.equal(winRejectsCmd, null);

  const winRejectsRelativeExplicit = resolveNexusBinaryPath({
    platform: "win32",
    explicit: "bin\\nexus-runtime.exe",
    isExecutable: () => true,
  });
  assert.equal(winRejectsRelativeExplicit, null);

  const posixFound = resolveNexusBinaryPath({
    platform: "linux",
    env: { PATH: "./evil:/usr/bin:/opt/nexus/bin" },
    isExecutable: (p) => p === "/opt/nexus/bin/nexus-runtime",
  });
  assert.equal(posixFound, "/opt/nexus/bin/nexus-runtime");

  const posixSkipsRelative = resolveNexusBinaryPath({
    platform: "linux",
    env: { PATH: "./relative" },
    isExecutable: () => true,
  });
  assert.equal(posixSkipsRelative, null);
});

test("mapNexusWaitBoardStatus maps non-interrupting states and enforces <= 900 s cap", () => {
  assert.equal(NEXUS_WAIT_MAX_SECS, 900);

  const idle = mapNexusWaitBoardStatus({
    active_work: false,
    pending_approval: false,
    timers: [{ id: "w-done", reason: "event", duration_secs: 60 }],
  });
  assert.equal("refused" in idle, false);
  assert.equal(idle.status, "idle");
  assert.equal(idle.interrupts_foreground, false);
  assert.equal(idle.active_timer_count, 0);

  const waitingTimer = mapNexusWaitBoardStatus({
    active_work: false,
    pending_approval: false,
    now_ms: 10_000,
    timers: [
      { id: "w-1", reason: "active", duration_secs: 900, created_at_ms: 0, expires_at_ms: 900_000 },
    ],
  });
  assert.equal("refused" in waitingTimer, false);
  assert.equal(waitingTimer.status, "waiting_timer");
  assert.equal(waitingTimer.interrupts_foreground, false);
  assert.equal(waitingTimer.ready_for_parallel_work, true);
  assert.equal(waitingTimer.max_remaining_secs, 890);

  const workingParallel = mapNexusWaitBoardStatus({
    active_work: true,
    pending_approval: false,
    timers: [{ id: "w-2", reason: "active", duration_secs: 120 }],
  });
  assert.equal("refused" in workingParallel, false);
  assert.equal(workingParallel.status, "working");
  assert.equal(workingParallel.interrupts_foreground, false);
  assert.equal(workingParallel.active_timer_count, 1);
  assert.equal(workingParallel.ready_for_parallel_work, true);

  const waitingApproval = mapNexusWaitBoardStatus({
    active_work: true,
    pending_approval: true,
    timers: [{ id: "w-3", reason: "active", duration_secs: 45 }],
  });
  assert.equal("refused" in waitingApproval, false);
  assert.equal(waitingApproval.status, "waiting_approval");
  assert.equal(waitingApproval.interrupts_foreground, false);
  assert.equal(waitingApproval.ready_for_parallel_work, false);

  const overCap = mapNexusWaitBoardStatus({
    timers: [{ id: "w-bad", reason: "active", duration_secs: 901 }],
  });
  assert.equal(overCap.refused, true);
  assert.equal(overCap.code, "E_INVALID_ARGUMENT");

  const raisedCap = mapNexusWaitBoardStatus({
    max_wait_secs: 1200,
    timers: [],
  });
  assert.equal(raisedCap.refused, true);
  assert.equal(raisedCap.code, "E_INVALID_ARGUMENT");

  const tooMany = mapNexusWaitBoardStatus({
    timers: Array.from({ length: 17 }, (_, i) => ({
      id: `w-${i}`,
      reason: "active",
      duration_secs: 10,
    })),
  });
  assert.equal(tooMany.refused, true);
  assert.equal(tooMany.code, "E_INVALID_ARGUMENT");
});
