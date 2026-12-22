// The Codex adapter, suite `provider-adapters`: launch and resume specs, forbidden flags, the two
// runtime tokens, hook normalization, M8-C14 (gated hooks change no state), and the rollout reader.
// Fixtures only; no Codex process runs here.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyProcessTrigger, recordObservation, startTracker, statusAt } from "@kairos/domain";
import {
  CODEX_HOOK_CLIENT_SHA256,
  HOOK_TOKEN_PLACEHOLDER,
  codexAdapter,
  createRolloutReader,
  hookArgs,
  isRefusal,
  isRejection,
  loadManifest,
  locateRollout,
  parseRolloutLine,
  resolveLaunch,
  stateMapFor,
  statusPolicyFor,
  storedArgv,
} from "@kairos/providers";

const codex = loadManifest().find((e) => e.provider === "codex");
const BIN = "/opt/homebrew/Caskroom/codex/0.165.0/bin/codex";
const SID = "0193a0c0-0000-7000-8000-0000000000aa";
// M11: every Codex launch names its CODEX_HOME, outside the worktree and the temp roots.
const REQ = { session_id: SID, runtime_epoch: 3, cwd: "/Users/x/kairos/worktrees/kai-1", binary: BIN, codex_home: "/Users/x/.codex", runtime_version: "0.165.0" };
const HOOKS = JSON.parse(readFileSync(new URL("./fixtures/codex-hook-payloads.json", import.meta.url), "utf8"));
const THREAD = HOOKS.thread_id;
const clone = (v) => structuredClone(v);
/** The policy as it shipped before E1 to E4 passed (the maintainer E2 = B, 2026-11-15). */
const GATED = { value: "gated", state: "reported", source: "the maintainer E2 = B, 2026-11-15", settle_by: "KAI-026 live tests E1-E4" };

/** The shipped entry: hooks enabled, every hook fact verified (E1 to E4, 2026-11-18). */
const enabledEntry = () => clone(codex);
/** Hook facts verified, but the policy gated: only the gate keeps hooks from changing state. */
function gatedButMapped() {
  const e = clone(codex);
  e.hooks.kairos_policy = clone(GATED);
  return e;
}

/** An installed hook client that passes M3: outside every agent-writable root, owner-writable only, the packaged hash. */
const UID = 501;
const dirs = (...list) => list.map(([path, uid, mode]) => ({ path, uid, mode }));
const HOOK_CLIENT = {
  uid: UID,
  node: { path: "/opt/homebrew/bin/node", realpath: "/opt/homebrew/Cellar/node/24.24.0/bin/node", uid: UID, mode: 0o755, sha256: null, dirs: dirs(["/opt/homebrew/Cellar/node/24.24.0/bin", UID, 0o755], ["/opt/homebrew/Cellar/node/24.24.0", UID, 0o755], ["/opt/homebrew/Cellar/node", UID, 0o755], ["/opt/homebrew/Cellar", UID, 0o755], ["/opt/homebrew", UID, 0o755], ["/opt", 0, 0o755], ["/", 0, 0o755]) },
  script: { path: "/Users/x/Library/Application Support/Kairos/hooks/1/codex-hook-client.mjs", realpath: "/Users/x/Library/Application Support/Kairos/hooks/1/codex-hook-client.mjs", uid: UID, mode: 0o600, sha256: CODEX_HOOK_CLIENT_SHA256, dirs: dirs(["/Users/x/Library/Application Support/Kairos/hooks/1", UID, 0o700], ["/Users/x/Library/Application Support/Kairos/hooks", UID, 0o700], ["/Users/x/Library/Application Support/Kairos", UID, 0o700], ["/Users/x/Library/Application Support", UID, 0o700], ["/Users/x/Library", UID, 0o700], ["/Users/x", UID, 0o750], ["/Users", 0, 0o755], ["/", 0, 0o755]) },
  socket: "/Users/x/Library/Application Support/Kairos/run/ksp.sock",
};
const HOOKED = { ...REQ, hook_client: HOOK_CLIENT };

test("SC3: with the hook policy gated, the launch spec carries no hook argument and the hook source is disabled", () => {
  const gated = gatedButMapped();
  const spec = codexAdapter.launchSpec(HOOKED, gated);
  assert.deepEqual(storedArgv(spec), [BIN, "-C", REQ.cwd, "-s", "workspace-write", "-a", "on-request"]);
  assert.equal(spec.argv.some((p) => !("literal" in p)), false);
  assert.deepEqual(hookArgs(gated, HOOKED), []);
  assert.equal(statusPolicyFor(gated).sources.hook.enabled, false);
  assert.equal(spec.runtime.hooks, "gated");
  assert.deepEqual(spec.expects.status, ["transcript", "process", "heuristic"]);
  assert.deepEqual(spec.expects.identity, ["rollout:session_meta.payload.id"]);
  assert.match(spec.notices.join(), /hooks are gated/);
  assert.match(spec.notices.join(), /default sandbox mode is unknown/);
  assert.deepEqual(spec.files, [], "no generated file, never a replacement CODEX_HOME");
});

test("the launch spec can carry both runtime tokens: the hook token only in Kairos-owned hook argv, the report token only in the environment", () => {
  const e = enabledEntry();
  const spec = codexAdapter.launchSpec(HOOKED, e);
  const hookParts = spec.argv.filter((p) => "codex_hook_table" in p);
  assert.equal(hookParts.length, 1, "one -c inline table carries every hook (E1)");
  assert.ok(hookParts[0].codex_hook_table.length >= 10, `${hookParts[0].codex_hook_table.length} hooks`);
  assert.deepEqual(spec.env, { KAIROS_REPORT_TOKEN: { runtime_report_token: true }, KAIROS_SESSION_ID: { literal: SID }, KAIROS_RUNTIME_EPOCH: { literal: "3" } });
  // Stored form: placeholders only.
  const stored = storedArgv(spec).join(" ");
  assert.ok(stored.includes(HOOK_TOKEN_PLACEHOLDER));
  const hookToken = "4b".repeat(32);
  const reportToken = "r".repeat(64);
  const base = { PATH: "/usr/bin:/bin", HOME: "/Users/x", CODEX_HOME: "/Users/x/.codex-isolated", KAIROS_REPORT_TOKEN: "parent-token", KAIROS_SESSION_ID: "parent", CODEX_THREAD_ID: "parent-thread", AWS_SECRET_ACCESS_KEY: "nope", LC_ALL: "C" };
  const resolved = resolveLaunch(spec, e, base, { hookToken, reportToken, secret: () => assert.fail("no secret refs") });
  assert.equal(stored.includes(hookToken), false);
  assert.ok(resolved.argv.join(" ").includes(hookToken), "the hook token is filled in at spawn");
  assert.equal(Object.values(resolved.env).includes(hookToken), false, "the hook token never enters the environment");
  assert.equal(resolved.argv.join(" ").includes(reportToken), false, "the report token never enters argv");
  assert.deepEqual(resolved.env, { PATH: "/usr/bin:/bin", HOME: "/Users/x", CODEX_HOME: "/Users/x/.codex-isolated", LC_ALL: "C", KAIROS_REPORT_TOKEN: reportToken, KAIROS_SESSION_ID: SID, KAIROS_RUNTIME_EPOCH: "3" }, "fresh: no parent KAIROS_*, no CODEX_THREAD_ID, no stray secret");
});

test("forbidden flags are refused, in range and out of range", async () => {
  for (const flag of ["--yolo", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--worktree", "--worktree=foo"]) {
    const r = codexAdapter.launchSpec({ ...REQ, argv: ["--search", flag] }, codex);
    assert.ok(isRefusal(r), flag);
    assert.equal(r.code, "E_FORBIDDEN_FLAG");
    const unknown = (await codexAdapter.probe({ os: "macos", binary: BIN, run: async () => ({ code: 0, stdout: "codex-cli 0.199.0", stderr: "", timedOut: false }) })).entry;
    assert.equal(codexAdapter.launchSpec({ ...REQ, argv: [flag] }, unknown).code, "E_FORBIDDEN_FLAG", `${flag} under an unreviewed version`);
  }
  assert.equal(codexAdapter.launchSpec({ ...REQ, binary: "codex" }, codex).code, "E_INVALID_ARGUMENT", "never a shell function");
  assert.deepEqual(storedArgv(codexAdapter.launchSpec({ ...REQ, argv: ["--search"] }, codex)).at(-1), "--search");
});

test("resume uses the recorded id only, never --last or the picker", () => {
  const spec = codexAdapter.resumeSpec({ ...REQ, provider_session_id: THREAD }, codex);
  assert.deepEqual(storedArgv(spec), [BIN, "resume", THREAD, "-C", REQ.cwd, "-s", "workspace-write", "-a", "on-request"]);
  for (const id of [null, "", "last", "../x"]) assert.equal(codexAdapter.resumeSpec({ ...REQ, provider_session_id: id }, codex).code, "E_RESUME_NOT_AVAILABLE", String(id));
  assert.equal(codexAdapter.resumeSpec({ ...REQ, provider_session_id: THREAD, argv: ["--last"] }, codex).code, "E_FORBIDDEN_FLAG");
  const unverified = clone(codex);
  unverified.resume.supported = { value: true, state: "inferred", settle_by: "x" };
  assert.equal(codexAdapter.resumeSpec({ ...REQ, provider_session_id: THREAD }, unverified).code, "E_RESUME_NOT_AVAILABLE");
});

test("selected context reaches Codex's developer instructions only through verified manifest facts", async () => {
  const text = '## Kairos context\n\n### User\n- Keep "quoted" facts and Unicode 🐈 intact.\n';
  const request = { ...REQ, context: { text, path: "/support/runtimes/test/kairos-context.md" } };
  const argv = storedArgv(codexAdapter.launchSpec(request, codex));
  const override = argv.find((arg) => arg.startsWith("developer_instructions="));
  assert.equal(JSON.parse(override.slice("developer_instructions=".length)), text);
  assert.equal(argv[argv.indexOf(override) - 1], "-c");
  for (const state of ["unknown", "inferred", "reported", "documented"]) {
    const entry = clone(codex);
    entry.launch.context_config_key = state === "unknown" ? { value: "unknown", state, settle_by: "fixture" } : { value: "developer_instructions", state, source: "fixture", settle_by: "fixture" };
    const spec = codexAdapter.launchSpec(request, entry);
    assert.ok(!storedArgv(spec).some((arg) => arg.startsWith("developer_instructions=")), state);
    assert.match(spec.notices.join(), /context injection is not verified/);
  }
  const unknown = (await codexAdapter.probe({ os: "macos", binary: BIN, run: async () => ({ code: 0, stdout: "codex-cli 0.199.0", stderr: "", timedOut: false }) })).entry;
  assert.deepEqual(storedArgv(codexAdapter.launchSpec(request, unknown)), [BIN]);
  assert.ok(!storedArgv(codexAdapter.launchSpec({ ...REQ, context: { text: "", path: "/empty" } }, codex)).some((arg) => arg.startsWith("developer_instructions=")));
});

test("KAI-159: a resume delivers no context and says so, because the rollout already holds the first launch's developer instructions", () => {
  const request = { ...REQ, context: { text: "Kairos task KAI-1, agent a.\n", path: "/support/runtimes/test/kairos-context.md" } };
  const launch = codexAdapter.launchSpec(request, codex);
  assert.equal(launch.context_in_conversation, undefined);
  const resume = codexAdapter.resumeSpec({ ...request, provider_session_id: THREAD }, codex);
  assert.equal(resume.context_in_conversation, true);
  assert.ok(!storedArgv(resume).some((arg) => arg.startsWith("developer_instructions=")));
  assert.equal(resume.env["KAIROS_CONTEXT_FILE"], undefined);
});

test("hook normalization keeps ids and names only, drops prompt, message, and tool text, and validates every payload", () => {
  const binding = { session_id: SID, runtime_epoch: 3, received_at: 5_000 };
  const e = enabledEntry();
  for (const raw of HOOKS.events) {
    const obs = codexAdapter.normalizeHook({ ...raw, kairos_observed_at: 4_000 }, e, binding);
    assert.equal(isRejection(obs), false, raw.hook_event_name);
    assert.equal(obs.source, "hook");
    assert.equal(obs.channel, `codex:hook:${raw.hook_event_name}`);
    assert.equal(obs.provider_state, raw.hook_event_name);
    assert.equal(obs.observed_at, 4_000);
    const text = JSON.stringify(obs);
    for (const secret of ["SECRET PROMPT", "TOOL OUTPUT", "FINAL MESSAGE", "rm -rf", "sub done"]) assert.equal(text.includes(secret), false, `${raw.hook_event_name} drops ${secret}`);
  }
  const stop = codexAdapter.normalizeHook(HOOKS.events.find((x) => x.hook_event_name === "Stop"), e, binding);
  assert.deepEqual([stop.state, stop.ends], ["waiting_input", "turn"]);
  assert.equal(codexAdapter.normalizeHook(HOOKS.events.find((x) => x.hook_event_name === "PermissionRequest"), e, binding).state, "waiting_approval");
  assert.equal(codexAdapter.normalizeHook(HOOKS.events.find((x) => x.hook_event_name === "SessionEnd"), e, binding).ends, "session");
  assert.equal(codexAdapter.normalizeHook(HOOKS.events.find((x) => x.hook_event_name === "SubagentStop"), e, binding).state, null, "a sub-agent never sets the parent's state");
  // A hook map that is only documented proposes no state at all (section 7.3 rule 6).
  const documented = clone(codex);
  documented.status_sources.find((s) => s.kind === "hook").maps_to_runtime_states.state = "documented";
  assert.equal(codexAdapter.normalizeHook(HOOKS.events[1], documented, binding).state, null);
  // Refusals.
  const bad = [
    [null, /not an object/],
    [[], /not an object/],
    [{ ...HOOKS.events[0], hook_event_name: "Notify" }, /unknown hook event/],
    [{ ...HOOKS.events[0], session_id: "not-a-uuid" }, /UUIDv7/],
    [{ ...HOOKS.events[0], prompt: "x".repeat(70 * 1024) }, /over 65536/],
  ];
  for (const [raw, why] of bad) assert.match(codexAdapter.normalizeHook(raw, e, binding).reason, why);
  const other = codexAdapter.normalizeHook(HOOKS.events[0], e, { ...binding, provider_session_id: "0193a0c1-9999-7aaa-8bbb-0123456789ab" });
  assert.match(other.reason, /different conversation/);
  // A hook client clock ahead of the coordinator never dates an observation in the future.
  assert.equal(codexAdapter.normalizeHook({ ...HOOKS.events[0], kairos_observed_at: 9_999 }, e, binding).observed_at, 5_000);
});

/** Runs the whole fixture through the status engine under an entry; returns the state changes. */
function replay(entry) {
  const policy = statusPolicyFor(entry);
  const map = stateMapFor(entry);
  let t = startTracker(SID, 3, 0);
  t = applyProcessTrigger(t, { kind: "spawn_sent" }, 1, { channel: "pty:spawn" }).tracker;
  t = applyProcessTrigger(t, { kind: "host_running" }, 2, { channel: "host:attached" }).tracker;
  const changes = [];
  const records = [];
  let now = 1_000;
  for (const raw of HOOKS.events) {
    now += 1_000;
    const obs = codexAdapter.normalizeHook({ ...raw, kairos_observed_at: now }, entry, { session_id: SID, runtime_epoch: 3, received_at: now });
    const before = t.snapshot.state;
    const r = recordObservation(t, obs, now, policy, map);
    t = statusAt(r.tracker, now, policy).tracker;
    records.push(r.record);
    if (t.snapshot.state !== before) changes.push(`${raw.hook_event_name}: ${before} -> ${t.snapshot.state}`);
  }
  return { changes, records, view: statusAt(t, now, policy).view };
}

test("M8-C14: with Codex hooks.kairos_policy = gated, 0 Codex hook observations change state", () => {
  const gatedUnmapped = gatedButMapped();
  gatedUnmapped.status_sources.find((s) => s.kind === "hook").maps_to_runtime_states.state = "documented";
  for (const [name, entry] of [["policy gated, hook map documented (as shipped before E1-E4)", gatedUnmapped], ["hook facts verified, policy gated", gatedButMapped()]]) {
    const { changes, records, view } = replay(entry);
    assert.deepEqual(changes, [], name);
    assert.equal(records.length, HOOKS.events.length);
    assert.equal(records.filter((r) => r.effect === "transition").length, 0, name);
    assert.deepEqual([view.state, view.source, view.activity], ["running", "process", "unknown"], name);
  }
  // Control: the shipped entry (gate open) changes state, so the zero above is the gate's doing.
  const open = replay(enabledEntry());
  assert.ok(open.changes.length >= 4, open.changes.join("; "));
  assert.ok(open.changes.includes("PermissionRequest: running -> waiting_approval"));
  assert.ok(open.changes.includes("Stop: running -> waiting_input"));
  console.log(`# M8-C14 gated: 0 changes over ${HOOKS.events.length} hooks; control (enabled): ${open.changes.length} changes`);
});

// ---------------------------------------------------------------- rollout (transcript source)

const line = (type, payload, timestamp = "2026-11-16T12:00:01.000Z") => JSON.stringify({ timestamp, type, payload });

test("rollout lines: session_meta gives identity, event records give observations, text is never kept, bad lines record nothing", () => {
  const b = { session_id: SID, runtime_epoch: 3 };
  const now = Date.parse("2026-11-16T12:00:05.000Z");
  const meta = parseRolloutLine(line("session_meta", { id: THREAD, cwd: REQ.cwd, instructions: "SECRET" }), b, codex, now);
  assert.deepEqual(meta.identity, { thread_id: THREAD, cwd: REQ.cwd });
  const started = parseRolloutLine(line("event_msg", { type: "task_started", turn_id: "t1" }), b, codex, now).observation;
  assert.deepEqual([started.source, started.state, started.channel, started.ends], ["transcript", "running", "codex:rollout:task_started", null]);
  assert.equal(started.expires_at - started.observed_at, 300_000, "section 8.2: transcript activity expires after 300 s");
  const done = parseRolloutLine(line("event_msg", { type: "task_complete", last_agent_message: "SECRET" }), b, codex, now).observation;
  assert.deepEqual([done.state, done.ends, done.expires_at], ["waiting_input", "turn", null]);
  assert.equal(JSON.stringify(done).includes("SECRET"), false);
  assert.equal(parseRolloutLine(line("event_msg", { type: "turn_aborted" }), b, codex, now).observation.state, "waiting_input");
  assert.equal(parseRolloutLine(line("response_item", { type: "message", content: "SECRET" }), b, codex, now).observation, null);
  assert.equal(parseRolloutLine(line("event_msg", { type: "token_count" }), b, codex, now).observation, null);
  assert.equal(parseRolloutLine("{not json", b, codex, now).problem, "not JSON");
  assert.match(parseRolloutLine(line("session_meta", { id: "v4-like-0000" }), b, codex, now).problem, /UUIDv7/);
  // A rollout timestamp from the future is clamped to arrival.
  assert.equal(parseRolloutLine(line("event_msg", { type: "task_started" }, "2030-01-01T00:00:00.000Z"), b, codex, now).observation.observed_at, now);
  // Unverified identity fact: no identity from session_meta.
  const e = clone(codex);
  e.identity.rollout_session_meta_is_thread_id = { value: true, state: "inferred", settle_by: "x" };
  assert.equal(parseRolloutLine(line("session_meta", { id: THREAD, cwd: REQ.cwd }), b, e, now).identity, null);
});

function codexHome(t) {
  const dir = mkdtempSync(join(tmpdir(), "kai036-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const dayDir = (home, ms) => {
  const d = new Date(ms);
  const p = join(home, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
  mkdirSync(p, { recursive: true });
  return p;
};
const rolloutName = (id) => `rollout-2026-11-16T12-00-00-${id}.jsonl`;

test("locating the rollout is narrow: this worktree, written since the spawn, exactly one match", (t) => {
  const home = codexHome(t);
  const spawnedAt = Date.now();
  const dir = dayDir(home, spawnedAt);
  const mine = join(dir, rolloutName(THREAD));
  writeFileSync(mine, `${line("session_meta", { id: THREAD, cwd: REQ.cwd })}\n`);
  const otherId = "0193a0c1-2222-7aaa-8bbb-0123456789ab";
  writeFileSync(join(dir, rolloutName(otherId)), `${line("session_meta", { id: otherId, cwd: "/elsewhere" })}\n`);
  const oldId = "0193a0c1-3333-7aaa-8bbb-0123456789ab";
  const old = join(dir, rolloutName(oldId));
  writeFileSync(old, `${line("session_meta", { id: oldId, cwd: REQ.cwd })}\n`);
  utimesSync(old, new Date(spawnedAt - 3_600_000), new Date(spawnedAt - 3_600_000));
  const opts = { codexHome: home, cwd: REQ.cwd, spawnedAt, now: spawnedAt + 1_000, entry: codex };
  assert.deepEqual(locateRollout(opts), { ok: true, path: mine, thread_id: THREAD });
  assert.deepEqual(locateRollout({ ...opts, threadId: oldId }), { ok: true, path: old, thread_id: oldId }, "a bound id names its file directly");
  // A second fresh rollout for the same worktree: ambiguous, so identity stays unknown.
  const twinId = "0193a0c1-4444-7aaa-8bbb-0123456789ab";
  writeFileSync(join(dir, rolloutName(twinId)), `${line("session_meta", { id: twinId, cwd: REQ.cwd })}\n`);
  assert.match(locateRollout(opts).reason, /2 rollouts match/);
  assert.match(locateRollout({ ...opts, cwd: "/nowhere" }).reason, /no rollout/);
});

test("the rollout reader tails appended records and keeps a partial line for the next poll", (t) => {
  const home = codexHome(t);
  const path = join(dayDir(home, Date.now()), rolloutName(THREAD));
  writeFileSync(path, `${line("session_meta", { id: THREAD, cwd: REQ.cwd })}\n`);
  const reader = createRolloutReader(path, { session_id: SID, runtime_epoch: 3 }, codex);
  const now = Date.parse("2026-11-16T12:10:00.000Z");
  assert.deepEqual(reader.poll(now), { observations: [], identity: THREAD, problems: [] });
  const started = line("event_msg", { type: "task_started" });
  appendFileSync(path, `${started}\n${started.slice(0, 20)}`);
  const second = reader.poll(now);
  assert.deepEqual(second.observations.map((o) => o.state), ["running"]);
  appendFileSync(path, `${started.slice(20)}\n${line("event_msg", { type: "task_complete" })}\n`);
  assert.deepEqual(reader.poll(now).observations.map((o) => o.state), ["running", "waiting_input"]);
  assert.deepEqual(reader.poll(now).observations, []);
  rmSync(path);
  assert.match(reader.poll(now).problems[0], /unreadable/, "an unreadable transcript records nothing");
});
