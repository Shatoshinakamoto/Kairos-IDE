// The schema this branch ships: migrations/kairos, then each file in migrations/kairos-pending
// numbered next in name order. Pending SQL waits there until the integrator (KAI-021) numbers
// it at merge (M5: landing order); afterwards the pending folder is empty and this is the
// shipped set alone.
import { copyFileSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MIGRATIONS_DIR } from "@kairos/storage";
import { removeFolder } from "../../../conformance/lib/system.mjs";

export const PENDING_MIGRATIONS_DIR = fileURLToPath(new URL("../../../migrations/kairos-pending/", import.meta.url));

/** A temp migrations folder; `extra` (name → SQL) is appended after, numbered in order. */
export function branchMigrations(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-branch-migrations-"));
  const files = readdirSync(DEFAULT_MIGRATIONS_DIR)
    .filter((f) => /^\d{4}-.*\.sql$/.test(f))
    .sort()
    .map((f) => ({ name: f.replace(/^\d{4}-/, ""), from: join(DEFAULT_MIGRATIONS_DIR, f) }));
  if (existsSync(PENDING_MIGRATIONS_DIR)) {
    for (const f of readdirSync(PENDING_MIGRATIONS_DIR).filter((f) => /^[a-z0-9][a-z0-9-]*\.sql$/.test(f)).sort()) files.push({ name: f, from: join(PENDING_MIGRATIONS_DIR, f) });
  }
  files.forEach((f, i) => copyFileSync(f.from, join(dir, `${String(i + 1).padStart(4, "0")}-${f.name}`)));
  Object.entries(extra).forEach(([name, sql], i) => writeFileSync(join(dir, `${String(files.length + i + 1).padStart(4, "0")}-${name}.sql`), sql));
  return { dir, remove: () => removeFolder(dir) };
}
