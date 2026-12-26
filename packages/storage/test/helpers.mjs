// Shared helpers for the storage tests and the conformance suite.
import { fork, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

export const HOST = fileURLToPath(new URL("../conformance/host.mjs", import.meta.url));
export const HANDLERS = pathToFileURL(fileURLToPath(new URL("./fixtures/handlers.mjs", import.meta.url))).href;

// The shipped migrations, read straight from migrations/kairos (not through loadMigrations, the
// code under test). Tests derive every expected version from SHIPPED_VERSION, so shipping 0002
// (outline 1.6 is the first) changes no test.
const SHIPPED_DIR = fileURLToPath(new URL("../../../migrations/kairos/", import.meta.url));
const MIGRATION_FILE = /^(\d{4})-[a-z0-9][a-z0-9-]*\.sql$/;
export const SHIPPED_MIGRATIONS = readdirSync(SHIPPED_DIR).filter((f) => MIGRATION_FILE.test(f)).sort();
export const SHIPPED_VERSION = Number(SHIPPED_MIGRATIONS.at(-1)?.slice(0, 4) ?? 0);
/** [1, 2, ..., version]: the schema_migrations rows a database at `version` holds. */
export const versionsThrough = (version) => Array.from({ length: version }, (_, i) => i + 1);

// Upgrade fixtures carry no number: `nextK-<name>.sql` becomes migration SHIPPED_VERSION + K.
const UPGRADE_FIXTURES = fileURLToPath(new URL("./fixtures/migrations-upgrade/", import.meta.url));
export const UPGRADE_FIXTURE_COUNT = readdirSync(UPGRADE_FIXTURES).filter((f) => /^next\d+-/.test(f)).length;

/**
 * Fills `dir` with every shipped migration plus the first `extra` upgrade fixtures, numbered
 * after the shipped head. `changeChecksumOf` names a shipped file whose bytes change after
 * release (a comment appended), for the checksum refusal.
 */
export function writeUpgradeMigrations(dir, extra, { changeChecksumOf } = {}) {
  for (const file of SHIPPED_MIGRATIONS) {
    if (file === changeChecksumOf) {
      writeFileSync(join(dir, file), `${readFileSync(join(SHIPPED_DIR, file), "utf8")}\n-- changed after release\n`);
    } else {
      copyFileSync(join(SHIPPED_DIR, file), join(dir, file));
    }
  }
  if (changeChecksumOf !== undefined && !SHIPPED_MIGRATIONS.includes(changeChecksumOf)) {
    throw new Error(`${changeChecksumOf} is not a shipped migration`);
  }
  for (let k = 1; k <= extra; k += 1) {
    const fixture = readdirSync(UPGRADE_FIXTURES).find((f) => f.startsWith(`next${k}-`));
    if (fixture === undefined) throw new Error(`no upgrade fixture next${k}-*.sql`);
    copyFileSync(join(UPGRADE_FIXTURES, fixture), join(dir, `${String(SHIPPED_VERSION + k).padStart(4, "0")}-${fixture.slice(`next${k}-`.length)}`));
  }
  return dir;
}

/** A fresh `<support>` directory (mkdtemp makes it 0700). */
export function tempSupport(prefix = "kairos-storage-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function sha256File(path) {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
}

export function lock(supportDir) {
  return { path: join(supportDir, "run", "kairosd.lock"), acquiredAt: Date.now() };
}

export function meta(command_type, input = {}) {
  return {
    command_id: randomUUID(),
    command_type,
    input_hash: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    client_role: "test",
  };
}

function parseLines(text) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { event: "raw", text: l };
      }
    });
}

/** Runs the host to completion with no IPC: it opens, reports, closes. */
export function runHost(config, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOST], {
      env: { ...process.env, NODE_OPTIONS: "", ...env, KAIROS_HOST_CONFIG: JSON.stringify(config) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (code, signal) => resolve({ code, signal, lines: parseLines(stdout), stderr }));
  });
}

/**
 * True when a run of the host ended at its fault point, by SIGKILL to itself. Windows ends such a process too,
 * but reports exit code 1 and no signal. The host itself never ends with 1 (its header lists its codes), and
 * a crash of Node, which does, writes to stderr.
 */
export const killedAtFault = ({ code, signal, stderr }) => (IS_WINDOWS ? signal === null && code === 1 && stderr === "" : signal === "SIGKILL");

/** Forks the host with IPC and returns a small client. */
export function forkHost(config, env = {}) {
  const child = fork(HOST, [], {
    env: { ...process.env, NODE_OPTIONS: "", ...env, KAIROS_HOST_CONFIG: JSON.stringify(config) },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stdout = "";
  let stderr = "";
  let next = 1;
  const waiters = new Map();
  let readyResolve;
  const ready = new Promise((resolve) => (readyResolve = resolve));
  child.stdout.on("data", (d) => {
    stdout += d;
    for (const record of parseLines(stdout)) {
      if (record.event === "ready" || record.event === "exit") {
        readyResolve(record);
      }
    }
  });
  child.stderr.on("data", (d) => (stderr += d));
  child.on("error", () => {}); // EPIPE after a kill; the exit handler settles every waiter
  const exited = new Promise((resolve) =>
    child.on("exit", (code, signal) => {
      for (const waiter of waiters.values()) {
        waiter.reject(Object.assign(new Error(`host exited (${code ?? signal})`), { code: "HOST_EXIT" }));
      }
      waiters.clear();
      readyResolve({ event: "exit", code, signal });
      resolve({ code, signal, lines: parseLines(stdout), stderr });
    }),
  );
  child.on("message", (reply) => {
    const waiter = waiters.get(reply.id);
    waiters.delete(reply.id);
    if (!waiter) return;
    if (reply.ok) waiter.resolve(reply.value);
    else waiter.reject(Object.assign(new Error(reply.error.message), reply.error));
  });
  const request = (body) =>
    new Promise((resolve, reject) => {
      const id = next++;
      waiters.set(id, { resolve, reject });
      const hostGone = () => {
        if (waiters.delete(id)) reject(Object.assign(new Error("host exited before the request was sent"), { code: "HOST_EXIT" }));
      };
      try {
        // A host killed right after its last reply (fault point F6) closes the channel; the send
        // then fails with EPIPE, which means the host is gone, exactly like an exit.
        child.send({ ...body, id }, (error) => error && hostGone());
      } catch {
        hostGone();
      }
    });
  return { child, ready, exited, request, lines: () => parseLines(stdout), stderr: () => stderr };
}
