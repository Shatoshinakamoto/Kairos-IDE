// KAI-193 L1 (M21): in-process sync hosts for the sync engine suites. Each host is kairosd's sync
// stack on its own kairos.db in a temp support dir: the real storage core (Writer + SyncCapture
// with M8's domain handlers and the sync handler module), the real SyncEngineImpl, and a fake
// clock. Hosts talk over in-memory PeerHandle pairs that JSON-copy every body, as a wire would.
// The template database is made once by the real storage workers (all shipped migrations).
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { openInProcessWriter, openStorage } from "@kairos/storage";
import { SyncEngineImpl } from "../dist/sync/engine.js";
import { memoryKeyStore } from "../dist/sync/host-key.js";
import { captureSpecs } from "../dist/sync/registry.js";
import { SYNC_HANDLER_MODULE } from "../dist/sync/store.js";
import { removeFolder } from "../../../conformance/lib/system.mjs";

export const ALL = "00000000-0000-7000-8000-000000000000";

let template = null;
/** One migrated kairos.db per process, copied for every host. */
export async function templateDb() {
  if (template !== null) return template;
  const dir = mkdtempSync(join(tmpdir(), "kairos-sync-template-"));
  const storage = await openStorage({
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, SYNC_HANDLER_MODULE],
    syncCapture: captureSpecs(),
  });
  await storage.close();
  template = { dir, path: join(dir, "data", "kairos.db") };
  return template;
}

const domainModule = await import(DOMAIN_HANDLER_MODULE);
const syncModule = await import(SYNC_HANDLER_MODULE);
export const syncStore = syncModule;

export function meta(command_type, input = {}, extra = {}) {
  return {
    command_id: randomUUID(),
    command_type,
    input_hash: createHash("sha256").update(JSON.stringify(input) ?? "").digest("hex"),
    client_role: "test",
    ...extra,
  };
}

/** A fake wall clock: `skew` ms off the shared base; `advance` moves every clock built on `base`. */
export function fakeClock(base, skew = 0) {
  return () => base.ms + skew;
}

export class TestHost {
  static async create({ label, clock, dir, trace }) {
    const tpl = await templateDb();
    const root = dir ?? mkdtempSync(join(tmpdir(), "kairos-sync-host-"));
    mkdirSync(join(root, "data"), { recursive: true });
    const path = join(root, "data", "kairos.db");
    copyFileSync(tpl.path, path);
    const host = new TestHost(root, path, label, clock, trace);
    host.db.exec("DELETE FROM sync_host");
    host.capture.install(captureSpecs(), host.schemaVersion());
    await host.engine.start();
    return host;
  }

  /**
   * L2's state, faked: sync is on here and `other` is an approved member (or a revoked one). R1 B3's
   * remove guard reads these rows.
   */
  trust(other, { enabled = true, revoked = false } = {}) {
    const now = new Date().toISOString();
    this.db.prepare("INSERT INTO peer_settings (id, enabled, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled").run(enabled ? 1 : 0, now);
    this.db
      .prepare(
        `INSERT INTO peer_hosts (key_thumbprint, host_id, label, public_key_jwk, github_user_id, peer_set_id, approved_by, approved_at, approver_signature, revoked_at, revoked_by)
         VALUES (?, ?, ?, '{}', 1, 'set', ?, ?, 'sig', ?, ?)
         ON CONFLICT (key_thumbprint) DO UPDATE SET revoked_at = excluded.revoked_at, revoked_by = excluded.revoked_by`,
      )
      .run(`thumb-${other.hostId}`, other.hostId, other.label, this.hostId, now, revoked ? now : null, revoked ? this.hostId : null);
  }

  /** Reopens a host's database after a simulated crash (same files, fresh connection and engine). */
  static async reopen(old) {
    old.db.close();
    const host = new TestHost(old.root, old.path, old.label, old.clock, old.traceFn);
    host.capture.install(captureSpecs(), host.schemaVersion());
    await host.engine.start();
    return host;
  }

  constructor(root, path, label, clock, trace) {
    this.root = root;
    this.path = path;
    this.label = label;
    this.clock = clock ?? Date.now;
    this.traceFn = trace;
    ({ db: this.db, capture: this.capture, writer: this.writer } = openInProcessWriter(path, { now: this.clock, label }));
    this.writer.register(domainModule);
    this.writer.register(syncModule);
    this.queries = { ...domainModule.queries, ...syncModule.queries };
    const qdb = { get: (sql, ...p) => this.db.prepare(sql).get(...p), all: (sql, ...p) => this.db.prepare(sql).all(...p) };
    this.storage = {
      apply: async (name, args) => this.writer.apply(name, structuredClone(args)),
      query: async (name, params = {}) => structuredClone(this.queries[name](qdb, structuredClone(params))),
    };
    this.engine = new SyncEngineImpl({
      storage: this.storage,
      appVersion: "test",
      keyStore: memoryKeyStore(),
      now: this.clock,
      pollMs: 3_600_000,
      pullEveryMs: 3_600_000,
      pruneEveryMs: 3_600_000,
      trace: trace ?? (() => {}),
      taskClosed: (taskId) => this.closed.push(taskId),
    });
    this.closed = [];
  }

  schemaVersion() {
    return this.db.prepare("SELECT max(version) AS v FROM schema_migrations").get().v;
  }

  get hostId() {
    return this.capture.hostId;
  }

  command(name, args, extra = {}) {
    return this.writer.command(name, args, meta(name, args, extra)).result;
  }

  createProject(name) {
    return this.command("project.create", { name });
  }

  createTask(projectId, title, extra = {}) {
    return this.command("task.create", { project_id: projectId, title, ...extra });
  }

  updateTask(taskId, fields) {
    const { revision } = this.db.prepare("SELECT revision FROM tasks WHERE id = ?").get(taskId);
    return this.command("task.update", { task_id: taskId, ...fields }, { expected_revision: revision });
  }

  task(taskId) {
    return this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
  }

  /** Canonical dump of shared tables (synced fields, canonical keys). */
  dump() {
    return syncModule.queries["sync.canonical_dump"](
      { get: (sql, ...p) => this.db.prepare(sql).get(...p), all: (sql, ...p) => this.db.prepare(sql).all(...p) },
      { specs: captureSpecs() },
    );
  }

  async close({ keep = false } = {}) {
    await this.engine.stop();
    if (this.db.open) this.db.close();
    if (!keep) removeFolder(this.root);
  }
}

/** An in-memory PeerHandle pair between two hosts' engines. `cut()` partitions them. */
export function linkPair(a, b) {
  let open = true;
  let resolveClosed;
  const closed = new Promise((resolve) => (resolveClosed = resolve));
  const serve = (caller, target, type, body) => {
    if (!open) return Promise.reject(Object.assign(new Error("link closed"), { code: "E_UNAVAILABLE" }));
    const copy = JSON.parse(JSON.stringify(body));
    const e = target.engine;
    const run = {
      // The caller's host id is the authenticated peer, as L2's gateway passes it (R1 M2).
      "sync.hello": () => e.serveHello(copy, caller.hostId),
      "sync.pull": () => e.servePull(copy, caller.hostId),
      "sync.push": () => e.servePush(copy, caller.hostId),
      "sync.snapshot": () => e.serveSnapshot(copy),
    }[type];
    if (run === undefined) return Promise.reject(new Error(`unknown type ${type}`));
    return run().then((out) => {
      if (!open) throw Object.assign(new Error("link closed"), { code: "E_UNAVAILABLE" });
      return JSON.parse(JSON.stringify(out));
    });
  };
  const handle = (from, to) => ({
    hostId: to.hostId,
    label: to.label,
    request: (type, body) => serve(from, to, type, body),
    onPush: () => () => {},
    closed,
  });
  const ab = handle(a, b);
  const ba = handle(b, a);
  return {
    ab,
    ba,
    get open() {
      return open;
    },
    async connect() {
      await Promise.all([a.engine.link(ab), b.engine.link(ba)]);
    },
    cut() {
      open = false;
      resolveClosed();
    },
  };
}

export function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A seeded PRNG (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
