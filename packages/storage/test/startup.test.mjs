// M5-C1 (sample) and M5-C2: startup assertions pass on a healthy start, and each of A1 to A12
// can fail: the host refuses to start with exit 22, names the assertion, and leaves the
// database bytes unchanged by SHA-256. M5-C1's 100 cold starts run in conformance/run.mjs.
//
// Fixture kinds: "real" puts the file or environment in the violating state. "seam" is for an
// assertion a healthy build cannot fail (pinned SQLite, pragmas that always take): the
// test-only `testSeams` option changes the applied or expected value, which proves the
// comparison and the exit path, not the environment.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import Database from "better-sqlite3";
import { storagePaths } from "@kairos/storage";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { runHost, SHIPPED_VERSION, sha256File, tempSupport } from "./helpers.mjs";

const require_ = createRequire(import.meta.url).resolve;
const ALL = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "A11", "A12"];
/** Kairos turns on fullfsync on macOS only: no other system has it (A7). */
const FULLFSYNC = process.platform === "darwin" ? 1 : 0;
const cleanups = [];
after(() => cleanups.forEach((fn) => fn()));

async function healthySupport() {
  const support = tempSupport();
  cleanups.push(support.cleanup);
  const run = await runHost({ supportDir: support.dir });
  assert.equal(run.code, 0, run.stderr + JSON.stringify(run.lines));
  return support.dir;
}

/** Holds a read transaction on `path` from another process until released. */
function holdReader(path) {
  const script = `const D=require(${JSON.stringify(require_("better-sqlite3"))});const d=new D(${JSON.stringify(path)});d.exec("BEGIN");d.prepare("SELECT count(*) FROM sqlite_schema").get();process.stdout.write("held\\n");process.stdin.on("end",()=>{d.exec("COMMIT");d.close();process.exit(0)});process.stdin.resume();`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "inherit"] });
  return new Promise((resolve) => child.stdout.once("data", () => resolve(() => new Promise((done) => {
    child.on("exit", done);
    child.stdin.end();
  }))));
}

async function expectRefusal(supportDir, assertion, { config = {}, env = {} } = {}) {
  const { dbPath } = storagePaths(supportDir);
  const before = sha256File(dbPath);
  const run = await runHost({ supportDir, ...config }, env);
  const exit = run.lines.find((l) => l.event === "exit");
  assert.equal(run.code, 22, `${assertion}: expected exit 22, got ${run.code}\n${run.stderr}\n${JSON.stringify(run.lines)}`);
  assert.equal(exit?.error?.details?.assertion, assertion, JSON.stringify(exit));
  assert.match(exit.error.message, new RegExp(`^${assertion} `));
  assert.equal(sha256File(dbPath), before, `${assertion}: database bytes changed`);
  assert.ok(!run.lines.some((l) => l.event === "ready"));
  return exit;
}

describe("M5-C1 sample: a healthy cold start reports A1 to A12 at their expected values", () => {
  test("3 cold starts (100 run in the conformance suite)", async () => {
    const support = tempSupport();
    cleanups.push(support.cleanup);
    for (let i = 0; i < 3; i += 1) {
      const run = await runHost({ supportDir: support.dir });
      assert.equal(run.code, 0, run.stderr);
      const ready = run.lines.find((l) => l.event === "ready");
      // A10 and A11 run before and after the runner (section 7 step 7).
      assert.deepEqual([...new Set(ready.report.assertions.map((a) => a.id))].sort(), [...ALL].sort());
      assert.ok(ready.report.assertions.every((a) => a.ok));
      const s = ready.health.settings;
      assert.deepEqual(
        [s.journal_mode, s.synchronous, s.foreign_keys, s.fullfsync, s.checkpoint_fullfsync, s.busy_timeout, s.trusted_schema, s.sqlite_version, s.application_id],
        ["wal", 2, 1, FULLFSYNC, FULLFSYNC, 5000, 0, "3.53.4", 0x4b414952],
      );
      assert.equal(ready.health.schemaVersion, SHIPPED_VERSION);
    }
  });
});

describe("M5-C2: each assertion can fail, with exit 22, the assertion named, and the bytes unchanged", () => {
  let base;
  before(async () => {
    base = await healthySupport();
  });

  test("A1 real: the data directory sits in a File Provider (cloud-sync) folder", { skip: process.platform !== "darwin" && "A1 is asserted on macOS only" }, async () => {
    const home = mkdtempSync(join(tmpdir(), "kairos-home-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const supportDir = join(home, "Library", "CloudStorage", "Drive", "support");
    mkdirSync(supportDir, { recursive: true, mode: 0o700 });
    const first = await runHost({ supportDir }); // HOME unchanged: the folder is not a sync folder yet
    assert.equal(first.code, 0, first.stderr);
    await expectRefusal(supportDir, "A1", { env: { HOME: home } });
  });

  test("A2 real: the database file is mode 0644", { skip: IS_WINDOWS && "Windows has no file modes: the support folder's access list keeps other accounts out" }, async () => {
    const dir = await healthySupport();
    chmodSync(storagePaths(dir).dbPath, 0o644);
    await expectRefusal(dir, "A2");
  });

  test("A2 real: the data folder is a link to another place", async () => {
    const dir = await healthySupport();
    const { dataDir } = storagePaths(dir);
    renameSync(dataDir, `${dataDir}-moved`);
    symlinkSync(`${dataDir}-moved`, dataDir, "junction"); // The kind of link that Windows lets every user make.
    await expectRefusal(dir, "A2");
  });

  test("A3 seam: sqlite_version differs from the pinned bundle", async () => {
    await expectRefusal(base, "A3", { config: { testSeams: { expected: { sqlite_version: "3.0.0" } } } });
  });

  test("A4 real: another connection holds the file in rollback mode, so WAL cannot be entered", async () => {
    const dir = await healthySupport();
    const { dbPath } = storagePaths(dir);
    const db = new Database(dbPath);
    db.pragma("journal_mode = DELETE");
    db.close();
    const release = await holdReader(dbPath);
    try {
      await expectRefusal(dir, "A4");
    } finally {
      await release();
    }
  });

  test("A5 seam: synchronous did not take", async () => {
    await expectRefusal(base, "A5", { config: { testSeams: { pragmaOverrides: ["synchronous = NORMAL"] } } });
  });

  test("A6 seam: foreign_keys did not take", async () => {
    await expectRefusal(base, "A6", { config: { testSeams: { pragmaOverrides: ["foreign_keys = OFF"] } } });
  });

  test("A7 seam: fullfsync did not take", { skip: process.platform !== "darwin" && "A7 is asserted on macOS only" }, async () => {
    await expectRefusal(base, "A7", { config: { testSeams: { pragmaOverrides: ["fullfsync = OFF"] } } });
  });

  test("A8 seam: busy_timeout is 0", async () => {
    await expectRefusal(base, "A8", { config: { testSeams: { pragmaOverrides: ["busy_timeout = 0"] } } });
  });

  test("A9 real: the file is another application's SQLite database", async () => {
    const support = tempSupport();
    cleanups.push(support.cleanup);
    const { dataDir, dbPath } = storagePaths(support.dir);
    mkdirSync(dataDir, { mode: 0o700 });
    const db = new Database(dbPath);
    db.pragma("application_id = 305419896");
    db.exec("CREATE TABLE other (x); INSERT INTO other VALUES (1);");
    db.close();
    chmodSync(dbPath, 0o600);
    await expectRefusal(support.dir, "A9");
  });

  test("A10 real: the file's schema is newer than this binary", async () => {
    const dir = await healthySupport();
    const db = new Database(storagePaths(dir).dbPath);
    db.prepare("INSERT INTO schema_migrations VALUES (?, 'from-the-future', ?, 1, '9.9.9')").run(SHIPPED_VERSION + 1, "0".repeat(64));
    db.close();
    const exit = await expectRefusal(dir, "A10");
    assert.equal(exit.error.code, "S_SCHEMA");
  });

  test("A11 real: a foreign key violation is already in the file", async () => {
    const dir = await healthySupport();
    const db = new Database(storagePaths(dir).dbPath);
    db.pragma("foreign_keys = OFF");
    db.exec("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES ('t', 'no-project', 'K', 't', 's', 'o', 1, 1)");
    db.close();
    await expectRefusal(dir, "A11");
  });

  test("A12 seam: the required compile option is missing", async () => {
    await expectRefusal(base, "A12", { config: { testSeams: { expected: { compile_option: "ENABLE_NOT_A_REAL_OPTION" } } } });
  });
});
