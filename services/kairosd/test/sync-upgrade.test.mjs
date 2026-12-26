// KAI-193 L1, R1 N6: capture is installed between migrations with the final registry. A registry
// column that a later migration adds must not stop storage from opening, whether the upgrade runs
// every pending migration in one go or stops part-way and opens again later.
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { openStorage } from "@kairos/storage";
import { captureSpecs } from "../dist/sync/registry.js";
import { SYNC_HANDLER_MODULE } from "../dist/sync/store.js";
import { removeFolder } from "../../../conformance/lib/system.mjs";

const shippedDir = join(dirname(fileURLToPath(import.meta.url)), "../../../migrations/kairos");
const shipped = readdirSync(shippedDir).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
const last = Number(shipped.at(-1).slice(0, 4));
// A migration after the last shipped one adds a column the registry already lists.
const probe = `${String(last + 1).padStart(4, "0")}-n6-probe.sql`;
const specs = () => captureSpecs().map((s) => (s.table === "tasks" ? { ...s, fields: [...s.fields, "n6_probe"] } : s));

// The registry an older build shipped with: without the columns that migrations after 0025 added.
const ADDED_LATER = { agents: ["role", "role_source"], projects: ["state", "archived_at", "deleted_at"] };
const olderSpecs = () => captureSpecs().map((s) => ({ ...s, fields: s.fields.filter((f) => !(ADDED_LATER[s.table] ?? []).includes(f)) }));

function stage(dir, upTo, withProbe) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const f of shipped) if (Number(f.slice(0, 4)) <= upTo) copyFileSync(join(shippedDir, f), join(dir, f));
  if (withProbe) writeFileSync(join(dir, probe), "ALTER TABLE tasks ADD COLUMN n6_probe TEXT;\n");
}

async function open(support, migrationsDir, syncCapture = specs()) {
  const storage = await openStorage({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, SYNC_HANDLER_MODULE],
    syncCapture,
    migrationsDir,
  });
  await storage.close();
}

for (const stopAt of [23, 25]) {
  test(`R1 N6: a database at ${String(stopAt).padStart(4, "0")} migrates through every later migration in one run and opens again`, async () => {
    const root = mkdtempSync(join(tmpdir(), "kairos-n6-"));
    try {
      const support = join(root, "support");
      mkdirSync(join(support, "run"), { recursive: true });
      const dir = join(root, "migrations");
      stage(dir, stopAt, false);
      // An older build left the database at stopAt, and opened it twice.
      await open(support, dir, olderSpecs());
      await open(support, dir, olderSpecs());
      stage(dir, last, true);
      await open(support, dir);
      await open(support, dir);
    } finally {
      removeFolder(root);
    }
  });
}

test("R1 N6: the final install still refuses a registry column no migration adds", async () => {
  const root = mkdtempSync(join(tmpdir(), "kairos-n6-"));
  try {
    const support = join(root, "support");
    mkdirSync(join(support, "run"), { recursive: true });
    const dir = join(root, "migrations");
    stage(dir, last, false);
    await assert.rejects(open(support, dir), /tasks has no column n6_probe/);
  } finally {
    removeFolder(root);
  }
});
