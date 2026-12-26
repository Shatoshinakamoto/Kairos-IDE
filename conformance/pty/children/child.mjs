// Test children for the PTY conformance suite. They run on the pinned Node, so
// the same workload runs on every OS. The last argument is always the
// --kairos-mark that the orphan scan looks for; descendants inherit it.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { writeResult } from "../lib/result-file.mjs";

const [mode, ...rest] = process.argv.slice(2);
const markArg = rest.find((arg) => arg.startsWith("--kairos-mark=")) ?? "--kairos-mark=none";
const args = rest.filter((arg) => arg !== markArg);
const out = (text) => process.stdout.write(text);
const self = process.argv[1];

function payload(size, seed) {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const buf = Buffer.alloc(size);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    buf[i] = alphabet.charCodeAt(x % alphabet.length);
  }
  return buf;
}

/**
 * The same bytes as payload(size, seed), generated a chunk at a time, so a child starts
 * writing at once. Building 64 MiB up front took 41 s under background priority (KAI-019).
 */
function payloadChunks(size, seed, chunk = 65_536) {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let x = (seed * 2654435761) >>> 0 || 1;
  let left = size;
  return {
    next() {
      const n = Math.min(chunk, left);
      const buf = Buffer.alloc(n);
      for (let i = 0; i < n; i += 1) {
        x ^= x << 13;
        x >>>= 0;
        x ^= x >>> 17;
        x ^= x << 5;
        x >>>= 0;
        buf[i] = alphabet.charCodeAt(x % alphabet.length);
      }
      left -= n;
      return buf;
    },
    get done() {
      return left === 0;
    },
  };
}

function raw() {
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
}

function ignoreEndSignals() {
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) {
    process.on(signal, () => {});
  }
}

function descendant(childMode, childArgs = []) {
  return spawn(process.execPath, [self, childMode, ...childArgs, markArg], { stdio: "inherit" });
}

/** Starts a descendant and resolves once it has installed its signal handlers. */
function readyDescendant(childMode, childArgs = []) {
  const child = spawn(process.execPath, [self, childMode, ...childArgs, markArg], { stdio: ["inherit", "inherit", "inherit", "ipc"] });
  return new Promise((resolve) => child.once("message", () => {
    child.disconnect();
    resolve(child);
  }));
}

function announceReady() {
  if (process.send) {
    process.send("ready");
  }
}

function writeAll(buf) {
  return new Promise((resolve) => {
    if (process.stdout.write(buf)) {
      resolve();
    } else {
      process.stdout.once("drain", resolve);
    }
  });
}

async function flood(block = 65_536) {
  const chunk = payload(block, 7);
  for (;;) {
    await writeAll(chunk);
  }
}

switch (mode) {
  case "report": {
    // Prints what the child observed, as one JSON line (M2-C16).
    const report = {
      argv0: process.argv0,
      args,
      cwd: process.cwd(),
      env: process.env,
      cols: process.stdout.columns ?? null,
      rows: process.stdout.rows ?? null,
    };
    if (process.platform === "win32") {
      // A Windows console draws the text on its own screen and sends on what it drew, cut at the
      // last column, so the line cannot be read back at every size. A file in the cwd holds it whole.
      writeFileSync(`${markArg.split("=")[1]}.json`, JSON.stringify(report));
    }
    out(`<<${JSON.stringify(report)}>>\n`);
    break;
  }
  case "echo":
    // Raw-mode echo: every input byte comes straight back.
    raw();
    out("READY;");
    process.stdin.on("data", (data) => out(data));
    break;
  case "emit": {
    // Writes `size` payload bytes framed by markers, then exits at once (M2-C3).
    const size = Number(args[0]);
    const seed = Number(args[1] ?? 1);
    const body = payload(size, seed);
    await writeAll(Buffer.concat([Buffer.from(`BEGIN${size}:`), body, Buffer.from(":END")]));
    process.exit(0);
    break;
  }
  case "flood":
    void flood(Number(args[0] ?? 65_536));
    break;
  case "stream": {
    // Writes exactly `size` payload bytes as fast as the PTY accepts them, then "DONE".
    const size = Number(args[0]);
    const seed = Number(args[1] ?? 3);
    const body = payloadChunks(size, seed);
    while (!body.done) {
      await writeAll(body.next());
    }
    await writeAll(Buffer.from(":DONE"));
    process.exit(0);
    break;
  }
  case "winch":
    // Prints its size on start and after every SIGWINCH (rule O2).
    raw();
    out(`W${process.stdout.columns}x${process.stdout.rows};`);
    process.stdout.on("resize", () => out(`W${process.stdout.columns}x${process.stdout.rows};`));
    process.stdin.on("data", () => {});
    break;
  case "winch-flood":
    raw();
    process.stdout.on("resize", () => out(`W${process.stdout.columns}x${process.stdout.rows};`));
    process.stdin.on("data", () => {});
    void (async () => {
      // args[0]: milliseconds between 1 KiB writes (0 writes as fast as the PTY accepts).
      const gap = Number(args[0] ?? 0);
      for (;;) {
        await writeAll(Buffer.from("x".repeat(1024)));
        await new Promise((resolve) => (gap > 0 ? setTimeout(resolve, gap) : setImmediate(resolve)));
      }
    })();
    break;
  case "exit":
    process.exit(Number(args[0] ?? 0));
    break;
  case "kill-self":
    out("K;");
    setTimeout(() => process.kill(process.pid, args[0] ?? "SIGKILL"), 50);
    setInterval(() => {}, 1_000);
    break;
  case "sleep":
    out("READY;");
    setInterval(() => {}, 1_000);
    break;
  case "graceful":
    // Exits on SIGHUP or SIGTERM, after printing which one arrived. The handlers go in
    // before READY: a signal sent the instant READY appears must not meet the default action.
    for (const signal of ["SIGHUP", "SIGTERM"]) {
      process.on(signal, () => {
        out(`GOT-${signal};`);
        process.exit(0);
      });
    }
    out("READY;");
    setInterval(() => {}, 1_000);
    break;
  case "stubborn": {
    // Ignores SIGHUP and SIGTERM and owns two generations of stubborn descendants.
    ignoreEndSignals();
    announceReady();
    const depth = Number(args[0] ?? 2);
    const root = args[2] !== "nested";
    if (depth > 0) {
      descendant("stubborn", [String(depth - 1), args[1] ?? "quiet", "nested"]);
    }
    if (root) {
      // READY goes out before the flood starts. A PTY write is synchronous on POSIX, so flood()
      // never yields to the event loop, and a timer set beside it would never fire.
      setTimeout(() => {
        out("READY;");
        if (args[1] === "flood") {
          void flood();
        }
      }, 200);
    }
    setInterval(() => {}, 1_000);
    break;
  }
  case "late": {
    // The child exits at once; a descendant in the same session writes 500 ms later (M2-C22).
    const size = Number(args[0] ?? 4_096);
    await readyDescendant("late-writer", [String(size), args[1] ?? ""]);
    out("PARENT;");
    process.exit(0);
    break;
  }
  case "paused-exit":
    // A descendant writes `size` bytes; the child exits after `ms` while reads are paused (M2-C22).
    // Optional: the writer mode (default stubborn-stream) and the progress the leader waits for.
  {
    // macOS revokes the tty when the leader exits, so the leader waits until the writer has
    // got past ring_high (it reports progress in its result file), then `ms` more, then exits.
    const result = args[2] ?? "";
    const writer = args[3] ?? "stubborn-stream";
    const waitFor = Number(args[4] ?? 1_700_000);
    await readyDescendant(writer, [String(Number(args[0] ?? 3_145_728)), result]);
    const deadline = Date.now() + 15_000;
    while (result && Date.now() < deadline) {
      try {
        if (JSON.parse(readFileSync(result, "utf8")).written >= waitFor) {
          break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    setTimeout(() => process.exit(0), Number(args[1] ?? 1_000));
    break;
  }
  case "stubborn-stream": {
    // Writes synchronously and records how many bytes entered the PTY before any error.
    ignoreEndSignals();
    announceReady();
    const size = Number(args[0]);
    const result = args[1];
    const total = size + 5;
    const body = payloadChunks(size, 13);
    let written = 0;
    let error = null;
    // Written atomically, so a reader never sees a half-written file.
    const record = (done = false) => {
      if (result) {
        writeResult(result, { written, total, error, done });
      }
    };
    try {
      while (written < total) {
        const chunk = body.done ? Buffer.from(":DONE") : body.next();
        for (let at = 0; at < chunk.length; ) {
          const n = writeSync(1, chunk, at, chunk.length - at);
          at += n;
          written += n;
        }
        if (written % (1 << 18) < 65_536) {
          record();
        }
      }
    } catch (caught) {
      error = caught.code ?? String(caught);
    }
    record(true);
    process.exit(0);
    break;
  }
  case "dying-stream": {
    // Like stubborn-stream, but SIGHUP keeps its default action, so the hangup at the leader's
    // exit kills it (M2-C22 option A residual risk, KAI-006). A killed writer cannot report at the
    // end, so it rewrites its result in place after every completed write, with one fixed-length
    // positional write. `written` counts completed writes only: a lower bound on the bytes that
    // entered the PTY. Past FINE bytes it writes 256 bytes at a time, so at most 256 accepted bytes
    // can go uncounted when the signal lands.
    announceReady();
    const size = Number(args[0]);
    const result = args[1];
    const total = size + 5;
    const FINE = 1_400_000;
    const body = payloadChunks(size, 13);
    const fd = result ? openSync(result, "w") : null;
    let written = 0;
    const record = (error = null, done = false) => {
      if (fd !== null) {
        const line = Buffer.from(JSON.stringify({ written, total, error, done }).padEnd(128, " "));
        writeSync(fd, line, 0, line.length, 0);
      }
    };
    record();
    try {
      while (written < total) {
        const chunk = body.done ? Buffer.from(":DONE") : body.next();
        for (let at = 0; at < chunk.length; ) {
          const step = written >= FINE ? Math.min(256, chunk.length - at) : chunk.length - at;
          const n = writeSync(1, chunk, at, step);
          at += n;
          written += n;
          if (written >= FINE || written % (1 << 18) < 65_536) {
            record();
          }
        }
      }
    } catch (caught) {
      record(caught.code ?? String(caught), true);
      process.exit(0);
    }
    record(null, true);
    process.exit(0);
    break;
  }
  case "late-writer": {
    ignoreEndSignals();
    announceReady();
    const size = Number(args[0] ?? 4_096);
    // Records whether its write entered the PTY, so a test can tell host loss from a refused write.
    const result = args[1];
    setTimeout(() => {
      const data = Buffer.concat([Buffer.from("LATE:"), payload(size, 11), Buffer.from(":LATEEND")]);
      let written = 0;
      let error = null;
      try {
        while (written < data.length) {
          written += writeSync(1, data, written);
        }
      } catch (caught) {
        error = caught.code ?? String(caught);
      }
      if (result) {
        // Written atomically, so a reader polling for the file never sees it half-written.
        writeResult(result, { written, total: data.length, error });
      }
      process.exit(0);
    }, 500);
    break;
  }
  case "survivor":
    // Leaves a quiet descendant behind in the session, then exits (tree walk). The leader
    // waits until the descendant ignores SIGHUP: an exiting leader revokes the tty, and a
    // descendant still starting up would die from that SIGHUP after the host listed it.
    await readyDescendant("stubborn", ["0", "quiet", "nested"]);
    out("BYE;");
    process.exit(0);
    break;
  case "hup-file": {
    // Writes a file when SIGHUP arrives, then exits (master close, EX-11).
    const file = args[0];
    process.on("SIGHUP", () => {
      writeFileSync(file, "SIGHUP");
      process.exit(0);
    });
    out("READY;");
    setInterval(() => {}, 1_000);
    break;
  }
  case "read-nothing":
    // Never reads stdin, so input piles up (M2-C21). With "raw", the PTY blocks the
    // writer when full; in canonical mode macOS discards input past a full line.
    if (args[0] === "raw") {
      raw();
      process.stdin.pause();
    }
    out("READY;");
    setInterval(() => {}, 1_000);
    break;
  case "sink": {
    // Reads exactly `size` bytes in raw mode, then prints their SHA-256 (IN-08).
    raw();
    const size = Number(args[0]);
    const hash = createHash("sha256");
    let seen = 0;
    out("READY;");
    process.stdin.on("data", (data) => {
      const take = data.subarray(0, Math.max(0, size - seen));
      hash.update(take);
      seen += take.length;
      if (seen >= size) {
        out(`SINK:${seen}:${hash.digest("hex")};`);
        process.exit(0);
      }
    });
    break;
  }
  case "counter": {
    // Writes C<n>; every `ms` milliseconds (reattach tests).
    const ms = Number(args[0] ?? 20);
    let n = 0;
    setInterval(() => out(`C${n++};`), ms);
    break;
  }
  case "heartbeat": {
    // Writes `size` bytes every `ms` and records the largest gap between write completions (M2-C12).
    const size = Number(args[0] ?? 65_536);
    const ms = Number(args[1] ?? 100);
    const file = args[2];
    let last = performance.now();
    let maxGap = 0;
    let beats = 0;
    const chunk = payload(size - 16, 5);
    const beat = async () => {
      await writeAll(Buffer.concat([Buffer.from(`H${String(beats).padStart(8, "0")}:`), chunk, Buffer.from(":     ").subarray(0, 6)]));
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      beats += 1;
      if (file) {
        writeFileSync(file, JSON.stringify({ beats, maxGapMs: maxGap }));
      }
      setTimeout(beat, ms);
    };
    void beat();
    break;
  }
  case "pgid":
    out(`PID${process.pid};`);
    setInterval(() => {}, 1_000);
    break;
  default:
    process.stderr.write(`unknown child mode ${mode}\n`);
    process.exit(2);
}
