// M11 section 10: M11-C1, C2, C3, C4 (package level), C5, C10 on the real storage workers.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { FileArtifactSink, ReportEngine, generate } from "@kairos/reports";
import { openReportsStore } from "./helpers.mjs";

const CANARY = "CANARY-7f3e";
const AT = Date.parse("2026-12-01T15:00:00Z");
const sha = (s) => createHash("sha256").update(s).digest("hex");
let store;
let seeded;
let artifacts;
let results;

const uuid7 = () => {
  const hex = Date.now().toString(16).padStart(12, "0");
  const r = randomUUID().replace(/-/g, "");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${r.slice(13, 16)}-8${r.slice(17, 20)}-${r.slice(20, 32)}`;
};

function startArgs(kind, extra = {}) {
  return { id: uuid7(), kind, scope_type: "all", scope_id: null, period_from: AT - 86_400_000, period_to: AT + 86_400_000, params_json: "{}", trigger: "on_demand", schedule_id: null, message: "queued", ...extra };
}

function result(suite, labels, measurements, recordedAt = "2026-12-01T03:00:00.000Z") {
  return {
    schemaVersion: 1, suite, commit: "a".repeat(40), recordedAt,
    platform: { os: "darwin", osVersion: "25.6.0", arch: "arm64", lane: "local", proxyFor: null, runtime: { node: "24.24.0", electron: null } },
    hardware: { model: "Mac16,8", cpu: "Apple M4 Pro", logicalCores: 14, memoryBytes: 25769803776, gpu: null, displayRefreshHz: 60 },
    powerMode: { source: "ac", profile: null }, fixtureDigest: `sha256:${"0".repeat(64)}`,
    variance: { method: "cv", sampleCount: 3, value: 0.02 }, measurements, labels,
  };
}

before(async () => {
  store = await openReportsStore();
  seeded = await store.apply("test.seed", { at: AT, canary: CANARY });
  artifacts = mkdtempSync(join(tmpdir(), "kairos-report-artifacts-"));
  results = mkdtempSync(join(tmpdir(), "kairos-report-results-"));
  mkdirSync(join(results, "latency"));
  for (const sessions of ["1", "10", "30"]) {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1 + Number(sessions));
    writeFileSync(join(results, "latency", `2026-12-01-local-aaaaaaa-s${sessions}.json`), JSON.stringify(result("latency", { sessions, disposition: "proxy" }, [
      { name: "input_to_echo", unit: "ms", samples }, { name: "event_to_display", unit: "ms", samples },
      { name: "reconnect_to_usable", unit: "ms", samples }, { name: "snapshot_install", unit: "ms", samples },
    ])));
  }
  writeFileSync(join(results, "latency", "broken.json"), "{ not json");
  mkdirSync(join(results, "budget-suite"));
  writeFileSync(join(results, "budget-suite", "2026-12-01-local-aaaaaaa.json"), JSON.stringify(result("budget-suite", {}, [
    { name: "idle_cpu_30", unit: "%", samples: [2.1, 2.2], labels: { row: "idle-cpu", check: "idle-cpu-30", budget: "3", statistic: "mean", value: "2.15", disposition: "met", unit: "%", source: "budget-idle-cpu/x.json", sourceSha256: "f".repeat(64), quietState: "busy" } },
  ])));
});

after(async () => {
  await store?.close();
  rmSync(artifacts, { recursive: true, force: true });
  rmSync(results, { recursive: true, force: true });
});

function engine(extra = {}) {
  return new ReportEngine({
    storage: store.storage,
    sink: new FileArtifactSink(artifacts),
    resultsRoot: () => results,
    kairosCommit: "b".repeat(40),
    transcripts: null,
    ...extra,
  });
}

async function run(kind, extra = {}) {
  const started = await store.apply("reports.start", startArgs(kind, extra));
  assert.equal(started.existing, false);
  const row = await store.query("reports.get", { id: started.report.id });
  const e = engine();
  e.submit(row);
  await e.idle();
  return store.query("reports.get", { id: row.id });
}

test("M11-C1: every kind completes and writes Markdown and JSON whose hashes match the row", async () => {
  for (const kind of ["user", "token_usage", "performance", "latency"]) {
    const row = await run(kind);
    assert.equal(row.phase, "completed", `${kind}: ${row.error}`);
    const md = readFileSync(row.artifact_path, "utf8");
    const json = readFileSync(row.artifact_path.replace(/\.md$/, ".json"), "utf8");
    assert.equal(sha(md), row.artifact_sha256);
    assert.equal(sha(json), row.data_sha256);
    assert.equal(Buffer.byteLength(md), row.artifact_bytes);
    const doc = JSON.parse(json);
    assert.equal(doc.schema, "kairos.report.v1");
    assert.equal(doc.kind, kind);
    assert.deepEqual(JSON.parse(row.provenance_json), doc.provenance);
  }
});

test("R3: the user report counts activity, verified vs claimed completions, attention, and tokens", async () => {
  const row = await run("user");
  const doc = JSON.parse(readFileSync(row.artifact_path.replace(/\.md$/, ".json"), "utf8"));
  const t = doc.data.totals;
  assert.equal(t.tasks, 1);
  assert.equal(t.agents_launched, 1);
  assert.equal(t.sessions_started, 1);
  assert.equal(t.completions_verified, 1);
  assert.equal(t.completions_claimed, 1);
  assert.equal(t.attention_raised, 1);
  assert.equal(t.attention_open, 1);
  assert.equal(t.tokens.estimated_input_tokens, 1000 + 600);
  // Claude: reported input = input + cached (M10 section 4).
  assert.equal(t.tokens.reported_input_tokens, 1000);
  assert.equal(t.tokens.reported_output_tokens, 50);
  assert.equal(t.tokens.launches, 1);
  assert.equal(doc.data.projects[0].name, "Reports");
  assert.equal(doc.data.tasks[0].completions.map((c) => c.evidence).sort().join(","), "claimed,verified");
  assert.equal(doc.data.days.length >= 1, true);
  const md = readFileSync(row.artifact_path, "utf8");
  assert.match(md, /REP-001: Build reports/);
  assert.match(md, /Completions claimed \(unverified\)/);
});

test("R3: a task scope covers only that task; an unknown scope is refused before any row", async () => {
  const row = await run("user", { scope_type: "task", scope_id: seeded.task_id });
  assert.equal(row.phase, "completed");
  await assert.rejects(store.apply("reports.start", startArgs("user", { scope_type: "task", scope_id: uuid7() })), (e) => e.code === "E_NOT_FOUND");
});

test("M11-C10: no attention summary, agent activity, or completion outcome text reaches a report", async () => {
  for (const kind of ["user", "token_usage"]) {
    const row = await run(kind);
    const md = readFileSync(row.artifact_path, "utf8");
    const json = readFileSync(row.artifact_path.replace(/\.md$/, ".json"), "utf8");
    assert.equal(md.includes(CANARY), false, `${kind} markdown`);
    assert.equal(json.includes(CANARY), false, `${kind} json`);
  }
});

test("M11-C5 and R4: provenance names every result file with its SHA-256; p50/p95/p99 are nearest-rank", async () => {
  const row = await run("latency");
  const doc = JSON.parse(readFileSync(row.artifact_path.replace(/\.md$/, ".json"), "utf8"));
  assert.equal(doc.provenance.files.length, 3);
  for (const f of doc.provenance.files) assert.equal(f.sha256, sha(readFileSync(join(results, f.file), "utf8")));
  assert.equal(doc.provenance.skipped_result_files, 1);
  const w10 = doc.data.workloads.find((w) => w.sessions === 10);
  const m = w10.metrics.find((x) => x.name === "input_to_echo");
  // samples 11..110: nearest-rank p50 = 60, p95 = 105, p99 = 109.
  assert.deepEqual([m.summary.p50, m.summary.p95, m.summary.p99], [60, 105, 109]);
  assert.equal(m.disposition, "proxy");
  const perf = await run("performance");
  const pdoc = JSON.parse(readFileSync(perf.artifact_path.replace(/\.md$/, ".json"), "utf8"));
  assert.equal(pdoc.data.rows[0].disposition, "met");
  assert.equal(pdoc.data.rows[0].value, 2.15);
  assert.equal(pdoc.data.rows[0].check, "idle-cpu-30");
  assert.equal(pdoc.data.rows[0].quiet_state, "busy");
  assert.equal(pdoc.data.evaluation.quiet_state, "busy");
});

test("M11-C3: a completed run is unread until mark_read, and report.list counts it", async () => {
  const row = await run("performance");
  const before = await store.query("reports.list", { kind: null, unread_only: true, limit: 100 });
  assert.ok(before.rows.some((r) => r.id === row.id));
  const marked = await store.apply("reports.mark_read", { id: row.id });
  assert.equal(marked.report.unread, false);
  const afterList = await store.query("reports.list", { kind: null, unread_only: true, limit: 100 });
  assert.equal(afterList.rows.some((r) => r.id === row.id), false);
  assert.equal(afterList.unread, before.unread - 1);
  const events = await store.all("SELECT type, payload_json FROM events WHERE aggregate_id = ? ORDER BY seq", row.id);
  assert.ok(events.length >= 3);
  assert.ok(events.every((e) => e.type === "report.updated"));
  assert.equal(JSON.parse(events.at(-1).payload_json).unread, false);
});

function slowGenerate(release) {
  return async (ctx) => {
    while (!release.done) {
      await ctx.pause();
      await new Promise((r) => setTimeout(r, 5));
    }
    return generate(ctx);
  };
}

test("M11-C2: a cancelled run ends interrupted; a second start for the same kind and scope answers the running row", async () => {
  const release = { done: false };
  const started = await store.apply("reports.start", startArgs("token_usage"));
  const again = await store.apply("reports.start", startArgs("token_usage"));
  assert.equal(again.existing, true);
  assert.equal(again.report.id, started.report.id);
  const e = engine({ generate: slowGenerate(release) });
  e.submit(await store.query("reports.get", { id: started.report.id }));
  await new Promise((r) => setTimeout(r, 30));
  const cancelled = await store.apply("reports.cancel", { id: started.report.id });
  assert.equal(cancelled.cancelled, true);
  assert.equal(e.cancel(started.report.id), true);
  await e.idle();
  const row = await store.query("reports.get", { id: started.report.id });
  assert.equal(row.phase, "interrupted");
  assert.equal(row.message, "cancelled");
  assert.equal(row.artifact_path, null);
  // A finished run answers unchanged.
  const twice = await store.apply("reports.cancel", { id: started.report.id });
  assert.equal(twice.cancelled, false);
  assert.equal(twice.report.phase, "interrupted");
});

test("M11-C2: runs still running at coordinator start end interrupted", async () => {
  const started = await store.apply("reports.start", startArgs("latency"));
  const n = await store.apply("reports.interrupt_all", {});
  assert.ok(n >= 1);
  const row = await store.query("reports.get", { id: started.report.id });
  assert.equal(row.phase, "interrupted");
  assert.equal(row.message, "coordinator restarted");
});

test("M11-C4 (package): reads answer while a report generates", async () => {
  const release = { done: false };
  const started = await store.apply("reports.start", startArgs("user"));
  const e = engine({ generate: slowGenerate(release) });
  e.submit(await store.query("reports.get", { id: started.report.id }));
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) await store.query("reports.list", { kind: null, unread_only: false, limit: 5 });
  const elapsed = performance.now() - t0;
  assert.equal((await store.query("reports.get", { id: started.report.id })).phase, "running");
  release.done = true;
  await e.idle();
  assert.equal((await store.query("reports.get", { id: started.report.id })).phase, "completed");
  assert.ok(elapsed < 5000, `20 reads took ${elapsed} ms`);
});

test("a generator failure ends failed with its error text", async () => {
  const started = await store.apply("reports.start", startArgs("performance"));
  const e = engine({ generate: async () => { throw new Error("boom"); } });
  e.submit(await store.query("reports.get", { id: started.report.id }));
  await e.idle();
  const row = await store.query("reports.get", { id: started.report.id });
  assert.equal(row.phase, "failed");
  assert.match(row.error, /boom/);
});
