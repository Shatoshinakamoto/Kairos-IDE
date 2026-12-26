// M5 section 7.2 (outline 2.4, master plan P8): restore with writers fenced, then
// integrity_check + foreign_key_check, then a restore report. The caller holds M1's singleton
// lock (the fence: no kairosd can open kairos.db while it is held) and passes it in, as
// openStorage requires. The database being replaced is moved aside, never deleted, so it stays
// available for diagnostics (master plan §5.1). Any failure after the swap puts it back.
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import { StorageError } from "./errors.js";
import { flushFile, flushFolder } from "./flush.js";
import { loadMigrations } from "./migrations.js";
import { openWriterDatabase, storagePaths, type StorageOptions } from "./open.js";
import { APPLICATION_ID } from "./settings.js";

export interface RestoreOptions {
  supportDir: string;
  /** The backup file to restore from (any managed or manual copy). */
  backupPath: string;
  /** M1's singleton lock, held by the caller for the whole restore. */
  lock: { path: string; acquiredAt: number };
  appVersion: string;
  migrationsDir?: string;
  now?: () => number;
  /** Test seam: called after the swap and before verification, to inject a failure. */
  afterSwap?: () => void;
}

export interface FileCheck {
  path: string;
  bytes: number;
  sha256: string;
  applicationId: number;
  schemaVersion: number;
  integrity: string[];
  foreignKeyViolations: number;
}

export interface RestoreReport {
  outcome: "restored" | "refused" | "rolled-back";
  reason: string | null;
  startedAt: string;
  finishedAt: string;
  backup: FileCheck | null;
  /** Where the replaced database (and its -wal/-shm) now lives; null when there was none or nothing moved. */
  preserved: string | null;
  /** The restored database after migrations and a full check. */
  restored: (FileCheck & { migratedFrom: number; tables: Record<string, number> }) | null;
  reportPath: string;
}

const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const stamp = (ms: number): string => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** Opens a copy read-only and runs the full checks. Never writes to it. */
export function checkDatabaseFile(path: string): FileCheck {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    db.pragma("trusted_schema = OFF");
    const integrity = (db.pragma("integrity_check") as Record<string, string>[]).map((row) => String(Object.values(row)[0]));
    const foreignKeyViolations = (db.pragma("foreign_key_check") as unknown[]).length;
    const applicationId = Number(db.pragma("application_id", { simple: true }));
    const hasMigrations = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'").get() !== undefined;
    const schemaVersion = hasMigrations ? Number((db.prepare("SELECT max(version) AS v FROM schema_migrations").get() as { v: number | null }).v ?? 0) : 0;
    return { path, bytes: statSync(path).size, sha256: sha256File(path), applicationId, schemaVersion, integrity: integrity.slice(0, 5), foreignKeyViolations };
  } finally {
    db.close();
  }
}

function tableCounts(path: string): Record<string, number> {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
    return Object.fromEntries(names.map((name) => [name, Number(db.prepare(`SELECT count(*) FROM "${name.replace(/"/g, '""')}"`).pluck().get())]));
  } finally {
    db.close();
  }
}

const ok = (check: FileCheck): boolean => check.integrity.length === 1 && check.integrity[0] === "ok" && check.foreignKeyViolations === 0;

/**
 * Restores `backupPath` over `<support>/data/kairos.db`. Refuses, changing nothing, when the backup
 * is missing, fails integrity_check or foreign_key_check, is not a Kairos database, or has a schema
 * newer than this build ships. After the swap the restored file is opened through the ordinary
 * writer path (startup assertions, forward migrations behind their own pre-migration backup), then
 * checked in full. Every outcome writes a 0600 report under `<support>/backups/restore-reports/`.
 */
export async function restoreDatabase(options: RestoreOptions): Promise<RestoreReport> {
  const now = options.now ?? Date.now;
  const started = now();
  const { dataDir, dbPath } = storagePaths(options.supportDir);
  const reportsDir = join(options.supportDir, "backups", "restore-reports");
  const reportPath = join(reportsDir, `restore-${stamp(started)}.json`);
  const report: RestoreReport = { outcome: "refused", reason: null, startedAt: new Date(started).toISOString(), finishedAt: "", backup: null, preserved: null, restored: null, reportPath };
  const finish = (): RestoreReport => {
    report.finishedAt = new Date(now()).toISOString();
    mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    flushFile(reportPath);
    flushFolder(reportsDir);
    return report;
  };
  if (options.lock === undefined || typeof options.lock.path !== "string") {
    throw new StorageError("S_ASSERT", "restore runs only while the caller holds the singleton lock", { assertion: "lock" });
  }

  // 1. The backup must be whole, consistent, ours, and not from a newer build.
  if (!existsSync(options.backupPath) || !statSync(options.backupPath).isFile()) {
    report.reason = `backup ${options.backupPath} is not a regular file`;
    return finish();
  }
  try {
    report.backup = checkDatabaseFile(options.backupPath);
  } catch (error) {
    report.reason = `backup could not be opened: ${(error as Error).message}`;
    return finish();
  }
  const shipped = loadMigrations(options.migrationsDir).at(-1)?.version ?? 0;
  if (!ok(report.backup)) {
    report.reason = `backup failed integrity_check (${report.backup.integrity.join("; ")}) or has ${report.backup.foreignKeyViolations} foreign key violations`;
    return finish();
  }
  if (report.backup.applicationId !== APPLICATION_ID) {
    report.reason = `backup application_id ${report.backup.applicationId} is not Kairos (${APPLICATION_ID})`;
    return finish();
  }
  if (report.backup.schemaVersion > shipped) {
    report.reason = `backup schema version ${report.backup.schemaVersion} is newer than this build (${shipped})`;
    return finish();
  }

  // 2. Move the current database aside (with its WAL and shared memory), then put the copy in place.
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const preserved = join(dataDir, `pre-restore-${stamp(started)}`);
  const sidecars = ["", "-wal", "-shm"].map((suffix) => `${dbPath}${suffix}`).filter((path) => existsSync(path));
  if (sidecars.length > 0) {
    mkdirSync(preserved, { mode: 0o700 });
    for (const path of sidecars) renameSync(path, join(preserved, basename(path)));
    flushFolder(preserved);
    report.preserved = preserved;
  }
  const rollBack = (why: string): RestoreReport => {
    for (const suffix of ["", "-wal", "-shm"]) {
      const path = `${dbPath}${suffix}`;
      if (existsSync(path)) renameSync(path, join(dataDir, `failed-restore-${stamp(started)}${suffix === "" ? ".db" : suffix}`));
    }
    if (report.preserved) {
      for (const path of sidecars) renameSync(join(preserved, basename(path)), path);
    }
    flushFolder(dataDir);
    report.outcome = "rolled-back";
    report.reason = why;
    return finish();
  };
  try {
    const temp = join(dataDir, `kairos.db.restore-${stamp(started)}`);
    copyFileSync(options.backupPath, temp);
    chmodSync(temp, 0o600);
    flushFile(temp);
    renameSync(temp, dbPath);
    flushFolder(dataDir);
    options.afterSwap?.();
  } catch (error) {
    return rollBack(`swap failed: ${(error as Error).message}`);
  }

  // 3. Open it the ordinary way (assertions, forward migrations), then check it in full.
  try {
    const storageOptions: StorageOptions = { supportDir: options.supportDir, lock: options.lock, appVersion: options.appVersion, ...(options.migrationsDir ? { migrationsDir: options.migrationsDir } : {}) };
    const opened = await openWriterDatabase(storageOptions);
    opened.db.pragma("wal_checkpoint(TRUNCATE)");
    opened.db.close();
    const check = checkDatabaseFile(dbPath);
    if (!ok(check)) return rollBack(`restored database failed integrity_check (${check.integrity.join("; ")}) or has ${check.foreignKeyViolations} foreign key violations`);
    report.restored = { ...check, migratedFrom: report.backup.schemaVersion, tables: tableCounts(dbPath) };
  } catch (error) {
    return rollBack(`restored database did not open: ${(error as Error).message}`);
  }
  report.outcome = "restored";
  return finish();
}
