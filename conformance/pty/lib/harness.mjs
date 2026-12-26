// Starts a candidate host for the configured cell and spawns test children.
// The cell comes only from KAIROS_PTY_HOST (rule R1): node, rust, or fake:<fault>.
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "./client.mjs";
import { killMarked } from "./proc.mjs";

export const REPO = fileURLToPath(new URL("../../../", import.meta.url));
export const CHILD = join(REPO, "conformance/pty/children/child.mjs");
export const FAKE_MODEL = join(REPO, "conformance/pty/fake-model/main.mjs");
export const NODE = process.execPath;
export const RUN_MARK = `kc${randomBytes(4).toString("hex")}`;
export const IS_WINDOWS = process.platform === "win32";

// Hosts run detached, so a killed test process would orphan them. Track every
// host group and kill it on exit or on a terminating signal.
const liveHosts = new Set();
function killGroup(pid) {
  try {
    process.kill(IS_WINDOWS ? pid : -pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}
process.once("exit", () => {
  for (const pid of liveHosts) {
    killGroup(pid);
  }
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.once(signal, () => {
    for (const pid of liveHosts) {
      killGroup(pid);
    }
    process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGHUP" ? 1 : 15));
  });
}

/** The candidate under test. On Windows the Rust host is the one that ships; the Node host, with node-pty, does not. */
export function cell() {
  return process.env.KAIROS_PTY_HOST || (IS_WINDOWS ? "rust" : "node");
}

export function hostCommand(name = cell()) {
  if (name === "node") {
    // KAIROS_PTY_NODE_FLAGS: experiment-only V8 flags for the Node candidate; unset in every gate run.
    const flags = (process.env.KAIROS_PTY_NODE_FLAGS ?? "").split(" ").filter(Boolean);
    return [NODE, [...flags, join(REPO, "services/kairos-pty/dist/main.js")]];
  }
  if (name === "rust") {
    // KAIROS_PTY_BIN names a host built elsewhere, as in the other tests that need one. Without it: cargo's
    // own output, then the host the desktop build puts into the app.
    const file = IS_WINDOWS ? "kairos-pty.exe" : "kairos-pty";
    const places = process.env.KAIROS_PTY_BIN ? [process.env.KAIROS_PTY_BIN] : [join(REPO, "target/release", file), join(REPO, "apps/desktop/build/daemon/kairos-pty", file)];
    const bin = places.find((path) => existsSync(path));
    if (!bin) throw new Error(`no terminal host at ${places.join(" or ")}: build it with cargo build --release --locked -p kairos-pty, or name one in KAIROS_PTY_BIN`);
    return [bin, []];
  }
  if (name.startsWith("fake:")) {
    return [NODE, [join(REPO, "conformance/pty/fake-host/main.mjs"), "--fault", name.slice(5), "--backend", process.env.KAIROS_PTY_FAKE_BACKEND || "node"]];
  }
  throw new Error(`unknown KAIROS_PTY_HOST ${name}`);
}

/**
 * Resolves with the first `event` from `emitter`, or rejects naming `clause` after
 * `timeoutMs`. A bare `once` waits forever if the event never comes. An "exit" wait on
 * a child process that has already exited resolves at once, because its event is gone.
 */
export function onceWithin(emitter, event, timeoutMs, clause) {
  if (event === "exit" && (emitter.exitCode != null || emitter.signalCode != null)) {
    return Promise.resolve(emitter.exitCode ?? emitter.signalCode);
  }
  return new Promise((resolve, reject) => {
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      emitter.removeListener(event, done);
      reject(new Error(`${clause}: no "${event}" within ${timeoutMs} ms`));
    }, timeoutMs);
    emitter.once(event, done);
  });
}

/** A short private directory: macOS limits socket paths to 104 bytes. */
export function shortDir(prefix = "kpty") {
  const base = IS_WINDOWS || tmpdir().length < 40 ? tmpdir() : "/tmp";
  const dir = mkdtempSync(join(base, `${prefix}-`));
  return realpathSync(dir);
}

export function uuid() {
  return randomUUID();
}

export function token() {
  return randomBytes(32).toString("hex");
}

export function waitConnectable(endpoint, timeoutMs = 15_000) {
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
          reject(new Error(`host endpoint ${endpoint} not accepting after ${timeoutMs} ms`));
        } else {
          setTimeout(attempt, 20);
        }
      });
    };
    attempt();
  });
}

/**
 * Starts a host. `model` is "process" (fake model) or "none".
 * Returns handles; `stop()` kills the host and every child this run marked.
 */
/**
 * `wrap` (KAI-166): a command line the host is started through, given the host's own command line
 * as its trailing arguments, e.g. `["/bin/sh", "-c", 'ulimit -S -n 64 && exec "$@"', "sh"]`. It must
 * exec the host, so the host keeps the spawned pid and its process group.
 */
export async function startHost({ model = "process", modelControl = null, extraEnv = {}, args = [], name = cell(), wait = true, wrap = null } = {}) {
  const dir = shortDir();
  const endpoint = IS_WINDOWS ? `\\\\.\\pipe\\kairos-pty-${randomBytes(6).toString("hex")}` : join(dir, "pty.sock");
  const tokenValue = token();
  const tokenFile = join(dir, "token");
  writeFileSync(tokenFile, tokenValue, { mode: 0o600 });
  const logFile = join(dir, "host.log");
  const [command, prefix] = hostCommand(name);
  const flags = ["--endpoint", endpoint, "--token-file", tokenFile, "--model", model, "--log-file", logFile];
  if (model === "process") {
    flags.push("--model-entry", FAKE_MODEL, "--node-path", NODE);
  }
  const env = { ...process.env, ...extraEnv };
  if (modelControl) {
    env.KAIROS_FAKE_MODEL_CONTROL = modelControl;
  }
  const argv = [command, ...prefix, ...flags, ...args];
  const child = wrap === null ? spawn(command, argv.slice(1), { detached: true, stdio: ["ignore", "pipe", "pipe"], env }) : spawn(wrap[0], [...wrap.slice(1), ...argv], { detached: true, stdio: ["ignore", "pipe", "pipe"], env });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", () => {});
  // A host left running by a failed test must not keep the runner alive.
  child.unref();
  child.stdout.unref?.();
  child.stderr.unref?.();
  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  const host = {
    dir,
    endpoint,
    token: tokenValue,
    tokenFile,
    logFile,
    child,
    pid: child.pid,
    exited,
    get stderr() {
      return stderr;
    },
    log() {
      return existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
    },
    connect(options = {}) {
      return Client.connect(endpoint, { token: tokenValue, ...options });
    },
    async stop() {
      // The host leads its own process group, which holds its model and, for the
      // fake host, the backend it proxies. PTY sessions lead their own sessions.
      killGroup(child.pid);
      liveHosts.delete(child.pid);
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      await killMarked(RUN_MARK);
      rmSync(dir, { recursive: true, force: true });
    },
  };
  liveHosts.add(child.pid);
  if (wait) {
    try {
      await Promise.race([
        waitConnectable(endpoint),
        exited.then(({ code, signal }) => {
          throw new Error(`host exited early with ${code ?? signal}: ${stderr}`);
        }),
      ]);
    } catch (error) {
      await host.stop();
      throw error;
    }
  }
  return host;
}

export function baseEnv(cwd, extra = {}) {
  const env = { TERM: "xterm-256color", PWD: cwd, PATH: process.env.PATH ?? "" };
  if (!IS_WINDOWS) {
    env.HOME = process.env.HOME ?? cwd;
    env.LANG = "en_US.UTF-8";
  } else {
    env.SystemRoot = process.env.SystemRoot ?? "C:\\Windows";
  }
  return { ...env, ...extra };
}

export function mark() {
  return `--kairos-mark=${RUN_MARK}-${randomBytes(4).toString("hex")}`;
}

/** Builds a pty.spawn body that runs children/child.mjs in `mode`. */
export function childSpawn(mode, args = [], { key, cwd = REPO, cols = 80, rows = 24, env, leaseGen = 1, model = null, markArg = mark() } = {}) {
  const k = key ?? { session_id: uuid(), runtime_epoch: 1 };
  return {
    ...k,
    cols,
    rows,
    argv: [NODE, CHILD, mode, ...args.map(String), markArg],
    cwd,
    env: env ?? baseEnv(cwd),
    lease_gen: leaseGen,
    model,
  };
}

export const DEFAULT_MODEL = { scrollback_lines: 1000, palette: { fg: "#ffffff", bg: "#000000", cursor: "#ffffff", ansi: Array.from({ length: 16 }, () => "#808080") } };

/** Spawns a child and subscribes from the oldest event; returns its key and stream. */
export async function spawnChild(client, mode, args = [], options = {}) {
  const body = childSpawn(mode, args, options);
  const key = { session_id: body.session_id, runtime_epoch: body.runtime_epoch };
  const response = await client.request("pty.spawn", body);
  if (options.subscribe !== false) {
    await client.subscribe(key, { mode: options.mode ?? "lossy", from: "oldest", priority: options.priority ?? "normal", autoAck: options.autoAck ?? true, resubscribe: options.resubscribe ?? false });
  }
  return { key, body, response, stream: client.stream(key), mark: body.argv[body.argv.length - 1].split("=")[1] };
}

export function ensureDir(path) {
  mkdirSync(path, { recursive: true });
  return path;
}

export function parentDir(path) {
  return dirname(path);
}

/** Deterministic printable payload without newlines, so PTY output processing leaves it intact. */
export function payload(size, seed) {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const out = Buffer.alloc(size);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = alphabet.charCodeAt(x % alphabet.length);
  }
  return out;
}

/** Audits a client at the end of a test: any audit error fails the test (AU-01). */
export function assertClean(t, ...clients) {
  for (const client of clients) {
    if (client.auditErrors.length) {
      throw new Error(`AU-01 audit: ${client.auditErrors.slice(0, 5).join(" | ")}`);
    }
  }
}
