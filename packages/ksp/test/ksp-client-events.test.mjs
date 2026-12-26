// KspClient event delivery (M13 section 9.3): with `onEvent` the client
// streams each event to the handler and retains nothing, so a long-lived
// client such as the desktop main process holds no growing event list.
// Without it, every event is retained in `events` for tests, as before.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { socketAddress } from "../../../conformance/lib/system.mjs";

const STATE_BODY = {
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

const stateEvent = (headSeq) => ksp.encodeControl({ v: 1, kind: "evt", type: "session.state", body: { ...STATE_BODY, head_seq: headSeq } });

/** Serves the given frames; a frame may be a function of the socket for delayed writes. */
function serve(t, frames) {
  const path = socketAddress(join(tmpdir(), `kairos-ksp-client-${process.pid}-${Math.random().toString(36).slice(2, 10)}.sock`));
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    for (const frame of frames) {
      if (typeof frame === "function") frame(socket);
      else socket.write(frame);
    }
  });
  // Destroy live connections before closing, so this hook cannot wait on a client.
  t.after(() => new Promise((done) => { for (const socket of sockets) socket.destroy(); server.close(done); }));
  if (!path.startsWith("\\\\.\\pipe\\")) t.after(() => rmSync(path, { force: true })); // A pipe is no file.
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve(path));
  });
}

test("onEvent delivers every event in order and retains none", { timeout: 30_000 }, async (t) => {
  const path = await serve(t, [stateEvent(10), stateEvent(11)]);
  const seen = [];
  const client = await ksp.KspClient.connect(path, { onEvent: (event) => seen.push(event) });
  t.after(() => client.close());
  await client.waitEvent((e) => e.type === "session.state" && e.body["head_seq"] === 11);
  assert.deepEqual(seen.map((e) => e.body["head_seq"]), [10, 11]);
  assert.deepEqual(client.events, []);
  assert.deepEqual(client.violations, []);
});

test("without onEvent every event is retained, as before", { timeout: 30_000 }, async (t) => {
  const path = await serve(t, [stateEvent(10)]);
  const client = await ksp.KspClient.connect(path);
  t.after(() => client.close());
  const event = await client.waitEvent((e) => e.type === "session.state");
  assert.equal(event.body["head_seq"], 10);
  assert.equal(client.events.length, 1);
  assert.deepEqual(client.violations, []);
});

test("with onEvent, waitEvent still matches an event that arrives after the wait starts", { timeout: 30_000 }, async (t) => {
  const path = await serve(t, [
    stateEvent(10),
    (socket) => setTimeout(() => socket.write(stateEvent(11)), 50),
  ]);
  const seen = [];
  const client = await ksp.KspClient.connect(path, { onEvent: (event) => seen.push(event) });
  t.after(() => client.close());
  const event = await client.waitEvent((e) => e.body["head_seq"] === 11);
  assert.equal(event.type, "session.state");
  assert.deepEqual(seen.map((e) => e.body["head_seq"]), [10, 11]);
  assert.deepEqual(client.events, []);
});
