// Added in this fork on 2026-12-26 (KWB-08). What a flush promises on every system. That Windows accepts it is shown by
// migrations.test.mjs and backup-restore.test.mjs there: before, all their backups failed with EPERM on fsync.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { flushFile, flushFolder } from "../dist/flush.js";

test("a flush changes no byte and no length, and a missing file is an error, not a new file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-flush-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "backup.db");
  writeFileSync(file, "SQLite format 3\0 and more");
  const before = statSync(file);
  flushFile(file);
  assert.equal(readFileSync(file, "utf8"), "SQLite format 3\0 and more");
  assert.equal(statSync(file).mtimeMs, before.mtimeMs);
  flushFolder(dir);
  assert.throws(() => flushFile(join(dir, "missing.db")), { code: "ENOENT" });
  if (process.platform !== "win32") assert.throws(() => flushFolder(join(dir, "missing")), { code: "ENOENT" });
});
