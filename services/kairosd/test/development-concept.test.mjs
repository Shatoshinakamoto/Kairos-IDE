// KAI-110 lane 1, Kairos's concept step (the maintainer, 2026-12-02): concept.md records the user's
// prompts verbatim. The recorder appends each task's first prompt and every prompt of the
// concept-linked tasks from user_prompts and live launch prompts, byte for byte, only when
// something is new, atomically, 0600, never through a symlink; and only while
// capture.store_user_prompts is on. Real storage workers, and a real kairosd for prompt.record.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { link, setEnabled } from "@kairos/domain/development";
import { ksp } from "@kairos/ksp";
import { openStorage, uuidv7 } from "@kairos/storage";
import { createConceptRecorder, livePrompt } from "../dist/development/concept-recorder.js";
import { DEVELOPMENT_HANDLER_MODULE } from "../dist/development/storage.js";
import { createDevelopmentStore } from "../dist/development/store.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { MACHINE, TEST_MODULE, meta } from "./identity-helpers.mjs";
import { createBody, fakeHost, makePipeline, scratch } from "./launch-helpers.mjs";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";

const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The fenced body appendConceptPrompts writes for `text`, so a match proves byte identity. */
function fenced(text) {
  let run = 0, best = 0;
  for (const c of text) { run = c === "`" ? run + 1 : 0; best = Math.max(best, run); }
  const fence = "`".repeat(Math.max(3, best + 1));
  return `<!-- kairos:prompt ${sha(text)} -->\n${fence}text\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}\n`;
}
// Internal whitespace, CRLF, tabs, fences longer than three, and non-ASCII must survive untouched.
const TRICKY = "Brainstorm:\r\n  - keep ````fences```` and `ticks`\n\t tabs  and trailing spaces   \n\n\nUnicode: café 🐈 naïve\n# not a heading\nend.";

let storage, dir, migrations;
before(async () => {
  migrations = migrationsWithPending();
  dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-concept-"));
  storage = await openStorage({
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE, LAUNCH_HANDLER_MODULE, DEVELOPMENT_HANDLER_MODULE],
    migrationsDir: migrations.dir,
  });
});
after(async () => {
  await storage.close();
  removeFolder(dir);
  migrations.cleanup();
});

const run = async (name, args) => (await storage.command(name, args, meta(name, args))).result;
const sql = (text, ...params) => storage.apply("test.sql", { sql: text, params });
const all = (text, ...params) => storage.query("test.all", { sql: text, params });

test("the recorder appends first prompts and concept-linked prompts from user_prompts verbatim, only when new", async (t) => {
  const s = scratch("kairos-concept-repo-");
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const project = await run("project.create", { name: "Concept wire" });
  await run("project.add_repository", { project_id: project.project_id, repository: { machine_id: MACHINE, common_dir: repo.commonDir, primary_path: repo.primary } });
  const conceptTask = await run("task.create", { project_id: project.project_id, title: "Brainstorm" });
  const otherTask = await run("task.create", { project_id: project.project_id, title: "Other work" });
  const keyOf = async (id) => (await all("SELECT key FROM tasks WHERE id = ?", id))[0].key;
  const [conceptKey, otherKey] = [await keyOf(conceptTask.task_id), await keyOf(otherTask.task_id)];
  // user_prompts rows need a real session (FK), so launch one agent per task through the pipeline.
  const store = { storage, dir, all, sql };
  const sessions = {};
  for (const taskId of [conceptTask.task_id, otherTask.task_id]) {
    const { pipeline } = makePipeline(store, { host: fakeHost() });
    const created = await pipeline.create(createBody({ task_id: taskId }));
    const [row] = await all("SELECT s.id, s.agent_id, s.epoch AS runtime_epoch FROM sessions s WHERE s.id = ?", created.session_id);
    sessions[taskId] = row;
  }
  let at = Date.parse("2026-12-02T17:00:00.000Z");
  const insert = async (taskId, text, truncated = 0) => {
    const session = sessions[taskId];
    at += 60_000;
    await sql(`INSERT INTO user_prompts (id, session_id, runtime_epoch, agent_id, task_id, project_id, provider, received_at, sha256, bytes, truncated, text)
               VALUES (?, ?, ?, ?, ?, ?, 'claude', ?, ?, ?, ?, ?)`,
      uuidv7(), session.id, session.runtime_epoch, session.agent_id, taskId, project.project_id, at, sha(text), Buffer.byteLength(text), truncated, text);
  };
  await insert(otherTask.task_id, "Other task's first prompt.");
  await insert(conceptTask.task_id, TRICKY);
  await insert(otherTask.task_id, "Other task's second prompt stays out.");
  await insert(conceptTask.task_id, "Second brainstorm prompt, cut.", 1);

  const development = createDevelopmentStore({ support: dir });
  let storePrompts = true;
  const traces = [];
  const recorder = createConceptRecorder({ store: development, storage, support: dir, storePrompts: () => storePrompts, trace: (event, fields) => traces.push({ event, ...fields }) });
  const file = join(dir, "projects", project.project_id, "concept.md");

  // No process yet, then a disabled one: nothing is written.
  assert.equal(await recorder.record(project.project_id), 0);
  await development.mutate(project.project_id, (p) => setEnabled(p, false));
  assert.equal(await recorder.record(project.project_id), 0);
  assert.equal(existsSync(file), false);

  // Enabled, nothing linked to concept: each task's first prompt.
  await development.mutate(project.project_id, (p) => setEnabled(p, true));
  assert.equal(await recorder.record(project.project_id), 2);
  let text = readFileSync(file, "utf8");
  assert.ok(text.startsWith("# Concept: Concept wire\n"));
  assert.ok(text.includes(fenced("Other task's first prompt.")));
  assert.ok(text.includes(fenced(TRICKY)), "byte-identical fenced copy of the stored prompt");
  assert.ok(text.includes(`### 2026-12-02 17:02 UTC · ${conceptKey} · claude\n`));
  assert.ok(!text.includes("second prompt stays out"));
  assert.ok(!text.includes("Second brainstorm prompt"));
  if (!IS_WINDOWS) assert.equal(statSync(file).mode & 0o777, 0o600); // Windows has no file modes: the support folder's access list keeps other accounts out (windows-acl.ts).
  // The stored row's bytes, not a re-encoding: the record's slice equals the UTF-8 the row holds.
  const [row] = await all("SELECT text FROM user_prompts WHERE sha256 = ?", sha(TRICKY));
  const bytes = readFileSync(file);
  const start = bytes.indexOf(Buffer.from(`text\n`, "utf8"), bytes.indexOf(Buffer.from(sha(TRICKY)))) + 5;
  assert.ok(bytes.subarray(start, start + Buffer.byteLength(row.text)).equals(Buffer.from(row.text, "utf8")));

  // Nothing new: no write at all (same inode and mtime).
  const before = statSync(file);
  assert.equal(await recorder.record(project.project_id), 0);
  assert.equal(statSync(file).mtimeMs, before.mtimeMs);
  assert.equal(statSync(file).ino, before.ino);

  // Linking the task to the concept step brings in all its prompts; owner edits are kept.
  writeFileSync(file, `${readFileSync(file, "utf8")}\nOwner note: keep this.\n`, { mode: 0o600 });
  const edited = readFileSync(file, "utf8");
  await development.mutate(project.project_id, (p) => link(p, conceptKey, "concept"));
  assert.equal(await recorder.record(project.project_id), 1);
  text = readFileSync(file, "utf8");
  assert.ok(text.startsWith(edited), "existing content, owner note included, is never changed");
  assert.ok(text.includes(fenced("Second brainstorm prompt, cut.")));
  assert.ok(text.includes("_Cut at Kairos's prompt capture limit._"));
  assert.ok(!text.includes("second prompt stays out"), "a non-concept task's later prompts stay out");

  // A live launch prompt (no session) is recorded; a later non-launch live prompt of a non-concept task is not.
  const launch = livePrompt({ taskKey: otherKey, text: "  Launch prompt, typed in New Task.  ", receivedAt: at + 1, truncated: false, source: "new task", launch: false });
  assert.equal(await recorder.record(project.project_id, [launch]), 0, "not a launch and not concept-linked");
  const third = await run("task.create", { project_id: project.project_id, title: "Fresh" });
  const thirdKey = await keyOf(third.task_id);
  assert.equal(await recorder.record(project.project_id, [{ ...launch, taskKey: thirdKey, launch: true }]), 1);
  assert.ok(readFileSync(file, "utf8").includes(fenced("  Launch prompt, typed in New Task.  ")));
  assert.ok(readFileSync(file, "utf8").includes(`· ${thirdKey} · new task\n`));

  // capture.store_user_prompts off: nothing is recorded.
  storePrompts = false;
  await insert(conceptTask.task_id, "Typed while prompt saving was off.");
  assert.equal(await recorder.record(project.project_id), 0);
  storePrompts = true;

  // A symlinked concept.md is refused and its target untouched.
  const target = join(dir, "elsewhere.md");
  writeFileSync(target, "outside\n");
  unlinkSync(file);
  symlinkSync(target, file);
  await assert.rejects(recorder.record(project.project_id), (e) => e.name === "DevelopmentStorageRedirected");
  assert.equal(readFileSync(target, "utf8"), "outside\n");
  assert.ok(lstatSync(file).isSymbolicLink());
  recorder.schedule(project.project_id);
  await recorder.settled();
  assert.ok(traces.some((x) => x.event === "development.concept_failed"));
  assert.ok(traces.every((x) => !JSON.stringify(x).includes("Brainstorm:")), "prompt text is never traced");
});

test("prompt.record's launch prompt reaches concept.md byte for byte through a real kairosd, and get records with no rewrite", { timeout: 90_000 }, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const ok = (response) => {
    assert.equal(response.ok, true, JSON.stringify(response).slice(0, 600));
    return response.body;
  };
  const projectId = ok(await c.request("project.create", { command_id: uuidv7(), name: "Recorded" })).project_id;
  ok(await c.request("development.mutate", { command_id: uuidv7(), project_id: projectId, op: { kind: "set_enabled", enabled: true } }));
  const file = join(support, "projects", projectId, "concept.md");
  const task = ok(await c.request("task.create", { command_id: uuidv7(), project_id: projectId, title: "Idea", key: "REC-1" }));
  const record = (prompt, taskCreated) => c.request("prompt.record", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, prompt, task_created: taskCreated, proactive_extraction: false });
  const waitFor = async (needle) => {
    for (let i = 0; i < 100; i += 1) {
      if (existsSync(file) && readFileSync(file, "utf8").includes(needle)) return readFileSync(file, "utf8");
      await sleep(100);
    }
    assert.fail(`concept.md never contained the prompt (exists: ${existsSync(file)})`);
  };

  ok(await record(TRICKY, true));
  let text = await waitFor(fenced(TRICKY));
  assert.ok(text.startsWith("# Concept: Recorded\n"));
  assert.ok(text.includes("· REC-1 · new task\n"));
  if (!IS_WINDOWS) assert.equal(statSync(file).mode & 0o777, 0o600);

  // A later no-agent prompt of a task not linked to concept is not its first prompt: not recorded.
  ok(await record("A follow-up on the same task.", false));
  await sleep(500);
  assert.ok(!readFileSync(file, "utf8").includes("A follow-up"));
  // Once the task is linked to the concept step, its prompts are recorded.
  ok(await c.request("development.mutate", { command_id: uuidv7(), project_id: projectId, op: { kind: "link", task_key: "REC-1", step: "concept" } }));
  ok(await record("Linked brainstorm, recorded.", false));
  text = await waitFor(fenced("Linked brainstorm, recorded."));
  assert.equal((text.match(/kairos:prompt /g) ?? []).length, 2, "each prompt once");
  const before = statSync(file).mtimeMs;
  ok(await c.request("development.get", { project_id: projectId }));
  assert.equal(statSync(file).mtimeMs, before, "get with nothing new writes nothing");
  const listed = ok(await c.request("development.get", { project_id: projectId })).artifacts.find((a) => a.artifact === "concept.md");
  assert.equal(listed.exists, true);
  assert.deepEqual(c.violations, []);
});
