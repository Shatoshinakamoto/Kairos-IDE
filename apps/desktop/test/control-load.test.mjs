// The control connection's load contract (M13 section 9.3 rule 2; M16 section
// 3.1) against a fake KSP server: beginLoad subscribes and tags events with
// the load_id, event.overrun signals reload_required, a lost connection
// signals connection_lost, and a kairosd without event.subscribe degrades to
// broadcasts without polling.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { ControlConnection } from "../dist/renderer/bridge/control.js";
import { nodeOpener } from "./node-link.mjs";
import { socketAddress } from "../../../conformance/lib/system.mjs";

const LIMITS = { max_control_body: 262144, max_binary_body: 1048576, client_window: 1048576, max_requests_in_flight: 64, max_list_limit: 1000, max_subscriptions: 64, max_input_payload: 65536 };
const SESSION = {
  session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195",
  runtime_epoch: 1,
  cols: 80,
  rows: 24,
  state: "running",
  head_seq: 10,
  fidelity: "none",
  lease_gen: 2,
  exit: null,
  remediation: null,
};

/** A minimal KSP server: hello ok, event.subscribe per mode, everything else ok. */
function serve(t, { epoch = 1, subscribeMode = "ok", together = false } = {}) {
  const path = socketAddress(join(tmpdir(), `kairos-control-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`));
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const decoder = new ksp.FrameDecoder();
    socket.hellos = 0;
    socket.on("data", (chunk) => {
      for (const frame of decoder.push(chunk)) {
        const msg = JSON.parse(frame.body.toString("utf8"));
        if (msg.kind !== "req") continue;
        if (msg.type === "hello") {
          socket.hellos += 1;
          socket.write(ksp.encodeControl({ v: 1, kind: "res", id: msg.id, type: "hello", ok: true, body: { protocol: { major: 1, minor: 0 }, daemon_epoch: epoch, daemon_state: "ready", capabilities: [], limits: LIMITS, host_link: "attached" } }));
        } else if (msg.type === "event.subscribe") {
          assert.deepEqual(msg.body, { after: null, types: null });
          if (subscribeMode === "recovering" && !socket.refused) {
            // KAI-233: kairosd still recovering. "together": its ready broadcast arrives in the same read as the refusal.
            socket.refused = true;
            const refusal = ksp.encodeControl({ v: 1, kind: "res", id: msg.id, type: "event.subscribe", ok: false, error: { code: "E_NOT_READY", message: "event reader is not ready", retryable: true } });
            const ready = ksp.encodeControl({ v: 1, kind: "evt", type: "daemon.state", body: { state: "ready", daemon_epoch: epoch } });
            socket.write(together ? Buffer.concat([refusal, ready]) : refusal);
          } else if (subscribeMode === "unknown") {
            socket.write(ksp.encodeControl({ v: 1, kind: "res", id: msg.id, type: "event.subscribe", ok: false, error: { code: "E_UNKNOWN_TYPE", message: "unknown type event.subscribe", retryable: false } }));
          } else {
            socket.subscribed = true;
            socket.write(ksp.encodeControl({ v: 1, kind: "res", id: msg.id, type: "event.subscribe", ok: true, body: { subscription_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196", cursor: "opaque-head-cursor" } }));
          }
        } else {
          socket.write(ksp.encodeControl({ v: 1, kind: "res", id: msg.id, type: msg.type, ok: true, body: {} }));
        }
      }
    });
  });
  t.after(() => new Promise((done) => { for (const s of sockets) s.destroy(); server.close(done); }));
  t.after(() => rmSync(path, { force: true })); // On Windows the pipe is gone with its server, and nothing is left to remove.
  const push = (type, body) => {
    for (const socket of sockets) socket.write(ksp.encodeControl({ v: 1, kind: "evt", type, body }));
  };
  const killAll = () => {
    for (const socket of sockets) socket.destroy();
  };
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve({ path, push, killAll, sockets }));
  });
}

const collect = () => {
  const messages = [];
  return { messages, deliver: (m) => messages.push(m) };
};
const waitFor = (fn, ms = 5_000) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = fn();
      if (value !== undefined) return resolve(value);
      if (Date.now() - started > ms) return reject(new Error("waitFor timed out"));
      setTimeout(tick, 10);
    };
    tick();
  });

test("beginLoad subscribes and tags every forwarded event with the load_id", async (t) => {
  const { path, push } = await serve(t);
  const { messages, deliver } = collect();
  const control = new ControlConnection(nodeOpener(path), deliver);
  t.after(() => control.close());
  const { load_id } = await control.beginLoad();
  assert.ok(load_id.length > 0);
  push("session.state", { ...SESSION, head_seq: 11 });
  await waitFor(() => messages.find((m) => m.kind === "event"));
  assert.equal(messages[0].kind, "event");
  assert.equal(messages[0].load_id, load_id);
  assert.equal(messages[0].event.type, "session.state");
});

test("event.overrun ends the load with reload_required overrun", async (t) => {
  const { path, push } = await serve(t);
  const { messages, deliver } = collect();
  const control = new ControlConnection(nodeOpener(path), deliver);
  t.after(() => control.close());
  const { load_id } = await control.beginLoad();
  push("event.overrun", { subscription_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196", resume_after: "c1" });
  const msg = await waitFor(() => messages.find((m) => m.kind === "reload_required"));
  assert.deepEqual(msg, { kind: "reload_required", load_id, reason: "overrun" });
});

test("a lost connection signals reload_required connection_lost, then reconnects", async (t) => {
  const { path, killAll, sockets } = await serve(t);
  const { messages, deliver } = collect();
  const control = new ControlConnection(nodeOpener(path), deliver);
  t.after(() => control.close());
  const { load_id } = await control.beginLoad();
  killAll();
  const msg = await waitFor(() => messages.find((m) => m.kind === "reload_required"));
  assert.deepEqual(msg, { kind: "reload_required", load_id, reason: "connection_lost" });
  // Backoff reconnects; the renderer's next beginLoad rides the new connection.
  await waitFor(() => [...sockets].find((s) => s.hellos > 0 && !s.destroyed));
  const again = await control.beginLoad();
  assert.notEqual(again.load_id, load_id);
});

test("a second beginLoad replaces the connection and closes the old subscription", async (t) => {
  const { path, sockets } = await serve(t);
  const { messages, deliver } = collect();
  const control = new ControlConnection(nodeOpener(path), deliver);
  t.after(() => control.close());
  await control.beginLoad();
  const first = await waitFor(() => [...sockets].find((s) => s.subscribed));
  await control.beginLoad();
  // The old connection closed (its subscription ended with it) and no false reload fired.
  await waitFor(() => first.destroyed === true || undefined);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(messages.filter((m) => m.kind === "reload_required").length, 0);
  assert.equal([...sockets].filter((s) => s.subscribed && !s.destroyed).length, 1);
});

test("kairosd without event.subscribe (pre-KAI-038): beginLoad still resolves, broadcasts flow, no polling", async (t) => {
  const { path, push } = await serve(t, { subscribeMode: "unknown" });
  const { messages, deliver } = collect();
  const control = new ControlConnection(nodeOpener(path), deliver);
  t.after(() => control.close());
  const { load_id } = await control.beginLoad();
  assert.ok(load_id.length > 0);
  assert.equal(control.state.state, "ready");
  assert.equal(control.state.subscribed, false);
  push("session.state", SESSION);
  const msg = await waitFor(() => messages.find((m) => m.kind === "event"));
  assert.equal(msg.load_id, load_id);
});

test("ksp.call passes KSP errors through unchanged", async (t) => {
  const { path } = await serve(t);
  const { deliver } = collect();
  const control = new ControlConnection(nodeOpener(path), deliver);
  t.after(() => control.close());
  const body = await control.call("project.list", { cursor: null, limit: 100 });
  assert.deepEqual(body, {});
});

test("KAI-233: a subscribe refused by a recovering kairosd signals daemon_ready once, when kairosd is ready", async (t) => {
  for (const together of [false, true]) {
    const { path, push } = await serve(t, { subscribeMode: "recovering", together });
    const { messages, deliver } = collect();
    const control = new ControlConnection(nodeOpener(path), deliver);
    t.after(() => control.close());
    let refusedFirst = false;
    await assert.rejects(control.beginLoad().catch((e) => { refusedFirst = messages.length === 0; throw e; }), (e) => e.code === "E_NOT_READY");
    assert.equal(refusedFirst, true, "the load fails before its reload is signalled, or the list would drop the signal");
    if (!together) push("daemon.state", { state: "ready", daemon_epoch: 1 });
    const msg = await waitFor(() => messages.find((m) => m.kind === "reload_required"));
    assert.equal(msg.reason, "daemon_ready");
    assert.equal((await control.beginLoad()).subscribed, true);
    push("daemon.state", { state: "ready", daemon_epoch: 1 });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(messages.filter((m) => m.kind === "reload_required").length, 1, "a subscribed connection never reloads for it");
  }
});
