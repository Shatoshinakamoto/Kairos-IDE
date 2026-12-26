// KAI-129: Focus Queue's capacity sampler in kairosd (capacity.get). The parsers read real macOS
// and Linux output, the monitor turns tick counters into a CPU fraction and a trend and shares
// young samples, and one round trip through a strict in-process kairosd reads this machine.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { CapacityMonitor, cpuFraction, cpuTicks, memoryFraction, parseMeminfo, parseSwapUsage, parseVmStat, registerCapacity } from "../dist/capacity.js";
import { startDaemon } from "../dist/daemon.js";
import { socketPath } from "./helpers.mjs";
import { removeFolder } from "../../../conformance/lib/system.mjs";

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     3113.
Pages active:                                 212881.
Pages inactive:                               196156.
Pages wired down:                             582178.
Pages stored in compressor:                  2446551.
Pages occupied by compressor:                 547027.
`;

test("parsers read vm_stat, vm.swapusage, and /proc/meminfo", () => {
  assert.equal(parseVmStat(VM_STAT), (212881 + 582178 + 547027) * 16384, "active + wired + compressor pages, not stored-in-compressor");
  assert.equal(parseVmStat("garbage"), null);
  assert.equal(parseSwapUsage("total = 13312.00M  used = 12171.69M  free = 1140.31M  (encrypted)"), Math.round(12171.69 * 1024 ** 2));
  assert.equal(parseSwapUsage("total = 0.00M  used = 0.00M  free = 0.00M"), 0);
  assert.equal(parseSwapUsage(""), null);
  assert.deepEqual(parseMeminfo("MemTotal:       16000000 kB\nMemFree: 1000 kB\nMemAvailable:    4000000 kB\nSwapTotal: 2000 kB\nSwapFree: 500 kB\n"),
    { used: 12_000_000 * 1024, total: 16_000_000 * 1024, swapUsed: 1500 * 1024 });
  assert.equal(parseMeminfo("MemTotal: 1 kB\n"), null);
});

test("CPU and memory fractions clamp to 0..1, and ticks sum user, system, and nice as busy", () => {
  assert.equal(cpuFraction(0, 0), 0);
  assert.equal(cpuFraction(50, 100), 0.5);
  assert.equal(cpuFraction(150, 100), 1);
  assert.equal(memoryFraction(5, 0), 0);
  assert.equal(memoryFraction(15, 10), 1);
  const core = (user, nice, sys, idle) => ({ model: "x", speed: 1, times: { user, nice, sys, idle, irq: 7 } });
  assert.deepEqual(cpuTicks(() => [core(10, 1, 4, 85), core(20, 0, 5, 75)]), { busy: 40, total: 200 });
  assert.equal(cpuTicks(() => []), null);
});

test("the monitor reads CPU between samples, shares young samples, and tracks the trend", async () => {
  let ticks = { busy: 0, total: 0 };
  let now = 0;
  let memoryReads = 0;
  let used = 2;
  const monitor = new CapacityMonitor({
    ticks: () => ticks, coreCount: () => 8, liveAgents: () => 3, now: () => now,
    memory: async () => { memoryReads += 1; return { used, total: 10, swapUsed: 4 }; },
  });
  ticks = { busy: 30, total: 100 };
  const first = await monitor.sample();
  assert.deepEqual({ ...first, sampled_at: undefined }, {
    sampled_at: undefined, cpu_used_fraction: 0.3, cpu_core_count: 8, memory_used_fraction: 0.2, memory_used_bytes: 2,
    memory_total_bytes: 10, swap_used_bytes: 4, live_agent_count: 3, trend: "steady",
  });
  now = 900;
  assert.equal((await monitor.sample()).cpu_used_fraction, 0.3, "a sample under a second old is answered again");
  assert.equal(memoryReads, 1);
  const [a, b] = await Promise.all([monitor.sample(0), monitor.sample(0)]);
  assert.equal(a, b, "concurrent callers share one sample");
  assert.equal(memoryReads, 2);
  // Load climbs: headroom falls from 0.7 to 0.1, so the trend reads rising.
  for (let i = 0; i < 4; i += 1) {
    now += 2_000;
    ticks = { busy: ticks.busy + 90, total: ticks.total + 100 };
    used = 9;
    await monitor.sample();
  }
  const climbing = await monitor.sample(0);
  assert.equal(climbing.trend, "rising");
  assert.equal(climbing.cpu_used_fraction, 0, "no ticks passed between the last two reads");
});

test("capacity.get answers this machine's load through a strict kairosd", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  const support = join(dir, "s");
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {} });
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; removeFolder(dir); });
  const hello = await c.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  const response = await c.request("capacity.get", { max_age_ms: 0 });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  const body = response.body;
  assert.ok(body.cpu_core_count >= 1);
  assert.ok(body.memory_total_bytes > 0);
  assert.ok(body.memory_used_fraction > 0 && body.memory_used_fraction <= 1);
  assert.ok(body.cpu_used_fraction >= 0 && body.cpu_used_fraction <= 1);
  assert.equal(body.live_agent_count, 0);
  assert.equal(body.trend, "steady");
  await assert.rejects(c.request("capacity.get", { max_age_ms: -1 }), /max_age_ms/);
});

test("KAI-166: capacity.get carries the host's session slots, read fresh, and leaves them out without a host", async () => {
  const handlers = new Map();
  const registry = { register: (type, handler) => { handlers.set(type, handler); return registry; } };
  let slots = { used: 63, max: 64 };
  let reads = 0;
  const source = async () => { reads += 1; if (slots instanceof Error) throw slots; return slots; };
  registerCapacity(registry, () => 2, (live) => new CapacityMonitor({ liveAgents: live, ticks: () => ({ busy: 1, total: 2 }), memory: async () => ({ used: 1, total: 4, swapUsed: 0 }), coreCount: () => 8 }), source);
  const get = handlers.get("capacity.get");
  const first = await get({}, { max_age_ms: 60_000 });
  assert.deepEqual(first.session_slots, { used: 63, max: 64 });
  assert.equal(first.live_agent_count, 2);
  slots = { used: 64, max: 64 };
  assert.deepEqual((await get({}, { max_age_ms: 60_000 })).session_slots, { used: 64, max: 64 }, "fresh even when the machine sample is reused");
  assert.equal(reads, 2);
  slots = null;
  assert.equal("session_slots" in (await get({}, {})), false, "no host attached: absent");
  slots = new Error("host link closed");
  assert.equal("session_slots" in (await get({}, {})), false, "a failed read is absent, never an error");

  const plain = new Map();
  registerCapacity({ register: (type, handler) => { plain.set(type, handler); } }, () => 0, (live) => new CapacityMonitor({ liveAgents: live, ticks: () => null, memory: async () => ({ used: 1, total: 4, swapUsed: 0 }), coreCount: () => 1 }));
  assert.equal("session_slots" in (await plain.get("capacity.get")({}, {})), false, "registered without a source (older wiring): absent");
});
