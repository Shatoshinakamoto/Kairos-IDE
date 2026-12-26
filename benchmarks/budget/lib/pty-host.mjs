// A minimal M2 controller for budget runs: start a PTY host, say hello, spawn
// sessions, subscribe. It deliberately carries no schema audit; the KAI-006
// conformance suite owns protocol correctness. Framing (M2 §4): u32 BE length,
// u8 type (1 control JSON, 2 binary), u8 flags, u16 reserved, then the body.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { REPO_ROOT } from "./common.mjs";

const HEADER = 8;
const CONTROL = 1;

/** The host binary: KAIROS_PTY_BIN when set, else the repo's release build. */
export function hostBinary(env = process.env) {
  if ((env.KAIROS_PTY_HOST ?? "rust") !== "rust") {
    throw new Error(`budget suites measure the Rust host only; KAIROS_PTY_HOST is ${env.KAIROS_PTY_HOST}`);
  }
  return env.KAIROS_PTY_BIN || join(REPO_ROOT, "target", "release", process.platform === "win32" ? "kairos-pty.exe" : "kairos-pty");
}

export function encodeControl(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const out = Buffer.alloc(HEADER + body.length);
  out.writeUInt32BE(body.length, 0);
  out[4] = CONTROL;
  body.copy(out, HEADER);
  return out;
}

/** Streaming frame splitter. Returns { type, body } per complete frame. */
export class FrameReader {
  constructor() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames = [];
    let at = 0;
    while (this.buf.length - at >= HEADER) {
      const length = this.buf.readUInt32BE(at);
      if (this.buf.length - at - HEADER < length) {
        break;
      }
      frames.push({ type: this.buf[at + 4], body: this.buf.subarray(at + HEADER, at + HEADER + length) });
      at += HEADER + length;
    }
    this.buf = this.buf.subarray(at);
    return frames;
  }
}

function connectable(endpoint, timeoutMs) {
  const until = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = createConnection(endpoint);
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() > until) {
          reject(new Error(`host endpoint not accepting after ${timeoutMs} ms`));
        } else {
          setTimeout(attempt, 25);
        }
      });
    };
    attempt();
  });
}

class Controller {
  constructor(endpoint) {
    this.socket = createConnection(endpoint);
    this.reader = new FrameReader();
    this.pending = new Map();
    this.nextId = 1;
    this.outputBytes = new Map();
    this.socket.on("error", () => {});
    this.socket.on("data", (chunk) => {
      for (const frame of this.reader.push(chunk)) {
        if (frame.type === CONTROL) {
          this.onControl(JSON.parse(frame.body.toString("utf8")));
        } else if (frame.body.length >= 20) {
          const session = frame.body.subarray(4, 20).toString("hex");
          this.outputBytes.set(session, (this.outputBytes.get(session) ?? 0) + frame.body.length - 36);
        }
      }
    });
    this.socket.on("close", () => {
      for (const { reject, type } of this.pending.values()) {
        reject(new Error(`host connection closed before ${type} was answered`));
      }
      this.pending.clear();
    });
    this.opened = new Promise((resolve, reject) => {
      this.socket.once("connect", resolve);
      this.socket.once("error", reject);
    });
  }

  onControl(message) {
    if (message.kind !== "res") {
      return;
    }
    const pending = this.pending.get(message.id);
    if (pending) {
      this.pending.delete(message.id);
      if (message.ok) {
        pending.resolve(message.body);
      } else {
        pending.reject(new Error(`${pending.type} -> ${message.error?.code}: ${message.error?.message}`));
      }
    }
  }

  request(type, body, timeoutMs = 15_000) {
    const id = `b${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${type} not answered within ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        type,
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.socket.write(encodeControl({ v: 1, kind: "req", id, type, body }));
    });
  }

  /** Bytes of output seen for a session UUID. */
  output(sessionId) {
    return this.outputBytes.get(sessionId.replace(/-/g, "")) ?? 0;
  }

  close() {
    this.socket.destroy();
  }
}

/**
 * Starts the host with no model process (host only) and connects a controller.
 * `stop()` kills every process in the host's tree, then the host group.
 */
export async function startHost({ binary = hostBinary() } = {}) {
  // macOS limits socket paths to 104 bytes, so use a short directory.
  const dir = realpathSync(mkdtempSync("/tmp/kbud-"));
  const endpoint = join(dir, "pty.sock");
  const token = randomBytes(32).toString("hex");
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const args = ["--endpoint", endpoint, "--token-file", tokenFile, "--model", "none", "--log-file", join(dir, "host.log")];
  const child = spawn(binary, args, { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve(code ?? signal)));
  const stop = async () => {
    const tree = descendants(child.pid);
    for (const pid of [...tree].reverse()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    await Promise.race([
      connectable(endpoint, 15_000),
      exited.then((code) => {
        throw new Error(`host ${binary} exited early with ${code}: ${stderr.trim()}`);
      }),
    ]);
    const controller = new Controller(endpoint);
    await controller.opened;
    const welcome = await controller.request("host.hello", {
      protocol: { major: 1, minor: 0 },
      role: "controller",
      controller_epoch: 1,
      token,
      capabilities: [],
      client: { name: "kairos-budget", version: "1" },
    });
    return { pid: child.pid, controller, welcome, stop: async () => (controller.close(), stop()) };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Spawns one shell session and subscribes to it. Returns its session UUID. */
export async function spawnShell(controller, { argv, cols, rows, cwd, priority = "normal" }) {
  const key = { session_id: randomUUID(), runtime_epoch: 1 };
  const env = { TERM: "xterm-256color", HOME: process.env.HOME ?? cwd, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8", PWD: cwd };
  await controller.request("pty.spawn", { ...key, cols, rows, argv, cwd, env, lease_gen: 1, model: null });
  await controller.request("stream.subscribe", { ...key, mode: "lossy", from_seq: "oldest", priority });
  return key.session_id;
}

/** One `ps` snapshot of every process: pid, ppid, cumulative CPU seconds, command. */
export function processTable() {
  const text = execFileSync("ps", ["-A", "-o", "pid=,ppid=,time=,command="], { encoding: "utf8", maxBuffer: 64 << 20 });
  const table = new Map();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match) {
      table.set(Number(match[1]), { pid: Number(match[1]), ppid: Number(match[2]), cpu: parseCpuTime(match[3]), command: match[4] });
    }
  }
  return table;
}

const CPU_NS = join(REPO_ROOT, "benchmarks/budget/lib/cpu_ns.py");

/**
 * Cumulative user+system CPU in nanoseconds per pid, from proc_pid_rusage
 * (macOS; ps only has 10 ms ticks). A pid that is gone maps to null.
 */
export function cpuNanos(pids) {
  if (pids.length === 0) {
    return new Map();
  }
  const text = execFileSync("python3", ["-I", CPU_NS, ...pids.map(String)], { encoding: "utf8" });
  return new Map(Object.entries(JSON.parse(text)).map(([pid, ns]) => [Number(pid), ns]));
}

/** Parses ps `time` ([[dd-]hh:]mm:ss.ss) into seconds. */
export function parseCpuTime(text) {
  const [days, rest] = text.includes("-") ? text.split("-") : ["0", text];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) {
    parts.unshift(0);
  }
  return Number(days) * 86_400 + parts[0] * 3_600 + parts[1] * 60 + parts[2];
}

/** Every descendant pid of `root` (breadth-first), from one ps snapshot. */
export function descendants(root, table = processTable()) {
  const out = [];
  const queue = [root];
  while (queue.length) {
    const parent = queue.shift();
    for (const proc of table.values()) {
      if (proc.ppid === parent) {
        out.push(proc.pid);
        queue.push(proc.pid);
      }
    }
  }
  return out;
}
