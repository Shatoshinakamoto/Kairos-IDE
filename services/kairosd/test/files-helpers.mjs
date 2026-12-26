// Shared fixtures for the Files group suites (KAI-091 lane 2, draft M17). Real storage on a
// private support directory, rows seeded with SQL so every root points at a temp directory.
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerFiles } from "../dist/files-api/register.js";
import { createFilesService, FILES_HANDLER_MODULE, storageRootResolver } from "../dist/files-api/index.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { removeFolder } from "../../../conformance/lib/system.mjs";

export const MACHINE = "files-machine";
export const registry = ksp.kspRegistry();
const human = { role: "desktop", readonly: false, binding: null };

/** Seeds a project with a repository, a task with key `key`, and an agent with a ready linked workspace. */
export async function filesFixture(t, { serviceOptions = {} } = {}) {
  const parent = join(homedir(), "Library", "Caches", "kairos");
  mkdirSync(parent, { recursive: true });
  const base = realpathSync(mkdtempSync(join(parent, "fa-")));
  const support = join(base, "support");
  mkdirSync(support, { mode: 0o700 });
  const store = await openIdentityStore({ supportDir: support, modules: [FILES_HANDLER_MODULE] });
  t.after(async () => {
    await store.close({ keep: true });
    removeFolder(base);
  });
  const ids = { project: uuidv7(), repository: uuidv7(), task: uuidv7(), agent: uuidv7(), workspace: uuidv7(), bare: uuidv7(), trashedAgent: uuidv7(), trashedWorkspace: uuidv7(), otherProject: uuidv7() };
  const key = "FILES-1";
  const repo = join(base, "repo");
  const worktree = join(base, "worktree");
  const trashed = join(base, "trashed");
  for (const dir of [repo, worktree, trashed, join(support, "tasks", key), join(support, "projects", ids.project)]) mkdirSync(dir, { recursive: true });
  const at = Date.now();
  await store.sql("INSERT INTO projects (id, name, created_at) VALUES (?, 'Files', ?), (?, 'Bare', ?)", ids.project, at, ids.otherProject, at);
  await store.sql("INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES (?, ?, ?, ?, ?)", ids.repository, MACHINE, join(repo, ".git"), repo, at);
  await store.sql("INSERT INTO project_repositories (project_id, repository_id) VALUES (?, ?)", ids.project, ids.repository);
  await store.sql("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, 'Files task', 'backlog', 'a0', ?, ?)", ids.task, ids.project, key, at, at);
  for (const agent of [ids.agent, ids.bare, ids.trashedAgent]) {
    await store.sql("INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES (?, ?, 'codex', ?, ?)", agent, ids.task, at, at);
  }
  await store.sql(
    "INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, state, created_at, updated_at) VALUES (?, ?, ?, 'linked', ?, ?, 'b1', 'ready', ?, ?), (?, ?, ?, 'linked', ?, ?, 'b2', 'trashed', ?, ?)",
    ids.workspace, ids.repository, ids.task, MACHINE, worktree, at, at, ids.trashedWorkspace, ids.repository, ids.task, MACHINE, trashed, at, at,
  );
  await store.sql("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?), (?, ?, ?)", ids.agent, ids.workspace, at, ids.trashedAgent, ids.trashedWorkspace, at);
  const traces = [];
  const service = createFilesService({
    resolver: storageRootResolver(store.storage, { support, machineId: MACHINE }),
    storage: store.storage,
    trace: (event, fields) => traces.push({ event, ...fields }),
    ...serviceOptions,
  });
  const handlers = new HandlerRegistry();
  registerFiles(handlers, async () => service);
  /** Calls a handler like the server does and checks the success body against files.schema.json. */
  const call = async (type, body, request = human) => {
    const problem = registry.validateBody(type, "request", body);
    if (problem !== null) throw new Error(`request fails the schema: ${JSON.stringify(problem)}`);
    const answer = await handlers.get(type).handler(request, body);
    const violation = registry.validateBody(type, "response", answer);
    if (violation !== null) throw new Error(`${type} response fails the schema: ${JSON.stringify(violation)} ${JSON.stringify(answer).slice(0, 400)}`);
    return answer;
  };
  const save = (root, path, text, expected, id = uuidv7()) => call("file.save", { command_id: id, root, path, text, expected_disk_revision: expected });
  const roots = {
    workspace: { kind: "workspace", agent_id: ids.agent },
    task: { kind: "task", task_id: ids.task },
    project: { kind: "project", project_id: ids.project },
    repository: { kind: "repository", project_id: ids.project },
  };
  return { base, support, store, ids, key, repo, worktree, roots, call, save, traces, handlers };
}

/** Matches a rejected handler call by KSP code. */
export const code = (expected, check = () => true) => (error) => {
  if (error?.error?.code !== expected) throw new Error(`expected ${expected}, got ${error?.error?.code ?? error}: ${error?.message}`);
  return check(error.error);
};
