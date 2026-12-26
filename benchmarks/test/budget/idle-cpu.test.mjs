import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { classify, intervalPercent, KEEPER_FLAG } from "../../budget/idle-cpu.mjs";
import { REPO_ROOT } from "../../budget/lib/common.mjs";
import { descendants, encodeControl, FrameReader, hostBinary, parseCpuTime } from "../../budget/lib/pty-host.mjs";

const proc = (pid, ppid, cpu, command) => [pid, { pid, ppid, cpu, command }];

test("parseCpuTime reads every ps time shape", () => {
  assert.equal(parseCpuTime("0:00.03"), 0.03);
  assert.equal(parseCpuTime("1:02.50"), 62.5);
  assert.equal(parseCpuTime("2:01:02.00"), 7262);
  assert.equal(parseCpuTime("1-00:00:01.00"), 86401);
});

test("classify counts host and keepers as Kairos and shells separately", () => {
  const table = new Map([
    proc(1, 0, 99, "launchd"),
    proc(10, 1, 2, "kairos-pty --endpoint /tmp/x"),
    proc(11, 10, 0.5, `kairos-pty ${KEEPER_FLAG}`),
    proc(12, 11, 3, "/bin/zsh -f -i"),
    proc(13, 10, 0.25, `kairos-pty ${KEEPER_FLAG}`),
    proc(14, 13, 1, "/bin/zsh -f -i"),
    proc(20, 1, 50, "unrelated"),
  ]);
  assert.deepEqual(descendants(10, table).sort(), [11, 12, 13, 14]);
  const c = classify(10, table);
  assert.deepEqual(c.pids, { keepers: [11, 13], shells: [12, 14] });
  assert.deepEqual(c.cpu, { host: 2, keepers: 0.75, shells: 4 });
});

test("intervalPercent is CPU seconds over wall seconds, as percent of one core", () => {
  const before = { cpu: { host: 1, keepers: 0.5, shells: 2 } };
  const after = { cpu: { host: 1.6, keepers: 0.8, shells: 2 } };
  assert.deepEqual(intervalPercent(before, after, 60), { host: 1, keepers: 0.5, kairos: 1.5, shells: 0 });
});

test("hostBinary prefers KAIROS_PTY_BIN and refuses a non-Rust cell", () => {
  assert.equal(hostBinary({ KAIROS_PTY_BIN: "/x/kairos-pty" }), "/x/kairos-pty");
  assert.equal(hostBinary({}), join(REPO_ROOT, "target", "release", process.platform === "win32" ? "kairos-pty.exe" : "kairos-pty"));
  assert.throws(() => hostBinary({ KAIROS_PTY_HOST: "node" }), /Rust host only/);
});

test("control frames round-trip through the reader, split at any byte", () => {
  const a = encodeControl({ v: 1, kind: "req", id: "b1", type: "host.hello", body: {} });
  const b = encodeControl({ v: 1, kind: "evt", type: "x", body: { n: 2 } });
  const all = Buffer.concat([a, b]);
  const reader = new FrameReader();
  const frames = [...reader.push(all.subarray(0, 5)), ...reader.push(all.subarray(5, a.length + 3)), ...reader.push(all.subarray(a.length + 3))];
  assert.equal(frames.length, 2);
  assert.equal(JSON.parse(frames[1].body.toString()).body.n, 2);
  assert.equal(frames[0].type, 1);
});

test("cpuNanos reads this process's CPU in nanoseconds and maps a missing pid to null", { skip: process.platform !== "darwin" }, async () => {
  const { cpuNanos } = await import("../../budget/lib/pty-host.mjs");
  const before = cpuNanos([process.pid, 999_999]);
  let x = 0;
  for (let i = 0; i < 5e6; i += 1) {
    x += i;
  }
  const after = cpuNanos([process.pid]);
  assert.ok(x > 0);
  assert.equal(before.get(999_999), null);
  assert.ok(Number.isInteger(before.get(process.pid)) && before.get(process.pid) > 0);
  assert.ok(after.get(process.pid) > before.get(process.pid));
});
