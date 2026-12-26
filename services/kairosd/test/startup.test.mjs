// M1 section 5.1 startup order (M1-C10), the recovering state, record
// reconciliation without a host (section 7 rows 6, 10, 11, 14), and the
// corrupt-record fault (section 9).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { client, socketPath, startKairosd, startReady, tempSupport } from "./helpers.mjs";

test("M1-C10: every traced start follows section 5.1 steps 1 to 10 in order", async (t) => {
  const support = tempSupport(t);
  for (let run = 0; run < 3; run += 1) {
    const proc = await startReady(t, support);
    const steps = proc.trace().filter((e) => e.event === "startup.step").map((e) => e.step);
    assert.deepEqual(steps, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    proc.child.kill("SIGTERM");
    assert.equal((await proc.exit).code, IS_WINDOWS ? null : 0); // Windows has no SIGTERM: it ends the process at once, with no exit code of its own.
  }
});

test("M1 section 5.1: while recovering, hello and reads work and mutations get E_NOT_READY", async (t) => {
  const support = tempSupport(t);
  const proc = startKairosd(t, support, ["--test-hold-recovering-ms", "2500"]);
  let c;
  for (;;) {
    try {
      c = await client.connect(socketPath(support));
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  // event.push: M4 section 5.3 sends daemon.state only to a connection that accepted it (KAI-033).
  const hello = await c.request("hello", client.helloBody(client.readToken(support), { capabilities: ["event.push", "terminal.stream"] }));
  assert.equal(hello.body.daemon_state, "recovering");
  assert.equal(hello.body.host_link, "absent");
  // M1 section 8 KspLimits plus M4 section 5.1's three client-bound limits (KAI-021 scope addition to KAI-033).
  assert.deepEqual(hello.body.limits, {
    max_control_body: 262144,
    max_binary_body: 262180,
    client_window: 2097152,
    max_requests_in_flight: 32,
    max_list_limit: 500,
    max_subscriptions: 64,
    max_input_payload: 65536,
  });
  assert.equal((await c.request("session.list")).ok, true);
  assert.equal((await c.request("session.create", {})).error.code, "E_NOT_READY");
  // KAI-240: its sessions are not loaded yet, so it must not call one unknown: a view gives up on that.
  const attach = () => c.request("session.attach", { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", runtime_epoch: 1, after_seq: null, view_id: "v" });
  const early = await attach();
  assert.deepEqual([early.error.code, early.error.retryable], ["E_NOT_READY", true]);
  // Until recovering ends, however long this computer takes for it: a slow one was still at it after 3 seconds.
  let late = early;
  for (const end = performance.now() + 30_000; late.error.code === "E_NOT_READY" && performance.now() < end; late = await attach()) await new Promise((r) => setTimeout(r, 100));
  assert.equal(late.error.code, "E_SESSION_UNKNOWN", "known to be unknown once they are");
  assert.ok(c.events.some((e) => e.type === "daemon.state" && e.body.state === "ready" && Number.isInteger(e.body.daemon_epoch)));
  // A valid body, so the only thing missing is the host (no KAIROS_PTY_BIN here).
  const create = { command_id: "c-1", argv: ["/bin/cat"], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: "t", agent_id: "a", resume_argv: null };
  assert.equal((await c.request("session.create", {})).error.code, "E_SCHEMA", "a malformed create is refused before any host work");
  const res = await c.request("session.create", create);
  assert.equal(res.error.code, "E_HOST_LOST", "no host exists in the skeleton, and it says so");
  assert.equal(res.error.retryable, true);
  c.close();
  proc.child.kill("SIGTERM");
  await proc.exit;
});

const record = (overrides) => ({
  session_id: "00000000-0000-4000-8000-000000000001",
  runtime_epoch: 1,
  state: "running",
  argv: ["/bin/sh"],
  cwd: "/",
  cols: 80,
  rows: 24,
  env_names: ["PATH"],
  task_id: "KAI-010",
  agent_id: "agent-1",
  resume_argv: ["/bin/sh"],
  receipts: {},
  intent: null,
  remediation: null,
  ...overrides,
});

test("M1 section 7 without a host: live records become orphaned, unfinished intents fail, ended records stay", async (t) => {
  const support = tempSupport(t);
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 });
  const file = {
    version: 1,
    sessions: [
      record({ session_id: "00000000-0000-4000-8000-000000000001", state: "running" }),
      record({ session_id: "00000000-0000-4000-8000-000000000002", state: "terminating" }),
      record({ session_id: "00000000-0000-4000-8000-000000000003", state: "exited" }),
      record({ session_id: "00000000-0000-4000-8000-000000000004", state: "starting", intent: { kind: "create", command_id: "c1", runtime_epoch: 1 } }),
    ],
  };
  writeFileSync(join(support, "run", "spike-sessions.json"), JSON.stringify(file), { mode: 0o600 });
  const { token } = await startReady(t, support);
  const { client: c } = await client.waitForReady(socketPath(support), token);
  const list = await c.request("session.list");
  const states = Object.fromEntries(list.body.sessions.map((s) => [s.session_id.slice(-1), s.state]));
  assert.deepEqual(states, { 1: "orphaned", 2: "orphaned", 3: "exited", 4: "failed" });
  assert.match(list.body.sessions[0].remediation, /explicit resume/);
  const saved = JSON.parse(readFileSync(join(support, "run", "spike-sessions.json"), "utf8"));
  assert.equal(saved.sessions[0].state, "orphaned", "reconciliation is durable");
  assert.equal(saved.sessions[3].intent, null);
  c.close();
});

test("M1 section 9: corrupt session records exit 22 and the file is preserved byte for byte", async (t) => {
  const support = tempSupport(t);
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 });
  const path = join(support, "run", "spike-sessions.json");
  for (const bytes of ['{"version":1,"sessions":[', '{"version":1,"sessions":[{"session_id":5}]}']) {
    writeFileSync(path, bytes, { mode: 0o600 });
    const proc = startKairosd(t, support);
    assert.equal((await proc.exit).code, 22, proc.stderr());
    assert.equal(readFileSync(path, "utf8"), bytes);
  }
});
