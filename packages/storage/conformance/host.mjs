#!/usr/bin/env node
// Storage host: a stand-in for kairosd's startup steps 1 and 4 and its request handler, so
// outline 1.2 can run M5's gate before M1 exists (KAI032-AP2). It never imports packages/ksp.
//
// Config: KAIROS_HOST_CONFIG='{"supportDir": "...", "migrationsDir"?: "...", "faultPoints"?: true,
//          "testSeams"?: {...}}'. Fault points come from KAIROS_FAULT (M5 section 9).
// stdout: one JSON line per startup trace event, then {"event":"ready"} or {"event":"exit"}.
// IPC (when forked): {id, op, ...} requests; replies {id, ok, value|error}.
// Exit codes follow M1 section 5.1: 20 already running, 22 data error, 70 internal error.
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { armFaults, faultPoint, openStorage, StorageError } from "@kairos/storage";

const DATA_ERRORS = new Set(["S_ASSERT", "S_SCHEMA", "S_CORRUPT", "S_IO", "S_FULL"]);
const config = JSON.parse(process.env.KAIROS_HOST_CONFIG ?? "{}");
const line = (record) => process.stdout.write(`${JSON.stringify({ ...record, at: Date.now(), pid: process.pid })}\n`);

function exit(code, error) {
  line({ event: "exit", code, error: error ? { code: error.code, message: error.message, details: error.details } : null });
  process.exitCode = code;
  // Let stdout drain; IPC closes with the process.
  setImmediate(() => process.exit(code));
}

// Step 1: the singleton lock, by M1 section 3's mechanism. Only this code opens the file.
const runDir = join(config.supportDir, "run");
mkdirSync(runDir, { recursive: true, mode: 0o700 });
const lockPath = join(runDir, "kairosd.lock");
let lock;
try {
  lock = new Database(lockPath, { timeout: 0 });
  lock.pragma("locking_mode=EXCLUSIVE");
  lock.exec("BEGIN EXCLUSIVE");
} catch (error) {
  if (String(error?.code).startsWith("SQLITE_BUSY")) {
    line({ event: "trace", name: "lock.busy", detail: { lockPath } });
    exit(20, null);
  } else {
    exit(70, error);
  }
}

if (lock !== undefined && lock.inTransaction) {
  const acquiredAt = Date.now();
  line({ event: "trace", name: "lock.acquired", detail: { lockPath } });
  armFaults(config.faultPoints === true);
  let storage;
  try {
    storage = await openStorage({
      supportDir: config.supportDir,
      lock: { path: lockPath, acquiredAt },
      appVersion: config.appVersion ?? "0.0.0-test",
      handlerModules: [pathToFileURL(join(import.meta.dirname, "../test/fixtures/handlers.mjs")).href, ...(config.handlerModules ?? [])],
      ...(config.migrationsDir ? { migrationsDir: config.migrationsDir } : {}),
      ...(config.faultPoints ? { faultPoints: true } : {}),
      ...(config.testSeams ? { testSeams: config.testSeams } : {}),
      trace: (name, detail, at) => line({ event: "trace", name, detail, traceAt: at }),
    });
  } catch (error) {
    exit(error instanceof StorageError && DATA_ERRORS.has(error.code) ? 22 : 70, error);
  }
  if (storage !== undefined) {
    const health = await storage.health();
    line({ event: "ready", report: storage.report, health });
    serve(storage);
  }
}

/** Appends one fsynced line: the fake external side effect for J trials (M5 section 9 audit 5). */
function sideEffect(path, record) {
  appendFileSync(path, `${JSON.stringify(record)}\n`);
  const fd = openSync(path, "r+"); // Windows flushes only through a handle that may write.
  fsyncSync(fd);
  closeSync(fd);
}

async function launch(storage, { args, meta, sideEffects }) {
  // A retry that meets an open operation only waits on it (section 6.3 rule 4). Driving it again
  // is recovery's job (outline 1.7), so this stand-in answers pending and runs nothing.
  const retry = (await storage.openOperations()).some((op) => op.command_id === meta.command_id);
  const intent = await storage.command("launch.intent", args, meta);
  if (!("pending" in intent) || retry) {
    return intent;
  }
  const parent = intent.pending.operation_id;
  const child = (await storage.openOperations()).find((op) => op.parent_id === parent)?.id;
  if (child === undefined) {
    throw new StorageError("S_CONSTRAINT", `launch ${parent} has no open session.spawn child`);
  }
  faultPoint("J1");
  await storage.apply("launch.applying", { parent, child });
  faultPoint("J2");
  sideEffect(sideEffects, { op: "pty.spawn", session_id: args.session_id, epoch: 1, operation_id: child });
  faultPoint("J3");
  await storage.apply("launch.spawned", { child, session_id: args.session_id });
  faultPoint("J4");
  const finished = await storage.apply("launch.finish", { parent, agent_id: args.agent_id, session_id: args.session_id });
  return { result: finished.result, events: finished.events, replayed: false };
}

function serve(storage) {
  if (typeof process.send !== "function") {
    void storage.close().then(() => exit(0, null));
    return;
  }
  process.on("message", async (request) => {
    let reply;
    try {
      let value;
      switch (request.op) {
        case "command":
          value = await storage.command(request.name, request.args, request.meta);
          break;
        case "apply":
          value = await storage.apply(request.name, request.args);
          break;
        case "query":
          value = await storage.query(request.name, request.params);
          break;
        case "health":
          value = await storage.health();
          break;
        case "launch":
          value = await launch(storage, request);
          break;
        case "close":
          await storage.close();
          value = null;
          break;
        default:
          throw new StorageError("S_CONSTRAINT", `unknown op ${request.op}`);
      }
      reply = { id: request.id, ok: true, value };
    } catch (error) {
      reply = { id: request.id, ok: false, error: { code: error.code, message: error.message, details: error.details } };
    }
    process.send(reply, () => {
      faultPoint("F6");
      if (request.op === "close") {
        exit(0, null);
      }
    });
  });
}
