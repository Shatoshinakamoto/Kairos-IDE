// Shared fixtures for the identity-spine suites (KAI-034, outline 1.3; M8-C1 to C6). Each suite
// opens the real storage workers on a private support directory, with the shipped migrations,
// @kairos/domain's handler module, and the test module beside it. Nothing here opens SQLite.
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { openStorage } from "@kairos/storage";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { removeFolder } from "../../../conformance/lib/system.mjs";

export const TEST_MODULE = new URL("./fixtures/identity-handlers.mjs", import.meta.url).href;
export const MACHINE = "machine-test";

export function meta(command_type, input = {}, extra = {}) {
  return {
    command_id: randomUUID(),
    command_type,
    input_hash: createHash("sha256").update(JSON.stringify(input) ?? "").digest("hex"),
    client_role: "test",
    ...extra,
  };
}

/**
 * Opens storage for one suite; `close` removes everything it made. With no `migrationsDir`, the
 * schema is the shipped migrations plus this change's pending ones (migrations-pending.mjs).
 */
export async function openIdentityStore({ migrationsDir, modules = [], supportDir } = {}) {
  const dir = supportDir ?? mkdtempSync(join(tmpdir(), "kairos-identity-"));
  const schema = migrationsDir === undefined ? migrationsWithPending() : null;
  const options = {
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE, ...modules],
    migrationsDir: migrationsDir ?? schema.dir,
  };
  let storage;
  try {
    storage = await openStorage(options);
  } finally {
    schema?.cleanup();
  }
  const store = {
    storage,
    dir,
    async run(name, args, extra = {}) {
      return (await storage.command(name, args, meta(name, args, extra))).result;
    },
    async apply(name, args) {
      return (await storage.apply(name, args)).result;
    },
    query: (name, params = {}) => storage.query(name, params),
    snapshot: () => storage.query("test.snapshot"),
    all: (sql, ...params) => storage.query("test.all", { sql, params }),
    sql: (sql, ...params) => storage.apply("test.sql", { sql, params }),
    /** `keep: true` leaves the support directory, so a reopen with `supportDir` is a coordinator restart. */
    async close({ keep = false } = {}) {
      await storage.close();
      if (!keep) removeFolder(dir);
    },
  };
  return store;
}

/** A project with one registered repository and `tasks` tasks. */
export async function seed(store, { tasks = 1, name = "Project" } = {}) {
  const project = await store.run("project.create", { name });
  const repo = await store.run("project.add_repository", {
    project_id: project.project_id,
    repository: { machine_id: MACHINE, common_dir: `/repos/${project.project_id}/.git`, primary_path: `/repos/${project.project_id}` },
  });
  const list = [];
  for (let i = 0; i < tasks; i += 1) list.push(await store.run("task.create", { project_id: project.project_id, title: `Task ${i + 1}` }));
  return { project, repository_id: repo.repository_id, tasks: list, task: list[0] };
}

export const code = (expected) => (error) => {
  if (error.code !== expected) throw new Error(`expected ${expected}, got ${error.code}: ${error.message}`);
  return true;
};

export const trigger = (store, session, t, extra = {}) =>
  store.apply("session.apply_trigger", { session_id: session.session_id, runtime_epoch: session.runtime_epoch, trigger: t, ...extra });

/** Rows 2 and 4: a fresh generation to `running`. */
export async function toRunning(store, session, pid = 4242) {
  await trigger(store, session, { kind: "spawn_sent" }, { pid });
  return trigger(store, session, { kind: "host_running" }, { pid });
}

