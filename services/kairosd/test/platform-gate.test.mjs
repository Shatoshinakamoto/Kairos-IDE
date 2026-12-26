// KWB-18: kairosd refuses what this fork switches off on Windows, and refuses nothing on macOS and
// Linux. The platform is injected, so these tests say the same on every system. They run the gate over
// every message type the protocol has, so a new message below a switched-off group is covered at once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { offReason } from "@kairos/domain/platform-features";
import { ksp } from "@kairos/ksp";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { featureOfType, installPlatformGate, launchSwitchedOff, switchedOff } from "../dist/platform-gate.js";
import { LaunchPipeline } from "../dist/launch/pipeline.js";

const REQUESTS = [...new Set(ksp.kspRegistry().rows.filter((row) => row.kind === "req").map((row) => row.type))];

/** A registry with one handler per request type; each notes its call. */
function handlers() {
  const calls = [];
  const all = new HandlerRegistry();
  for (const type of REQUESTS) all.register(type, (_request, body) => { calls.push({ type, body }); return { answered: type }; });
  return { all, calls };
}

/** The error a handler refuses with, or null when it answered. */
async function refusal(all, type, body = {}) {
  try {
    await all.get(type).handler({ role: "cli" }, body);
    return null;
  } catch (error) {
    assert.ok(error.error, `${type}: ${error.message}`);
    return error.error;
  }
}

const WHOLE_GROUPS = { "vault.": "vault", "canvas.": "canvas", "remote.": "remote_access", "device.": "remote_access", "settings.device.": "remote_access", "sync.": "sync", "peer.": "sync", "owner.": "sync", "node.": "nodes" };

test("on Windows every message of a switched-off feature is refused with the table's sentence, before its handler runs", async () => {
  const { all, calls } = handlers();
  const refused = [];
  installPlatformGate(all, "win32", (fields) => refused.push(fields));
  let count = 0;
  for (const type of REQUESTS) {
    const group = Object.keys(WHOLE_GROUPS).find((prefix) => type.startsWith(prefix));
    const feature = type === "file.compile_latex" ? "latex" : group === undefined ? null : WHOLE_GROUPS[group];
    assert.equal(featureOfType(type), feature, type);
    const error = await refusal(all, type);
    if (feature === null) {
      assert.equal(error, null, `${type} still works`);
      continue;
    }
    count += 1;
    assert.equal(error.code, "E_REFUSED", type);
    assert.equal(error.message, offReason(feature, "win32"));
    assert.equal(error.retryable, false, "asking again does not help");
    assert.deepEqual(error.details, { reason: "switched_off", feature, platform: "windows" });
    assert.ok(!calls.some((call) => call.type === type), `${type} never reached its handler`);
  }
  assert.ok(count >= 60, `only ${count} messages were refused`);
  assert.equal(refused.length, count, "each refusal is told to the log once");
  assert.ok(refused.every((r) => Object.keys(r).sort().join() === "feature,type"), "and the log gets no request body");
});

test("on macOS and Linux no handler is changed at all", () => {
  for (const platform of ["darwin", "linux", "freebsd", ""]) {
    const { all } = handlers();
    const before = REQUESTS.map((type) => all.get(type).handler);
    installPlatformGate(all, platform);
    assert.deepEqual(REQUESTS.map((type) => all.get(type).handler).filter((handler, i) => handler !== before[i]), [], platform);
  }
});

test("the gate keeps a handler's serial flag, so requests of one session stay in order", () => {
  const all = new HandlerRegistry();
  all.register("session.create", () => ({}), { serial: true });
  installPlatformGate(all, "win32");
  assert.equal(all.get("session.create").serial, true);
});

test("on Windows a launch, a schedule and a setting are refused only for what is switched off", async () => {
  const { all, calls } = handlers();
  installPlatformGate(all, "win32");
  const cases = [
    ["session.create", { provider: "openrouter", provider_options: {} }, "openrouter"],
    ["session.create", { provider: "claude", provider_options: { node: "build-2" } }, "nodes"],
    ["session.create", { provider: "claude", provider_options: { node: null } }, null],
    ["session.create", { provider: "claude", provider_options: {} }, null],
    ["schedule.add", { schedule: { action: "launch", provider: "openrouter" } }, "openrouter"],
    ["schedule.add", { schedule: { action: "launch", provider: "codex", provider_options: { node: "build-2" } } }, "nodes"],
    ["schedule.add", { schedule: { action: "resume" } }, null],
    ["capacity.get", { node: "build-2" }, "nodes"],
    ["capacity.get", {}, null],
    ["settings.update", { changes: { "notify.imessage.to": "+15555550123" } }, "imessage"],
    ["settings.update", { changes: { "notify.blocked.imessage": true } }, "imessage"],
    ["settings.update", { changes: { "notify.email.user": "me@example.com" } }, "email_password"],
    ["settings.update", { changes: { "qchat.orchestrator.watch": true } }, "orchestrator_chat"],
    ["settings.update", { changes: { "appearance.theme": "dark", "notify.imessage.to": "a@example.com" } }, "imessage"],
    // What a copy from a Mac brought along can always be cleared, and email without a password works.
    ["settings.update", { changes: { "notify.imessage.to": null, "notify.blocked.imessage": false, "notify.email.user": null, "qchat.orchestrator.watch": false } }, null],
    ["settings.update", { changes: { "notify.email.to": "me@example.com", "notify.email.host": "mail.example.com", "notify.blocked.email": true } }, null],
  ];
  for (const [type, body, feature] of cases) {
    const error = await refusal(all, type, body);
    assert.equal(error?.details.feature ?? null, feature, `${type} ${JSON.stringify(body)}`);
    if (feature !== null) assert.equal(error.message, offReason(feature, "win32"));
  }
  assert.equal(calls.length, cases.filter(([, , feature]) => feature === null).length);
});

test("a body with a hostile shape cannot slip past or crash the gate", async () => {
  const { all, calls } = handlers();
  installPlatformGate(all, "win32");
  // The wrong shape is the handler's to refuse, as before; the gate neither throws its own error nor answers.
  for (const [type, body] of [
    ["session.create", { provider: ["openrouter"], provider_options: "node" }],
    ["session.create", { provider: null, provider_options: null }],
    ["schedule.add", { schedule: null }],
    ["schedule.add", { schedule: [] }],
    ["settings.update", { changes: "notify.imessage.to" }],
    ["settings.update", { changes: [] }],
    ["settings.update", {}],
  ]) assert.equal(await refusal(all, type, body), null, `${type} ${JSON.stringify(body)}`);
  assert.equal(calls.length, 7);
  // Odd values that would still switch something on are refused.
  const parsed = JSON.parse('{"provider_options":{"__proto__":{"node":null},"node":""},"provider":"claude"}');
  assert.equal((await refusal(all, "session.create", parsed)).details.feature, "nodes");
  assert.equal((await refusal(all, "session.create", { provider: "claude", provider_options: { node: { a: 1 } } })).details.feature, "nodes");
  assert.equal((await refusal(all, "settings.update", { changes: { "qchat.orchestrator.watch": "true" } })).details.feature, "orchestrator_chat");
  // A message type named after an object's own members is no feature.
  for (const type of ["constructor", "__proto__", "toString", "vault", "file.compile_latex.x"]) assert.equal(featureOfType(type), null, type);
});

test("the refusal is a valid protocol error", () => {
  for (const feature of ["vault", "openrouter", "orchestrator_chat"]) {
    const error = switchedOff(feature, "win32");
    assert.ok(Object.hasOwn(ksp.ERROR_CODES, error.code), error.code);
    assert.equal(switchedOff(feature, "linux"), null);
    assert.equal(switchedOff(feature, "darwin"), null);
  }
});

// ---- launches no request names: a schedule, a retry, a resume ----

/** A pipeline over a storage that must not be written: any command fails the test. */
function pipeline(platform, source = null) {
  const asked = [];
  const forbidden = async () => { throw new Error("nothing may be stored for a refused launch"); };
  return { asked, pipeline: new LaunchPipeline({
    platform,
    storage: { command: forbidden, apply: forbidden, query: async (name) => { asked.push(name); return name === "launch.resume_source" ? source : null; } },
    git: {}, mutex: {}, host: async () => { throw new Error("no host may be started"); }, newId: () => "id", provider: () => null, tokens: {}, installId: "t",
    runtimesDir: "/nowhere", baseEnv: { HOME: "/nowhere" }, nodeAliases: () => ["build-2"], trace: () => {},
  }) };
}
const body = (extra) => ({ command_id: "c-1", task_id: "t-1", agent_id: null, provider: "claude", provider_options: {}, cols: 80, rows: 24, ...extra });
const code = async (promise) => { try { await promise; return "resolved"; } catch (error) { return error.error?.details?.feature ?? error.message; } };

test("the launch pipeline itself refuses OpenRouter agents and nodes on Windows, for launches and resumes", async () => {
  const win = pipeline("win32");
  assert.equal(await code(win.pipeline.create(body({ provider: "openrouter" }), "kairosd")), "openrouter", "a schedule's launch");
  assert.equal(await code(win.pipeline.create(body({ provider_options: { node: "build-2" } }), "kairosd")), "nodes");
  assert.deepEqual(win.asked, [], "refused before the store was asked");
  const stored = (provider, provider_options) => ({ session: { id: "s-1", epoch: 1, runtime_id: "r-1" }, agent: { provider, provider_session_id: "p-1" }, source: { operation_id: "o-1", provider_options } });
  assert.equal(await code(pipeline("win32", stored("openrouter", {})).pipeline.resume({ command_id: "c-2", session_id: "s-1" }, "kairosd")), "openrouter");
  assert.equal(await code(pipeline("win32", stored("claude", { node: "build-2" })).pipeline.resume({ command_id: "c-2", session_id: "s-1" }, "kairosd")), "nodes");
  // Elsewhere the same launches go on; this fake store then stops them.
  for (const platform of ["darwin", "linux"]) {
    assert.doesNotMatch(await code(pipeline(platform, stored("openrouter", {})).pipeline.resume({ command_id: "c-2", session_id: "s-1" }, "kairosd")), /^(openrouter|nodes)$/);
    assert.equal(launchSwitchedOff({ provider: "openrouter", provider_options: { node: "build-2" } }, platform), null);
  }
});
