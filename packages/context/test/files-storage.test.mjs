// The path-and-hash index on KAI-032's real storage worker (migration 0002-context-files), and the
// M6-C14 drill run against it. Temp directories only. Imports the storage build by relative path so
// @kairos/context needs no dependency on @kairos/storage.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ContextFiles, StorageFileIndex, runReconciliationDrill } from "@kairos/context";
import { openStorage } from "../../storage/dist/index.js";

const HANDLER_MODULE = new URL("../dist/files/storage-index.js", import.meta.url).href;
const INPUT = {
  projects: [{ projectId: "alpha" }],
  tasks: [
    { taskId: "KAI-1", projectId: "alpha" },
    { taskId: "KAI-2", projectId: "alpha" },
  ],
};

let base;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "kairos-files-storage-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

const open = (support) =>
  openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [HANDLER_MODULE],
  });

let counter = 0;
const newSupport = async () => {
  const dir = join(base, `s${counter++}`);
  await mkdir(dir, { mode: 0o700 });
  return dir;
};

test("migration 0002 applies and the index round-trips through the writer and reader workers", async () => {
  const support = await newSupport();
  const storage = await open(support);
  try {
    assert.equal((await storage.health()).schemaVersion >= 2, true);
    const service = new ContextFiles({ support, index: new StorageFileIndex(storage), input: INPUT });
    const created = await service.ensure();
    const rows = await new StorageFileIndex(storage).all();
    assert.deepEqual(rows.map((r) => r.path), [...created.created].sort());
    const context = rows.find((r) => r.path === "tasks/KAI-1/context.json");
    assert.equal(context.class, "generated");
    assert.equal(context.state, "present");
    assert.equal(context.writtenSha256, context.sha256);
    assert.deepEqual(context.flags, []);
  } finally {
    await storage.close();
  }
});

test("the index survives a database restart, and a startup rescan reconciles edits made while it was down", async () => {
  const support = await newSupport();
  let storage = await open(support);
  const first = new ContextFiles({ support, index: new StorageFileIndex(storage), input: INPUT });
  await first.ensure();
  const before = (await new StorageFileIndex(storage).all()).find((r) => r.path === "tasks/KAI-2/plan.md");
  await storage.close();

  await writeFile(join(support, "tasks", "KAI-2", "plan.md"), "# KAI-2\n\nedited while the database was closed\n");
  await rm(join(support, "tasks", "KAI-2", "agent-log.md"));
  await writeFile(join(support, "tasks", "KAI-2", "evidence", "new.md"), "added while down\n");

  storage = await open(support);
  try {
    const index = new StorageFileIndex(storage);
    const persisted = (await index.all()).find((r) => r.path === "tasks/KAI-2/plan.md");
    assert.equal(persisted.sha256, before.sha256, "rows persisted across the restart");
    const report = await new ContextFiles({ support, index, input: INPUT }).startup();
    assert.deepEqual(report.changed, ["tasks/KAI-2/plan.md"]);
    assert.deepEqual(report.missing, ["tasks/KAI-2/agent-log.md"]);
    assert.deepEqual(report.added, ["tasks/KAI-2/evidence/new.md"]);
    const rows = await index.all();
    assert.equal(rows.find((r) => r.path === "tasks/KAI-2/agent-log.md").state, "missing");
    assert.notEqual(rows.find((r) => r.path === "tasks/KAI-2/plan.md").sha256, before.sha256);
    assert.equal(rows.find((r) => r.path === "tasks/KAI-2/plan.md").firstSeenAt, before.firstSeenAt);
  } finally {
    await storage.close();
  }
});

test("the table rejects a row that breaks its constraints", async () => {
  const support = await newSupport();
  const storage = await open(support);
  try {
    const bad = { path: "user/data.md", scope: "user", ownerId: "someone", kind: "data", class: "authored", state: "present", sha256: "x", bytes: 0, writtenSha256: null, flags: [], firstSeenAt: 1, lastSeenAt: 1, changedAt: 1 };
    await assert.rejects(new StorageFileIndex(storage).upsert([bad]), (error) => /CHECK constraint|S_CONSTRAINT/.test(`${error.code} ${error.message}`), "a user row with an owner is refused by the CHECK");
    assert.deepEqual(await new StorageFileIndex(storage).all(), [], "and nothing was stored");
  } finally {
    await storage.close();
  }
});

test("M6-C14 on the database: every scenario recorded, zero authored bytes changed", async () => {
  const root = join(base, "drill");
  const report = await runReconciliationDrill(root, {
    indexFor: async (support) => {
      const storage = await open(support);
      return { index: new StorageFileIndex(storage), close: () => storage.close() };
    },
  });
  for (const record of report.records) {
    assert.ok(record.met, `${record.scenario}/${record.class}: ${record.observed}`);
  }
  assert.equal(report.records.length, 11);
  assert.equal(report.authoredBytesChangedByKairos, 0);
  assert.ok(report.authoredFilesCompared > 0);
  assert.equal(report.decision, "disk-stays-authority", report.decisionReason);
});
