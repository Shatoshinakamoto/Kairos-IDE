// The KSP Identity group against a running kairosd (KAI-033, outline 1.1):
// SC2's schema-validated round trip of hello, project.list, task.get, and
// agent.get; M4-C11's stable-identity half (reads equal across a restart);
// and M4 section 5.2's hook-token hello. Projects, tasks, and agents come from
// M5 storage (KAI-034's identity spine, outline 1.3), seeded through the
// storage workers before kairosd starts. Runtime tokens stay on the TEST-ONLY
// seed (decision D1) until outline 1.7.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { APP_PROJECT_ID } from "@kairos/domain";
import { ksp } from "@kairos/ksp";
import { socketPath, startKairosd, startReady, tempSupport } from "./helpers.mjs";
import { kspAgent, kspTask, seedIdentityStore } from "./identity-store.mjs";

// Every test starts kairosd once or twice, and Windows needs several times longer for that. None of them is about the start's time.
const opts = { timeout: process.platform === "win32" ? 180_000 : 60_000 };
const SEED = fileURLToPath(new URL("./fixtures/identity-seed.json", import.meta.url));
const tokens = JSON.parse(readFileSync(SEED, "utf8"));

async function seeded(t) {
  const support = tempSupport(t);
  const copy = join(dirname(support), "identity-seed.json");
  copyFileSync(SEED, copy);
  const seed = await seedIdentityStore(support);
  return { support, seed, seedPath: copy, args: ["--test-identity-seed", copy] };
}

async function open(support, token, { role = "cli", capabilities = [] } = {}) {
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  const hello = await c.hello({ token, role, capabilities });
  return { c, hello };
}

async function readAll(c, seed) {
  const projects = [];
  let cursor = null;
  for (let pages = 0; pages < 10; pages += 1) {
    const res = await c.request("project.list", { cursor, limit: 2 });
    assert.equal(res.ok, true, JSON.stringify(res.error));
    projects.push(...res.body.projects);
    cursor = res.body.next_cursor;
    if (cursor === null) break;
  }
  const tasks = [];
  for (const task of seed.tasks) tasks.push((await c.request("task.get", { task_id: task.task_id })).body.task);
  const agents = [];
  for (const agent of seed.agents) agents.push((await c.request("agent.get", { agent_id: agent.agent_id })).body.agent);
  return { projects, tasks, agents };
}

test("SC2: hello, project.list, task.get, and agent.get round-trip schema-validated against a running kairosd", opts, async (t) => {
  const { support, seed, args } = await seeded(t);
  const { token } = await startReady(t, support, args);
  const { c, hello } = await open(support, token);
  assert.equal(hello.ok, true);
  const { projects, tasks, agents } = await readAll(c, seed);
  assert.equal(seed.projects.length, 3);
  // These pre-wizard projects have a null storage prefix. The compatibility
  // wire shape deliberately omits that optional field rather than sending null.
  const expectedProjects = seed.projects.map(({ project_id, name, task_prefix }) => {
    assert.equal(task_prefix, null, "the fixture seeds pre-wizard projects");
    return { project_id, name };
  });
  // KAI-187: the built-in All project leads the list (its fixed ID sorts first) and keeps its ALL prefix.
  const all = seed.builtIn.map(({ project_id, name, task_prefix }) => ({ project_id, name, task_prefix }));
  assert.equal(all.length, 1);
  assert.deepEqual(projects, [...all, ...expectedProjects.sort((a, b) => (a.project_id < b.project_id ? -1 : 1))], "All, then three projects over two pages, ascending ID order");
  assert.deepEqual(tasks.map(kspTask), seed.tasks.map(kspTask), "every compatibility-core task field equals what M5 holds");
  assert.deepEqual(
    agents.map((agent) => kspAgent(agent, agent.runtime)),
    seed.agents.map((a) => kspAgent(a, null)),
    "no agent has a live runtime, so runtime is null; provider_session_id is the provider's own",
  );
  for (const agent of agents) {
    assert.equal(agent.status.state, "created");
    assert.equal(agent.status.source, "process");
    assert.equal(agent.status_runtime.runtime_epoch, 1);
    assert.ok(agent.status_runtime.session_id && agent.status_runtime.runtime_id);
    assert.notEqual(agent.status_runtime.session_id, agent.provider_session_id);
    assert.equal(agent.status.completion, null);
    assert.equal(agent.latest_completion, null);
    assert.deepEqual(agent.attention, []);
  }
  for (const task of tasks) {
    assert.deepEqual(task.attention, []);
    assert.deepEqual(task.agents, agents.filter((agent) => agent.task_id === task.task_id), "task snapshots expose the same resolved agent status and generation key");
  }
  assert.ok(agents.every((a) => a.provider_session_id?.startsWith("provider-conversation-")), "the bound provider conversation, read from M5");
  const unknown = "0193a6f0-7c1e-7999-9b3c-4d5e6f708199";
  assert.equal((await c.request("task.get", { task_id: unknown })).error.code, "E_NOT_FOUND");
  assert.equal((await c.request("agent.get", { agent_id: unknown })).error.code, "E_NOT_FOUND");
  const forged = await c.request("project.list", { cursor: "bm90LWEtY3Vyc29y", limit: 2 });
  assert.equal(forged.error.code, "E_INVALID_ARGUMENT", "a cursor kairosd never issued");
  // One page that holds every project exactly: the seeded three plus the built-in All (KAI-187).
  const one = await c.request("project.list", { cursor: null, limit: 3 + 1 });
  assert.equal(one.body.next_cursor, null, "the last page ends with next_cursor null");
  assert.deepEqual(c.violations, [], "every response passed its schema at the client");
});

test("M4-C11 (stable-identity half): IDs read before and after a kairosd restart are equal in 100% of reads", opts, async (t) => {
  const { support, seed, args } = await seeded(t);
  const first = await startReady(t, support, args);
  const before = await (async () => {
    const { c } = await open(support, first.token);
    let all = await readAll(c, seed);
    // Beside its start kairosd gives agents without a role the default one (migration 0030). Read when that is done:
    // it belongs to the first start, and the comparison is about the second.
    while ([...all.agents, ...all.tasks.flatMap((task) => task.agents)].some((agent) => agent.role === null)) all = await readAll(c, seed);
    c.close();
    return all;
  })();
  first.child.kill("SIGTERM");
  await first.exit;
  const second = await startReady(t, support, args);
  const { c, hello } = await open(support, second.token);
  const after = await readAll(c, seed);
  assert.deepEqual(after, before);
  assert.deepEqual(after.tasks.map(kspTask), seed.tasks.map(kspTask), "every core field still equals what M5 wrote before kairosd first started");
  assert.equal(before.projects.length, 3 + 1, "the seeded three and the built-in All (KAI-187)");
  assert.equal(before.tasks.length, 10);
  assert.equal(before.agents.length, 10);
  assert.ok(hello.body.daemon_epoch >= 2, "a new daemon epoch, same identity");
  for (const agent of after.agents) {
    assert.notEqual(agent.provider_session_id, agent.runtime?.session_id, "provider identity never stands in for process identity");
  }
  assert.deepEqual(c.violations, []);
});

test("M4 section 5.2: hook and report tokens reach active with role hook; report tokens read identity, hook tokens get E_RUNTIME_TOKEN", opts, async (t) => {
  const { support, seed, args } = await seeded(t);
  const proc = await startReady(t, support, args);
  for (const kind of ["hook", "report"]) {
    const { c, hello } = await open(support, `fixture-${kind}-token-0`, { role: "hook" });
    assert.equal(hello.ok, true, kind);
    const res = await c.request("task.get", { task_id: seed.tasks[0].task_id });
    if (kind === "report") assert.equal(res.ok, true, "a report token allows identity reads");
    else {
      assert.equal(res.error?.code, "E_RUNTIME_TOKEN", "a hook token allows agent.report observation and nothing else");
      assert.equal(res.error.retryable, false);
      assert.equal(res.error.details, undefined, "no detail says which check failed");
      assert.equal((await c.request("agent.get", { agent_id: seed.agents[0].agent_id })).error?.code, "E_RUNTIME_TOKEN", "the connection stayed open");
    }
    // The Sessions group is not in the hook column (M4 section 5.2).
    assert.equal((await c.request("session.list", {})).error?.code, "E_ROLE_FORBIDDEN");
    c.close();
  }
  const log = readFileSync(join(support, "logs", "kairosd.log"), "utf8");
  for (const kind of ["hook", "report"]) assert.equal(log.includes(`fixture-${kind}-token-0`), false, "no token appears in the log");
  assert.ok(proc.trace().some((l) => l.event === "ksp.auth.runtime_token_refused" && l.check === "token kind"));
});

test("M4 section 5.1: a runtime token with role cli, and ksp.token with role hook, get E_ROLE_FORBIDDEN and close; an ended runtime's token gets E_AUTH", opts, async (t) => {
  const { support, args } = await seeded(t);
  const { token } = await startReady(t, support, args);
  for (const [body, code] of [
    [{ token: "fixture-report-token-0", role: "cli" }, "E_ROLE_FORBIDDEN"],
    [{ token: "fixture-hook-token-1", role: "desktop" }, "E_ROLE_FORBIDDEN"],
    [{ token, role: "hook" }, "E_ROLE_FORBIDDEN"],
    [{ token: "fixture-report-token-2-revoked", role: "hook" }, "E_AUTH"],
    [{ token: "fixture-report-token-9", role: "hook" }, "E_AUTH"],
  ]) {
    const { c, hello } = await open(support, body.token, { role: body.role });
    assert.equal(hello.error?.code, code, JSON.stringify(body.role));
    await c.closed;
  }
});

test("M4 section 5.2: revoking a runtime's tokens after hello refuses every later request with E_RUNTIME_TOKEN; the connection stays", opts, async (t) => {
  const { support, seed, args, seedPath } = await seeded(t);
  await startReady(t, support, args);
  const { c } = await open(support, "fixture-report-token-1", { role: "hook" });
  assert.equal((await c.request("task.get", { task_id: seed.tasks[1].task_id })).ok, true);
  const revoked = JSON.parse(readFileSync(seedPath, "utf8"));
  const bound = tokens.runtime_tokens.find((r) => r.sha256 === createHash("sha256").update("fixture-report-token-1").digest("hex"));
  for (const row of revoked.runtime_tokens) if (row.agent_id === bound.agent_id) row.revoked = true;
  writeFileSync(seedPath, `${JSON.stringify(revoked, null, 2)}\n`);
  const res = await c.request("task.get", { task_id: seed.tasks[1].task_id });
  assert.equal(res.error?.code, "E_RUNTIME_TOKEN");
  assert.equal((await c.request("project.list", { cursor: null, limit: 1 })).error?.code, "E_RUNTIME_TOKEN", "still open, still refused");
  const again = await open(support, "fixture-report-token-1", { role: "hook" });
  assert.equal(again.hello.error?.code, "E_AUTH", "a new hello with a revoked token is E_AUTH");
});

test("M4 section 6.2: with an empty M5 store, project.list holds only the built-in All and gets are E_NOT_FOUND", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const { c } = await open(support, token);
  // KAI-187: migration 0023 creates All on every install, so a store with nothing written lists it alone.
  assert.deepEqual((await c.request("project.list", { cursor: null, limit: 10 })).body, { projects: [{ project_id: APP_PROJECT_ID, name: "All", task_prefix: "ALL" }], next_cursor: null });
  assert.equal((await c.request("task.get", { task_id: "0193a6f0-7c1e-7201-9b3c-4d5e6f708101" })).error.code, "E_NOT_FOUND");
  assert.equal((await c.request("agent.get", { agent_id: "0193a6f0-7c1e-7301-9b3c-4d5e6f708101" })).error.code, "E_NOT_FOUND");
  assert.deepEqual(c.violations, []);
});

test("M1 section 5.1 step 4: a kairos.db M5 refuses to open exits 22, preserves the file byte for byte, and frees the lock", opts, async (t) => {
  const support = tempSupport(t);
  const db = join(support, "data", "kairos.db");
  mkdirSync(dirname(db), { recursive: true, mode: 0o700 });
  const bytes = "not a SQLite database, and kairosd must not touch it\n".repeat(200);
  writeFileSync(db, bytes, { mode: 0o600 });
  const proc = startKairosd(t, support);
  assert.equal((await proc.exit).code, 22, proc.stderr());
  assert.equal(readFileSync(db, "utf8"), bytes);
  const failed = proc.trace().find((l) => l.event === "startup.failed");
  assert.match(failed.message, /^storage did not open \(S_[A-Z_]+\)/, "M5's own refusal code is named");
  assert.equal(proc.trace().some((l) => l.event === "startup.step" && l.step === 4), false, "step 4 never reports ok");
  // The lock was released: a second kairosd with a healthy store reaches ready.
  rmSync(join(support, "data"), { recursive: true });
  const again = await startReady(t, support);
  assert.ok(again.token);
});
