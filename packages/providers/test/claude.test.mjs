// The Claude Code adapter (KAI-105), suite `provider-adapters`. Fixtures only: the runner and the
// hook client facts are injected, and the transcript reader reads a temp file.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import {
  CODEX_HOOK_CLIENT_SHA256,
  HOOK_TOKEN_PLACEHOLDER,
  claudeAdapter,
  claudeHookMap,
  claudeResumeArgs,
  gatedValue,
  claudeProjectSlug,
  claudeSessionIdFor,
  claudeTranscriptPath,
  createClaudeTranscriptReader,
  hookEventMap,
  isRefusal,
  isRejection,
  loadManifest,
  manifestProblems,
  parseClaudeTranscriptLine,
  resolveHookRule,
  resolveLaunch,
  storedArgv,
} from "@kairos/providers";

const BIN = "/Users/test/.local/share/claude/versions/2.1.332";
const UID = 501;
const claude = loadManifest().find((e) => e.provider === "claude");
const SID = "0193a0c0-0000-7000-8000-0000000000aa";
const CONV = "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
const binding = { session_id: SID, runtime_epoch: 1, received_at: 10_000 };
const runner = (stdout, code = 0, timedOut = false) => ({ os: "macos", binary: BIN, run: async () => ({ code, stdout, stderr: "", timedOut }) });
const dirs = (path) => {
  const out = [];
  for (let d = path.slice(0, path.lastIndexOf("/")); d !== ""; d = d.slice(0, d.lastIndexOf("/"))) out.push({ path: d, uid: UID, mode: 0o700 });
  out.push({ path: "/", uid: 0, mode: 0o755 });
  return out;
};
const file = (path, sha256) => ({ path, realpath: path, uid: UID, mode: 0o600, dirs: dirs(path), sha256 });
const client = { node: file("/opt/node/bin/node", null), script: file("/Users/test/Library/Application Support/Kairos/hooks/codex/x/codex-hook-client.mjs", CODEX_HOOK_CLIENT_SHA256), socket: "/Users/test/Library/Application Support/Kairos/ksp.sock", uid: UID };
const REQ = { session_id: SID, runtime_epoch: 1, cwd: "/Users/test/kairos/.worktrees/kai-1", binary: BIN, claude_hooks: { client, home: "/Users/test/.claude", plugin_overrides: {}, problems: [] } };
const TOKEN = "a".repeat(64);
const settingsOf = (argv) => JSON.parse(argv[argv.indexOf("--settings") + 1]);

test("the shipped Claude entry follows the evidence rules and covers the verified version", () => {
  assert.deepEqual(manifestProblems(claude), []);
  assert.equal(claude.version_range, ">=2.1.332 <2.2.0");
  assert.equal(claude.hooks.kairos_policy.state, "verified-local");
});

test("the probe parses `2.1.332 (Claude Code)`; anything else is the unknown entry with generic behavior", async () => {
  const probe = await claudeAdapter.probe(runner("2.1.332 (Claude Code)\n"));
  assert.deepEqual([probe.matched, probe.version, probe.entry.provider, probe.notice], [true, "2.1.332", "claude", null]);
  for (const r of [runner("", 1), runner("", null, true), runner("2.3.0 (Claude Code)\n")]) {
    const p = await claudeAdapter.probe(r);
    assert.equal(p.matched, false);
    assert.match(p.notice, /every capability is unknown/);
    const spec = claudeAdapter.launchSpec({ ...REQ, argv: ["--model", "x"] }, p.entry);
    assert.deepEqual(storedArgv(spec), [BIN, "--model", "x"], "generic behavior: no Kairos flag from an unknown entry");
    assert.deepEqual(spec.expects, { identity: [], status: ["process", "heuristic"] });
  }
});

test("a launch carries a derived --session-id and ONE --settings with async exec-form status hooks", () => {
  const spec = claudeAdapter.launchSpec({ ...REQ, argv: ["--model", "claude-opus-5-5"], start_args: ["hello"] }, claude);
  assert.ok(!isRefusal(spec));
  const stored = storedArgv(spec);
  assert.deepEqual(stored.slice(0, 3), [BIN, "--session-id", claudeSessionIdFor(SID, 1)]);
  assert.match(claudeSessionIdFor(SID, 1), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(claudeSessionIdFor(SID, 1), claudeSessionIdFor(SID, 2), "a relaunch starts a new conversation");
  assert.deepEqual(stored.slice(-3), ["--model", "claude-opus-5-5", "hello"], "user argv, then the launch-only prompt, last");
  assert.equal(stored.filter((a) => a === "--settings").length, 1);
  const settings = settingsOf(stored);
  assert.equal(settings.disableAllHooks, false, "re-enables hooks the user's own settings turn off, for this agent only");
  assert.deepEqual(Object.keys(settings.hooks).sort(), ["Notification", "PermissionRequest", "PostToolUse", "PostToolUseFailure", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "StopFailure", "UserPromptSubmit"]);
  assert.equal(settings.hooks.Notification[0].matcher, "permission_prompt|elicitation_dialog|idle_prompt");
  const handler = settings.hooks.Stop[0].hooks[0];
  assert.deepEqual([handler.type, handler.async, handler.command], ["command", true, client.node.realpath]);
  assert.deepEqual(handler.args, [client.script.realpath, "--socket", client.socket, "--token", HOOK_TOKEN_PLACEHOLDER, "--session", SID, "--epoch", "1"]);
  assert.ok(!JSON.stringify(stored).includes(TOKEN));
  assert.deepEqual(spec.runtime, { provider: "claude", version: null, hooks: "enabled", hook_problems: [] });
  assert.deepEqual(spec.expects, { identity: ["kairos:--session-id", "hook:SessionStart.session_id"], status: ["hook", "transcript", "process", "heuristic"] });
  // At spawn the token replaces the placeholder inside the args array only.
  const resolved = resolveLaunch(spec, claude, { PATH: "/usr/bin", HOME: "/Users/test", KAIROS_REPORT_TOKEN: "x" }, { reportToken: "r", hookToken: TOKEN, secret: () => "" });
  assert.equal(settingsOf(resolved.argv).hooks.Stop[0].hooks[0].args[4], TOKEN);
  assert.equal(resolved.env.KAIROS_REPORT_TOKEN, "r");
});

test("plugin overrides ride the same --settings value", () => {
  const spec = claudeAdapter.launchSpec({ ...REQ, claude_hooks: { ...REQ.claude_hooks, plugin_overrides: { "ecc@ecc": false } } }, claude);
  assert.deepEqual(settingsOf(storedArgv(spec)).enabledPlugins, { "ecc@ecc": false });
});

test("hooks turn off, never fail the launch, under a user --settings, --bare, a bad client, or a launch problem", () => {
  const cases = [
    [{ argv: ["--settings", "{}"] }, /--settings in the launch arguments/],
    [{ argv: ["--bare"] }, /--bare/],
    [{ claude_hooks: null }, /no installed hook client/],
    [{ claude_hooks: { ...REQ.claude_hooks, client: { ...client, script: { ...client.script, sha256: "0".repeat(64) } } } }, /hash differs/],
    [{ claude_hooks: { ...REQ.claude_hooks, problems: ["the worktree's .claude/settings.json declares hooks"] } }, /declares hooks/],
  ];
  for (const [change, why] of cases) {
    const spec = claudeAdapter.launchSpec({ ...REQ, ...change }, claude);
    assert.ok(!isRefusal(spec));
    assert.equal(spec.runtime.hooks, "off");
    assert.match(spec.runtime.hook_problems.join("; "), why);
    assert.ok(!storedArgv(spec).some((a) => a.includes("disableAllHooks")), "no Kairos --settings value");
    assert.match(spec.notices.join(), /Kairos hooks are off/);
    assert.deepEqual(spec.expects.status, ["transcript", "process", "heuristic"]);
  }
});

test("a user flag that picks a conversation suppresses --session-id; forbidden flags are refused", () => {
  for (const flag of ["--resume", "-r", "--continue", "-c", "--session-id"]) {
    const spec = claudeAdapter.launchSpec({ ...REQ, argv: [flag, CONV] }, claude);
    const stored = storedArgv(spec);
    assert.equal(stored[1], "--settings", `${flag}: Kairos adds no --session-id`);
    assert.deepEqual(stored.slice(-2), [flag, CONV]);
    assert.deepEqual(spec.expects.identity, ["hook:SessionStart.session_id"]);
  }
  for (const flag of ["--worktree", "-w", "--tmux"]) assert.equal(claudeAdapter.launchSpec({ ...REQ, argv: [flag] }, claude).code, "E_FORBIDDEN_FLAG");
  assert.equal(claudeAdapter.launchSpec({ ...REQ, binary: "claude" }, claude).code, "E_INVALID_ARGUMENT");
});

test("KAI-124: the launch context rides --append-system-prompt-file on a launch and a resume; the text stays out of argv", () => {
  const context = { text: "Kairos brief\nOrchestrator rules", path: "/Users/test/Library/Application Support/Kairos/runtimes/r1/kairos-context.md" };
  for (const spec of [claudeAdapter.launchSpec({ ...REQ, context, start_args: ["go"] }, claude), claudeAdapter.resumeSpec({ ...REQ, runtime_epoch: 2, context, provider_session_id: CONV }, claude)]) {
    const stored = storedArgv(spec);
    const at = stored.indexOf("--append-system-prompt-file");
    assert.ok(at > 0, "the flag is present");
    assert.equal(stored[at + 1], context.path);
    assert.ok(!stored.some((a) => a.includes("Orchestrator rules")), "the text never enters argv");
    assert.ok(!spec.notices.some((n) => /context/i.test(n)), spec.notices.join());
  }
  // The prompt stays last, so Claude reads it as the first message.
  assert.equal(storedArgv(claudeAdapter.launchSpec({ ...REQ, context, start_args: ["go"] }, claude)).at(-1), "go");
  // No context, no flag; a user's own file flag wins with a notice; an unverified flag adds a notice.
  assert.ok(!storedArgv(claudeAdapter.launchSpec(REQ, claude)).includes("--append-system-prompt-file"));
  const own = claudeAdapter.launchSpec({ ...REQ, context, argv: ["--append-system-prompt-file", "/mine.md"] }, claude);
  assert.equal(storedArgv(own).filter((a) => a === "--append-system-prompt-file").length, 1);
  assert.match(own.notices.join(), /replaces Kairos's launch context/);
  const unverified = structuredClone(claude);
  unverified.launch.context_file_flag = { value: "unknown", state: "unknown", settle_by: "fixture" };
  const gated = claudeAdapter.launchSpec({ ...REQ, context }, unverified);
  assert.ok(!storedArgv(gated).includes("--append-system-prompt-file"));
  assert.match(gated.notices.join(), /not verified/);
});

test("KAI-159: resume continues the recorded conversation with --resume <id>, Kairos's flags, and no first prompt", () => {
  assert.equal(gatedValue(claude.resume.by), "conversation_id");
  const context = { text: "brief", path: "/r/kairos-context.md" };
  const spec = claudeAdapter.resumeSpec({ ...REQ, runtime_epoch: 2, provider_session_id: CONV, start_args: ["hello"], context, permissions: "bypass", argv: ["--model", "opus"] }, claude);
  assert.ok(!isRefusal(spec));
  const argv = storedArgv(spec);
  assert.deepEqual(argv.slice(0, 3), [BIN, "--resume", CONV]);
  assert.ok(!argv.includes("--session-id"), "no new conversation id");
  assert.ok(!argv.includes("hello"), "start_args never ride a resume");
  assert.ok(argv.includes("--settings"), "Kairos hooks ride the resume");
  assert.equal(argv[argv.indexOf("--append-system-prompt-file") + 1], context.path);
  assert.ok(argv.includes("--dangerously-skip-permissions") || argv.includes("--permission-mode"), argv.join(" "));
  assert.deepEqual(argv.slice(-2), ["--model", "opus"]);
  assert.ok(!spec.notices.some((n) => /relaunch/.test(n)), spec.notices.join());
  assert.deepEqual(spec.expects.identity, ["hook:SessionStart.session_id"]);
  // Without a recorded id there is nothing to continue: refused, never a silent new conversation.
  assert.equal(claudeAdapter.resumeSpec({ ...REQ, runtime_epoch: 2, provider_session_id: null }, claude).code, "E_RESUME_NOT_AVAILABLE");
  assert.equal(claudeAdapter.resumeSpec({ ...REQ, runtime_epoch: 2, provider_session_id: "session_x" }, claude).code, "E_RESUME_NOT_AVAILABLE");
  // An entry that still records relaunch keeps the labeled relaunch.
  const old = structuredClone(claude);
  old.resume.by = { value: "relaunch", state: "verified-local", source: "fixture" };
  const relaunch = claudeAdapter.resumeSpec({ ...REQ, runtime_epoch: 2, provider_session_id: CONV }, old);
  assert.deepEqual(storedArgv(relaunch).slice(0, 3), [BIN, "--session-id", claudeSessionIdFor(SID, 2)]);
  assert.match(relaunch.notices.join(), /relaunch/);
});

test("KAI-159: SessionStart after a resume or /clear is the TUI at its prompt (waiting_input, Idle); startup and compact set no state", () => {
  const at = (source) => claudeAdapter.normalizeHook({ hook_event_name: "SessionStart", session_id: CONV, source }, claude, binding);
  for (const source of ["resume", "clear"]) {
    const obs = at(source);
    assert.ok(!isRejection(obs));
    assert.equal(obs.state, "waiting_input", source);
    assert.equal(obs.provider_state, `SessionStart[source=${source}]`);
    assert.equal(obs.channel, "claude:hook:SessionStart");
  }
  for (const source of ["startup", "compact"]) assert.equal(at(source).state, null, source);
  // A source on another event never qualifies it.
  assert.equal(claudeAdapter.normalizeHook({ hook_event_name: "Stop", session_id: CONV, source: "resume" }, claude, binding).provider_state, "Stop");
});

test("KAI-159: a resume drops the launch's conversation options and prompt words, never a value of a kept option", () => {
  const OLD = "0c72ad8a-f390-4c05-8505-861310b777d3";
  // The reopen.sh shape: an old --resume and a reopen note as the prompt.
  const reopened = claudeAdapter.resumeSpec({ ...REQ, runtime_epoch: 3, provider_session_id: CONV, argv: ["--resume", OLD, "Kairos was drained at 2 a.m. ..."] }, claude);
  const argv = storedArgv(reopened);
  assert.deepEqual(argv.slice(0, 3), [BIN, "--resume", CONV]);
  assert.ok(!argv.includes(OLD) && !argv.some((a) => a.startsWith("Kairos was drained")), argv.join(" "));
  assert.match(reopened.notices.join(), /does not replay 3 launch arguments/);
  assert.deepEqual(claudeResumeArgs(["--model", "claude-opus-5-5", "--effort", "high"]), { kept: ["--model", "claude-opus-5-5", "--effort", "high"], dropped: [] });
  assert.deepEqual(claudeResumeArgs(["You are lane A. Read your brief."]), { kept: [], dropped: ["You are lane A. Read your brief."] });
  assert.deepEqual(claudeResumeArgs(["--session-id", OLD, "-c", "--fork-session", "--model=haiku", "-r"]), { kept: ["--model=haiku"], dropped: ["--session-id", OLD, "-c", "--fork-session", "-r"] });
  assert.deepEqual(claudeResumeArgs(["--add-dir", "/a", "/b", "--verbose", "go now"]), { kept: ["--add-dir", "/a", "/b", "--verbose"], dropped: ["go now"] });
  assert.deepEqual(claudeResumeArgs(["--debug", "--model", "x", "--", "prompt"]), { kept: ["--debug", "--model", "x"], dropped: ["--", "prompt"] });
  assert.deepEqual(claudeResumeArgs(["-p", "--resume=" + OLD, "--settings", "{}"]), { kept: ["--settings", "{}"], dropped: ["-p", "--resume=" + OLD] });
});

test("the hook map is data: qualified keys win over the bare event, and an unverified map proposes nothing", () => {
  const map = hookEventMap({ Notification: "running", "Notification[notification_type=idle_prompt]": "waiting_input" }, { Stop: "turn" });
  assert.deepEqual(resolveHookRule(map, "Notification", { notification_type: "idle_prompt" }), { key: "Notification[notification_type=idle_prompt]", rule: { state: "waiting_input" } });
  assert.deepEqual(resolveHookRule(map, "Notification", { notification_type: "auth_success" }), { key: "Notification", rule: { state: "running" } });
  assert.deepEqual(resolveHookRule(map, "Stop"), { key: "Stop", rule: { state: null, ends: "turn" } });
  assert.equal(resolveHookRule(map, "SessionStart"), null);
  assert.deepEqual(Object.values(hookEventMap(null, { Stop: "turn" })), [{ state: null, ends: "turn" }]);
});

const hook = (event, extra = {}) => claudeAdapter.normalizeHook({ hook_event_name: event, session_id: CONV, kairos_observed_at: 9_000, ...extra }, claude, binding);

test("M8 section 6.1 event map: every Claude hook proposes its state, and turn ends need corroboration", () => {
  const cases = [
    ["UserPromptSubmit", {}, "running", null],
    ["PreToolUse", { tool_name: "Bash" }, "running", null],
    ["PostToolUse", { tool_name: "Bash" }, "running", null],
    ["PostToolUseFailure", { tool_name: "Bash", is_interrupt: false }, "running", null],
    ["PostToolUseFailure", { tool_name: "Bash", is_interrupt: true }, "waiting_input", "turn"],
    ["PermissionRequest", { tool_name: "Bash" }, "waiting_approval", null],
    ["PermissionRequest", { tool_name: "AskUserQuestion" }, "waiting_input", null],
    // Decision D1 (KAI-105): the PermissionRequest hook carries the approval; the notification only echoes it.
    ["Notification", { notification_type: "permission_prompt" }, null, null],
    ["Notification", { notification_type: "elicitation_dialog" }, "waiting_input", null],
    ["Notification", { notification_type: "idle_prompt" }, "waiting_input", null],
    ["Notification", { notification_type: "auth_success" }, null, null],
    ["PreToolUse", { tool_name: "AskUserQuestion" }, "waiting_input", null],
    ["PreToolUse", { tool_name: "ExitPlanMode" }, "waiting_input", null],
    ["Stop", {}, "waiting_input", "turn"],
    ["StopFailure", { error: "rate_limit" }, "blocked", "turn"],
    ["SessionStart", { source: "startup" }, null, null],
    ["SessionEnd", { reason: "prompt_input_exit" }, null, "session"],
  ];
  for (const [event, extra, state, ends] of cases) {
    const obs = hook(event, extra);
    assert.ok(!isRejection(obs), event);
    assert.deepEqual([obs.source, obs.state, obs.ends, obs.observed_at, obs.channel], ["hook", state, ends, 9_000, `claude:hook:${event}`], `${event} ${JSON.stringify(extra)}`);
    assert.equal(obs.detail.provider_session_id, CONV);
  }
  assert.equal(hook("Notification", { notification_type: "auth_success" }).provider_state, "Notification");
  assert.equal(hook("Notification", { notification_type: "idle_prompt" }).provider_state, "Notification[notification_type=idle_prompt]");
});

test("a subagent's events never move the parent, except an approval prompt", () => {
  for (const event of ["PreToolUse", "PostToolUse", "Stop", "PostToolUseFailure"]) {
    const obs = hook(event, { agent_id: "a1", agent_type: "Explore", tool_name: "Read" });
    assert.deepEqual([obs.state, obs.ends, obs.provider_state, obs.detail.subagent], [null, null, `subagent:${event}`, true]);
    assert.ok(!Object.hasOwn(claude.status_sources[0].maps_to_runtime_states.value, obs.provider_state), "rule 6 cannot map it back");
  }
  assert.equal(hook("PermissionRequest", { agent_id: "a1", tool_name: "Bash" }).state, "waiting_approval");
});

test("M5: only names, ids, and classifications are kept; bad payloads are rejected; /clear's new id is recorded, not refused", () => {
  const obs = hook("UserPromptSubmit", { prompt: "secret text", transcript_path: "/x", cwd: "/y", last_assistant_message: "secret" });
  assert.ok(!JSON.stringify(obs).includes("secret"));
  assert.ok(isRejection(hook("Interrupt")));
  assert.ok(isRejection(claudeAdapter.normalizeHook({ hook_event_name: "Stop", session_id: "not-a-uuid" }, claude, binding)));
  assert.ok(isRejection(hook("Stop", { pad: "x".repeat(70_000) })));
  const changed = claudeAdapter.normalizeHook({ hook_event_name: "SessionStart", session_id: CONV, source: "clear" }, claude, { ...binding, provider_session_id: "11111111-2222-4333-8444-555555555555" });
  assert.equal(changed.detail.conversation_changed, true);
  assert.equal(hook("Stop", { kairos_observed_at: 99_999 }).observed_at, 10_000, "a future stamp is clamped to receipt");
});

const rec = (type, extra = {}) => JSON.stringify({ type, sessionId: CONV, timestamp: "2026-11-30T22:00:00.000Z", uuid: "u-1", ...extra });
const AT = Date.parse("2026-11-30T22:00:00.000Z");
const line = (text, options = {}) => parseClaudeTranscriptLine(text, binding, claude, AT + 1_000, { sessionId: CONV, ...options });

test("the transcript parser classifies record types and keeps no text", () => {
  const cases = [
    [rec("user", { origin: { kind: "human" }, message: { role: "user", content: "secret prompt" } }), "user:prompt", "running", null],
    [rec("user", { message: { role: "user", content: "a typed prompt with no origin" } }), "user:prompt", "running", null],
    [rec("user", { toolUseResult: {}, message: { content: [{ type: "tool_result", content: "secret out" }] } }), "user:tool_result", "running", null],
    [rec("user", { message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }), "user:interrupted", "waiting_input", "turn"],
    [rec("user", { message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } }), "user:interrupted", "waiting_input", "turn"],
    [rec("user", { interruptedMessageId: "m1", message: { content: "anything" } }), "user:interrupted", "waiting_input", "turn"],
    [rec("assistant", { message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "Bash", input: { command: "secret" } }] } }), "assistant:in_turn", "running", null],
    [rec("assistant", { message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "AskUserQuestion" }] } }), "assistant:ask_user", "waiting_input", null],
    [rec("assistant", { message: { stop_reason: "end_turn", content: [{ type: "text", text: "secret answer" }] } }), "assistant:end_turn", null, null],
    [rec("assistant", { isApiErrorMessage: true, message: { content: [{ type: "text", text: "rate limited" }] } }), "assistant:api_error", "blocked", null],
    [rec("system", { subtype: "turn_duration", durationMs: 1200 }), "system:turn_duration", "waiting_input", "turn"],
  ];
  for (const [text, kind, state, ends] of cases) {
    const { observation, problem } = line(text);
    assert.equal(problem, null);
    assert.deepEqual([observation.source, observation.provider_state, observation.state, observation.ends, observation.channel], ["transcript", kind, state, ends, `claude:transcript:${kind}`], kind);
    assert.equal(observation.observed_at, AT);
    assert.ok(!JSON.stringify(observation).includes("secret"));
  }
});

test("the transcript parser skips subagents, other conversations, history, meta records, and unknown types", () => {
  const skipped = [
    rec("assistant", { isSidechain: true, message: { stop_reason: "tool_use", content: [] } }),
    rec("system", { subtype: "turn_duration", sessionId: "11111111-2222-4333-8444-555555555555" }),
    rec("user", { isMeta: true, message: { content: "caveat" } }),
    rec("user", { message: { content: "<command-name>/clear</command-name>" } }),
    rec("system", { subtype: "stop_hook_summary" }),
    rec("api-request"),
    rec("attachment"),
  ];
  for (const text of skipped) assert.equal(line(text).observation, null, text.slice(0, 80));
  assert.equal(line(rec("system", { subtype: "turn_duration" }), { notBefore: AT + 1 }).observation, null, "history before the generation");
  assert.equal(line("{not json").problem, "not JSON");
  assert.equal(line(rec("system", { subtype: "turn_duration", timestamp: "x" })).problem, "system:turn_duration has no timestamp");
});

test("the reader tails the file across polls and keeps a partial last line", () => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-claude-"));
  const path = join(dir, `${CONV}.jsonl`);
  const reader = createClaudeTranscriptReader(path, binding, claude, { sessionId: CONV, notBefore: 0 });
  assert.deepEqual(reader.poll(AT + 1).observations, [], "no file yet is not a problem");
  writeFileSync(path, `${rec("user", { origin: { kind: "human" }, message: { content: "p" } })}\n${rec("system", { subtype: "turn_duration" }).slice(0, 20)}`);
  let out = reader.poll(AT + 1);
  assert.deepEqual(out.observations.map((o) => o.provider_state), ["user:prompt"]);
  assert.equal(out.identity, CONV);
  appendFileSync(path, `${rec("system", { subtype: "turn_duration" }).slice(20)}\n`);
  out = reader.poll(AT + 2);
  assert.deepEqual(out.observations.map((o) => o.provider_state), ["system:turn_duration"]);
  assert.deepEqual(reader.poll(AT + 3).observations, []);
});

test("the transcript path is Claude's slug; a slug over 200 characters is found by prefix", () => {
  assert.equal(claudeProjectSlug("/Users/me/Documents/Github/Kairos/.worktrees/kai-105"), "-Users-me-Documents-Github-Kairos--worktrees-kai-105");
  assert.equal(claudeProjectSlug("C:\\Users\\me\\Kairos\\.worktrees\\kai-105"), "C--Users-me-Kairos--worktrees-kai-105", "a Windows path");
  assert.equal(claudeTranscriptPath("/h/.claude", "/a/b.c", CONV), join("/h/.claude/projects/-a-b-c", `${CONV}.jsonl`));
  const long = `/${"x".repeat(250)}`;
  const slugDir = `${claudeProjectSlug(long).slice(0, 200)}-abc123`;
  const list = (d) => (d === join("/h/.claude", "projects") ? ["other", slugDir] : [`${CONV}.jsonl`]);
  assert.equal(claudeTranscriptPath("/h/.claude", long, CONV, list), join("/h/.claude/projects", slugDir, `${CONV}.jsonl`));
  assert.equal(claudeTranscriptPath("/h/.claude", "/a", "../../etc/passwd"), null);
});

test("the transcript source locates the conversation the newest hook or the launch named", () => {
  const source = claudeAdapter.transcriptSource(claude);
  const ctx = { binding, cwd: "/a/b", provider_home: "/h/.claude", spawned_at: 0, now: 1, provider_session_id: null };
  assert.deepEqual(source.locate(ctx), { ok: true, path: join("/h/.claude/projects/-a-b", `${claudeSessionIdFor(SID, 1)}.jsonl`), provider_session_id: claudeSessionIdFor(SID, 1) }, "before any hook: the launch's own --session-id");
  assert.deepEqual(source.locate({ ...ctx, provider_session_id: CONV }), { ok: true, path: join("/h/.claude/projects/-a-b", `${CONV}.jsonl`), provider_session_id: CONV });
  assert.equal(source.watchDir(ctx), join("/h/.claude/projects/-a-b"));
  assert.deepEqual(Object.keys(claudeHookMap(claude)).includes("Stop"), true);
});

test("review fix: a multi-byte character split across polls is decoded whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-claude-utf8-"));
  const path = join(dir, `${CONV}.jsonl`);
  const reader = createClaudeTranscriptReader(path, binding, claude, { sessionId: CONV, notBefore: 0 });
  const text = `${rec("user", { message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, note: "é—✓" })}\n`;
  const bytes = Buffer.from(text, "utf8");
  const cut = bytes.indexOf(Buffer.from("—", "utf8")) + 1; // inside the 3-byte em dash
  writeFileSync(path, bytes.subarray(0, cut));
  assert.deepEqual(reader.poll(AT + 1).observations, []);
  appendFileSync(path, bytes.subarray(cut));
  const out = reader.poll(AT + 2);
  assert.deepEqual(out.observations.map((o) => o.provider_state), ["user:interrupted"]);
  assert.deepEqual(out.problems, []);
});
