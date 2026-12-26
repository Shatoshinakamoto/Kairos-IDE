// Production bootstrap seam: compiled CLI processes talk to a real coordinator.
// Focused setupEndpoint tests cover the lower-level handler combinations.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { findProgram, IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { openReaderDatabase } from "../../../packages/storage/dist/open.js";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";
// KAI-187: migration 0023 puts the built-in All project in every database; counts of the rows a
// command wrote leave it out (settings_scope 'app').

const CLI = fileURLToPath(new URL("../../../apps/cli/dist/main.js", import.meta.url));

test("compiled daemon setup wiring creates durable CLI identities and replays receipts after coordinator restart", { timeout: 60_000 }, async (t) => {
  const children = [], clients = [];
  let reader;
  t.after(async () => {
    for (const client of clients) client.close();
    for (const { child, done } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await done;
    }
    reader?.close();
  });
  const support = tempSupport(t);
  const repo = join(dirname(support), "repository");
  mkdirSync(repo, { mode: 0o700 });
  writeFileSync(join(repo, "README.txt"), "Actual daemon setup fixture\n", { flag: "wx" });
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  for (const args of [["init", "-q", "-b", "main", repo], ["-C", repo, "add", "README.txt"],
    ["-C", repo, "-c", "user.name=Kairos Test", "-c", "user.email=fixture@localhost", "commit", "-q", "-m", "Setup fixture"]]) {
    const result = spawnSync(findProgram("git"), args, { env: gitEnv, encoding: "utf8", timeout: 10_000, maxBuffer: 262_144 });
    assert.ifError(result.error); assert.equal(result.status, 0, result.stderr);
  }
  let daemon = await startReady(t, support);
  const command = async (args, expected = 0) => {
    const child = spawn(process.execPath, [CLI, ...args, "--support", support], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", bytes = 0, captureError;
    const collect = (field, chunk) => {
      bytes += chunk.length;
      if (bytes > 262_144) { captureError = new Error("CLI output exceeds fixture capture bound"); child.kill("SIGKILL"); return; }
      if (field === "stdout") stdout += chunk.toString("utf8"); else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk) => collect("stdout", chunk)); child.stderr.on("data", (chunk) => collect("stderr", chunk));
    const done = new Promise((resolve) => {
      child.once("error", (error) => { captureError = error; });
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    children.push({ child, done });
    const result = await done;
    assert.ifError(captureError); assert.equal(result.signal, null); assert.equal(result.code, expected, stderr);
    return { stdout, stderr, json: () => JSON.parse(stdout) };
  };
  const mutation = async (args, type) => {
    const result = await command([...args, "--json"]); assert.equal(result.stderr, "");
    const value = result.json();
    assert.equal(value.status, "done"); assert.equal(value.journaled, true); assert.equal(value.response.ok, true);
    assert.deepEqual(value.receipt_problems, []); assert.equal(value.receipt.type, type); assert.equal(value.receipt.replayed, false);
    assert.equal(value.receipt.command_id, value.command_id); assert.equal(value.receipt.input_hash, value.input_hash);
    return value;
  };
  const project = await mutation(["project", "create", "--name", "Real coordinator project"], "project.create");
  const projectId = project.response.body.project_id;
  const linked = await mutation(["project", "add-repository", projectId, "--path", repo], "project.add_repository");
  const task = await mutation(["task", "create", "--project", projectId, "--title", "Real coordinator task", "--key", "REAL-1"], "task.create");
  const taskId = task.response.body.task_id;
  reader = openReaderDatabase({ supportDir: support });
  const effects = () => ({
    projects: reader.prepare("SELECT id,name FROM projects WHERE settings_scope IS NOT 'app' ORDER BY id").all(),
    repositories: reader.prepare("SELECT id,primary_path FROM repositories ORDER BY id").all(),
    links: reader.prepare("SELECT project_id,repository_id FROM project_repositories ORDER BY project_id,repository_id").all(),
    tasks: reader.prepare("SELECT id,project_id,key,title FROM tasks ORDER BY id").all(),
    receipts: reader.prepare("SELECT command_id,command_type,input_hash,client_role,committed_at,result_json FROM command_receipts ORDER BY command_id").all(),
  });
  const before = effects();
  assert.deepEqual(before.projects, [{ id: projectId, name: "Real coordinator project" }]);
  assert.deepEqual(before.repositories, [{ id: linked.response.body.repository_id, primary_path: realpathSync(repo) }]);
  assert.deepEqual(before.links, [{ project_id: projectId, repository_id: linked.response.body.repository_id }]);
  assert.deepEqual(before.tasks, [{ id: taskId, project_id: projectId, key: "REAL-1", title: "Real coordinator task" }]);
  assert.equal(before.receipts.length, 3);
  for (const value of [project, linked, task]) {
    const row = before.receipts.find((receipt) => receipt.command_id === value.command_id);
    assert.equal(row.command_type, value.receipt.type); assert.equal(row.input_hash, value.input_hash); assert.equal(row.client_role, "cli");
    assert.ok(row.committed_at); assert.ok(row.result_json);
    const journal = JSON.parse(readFileSync(join(support, "cli", "commands", `${value.command_id}.json`), "utf8"));
    assert.equal(journal.status, "done"); assert.equal(journal.response.body.receipt.command_id, value.command_id);
  }
  const connect = async (hello) => {
    const client = await ksp.KspClient.connect(socketPath(support), { strict: true }); clients.push(client);
    return { client, hello: await client.hello({ token: daemon.token, role: "cli", ...hello }) };
  };
  const readonly = await connect({ protocol: { major: 0, minor: 0 } });
  assert.equal(readonly.hello.ok, false); assert.equal(readonly.hello.error.code, "E_PROTOCOL_MAJOR");
  assert.equal((await readonly.client.request("project.create", { command_id: uuidv7(), name: "Denied readonly" })).error.code, "E_PROTOCOL_MAJOR");
  const wrongRole = await connect({ role: "hook" }); assert.equal(wrongRole.hello.error.code, "E_ROLE_FORBIDDEN");
  const active = await connect(); assert.equal(active.hello.ok, true);
  const desktop = await connect({ role: "desktop" }); assert.equal(desktop.hello.ok, true);
  const replay = await desktop.client.request("project.create", { command_id: project.command_id, name: "Real coordinator project" });
  assert.equal(replay.ok, true); assert.equal(replay.body.receipt.replayed, true); assert.equal(replay.body.project_id, projectId);
  assert.deepEqual(effects(), before, "replay/refusals preserve original CLI provenance and effect counts");
  for (const client of clients) { assert.deepEqual(client.violations, []); client.close(); }
  // Windows has no request to stop: the process ends at once, without an exit code. The rest proves that nothing was lost by that.
  daemon.child.kill("SIGTERM"); assert.equal((await daemon.exit).code, IS_WINDOWS ? null : 0, daemon.stderr());
  daemon = await startReady(t, support);
  const retried = (await command(["retry", project.command_id, "--json"])).json();
  assert.equal(retried.receipt.replayed, true); assert.equal(retried.response.body.project_id, projectId);
  const conflict = await command(["project", "create", "--name", "Changed", "--command-id", project.command_id], 3);
  assert.match(conflict.stderr, /E_IDEMPOTENCY_CONFLICT/); assert.equal(conflict.stdout, "");
  // KAI-187: the CLI lists the built-in All project first.
  assert.deepEqual((await command(["project", "list", "--all", "--json"])).json().projects, [{ project_id: "00000000-0000-7000-8000-000000000000", name: "All", task_prefix: "ALL" }, { project_id: projectId, name: "Real coordinator project" }]);
  assert.equal((await command(["task", "list", "--project", projectId, "--all", "--json"])).json().tasks[0].task_id, taskId);
  assert.deepEqual(effects(), before, "restart, retry and conflict cannot create duplicate storage effects");
  assert.equal(daemon.trace().some((entry) => entry.event === "host.start"), false, "setup never needs a native host");
});
