// KAI-156 lane F: `project.update` (a project's task prefix after creation) and `task.resolve`
// over the real setup handlers and real storage workers: the prefix rule and conflicts, numbering
// that continues across prefixes, --rekey with old keys kept as aliases, alias resolution through
// task.resolve, placement, canvas and remote scope, the task folder move plus link, the event
// stream the desktop and phone re-read from, and idempotent retries.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, unlinkSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { storageIdentity } from "../dist/identity/index.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { leadsTo, linkTaskFolder, moveRekeyedFolders } from "../dist/project-setup/rekey-folders.js";
import { CANVAS_HANDLER_MODULE, CANVAS_TASK_QUERY } from "../dist/canvas/store.js";
import { REMOTE_STORE_MODULE } from "../dist/remote/store.js";
import { SCHEDULE_HANDLER_MODULE } from "../dist/schedule/store.js";
import { findProgram, IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { openIdentityStore } from "./identity-helpers.mjs";
import { setupEndpoint } from "./setup-helpers.mjs";

const human = { role: "cli", readonly: false, binding: null };
const registry = ksp.kspRegistry();
const errorOf = (promise) => promise.then((value) => assert.fail(`expected a refusal, got ${JSON.stringify(value)}`), (error) => error.error ?? error);
const wire = (type, direction, body) => assert.equal(registry.validateBody(type, direction, body), null, `${type} ${direction}: ${JSON.stringify(registry.validateBody(type, direction, body))}`);

/** A task folder's link names the folder beside it. A Windows PC that refuses symbolic links has a junction, which holds the full path. */
function assertLink(tasks, from, to) {
  const target = readlinkSync(join(tasks, from));
  if (IS_WINDOWS) assert.ok(leadsTo(target, tasks, to), target);
  else assert.equal(target, to);
}

async function fixture(t) {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE, CANVAS_HANDLER_MODULE, REMOTE_STORE_MODULE, SCHEDULE_HANDLER_MODULE] });
  const support = mkdtempSync(join(tmpdir(), "kairos-project-update-"));
  t.after(async () => { await store.close(); rmSync(support, { recursive: true, force: true }); });
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "project-update-test", gitPath: findProgram("git"), env: process.env, support }));
  const snapshot = async () => ({ status: null, status_runtime: null, attention: [], latest_completion: null });
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES, snapshot), () => null);
  const call = (type, body, request = human) => handlers.get(type).handler(request, body);
  const update = async (body, id = uuidv7()) => {
    const request = { ...body, command_id: id };
    wire("project.update", "request", request);
    const out = await call("project.update", request);
    wire("project.update", "response", out);
    return out;
  };
  const project = async (name, prefix) => (await store.run("project.setup", { project_id: uuidv7(), name, task_prefix: prefix })).project_id;
  const task = async (projectId, title, extra = {}) => store.run("task.create", { project_id: projectId, title, ...extra });
  return { store, support, call, update, project, task };
}

test("a prefix change keeps numbering going; old keys stay, new tasks take the new prefix", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const ecc = await f.project("ECC", "ECC");
  for (let i = 1; i <= 6; i += 1) await f.task(ecc, `Task ${i}`);
  const out = await f.update({ project_id: ecc, task_prefix: "ecx" });
  assert.equal(out.task_prefix, "ECX");
  assert.equal(out.previous_prefix, "ECC");
  assert.deepEqual(out.retired_prefixes, ["ECC"]);
  assert.deepEqual(out.rekeyed, []);
  assert.equal(out.next_key, "ECX-007");
  assert.equal((await f.task(ecc, "Seventh")).key, "ECX-007", "never ECX-001: numbering continues across prefixes");
  const [row] = await f.store.all("SELECT task_prefix FROM projects WHERE id = ?", ecc);
  assert.equal(row.task_prefix, "ECX");
  const listed = await f.call("project.list", { cursor: null, limit: 10 });
  assert.equal(listed.projects.find((p) => p.project_id === ecc).task_prefix, "ECX");
  // The old keys still resolve (they are the tasks' current keys until a rekey).
  const old = await f.call("task.resolve", { key: "ecc-003" });
  wire("task.resolve", "response", old);
  assert.deepEqual([old.key, old.matched_alias], ["ECC-003", false]);
});

test("--rekey renames, keeps aliases, resolves old keys everywhere, and moves folders with a link", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const ecc = await f.project("ECC", "ECC");
  const tasks = [];
  for (let i = 1; i <= 6; i += 1) tasks.push(await f.task(ecc, `Task ${i}`));
  // ECC-005's folder with the bot's report, and a QChat conversation for it.
  mkdirSync(join(f.support, "tasks", "ECC-005", "outputs"), { recursive: true });
  writeFileSync(join(f.support, "tasks", "ECC-005", "outputs", "REPORT.md"), "# report\n");
  mkdirSync(join(f.support, "qchat", "conversations"), { recursive: true });
  writeFileSync(join(f.support, "qchat", "conversations", "task-ECC-005.json"), "{}");
  // A launch the bot booked on ECC-005 before the rekey (schedules hold task_id).
  const now = Date.now();
  const booked = (await f.store.run("schedule.add", { action: "launch", task_id: tasks[4].task_id, title: "ECC PR bot", prompt: "Write tasks/ECC-005/outputs/REPORT.md", provider: "claude",
    provider_options_json: "{}", fire_at: now + 60_000, repeat_every_ms: null, expires_at: null, agent_id: null, now, refuse_closed: true })).schedule;
  assert.equal(booked.task_key, "ECC-005");
  const cursor = (await f.store.all("SELECT max(seq) AS seq FROM events"))[0].seq ?? 0;

  const out = await f.update({ project_id: ecc, task_prefix: "ECX", rekey: true });
  assert.deepEqual(out.rekeyed.map((r) => `${r.from}>${r.to}`), ["ECC-001>ECX-001", "ECC-002>ECX-002", "ECC-003>ECX-003", "ECC-004>ECX-004", "ECC-005>ECX-005", "ECC-006>ECX-006"]);
  assert.equal(out.next_key, "ECX-007");
  assert.deepEqual(out.folders.find((m) => m.from === "ECC-005"), { from: "ECC-005", to: "ECX-005", outcome: "moved" });
  assert.equal(out.folders.find((m) => m.from === "ECC-001").outcome, "none", "no folder, nothing to move");

  // Folder: moved, old name is a relative link, the bot's path keeps working.
  assert.ok(lstatSync(join(f.support, "tasks", "ECX-005")).isDirectory());
  assert.ok(lstatSync(join(f.support, "tasks", "ECC-005")).isSymbolicLink());
  assertLink(join(f.support, "tasks"), "ECC-005", "ECX-005");
  assert.equal(readFileSync(join(f.support, "tasks", "ECC-005", "outputs", "REPORT.md"), "utf8"), "# report\n");
  writeFileSync(join(f.support, "tasks", "ECC-005", "outputs", "NEXT.md"), "via the old name\n");
  assert.equal(readFileSync(join(f.support, "tasks", "ECX-005", "outputs", "NEXT.md"), "utf8"), "via the old name\n");
  assert.ok(lstatSync(join(f.support, "qchat", "conversations", "task-ECX-005.json")).isFile(), "QChat's task conversation follows the key");

  // Display: task.get and task.list show the new key.
  const five = tasks[4];
  const got = await f.call("task.get", { task_id: five.task_id });
  assert.equal(got.task.key, "ECX-005");
  assert.equal(got.task.revision, five.revision + 1);
  const page = await f.call("task.list", { project_id: ecc, limit: 50 });
  assert.deepEqual(page.tasks.map((x) => x.key).sort(), ["ECX-001", "ECX-002", "ECX-003", "ECX-004", "ECX-005", "ECX-006"]);

  // Aliases: task.resolve, in any case.
  for (const key of ["ECC-005", "ecc-005", "ECX-005"]) {
    const r = await f.call("task.resolve", { key });
    assert.deepEqual([r.task_id, r.key, r.matched_alias], [five.task_id, "ECX-005", key.toUpperCase() === "ECC-005"], key);
  }
  assert.equal((await errorOf(f.call("task.resolve", { key: "ECC-099" }))).code, "E_NOT_FOUND");
  // An agent's tool shell (report token): its own task by the old key (kairos notify --task ECC-005), never another's.
  const shell = { role: "hook", readonly: false, binding: { task_id: five.task_id, agent_id: null, session_id: null } };
  assert.equal((await f.call("task.resolve", { key: "ECC-005" }, shell)).task_id, five.task_id);
  assert.equal((await errorOf(f.call("task.resolve", { key: "ECC-004" }, shell))).code, "E_NOT_FOUND");

  // Aliases: placement (explicit --task and a prompt ticket), canvas, remote scope.
  const placement = (extra) => f.store.run("placement.resolve", { cwd: "/tmp", cwd_repository: null, task: null, provider_session_id: null, prompt: "", create: false, ...extra });
  assert.equal((await placement({ task: "ecc-005" })).task.task_id, five.task_id);
  const ticket = await placement({ prompt: "Continue ECC-005 please" });
  assert.equal(ticket.task?.task_id, five.task_id, "a prompt naming the old key finds the task");
  const both = await placement({ prompt: "ECC-005 is ECX-005" });
  assert.equal(both.task?.task_id, five.task_id, "two keys of one task are one ticket");
  assert.deepEqual(await f.store.query(CANVAS_TASK_QUERY, { ref: "ECC-005" }), { id: five.task_id, key: "ECX-005", project_id: ecc });
  assert.deepEqual(await f.store.query("remote.project_of", { refs: [{ kind: "task_key", id: "ecc-005" }, { kind: "task_key", id: "ECX-005" }, { kind: "task_key", id: "ECC-404" }] }), [ecc, ecc, null]);

  // The booked launch shows the new key and still fires on the same task.
  assert.equal((await f.store.query("schedule.get", { id: booked.id ?? booked.schedule_id })).task_key, "ECX-005");
  const fired = await f.store.run("schedule.claim_due", { now: now + 120_000 });
  assert.deepEqual(fired.launches.map((x) => [x.schedule.task_id, x.schedule.task_key]), [[tasks[4].task_id, "ECX-005"]]);

  // Events: one project.updated and one task.updated per renamed task (the desktop and phone re-read on them).
  const events = (await f.store.all("SELECT type, aggregate_id, payload_json FROM events WHERE seq > ? ORDER BY seq", cursor)).filter((e) => !e.type.startsWith("schedule."));
  assert.deepEqual(events.map((e) => e.type), ["project.updated", ...Array(6).fill("task.updated")]);
  const fiveEvent = JSON.parse(events.find((e) => e.aggregate_id === five.task_id).payload_json);
  assert.deepEqual([fiveEvent.task_id, fiveEvent.changed, fiveEvent.previous_key, fiveEvent.cause], [five.task_id, { key: "ECX-005", renamed_from: "ECC-005" }, "ECC-005", "rekey"]);
  // Option A on 0024's trigger: one alias row per rename, renamed_from set, key_epoch + 1 each.
  assert.deepEqual(await f.store.all("SELECT t.key, t.renamed_from, t.key_epoch, a.key AS alias FROM tasks t JOIN task_key_aliases a ON a.task_id = t.id WHERE t.id = ?", five.task_id),
    [{ key: "ECX-005", renamed_from: "ECC-005", key_epoch: 1, alias: "ECC-005" }]);
  assert.equal((await f.store.all("SELECT count(*) AS n FROM task_key_aliases"))[0].n, 6);

  // New tasks continue; an old key cannot be taken by a new task.
  assert.equal((await f.task(ecc, "Seventh")).key, "ECX-007");
  await assert.rejects(f.task(ecc, "Squatter", { key: "ECC-002" }), (e) => e.code === "E_INVALID_ARGUMENT");
});

test("retry: the same command_id replays; a new command with the same prefix is a no-op that finishes folders", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const ecc = await f.project("ECC", "ECC");
  for (let i = 1; i <= 3; i += 1) await f.task(ecc, `Task ${i}`);
  mkdirSync(join(f.support, "tasks", "ECC-002"), { recursive: true });
  const id = uuidv7();
  const first = await f.update({ project_id: ecc, task_prefix: "ECX", rekey: true }, id);
  const replay = await f.update({ project_id: ecc, task_prefix: "ECX", rekey: true }, id);
  assert.equal(replay.receipt.replayed, true);
  assert.deepEqual(replay.rekeyed, first.rekeyed);
  assert.equal(replay.folders.find((m) => m.from === "ECC-002").outcome, "already");
  // A different body under the same command_id conflicts.
  assert.equal((await errorOf(f.call("project.update", { command_id: id, project_id: ecc, task_prefix: "ECY" }))).code, "E_IDEMPOTENCY_CONFLICT");
  // A lost link is put back by any later answer.
  unlinkSync(join(f.support, "tasks", "ECC-002"));
  const again = await f.update({ project_id: ecc, task_prefix: "ECX", rekey: true });
  assert.equal(again.receipt.replayed, false);
  assert.deepEqual(again.rekeyed, [], "nothing left to rename");
  assert.equal(again.previous_prefix, "ECX");
  assert.equal(again.revision, first.revision, "a no-op bumps nothing");
  const relinked = await moveRekeyedFolders(f.support, first.rekeyed);
  assert.equal(relinked.find((m) => m.from === "ECC-002").outcome, "linked");
  assert.ok(lstatSync(join(f.support, "tasks", "ECC-002")).isSymbolicLink());
  // Without --rekey first, a later --rekey renames what is left.
  const other = await f.project("Other", "OTH");
  await f.task(other, "One");
  await f.update({ project_id: other, task_prefix: "OTX" });
  const late = await f.update({ project_id: other, task_prefix: "OTX", rekey: true });
  assert.deepEqual(late.rekeyed.map((r) => `${r.from}>${r.to}`), ["OTH-001>OTX-001"]);
});

test("conflicts are refused before any write", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const ecc = await f.project("ECC", "ECC");
  const kai = await f.project("Kairos", "KAI");
  await f.task(ecc, "One");
  await f.task(kai, "Theirs");
  const before = await f.store.all("SELECT id, task_prefix, revision FROM projects ORDER BY id");
  const refusal = async (body) => errorOf(f.call("project.update", { ...body, command_id: uuidv7() }));
  // Another project's current prefix.
  let e = await refusal({ project_id: ecc, task_prefix: "KAI" });
  assert.deepEqual([e.code, e.details?.code], ["E_INVALID_ARGUMENT", "prefix_in_use"]);
  // Bad shapes (project.setup's rule and text).
  e = await refusal({ project_id: ecc, task_prefix: "E1" });
  assert.equal(e.code, "E_INVALID_ARGUMENT");
  assert.match(e.message, /2 to 5 letters/);
  e = await refusal({ project_id: ecc, task_prefix: "TOOLONG" });
  assert.equal(e.code, "E_INVALID_ARGUMENT");
  e = await refusal({ project_id: uuidv7(), task_prefix: "ECX" });
  assert.equal(e.code, "E_NOT_FOUND");
  // Another project's explicit keys under the prefix.
  await f.task(kai, "Explicit", { key: "ZED-001" });
  e = await refusal({ project_id: ecc, task_prefix: "ZED" });
  assert.deepEqual([e.code, e.details?.code], ["E_INVALID_ARGUMENT", "prefix_keys_taken"]);
  assert.deepEqual(await f.store.all("SELECT id, task_prefix, revision FROM projects ORDER BY id"), before, "nothing written");
  // A retired prefix stays reserved (its old keys are aliases): project.setup and project.update elsewhere refuse it.
  await f.update({ project_id: ecc, task_prefix: "ECX", rekey: true });
  e = await refusal({ project_id: kai, task_prefix: "ECC" });
  assert.deepEqual([e.code, e.details?.code, e.details?.key], ["E_INVALID_ARGUMENT", "prefix_keys_taken", "ECC-001"]);
  await assert.rejects(f.store.run("project.setup", { project_id: uuidv7(), name: "Copycat", task_prefix: "ECC" }), (x) => x.code === "E_INVALID_ARGUMENT");
  // A rekey that would give two tasks one key is refused whole.
  const zz = await f.project("Zz", "ZZ");
  await f.task(zz, "One"); // ZZ-001
  await f.update({ project_id: zz, task_prefix: "YY" });
  await f.task(zz, "Explicit", { key: "YY-001" });
  e = await refusal({ project_id: zz, task_prefix: "YY", rekey: true });
  assert.deepEqual([e.code, e.details?.code], ["E_INVALID_ARGUMENT", "rekey_collision"]);
  assert.equal((await f.store.all("SELECT key FROM tasks WHERE project_id = ? ORDER BY key", zz)).map((r) => r.key).join(), "YY-001,ZZ-001");
  // Going back to the project's own former prefix is allowed, and keys move back.
  const back = await f.update({ project_id: ecc, task_prefix: "ECC", rekey: true });
  assert.deepEqual([back.task_prefix, back.retired_prefixes, back.rekeyed.map((r) => r.to)], ["ECC", ["ECX"], ["ECC-001"]]);
  const resolved = await f.call("task.resolve", { key: "ECX-001" });
  assert.deepEqual([resolved.key, resolved.matched_alias], ["ECC-001", true]);
  // Roles: only desktop and cli.
  e = await errorOf(f.call("project.update", { command_id: uuidv7(), project_id: ecc, task_prefix: "ECQ" }, { role: "remote", readonly: false, binding: null }));
  assert.equal(e.code, "E_ROLE_FORBIDDEN");
});

test("moveRekeyedFolders: both folders present is a conflict that moves nothing", { timeout: 30_000 }, async (t) => {
  const support = mkdtempSync(join(tmpdir(), "kairos-rekey-folders-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  mkdirSync(join(support, "tasks", "AA-001"), { recursive: true });
  mkdirSync(join(support, "tasks", "BB-001"), { recursive: true });
  const [moved] = await moveRekeyedFolders(support, [{ from: "AA-001", to: "BB-001" }]);
  assert.equal(moved.outcome, "conflict");
  assert.ok(lstatSync(join(support, "tasks", "AA-001")).isDirectory());
  // A rekey and its reversal: the folder moves there and back, a link always at the other name.
  mkdirSync(join(support, "tasks", "CC-001", "outputs"), { recursive: true });
  assert.equal((await moveRekeyedFolders(support, [{ from: "CC-001", to: "DD-001" }]))[0].outcome, "moved");
  const [back] = await moveRekeyedFolders(support, [{ from: "DD-001", to: "CC-001" }]);
  assert.equal(back.outcome, "moved", JSON.stringify(back));
  assert.ok(lstatSync(join(support, "tasks", "CC-001", "outputs")).isDirectory());
  assertLink(join(support, "tasks"), "DD-001", "CC-001");
  const [bad] = await moveRekeyedFolders(support, [{ from: "../x", to: "BB-002" }]);
  assert.equal(bad.outcome, "failed");
});

test("a Windows PC that refuses symbolic links gets a junction to the moved folder; elsewhere the refusal stays (KWB-08)", async () => {
  const made = [];
  const refuses = async (target, path, type) => {
    made.push([target, path, type]);
    if (type === undefined) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  };
  const tasks = join(tmpdir(), "tasks");
  await linkTaskFolder(tasks, "AA-001", "BB-001", "win32", refuses);
  assert.deepEqual(made, [["BB-001", join(tasks, "AA-001"), undefined], [join(tasks, "BB-001"), join(tasks, "AA-001"), "junction"]]);
  await assert.rejects(linkTaskFolder(tasks, "AA-001", "BB-001", "darwin", refuses), /not permitted/);
  // What Windows answers for a junction: the full path with a backslash at its end, in any case.
  if (IS_WINDOWS) {
    assert.equal(leadsTo(`${join(tasks, "BB-001").toUpperCase()}\\`, tasks, "BB-001"), true);
    assert.equal(leadsTo(`${join(tasks, "BB-002")}\\`, tasks, "BB-001"), false);
  }
});

test("task.resolve over authenticated KSP: report tokens resolve only their own task; hook tokens are refused", { timeout: 60_000 }, async (t) => {
  const bindings = new Map();
  const f = await setupEndpoint(t, { runtimeToken: (hash) => bindings.get(hash) ?? null });
  const ecc = (await f.store.run("project.setup", { project_id: uuidv7(), name: "ECC", task_prefix: "ECC" })).project_id;
  const tasks = [];
  for (let i = 1; i <= 5; i += 1) tasks.push(await f.store.run("task.create", { project_id: ecc, title: `Task ${i}` }));
  await f.store.run("project.update", { project_id: ecc, task_prefix: "ECX", rekey: true });
  const own = tasks[4];
  for (const [token, kind] of [["test-task-resolve-report", "report"], ["test-task-resolve-hook", "hook"]]) {
    bindings.set(createHash("sha256").update(token).digest("hex"), {
      kind, task_id: own.task_id, agent_id: uuidv7(), session_id: uuidv7(), runtime_epoch: 1,
    });
  }
  const report = await f.connect({ token: "test-task-resolve-report", role: "hook" });
  assert.equal(report.hello.ok, true);
  for (const key of ["ECC-005", "ECX-005"]) {
    const resolved = await report.client.request("task.resolve", { key });
    assert.equal(resolved.ok, true, JSON.stringify(resolved.error));
    assert.equal(resolved.body.task_id, own.task_id);
    assert.equal(resolved.body.key, "ECX-005");
  }
  assert.equal((await report.client.request("task.resolve", { key: "ECC-004" })).error?.code, "E_NOT_FOUND");
  const hook = await f.connect({ token: "test-task-resolve-hook", role: "hook" });
  assert.equal(hook.hello.ok, true);
  assert.equal((await hook.client.request("task.resolve", { key: "ECC-005" })).error?.code, "E_RUNTIME_TOKEN");
});

test("file sync after a rekey: the moved folder keeps its file IDs (no delete), the link is never walked, and a peer's move leaves a link", { timeout: 60_000 }, async (t) => {
  const { SYNC_FILES_HANDLER_MODULE } = await import("../dist/sync/files/store.js");
  const { SyncFilesService } = await import("../dist/sync/files/service.js");
  const store = await openIdentityStore({ modules: [SYNC_FILES_HANDLER_MODULE] });
  t.after(() => store.close());
  const HOST = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708156";
  let tick = 1_797_030_000_000;
  let keyChanged = null;
  const engine = { hostId: () => HOST, now: () => `${++tick}-000001-${HOST}`, registerTable() {}, setConflictProvider() {}, onApplied: () => () => {}, onTaskKeyChanged: (cb) => { keyChanged = cb; return () => {}; } };
  const service = new SyncFilesService({ support: store.dir, storage: store.storage, engine, links: { onPeer: () => () => {}, peers: () => [] }, enabled: () => true, keepAllEvidence: () => false, manual: true, hostLabel: () => "MacBook" });
  service.start();
  t.after(() => service.close());
  const ecc = (await store.run("project.setup", { project_id: uuidv7(), name: "ECC", task_prefix: "ECC" })).project_id;
  const one = await store.run("task.create", { project_id: ecc, title: "One" });
  const two = await store.run("task.create", { project_id: ecc, title: "Two" });
  mkdirSync(join(store.dir, "tasks", "ECC-001", "outputs"), { recursive: true });
  writeFileSync(join(store.dir, "tasks", "ECC-001", "outputs", "REPORT.md"), "# report\n");
  await service.scan();
  await service.idle();
  const before = await store.all("SELECT id, owner_id, path, deleted FROM sync_files WHERE scope = 'task' ORDER BY path");
  assert.deepEqual(before.map((r) => [r.owner_id, r.path, r.deleted]), [[one.task_id, "outputs/REPORT.md", 0]]);
  // This Mac's rekey: commit, move with a link, tell file sync (what setup.ts does after project.update).
  const out = await store.run("project.update", { project_id: ecc, task_prefix: "ECX", rekey: true });
  await moveRekeyedFolders(store.dir, out.rekeyed);
  service.taskKeysChanged(out.rekeyed.map((r) => r.to));
  await service.scan();
  await service.idle();
  assert.deepEqual(await store.all("SELECT id, owner_id, path, deleted FROM sync_files WHERE scope = 'task' ORDER BY path"), before, "same file ID, not deleted, nothing recorded through the link");
  // A peer's rekey applied here (engine reports the old key as an alias): the folder moves and links.
  mkdirSync(join(store.dir, "tasks", "PEER-1"), { recursive: true });
  writeFileSync(join(store.dir, "tasks", "PEER-1", "a.md"), "a\n");
  keyChanged(two.task_id, "PEER-1", "PEER-2", true);
  await service.idle();
  assertLink(join(store.dir, "tasks"), "PEER-1", "PEER-2");
  assert.equal(readFileSync(join(store.dir, "tasks", "PEER-2", "a.md"), "utf8"), "a\n");
  // A collision rename (no alias) moves without a link: the old name belongs to the winner.
  mkdirSync(join(store.dir, "tasks", "LOSE-1"), { recursive: true });
  keyChanged(two.task_id, "LOSE-1", "LOSE-2", false);
  await service.idle();
  assert.ok(lstatSync(join(store.dir, "tasks", "LOSE-2")).isDirectory());
  assert.throws(() => lstatSync(join(store.dir, "tasks", "LOSE-1")), /ENOENT/);
});
