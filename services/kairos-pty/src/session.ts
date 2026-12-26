// One PTY session row (M2 section 6) and its node-pty binding.
// node-pty stays on its owning thread (M2 section 8.4); every call goes
// through `guard`, which logs and refuses a call from any other thread.
import { closeSync, openSync, constants as fsConstants } from "node:fs";
import { constants } from "node:os";
import { threadId } from "node:worker_threads";
import * as nodePty from "node-pty";
import { Ring, type Dims, type ExitRecord } from "./ring.js";
import type { Log } from "./log.js";

/**
 * Lets go of what node-pty keeps open on Windows after a child ended: its reading thread and the input pipe. Without this every ended terminal
 * leaves a thread behind for the life of the host. Its public kill() is no way out: it starts a helper process and then ends the child's old
 * process number, which may belong to another program by now. These parts are internal, and pinned with the version (1.2.0-beta.18).
 */
function releaseWindowsPty(pty: nodePty.IPty): void {
  if (process.platform !== "win32") return;
  const agent = (pty as unknown as { _agent?: { _conoutSocketWorker?: { dispose(): void }; inSocket?: { destroy(): void } } })._agent;
  agent?._conoutSocketWorker?.dispose();
  agent?.inSocket?.destroy();
}

export type SessionState = "spawning" | "running" | "terminating" | "exiting" | "exited" | "failed";
export type Fidelity = "declared" | "gap" | "none";
export type Palette = { fg: string; bg: string; cursor: string; ansi: string[] };
export type ModelSpec = { scrollback_lines: number; palette: Palette };

const OWNER_THREAD = threadId;
let guardLog: Log | null = null;

export function installThreadGuard(log: Log): void {
  guardLog = log;
  log.write("pty_thread_guard", { enabled: true, thread: OWNER_THREAD });
}

function guard(call: string): void {
  if (threadId !== OWNER_THREAD) {
    guardLog?.write("pty_thread_violation", { call, thread: threadId, owner: OWNER_THREAD });
    throw new Error(`node-pty ${call} called from thread ${threadId}; owner is ${OWNER_THREAD}`);
  }
}

const SIGNAL_NAMES = new Map<number, string>(Object.entries(constants.signals).map(([name, number]) => [number, name]));

export function signalName(signal: number | undefined): string | null {
  return signal ? (SIGNAL_NAMES.get(signal) ?? `SIG${signal}`) : null;
}

export type TerminateState = {
  graceMs: number;
  reason: "terminated" | "host_drain";
  askedAt: number;
  forced: boolean;
};

export type ModelLink = {
  /** The coordinator supplied a model spec and the host runs with --model process. */
  wanted: boolean;
  spec: ModelSpec | null;
  open: boolean;
  /** Events through this seq are applied by the model. */
  applied: number;
  /** Events through this seq were sent to the model. */
  sent: number;
  /** Feeds through this seq carry the replay flag; replies after them are suppressed. */
  replayThrough: number;
};

export class Session {
  readonly sessionId: string;
  readonly epoch: number;
  readonly keyStr: string;
  readonly hash: string;
  dims: Dims;
  state: SessionState = "spawning";
  pid: number | null = null;
  /** Settled when `pid` holds the child's number, or the child is gone. Null where node-pty knows the number at once; on Windows it says 0 for a moment. */
  numbered: Promise<void> | null = null;
  readonly startedAt = new Date().toISOString();
  leaseGen: number;
  lastInputSeq = 0;
  ring: Ring | null;
  exit: ExitRecord | null = null;
  endedAt = 0;
  readsPaused = false;
  pauseReason: "model" | "subscriber" | "none" = "none";
  fidelity: Fidelity = "none";
  terminate: TerminateState | null = null;
  tty: Promise<string | null> = Promise.resolve(null);
  sawEof = false;
  /**
   * Whether F2 ever paused reads in this session. On macOS a leader exit while
   * reads are paused can lose queued output at the tty revoke, and this host
   * cannot check the queue, so it never claims output_complete true after a
   * pause (M2 section 7.6 rule 4, decision G+E).
   */
  everPaused = false;
  /** Reads not yet appended; coalesced into one ring event per event-loop turn. */
  pending: Buffer[] = [];
  pendingBytes = 0;
  flushQueued = false;
  /** Bytes read from the PTY master over the session's life (host log only). */
  bytesRead = 0;
  model: ModelLink;
  private pty: nodePty.IPty | null = null;
  /**
   * A second descriptor for the PTY master, held from spawn until the exit order
   * and any terminate watcher are done. node-pty closes its own master before it
   * reports exit, and macOS hands a freed device to the next openpty at once. A
   * tree walk matches processes by the session's tty name, so it is sound only
   * while this hold keeps the device allocated (the Node form of KAI-019's
   * 530e445). Never read: node-pty's descriptor reads all output.
   */
  private masterHold: number | null = null;
  /** Owners of `masterHold`: the session's exit order, plus one per terminate watcher. */
  private masterHolders = 0;
  /** node-pty's own master stream, checked when no hold could be taken. */
  private socket: (NodeJS.EventEmitter & { destroyed?: boolean }) | null = null;

  constructor(sessionId: string, epoch: number, dims: Dims, leaseGen: number, hash: string, ringBytes: number, model: ModelLink) {
    this.sessionId = sessionId;
    this.epoch = epoch;
    this.keyStr = `${sessionId}/${epoch}`;
    this.dims = dims;
    this.leaseGen = leaseGen;
    this.hash = hash;
    this.ring = new Ring(ringBytes, dims);
    this.model = model;
  }

  get key(): { session_id: string; runtime_epoch: number } {
    return { session_id: this.sessionId, runtime_epoch: this.epoch };
  }

  get live(): boolean {
    return this.state === "spawning" || this.state === "running" || this.state === "terminating" || this.state === "exiting";
  }

  start(
    file: string,
    args: string[],
    cwd: string,
    env: Record<string, string>,
    onData: (data: Buffer) => void,
    onExit: (exitCode: number, signal: number | undefined) => void,
  ): void {
    guard("spawn");
    const pty = nodePty.spawn(file, args, {
      name: env.TERM as string,
      cols: this.dims.cols,
      rows: this.dims.rows,
      cwd,
      env,
      encoding: null,
    } as nodePty.IPtyForkOptions);
    this.pty = pty;
    this.pid = pty.pid > 0 ? pty.pid : null;
    // node-pty 1.1.0 reports EOF only as EIO on its internal read stream. Seeing
    // it is the one way to tell EOF from node-pty closing the stream itself
    // 200 ms after exit, which is what output_complete must distinguish.
    const socket = (pty as unknown as { _socket?: NodeJS.EventEmitter & { destroyed?: boolean } })._socket;
    this.socket = socket ?? null;
    if (!(pty.pid > 0)) {
      this.numbered = new Promise((resolve) => {
        socket?.once("ready_datapipe", () => {
          this.pid = pty.pid;
          resolve();
        });
        pty.onExit(() => resolve());
      });
    }
    this.holdMaster((pty as unknown as { _fd?: number })._fd);
    socket?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EIO" || String(error.message).includes("EIO")) {
        this.sawEof = true;
      }
    });
    socket?.on("end", () => {
      this.sawEof = true;
    });
    pty.onData((data) => onData(data as unknown as Buffer));
    pty.onExit(({ exitCode, signal }) => {
      this.pty = null;
      releaseWindowsPty(pty);
      onExit(exitCode, signal);
    });
  }

  /**
   * Opens /dev/fd/<master>, which on macOS duplicates the open master (XNU
   * dupfdopen). macOS only: on Linux that path resolves to /dev/ptmx and would
   * open a new PTY (Phase P). Without a hold, `deviceHeld` falls back to
   * node-pty's own stream, which is sound but ends earlier.
   */
  private holdMaster(fd: number | undefined): void {
    if (process.platform !== "darwin" || fd === undefined) {
      return;
    }
    try {
      this.masterHold = openSync(`/dev/fd/${fd}`, fsConstants.O_RDONLY | fsConstants.O_NOCTTY);
      this.masterHolders = 1;
    } catch {
      this.masterHold = null;
    }
  }

  /**
   * Whether the session's terminal device is still allocated to it, so a tree
   * walk may match processes by its tty name. Check it after the walk: the
   * device is never reallocated once freed, so true then means it was held
   * throughout.
   */
  deviceHeld(): boolean {
    if (this.masterHold !== null) {
      return true;
    }
    return this.socket !== null && this.socket.destroyed === false;
  }

  /** Takes a share of the master hold for a terminate watcher; returns its release. */
  shareMaster(): () => void {
    if (this.masterHold === null) {
      return () => {};
    }
    this.masterHolders += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.dropMasterShare();
      }
    };
  }

  /** Called once the exit order is done; the last share closes the hold. */
  releaseMaster(): void {
    if (this.masterHold !== null && this.masterHolders > 0) {
      this.dropMasterShare();
    }
  }

  private dropMasterShare(): void {
    this.masterHolders -= 1;
    if (this.masterHolders === 0 && this.masterHold !== null) {
      try {
        closeSync(this.masterHold);
      } catch {
        // Already closed.
      }
      this.masterHold = null;
    }
  }

  write(data: Buffer): void {
    guard("write");
    this.pty?.write(data as unknown as string);
  }

  /**
   * Bytes accepted but not yet written to the PTY. node-pty 1.1.0 keeps them in
   * an internal queue and gives no completion signal, so the host reads that
   * queue; its shape is pinned with the version.
   */
  heldInputBytes(): number {
    const stream = (this.pty as unknown as { _writeStream?: { _writeQueue?: { buffer: Buffer; offset: number }[] } } | null)
      ?._writeStream;
    let held = 0;
    for (const task of stream?._writeQueue ?? []) {
      held += task.buffer.length - task.offset;
    }
    return held;
  }

  resize(dims: Dims): void {
    guard("resize");
    this.pty?.resize(dims.cols, dims.rows);
    this.dims = dims;
  }

  pauseReads(): void {
    guard("pause");
    this.everPaused = true;
    this.pty?.pause();
  }

  resumeReads(): void {
    guard("resume");
    this.pty?.resume();
  }
}
