// The scoped_data fact index (migration 0014, M6 section 2, outline 2.2) on real storage workers.
// The scope files stay the authority: every rescan re-derives a file's rows from its current lines,
// and P4 attribution survives edits that keep the line. Temp directories only.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ContextFiles, StorageFileIndex, createProjectStage, factByteCost, factLines, placeExplicit, runPipeline } from "@kairos/context";
import { openStorage } from "../../storage/dist/index.js";

const HANDLER_MODULE = new URL("../dist/files/storage-index.js", import.meta.url).href;
const TEST_MODULE = new URL("./scoped-data-handlers.mjs", import.meta.url).href;
const INPUT = { projects: [{ projectId: "alpha" }], tasks: [{ taskId: "KAI-1", projectId: "alpha" }] };
const TASK = "tasks/KAI-1/data.md";

let base, counter = 0;
before(async () => { base = await mkdtemp(join(tmpdir(), "kairos-scoped-data-")); });
after(async () => { await rm(base, { recursive: true, force: true }); });

async function setup(t) {
  const support = join(base, `s${counter++}`);
  await mkdir(support, { mode: 0o700 });
  const storage = await openStorage({
    supportDir: support, lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test", handlerModules: [HANDLER_MODULE, TEST_MODULE],
  });
  t.after(() => storage.close());
  const index = new StorageFileIndex(storage);
  const files = new ContextFiles({ support, index, input: INPUT });
  await files.ensure();
  const rows = () => storage.query("test.scoped_data.rows");
  return { support, storage, index, files, rows, write: (path, text) => writeFile(join(support, ...path.split("/")), text) };
}

test("factLines keeps M6 section 6 eligible lines only, in file order, CR removed", () => {
  assert.deepEqual(factLines("# Title\n- one\r\nnote\n-two\n- \n-  spaced\n- last"), ["one", " spaced", "last"]);
  assert.equal(factByteCost("é"), Buffer.byteLength("- é\n"));
});

test("a rescan indexes every scope file's fact lines as authored, with byte cost and target", async (t) => {
  const f = await setup(t);
  await f.write("user/data.md", "# User\n\n- Prefers tabs.\nA note, not a fact.\n");
  await f.write("projects/alpha/data.md", "- Ships on Fridays.\n");
  await f.write(TASK, "- Uses SQLite.\n- Wants Mac first.\n");
  await f.files.rescan("manual");
  const rows = await f.rows();
  assert.deepEqual(rows.map((r) => [r.path, r.ordinal, r.scope, r.target_id, r.fact, r.source]), [
    ["projects/alpha/data.md", 1, "project", "alpha", "Ships on Fridays.", "authored"],
    [TASK, 1, "task", "KAI-1", "Uses SQLite.", "authored"],
    [TASK, 2, "task", "KAI-1", "Wants Mac first.", "authored"],
    ["user/data.md", 1, "user", "user", "Prefers tabs.", "authored"],
  ]);
  for (const row of rows) {
    assert.equal(row.byte_cost, factByteCost(row.fact));
    assert.equal(row.placer_id, null); assert.equal(row.placed_at, null);
  }
  assert.deepEqual((await f.index.facts({ scope: "task", target_id: "KAI-1" })).map((r) => r.fact), ["Uses SQLite.", "Wants Mac first."]);
});

test("an unchanged old-key scope file relinks to the same task after a rekey", async (t) => {
  const f = await setup(t);
  await f.write(TASK, "- Uses an alias.\n");
  await f.files.rescan("manual");
  assert.equal((await f.rows())[0].task_id, null);
  await f.storage.apply("test.identity.rekey", { project: "alpha", taskId: "task-1", from: "KAI-1", to: "KAI-2" });
  await new ContextFiles({ support: f.support, index: new StorageFileIndex(f.storage), input: INPUT }).startup();
  const [row] = await f.rows();
  assert.equal(row.target_id, "KAI-1");
  assert.equal(row.task_id, "task-1");
  assert.equal(row.fact, "Uses an alias.");
});

test("disk wins: edits re-derive the rows, and attributed lines keep provenance while present", async (t) => {
  const f = await setup(t);
  await f.write(TASK, "- Uses SQLite.\n- Wants Mac first.\n");
  await f.files.rescan("manual");
  assert.equal(await f.index.attribute({ path: TASK, fact: "Wants Mac first.", source: "explicit_place", placerId: "kairosd", placedAt: 1_700_000_000_000 }), 1);
  assert.equal(await f.index.attribute({ path: TASK, fact: "Not in the file.", source: "explicit_place", placerId: "kairosd", placedAt: 1 }), 0);
  // A person reorders, drops one line, and adds another while the daemon runs.
  await f.write(TASK, "# Task facts\n- Wants Mac first.\n- Added by hand.\n");
  await f.files.rescan("watcher-hint");
  const rows = await f.rows();
  assert.deepEqual(rows.map((r) => [r.ordinal, r.fact, r.source, r.placer_id, r.placed_at]), [
    [1, "Wants Mac first.", "explicit_place", "kairosd", 1_700_000_000_000],
    [2, "Added by hand.", "authored", null, null],
  ]);
  // Lines no longer on disk are gone from the index; the file bytes were never touched.
  assert.equal(rows.some((r) => r.fact === "Uses SQLite."), false);
});

test("equal lines attribute newest first, and a duplicate line keeps each copy's own provenance", async (t) => {
  const f = await setup(t);
  await f.write(TASK, "- Same.\n- Same.\n");
  await f.files.rescan("manual");
  await f.index.attribute({ path: TASK, fact: "Same.", source: "prompt_capture", placerId: "p", placedAt: 5 });
  let rows = await f.rows();
  assert.deepEqual(rows.map((r) => r.source), ["authored", "prompt_capture"]);
  await appendFile(join(f.support, ...TASK.split("/")), "- Other.\n");
  await f.files.rescan("manual");
  rows = await f.rows();
  // Equal lines are matched oldest first, so the two copies keep their own provenance in order.
  assert.deepEqual(rows.map((r) => [r.fact, r.source]), [["Same.", "authored"], ["Same.", "prompt_capture"], ["Other.", "authored"]]);
});

test("a missing scope file keeps its rows but drops out of reads; restoring it brings them back", async (t) => {
  const f = await setup(t);
  await f.write(TASK, "- Kept.\n");
  await f.files.rescan("manual");
  await rm(join(f.support, ...TASK.split("/")));
  await f.files.rescan("manual");
  assert.equal((await f.rows()).length, 1, "the row survives while its file is missing");
  assert.deepEqual(await f.index.facts({ scope: "task" }), [], "reads list present files only");
  assert.equal((await f.index.file(TASK)).state, "missing");
  await f.write(TASK, "- Kept.\n");
  await f.files.rescan("manual");
  assert.deepEqual((await f.index.facts({ scope: "task" })).map((r) => r.fact), ["Kept."]);
});

test("the index is derived: dropping every row and rescanning in a new process rebuilds it", async (t) => {
  const f = await setup(t);
  await f.write("user/data.md", "- A.\n");
  await f.write(TASK, "- B.\n- C.\n");
  await f.files.rescan("manual");
  const before = (await f.rows()).map((r) => [r.path, r.ordinal, r.fact]);
  assert.equal((await f.storage.apply("test.scoped_data.drop", {})).result.dropped, 3);
  // A fresh client has synced nothing yet, so its first rescan sends every scope file (the upgrade path).
  await new ContextFiles({ support: f.support, index: new StorageFileIndex(f.storage), input: INPUT }).startup();
  assert.deepEqual((await f.rows()).map((r) => [r.path, r.ordinal, r.fact]), before);
  assert.deepEqual(await f.storage.query("test.scoped_data.fk"), []);
  assert.deepEqual(await f.storage.query("test.scoped_data.integrity"), [{ integrity_check: "ok" }]);
});

test("a scope folder the table cannot target is skipped, never failing the rescan", async (t) => {
  const f = await setup(t);
  await mkdir(join(f.support, "projects", "user"), { recursive: true });
  await f.write("projects/user/data.md", "- Ambiguous target.\n");
  await f.write(TASK, "- Fine.\n");
  const report = await f.files.rescan("manual");
  assert.ok(report.added.includes("projects/user/data.md"));
  assert.deepEqual((await f.rows()).map((r) => r.path), [TASK]);
});

test("the table refuses rows that break its constraints and foreign key", async (t) => {
  const f = await setup(t);
  const row = { path: TASK, ordinal: 1, scope: "task", target_id: "KAI-1", fact: "x", source: "authored", placer_id: null, placed_at: null, byte_cost: 4, first_seen_at: 1 };
  const refused = (patch, what) => assert.rejects(f.storage.apply("test.scoped_data.insert", { ...row, ...patch }), /constraint/i, what);
  await refused({ task_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708199" }, "task_id must name a task");
  await refused({ scope: "project", target_id: "p", task_id: null, project_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708198" }, "project_id must name a project");
  await refused({ scope: "user" }, "user scope needs target user");
  await refused({ source: "agent_event" }, "a placed source needs placed_at");
  await refused({ placed_at: 5 }, "authored has no placed_at");
  await refused({ placer_id: "p" }, "authored has no placer");
  await refused({ ordinal: 0 }, "ordinal is 1-based");
  await refused({ fact: "" }, "fact is not empty");
  await f.storage.apply("test.scoped_data.insert", row);
  await refused({}, "path and ordinal are the key");
});

test("P4 hands the project stage each added line's provenance: explicit_place for data.place, the item's source for capture", async () => {
  const root = await mkdtemp(join(base, "p4-"));
  const refreshed = [];
  const project = createProjectStage({ recordUsage() {}, refreshIndex: async (path, placed) => { refreshed.push({ path, placed }); } });
  const classify = async (item) => ({ ok: true, value: { decision: "place", scope: "user", target_id: "user", fact: item.text, reason: "test" } });
  const placer = { id: "test-placer", version: "1", model_id: null, stages: { project, classify } };
  const ctx = { root, projects: [], openTasks: [], budgets: { user: 2000, project: 3000, task: 2000 }, now: () => "2026-12-02T21:00:00.000Z" };
  assert.equal((await placeExplicit(placer, { command_id: "c1", scope: "user", target_id: "user", text: "Explicit fact." }, ctx)).outcome, "placed");
  const item = (item_id, source, text) => ({ item_id, source, origin: "user", text, context: { task_id: "T", project_id: "P", agent_id: null } });
  assert.equal((await runPipeline(placer, item("c2", "prompt_capture", "Captured fact."), ctx)).outcome, "placed");
  assert.equal((await runPipeline(placer, item("c3", "agent_event", "Event fact."), ctx)).outcome, "placed");
  assert.deepEqual(refreshed.map((r) => r.placed), [
    { fact: "Explicit fact.", source: "explicit_place", placed_at: "2026-12-02T21:00:00.000Z" },
    { fact: "Captured fact.", source: "prompt_capture", placed_at: "2026-12-02T21:00:00.000Z" },
    { fact: "Event fact.", source: "agent_event", placed_at: "2026-12-02T21:00:00.000Z" },
  ]);
  assert.ok(refreshed.every((r) => r.path === join("user", "data.md")));
});

test("facts link to their project and task by ID when the scope folder names one that exists", async (t) => {
  const f = await setup(t);
  const project = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708101", task = { id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708102", key: "KAI-1" };
  await f.write(TASK, "- Linked later.\n");
  await f.files.rescan("manual");
  assert.deepEqual((await f.rows()).map((r) => r.task_id), [null], "no task row yet: indexed, unlinked");
  await f.storage.apply("test.identity.insert", { project, task });
  await mkdir(join(f.support, "projects", project), { recursive: true });
  await f.write(`projects/${project}/data.md`, "- Project fact.\n");
  // A new process re-derives every file once, so an unlinked file picks up its task.
  await new ContextFiles({ support: f.support, index: new StorageFileIndex(f.storage), input: INPUT }).startup();
  const rows = await f.rows();
  assert.deepEqual(rows.map((r) => [r.path, r.project_id, r.task_id]), [
    [`projects/${project}/data.md`, project, null],
    [TASK, null, task.id],
  ]);
  assert.deepEqual(await f.storage.query("test.scoped_data.fk"), []);
});
