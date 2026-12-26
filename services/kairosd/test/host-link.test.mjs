// kairosd against a real M2 pty/v1 host, end to end over KSP. DEVELOPMENT
// EVIDENCE until the Rust host is on main (KAI-012, 2026-11-15): kairosd
// starts the host by a detached spawn, not launchd, so nothing here is SC
// evidence. Runs only when KAIROS_PTY_BIN names a host binary.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { client, socketPath, startedHostPid, startReady, tempSupport, trackHost } from "./helpers.mjs";

const HOST_BIN = process.env.KAIROS_PTY_BIN;
const skip = HOST_BIN ? false : "needs a PTY host binary in KAIROS_PTY_BIN (build services/kairos-pty and point KAIROS_PTY_BIN at it)";
// A hung test fails at 60 s instead of holding the run open (KAI-012 re-check 2).
const opts = { skip, timeout: 60_000 };

async function waitFor(what, predicate, ms = 5_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const hostPidFrom = (proc) => startedHostPid(proc.support, proc.trace().find((l) => l.event === "host.start"));

// helpers.mjs stops the host after kairosd has exited and before the folder goes.
const stopHostAfter = trackHost;

async function open(support, token) {
  const c = await client.connect(socketPath(support));
  const hello = await c.request("hello", client.helloBody(token, { capabilities: ["terminal.stream", "event.push"] }));
  assert.equal(hello.ok, true);
  return c;
}

const createBody = (id) => ({ command_id: id, argv: ["/bin/cat"], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: "KAI-010", agent_id: "dev", resume_argv: null });
const hostLog = (support) => {
  try {
    return readFileSync(join(support, "logs", "kairos-pty.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const printed = (c, text) => Buffer.concat(c.binaries.filter((b) => b.bin_type === 0x01).map((b) => b.payload)).toString("utf8").includes(text);

test("M1 section 8 lease rule end to end: closing the holder's connection lets a second client acquire without takeover at lease_gen + 1", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));

  const a = await open(support, proc.token);
  const created = await a.request("session.create", createBody("create-1"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  const repeat = await a.request("session.create", createBody("create-1"));
  assert.deepEqual(repeat.body, created.body, "session.create is idempotent by command_id");

  const listed = await a.request("session.list");
  assert.equal(listed.body.sessions.find((s) => s.session_id === key.session_id).state, "running");

  const attachA = await a.request("session.attach", { ...key, after_seq: null, view_id: "view-a" });
  assert.equal(attachA.ok, true, JSON.stringify(attachA.error));
  assert.equal(attachA.body.mode, "tail");
  const first = await a.request("lease.acquire", { ...key, view_id: "view-a", takeover: false });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(first.body.lease_gen, 2, "spawn sets generation 1, so the first acquire gives 2");
  const again = await a.request("lease.acquire", { ...key, view_id: "view-a", takeover: false });
  assert.equal(again.body.lease_gen, first.body.lease_gen, "the holder's re-acquire is idempotent");
  a.writeRaw(client.inputFrame(key, 1, first.body.lease_gen, "one\r"));
  await waitFor("echo of 'one' to the holder", () => printed(a, "one"));

  const b = await open(support, proc.token);
  assert.equal((await b.request("session.attach", { ...key, after_seq: null, view_id: "view-b" })).ok, true);
  const held = await b.request("lease.acquire", { ...key, view_id: "view-b", takeover: false });
  assert.equal(held.error.code, "E_LEASE_HELD", "a held lease still needs takeover: true");

  a.close();
  await a.closed;
  await new Promise((r) => setTimeout(r, 100));
  const second = await b.request("lease.acquire", { ...key, view_id: "view-b", takeover: false });
  assert.equal(second.ok, true, JSON.stringify(second.error));
  assert.equal(second.body.lease_gen, first.body.lease_gen + 1);
  assert.ok(proc.trace().some((l) => l.event === "lease.released" && l.session_id === key.session_id));

  b.writeRaw(client.inputFrame(key, 1, first.body.lease_gen, "stale\r"));
  const fenced = await waitFor("E_LEASE_FENCED ack", () => b.events.find((e) => e.type === "terminal.input_ack" && e.body.error === "E_LEASE_FENCED"));
  assert.equal(fenced.body.through_input_seq, 0, "a refused frame never advances input_seq");
  b.writeRaw(client.inputFrame(key, 1, second.body.lease_gen, "two\r"));
  await waitFor("echo of 'two'", () => printed(b, "two"));
  await waitFor("ack through 1", () => b.events.find((e) => e.type === "terminal.input_ack" && e.body.through_input_seq === 1 && !e.body.error));
  assert.equal(printed(b, "stale"), false, "the fenced bytes never reached the PTY");

  const ended = await b.request("session.terminate", { ...key, command_id: "term-1", grace_ms: 200 });
  assert.equal(ended.ok, true, JSON.stringify(ended.error));
  await waitFor("terminal.exit", () => b.events.find((e) => e.type === "terminal.exit"));
  b.close();
});

test("M1 section 7 row 1: after kairosd is SIGKILLed, the restarted coordinator adopts the live session by key and raises lease_gen", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const one = await startReady(t, support, [], { hostBin: HOST_BIN });
  const a = await open(support, one.token);
  const created = await a.request("session.create", createBody("create-2"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(one));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  assert.equal((await a.request("session.attach", { ...key, after_seq: null, view_id: "v" })).ok, true);
  const lease = await a.request("lease.acquire", { ...key, view_id: "v", takeover: false });
  a.writeRaw(client.inputFrame(key, 1, lease.body.lease_gen, "before\r"));
  await waitFor("echo before the kill", () => printed(a, "before"));

  one.child.kill("SIGKILL");
  await one.exit;
  process.kill(host.pid, 0); // Throws if the host died with the coordinator.

  const two = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => two.child.kill("SIGTERM"));
  assert.equal(hostPidFrom(two), undefined, "the restarted coordinator adopted the running host; it started none");
  const c = await open(support, two.token);
  const view = (await c.request("session.list")).body.sessions.find((s) => s.session_id === key.session_id);
  assert.equal(view.state, "running");
  assert.equal(view.runtime_epoch, key.runtime_epoch);
  assert.equal(view.lease_gen, lease.body.lease_gen + 1, "adoption raised lease_gen, fencing the dead coordinator's clients");
  assert.ok(two.trace().some((l) => l.event === "adopt.lease_raised" && l.session_id === key.session_id && l.ok === true));

  assert.equal((await c.request("session.attach", { ...key, after_seq: null, view_id: "v2" })).ok, true);
  await waitFor("ring replays output from before the kill", () => printed(c, "before"));
  const again = await c.request("lease.acquire", { ...key, view_id: "v2", takeover: false });
  assert.equal(again.body.lease_gen, lease.body.lease_gen + 2);
  c.writeRaw(client.inputFrame(key, 1, again.body.lease_gen, "after\r"));
  await waitFor("echo after adoption", () => printed(c, "after"));
  await c.request("session.terminate", { ...key, command_id: "term-2", grace_ms: 200 });
  await waitFor("terminal.exit", () => c.events.find((e) => e.type === "terminal.exit"));
  c.close();
});

test("without a host binary, a valid session.create answers E_HOST_LOST and starts nothing", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const proc = await startReady(t, support);
  t.after(() => proc.child.kill("SIGTERM"));
  const c = await open(support, proc.token);
  const res = await c.request("session.create", createBody("create-3"));
  assert.equal(res.error.code, "E_HOST_LOST");
  assert.equal(hostPidFrom(proc), undefined);
  c.close();
});


test("M1 section 6.2: with a launchd label that is not loaded, session.create answers E_HOST_LOST naming the kickstart, and kairosd stays up", { skip: process.platform === "darwin" ? false : "launchd is macOS only", timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const label = `io.github.shatoshinakamoto.kairos-fork.test-absent.${process.pid}`;
  const proc = await startReady(t, support, [], { hostLaunchdLabel: label });
  t.after(() => proc.child.kill("SIGTERM"));
  const c = await open(support, proc.token);
  const res = await c.request("session.create", createBody("launchd-absent"));
  assert.equal(res.error.code, "E_HOST_LOST");
  assert.match(res.error.message, /launchctl kickstart/);
  const start = proc.trace().find((l) => l.event === "host.start");
  assert.deepEqual({ method: start?.method, label: start?.label, ok: start?.ok }, { method: "launchd", label, ok: false });
  const again = await c.request("session.list");
  assert.equal(again.ok, true, "kairosd still serves");
  c.close();
});

test("review B1: an input payload over 65,536 bytes gets E_FRAME on that connection only; the host link and lease_gen are untouched", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const created = await a.request("session.create", createBody("b1-create"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  assert.equal((await a.request("session.attach", { ...key, after_seq: null, view_id: "a" })).ok, true);
  const lease = await a.request("lease.acquire", { ...key, view_id: "a", takeover: false });

  a.writeRaw(client.inputFrame(key, 1, lease.body.lease_gen, Buffer.alloc(65_537, 0x61)));
  const refused = await waitFor("connection.error E_FRAME", () => a.events.find((e) => e.type === "connection.error"));
  assert.equal(refused.body.code, "E_FRAME");
  await a.closed;

  const b = await open(support, proc.token);
  const probe = await client.connect(socketPath(support));
  const hello = await probe.request("hello", client.helloBody(proc.token));
  probe.close();
  assert.equal(hello.body.host_link, "attached", "the host link stayed up");
  assert.equal(proc.trace().some((l) => l.event === "host.link"), false, "no reconnect happened");
  const view = (await b.request("session.list")).body.sessions.find((s) => s.session_id === key.session_id);
  assert.equal(view.lease_gen, lease.body.lease_gen, "lease_gen is unchanged");
  assert.equal((await b.request("session.attach", { ...key, after_seq: null, view_id: "b" })).ok, true);
  const next = await b.request("lease.acquire", { ...key, view_id: "b", takeover: false });
  assert.equal(next.body.lease_gen, lease.body.lease_gen + 1, "the closed holder's lease ended; the next acquire raises by 1");
  b.writeRaw(client.inputFrame(key, 1, next.body.lease_gen, `${"b".repeat(65_535)}\r`));
  await waitFor("ack of a frame at exactly 65,536 bytes", () => b.events.find((e) => e.type === "terminal.input_ack" && e.body.through_input_seq === 1));
  await b.request("session.terminate", { ...key, command_id: "b1-term", grace_ms: 200 });
  await waitFor("terminal.exit", () => b.events.find((e) => e.type === "terminal.exit"));
  b.close();
});

test("review B2: a create that loses its answer to a stalled host, then is retried, gives exactly one agent", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  t.after(() => {
    if (host.pid) {
      try {
        process.kill(host.pid, "SIGCONT"); // Never leave a stopped host behind.
      } catch {
        // Already gone.
      }
    }
  });
  const proc = await startReady(t, support, ["--test-host-timeout-ms", "1000"], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const c = await open(support, proc.token);
  const first = await c.request("session.create", createBody("b2-first"));
  assert.equal(first.ok, true, JSON.stringify(first.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));

  process.kill(host.pid, "SIGSTOP");
  // A marker in argv lets the test count real agent processes, not only records.
  const marker = `kai010-b2-${process.pid}-${Date.now()}`;
  const markedBody = { ...createBody("b2-retried"), argv: ["/bin/sh", "-c", "while :; do sleep 1; done", marker] };
  const agents = () => spawnSync("/usr/bin/pgrep", ["-f", marker], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).length;
  const lost = await c.request("session.create", markedBody);
  assert.equal(lost.error.code, "E_HOST_LOST");
  assert.equal(lost.error.retryable, true);
  process.kill(host.pid, "SIGCONT");

  const retry = await c.request("session.create", markedBody);
  assert.equal(retry.ok, true, JSON.stringify(retry.error));
  const again = await c.request("session.create", markedBody);
  assert.deepEqual(again.body, retry.body, "later retries return the receipt");
  const sessions = (await c.request("session.list")).body.sessions;
  assert.equal(sessions.length, 2, "one agent per command_id: no duplicate after the retry");
  assert.equal(sessions.filter((s) => s.session_id === retry.body.session_id).length, 1);
  assert.equal(sessions.find((s) => s.session_id === retry.body.session_id).state, "running");
  await waitFor("the marked agent process", () => agents() >= 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(agents(), 1, "exactly one agent process carries the marker");
  for (const s of sessions) {
    await c.request("session.terminate", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, command_id: `b2-term-${s.session_id}`, grace_ms: 200 });
  }
  c.close();
});

test("review S6: a KAIROS_PTY_BIN that cannot run answers E_HOST_LOST, and kairosd stays up", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const proc = await startReady(t, support, [], { hostBin: "/nonexistent/kairos-pty" });
  t.after(() => proc.child.kill("SIGTERM"));
  const c = await open(support, proc.token);
  const res = await c.request("session.create", createBody("s6-create"));
  assert.equal(res.error.code, "E_HOST_LOST");
  assert.match(res.error.message, /could not be started|no PTY host/);
  assert.equal(proc.child.exitCode, null, "kairosd did not crash");
  assert.equal((await c.request("session.list")).ok, true, "and it still answers");
  c.close();
});

test("review S1: a running host that refuses hello leaves its sessions unchanged and answers a distinct error", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const one = await startReady(t, support, [], { hostBin: HOST_BIN });
  const a = await open(support, one.token);
  const created = await a.request("session.create", createBody("s1-create"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(one));
  a.close();
  one.child.kill("SIGTERM");
  await one.exit;
  rmSync(join(support, "run", "pty.token")); // kairosd makes a new token; the running host keeps the old one.

  const two = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => two.child.kill("SIGTERM"));
  assert.ok(two.trace().some((l) => l.event === "attention.host_unadoptable"));
  const c = await open(support, two.token);
  const view = (await c.request("session.list")).body.sessions.find((s) => s.session_id === created.body.session_id);
  assert.equal(view.state, "running", "not orphaned: the host is alive");
  assert.equal(view.remediation, null);
  const res = await c.request("session.create", createBody("s1-second"));
  assert.equal(res.error.code, "E_HOST_LOST");
  assert.equal(res.error.details.host_error, "E_AUTH", "the error says the host refused, not that none runs");
  c.close();
});

/** A bare M2 controller that supersedes kairosd's host link (M2 section 5.2 rule 2). */
async function supersede(support, controllerEpoch) {
  const token = readFileSync(join(support, "run", "pty.token"), "utf8");
  const socket = createConnection(join(support, "run", "pty.sock"));
  await new Promise((r) => socket.once("connect", r));
  socket.write(client.encodeControl({ v: 1, kind: "req", id: "1", type: "host.hello", body: { protocol: { major: 1, minor: 0 }, role: "controller", controller_epoch: controllerEpoch, token, capabilities: [], client: { name: "kai010-interloper", version: "0" } } }));
  return socket;
}

test("review S3: a host-link reconnect keeps client leases and re-bases input_seq", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const created = await a.request("session.create", createBody("s3-create"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  assert.equal((await a.request("session.attach", { ...key, after_seq: null, view_id: "a" })).ok, true);
  const lease = await a.request("lease.acquire", { ...key, view_id: "a", takeover: false });
  a.writeRaw(client.inputFrame(key, 1, lease.body.lease_gen, "one\r"));
  await waitFor("echo of 'one'", () => printed(a, "one"));

  const interloper = await supersede(support, 1_000);
  t.after(() => interloper.destroy());
  await waitFor("kairosd reconnected", () => proc.trace().some((l) => l.event === "host.link" && l.after === "reconnect"), 10_000);
  assert.equal(proc.trace().some((l) => l.event === "adopt.lease_raised"), false, "a reconnect is not a restart: no fence");

  const again = await a.request("lease.acquire", { ...key, view_id: "a", takeover: false });
  assert.equal(again.body.lease_gen, lease.body.lease_gen, "the holder's lease survived the reconnect");
  a.writeRaw(client.inputFrame(key, 2, lease.body.lease_gen, "two\r"));
  await waitFor("echo of 'two' after the reconnect", () => printed(a, "two"));
  assert.equal(a.events.some((e) => e.type === "terminal.input_ack" && e.body.error === "E_INPUT_GAP"), false);
  await a.request("session.terminate", { ...key, command_id: "s3-term", grace_ms: 200 });
  await waitFor("terminal.exit", () => a.events.find((e) => e.type === "terminal.exit"));
  a.close();
});

test("review NB1: a spawn the host refuses as failed answers E_SPAWN_FAILED, a retry replays it, and the record says failed", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const c = await open(support, proc.token);
  const body = { ...createBody("nb1-missing"), argv: ["/nonexistent/kai010-no-such-binary"] };
  const res = await c.request("session.create", body);
  host.pid = hostPidFrom(proc);
  assert.equal(res.ok, false, "never { created: true }");
  assert.equal(res.error.code, "E_SPAWN_FAILED");
  const retry = await c.request("session.create", body);
  assert.equal(retry.error?.code, "E_SPAWN_FAILED", "the retry replays the failure receipt");
  const views = (await c.request("session.list")).body.sessions;
  assert.equal(views.length, 1);
  assert.equal(views[0].state, "failed");
  assert.match(views[0].remediation ?? "", /could not start/);
  c.close();
});

test("review NS1: a host refusal is not receipted, so a corrected retry is a fresh create", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const c = await open(support, proc.token);
  // A body KSP's schema accepts but the host refuses before spawn (M2 section 7.3: cwd must be absolute).
  // KAI-033: cols 9,999 no longer reaches the host; KSP's schema refuses it as E_SCHEMA (M4 section 4.5).
  const bad = { ...createBody("ns1-refused"), cwd: "relative/dir" };
  const refused = await c.request("session.create", bad);
  host.pid = hostPidFrom(proc);
  assert.equal(refused.error.code, "E_INVALID_ARGUMENT");
  assert.equal((await c.request("session.list")).body.sessions.length, 0, "a refusal leaves no record and no receipt");
  const fixed = await c.request("session.create", createBody("ns1-refused"));
  assert.equal(fixed.ok, true, JSON.stringify(fixed.error));
  await c.request("session.terminate", { ...fixed.body, command_id: "ns1-term", grace_ms: 200 });
  c.close();
});

test("review NS2: a frame the host accepted just before a link drop is acknowledged, never refused into a resend", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const created = await a.request("session.create", createBody("ns2-create"));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  assert.equal((await a.request("session.attach", { ...key, after_seq: null, view_id: "a" })).ok, true);
  const lease = await a.request("lease.acquire", { ...key, view_id: "a", takeover: false });
  // Write, then supersede at once: the host accepts the frame, and its batched ack dies with the link.
  a.writeRaw(client.inputFrame(key, 1, lease.body.lease_gen, "ns2-once\r"));
  const interloper = await supersede(support, 1_000);
  t.after(() => interloper.destroy());
  await waitFor("kairosd reconnected", () => proc.trace().some((l) => l.event === "host.link" && l.after === "reconnect"), 10_000);
  const ack = await waitFor("an ack for input_seq 1", () => a.events.find((e) => e.type === "terminal.input_ack" && (e.body.through_input_seq >= 1 || e.body.error)));
  await new Promise((r) => setTimeout(r, 300));
  if (printed(a, "ns2-once")) {
    assert.equal(ack.body.error, undefined, "the host ran these bytes, so the client must not be told to resend them");
    assert.equal(ack.body.through_input_seq, 1);
  } else {
    assert.equal(ack.body.error, "E_HOST_LOST", "bytes the host never ran are refused explicitly");
  }
  await a.request("session.terminate", { ...key, command_id: "ns2-term", grace_ms: 200 });
  a.close();
});

// Review S4: M2 section 7.4 makes the coordinator pace input by input_window
// (1 MiB). A child in raw mode, so the line discipline never blocks a line.
async function rawSession(t, child, id) {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const created = await a.request("session.create", { ...createBody(id), argv: ["/bin/sh", "-c", `stty raw -echo; echo ready; exec ${child}`] });
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  assert.equal((await a.request("session.attach", { ...key, after_seq: null, view_id: "a" })).ok, true);
  const lease = await a.request("lease.acquire", { ...key, view_id: "a", takeover: false });
  await waitFor("the child's ready line", () => printed(a, "ready"));
  return { a, key, gen: lease.body.lease_gen, proc };
}

const acks = (c) => c.events.filter((e) => e.type === "terminal.input_ack").map((e) => e.body);
const FRAME = 65_536;

test("review S4: a 4 MiB paste to a child that reads it is paced by input_window: every frame is acked, none refused", { skip, timeout: 60_000 }, async (t) => {
  const { a, key, gen } = await rawSession(t, "cat > /dev/null", "s4-paste");
  const frames = 64; // 4 MiB, four times input_window.
  for (let seq = 1; seq <= frames; seq += 1) a.writeRaw(client.inputFrame(key, seq, gen, Buffer.alloc(FRAME, 0x78)));
  await waitFor(`an ack through ${frames}`, () => acks(a).some((b) => b.through_input_seq === frames && !b.error), 30_000);
  assert.deepEqual(acks(a).filter((b) => b.error), [], "no frame was refused");
  const throughs = acks(a).map((b) => b.through_input_seq);
  assert.deepEqual(throughs, [...throughs].sort((x, y) => x - y), "acks never go backwards");
  await a.request("session.terminate", { ...key, command_id: "s4-paste-term", grace_ms: 200 });
  await waitFor("terminal.exit", () => a.events.find((e) => e.type === "terminal.exit"));
  a.close();
});

test("review S4: input to a child that reads nothing stays bounded and is refused explicitly, each frame acked or refused once, in order", { skip, timeout: 60_000 }, async (t) => {
  const { a, key, gen, proc } = await rawSession(t, "sleep 600", "s4-stall");
  const frames = 40; // 2.5 MiB.
  for (let seq = 1; seq <= frames; seq += 1) a.writeRaw(client.inputFrame(key, seq, gen, Buffer.alloc(FRAME, 0x79)));
  const refusal = await waitFor("an E_INPUT_WINDOW refusal", () => acks(a).find((b) => b.error === "E_INPUT_WINDOW"), 20_000);
  const accepted = Math.max(0, ...acks(a).filter((b) => !b.error).map((b) => b.through_input_seq));
  t.diagnostic(`accepted through ${accepted}; refused from ${refusal.through_input_seq + 1}`);
  assert.equal(refusal.through_input_seq, accepted, "the refusal names the last accepted frame");
  assert.ok(accepted * FRAME <= 1_048_576 + FRAME, `the host holds at most input_window (accepted ${accepted} frames)`);
  assert.ok(accepted < frames, "the stalled child did not take everything");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(Math.max(...acks(a).filter((b) => !b.error).map((b) => b.through_input_seq), 0), accepted, "nothing is acked after its refusal");
  assert.equal(proc.trace().some((l) => l.event === "host.link"), false, "the host link stayed up");
  await a.request("session.terminate", { ...key, command_id: "s4-stall-term", grace_ms: 200 });
  await waitFor("terminal.exit", () => a.events.find((e) => e.type === "terminal.exit"));
  a.close();
});

test("review S5: when a session's last view leaves, kairosd ends its host subscription; a later attach streams again", { skip, timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const created = await a.request("session.create", createBody("s5-create"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  const unsubscribed = () => proc.trace().filter((l) => l.event === "stream.unsubscribed" && l.session_id === key.session_id);

  // Two views on two connections: the first leaving keeps the subscription.
  const b = await open(support, proc.token);
  assert.equal((await a.request("session.attach", { ...key, after_seq: null, view_id: "a" })).ok, true);
  assert.equal((await b.request("session.attach", { ...key, after_seq: null, view_id: "b" })).ok, true);
  a.close();
  await a.closed;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(unsubscribed().length, 0, "another view is still attached");

  b.close();
  await b.closed;
  const ended = await waitFor("stream.unsubscribed", () => unsubscribed()[0]);
  assert.equal(ended.ok, true);
  assert.equal(ended.reason, "connection closed");

  const c = await open(support, proc.token);
  assert.equal((await c.request("session.attach", { ...key, after_seq: null, view_id: "c" })).ok, true);
  const lease = await c.request("lease.acquire", { ...key, view_id: "c", takeover: false });
  c.writeRaw(client.inputFrame(key, 1, lease.body.lease_gen, "again\r"));
  await waitFor("echo after re-subscribing", () => printed(c, "again"));
  await c.request("session.terminate", { ...key, command_id: "s5-term", grace_ms: 200 });
  await waitFor("terminal.exit", () => c.events.find((e) => e.type === "terminal.exit"));
  c.close();
});

test("review S2: a host link that closes during adoption is never published; the create retries on a fresh link and the session works", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, ["--test-adopt-delay-ms", "1500"], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const pending = a.request("session.create", createBody("s2-close"));
  // Strike while kairosd holds a listed but unpublished link.
  await waitFor("the first adoption pause", () => proc.trace().find((l) => l.event === "test.adopt_delay"), 10_000);
  host.pid = hostPidFrom(proc);
  const interloper = await supersede(support, 1_000);
  t.after(() => interloper.destroy());
  const created = await pending;
  assert.equal(created.ok, true, JSON.stringify(created.error));
  const attached = proc.trace().filter((l) => l.event === "host.attached");
  assert.equal(attached.length, 1, "only the second, live link was published");
  assert.ok(proc.trace().filter((l) => l.event === "test.adopt_delay").length >= 2, "the closed link's adoption was abandoned and redone");
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  assert.equal((await a.request("session.attach", { ...key, after_seq: null, view_id: "a" })).ok, true);
  const lease = await a.request("lease.acquire", { ...key, view_id: "a", takeover: false });
  a.writeRaw(client.inputFrame(key, 1, lease.body.lease_gen, "live\r"));
  await waitFor("echo over the published link", () => printed(a, "live"));
  await a.request("session.terminate", { ...key, command_id: "s2-close-term", grace_ms: 200 });
  await waitFor("terminal.exit", () => a.events.find((e) => e.type === "terminal.exit"));
  a.close();
});

test("review S2: a create during a reconnect waits for it and opens no second controller link", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const first = await a.request("session.create", createBody("s2-first"));
  assert.equal(first.ok, true, JSON.stringify(first.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));

  const interloper = await supersede(support, 1_000);
  t.after(() => interloper.destroy());
  await waitFor("kairosd reconnecting", () => proc.trace().some((l) => l.event === "host.link" && l.state === "reconnecting"));
  const second = await a.request("session.create", createBody("s2-second"));
  assert.equal(second.ok, true, JSON.stringify(second.error));
  const after = proc.trace().slice(proc.trace().findIndex((l) => l.event === "host.link" && l.state === "reconnecting"));
  const attaches = after.filter((l) => l.event === "host.attached");
  assert.deepEqual(attaches.map((l) => l.mode), ["reconnect"], "one reconnect link, no adopt link beside it");
  for (const s of [first.body, second.body]) await a.request("session.terminate", { ...s, command_id: `s2-term-${s.session_id}`, grace_ms: 200 });
  a.close();
});

test("KAI-012 review of e4296ab: a host that owes refusals and never sends them cannot stall input; past INPUT_STALL_MS kairosd refuses and re-bases", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const fake = fileURLToPath(new URL("./fixtures/coalescing-host.mjs", import.meta.url));
  const proc = await startReady(t, support, [], { hostBin: fake });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const created = await a.request("session.create", createBody("coalesce"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  assert.equal((await a.request("session.attach", { ...key, after_seq: null, view_id: "a" })).ok, true);
  const gen = (await a.request("lease.acquire", { ...key, view_id: "a", takeover: false })).body.lease_gen;

  a.writeRaw(client.inputFrame(key, 1, gen, "a"));
  await waitFor("ack through 1", () => acks(a).some((b) => b.through_input_seq === 1 && !b.error));
  // Frame 2 is refused; the host then owes gap refusals for 3 and 4 and never sends them.
  for (const [seq, text] of [[2, "REFUSE"], [3, "b"], [4, "c"]]) a.writeRaw(client.inputFrame(key, seq, gen, text));
  const refused = await waitFor("an explicit refusal once the wait is over", () => acks(a).find((b) => b.error === "E_INPUT_WINDOW"), 12_000);
  assert.equal(refused.through_input_seq, 1);
  const overdue = proc.trace().find((l) => l.event === "input.refusals_overdue");
  assert.equal(overdue?.missing, 2, "kairosd knew two refusals were missing");

  a.writeRaw(client.inputFrame(key, 5, gen, "d"));
  await waitFor("input flows again, re-based on the host's last_input_seq", () => acks(a).some((b) => b.through_input_seq === 5 && !b.error), 5_000);
  assert.equal(acks(a).filter((b) => b.error && b.error !== "E_INPUT_WINDOW").length, 0, "no gap error reached the client");
  a.close();
});

// SC14 (M1 section 7, explicit resume): resume_argv under the same session_id at runtime_epoch + 1.
async function waitForAsync(what, predicate, ms = 5_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const resumable = (id) => ({ ...createBody(id), argv: ["/bin/sh", "-c", "echo first-gen; exec sleep 600"], resume_argv: ["/bin/cat"] });

test("SC14: resume is refused while the runtime lives; after it ends, resume starts runtime_epoch + 1 under the same session, idempotently, never re-running the original command", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const created = await a.request("session.create", resumable("sc14-create"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  const first = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };

  // Runtime 1's command has run (and, on a recording host, been recorded) before it is ended.
  assert.equal((await a.request("session.attach", { ...first, after_seq: null, view_id: "a" })).ok, true);
  await waitFor("runtime 1 printed first-gen", () => printed(a, "first-gen"));
  const early = await a.request("session.resume", { command_id: "sc14-early", session_id: first.session_id });
  assert.equal(early.error?.code, "E_RESUME_NOT_AVAILABLE", "a live runtime is never resumed past");
  await a.request("session.terminate", { ...first, command_id: "sc14-term", grace_ms: 200 });
  await waitForAsync("runtime 1 exited", async () => (await a.request("session.list")).body.sessions.some((s) => s.session_id === first.session_id && s.runtime_epoch === 1 && s.state === "exited"));

  const resumed = await a.request("session.resume", { command_id: "sc14-resume", session_id: first.session_id });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
  assert.deepEqual(resumed.body, { session_id: first.session_id, runtime_epoch: 2 });
  const again = await a.request("session.resume", { command_id: "sc14-resume", session_id: first.session_id });
  assert.deepEqual(again.body, resumed.body, "a retry by command_id returns the same runtime");
  const rows = (await a.request("session.list")).body.sessions.filter((s) => s.session_id === first.session_id);
  assert.deepEqual(rows.map((s) => [s.runtime_epoch, s.state]).sort(), [[1, "exited"], [2, "running"]], "two generations, no third");
  assert.ok(proc.trace().some((l) => l.event === "session.resume" && l.from_epoch === 1 && l.runtime_epoch === 2));

  // Runtime 2 runs resume_argv (cat), not the original command.
  // KAI-159 D3: a recording host starts runtime 2's stream with runtime 1's recorded output and a
  // divider, through history_through_seq (pty.spawn's answer; the host logs it as history_seeded).
  // Frames after it are runtime 2's own output, so "never re-run" is judged on those alone.
  assert.equal((await a.request("session.attach", { ...resumed.body, after_seq: null, view_id: "a" })).ok, true);
  const lease = await a.request("lease.acquire", { ...resumed.body, view_id: "a", takeover: false });
  a.writeRaw(client.inputFrame(resumed.body, 1, lease.body.lease_gen, "second-gen\r"));
  const seeded = hostLog(support).find((l) => l.event === "history_seeded" && l.session_id === resumed.body.session_id && l.runtime_epoch === 2);
  const through = seeded?.history_through_seq ?? 0;
  t.diagnostic(`runtime 2 history_through_seq: ${through} (0: the host recorded no history)`);
  const runtime2 = (after, upTo = Infinity) => Buffer.concat(a.binaries.filter((b) => b.bin_type === 0x01 && b.session_id === resumed.body.session_id.replaceAll("-", "")
    && b.runtime_epoch === 2 && b.position > after && b.position <= upTo).map((b) => b.payload)).toString("utf8");
  await waitFor("cat echoes in runtime 2", () => runtime2(through).includes("second-gen"));
  assert.equal(runtime2(through).includes("first-gen"), false, "the original command did not run again");
  if (hostLog(support).some((l) => l.event === "recording" && l.enabled === true)) {
    assert.ok(through > 0, "D3: a recording host seeds runtime 2 with runtime 1's history");
    assert.ok(runtime2(0, through).includes("first-gen"), "D3: the history through history_through_seq is runtime 1's recorded output");
  }
  const other = await a.request("session.create", { ...resumable("sc14-other"), resume_argv: ["/bin/cat"] });
  const reused = await a.request("session.resume", { command_id: "sc14-resume", session_id: other.body.session_id });
  assert.equal(reused.error?.code, "E_IDEMPOTENCY_CONFLICT", "a command_id from another session's resume is refused, not replayed");
  const crossType = await a.request("session.resume", { command_id: "sc14-create", session_id: first.session_id });
  assert.equal(crossType.error?.code, "E_IDEMPOTENCY_CONFLICT", "a create's command_id cannot replay as a resume");
  await a.request("session.terminate", { ...other.body, command_id: "sc14-other-term", grace_ms: 200 });
  const live = await a.request("session.resume", { command_id: "sc14-live", session_id: first.session_id });
  assert.equal(live.error?.code, "E_RESUME_NOT_AVAILABLE", "runtime 2 is live now");
  await a.request("session.terminate", { ...resumed.body, command_id: "sc14-term-2", grace_ms: 200 });
  a.close();
});

test("SC14: after a PTY host kill the session is orphaned, and resume starts a new runtime on a new host", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const created = await a.request("session.create", resumable("sc14h-create"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  const firstHost = await waitFor("host.start trace", () => hostPidFrom(proc));
  process.kill(firstHost, "SIGKILL");
  await waitForAsync("the session marked orphaned", async () => (await a.request("session.list")).body.sessions.some((s) => s.session_id === created.body.session_id && s.state === "orphaned"), 15_000);

  const resumed = await a.request("session.resume", { command_id: "sc14h-resume", session_id: created.body.session_id });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
  assert.equal(resumed.body.runtime_epoch, 2);
  const starts = proc.trace().filter((l) => l.event === "host.start");
  assert.equal(starts.length, 2, "the resume started a new host; nothing restarted the dead one on its own");
  host.pid = starts[1].pid;
  const rows = (await a.request("session.list")).body.sessions.filter((s) => s.session_id === created.body.session_id);
  assert.deepEqual(rows.map((s) => [s.runtime_epoch, s.state]).sort(), [[1, "orphaned"], [2, "running"]]);
  await a.request("session.terminate", { ...resumed.body, command_id: "sc14h-term", grace_ms: 200 });
  a.close();
});

// M5 section 5.2 and M4 section 7.3: a replay matches on (command_id, command type, input_hash).
test("E_IDEMPOTENCY_CONFLICT: create and terminate replay a same-body retry, and refuse a changed body or another session's command_id before any work", opts, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: HOST_BIN });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const live = () => a.request("session.list").then((r) => r.body.sessions.filter((s) => s.state === "running").length);

  // session.create
  const created = await a.request("session.create", createBody("idem-create"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  const replay = await a.request("session.create", createBody("idem-create"));
  assert.deepEqual(replay.body, created.body, "(a) the same body replays the receipt");
  const changed = await a.request("session.create", { ...createBody("idem-create"), argv: ["/bin/sh"] });
  assert.equal(changed.error?.code, "E_IDEMPOTENCY_CONFLICT", "(b) a different body conflicts");
  assert.equal(await live(), 1, "(b) and nothing spawned");
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  const other = await a.request("session.create", createBody("idem-other"));
  const otherKey = { session_id: other.body.session_id, runtime_epoch: other.body.runtime_epoch };
  const crossType = await a.request("session.terminate", { ...otherKey, command_id: "idem-create", grace_ms: 200 });
  assert.equal(crossType.error?.code, "E_IDEMPOTENCY_CONFLICT", "(c) a create's command_id cannot end another session");
  assert.equal(await live(), 2, "(c) and nothing was ended");

  // session.terminate
  const ended = await a.request("session.terminate", { ...key, command_id: "idem-term", grace_ms: 200 });
  assert.equal(ended.ok, true, JSON.stringify(ended.error));
  const again = await a.request("session.terminate", { ...key, command_id: "idem-term", grace_ms: 200 });
  assert.deepEqual(again.body, ended.body, "(a) the same body replays the receipt");
  const graceChanged = await a.request("session.terminate", { ...key, command_id: "idem-term", grace_ms: 900 });
  assert.equal(graceChanged.error?.code, "E_IDEMPOTENCY_CONFLICT", "(b) a different grace_ms conflicts");
  const otherSession = await a.request("session.terminate", { ...otherKey, command_id: "idem-term", grace_ms: 200 });
  assert.equal(otherSession.error?.code, "E_IDEMPOTENCY_CONFLICT", "(c) the same command_id on another session conflicts");
  await waitForAsync("the first session exits", async () => (await a.request("session.list")).body.sessions.some((s) => s.session_id === key.session_id && s.state === "exited"));
  assert.equal(await live(), 1, "(c) the other session is still running");

  // session.resume (the SC14 tests cover its replay; here, a changed body)
  const resumeFirst = await a.request("session.resume", { command_id: "idem-resume", session_id: key.session_id });
  assert.equal(resumeFirst.error?.code, "E_RESUME_NOT_AVAILABLE", "createBody records no resume_argv: a refusal writes no receipt");
  const resumeOther = await a.request("session.resume", { command_id: "idem-term", session_id: key.session_id });
  assert.equal(resumeOther.error?.code, "E_IDEMPOTENCY_CONFLICT", "a terminate's command_id cannot replay as a resume");
  await a.request("session.terminate", { ...otherKey, command_id: "idem-term-2", grace_ms: 200 });
  a.close();
});

test("E_IDEMPOTENCY_CONFLICT without a real host (fake M2 host): create and terminate replays match on type and input_hash", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const host = {};
  stopHostAfter(t, host);
  const proc = await startReady(t, support, [], { hostBin: fileURLToPath(new URL("./fixtures/coalescing-host.mjs", import.meta.url)) });
  t.after(() => proc.child.kill("SIGTERM"));
  const a = await open(support, proc.token);
  const created = await a.request("session.create", createBody("fake-idem"));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  host.pid = await waitFor("host.start trace", () => hostPidFrom(proc));
  assert.deepEqual((await a.request("session.create", createBody("fake-idem"))).body, created.body);
  assert.equal((await a.request("session.create", { ...createBody("fake-idem"), cols: 81 })).error?.code, "E_IDEMPOTENCY_CONFLICT");
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
  const ended = await a.request("session.terminate", { ...key, command_id: "fake-term", grace_ms: 100 });
  assert.equal(ended.ok, true, JSON.stringify(ended.error));
  assert.deepEqual((await a.request("session.terminate", { ...key, command_id: "fake-term", grace_ms: 100 })).body, ended.body);
  assert.equal((await a.request("session.terminate", { ...key, command_id: "fake-term", grace_ms: 101 })).error?.code, "E_IDEMPOTENCY_CONFLICT");
  assert.equal((await a.request("session.terminate", { ...key, command_id: "fake-idem", grace_ms: 100 })).error?.code, "E_IDEMPOTENCY_CONFLICT", "a create's command_id is not a terminate's");
  a.close();
});
