// Shared helpers for the KAI-008 packaging stubs. These stand in for the real
// daemons (KAI-010) so packaging, signing, staging, and update drills carry the
// realistic payload. They speak a tiny newline-JSON protocol, not KSP. When the
// payload ships the Rust host (manifest host_impl "portable-pty"), the stubs
// reach it with the minimal M2 pty/v1 client at the end of this file.
// ES modules: the runtime folder carries {"type":"module"}; native addons
// load through createRequire, since node-pty and better-sqlite3 are CommonJS.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const LABEL_PREFIX = "io.github.shatoshinakamoto.kairos-fork";

// A daemon file lives at <support>/runtime/<version>/<unit>/main.js.
// Pass import.meta.url of that file.
export function runtimeLayout(entryUrl) {
  const rt = path.resolve(path.dirname(fileURLToPath(entryUrl)), "..");
  const runtimeDir = path.dirname(rt);
  const support = path.dirname(runtimeDir);
  return { rt, version: path.basename(rt), runtimeDir, support, run: path.join(support, "run"), logs: path.join(support, "logs") };
}

// M13 section 5: daemons run only from runtime/<version>/, never from the app.
export function refuseOutsideRuntime(layout, name) {
  if (path.basename(layout.runtimeDir) !== "runtime" || layout.version.startsWith(".staging-")) {
    process.stderr.write(`${name}: refusing to run outside <support>/runtime/<version>/ (rt=${layout.rt})\n`);
    process.exit(22);
  }
}

export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

export function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Serves newline-delimited JSON requests on a Unix socket with mode 0600.
export function serve(socketPath, handler) {
  try {
    fs.unlinkSync(socketPath);
  } catch {
    // No stale socket.
  }
  const server = net.createServer((conn) => {
    let buffer = "";
    conn.setEncoding("utf8");
    conn.on("data", async (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        let reply;
        try {
          reply = await handler(JSON.parse(line));
        } catch (error) {
          reply = { ok: false, error: String(error && error.message ? error.message : error) };
        }
        conn.write(`${JSON.stringify(reply)}\n`);
      }
    });
    conn.on("error", () => {});
  });
  server.listen(socketPath, () => fs.chmodSync(socketPath, 0o600));
  return server;
}

// One request, one reply. Rejects on refusal or timeout.
export function request(socketPath, message, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    let buffer = "";
    const timer = setTimeout(() => {
      conn.destroy();
      reject(new Error(`timeout after ${timeoutMs} ms on ${socketPath}`));
    }, timeoutMs);
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${JSON.stringify(message)}\n`));
    conn.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index >= 0) {
        clearTimeout(timer);
        conn.end();
        resolve(JSON.parse(buffer.slice(0, index)));
      }
    });
    conn.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

export function logLine(layout, name, line) {
  try {
    fs.mkdirSync(layout.logs, { recursive: true });
    fs.appendFileSync(path.join(layout.logs, `${name}.log`), `${new Date().toISOString()} [${process.pid}] ${line}\n`);
  } catch {
    // Logging never stops a daemon.
  }
}


// ---- M2 pty/v1 (docs/modules/m2-pty-host.md sections 4, 7, and 9), for the
// Rust host only. The payload manifest says which host this runtime carries.
export function hostImplOf(rt) {
  try {
    return JSON.parse(fs.readFileSync(path.join(rt, "manifest.json"), "utf8")).host_impl ?? "node-pty";
  } catch {
    return "node-pty";
  }
}

export const FRAME_CONTROL = 0x01;
export const FRAME_BINARY = 0x02;
const FRAME_HEADER = 8;
const FRAME_MAX = { [FRAME_CONTROL]: 262_144, [FRAME_BINARY]: 262_180 };

// Section 4.1: a 4-byte big-endian body length, a type byte, then zero flags and reserved.
export function encodeControl(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.alloc(FRAME_HEADER);
  header.writeUInt32BE(body.length, 0);
  header.writeUInt8(FRAME_CONTROL, 4);
  return Buffer.concat([header, body]);
}

// Returns a function that takes stream chunks and returns whole frames. It
// throws on any header the section 4.1 rules refuse.
export function frameReader() {
  let pending = Buffer.alloc(0);
  return (chunk) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    const frames = [];
    while (pending.length >= FRAME_HEADER) {
      const length = pending.readUInt32BE(0);
      const type = pending.readUInt8(4);
      if (!FRAME_MAX[type] || pending.readUInt8(5) !== 0 || pending.readUInt16BE(6) !== 0 || length > FRAME_MAX[type]) {
        throw new Error(`M2 frame header refused (type ${type}, length ${length})`);
      }
      if (pending.length < FRAME_HEADER + length) {
        break;
      }
      frames.push({ type, body: pending.subarray(FRAME_HEADER, FRAME_HEADER + length) });
      pending = pending.subarray(FRAME_HEADER + length);
    }
    return frames;
  };
}

const lost = (message) => ({ ok: false, error: { code: "E_HOST_LOST", message, retryable: true } });

// Connects as the controller and sends host.hello with the token (section 7.2).
// On E_FENCED it retries once at highest_seen + 1 (section 5.2 rule 4), so a
// restarted coordinator takes over from the one before it.
export async function m2Connect(socketPath, { token, epoch = 1, timeoutMs = 2000, onEvent = () => {} }) {
  for (let attempt = 0; ; attempt += 1) {
    const socket = await new Promise((resolve, reject) => {
      const conn = net.createConnection(socketPath);
      conn.once("connect", () => {
        conn.removeListener("error", reject);
        resolve(conn);
      });
      conn.once("error", reject);
    });
    const read = frameReader();
    const pending = new Map();
    let next = 1;
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      for (const { resolve, timer } of pending.values()) {
        clearTimeout(timer);
        resolve(lost("host connection closed"));
      }
      pending.clear();
    });
    socket.on("data", (chunk) => {
      let frames;
      try {
        frames = read(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const frame of frames) {
        if (frame.type !== FRAME_CONTROL) {
          continue;
        }
        let message;
        try {
          message = JSON.parse(frame.body.toString("utf8"));
        } catch {
          socket.destroy();
          return;
        }
        if (message.kind === "res" && pending.has(message.id)) {
          const { resolve, timer } = pending.get(message.id);
          pending.delete(message.id);
          clearTimeout(timer);
          resolve(message.ok ? { ok: true, body: message.body ?? {} } : { ok: false, error: message.error });
        } else if (message.kind === "evt") {
          onEvent(message);
        }
      }
    });
    const call = (type, body = {}, ms = timeoutMs) =>
      new Promise((resolve) => {
        if (socket.destroyed) {
          resolve(lost("host connection closed"));
          return;
        }
        const id = String(next++);
        const timer = setTimeout(() => {
          pending.delete(id);
          resolve(lost(`${type} timed out after ${ms} ms`));
        }, ms);
        pending.set(id, { resolve, timer });
        socket.write(encodeControl({ v: 1, kind: "req", id, type, body }));
      });
    const hello = await call("host.hello", { protocol: { major: 1, minor: 0 }, role: "controller", controller_epoch: epoch, token, capabilities: [], client: { name: "kairos-packaging-stub", version: "0.0.0" } });
    if (hello.ok) {
      return { welcome: hello.body, epoch, socket, request: call, isClosed: () => socket.destroyed, close: () => socket.destroy() };
    }
    socket.destroy();
    const highest = hello.error?.details?.highest_seen;
    if (hello.error?.code === "E_FENCED" && attempt === 0 && typeof highest === "number") {
      epoch = highest + 1;
      continue;
    }
    throw new Error(`host.hello refused: ${hello.error?.code} ${hello.error?.message}`);
  }
}
