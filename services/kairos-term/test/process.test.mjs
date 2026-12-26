import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BIN,
  FRAME_BINARY,
  FrameDecoder,
  LIMITS as PROTOCOL_LIMITS,
  encodeBinary,
  encodeControl,
  parseBinary,
  parseControlBody,
} from "@kairos/ksp/pty";
import { createEngineTerminal } from "@kairos/terminal-state/testing";
import { runTerminalModelProcess } from "../model-process.mjs";

const ENTRY = fileURLToPath(new URL("../main.mjs", import.meta.url));
const SESSION_ID = "12345678-1234-4234-8234-123456789abc";
const PALETTE = {
  fg: "#d0d0d0",
  bg: "#101010",
  cursor: "#ffffff",
  ansi: ["#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
    "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff"],
};

class ModelClient {
  constructor() {
    this.child = spawn(process.execPath, [ENTRY], { stdio: ["pipe", "pipe", "pipe"] });
    this.decoder = new FrameDecoder();
    this.messages = [];
    this.waiters = [];
    this.nextId = 1;
    this.stderr = "";
    this.child.stdout.on("data", (chunk) => {
      for (const frame of this.decoder.push(chunk)) {
        const message = frame.frameType === FRAME_BINARY
          ? { kind: "binary", body: parseBinary(frame.body) }
          : parseControlBody(frame.body);
        this.deliver(message);
      }
    });
    this.child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    this.exited = new Promise((resolve, reject) => {
      this.child.once("error", reject);
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
    });
  }

  deliver(message) {
    const index = this.waiters.findIndex((waiter) => waiter.predicate(message));
    if (index === -1) {
      this.messages.push(message);
      return;
    }
    const [waiter] = this.waiters.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.resolve(message);
  }

  waitFor(predicate, timeoutMs = 5_000) {
    const index = this.messages.findIndex(predicate);
    if (index !== -1) return Promise.resolve(this.messages.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
        reject(new Error(`timed out waiting for model frame; stderr=${this.stderr}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  async request(type, body) {
    const id = `t${this.nextId++}`;
    this.child.stdin.write(encodeControl({ v: 1, kind: "req", id, type, body }));
    return this.waitFor((message) => message?.kind === "res" && message.id === id);
  }

  event(type, body) {
    this.child.stdin.write(encodeControl({ v: 1, kind: "evt", type, body }));
  }

  feed({ epoch, seq, bytes, replay = false }) {
    this.child.stdin.write(encodeBinary({
      binType: BIN.model_feed,
      flags: replay ? 1 : 0,
      sessionId: SESSION_ID,
      runtimeEpoch: epoch,
      position: seq,
      leaseGen: 0,
      payload: Buffer.from(bytes),
    }));
  }

  applied(epoch, through) {
    return this.waitFor((message) => message?.kind === "evt" && message.type === "model.applied"
      && message.body.runtime_epoch === epoch && message.body.through_seq >= through);
  }

  async snapshot(epoch, maxBytes = 8_388_608) {
    const response = await this.request("model.snapshot", {
      session_id: SESSION_ID,
      runtime_epoch: epoch,
      max_bytes: maxBytes,
      wait_ms: 100,
    });
    if (!response.ok) return { response, payload: null };
    const chunks = [];
    for (let index = 0; index < response.body.snapshot.chunks; index += 1) {
      const frame = await this.waitFor((message) => message?.kind === "binary"
        && message.body.binType === BIN.snapshot_chunk
        && message.body.runtimeEpoch === epoch
        && message.body.position === index);
      chunks.push(frame.body.payload);
    }
    return { response, payload: Buffer.concat(chunks) };
  }

  hello(workers = 1) {
    return this.request("model.hello", {
      protocol: { major: 1, minor: 0 },
      host_instance_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workers,
    });
  }

  open(epoch, { cols = 12, rows = 4, firstSeq = 1 } = {}) {
    return this.request("model.open", {
      session_id: SESSION_ID,
      runtime_epoch: epoch,
      cols,
      rows,
      first_seq: firstSeq,
      fidelity: "declared",
      scrollback_lines: 2_000,
      palette: PALETTE,
    });
  }

  async closeInput() {
    this.child.stdin.end();
    return this.exited;
  }
}

function writeTerminal(terminal, bytes) {
  return new Promise((resolve) => terminal.write(bytes, resolve));
}

function visibleText(terminal) {
  const lines = [];
  for (let row = 0; row < terminal.rows; row += 1) {
    lines.push(terminal.buffer.active.getLine(row)?.translateToString(true) ?? "");
  }
  return lines.join("\n");
}

test("real worker-pool models preserve ordered output, resize, snapshots, and epoch separation", async (t) => {
  const client = new ModelClient();
  t.after(() => client.child.kill("SIGKILL"));
  const hello = await client.hello(2);
  assert.equal(hello.ok, true);
  assert.deepEqual(hello.body.engine, { name: "@xterm/headless", version: "6.0.0" });

  assert.equal((await client.open(1)).ok, true);
  assert.equal((await client.open(2)).ok, true, "the same session id may hold distinct runtime epochs");
  client.feed({ epoch: 1, seq: 1, bytes: "alpha\r\nbeta" });
  await client.applied(1, 1);
  client.event("model.resize", { session_id: SESSION_ID, runtime_epoch: 1, seq: 2, cols: 20, rows: 5 });
  await client.applied(1, 2);
  client.feed({ epoch: 1, seq: 3, bytes: "\r\ngamma" });
  client.feed({ epoch: 2, seq: 1, bytes: "epoch-two" });
  await Promise.all([client.applied(1, 3), client.applied(2, 1)]);

  const first = await client.snapshot(1);
  assert.equal(first.response.ok, true);
  assert.equal(first.response.body.snapshot.seq, 3);
  assert.equal(first.response.body.snapshot.cols, 20);
  assert.equal(first.response.body.snapshot.rows, 5);
  assert.equal(first.payload.length, first.response.body.snapshot.bytes);
  assert.equal(createHash("sha256").update(first.payload).digest("hex"), first.response.body.snapshot.sha256);
  const restored = createEngineTerminal({ cols: 20, rows: 5, scrollback: 2_000 });
  await writeTerminal(restored, first.payload);
  assert.match(visibleText(restored), /alpha[\s\S]*beta[\s\S]*gamma/);
  restored.dispose();

  const second = await client.snapshot(2);
  assert.equal(second.response.ok, true);
  assert.match(second.payload.toString("utf8"), /epoch-two/);
  assert.doesNotMatch(second.payload.toString("utf8"), /alpha|beta|gamma/);

  const exited = await client.closeInput();
  assert.deepEqual(exited, { code: 0, signal: null });
  assert.equal(client.stderr, "");
});

test("valid but refused requests return closed protocol errors without stopping the process", async (t) => {
  const client = new ModelClient();
  t.after(() => client.child.kill("SIGKILL"));
  assert.equal((await client.hello()).ok, true);

  const missing = await client.request("model.snapshot", {
    session_id: SESSION_ID,
    runtime_epoch: 99,
    max_bytes: 1024,
    wait_ms: 0,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "E_MODEL_UNAVAILABLE");

  const invalid = await client.request("model.open", {
    session_id: SESSION_ID,
    runtime_epoch: 1,
    cols: 80,
    rows: 24,
    first_seq: 1,
    fidelity: "declared",
    scrollback_lines: 2_000,
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "E_SCHEMA");
  const unknown = await client.request("model.no_such_request", {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "E_UNKNOWN_TYPE");

  assert.equal((await client.open(1, { cols: 500, rows: 200 })).ok, true);
  client.feed({ epoch: 1, seq: 1, bytes: "x" });
  await client.applied(1, 1);
  const refused = await client.snapshot(1, 1);
  assert.equal(refused.response.ok, false);
  assert.equal(refused.response.error.code, "E_SNAPSHOT_UNFAITHFUL");
  assert.equal(refused.response.error.retryable, false);
  assert.deepEqual(refused.response.error.details, { reason: "over_cap" });

  assert.deepEqual(await client.closeInput(), { code: 0, signal: null });
});

test("close waits for its accepted output without disrupting another real worker-pool session", async (t) => {
  const client = new ModelClient();
  t.after(() => client.child.kill("SIGKILL"));
  assert.equal((await client.hello(2)).ok, true);
  assert.equal((await client.open(1)).ok, true);
  assert.equal((await client.open(2)).ok, true);

  client.feed({ epoch: 1, seq: 1, bytes: Buffer.alloc(65_536, 0x61) });
  const closed = await client.request("model.close", { session_id: SESSION_ID, runtime_epoch: 1 });
  assert.equal(closed.ok, true, "close responds only after the accepted apply barrier settles");
  assert.equal((await client.request("model.ping", {})).ok, true);

  client.feed({ epoch: 2, seq: 1, bytes: "unrelated-session-stays-live" });
  await client.applied(2, 1);
  const snapshot = await client.snapshot(2);
  assert.equal(snapshot.response.ok, true);
  assert.match(snapshot.payload.toString("utf8"), /unrelated-session-stays-live/);
  assert.deepEqual(await client.closeInput(), { code: 0, signal: null });
});

test("out-of-order terminal bytes fail closed without leaking their content to diagnostics", async (t) => {
  const client = new ModelClient();
  t.after(() => client.child.kill("SIGKILL"));
  assert.equal((await client.hello()).ok, true);
  assert.equal((await client.open(1)).ok, true);
  client.feed({ epoch: 1, seq: 2, bytes: "terminal-secret-never-log" });
  const exited = await client.exited;
  assert.equal(exited.code, 3);
  assert.doesNotMatch(client.stderr, /terminal-secret-never-log/);
  assert.match(client.stderr, /^kairos-term: model operation failure\n$/);
});

test("an invalid envelope fences a valid hello later in the same input chunk", async (t) => {
  const client = new ModelClient();
  t.after(() => client.child.kill("SIGKILL"));
  const invalid = encodeControl({ v: 1, kind: "req" });
  const hello = encodeControl({
    v: 1,
    kind: "req",
    id: "must-not-run",
    type: "model.hello",
    body: {
      protocol: { major: 1, minor: 0 },
      host_instance_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workers: 1,
    },
  });
  client.child.stdin.write(Buffer.concat([invalid, hello]));
  const exited = await client.exited;
  assert.equal(exited.code, 3);
  assert.equal(client.messages.some((message) => message?.id === "must-not-run"), false);
  assert.match(client.stderr, /^kairos-term: invalid envelope\n$/);
});

test("blocked stdout cannot make EOF wait forever or retain real worker threads", async () => {
  class BlockedOutput extends Writable {
    _write(_chunk, _encoding, callback) {
      this.pendingCallback = callback;
    }

    _destroy(error, callback) {
      this.pendingCallback?.(error ?? new Error("blocked output destroyed"));
      this.pendingCallback = null;
      callback();
    }
  }

  const input = new PassThrough();
  const output = new BlockedOutput();
  const diagnostics = new PassThrough();
  let diagnosticText = "";
  diagnostics.on("data", (chunk) => {
    diagnosticText += chunk.toString("utf8");
  });
  const completion = runTerminalModelProcess({ input, output, diagnostics });
  input.end(encodeControl({
    v: 1,
    kind: "req",
    id: "hello",
    type: "model.hello",
    body: {
      protocol: { major: 1, minor: 0 },
      host_instance_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workers: 2,
    },
  }));
  const code = await Promise.race([
    completion,
    new Promise((_, reject) => setTimeout(() => reject(new Error("model process did not complete after bounded shutdown")), 3_000)),
  ]);
  assert.equal(code, 3);
  assert.equal(diagnosticText, "kairos-term: bounded shutdown timeout\n");
});

test("clean EOF child exits without retaining its shutdown deadline timer", async (t) => {
  const client = new ModelClient();
  t.after(() => client.child.kill("SIGKILL"));
  assert.equal((await client.hello()).ok, true);
  const eofStartedAt = Date.now();
  assert.deepEqual(await client.closeInput(), { code: 0, signal: null });
  assert.ok(
    Date.now() - eofStartedAt < PROTOCOL_LIMITS.exit_drain_ms,
    "clean EOF must not wait for the one-second shutdown deadline",
  );
  assert.equal(client.stderr, "");
});

test("a failed worker-pool self-test refuses hello and terminates the pool", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const diagnostics = new PassThrough();
  const frames = [];
  const decoder = new FrameDecoder();
  output.on("data", (chunk) => {
    for (const frame of decoder.push(chunk)) frames.push(parseControlBody(frame.body));
  });
  let terminations = 0;
  const createAdapter = () => ({
    engine: { name: "failed-probe", version: "1", adapterVersion: "1" },
    workers: 1,
    selfTest: () => ({ ok: false, failed: ["probe"] }),
    selfTestAsync: async () => ({ ok: false, failed: ["probe"] }),
    open: () => {
      throw new Error("a failed pool must never open a model");
    },
    terminate: async () => {
      terminations += 1;
    },
  });
  const completion = runTerminalModelProcess({ input, output, diagnostics, createAdapter });
  input.end(encodeControl({
    v: 1,
    kind: "req",
    id: "hello",
    type: "model.hello",
    body: {
      protocol: { major: 1, minor: 0 },
      host_instance_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workers: 1,
    },
  }));
  assert.equal(await completion, 0);
  assert.equal(terminations, 1);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, "E_MODEL_UNAVAILABLE");
  assert.equal(frames[0].error.retryable, false);
});

test("package declares the recursive runtime dependency closure without a lockfile edit", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.name, "@kairos/kairos-term");
  assert.equal(manifest.dependencies["@kairos/ksp"], "workspace:*");
  assert.equal(manifest.dependencies["@kairos/terminal-state"], "workspace:*");
});
