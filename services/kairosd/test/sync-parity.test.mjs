// KAI-193 L1, M21-C3: every kairos.db table has a sync class, and owned rows mirrored from another
// host never reach the tables that startup recovery, cleanup, schedule firing and PTY attach read.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { openReadOnlyDatabase } from "@kairos/storage";
import { MIRROR_TABLES, SYNC_TABLES, TABLE_CLASSES } from "../dist/sync/registry.js";
import { TestHost, linkPair, templateDb } from "./sync-helpers.mjs";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
/** Tables a later lane adds in its own migration; the parity check requires them once they exist. */
const PENDING_LANES = new Set([]);

test("M21-C3 parity: every table in a fully migrated kairos.db has a class, and every class names a real table", async () => {
  const { path } = await templateDb();
  const db = openReadOnlyDatabase(path);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
    const unclassified = tables.filter((t) => TABLE_CLASSES[t] === undefined);
    assert.deepEqual(unclassified, [], `tables with no sync class (add them to services/kairosd/src/sync/registry.ts): ${unclassified.join(", ")}`);
    const ghosts = Object.keys(TABLE_CLASSES).filter((t) => !tables.includes(t) && !PENDING_LANES.has(t));
    assert.deepEqual(ghosts, [], `classified tables that do not exist: ${ghosts.join(", ")}`);
    // Each owned table has its mirror, and the mirror carries host_id plus every synced field.
    for (const spec of SYNC_TABLES.filter((s) => s.class === "owned")) {
      const cols = db.prepare("SELECT name FROM pragma_table_info(?)").all(spec.mirrorTable).map((c) => c.name);
      assert.ok(cols.includes("host_id") && cols.includes("id"), `${spec.mirrorTable} has host_id and id`);
      for (const f of spec.fields) assert.ok(cols.includes(f), `${spec.mirrorTable} lacks ${f}`);
      assert.equal(TABLE_CLASSES[spec.mirrorTable], "local");
    }
    // Shared and owned specs only name columns that exist.
    for (const spec of SYNC_TABLES) {
      const cols = db.prepare("SELECT name FROM pragma_table_info(?)").all(spec.table).map((c) => c.name);
      for (const f of [...spec.primaryKey, ...spec.fields]) assert.ok(cols.includes(f), `${spec.table}.${f}`);
    }
  } finally {
    db.close();
  }
});

function sources(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
}

test("M21-C3: recovery, cleanup, schedule firing and PTY attach code never names a peer_* mirror", () => {
  // Everything in kairosd except the sync engine (which writes mirrors) and L5's list unions.
  const allowed = [join(SRC, "sync") + "/", join(SRC, "peer-agents") + "/"];
  const offenders = [];
  const pattern = new RegExp(`\\b(${MIRROR_TABLES.join("|")})\\b`);
  for (const file of sources(SRC)) {
    if (allowed.some((prefix) => file.startsWith(prefix))) continue;
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (pattern.test(line)) offenders.push(`${file.slice(SRC.length)}:${i + 1}`);
    });
  }
  // L5 adds list unions (task/session/agent/attention lists) outside these folders; those files
  // must not be recovery, cleanup, schedule or attach code.
  const forbidden = offenders.filter((o) => /^(launch|cleanup|schedule|daemon\.ts|host-link\.ts|lease\.ts|state\.ts|main\.ts)/.test(o));
  assert.deepEqual(forbidden, [], `recovery-side code reads a mirror: ${forbidden.join(", ")}`);
});

test("M21-C3 recovery: host B ignores host A's mirrored running session in every recovery and cleanup read", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  const fixtures = await import("./fixtures/identity-handlers.mjs");
  const launch = await import("../dist/launch/module.js");
  const cleanup = await import("../dist/cleanup/module.js");
  const schedule = await import("../dist/schedule/store.js");
  a.writer.register({ handlers: { "session.create": fixtures.handlers["session.create"] } });
  try {
    const project = a.createProject("Kairos");
    const repo = a.command("project.add_repository", {
      project_id: project.project_id,
      repository: { machine_id: "machine-a", common_dir: "/repos/k/.git", primary_path: "/repos/k" },
    });
    const task = a.createTask(project.project_id, "Running on A");
    const session = a.command("session.create", { task_id: task.task_id, agent_id: null, provider: "codex", title: "Agent on A" });
    assert.ok(session.session_id && repo.repository_id);
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(project.project_id);
    // B holds A's rows only in mirrors.
    const peerSession = b.db.prepare("SELECT * FROM peer_sessions WHERE id = ?").get(session.session_id);
    assert.equal(peerSession?.host_id, a.hostId, "A's session mirrored on B with A's host_id");
    assert.ok(b.db.prepare("SELECT 1 FROM peer_agents WHERE id = ?").get(session.agent_id), "agent mirrored");
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM sessions").get().n, 0, "no local session on B");
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM agents").get().n, 0, "no local agent on B");
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM workspaces").get().n, 0, "no local workspace on B");
    const q = { get: (sql, ...p) => b.db.prepare(sql).get(...p), all: (sql, ...p) => b.db.prepare(sql).all(...p) };
    // Startup recovery and PTY attach read sessions.durable and launch.open; cleanup and schedules read their own.
    assert.deepEqual(launch.queries["sessions.durable"](q), []);
    assert.deepEqual(launch.queries["launch.open"](q), { launches: [], provisions: [] });
    assert.deepEqual(launch.queries["workspaces.linked"](q), []);
    assert.equal(launch.queries["launch.session_exists"](q, { session_id: session.session_id }), false);
    assert.deepEqual(cleanup.queries["cleanup.open"](q), cleanup.queries["cleanup.open"]({ get: () => undefined, all: () => [] }));
    assert.deepEqual(cleanup.queries["purge.candidates"](q), []);
    assert.equal(schedule.queries["schedule.next_due"](q).fire_at, null);
    // A task resolved on A reaches B, whose cleanup reaction runs for B's own worktrees only.
    a.updateTask(task.task_id, { status: "resolved" });
    await a.engine.syncNow();
    await b.engine.syncNow();
    assert.equal(b.task(task.task_id).status, "resolved");
    assert.deepEqual(b.closed, [task.task_id], "B's cleanup reaction fired once for the task");
    assert.deepEqual(cleanup.queries["purge.candidates"](q), []);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("M21 5.1 (R1 N1-N5): no source writes a captured table with a conflict clause, and nothing turns recursive_triggers on", async () => {
  // REPLACE removes rows without a logged delete (N3) and bypasses the tasks identity guards (N5);
  // OR IGNORE and friends override the triggers' own clauses (N1, N2). UPSERT (ON CONFLICT DO) is
  // allowed: packages/storage/test/sync-capture.test.mjs shows it logs correctly.
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  // Every captured table: the registry plus L2's and L3's registered specs.
  const { PEER_SYNC_TABLES } = await import("../dist/remote/peer/sync-tables.js");
  const { SYNC_FILES_TABLES } = await import("../dist/sync/files/service.js");
  const tables = [...new Set([...SYNC_TABLES, ...PEER_SYNC_TABLES, ...SYNC_FILES_TABLES].map((s) => s.table))];
  assert.ok(tables.includes("peer_hosts") && tables.includes("sync_files"), "L2's and L3's tables are in the scan");
  const captured = tables.join("|");
  const target = `(?:main\\.)?(?:${captured})\\b`;
  const clause = new RegExp(`(?:REPLACE\\s+INTO|INSERT\\s+OR\\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK)\\s+INTO|UPDATE\\s+OR\\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK))\\s+${target}`, "i");
  const recursive = /recursive_triggers\s*=\s*(?:on|1|true|yes)/i;
  // R1 (C): a schema-level ON CONFLICT REPLACE (a column or table constraint) acts like REPLACE on
  // every insert, so no migration may declare one. Comments are not code; migrations before 0024
  // run before capture exists, so only their schema is checked.
  const schemaReplace = /\bON\s+CONFLICT\s+REPLACE\b/i;
  const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/--.*$/gm, "");
  const preCapture = (path) => /migrations\/kairos\/(\d{4})-/.test(path) && Number(/migrations\/kairos\/(\d{4})-/.exec(path)[1]) < 24;
  let current = "";
  const pattern = {
    test: (text) => {
      const c = code(text);
      if (schemaReplace.test(c)) return true;
      if (preCapture(current)) return false;
      return clause.test(c) || recursive.test(c);
    },
  };
  const hits = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === "test") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|mjs|sql)$/.test(name) && ((current = path.replaceAll("\\", "/")), pattern.test(readFileSync(path, "utf8")))) hits.push(path.slice(root.length));
    }
  };
  for (const top of ["services", "packages", "apps", "migrations"]) walk(join(root, top));
  assert.deepEqual(hits, [], `use INSERT ... ON CONFLICT DO instead, and keep recursive_triggers off: ${hits.join(", ")}`);
  // The writer's connection (the same open path as the storage worker) keeps recursive_triggers off (N4).
  const host = await TestHost.create({ label: "MacBook" });
  try {
    assert.equal(host.db.pragma("recursive_triggers", { simple: true }), 0);
  } finally {
    await host.close();
  }
});

test("owned mirrors carry revision: a rename on the owner at the mirror's revision passes, a stale one gets E_REVISION_CONFLICT", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  const fixtures = await import("./fixtures/identity-handlers.mjs");
  a.writer.register({ handlers: { "session.create": fixtures.handlers["session.create"] } });
  try {
    const project = a.createProject("Kairos");
    a.command("project.add_repository", { project_id: project.project_id, repository: { machine_id: "machine-a", common_dir: "/repos/k/.git", primary_path: "/repos/k" } });
    const task = a.createTask(project.project_id, "Agent on A");
    const { agent_id: agentId } = a.command("session.create", { task_id: task.task_id, agent_id: null, provider: "codex", title: "First name" });
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(project.project_id);
    const mirrored = () => b.db.prepare("SELECT revision, title FROM peer_agents WHERE id = ?").get(agentId);
    const owner = () => a.db.prepare("SELECT revision, title FROM agents WHERE id = ?").get(agentId);
    assert.equal(mirrored().revision, owner().revision, "the mirror reads the owner's revision");
    // B's client renames A's agent at the revision it sees (L5 forwards owner.agent_update to A).
    const seen = mirrored().revision;
    a.command("agent.update", { agent_id: agentId, title: "Renamed from B" }, { expected_revision: seen });
    await link.connect();
    assert.deepEqual(mirrored(), owner(), "the rename and its new revision reach B's mirror");
    assert.equal(mirrored().title, "Renamed from B");
    // A second rename with the stale revision is refused on the owner: the writer's S_REVISION, which
    // kairosd answers as E_REVISION_CONFLICT on the wire (ksp/setup.ts).
    assert.throws(() => a.command("agent.update", { agent_id: agentId, title: "Stale" }, { expected_revision: seen }), (error) => {
      assert.equal(error.code, "S_REVISION");
      return true;
    });
    assert.equal(owner().title, "Renamed from B");
  } finally {
    a.close();
    b.close();
  }
});
