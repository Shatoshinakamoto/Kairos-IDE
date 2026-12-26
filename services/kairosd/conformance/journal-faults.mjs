#!/usr/bin/env node
// Outline 2.5 gate (KAI-061): M5 section 9's J1-J4 fault points on the operation journal, with
// M5-C12 and M5-C13's audits. Heavy at full volume: run only through `pnpm run heavy`.
//
//   node services/kairosd/conformance/journal-faults.mjs [--quick] [--per-point <n>] [--out <file.json>]
//
// Each trial: a fresh support directory and scratch repository; a child (journal-host.mjs) seeds,
// optionally sets up a resume, then arms KAIROS_FAULT=<J point>:<nth> right before session.create
// or session.resume, so the child SIGKILLs itself between journal phases. A second child is the
// restart: startup recovery, then the client's retry with the same command_id, then the audit.
// The driver records every acknowledgment it receives in an fsynced log before it restarts.
//
// Audits (M5 section 9): 1 every acknowledged command has its receipt with the acknowledged result;
// 2 no receipt before its operation is terminal; 3 integrity_check ok, foreign_key_check 0 rows;
// 4 every operation terminal or in review; 5 at most one pty.spawn per (session_id, epoch), none
// without a committed applying operation, none after the restart, and no worktree without a row.
// Volume: 100 trials per point (400, M5-C12/C13); --quick runs every (point, kind, nth) once.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";
import { migrationsWithPending } from "../test/migrations-pending.mjs";

const HOST = fileURLToPath(new URL("./journal-host.mjs", import.meta.url));
const args = process.argv.slice(2);
const quick = args.includes("--quick");
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const perPoint = Number(flag("--per-point") ?? 100);
const out = flag("--out");
const log = (...parts) => process.stderr.write(`${new Date().toISOString()} ${parts.join(" ")}\n`);

// Heavy jobs are capped at 60 minutes (project machine-safety rule).
setTimeout(() => {
  log("aborting: 60-minute heavy-job cap reached");
  process.exit(124);
}, 60 * 60_000).unref();

// Seeded PRNG (mulberry32) so a run is reproducible from its seed.
const seed = Number(flag("--seed") ?? 20261202);
let state = seed >>> 0;
const random = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// Real paths, as Git reports them: a /var vs /private/var mismatch sends provisioning to review.
const work = mkdtempSync(join(realpathSync(tmpdir()), "kairos-journal-faults-"));
const migrations = migrationsWithPending();
const acks = join(work, "acks.jsonl");

function child(config, fault) {
  const env = { ...process.env };
  delete env.KAIROS_FAULT;
  const run = spawnSync(process.execPath, [HOST, JSON.stringify({ ...config, fault })], { encoding: "utf8", env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
  const lines = run.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { lines, signal: run.signal, status: run.status, stderr: run.stderr };
}

/** The driver's acknowledgment log: every answer that carries a receipt, fsynced before restart. */
function record(trial, lines) {
  const fd = openSync(acks, "a");
  try {
    for (const line of lines) {
      if (line.type !== "answer") continue;
      const receipt = line.ok ? (line.body?.receipt ?? line.receipt) : line.receipt;
      if (receipt === null || receipt === undefined) continue;
      writeSync(fd, `${JSON.stringify({ trial, command_id: line.command_id, kind: line.kind, ok: line.ok, code: line.code ?? null, body: line.ok ? line.body : null })}\n`);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function trial(n, point, kind, nth) {
  const dir = join(work, `t${n}`);
  mkdirSync(dir, { recursive: true });
  const support = join(dir, "support");
  const hostDir = join(dir, "host");
  mkdirSync(support, { recursive: true, mode: 0o700 });
  mkdirSync(hostDir, { recursive: true });
  const repo = makeRepo(dir);
  const base = { support, hostDir, repo, migrationsDir: migrations.dir, kind };
  const armed = child({ ...base, stage: "arm" }, `${point}:${nth}`);
  const target = armed.lines.find((l) => l.type === "target");
  if (target === undefined) throw new Error(`trial ${n} setup failed (status ${armed.status}, ${armed.signal}): ${armed.stderr.slice(-2000)}`);
  record(n, armed.lines);
  // Windows tells no signal: a process that ends itself this way just has code 1. An error would have
  // printed something, and a child that came past its fault point has said how often it reached it.
  const killed = armed.signal === "SIGKILL"
    || (IS_WINDOWS && armed.status === 1 && armed.stderr === "" && !armed.lines.some((l) => l.type === "hits"));
  if (!killed && armed.status !== 0) throw new Error(`trial ${n} armed run exited ${armed.status}: ${armed.stderr.slice(-2000)}`);
  const restart = child({ ...base, stage: "restart", body: target.body });
  if (restart.status !== 0) throw new Error(`trial ${n} restart exited ${restart.status} ${restart.signal}: ${restart.stderr.slice(-2000)}`);
  record(n, restart.lines);
  const audit = restart.lines.find((l) => l.type === "audit");
  const retry = restart.lines.filter((l) => l.type === "answer").at(-1);
  const spawns = existsSync(join(hostDir, "spawns.jsonl")) ? readFileSync(join(hostDir, "spawns.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const worktrees = execFileSync("git", ["-C", repo.primary, "worktree", "list", "--porcelain"], { encoding: "utf8" }).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => normalize(l.slice(9))).filter((p) => p !== repo.primary);
  const acked = readFileSync(acks, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((a) => a.trial === n);

  const violations = [];
  // Audit 1: no acknowledged state loss.
  const receipts = new Map(audit.receipts.map((r) => [r.command_id, r]));
  for (const ack of acked) {
    const r = receipts.get(ack.command_id);
    if (r === undefined) { violations.push(`audit1: acknowledged ${ack.kind} ${ack.command_id} has no receipt`); continue; }
    if (ack.ok && ack.kind.startsWith("session")) continue; // checked below against state
    const result = JSON.parse(r.result_json);
    if (ack.ok && ack.kind === "create") {
      if (!audit.sessions.some((s) => s.id === ack.body.session_id)) violations.push(`audit1: acknowledged session ${ack.body.session_id} is missing`);
      if (!audit.agents.some((a) => a.id === ack.body.agent_id)) violations.push(`audit1: acknowledged agent ${ack.body.agent_id} is missing`);
      if (result.session_id !== ack.body.session_id) violations.push("audit1: receipt and acknowledgment differ");
    }
    if (!ack.ok && result.error?.code !== ack.code) violations.push(`audit1: receipt ${result.error?.code} differs from acknowledged ${ack.code}`);
  }
  // Audit 2: a journaled command's receipt commits only with its terminal phase.
  if (audit.receipt_before_end !== 0) violations.push(`audit2: ${audit.receipt_before_end} receipts before their operation ended`);
  // Audit 3.
  if (audit.integrity.length !== 1 || audit.integrity[0] !== "ok") violations.push(`audit3: integrity_check ${audit.integrity.join("; ")}`);
  if (audit.foreign_keys !== 0) violations.push(`audit3: ${audit.foreign_keys} foreign key violations`);
  // Audit 4: every operation terminal or in review after startup recovery. A child still `intended`
  // under a parent in review never started; the parent's review holds it for the human decision.
  const byId = new Map(audit.operations.map((o) => [o.id, o]));
  const held = (o) => o.phase === "intended" && o.parent_id !== null && byId.get(o.parent_id)?.phase === "review";
  const loose = audit.open.filter((o) => !held(byId.get(o.id)));
  if (loose.length !== 0) violations.push(`audit4: open operations ${JSON.stringify(loose)}`);
  // Audit 5: the side-effect counter.
  const perKey = new Map();
  for (const s of spawns) perKey.set(`${s.session_id}/${s.runtime_epoch}`, (perKey.get(`${s.session_id}/${s.runtime_epoch}`) ?? 0) + 1);
  for (const [key, count] of perKey) if (count > 1) violations.push(`audit5: ${count} spawns for ${key}`);
  for (const s of spawns) {
    if (s.applying < 1) violations.push(`audit5: a spawn for ${s.session_id} without a committed applying operation`);
    if (s.stage === "recover" || s.stage === "retry") violations.push(`audit5: an automatic spawn after restart (${s.stage})`);
  }
  const rowPaths = new Set(audit.workspaces.map((w) => w.immutable_path));
  for (const path of worktrees) if (!rowPaths.has(path)) violations.push(`audit5: worktree ${path} has no workspace row`);
  // No duplicate agents: one agent per launch command (resume adds none).
  if (audit.agents.length > 1) violations.push(`duplicate agents: ${audit.agents.length}`);
  // The retry learns the outcome: never left in progress after the restart.
  // A launch in review keeps answering E_IN_PROGRESS until a human resolves it (M4 section 7.3 rule 5).
  if (retry === undefined || (!retry.ok && retry.code === "E_HOST_LOST") || (!retry.ok && retry.code === "E_IN_PROGRESS" && audit.review.length === 0)) violations.push(`retry did not learn an outcome: ${JSON.stringify(retry)}`);

  const hits = armed.lines.find((l) => l.type === "hits")?.hits ?? null;
  removeFolder(dir);
  return {
    n, point, kind, nth, killed, hits,
    outcome: retry?.ok ? "applied" : retry?.code ?? "none",
    review: audit.review.length,
    spawns: spawns.length,
    recovered: restart.lines.find((l) => l.type === "recovered")?.operations ?? 0,
    violations,
  };
}

// Calibrate: how many times each point is reached by one unkilled command of each kind.
const PLAN = [["J1", "create"], ["J1", "resume"], ["J2", "create"], ["J2", "resume"], ["J3", "create"], ["J3", "resume"], ["J4", "create"]];
const calls = new Map();
let n = 0;
for (const [point, kind] of PLAN) {
  const dry = trial(n++, point, kind, 1_000_000);
  if (dry.violations.length > 0) throw new Error(`calibration ${point}/${kind} failed its audit: ${dry.violations.join("; ")}`);
  if (!(dry.hits >= 1)) throw new Error(`calibration: ${point} is never reached by ${kind}`);
  calls.set(`${point}/${kind}`, dry.hits);
  log(`calibrated ${point}/${kind}: reached ${dry.hits}x per command`);
}

const trials = [];
if (quick) {
  for (const [point, kind] of PLAN) for (let nth = 1; nth <= calls.get(`${point}/${kind}`); nth += 1) trials.push([point, kind, nth]);
} else {
  for (const point of ["J1", "J2", "J3", "J4"]) {
    const kinds = PLAN.filter(([p]) => p === point).map(([, k]) => k);
    for (let i = 0; i < perPoint; i += 1) {
      const kind = kinds[i % kinds.length];
      trials.push([point, kind, 1 + Math.floor(random() * calls.get(`${point}/${kind}`))]);
    }
  }
}

const started = Date.now();
const results = [];
for (const [point, kind, nth] of trials) {
  const r = trial(n++, point, kind, nth);
  results.push(r);
  if (r.violations.length > 0 || !r.killed) log(`trial ${r.n} ${point}:${nth} ${kind}: killed=${r.killed} ${r.violations.join("; ")}`);
  if (results.length % 25 === 0) log(`${results.length}/${trials.length} trials`);
}

const summary = {
  suite: "journal-faults",
  seed,
  mode: quick ? "quick" : "full",
  calibrated: Object.fromEntries(calls),
  trials: results.length,
  killed: results.filter((r) => r.killed).length,
  by_point: Object.fromEntries(["J1", "J2", "J3", "J4"].map((p) => {
    const rs = results.filter((r) => r.point === p);
    const outcomes = {};
    for (const r of rs) outcomes[`${r.kind}:${r.outcome}`] = (outcomes[`${r.kind}:${r.outcome}`] ?? 0) + 1;
    return [p, { trials: rs.length, killed: rs.filter((r) => r.killed).length, outcomes, review: rs.reduce((s, r) => s + r.review, 0), spawns: rs.reduce((s, r) => s + r.spawns, 0) }];
  })),
  violations: results.flatMap((r) => r.violations.map((v) => `trial ${r.n} ${r.point}:${r.nth} ${r.kind}: ${v}`)),
  seconds: Math.round((Date.now() - started) / 1000),
};
const text = JSON.stringify(summary, null, 2);
if (out) writeFileSync(out, `${text}\n`);
process.stdout.write(`${text}\n`);
migrations.cleanup();
removeFolder(work);
process.exit(summary.violations.length === 0 && summary.killed === summary.trials ? 0 : 1);
