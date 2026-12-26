// TEST ONLY. A storage handler module for the identity-spine suites (KAI-034, outline 1.3).
// The storage workers import it by file URL beside @kairos/domain's own module. It holds
// stand-ins for outline 1.7's journaled composites (session.create and session.resume, built
// from M8's createLaunchIntent and resumeSession with a stand-in for M9's workspace fragment),
// a raw SQL handler that lets tests aim writes at the database's own triggers, and reads that
// let tests compare whole tables without opening SQLite themselves.
import { join } from "node:path";
import { createLaunchIntent, resumeSession } from "@kairos/domain";

/** M9 stand-in: a ready linked worktree under the repository, assigned to the agent. */
export function standInAssignWorkspace(tx, { agent_id, task_id, repository_id }) {
  const repo = tx.get("SELECT * FROM repositories WHERE id = ?", repository_id);
  const workspaceId = tx.newId();
  const now = tx.now();
  tx.run(
    `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, state, created_at, updated_at)
     VALUES (?, ?, ?, 'linked', ?, ?, ?, 'ready', ?, ?)`,
    workspaceId,
    repository_id,
    task_id,
    repo.machine_id,
    join(repo.primary_path, ".worktrees", agent_id), // The program builds it with the system's own separator.
    `kairos/${agent_id}`,
    now,
    now,
  );
  tx.run("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)", agent_id, workspaceId, now);
  return workspaceId;
}

export const handlers = {
  "session.create": (tx, args) => createLaunchIntent(tx, args, { assignWorkspace: standInAssignWorkspace }),
  "session.resume": (tx, args) => resumeSession(tx, args),
  /** Runs one statement in a writer transaction, so a trigger's refusal is observed as storage reports it. */
  "test.sql": (tx, { sql, params = [] }) => tx.run(sql, ...params).changes,
  /** Mints IDs exactly as every handler does. */
  "test.mint": (tx, { n }) => Array.from({ length: n }, () => tx.newId()),
};

const userTables = (db) =>
  db.all("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map((r) => r.name);

export const queries = {
  /** Every user table's rows: before/after equality proves a refusal had no side effect. */
  "test.snapshot": (db) => Object.fromEntries(userTables(db).map((t) => [t, db.all(`SELECT * FROM ${t} ORDER BY rowid`)])),
  "test.all": (db, { sql, params = [] }) => db.all(sql, ...params),
  "test.foreign_keys": (db) =>
    userTables(db).flatMap((table) =>
      db.all("SELECT * FROM pragma_foreign_key_list(?)", table).map((fk) => ({ table, ...fk, parent_pk: db.all("SELECT name FROM pragma_table_info(?) WHERE pk > 0", fk.table).map((c) => c.name) })),
    ),
  "test.columns": (db) => userTables(db).flatMap((table) => db.all("SELECT name FROM pragma_table_info(?)", table).map((c) => `${table}.${c.name}`)),
};
