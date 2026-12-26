#!/usr/bin/env node
// Child process of the J1-J4 journal fault suite (M5 section 9, outline 2.5, KAI-061). It runs
// kairosd's launch pipeline on real storage workers, real Git in a scratch repository, and a PTY
// host whose spawns and running set live in fsynced files, so the side-effect counter and the
// host's state survive a SIGKILL of this process, as a real kairos-pty outlives kairosd.
//
//   node journal-host.mjs '<json config>'
//   config: { stage: "arm" | "restart", support, hostDir, repo, migrationsDir, kind: "create" | "resume",
//             fault?: "J2:3", body?: <the armed command's body, for restart> }
//
// "arm" seeds the store, sets up a resume if asked, then arms KAIROS_FAULT right before the target
// command (armFaults resets the hit count, so setup never counts). "restart" runs startup recovery,
// retries the same command_id, and audits. Every answer goes to stdout as one JSON line at once.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { armFaults, faultHits, openStorage, uuidv7 } from "@kairos/storage";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { inputHash } from "../dist/state.js";
import { MACHINE, TEST_MODULE } from "../test/identity-helpers.mjs";
import { makePipeline } from "../test/launch-helpers.mjs";

const config = JSON.parse(process.argv[2]);
const emit = (line) => writeSync(1, `${JSON.stringify(line)}\n`);

function fsyncWrite(path, text, flag) {
  const fd = openSync(path, flag, 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A PTY host that outlives this process. Every spawn is appended (fsynced) before it "runs". */
function durableHost(dir, storage, stage) {
  const spawns = join(dir, "spawns.jsonl");
  const running = join(dir, "running.json");
  const read = () => (existsSync(running) ? JSON.parse(readFileSync(running, "utf8")) : {});
  const write = (map) => {
    fsyncWrite(`${running}.tmp`, JSON.stringify(map), "w");
    renameSync(`${running}.tmp`, running);
  };
  return {
    reachable: true,
    clear: () => write({}),
    port: {
      async spawn(body) {
        // Audit 5: an external call needs a committed `applying` operation for its session.
        const applying = await storage.query("test.all", { sql: "SELECT count(*) AS n FROM operations WHERE resource_id = ? AND kind IN ('session.spawn', 'session.resume') AND phase = 'applying'", params: [body.session_id] });
        fsyncWrite(spawns, `${JSON.stringify({ session_id: body.session_id, runtime_epoch: body.runtime_epoch, stage: stage.now, applying: applying[0].n })}\n`, "a");
        const map = read();
        map[`${body.session_id}/${body.runtime_epoch}`] = { session_id: body.session_id, runtime_epoch: body.runtime_epoch, state: "running", lease_gen: 1, exit: null };
        write(map);
        return { ok: true, body: { state: "running" } };
      },
      async list() {
        return Object.values(read());
      },
    },
  };
}

const storage = await openStorage({
  supportDir: config.support,
  lock: { path: join(config.support, "run", "kairosd.lock"), acquiredAt: Date.now() },
  appVersion: "journal-faults",
  handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE, LAUNCH_HANDLER_MODULE],
  migrationsDir: config.migrationsDir,
});
const stage = { now: config.stage };
const host = durableHost(config.hostDir, storage, stage);
const { pipeline } = makePipeline({ storage, dir: config.support }, { host, installId: "install-journal-faults" });

/** Sends one command; emits an acknowledgment line for any answer the client would receive. */
async function send(kind, body) {
  try {
    const answer = kind === "resume" ? await pipeline.resume(body, "cli") : await pipeline.create(body, "cli");
    emit({ type: "answer", kind, command_id: body.command_id, ok: true, body: answer });
    return answer;
  } catch (error) {
    const e = error.error ?? { code: "E_INTERNAL", message: error.message };
    emit({ type: "answer", kind, command_id: body.command_id, ok: false, code: e.code, receipt: e.details?.receipt ?? null });
    return null;
  }
}

async function domain(name, args) {
  const meta = { command_id: uuidv7(), command_type: name, input_hash: createHash("sha256").update(JSON.stringify(args)).digest("hex"), client_role: "test" };
  const { result } = await storage.command(name, args, meta);
  emit({ type: "answer", kind: name, command_id: meta.command_id, ok: true, body: result, receipt: { command_id: meta.command_id } });
  return result;
}

// The PTY host here is a stand-in, so this command never starts; it only has to be a program of every system.
const createBody = (taskId) => ({ command_id: uuidv7(), task_id: taskId, agent_id: null, provider: "generic", provider_options: { argv: [process.execPath, "-e", "process.stdin.pipe(process.stdout)"] }, cols: 80, rows: 24 });

if (config.stage === "arm") {
  const project = await domain("project.create", { name: "Journal faults" });
  await domain("project.add_repository", { project_id: project.project_id, repository: { machine_id: MACHINE, common_dir: config.repo.commonDir, primary_path: config.repo.primary } });
  const task = await domain("task.create", { project_id: project.project_id, title: "Journal fault trial" });
  let target;
  if (config.kind === "resume") {
    const created = await send("create", createBody(task.task_id));
    if (created === null) throw new Error("resume setup: the first launch failed");
    // The host loses the runtime; only an explicit resume may start the next generation.
    await storage.apply("session.trigger", { session_id: created.session_id, runtime_epoch: created.runtime_epoch, trigger: { kind: "host_lost" } });
    host.clear();
    target = { command_id: uuidv7(), session_id: created.session_id };
  } else {
    target = createBody(task.task_id);
  }
  emit({ type: "target", kind: config.kind, body: target, task_id: task.task_id });
  stage.now = "armed";
  armFaults(true, config.fault);
  await send(config.kind, target);
  emit({ type: "hits", hits: faultHits() });
} else {
  // Startup: recover every open launch first (M1 step 7), then the client retries the same command.
  stage.now = "recover";
  const recovered = await pipeline.recover();
  emit({ type: "recovered", operations: recovered.length });
  stage.now = "retry";
  await send(config.kind, config.body);
  const all = (sql, ...params) => storage.query("test.all", { sql, params });
  emit({
    type: "audit",
    receipts: await all("SELECT command_id, command_type, input_hash, result_json FROM command_receipts"),
    open: await all("SELECT id, kind, phase, step FROM operations WHERE phase IN ('intended', 'applying', 'compensating')"),
    review: await all("SELECT id, kind, step FROM operations WHERE phase = 'review'"),
    operations: await all("SELECT id, kind, phase, command_id, resource_id, parent_id FROM operations"),
    receipt_before_end: (await all("SELECT count(*) AS n FROM command_receipts r JOIN operations o ON o.command_id = r.command_id WHERE o.phase IN ('intended', 'applying', 'compensating')"))[0].n,
    integrity: (await all("PRAGMA integrity_check")).map((r) => Object.values(r)[0]),
    foreign_keys: (await all("PRAGMA foreign_key_check")).length,
    agents: await all("SELECT id, task_id FROM agents"),
    sessions: await all("SELECT id, agent_id, epoch, state FROM sessions"),
    workspaces: await all("SELECT id, state, immutable_path FROM workspaces WHERE kind = 'linked'"),
    expected_hash: inputHash(config.body),
  });
}
await storage.close();
