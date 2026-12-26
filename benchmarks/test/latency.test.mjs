// Pure helpers of the R4 latency harness (KAI-117). The live smoke run is latency-smoke.test.mjs.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { collectSystemInfo } from "../result-schema/system-info.mjs";
import { validateResult } from "../result-schema/validate.mjs";
import {
  DEFAULT_SAMPLES,
  METRICS,
  MarkerWatch,
  assembleResult,
  batchMedianCv,
  committedResultPath,
  correlationId,
  echoMarker,
  formatSummary,
  parseLatencyArgs,
  quantile,
  splitBatches,
  stripAnsi,
  summarize,
  uuidv7,
} from "../latency/lib.mjs";

test("quantile is nearest-rank: sorted[ceil(q * n) - 1]", () => {
  const values = Array.from({ length: 100 }, (_, i) => 100 - i); // 100..1, unsorted on purpose
  assert.equal(quantile(values, 0.5), 50);
  assert.equal(quantile(values, 0.95), 95);
  assert.equal(quantile(values, 0.99), 99);
  assert.equal(quantile(values, 1), 100);
  assert.equal(quantile([7], 0.99), 7);
  assert.equal(quantile([1, 2, 3], 0.5), 2); // ceil(1.5) - 1 = 1
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2); // ceil(2) - 1 = 1, never interpolated
  assert.equal(quantile([3, 1, 2, 10], 0.95), 10);
  assert.throws(() => quantile([], 0.5), /no samples/);
  assert.throws(() => quantile([1], 0), /q must be/);
  assert.throws(() => quantile([1], 1.5), /q must be/);
});

test("quantile does not reorder its input", () => {
  const values = [3, 1, 2];
  quantile(values, 0.5);
  assert.deepEqual(values, [3, 1, 2]);
});

test("summarize reports n, min, p50, p95, p99, max, and mean", () => {
  const values = Array.from({ length: 20 }, (_, i) => i + 1);
  assert.deepEqual(summarize(values), { n: 20, min: 1, p50: 10, p95: 19, p99: 20, max: 20, mean: 10.5 });
});

test("splitBatches keeps order in contiguous batches and never makes an empty one", () => {
  assert.deepEqual(splitBatches([1, 2, 3, 4, 5, 6, 7], 3), [[1, 2, 3], [4, 5, 6], [7]]);
  assert.deepEqual(splitBatches([1, 2], 10), [[1], [2]]);
  assert.deepEqual(splitBatches([1, 2, 3], 1), [[1, 2, 3]]);
});

test("batchMedianCv is the CV of per-batch medians", () => {
  assert.deepEqual(batchMedianCv([5, 5, 5, 5], 2), { medians: [5, 5], cv: 0 });
  const { medians, cv } = batchMedianCv([1, 2, 3, 10, 20, 30], 2);
  assert.deepEqual(medians, [2, 20]);
  // mean 11, sample stddev sqrt(162) = 12.7279...
  assert.ok(Math.abs(cv - Math.sqrt(162) / 11) < 1e-12);
});

test("correlation IDs and echo markers are unique per sample and safe to type", () => {
  assert.equal(correlationId("a1b2c3", "input_to_echo", 17), "lat-a1b2c3-input_to_echo-17");
  const markers = new Set(Array.from({ length: 5000 }, (_, i) => echoMarker("a1b2c3", i)));
  assert.equal(markers.size, 5000);
  for (const marker of [...markers].slice(0, 50)) assert.match(marker, /^[a-z0-9]+$/);
  assert.ok(correlationId("a1b2c3", "reconnect_to_usable", 99_999).length <= 64, "fits a KSP request id and view id");
});

test("stripAnsi removes CSI, OSC, and controls but keeps text", () => {
  assert.equal(stripAnsi("\x1b[38;5;245mab\x1b[0mc\x1b]0;title\x07d\r\n\x1b[?2004h"), "abc" + "d\n");
  assert.equal(stripAnsi("\x1b[1;32mok\x1b[K"), "ok");
});

test("MarkerWatch fires on the frame that completes the marker, across splits and redraw escapes", () => {
  const watch = new MarkerWatch("kqabcx1z");
  assert.equal(watch.push(Buffer.from("noise kqab")), false);
  assert.equal(watch.push(Buffer.from("\x1b[0m")), false);
  assert.equal(watch.push(Buffer.from("cx1")), false);
  assert.equal(watch.push(Buffer.from("z\x1b[K")), true);
  const other = new MarkerWatch("kqabcx2z");
  assert.equal(other.push(Buffer.from("kqabcx1z")), false, "a different sample's marker never matches");
});

test("MarkerWatch keeps a bounded tail", () => {
  const watch = new MarkerWatch("zz", 16);
  watch.push(Buffer.from("a".repeat(100)));
  assert.equal(watch.text.length, 16);
  assert.equal(watch.push(Buffer.from("zz")), true);
});

test("uuidv7 has version 7, variant 10, and the millisecond time in front", () => {
  const id = uuidv7(0x0123456789ab, () => Buffer.alloc(16, 0xff));
  assert.equal(id, "01234567-89ab-7fff-bfff-ffffffffffff");
  assert.match(uuidv7(), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("parseLatencyArgs: defaults, --samples for every metric, and warm-up", () => {
  const defaults = parseLatencyArgs(["--sessions", "30"]);
  assert.equal(defaults.sessions, 30);
  assert.deepEqual(defaults.samples, DEFAULT_SAMPLES);
  assert.equal(defaults.warmup, 20);
  assert.equal(defaults.batches, 10);
  assert.equal(defaults.commitResult, false);
  const smoke = parseLatencyArgs(["--sessions", "1", "--samples", "3"]);
  assert.deepEqual(Object.values(smoke.samples), [3, 3, 3, 3]);
  assert.equal(smoke.warmup, 1);
  assert.equal(parseLatencyArgs(["--sessions", "1", "--warmup", "0"]).warmup, 0);
  assert.equal(parseLatencyArgs(["--sessions", "10", "--commit-result", "--lane", "night"]).lane, "night");
  assert.throws(() => parseLatencyArgs([]), /--sessions/);
  assert.throws(() => parseLatencyArgs(["--sessions", "0"]), /--sessions/);
  assert.throws(() => parseLatencyArgs(["--sessions", "1", "--out", "x.json", "--commit-result"]), /exclusive/);
  assert.throws(() => parseLatencyArgs(["--sessions", "1", "--nope"]), /unknown flag/);
});

test("committedResultPath follows latency/<day>-<lane>-<sha7>-s<N>.json and never overwrites", () => {
  const result = { recordedAt: "2026-12-02T23:04:05.678Z", commit: "a8e4c70".padEnd(40, "0"), platform: { lane: "local" } };
  assert.equal(committedResultPath("/r", result, 30, () => false), join("/r", "latency", "2026-12-02-local-a8e4c70-s30.json"));
  assert.equal(committedResultPath("/r", result, 30, () => true), join("/r", "latency", "2026-12-02-local-a8e4c70-s30-230405.json"));
});

function fakeMetrics() {
  return Object.fromEntries(METRICS.map((name, k) => [name, { samples: Array.from({ length: 20 }, (_, i) => (k + 1) * (i + 1) + 0.123456789), labels: { method: `how ${name}` } }]));
}

test("assembleResult makes a schema-valid result.v1 with the four named metrics, raw samples, and batch variance", () => {
  const base = collectSystemInfo({ suite: "latency", commit: "0".repeat(40) });
  const result = assembleResult(base, { sessions: 10, batches: 4, metrics: fakeMetrics(), labels: { runId: "abc123" } });
  const { valid, errors } = validateResult(result);
  assert.ok(valid, errors.join("\n"));
  assert.equal(result.suite, "latency");
  assert.deepEqual(result.measurements.map((m) => m.name), METRICS);
  for (const m of result.measurements) {
    assert.equal(m.unit, "ms");
    assert.equal(m.samples.length, 20, "every timed sample, never a summary");
    assert.equal(m.labels.sessions, "10");
    assert.equal(m.labels.disposition, "proxy");
    assert.equal(m.labels.batches, "4");
    assert.ok(m.labels.method.startsWith("how "));
    for (const value of Object.values(m.labels)) assert.equal(typeof value, "string");
  }
  assert.equal(result.labels.sessions, "10");
  assert.equal(result.labels.disposition, "proxy");
  assert.equal(result.variance.method, "cv");
  assert.equal(result.variance.sampleCount, 4);
  const worst = Math.max(...METRICS.map((m) => batchMedianCv(fakeMetrics()[m].samples, 4).cv));
  assert.equal(result.variance.value, Number(worst.toFixed(4)));
  assert.match(formatSummary(result), /input_to_echo +n= +20 +p50 +\d/);
});

test("assembleResult refuses a metric with no samples", () => {
  const metrics = fakeMetrics();
  metrics.snapshot_install.samples = [];
  assert.throws(() => assembleResult({}, { sessions: 1, batches: 1, metrics, labels: {} }), /snapshot_install has no samples/);
});
