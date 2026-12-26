#!/usr/bin/env node
// M5 section 9 fault-injection suite (suite ID `storage`), outline 1.2 baseline, run against the
// storage host (KAI032-AP2, D1 = A). Heavy: run only through `pnpm run heavy`, one job at a time.
//
//   node packages/storage/conformance/run.mjs <mode> [--quick] [--out <file.json>]
//   modes: cold-starts (M5-C1), faults (M5-C3, C4, C5), disk-full (M5-C14), all
//
// A driver process (this one) sends commands, records every acknowledgment in an fsynced log,
// lets the host die by KAIROS_FAULT (or kills it at a random time), restarts it, and audits.
import { execFileSync } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { storagePaths } from "@kairos/storage";
import { forkHost, killedAtFault, runHost, SHIPPED_VERSION, versionsThrough, writeUpgradeMigrations } from "../test/helpers.mjs";

const args = process.argv.slice(2);
const mode = args[0] ?? "all";
const quick = args.includes("--quick");
const outAt = args.indexOf("--out");
const out = outAt >= 0 ? args[outAt + 1] : null;
const log = (...parts) => process.stderr.write(`${new Date().toISOString()} ${parts.join(" ")}\n`);

/** Kairos turns on fullfsync on macOS only: no other system has it (A7). */
const FULLFSYNC = process.platform === "darwin" ? 1 : 0;
const VOLUME = quick
  ? { perPoint: 1, random: 2, coldStarts: 3, diskFull: 1 }
  : { perPoint: 100, random: 500, coldStarts: 100, diskFull: 20 };

// Heavy jobs are capped at 60 minutes (project machine-safety rule).
setTimeout(() => {
  log("aborting: 60-minute heavy-job cap reached");
  process.exit(124);
}, 60 * 60_000).unref();

const work = mkdtempSync(join(tmpdir(), "kairos-storage-conformance-"));

function newSupport(name) {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function metaFor(name, body) {
  return { command_id: randomUUID(), command_type: name, input_hash: createHash("sha256").update(JSON.stringify(body)).digest("hex"), client_role: "conformance" };
}

/** The driver's fsynced acknowledgment log (section 9 mechanism). */
class AckLog {
  constructor(path) {
    this.path = path;
    this.fd = openSync(path, "a");
    this.entries = [];
  }
  record(entry) {
    writeSync(this.fd, `${JSON.stringify(entry)}\n`);
    fsyncSync(this.fd);
    this.entries.push(entry);
  }
  close() {
    closeSync(this.fd);
  }
}

// ---------------------------------------------------------------- workload

class Model {
  constructor() {
    this.projects = [];
    this.tasks = [];
  }
  next() {
    if (this.projects.length === 0 || randomInt(10) === 0) {
      const id = randomUUID();
      return { name: "project.create", args: { id, name: `P-${id.slice(0, 6)}` }, onAck: () => this.projects.push(id) };
    }
    if (this.tasks.length === 0 || randomInt(3) === 0) {
      const id = randomUUID();
      const project_id = this.projects[randomInt(this.projects.length)];
      return { name: "task.create", args: { id, project_id, key: `K-${id}`, title: "t" }, onAck: () => this.tasks.push(id) };
    }
    const id = this.tasks[randomInt(this.tasks.length)];
    return { name: "task.rename", args: { id, title: `t-${randomInt(1e6)}` }, onAck: () => {} };
  }
  launch(supportDir) {
    const task_id = this.tasks[randomInt(this.tasks.length)];
    return {
      name: "launch.intent",
      args: {
        agent_id: randomUUID(),
        task_id,
        repository_id: `repo-${supportDir.length}`,
        workspace_id: randomUUID(),
        session_id: randomUUID(),
        runtime_id: randomUUID(),
        path: "/conformance/repo",
      },
      onAck: () => {},
    };
  }
}

async function send(host, item, sideEffects) {
  const meta = metaFor(item.name === "launch.intent" ? "session.create" : item.name, item.args);
  const body = item.name === "launch.intent" ? { op: "launch", args: item.args, meta, sideEffects } : { op: "command", name: item.name, args: item.args, meta };
  return { meta, body, reply: host.request(body) };
}

// ---------------------------------------------------------------- audit

function audit(supportDir, acks, sideEffects) {
  const db = new Database(storagePaths(supportDir).dbPath, { readonly: true });
  const v = { lost: [], receiptsWithoutState: [], eventsWithoutReceipt: 0, journaledEventViolations: 0, integrity: null, fkViolations: 0, spawnDuplicates: 0, spawnWithoutIntent: 0 };
  try {
    const receipt = db.prepare("SELECT * FROM command_receipts WHERE command_id = ?");
    const events = db.prepare("SELECT count(*) FROM events WHERE command_id = ?").pluck();
    const stateOf = {
      "project.create": db.prepare("SELECT 1 FROM projects WHERE id = json_extract(?, '$.id')"),
      "task.create": db.prepare("SELECT 1 FROM tasks WHERE id = json_extract(?, '$.id')"),
      "task.rename": db.prepare("SELECT 1 FROM tasks WHERE id = json_extract(?, '$.id') AND revision >= json_extract(?, '$.revision')"),
      "session.create": db.prepare("SELECT 1 FROM agents a JOIN sessions s ON s.agent_id = a.id WHERE a.id = json_extract(?, '$.agent_id') AND s.state = 'running'"),
    };
    // Audit 1: every acknowledged command has its receipt, its state change, and its events.
    for (const ack of acks) {
      const r = receipt.get(ack.command_id);
      const result = JSON.stringify(ack.result ?? {});
      const stateOk = r !== undefined && stateOf[ack.command_type].get(...(ack.command_type === "task.rename" ? [result, result] : [result])) !== undefined;
      if (r === undefined || r.command_type !== ack.command_type || r.input_hash !== ack.input_hash || !stateOk || events.get(ack.command_id) < 1) {
        v.lost.push(ack.command_id);
      }
    }
    // Audit 2: every receipt has its state and events; every command-scoped event has its receipt;
    // events a journaled command wrote before its terminal phase carry operation_id, not command_id.
    for (const r of db.prepare("SELECT * FROM command_receipts").all()) {
      const ok = events.get(r.command_id) >= 1 && stateOf[r.command_type].get(...(r.command_type === "task.rename" ? [r.result_json, r.result_json] : [r.result_json])) !== undefined;
      if (!ok) v.receiptsWithoutState.push(r.command_id);
    }
    v.eventsWithoutReceipt = db.prepare("SELECT count(*) FROM events e LEFT JOIN command_receipts r USING (command_id) WHERE e.command_id IS NOT NULL AND r.command_id IS NULL").pluck().get();
    v.journaledEventViolations = db
      .prepare(
        `SELECT count(*) FROM events e JOIN operations o ON o.id = e.operation_id
         WHERE (e.type <> 'agent.launched' AND e.command_id IS NOT NULL)
            OR (e.type = 'agent.launched' AND (e.command_id IS NOT o.command_id OR o.phase <> 'applied'))`,
      )
      .pluck()
      .get();
    // Audit 3.
    v.integrity = db.pragma("integrity_check", { simple: true });
    v.fkViolations = db.pragma("foreign_key_check").length;
    // Audit 5 (informational at 1.2; gates at 1.7): at most one spawn per (session_id, epoch),
    // and no spawn whose operation was not committed first.
    if (sideEffects && existsSync(sideEffects)) {
      const spawns = readFileSync(sideEffects, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const seen = new Set();
      const op = db.prepare("SELECT phase FROM operations WHERE id = ?");
      for (const s of spawns) {
        const key = `${s.session_id}:${s.epoch}`;
        if (seen.has(key)) v.spawnDuplicates += 1;
        seen.add(key);
        const row = op.get(s.operation_id);
        if (row === undefined || row.phase === "intended") v.spawnWithoutIntent += 1;
      }
    }
  } finally {
    db.close();
  }
  return v;
}

function clean(v) {
  return v.lost.length === 0 && v.receiptsWithoutState.length === 0 && v.eventsWithoutReceipt === 0 && v.journaledEventViolations === 0 && v.integrity === "ok" && v.fkViolations === 0 && v.spawnDuplicates === 0 && v.spawnWithoutIntent === 0;
}

// ---------------------------------------------------------------- fault trials

async function startHost(supportDir, fault) {
  const env = fault ? { KAIROS_FAULT: fault } : {};
  const host = forkHost({ supportDir, faultPoints: Boolean(fault) }, env);
  const ready = await host.ready;
  if (ready.event !== "ready") {
    throw new Error(`host did not start (${JSON.stringify(ready)}): ${host.stderr()}`);
  }
  return host;
}

async function stopHost(host) {
  await host.request({ op: "close" }).catch(() => {});
  await host.exited;
}

/** Retries every in-flight command with its original command_id; returns how each answered. */
async function retryInFlight(host, inFlight, acks, model) {
  const answers = [];
  for (const item of inFlight) {
    const value = await host.request(item.body);
    if ("pending" in value) {
      answers.push("pending");
      continue;
    }
    answers.push(value.replayed ? "replayed" : "fresh");
    acks.record({ command_id: item.meta.command_id, command_type: item.meta.command_type, input_hash: item.meta.input_hash, result: value.result });
    item.item.onAck();
    void model;
  }
  return answers;
}

async function seed(supportDir, model, acks) {
  const host = await startHost(supportDir, null);
  try {
    while (model.tasks.length < 3) {
      const item = model.next();
      const sent = await send(host, item);
      const value = await sent.reply;
      acks.record({ command_id: sent.meta.command_id, command_type: sent.meta.command_type, input_hash: sent.meta.input_hash, result: value.result });
      item.onAck();
    }
  } finally {
    await stopHost(host);
  }
}

async function pointTrials(point, trials) {
  const supportDir = newSupport(`point-${point}`);
  const acks = new AckLog(join(work, `acks-${point}.jsonl`));
  const sideEffects = join(work, `side-effects-${point}.jsonl`);
  const model = new Model();
  const journal = point.startsWith("J");
  await seed(supportDir, model, acks);
  const summary = { point, trials: 0, killed: 0, inFlightAnswers: {}, violations: [] };
  for (let t = 0; t < trials; t += 1) {
    const nth = randomInt(1, journal ? 4 : 12);
    const host = await startHost(supportDir, `${point}:${nth}`);
    const inFlight = [];
    for (let i = 0; i < 400; i += 1) {
      const item = journal ? model.launch(supportDir) : model.next();
      const sent = await send(host, item, sideEffects);
      try {
        const value = await sent.reply;
        if (!("pending" in value)) {
          acks.record({ command_id: sent.meta.command_id, command_type: sent.meta.command_type, input_hash: sent.meta.input_hash, result: value.result });
          item.onAck();
        }
      } catch (error) {
        if (error.code !== "HOST_EXIT") throw error;
        inFlight.push({ ...sent, item });
        break;
      }
    }
    const exit = await host.exited;
    if (!killedAtFault(exit)) {
      throw new Error(`${point}:${nth} never fired (exit ${exit.code})`);
    }
    summary.killed += 1;
    const restarted = await startHost(supportDir, null);
    const answers = await retryInFlight(restarted, inFlight, acks, model);
    for (const a of answers) summary.inFlightAnswers[a] = (summary.inFlightAnswers[a] ?? 0) + 1;
    // An in-flight command killed before COMMIT must run fresh; one killed after COMMIT must replay.
    for (const a of answers) {
      const expected = journal ? "pending" : ["F5", "F6"].includes(point) ? "replayed" : "fresh";
      if (point !== "F6" && a !== expected) summary.violations.push({ trial: t, kind: "in-flight", expected, got: a });
    }
    await stopHost(restarted);
    const trialAcks = acks.entries.slice(-50);
    const v = audit(supportDir, trialAcks, sideEffects);
    if (!clean(v)) summary.violations.push({ trial: t, ...v });
    summary.trials += 1;
  }
  const final = audit(supportDir, acks.entries, sideEffects);
  summary.acked = acks.entries.length;
  summary.final = final;
  if (!clean(final)) summary.violations.push({ trial: "final", ...final });
  acks.close();
  log(`${point}: ${summary.trials} trials, ${summary.acked} acked, ${summary.violations.length} violations`);
  return summary;
}

/** Every shipped migration plus two upgrade fixtures, numbered after the shipped head. */
function upgradeMigrations() {
  const dir = join(work, "migrations-upgrade");
  if (!existsSync(dir)) {
    mkdirSync(dir);
    writeUpgradeMigrations(dir, 2);
  }
  return dir;
}

async function migrationTrials(point, trials) {
  const summary = { point, trials: 0, killed: 0, violations: [] };
  const upgrade = upgradeMigrations();
  for (let t = 0; t < trials; t += 1) {
    const supportDir = newSupport(`${point}-${t}`);
    const first = await runHost({ supportDir });
    if (first.code !== 0) throw new Error(`v1 setup failed: ${first.stderr}`);
    const db = new Database(storagePaths(supportDir).dbPath);
    db.pragma("foreign_keys = ON");
    db.exec("INSERT INTO projects (id, name, created_at) VALUES ('p', 'P', 1); INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES ('t', 'p', 'K', 'T', 's', 'a', 1, 1);");
    db.close();
    const nth = point === "F7" ? 1 : randomInt(1, 3);
    const run = await runHost({ supportDir, migrationsDir: upgrade, faultPoints: true }, { KAIROS_FAULT: `${point}:${nth}` });
    if (!killedAtFault(run)) throw new Error(`${point}:${nth} never fired (${run.code})`);
    summary.killed += 1;
    const check = new Database(storagePaths(supportDir).dbPath, { readonly: true });
    const versions = check.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all();
    const integrity = check.pragma("integrity_check", { simple: true });
    const fk = check.pragma("foreign_key_check").length;
    const tasks = check.prepare("SELECT count(*) FROM tasks").pluck().get();
    check.close();
    // The pending migrations are HEAD + 1 and HEAD + 2; F8:1 dies inside the first, F7:1 and F8:2 after it.
    const expected = versionsThrough(point === "F7" || nth === 2 ? SHIPPED_VERSION + 1 : SHIPPED_VERSION);
    if (JSON.stringify(versions) !== JSON.stringify(expected) || integrity !== "ok" || fk !== 0 || tasks !== 1) {
      summary.violations.push({ trial: t, versions, expected, integrity, fk, tasks });
    }
    const restart = await runHost({ supportDir, migrationsDir: upgrade });
    if (restart.code !== 0) summary.violations.push({ trial: t, restart: restart.code });
    summary.trials += 1;
    rmSync(supportDir, { recursive: true, force: true });
  }
  log(`${point}: ${summary.trials} trials, ${summary.violations.length} violations`);
  return summary;
}

async function randomTrials(trials) {
  const supportDir = newSupport("random");
  const acks = new AckLog(join(work, "acks-random.jsonl"));
  const model = new Model();
  await seed(supportDir, model, acks);
  const summary = { point: "random", trials: 0, killed: 0, inFlight: 0, inFlightAnswers: {}, violations: [] };
  for (let t = 0; t < trials; t += 1) {
    const host = await startHost(supportDir, null);
    const pending = new Map();
    const killAt = Date.now() + randomInt(100, 1500);
    // 50 commands per second, not awaited: the writer queue absorbs them.
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (Date.now() >= killAt) {
          clearInterval(timer);
          host.child.kill("SIGKILL");
          resolve();
          return;
        }
        const item = model.next();
        void send(host, item).then((sent) => {
          pending.set(sent.meta.command_id, { ...sent, item });
          sent.reply.then(
            (value) => {
              pending.delete(sent.meta.command_id);
              acks.record({ command_id: sent.meta.command_id, command_type: sent.meta.command_type, input_hash: sent.meta.input_hash, result: value.result });
              item.onAck();
            },
            () => {},
          );
        });
      }, 20);
    });
    await host.exited;
    summary.killed += 1;
    // A rename may name a task whose create never committed; drop dependents from the retry.
    const inFlight = [...pending.values()];
    summary.inFlight += inFlight.length;
    const restarted = await startHost(supportDir, null);
    const ordered = [...inFlight.filter((x) => x.item.args.name !== undefined || x.meta.command_type === "project.create"), ...inFlight.filter((x) => x.meta.command_type === "task.create"), ...inFlight.filter((x) => x.meta.command_type === "task.rename")];
    for (const entry of ordered) {
      try {
        const [answer] = await retryInFlight(restarted, [entry], acks, model);
        summary.inFlightAnswers[answer] = (summary.inFlightAnswers[answer] ?? 0) + 1;
      } catch (error) {
        // A dependent whose parent was never created is refused, not lost: it was never acknowledged.
        if (error.code !== "S_CONSTRAINT") summary.violations.push({ trial: t, kind: "retry", code: error.code, message: error.message });
        summary.inFlightAnswers.refused = (summary.inFlightAnswers.refused ?? 0) + 1;
      }
    }
    await stopHost(restarted);
    const v = audit(supportDir, acks.entries.slice(-200), null);
    if (!clean(v)) summary.violations.push({ trial: t, ...v });
    summary.trials += 1;
  }
  const final = audit(supportDir, acks.entries, null);
  summary.acked = acks.entries.length;
  summary.final = final;
  if (!clean(final)) summary.violations.push({ trial: "final", ...final });
  acks.close();
  log(`random: ${summary.trials} trials, ${summary.acked} acked, ${summary.inFlight} in flight, ${summary.violations.length} violations`);
  return summary;
}

async function faults() {
  const results = [];
  for (const point of ["F1", "F2", "F3", "F4", "F5", "F6", "J1", "J2", "J3", "J4"]) results.push(await pointTrials(point, VOLUME.perPoint));
  for (const point of ["F7", "F8"]) results.push(await migrationTrials(point, VOLUME.perPoint));
  results.push(await randomTrials(VOLUME.random));
  const trials = results.reduce((n, r) => n + r.trials, 0);
  const violations = results.reduce((n, r) => n + r.violations.length, 0);
  const lost = results.reduce((n, r) => n + (r.final?.lost.length ?? 0), 0);
  const fk = results.reduce((n, r) => n + (r.final?.fkViolations ?? 0), 0);
  return { mode: "faults", trials, violations, acknowledgedStateLoss: lost, foreignKeyViolations: fk, pass: violations === 0, results };
}

// ---------------------------------------------------------------- cold starts (M5-C1)

async function coldStarts() {
  const supportDir = newSupport("cold");
  const ids = ["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "A11", "A12"];
  let passed = 0;
  const failures = [];
  for (let i = 0; i < VOLUME.coldStarts; i += 1) {
    const run = await runHost({ supportDir });
    const ready = run.lines.find((l) => l.event === "ready");
    const seen = new Set(ready?.report.assertions.filter((a) => a.ok).map((a) => a.id) ?? []);
    const s = ready?.health.settings;
    const ok =
      run.code === 0 && ids.every((id) => seen.has(id)) && s?.journal_mode === "wal" && s.synchronous === 2 && s.foreign_keys === 1 && s.fullfsync === FULLFSYNC && s.checkpoint_fullfsync === FULLFSYNC && s.busy_timeout === 5000 && s.sqlite_version === "3.53.4";
    if (ok) passed += 1;
    else failures.push({ i, code: run.code, stderr: run.stderr.slice(0, 500) });
  }
  log(`cold starts: ${passed}/${VOLUME.coldStarts}`);
  return { mode: "cold-starts", runs: VOLUME.coldStarts, passed, failures, pass: passed === VOLUME.coldStarts };
}

// ---------------------------------------------------------------- disk full (M5-C14)

function hdiutil(...argv) {
  return execFileSync("hdiutil", argv, { encoding: "utf8" });
}

function fill(dir) {
  const path = join(dir, "filler.bin");
  const chunk = Buffer.alloc(1 << 20);
  const fd = openSync(path, "w");
  try {
    for (;;) {
      try {
        writeSync(fd, chunk);
      } catch (error) {
        if (error.code !== "ENOSPC") throw error;
        break;
      }
    }
    const small = Buffer.alloc(4096);
    for (;;) {
      try {
        writeSync(fd, small);
      } catch (error) {
        if (error.code !== "ENOSPC") throw error;
        break;
      }
    }
    // On APFS the flush itself can need space and fail with ENOSPC on the full volume. That
    // is the state fill() exists to produce, and the filler is never read back. The trial
    // still requires SQLite to report S_FULL, so a volume that is not really full fails it.
    try {
      fsyncSync(fd);
    } catch (error) {
      if (error.code !== "ENOSPC") throw error;
    }
  } finally {
    closeSync(fd);
  }
  return path;
}

async function diskFullTrial(t) {
  const image = join(work, `full-${t}.dmg`);
  const mount = join(work, `full-${t}`);
  hdiutil("create", "-quiet", "-size", "64m", "-fs", "APFS", "-volname", `kai032full${t}`, "-ov", image);
  hdiutil("attach", "-quiet", "-nobrowse", "-owners", "on", "-mountpoint", mount, image);
  const result = { trial: t };
  try {
    const supportDir = join(mount, "support");
    mkdirSync(supportDir, { mode: 0o700 });
    const sideEffects = join(work, `full-side-effects-${t}.jsonl`);
    const model = new Model();
    const acks = new AckLog(join(work, `acks-full-${t}.jsonl`));
    const host = await startHost(supportDir, null);
    try {
      while (model.tasks.length < 3) {
        const item = model.next();
        const sent = await send(host, item);
        const value = await sent.reply;
        acks.record({ command_id: sent.meta.command_id, command_type: sent.meta.command_type, input_hash: sent.meta.input_hash, result: value.result });
        item.onAck();
      }
      const filler = fill(mount);
      // SQLite may still commit into WAL frames it already allocated, so drive plain commands
      // until the first SQLITE_FULL; from then on the disk is full for SQLite.
      result.plain = [];
      for (let i = 0; i < 500; i += 1) {
        const item = model.next();
        const sent = await send(host, item);
        const answer = await sent.reply.then(
          (value) => {
            acks.record({ command_id: sent.meta.command_id, command_type: sent.meta.command_type, input_hash: sent.meta.input_hash, result: value.result });
            item.onAck();
            return "ok";
          },
          (e) => e.code,
        );
        result.plain.push(answer);
        if (answer !== "ok") break;
      }
      // A journaled command on the full disk: its intent must fail, so no external call starts.
      const launch = await send(host, model.launch(supportDir), sideEffects);
      result.launch = await launch.reply.then(() => "committed", (e) => e.code);
      result.sideEffects = existsSync(sideEffects) ? readFileSync(sideEffects, "utf8").split("\n").filter(Boolean).length : 0;
      unlinkSync(filler);
      // The next command succeeds after space is freed.
      const after = await send(host, { name: "project.create", args: { id: randomUUID(), name: "after" }, onAck: () => {} });
      result.afterFree = await after.reply.then(() => "ok", (e) => e.code);
    } finally {
      await stopHost(host);
    }
    const v = audit(supportDir, acks.entries, sideEffects);
    result.audit = v;
    acks.close();
    result.okBeforeFull = result.plain.filter((a) => a === "ok").length;
    result.plain = result.plain.at(-1);
    result.pass = result.launch === "S_FULL" && result.plain === "S_FULL" && result.sideEffects === 0 && result.afterFree === "ok" && clean(v);
  } finally {
    hdiutil("detach", "-quiet", "-force", mount);
    rmSync(image, { force: true });
  }
  return result;
}

async function diskFull() {
  if (process.platform !== "darwin") return { mode: "disk-full", skipped: "macOS hdiutil only (Phase P)", pass: true };
  const trials = [];
  for (let t = 0; t < VOLUME.diskFull; t += 1) {
    // A driver crash in one trial becomes a failed row with its reason, not a run with no JSON.
    trials.push(await diskFullTrial(t).catch((error) => ({ trial: t, pass: false, error: `${error.code ?? error.name}: ${error.message}` })));
    const r = trials.at(-1);
    log(`disk full ${t}: ${r.pass ? "pass" : "FAIL"} ${r.error ? `error=${r.error}` : `launch=${r.launch} last=${r.plain} okBeforeFull=${r.okBeforeFull}`}`);
  }
  const passed = trials.filter((t) => t.pass).length;
  return { mode: "disk-full", runs: trials.length, passed, trials, pass: passed === trials.length };
}

// ---------------------------------------------------------------- main

const commit = (() => {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
})();
const startedAt = new Date().toISOString();
const report = { suite: "storage", commit, startedAt, quick, platform: process.platform, node: process.version, sections: [] };
try {
  if (mode === "cold-starts" || mode === "all") report.sections.push(await coldStarts());
  if (mode === "faults" || mode === "all") report.sections.push(await faults());
  if (mode === "disk-full" || mode === "all") report.sections.push(await diskFull());
  report.finishedAt = new Date().toISOString();
  report.pass = report.sections.length > 0 && report.sections.every((s) => s.pass);
} finally {
  rmSync(work, { recursive: true, force: true });
}
const text = `${JSON.stringify(report, null, 2)}\n`;
if (out) writeFileSync(out, text);
process.stdout.write(quick ? `${JSON.stringify({ pass: report.pass, sections: report.sections.map((s) => ({ mode: s.mode, pass: s.pass, trials: s.trials ?? s.runs, violations: s.violations, detail: (s.results ?? s.trials ?? []).filter?.((r) => r.violations?.length || r.pass === false) })) })}\n` : text);
process.exit(report.pass ? 0 : 1);
