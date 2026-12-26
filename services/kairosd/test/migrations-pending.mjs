// The schema a change ships: migrations/kairos plus any migrations/kairos-pending files, numbered
// after the shipped ones in name order. KAI-021 numbers pending files at merge (landing order),
// so once a change lands its pending directory is empty and this equals the shipped schema.
import { copyFileSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MIGRATIONS_DIR } from "@kairos/storage";
import { removeFolder } from "../../../conformance/lib/system.mjs";

export const PENDING_MIGRATIONS_DIR = fileURLToPath(new URL("../../../migrations/kairos-pending/", import.meta.url));

export const pendingMigrations = () => (existsSync(PENDING_MIGRATIONS_DIR) ? readdirSync(PENDING_MIGRATIONS_DIR).filter((f) => /^[a-z0-9][a-z0-9-]*\.sql$/.test(f)).sort() : []);

/**
 * A temporary migrations directory: the shipped files, then the pending ones, then `extra`
 * (`[name, sql]` pairs, for test-only stand-ins of tables later outline items create).
 * Returns the directory and a cleanup function.
 */
export function migrationsWithPending(extra = []) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-migrations-"));
  const shipped = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  for (const f of shipped) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(dir, f));
  let n = shipped.length;
  const number = () => String((n += 1)).padStart(4, "0");
  for (const f of pendingMigrations()) copyFileSync(join(PENDING_MIGRATIONS_DIR, f), join(dir, `${number()}-${f}`));
  for (const [name, sql] of extra) writeFileSync(join(dir, `${number()}-${name}.sql`), sql);
  return { dir, cleanup: () => removeFolder(dir) };
}
