// KAI-104: launch labels (launchLabels, the argv the desktop and CLI build) and the agent.activity
// rules (activityText, setAgentActivity) over an in-memory DomainTx. The same rules over real
// storage and the KSP wire run in services/kairosd/test/agent-activity.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_ACTIVITY_MAX, DomainError, activityText, launchLabels, setAgentActivity } from "../dist/index.js";

const L = (cli, model = null, effort = null) => ({ cli, model, effort });

test("launchLabels reads the CLI, model, and effort from each adapter's provider_options", () => {
  const table = [
    // Desktop profilePlan (apps/desktop/src/renderer/launch-options.ts choiceFlags).
    ["codex", { argv: ["-m", "gpt-6.1-terra", "-c", 'model_reasoning_effort="high"'], start_args: ["fix it"] }, L("codex", "gpt-6.1-terra", "high")],
    ["codex", { argv: [] }, L("codex")],
    ["codex", { binary: "/opt/codex", argv: ["--model=gpt-6-luna", "--config", "model_reasoning_effort='low'"] }, L("codex", "gpt-6-luna", "low")],
    ["codex", { argv: ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c=model_reasoning_effort=xhigh"] }, L("codex", null, "xhigh")],
    // The last flag wins, as in the CLI; words after `--` and start_args are the prompt, never flags.
    ["codex", { argv: ["-m", "a", "-m", "b", "--", "-m", "c"], start_args: ["--model", "d"] }, L("codex", "b")],
    ["kimi", { argv: ["-m", "kimi-code/k3.1-pro"], effort: "max" }, L("kimi", "kimi-code/k3.1-pro", "max")],
    ["kimi", { argv: [] }, L("kimi")],
    ["generic", { argv: ["claude", "--model", "claude-opus-5-5", "--effort", "high"], start_args: ["--", "-x"] }, L("claude", "claude-opus-5-5", "high")],
    ["generic", { argv: ["/Users/me/.local/bin/claude", "--model=opus"] }, L("claude", "opus")],
    ["generic", { argv: ["claude"] }, L("claude")],
    // KAI-105: the Claude adapter takes the user's flags alone.
    ["claude", { argv: ["--model", "claude-opus-5-5", "--effort", "max"], start_args: ["--model", "x"] }, L("claude", "claude-opus-5-5", "max")],
    ["claude", { argv: [] }, L("claude")],
    // Shell profile and the older Claude default (a login shell running claude with -c).
    ["generic", { argv: ["/bin/zsh", "-l"] }, L("shell")],
    ["generic", { argv: ["/bin/bash"] }, L("shell")],
    ["generic", { argv: ["/bin/zsh", "-lc", "claude"] }, L("claude")],
    ["generic", { argv: ["/bin/zsh", "-l", "-c", "claude --model sonnet --effort low"] }, L("claude", "sonnet", "low")],
    ["generic", { argv: ["/bin/zsh", "-lc", "npm run dev"] }, L("npm")],
    ["generic", { argv: ["/usr/local/bin/aider", "--model", "x"] }, L("aider")],
    // Windows: the shell that Kairos starts there, and programs with their folder and ending (KWB-08).
    ["generic", { argv: ["powershell.exe", "-NoLogo"] }, L("shell")],
    ["generic", { argv: ["C:\\Windows\\System32\\cmd.exe", "/c", "dir"] }, L("shell")],
    ["generic", { argv: ["C:\\Program Files\\Git\\bin\\bash.exe", "-lc", "claude --model opus"] }, L("claude", "opus")],
    ["generic", { argv: ["C:\\Users\\me\\.local\\bin\\Claude.EXE", "--effort", "low"] }, L("claude", null, "low")],
    // Unusable shapes label nothing rather than refuse: the adapters own argv validation.
    ["generic", { argv: [] }, L(null)],
    ["generic", {}, L(null)],
    ["generic", null, L(null)],
    ["generic", { argv: ["claude", "--model", "x".repeat(81)] }, L("claude")],
    ["generic", { argv: ["claude", "--model", "two\nlines"] }, L("claude")],
    ["future", { argv: ["-m", "x"] }, L("future")],
  ];
  for (const [provider, options, expected] of table) {
    assert.deepEqual(launchLabels(provider, options), expected, `${provider} ${JSON.stringify(options)}`);
  }
});

test("activityText trims to one line of 1 to 60 code points, null clears, anything else refuses", () => {
  assert.equal(activityText("  creating pipeline filter…  "), "creating pipeline filter…");
  assert.equal(activityText(null), null);
  assert.equal(activityText("🙂".repeat(AGENT_ACTIVITY_MAX)), "🙂".repeat(60), "the limit counts code points");
  assert.equal(activityText(` ${"x".repeat(60)} `), "x".repeat(60), "padding is trimmed before the limit");
  for (const bad of ["", "   ", "x".repeat(61), "two\nlines", "tab\there", "line\u2028sep", 7, undefined, {}]) {
    assert.throws(() => activityText(bad), (e) => e instanceof DomainError && e.code === "E_INVALID_ARGUMENT" && e.details.field === "text", JSON.stringify(bad));
  }
});

const AGENT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194";
const TASK = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708193";

/** An in-memory DomainTx over one agent row: enough for setAgentActivity and agentView. */
function fakeTx(row) {
  const writes = [], events = [];
  let clock = Date.parse("2026-11-30T15:00:00.000Z");
  const tx = {
    commandMeta: { command_id: "c", command_type: "agent.activity", input_hash: "h", client_role: "cli" },
    now: () => clock,
    get: (sql, id) => (sql.startsWith("SELECT * FROM agents") && id === row.id ? { ...row } : undefined),
    all: () => [],
    run: (sql, ...args) => {
      writes.push([sql, args]);
      if (sql.startsWith("UPDATE agents SET activity")) Object.assign(row, { activity: args[0], activity_at: args[1] });
    },
    appendEvent: (type, aggregate, payload) => { events.push({ type, aggregate, payload }); return events.length; },
    expectRevision: () => assert.fail("agent.activity never checks a revision"),
    newId: () => assert.fail("agent.activity mints nothing"),
  };
  return { tx, writes, events, tick: (ms) => { clock += ms; } };
}
const row = () => ({ id: AGENT, task_id: TASK, provider: "generic", provider_session_id: null, title: "Filter", description: null, stage: "backlog",
  created_at: 0, updated_at: 0, revision: 4, cli: "claude", model: null, effort: null, activity: null, activity_at: null });

test("setAgentActivity writes the line without a revision bump, emits one agent.updated, and an unchanged value is a no-op", () => {
  const agent = row();
  const f = fakeTx(agent);
  const view = setAgentActivity(f.tx, { agent_id: AGENT, text: " creating pipeline filter… " });
  assert.deepEqual([view.activity, view.activity_at, view.revision, view.cli], ["creating pipeline filter…", "2026-11-30T15:00:00.000Z", 4, "claude"]);
  assert.equal(agent.revision, 4, "no revision bump");
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(f.writes[0][0], /revision|updated_at/, "the write touches only activity and activity_at");
  assert.deepEqual(f.events, [{ type: "agent.updated", aggregate: { type: "agent", id: AGENT },
    payload: { agent_id: AGENT, task_id: TASK, changed: { activity: "creating pipeline filter…" }, revision: 4, cause: "activity" } }]);

  f.tick(5_000);
  const same = setAgentActivity(f.tx, { agent_id: AGENT, text: "creating pipeline filter…" });
  assert.equal(same.activity_at, "2026-11-30T15:00:00.000Z", "a no-op keeps the first write's time");
  assert.equal(f.writes.length, 1, "no write");
  assert.equal(f.events.length, 1, "no event");

  const cleared = setAgentActivity(f.tx, { agent_id: AGENT, text: null });
  assert.deepEqual([cleared.activity, cleared.activity_at], [null, null]);
  assert.deepEqual(f.events.at(-1).payload.changed, { activity: null });
  setAgentActivity(f.tx, { agent_id: AGENT, text: null });
  assert.equal(f.events.length, 2, "clearing a cleared line is a no-op");
});

test("setAgentActivity refuses a bad body before any write", () => {
  const f = fakeTx(row());
  const refusal = (code) => (e) => e instanceof DomainError && e.code === code;
  assert.throws(() => setAgentActivity(f.tx, { agent_id: AGENT }), refusal("E_INVALID_ARGUMENT"), "text is required");
  assert.throws(() => setAgentActivity(f.tx, { agent_id: AGENT, text: "x".repeat(61) }), refusal("E_INVALID_ARGUMENT"));
  assert.throws(() => setAgentActivity(f.tx, { agent_id: "nope", text: "reading" }), refusal("E_INVALID_ARGUMENT"));
  assert.throws(() => setAgentActivity(f.tx, { agent_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708199", text: "reading" }), refusal("E_NOT_FOUND"));
  assert.throws(() => setAgentActivity(f.tx, []), refusal("E_INVALID_ARGUMENT"));
  assert.deepEqual([f.writes.length, f.events.length], [0, 0]);
});
