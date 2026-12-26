// The conformance driver: one controller connection to a candidate host.
// Every frame the host sends is audited against M2 section 4 and the pty/v1
// schemas (AU-01). Streams are checked for contiguous seq (rule O4).
import { createConnection } from "node:net";
import { pty } from "@kairos/ksp";
import { BIN, BINARY, Reader, binary, control, parseBinaryBody } from "./codec.mjs";

const schemas = new pty.SchemaRegistry();
export const LIMITS = pty.LIMITS;

export class ProtocolError extends Error {
  constructor(type, error) {
    super(`${type} -> ${error.code}: ${error.message}${error.details ? ` ${JSON.stringify(error.details)}` : ""}`);
    this.code = error.code;
    this.retryable = error.retryable;
    this.details = error.details;
  }
}

export class Timeout extends Error {}

export function keyOf(key) {
  return `${key.session_id}/${key.runtime_epoch}`;
}

/**
 * What a Windows console adds to the text a child writes. The console draws the text on a screen of its
 * own and sends on what it drew: the text, and between it colours, cursor moves, the window title and the
 * ends of full lines. GATES.md G21 therefore compares the text on Windows, not the bytes.
 */
// eslint-disable-next-line no-control-regex -- control characters are what this looks for
const DRAWN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-Z\\^-~]|\r\n/g;

/** Per-key stream state as the driver observed it. */
export class Stream {
  constructor() {
    this.events = [];
    this.chunks = [];
    this.bytes = 0;
    this.expect = null;
    this.exit = null;
    this.overruns = [];
    // The stream.overrun that ended the current subscription, or null while it is live (M2 §7.8).
    this.ended = null;
    // Subscriptions taken again after an overrun, for callers that opted in with `resubscribe`.
    this.resubscribed = [];
    this.resizes = [];
    this.snapshot = [];
  }

  get output() {
    return Buffer.concat(this.chunks);
  }

  /** What the child wrote, as text. */
  get text() {
    const text = this.output.toString("utf8");
    return process.platform === "win32" ? text.replace(DRAWN, "") : text;
  }

  /** What the child wrote, for a comparison with a payload: every byte, on Windows every character. */
  get written() {
    return process.platform === "win32" ? Buffer.from(this.text) : this.output;
  }

  get lastSeq() {
    return this.events.length ? this.events[this.events.length - 1].seq : 0;
  }
}

export class Client {
  static async connect(endpoint, { token, epoch = 1, major = 1, hello = true, audit = true } = {}) {
    const client = new Client(endpoint, audit);
    await client.opened;
    if (hello) {
      client.welcome = await client.hello({ token, epoch, major });
    }
    return client;
  }

  constructor(endpoint, audit) {
    this.socket = createConnection(endpoint);
    this.socket.setNoDelay(true);
    this.reader = new Reader();
    this.pending = new Map();
    this.nextId = 1;
    this.events = [];
    this.waiters = new Set();
    this.streams = new Map();
    this.auditErrors = [];
    this.audit = audit;
    this.closed = false;
    this.paused = false;
    this.opened = new Promise((resolve, reject) => {
      this.socket.once("connect", resolve);
      this.socket.once("error", reject);
    });
    this.closedPromise = new Promise((resolve) => this.socket.once("close", resolve));
    this.socket.on("error", () => {});
    this.socket.on("data", (chunk) => this.onData(chunk));
    this.socket.on("close", () => {
      this.closed = true;
      for (const { reject, type } of this.pending.values()) {
        reject(new Error(`connection closed before ${type} was answered`));
      }
      this.pending.clear();
      this.wake();
    });
  }

  stream(key) {
    const k = typeof key === "string" ? key : keyOf(key);
    let stream = this.streams.get(k);
    if (!stream) {
      stream = new Stream();
      this.streams.set(k, stream);
    }
    return stream;
  }

  auditFail(message) {
    if (this.audit) {
      this.auditErrors.push(message);
    }
  }

  onData(chunk) {
    for (const f of this.reader.push(chunk)) {
      if (f.violation) {
        this.auditFail(`M2 §4.1: ${f.violation}`);
        continue;
      }
      if (f.type === BINARY) {
        this.onBinary(f.body);
      } else {
        this.onControl(f.body);
      }
    }
    this.wake();
  }

  onBinary(body) {
    let b;
    try {
      b = parseBinaryBody(body);
    } catch (error) {
      this.auditFail(`M2 §4.3: ${error.message}`);
      return;
    }
    if (b.reserved !== 0 || b.leaseGen !== 0 || b.flags !== 0) {
      this.auditFail(`M2 §4.3: host binary frame has reserved=${b.reserved} lease_gen=${b.leaseGen} bin_flags=${b.flags}`);
    }
    const stream = this.stream(`${b.sessionId}/${b.epoch}`);
    if (b.binType === BIN.output) {
      if (b.payload.length > LIMITS.max_output_chunk) {
        this.auditFail(`M2 §4.4: output payload ${b.payload.length} exceeds max_output_chunk`);
      }
      this.onStreamEvent(stream, { seq: b.position, kind: "output", payload: Buffer.from(b.payload), at: performance.now() });
    } else if (b.binType === BIN.snapshot_chunk) {
      stream.snapshot.push({ index: b.position, payload: Buffer.from(b.payload) });
    } else {
      this.auditFail(`M2 §4.5: host sent bin_type ${b.binType}, which travels the other way`);
    }
  }

  onStreamEvent(stream, event) {
    if (stream.expect !== null && event.seq !== stream.expect) {
      this.auditFail(`M2 §8.1 O4: expected seq ${stream.expect}, got ${event.seq} (${event.kind})`);
    }
    if (stream.exit !== null) {
      this.auditFail(`M2 §8.1 O3: ${event.kind} seq ${event.seq} after stream.exit`);
    }
    stream.expect = event.seq + 1;
    stream.events.push(event);
    if (stream.autoAck && !stream.ackQueued) {
      stream.ackQueued = true;
      setImmediate(() => {
        stream.ackQueued = false;
        if (stream.autoAck && stream.key) {
          this.ack(stream.key, stream.lastSeq);
        }
      });
    }
    if (event.kind === "output") {
      stream.chunks.push(event.payload);
      stream.bytes += event.payload.length;
    } else if (event.kind === "resize") {
      stream.resizes.push(event);
    } else if (event.kind === "exit") {
      stream.exit = event;
    }
  }

  onControl(raw) {
    let message;
    try {
      message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
    } catch {
      this.auditFail("M2 §4.2: control body is not UTF-8 JSON");
      return;
    }
    const envelopeError = schemas.validate("envelope.schema.json#/$defs/Envelope", message);
    if (envelopeError) {
      this.auditFail(`M2 §4.2: invalid envelope: ${envelopeError}`);
      return;
    }
    if (message.kind === "res") {
      this.onResponse(message);
      return;
    }
    if (message.kind !== "evt") {
      this.auditFail(`M2 §4.2: host sent a ${message.kind}`);
      return;
    }
    const ref = `events.schema.json#/$defs/${message.type}`;
    if (!schemas.has(ref)) {
      this.auditFail(`M2 §7.1: unknown host event ${message.type}`);
    } else {
      const error = schemas.validate(ref, message.body);
      if (error) {
        this.auditFail(`M2 §7 ${message.type}: ${error}`);
      }
    }
    const body = message.body;
    const event = { type: message.type, body, at: performance.now() };
    if (message.type === "connection.error" && body.code === "E_INTERNAL") {
      this.auditFail("M2 §12: host reported E_INTERNAL");
    }
    if (message.type === "stream.resize") {
      this.onStreamEvent(this.stream(body), { seq: body.seq, kind: "resize", dims: { cols: body.cols, rows: body.rows }, at: event.at });
    } else if (message.type === "stream.exit") {
      this.onStreamEvent(this.stream(body), { seq: body.seq, kind: "exit", exit: body.exit, at: event.at });
    } else if (message.type === "stream.overrun") {
      const stream = this.stream(body);
      stream.overruns.push(body);
      stream.expect = null;
      if (stream.resubscribe) {
        this.resubscribeAfter(stream, body);
      } else {
        stream.ended = body;
      }
    }
    this.events.push(event);
  }

  /**
   * M2 §7.8: an overrun ends the subscription, and the caller must subscribe again. A production
   * viewer takes a snapshot and subscribes from just after it. The suite runs these streams with
   * `--model none`, so there is no snapshot; it subscribes from `latest`, as near the head as a
   * snapshot would be. (`oldest` sits at the edge the ring is overwriting, so under a flood it
   * overruns again at once.) A session that already exited has nothing after `latest`, so the
   * suite subscribes again from its final event, the exit (M2 §8.1 O3). The declared loss stays
   * in `overruns`; the events between it and the new `first_seq` were never delivered.
   */
  resubscribeAfter(stream, overrun, from = "latest") {
    const key = { session_id: overrun.session_id, runtime_epoch: overrun.runtime_epoch };
    this.requestRaw("stream.subscribe", { ...key, mode: "lossy", from_seq: from, priority: stream.priority ?? "normal" }, { resubscribe: true }).then(
      (response) => {
        if (response.ok) {
          stream.resubscribed.push({ after: overrun, from, first_seq: response.body.first_seq, state: response.body.state });
          if (from === "latest" && (response.body.state === "exited" || response.body.state === "failed") && response.body.head_seq > 0) {
            this.resubscribeAfter(stream, overrun, response.body.head_seq);
          }
        } else {
          stream.ended = { ...overrun, resubscribe_error: response.error.code };
          this.wake();
        }
      },
      (error) => {
        stream.ended = { ...overrun, resubscribe_error: error.message };
        this.wake();
      },
    );
  }

  /** The failure for a wait on a stream whose subscription an overrun ended. */
  static endedError(stream, clause) {
    const o = stream.ended;
    const retry = o.resubscribe_error ? `; subscribing again failed with ${o.resubscribe_error}` : "";
    return new Error(`${clause}: the subscription ended with stream.overrun (lost seq ${o.lost_from_seq}-${o.lost_through_seq}, head ${o.head_seq})${retry}. M2 §7.8: the caller must subscribe again; pass resubscribe: true, or subscribe lossless where every byte counts`);
  }

  onResponse(message) {
    const pending = this.pending.get(message.id);
    if (!pending) {
      this.auditFail(`M2 §4.2: response for unknown id ${message.id}`);
      return;
    }
    this.pending.delete(message.id);
    const expectedType = pending.type === "host.hello" && message.ok ? "host.welcome" : pending.type;
    if (message.type !== expectedType) {
      this.auditFail(`M2 §4.2: response type ${message.type}, expected ${expectedType}`);
    }
    if (message.ok) {
      const ref = `responses.schema.json#/$defs/${message.type}`;
      if (schemas.has(ref)) {
        const error = schemas.validate(ref, message.body);
        if (error) {
          this.auditFail(`M2 §7 ${message.type} response: ${error}`);
        }
      }
      if (pending.type === "stream.subscribe" && pending.body) {
        // Set the expected seq before any frame that follows in the same chunk is parsed.
        const stream = this.stream(pending.body);
        // Rules O3 and O4 hold per subscription; a new subscription starts a new check.
        stream.exit = null;
        stream.ended = null;
        stream.expect = message.body.first_seq;
        stream.subscribed = message.body;
        stream.priority = pending.body.priority;
        stream.resubscribe = pending.resubscribe === true;
        stream.key = { session_id: pending.body.session_id, runtime_epoch: pending.body.runtime_epoch };
        stream.autoAck = pending.body.mode === "lossless" && pending.autoAck !== false;
      }
      pending.resolve({ ok: true, body: message.body });
    } else {
      if (message.error.code === "E_INTERNAL") {
        this.auditFail(`M2 §12: ${pending.type} returned E_INTERNAL`);
      }
      pending.resolve({ ok: false, error: message.error });
    }
  }

  wake() {
    for (const waiter of [...this.waiters]) {
      waiter();
    }
  }

  /** Waits until `predicate()` is truthy; rejects naming `clause` after `timeoutMs`. */
  until(predicate, timeoutMs, clause) {
    return new Promise((resolve, reject) => {
      const check = () => {
        let value;
        try {
          value = predicate();
        } catch (error) {
          cleanup();
          reject(error);
          return;
        }
        if (value) {
          cleanup();
          resolve(value);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Timeout(`timed out after ${timeoutMs} ms waiting for: ${clause}`));
      }, timeoutMs);
      // Predicates over files or the process table change without any frame arriving.
      const poll = setInterval(check, 25);
      const cleanup = () => {
        clearTimeout(timer);
        clearInterval(poll);
        this.waiters.delete(check);
      };
      this.waiters.add(check);
      check();
    });
  }

  /** Waits for an event at or after index `from` (default: any event so far). */
  waitEvent(type, match = () => true, timeoutMs = 10_000, clause = type, from = 0) {
    return this.until(() => this.events.slice(from).find((event) => event.type === type && match(event.body)), timeoutMs, clause);
  }

  findEvent(type, match = () => true, from = 0) {
    return this.events.slice(from).find((event) => event.type === type && match(event.body));
  }

  write(buf) {
    this.socket.write(buf);
  }

  send(message) {
    this.socket.write(control(message));
  }

  requestRaw(type, body = {}, options = {}) {
    const { timeoutMs = 15_000, id } = options;
    const requestId = id ?? `c${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Timeout(`${type} was not answered within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(requestId, {
        type,
        body,
        autoAck: options.autoAck,
        resubscribe: options.resubscribe,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send({ v: 1, kind: "req", id: requestId, type, body });
    });
  }

  async request(type, body = {}, options) {
    const response = await this.requestRaw(type, body, options);
    if (!response.ok) {
      throw new ProtocolError(type, response.error);
    }
    return response.body;
  }

  /** Resolves to the error object; fails if the request succeeded. */
  async expectError(type, body, code, clause) {
    const response = await this.requestRaw(type, body);
    if (response.ok) {
      throw new Error(`${clause}: ${type} succeeded, expected ${code}`);
    }
    if (response.error.code !== code) {
      throw new Error(`${clause}: ${type} returned ${response.error.code}, expected ${code}`);
    }
    return response.error;
  }

  hello({ token, epoch, major = 1 }) {
    return this.request("host.hello", {
      protocol: { major, minor: 0 },
      role: "controller",
      controller_epoch: epoch,
      token,
      capabilities: [],
      client: { name: "kairos-conformance", version: "1" },
    });
  }

  event(type, body) {
    this.send({ v: 1, kind: "evt", type, body });
  }

  input(key, inputSeq, leaseGen, payload) {
    this.write(binary({ binType: BIN.input, sessionId: key.session_id, epoch: key.runtime_epoch, position: inputSeq, leaseGen, payload: Buffer.from(payload) }));
  }

  /**
   * Lossless subscriptions acknowledge every event unless `autoAck` is false. A lossy one with
   * `resubscribe` subscribes again after each stream.overrun, as a production viewer does
   * (M2 §8.2 F3), so a wait for its exit still ends.
   */
  async subscribe(key, { mode = "lossy", from = "oldest", priority = "normal", autoAck = true, resubscribe = false } = {}) {
    return this.request("stream.subscribe", { session_id: key.session_id, runtime_epoch: key.runtime_epoch, mode, from_seq: from, priority }, { autoAck, resubscribe });
  }

  ack(key, through) {
    this.event("stream.ack", { ...key, through_seq: through });
  }

  waitOutput(key, pattern, timeoutMs = 10_000, clause = `output matching ${pattern}`) {
    const stream = this.stream(key);
    return this.until(() => {
      const text = stream.text;
      const found = typeof pattern === "string" ? text.includes(pattern) && text : pattern.exec(text);
      if (!found && stream.ended) {
        throw Client.endedError(stream, clause);
      }
      return found;
    }, timeoutMs, clause);
  }

  /** Fails at once, naming the overrun, if the subscription ended without an exit. */
  waitExit(key, timeoutMs = 15_000, clause = "stream.exit") {
    const stream = this.stream(key);
    return this.until(() => {
      if (!stream.exit && stream.ended) {
        throw Client.endedError(stream, clause);
      }
      return stream.exit;
    }, timeoutMs, clause);
  }

  close() {
    this.socket.destroy();
    return this.closedPromise;
  }
}
