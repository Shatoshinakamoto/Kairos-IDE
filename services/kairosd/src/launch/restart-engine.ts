// KAI-159 lane 2: kairosd's restart engine, the glue between daemon.ts and restart.ts. It owns
// three triggers of auto-resume (startup after a restart, a host loss while kairosd runs, a suspend
// whose restart never came), the queue of resumes waiting for a PTY host slot, and
// session.suspend_for_restart's idempotency and validation. KAI-220 adds the pause: its hold, and
// session.resume_paused, and the user's pause of one agent (session.pause) with Play's note.
import { failWith } from "../ksp/handlers.js";
import { inputHash } from "../state.js";
import type { StopMarker } from "../state.js";
import {
  bootTime, HOST_LOSS_RESUME_DELAY_MS, PAUSE_HOLD, PAUSE_RESUME_MAX_AGE_MS, QUEUE_GIVE_UP_MS, QUEUE_RETRY_MS, RESTART_WINDOW_MS, runAutoResume, SUSPEND_CANCELLED_AFTER_MS,
  SUSPEND_DEADLINE, SUSPEND_REASONS, suspendAll, noteFor, PAUSE_SPARES_PROVIDER, typeNote, USER_PAUSE,
  type AutoResumePorts, type AutoResumeSummary, type LiveAtStopWhy, type RestartContext, type SuspendPorts, type SuspendReason, type SuspendResult, type TurnState,
} from "./restart.js";

/** One session's current generation, as `restart.session` reads it. */
export interface PausableSession {
  session_id: string;
  runtime_epoch: number;
  provider: string;
  state: string;
  live: boolean;
  /** Whether the agent's provider conversation is recorded, which Play resumes. */
  conversation: boolean;
  suspend: { reason: SuspendReason; turn: TurnState } | null;
}

export interface PauseResult {
  outcome: "suspended" | "forced" | "already_ended";
  runtime_epoch: number;
}

export interface RestartEngineOptions {
  resume: AutoResumePorts;
  suspend: SuspendPorts;
  /** KAI-220: the session's current generation (restart.session), or null when no such agent session exists. */
  session?(sessionId: string): Promise<PausableSession | null>;
  /** Startup: the journal's newest write before this start (the last kairosd's last act), or null. */
  lastEventBefore(at: number): Promise<number | null>;
  /** Resolves when every queued session trigger has committed (launch.settled). */
  settled(): Promise<void>;
  /** Whether kairosd is still serving (not stopping). */
  running(): boolean;
  trace(event: string, fields: object): void;
  now?: () => number;
  timer?: (fn: () => void, ms: number) => () => void;
  /** Test seam: the queue's retry period (default QUEUE_RETRY_MS). */
  queueRetryMs?: number;
}

export class RestartEngine {
  readonly #o: RestartEngineOptions;
  readonly #now: () => number;
  readonly #timer: (fn: () => void, ms: number) => () => void;
  readonly #commands = new Map<string, { hash: string; answer: Promise<SuspendResult> }>();
  readonly #cancels = new Set<() => void>();
  /** Generations a suspend closed, keyed session_id \0 epoch: their exits sleep (row 12), never cancel. */
  readonly suspended = new Set<string>();
  /** When the latest suspend began; a host loss during it is the restart itself, not a fault. */
  #suspendingSince: number | null = null;
  /** KAI-220: when the latest pause began; a host loss soon after it is the drain the pause was for. */
  #pausingSince: number | null = null;
  /**
   * KAI-220: the latest pause's hold: its timer, what it resumes, and from when. A newer pause
   * replaces it; with its own hold it adopts these sessions, so the latest hold decides for both.
   */
  #hold: { cancel: () => void; closed: Set<string>; since: number } | null = null;
  readonly #pauseCommands = new Map<string, { hash: string; answer: Promise<PauseResult> }>();
  /** KAI-220: the pause closing each session now, so a second Pause joins it instead of typing again. */
  readonly #pausing = new Map<string, Promise<PauseResult>>();
  readonly #resumeCommands = new Map<string, { hash: string; answer: Promise<{ paused: number }> }>();
  #passes: Promise<unknown> = Promise.resolve();
  #stopped = false;
  /**
   * Resumes waiting for a PTY host slot, in priority order: why it was live at the stop, its turn
   * then and that turn's generation, the pass's `since`, when queued, and (KAI-220) the pass's pause scope, which a queued pause keeps.
   */
  readonly #queue = new Map<string, { why: LiveAtStopWhy; turn: TurnState; runtime_epoch: number; since: number; at: number; pauses?: RestartContext["pauses"] }>();
  #retry: (() => void) | null = null;

  constructor(options: RestartEngineOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#timer = options.timer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return () => clearTimeout(t); });
  }

  /** Whether the generation's exit belongs to a suspend (runtime.ts maps it to row 12). */
  isSuspended(ref: { session_id: string; runtime_epoch: number }): boolean {
    return this.suspended.has(`${ref.session_id}\u0000${ref.runtime_epoch}`);
  }

  /** Sessions waiting for a PTY host slot, in resume order. */
  queued(): string[] {
    return [...this.#queue.keys()];
  }

  stop(): void {
    this.#stopped = true;
    this.#retry?.();
    this.#retry = null;
    for (const cancel of this.#cancels) cancel();
    this.#cancels.clear();
  }

  /** One pass at a time: a host loss during the startup pass waits for it. */
  #pass(mode: AutoResumeSummary["mode"], ctx: RestartContext, options: { since: number; only?: ReadonlySet<string> }): Promise<AutoResumeSummary | null> {
    const run = this.#passes.then(async () => {
      if (this.#stopped || !this.#o.running()) return null;
      await this.#o.settled();
      // A queue pass names its own sessions; any other pass also takes the queue's, ahead of nothing
      // (runAutoResume orders by turn and recency), so a queued agent never loses its claim.
      const queued = new Map([...this.#queue].map(([id, q]) => [id, q.why]));
      const only = options.only === undefined ? undefined : new Set([...options.only, ...(mode === "queue" ? [] : queued.keys())]);
      const since = Math.min(options.since, ...[...this.#queue.values()].map((q) => q.since));
      // A queued pause is read however old it is; a queue pass resumes it as its own pass would.
      const queuedPauses = [...this.#queue.values()].flatMap((q) => (q.pauses === undefined ? [] : [q.pauses]));
      const pausedSince = queuedPauses.length === 0 && ctx.pauses === undefined ? undefined
        : Math.min(...(ctx.pauses === undefined ? [] : [ctx.pauses.since]), ...queuedPauses.map((p) => p.since));
      const passCtx: RestartContext = mode === "queue" && queuedPauses.length > 0
        ? { ...ctx, pauses: { since: pausedSince!, explicit: queuedPauses.some((p) => p.explicit === true) } } : ctx;
      const summary = await runAutoResume(this.#o.resume, passCtx, mode, {
        since, queued, turns: new Map([...this.#queue].map(([id, q]) => [id, { turn: q.turn, runtime_epoch: q.runtime_epoch }])), ...(only === undefined ? {} : { only }), ...(pausedSince === undefined ? {} : { pausedSince }),
      });
      this.#requeue(summary, options.since, ctx.pauses);
      this.#o.trace("restart.auto_resume", {
        ...summary, resumed: summary.resumed.length, noted: summary.noted.length, sessions: summary.resumed,
        queued: summary.queued.length, queued_sessions: summary.queued.map((q) => q.session_id),
      });
      return summary;
    });
    this.#passes = run.catch((error: unknown) => this.#o.trace("restart.auto_resume_failed", { mode, message: String((error as Error)?.message ?? error).slice(0, 300) }));
    return run;
  }

  /**
   * The queue after a pass: exactly what this pass queued, in its order. A queued session the pass
   * resumed, failed, found ineligible (task closed, agent resolved, setting off), or did not see
   * (resumed by hand: it is live again) leaves the queue. Retried every QUEUE_RETRY_MS; dropped
   * after QUEUE_GIVE_UP_MS.
   */
  #requeue(summary: AutoResumeSummary, since: number, pauses: RestartContext["pauses"]): void {
    const now = this.#now();
    const before = new Map(this.#queue);
    this.#queue.clear();
    for (const q of summary.queued) {
      const old = before.get(q.session_id);
      if (old !== undefined && now - old.at >= QUEUE_GIVE_UP_MS) {
        this.#o.trace("restart.queue_gave_up", { session_id: q.session_id, queued_at: new Date(old.at).toISOString() });
        continue;
      }
      const scope = old === undefined ? pauses : old.pauses;
      this.#queue.set(q.session_id, { why: q.why, turn: q.turn, runtime_epoch: q.runtime_epoch, since: old?.since ?? since, at: old?.at ?? now, ...(scope === undefined ? {} : { pauses: scope }) });
    }
    for (const id of before.keys()) if (!this.#queue.has(id)) this.#o.trace("restart.queue_left", { session_id: id, resumed: summary.resumed.includes(id) });
    if (this.#queue.size === 0 || this.#retry !== null || this.#stopped) return;
    const cancel = this.#timer(() => {
      this.#cancels.delete(cancel);
      this.#retry = null;
      if (this.#queue.size === 0) return;
      const ctx: RestartContext = { startedAt: this.#now(), bootAt: bootTime(this.#now()), marker: null, stopAt: null };
      void this.#pass("queue", ctx, { since: this.#now(), only: new Set(this.#queue.keys()) });
    }, this.#o.queueRetryMs ?? QUEUE_RETRY_MS);
    this.#retry = cancel;
    this.#cancels.add(cancel);
  }

  /** After startup reconcile and launch recovery: classify, then resume what the stop ended. */
  async startup(startedAt: number, marker: StopMarker | null): Promise<AutoResumeSummary | null> {
    const stopAt = marker?.at ?? (await this.#o.lastEventBefore(startedAt).catch(() => null));
    // KAI-220: Kairos is back, so a pause still in effect (a drain, a restart, a crash) ends now.
    const ctx: RestartContext = { startedAt, bootAt: bootTime(this.#now()), marker, stopAt, pauses: { since: startedAt - PAUSE_RESUME_MAX_AGE_MS } };
    this.#o.trace("restart.context", {
      started_at: new Date(startedAt).toISOString(), boot_at: new Date(ctx.bootAt).toISOString(),
      stop_at: stopAt === null ? null : new Date(stopAt).toISOString(), marker: marker?.signal ?? null, rebooted: stopAt !== null && ctx.bootAt > stopAt,
    });
    const since = Math.min(startedAt, (stopAt ?? startedAt) - SUSPEND_CANCELLED_AFTER_MS - RESTART_WINDOW_MS);
    return this.#pass("startup", ctx, { since });
  }

  /** The host link was lost while kairosd runs (not a restart: kairosd itself survived). */
  hostLost(lostAt: number): void {
    if (this.#stopped) return;
    if (this.#suspendingSince !== null && lostAt - this.#suspendingSince < SUSPEND_CANCELLED_AFTER_MS) {
      this.#o.trace("restart.host_lost_ignored", { reason: "a suspend for restart is under way" });
      return;
    }
    if (this.#pausingSince !== null && lostAt - this.#pausingSince < SUSPEND_CANCELLED_AFTER_MS) {
      this.#o.trace("restart.host_lost_ignored", { reason: "a pause is under way" });
      return;
    }
    const cancel = this.#timer(() => {
      this.#cancels.delete(cancel);
      const ctx: RestartContext = { startedAt: lostAt, bootAt: bootTime(this.#now()), marker: null, stopAt: lostAt };
      void this.#pass("host_lost", ctx, { since: lostAt - 1_000 });
    }, HOST_LOSS_RESUME_DELAY_MS);
    this.#cancels.add(cancel);
  }

  /** session.suspend_for_restart (KSP). */
  async suspend(body: Record<string, unknown>): Promise<SuspendResult> {
    const commandId = body["command_id"];
    const reason = body["reason"];
    const deadline = body["deadline_ms"] ?? SUSPEND_DEADLINE.default;
    const hold = body["hold_ms"];
    if (typeof commandId !== "string" || commandId.length === 0) return failWith({ code: "E_SCHEMA", message: "session.suspend_for_restart needs a command_id", retryable: false });
    if (!(SUSPEND_REASONS as readonly unknown[]).includes(reason)) return failWith({ code: "E_SCHEMA", message: "reason must be restart, logout, shutdown, or pause", retryable: false });
    if (!Number.isInteger(deadline) || (deadline as number) < SUSPEND_DEADLINE.min || (deadline as number) > SUSPEND_DEADLINE.max) {
      return failWith({ code: "E_SCHEMA", message: `deadline_ms must be a whole number from ${SUSPEND_DEADLINE.min} to ${SUSPEND_DEADLINE.max}`, retryable: false });
    }
    if (hold !== undefined && reason !== "pause") return failWith({ code: "E_SCHEMA", message: "hold_ms is for reason pause only", retryable: false });
    if (hold !== undefined && (!Number.isInteger(hold) || (hold as number) < PAUSE_HOLD.min || (hold as number) > PAUSE_HOLD.max)) {
      return failWith({ code: "E_SCHEMA", message: `hold_ms must be a whole number from ${PAUSE_HOLD.min} to ${PAUSE_HOLD.max}`, retryable: false });
    }
    const hash = inputHash({ command_id: commandId, reason, deadline_ms: deadline, ...(hold === undefined ? {} : { hold_ms: hold }) });
    const known = this.#commands.get(commandId);
    if (known !== undefined) {
      if (known.hash !== hash) return failWith({ code: "E_IDEMPOTENCY_CONFLICT", message: "command_id was already used for another request", retryable: false });
      return known.answer;
    }
    const started = this.#now();
    const paused = reason === "pause";
    if (paused) this.#pausingSince = started;
    else this.#suspendingSince = started;
    const carried = paused && hold !== undefined ? this.#hold : null;
    const closed = new Set<string>(carried?.closed ?? []);
    const answer = suspendAll(this.#recording(closed), reason as SuspendReason, deadline as number);
    this.#commands.set(commandId, { hash, answer });
    answer.catch(() => this.#commands.delete(commandId));
    // KAI-220: no restart is coming, so nothing resumes on its own while kairosd runs; with a hold,
    // what this pause (and any pause whose hold it replaced) closed resumes when the hold expires.
    if (paused) {
      this.#clearHold();
      if (hold !== undefined) {
        const since = (carried?.since ?? started) - 1_000;
        const cancel = this.#timer(() => {
          this.#cancels.delete(cancel);
          if (this.#hold?.cancel !== cancel) return;
          this.#hold = null;
          this.#o.trace("restart.pause_expired", { since: new Date(since).toISOString(), sessions: closed.size });
          // KWB-18: whoever set the hold asked for agents to go on when it ends, so this pass is
          // `explicit`: sessions.resume_after_restart (off unless switched on) is about restarts only.
          const ctx: RestartContext = { startedAt: this.#now(), bootAt: bootTime(this.#now()), marker: null, stopAt: null, pauses: { since, explicit: true } };
          void this.#pass("pause_expired", ctx, { since, only: closed });
        }, hold as number);
        this.#hold = { cancel, closed, since: since + 1_000 };
        this.#cancels.add(cancel);
      }
      return answer;
    }
    // A restart that never came (the user cancelled it, or an app refused to quit): what the
    // suspend closed resumes once kairosd is clearly still running.
    void answer.then(() => {
      const cancel = this.#timer(() => {
        this.#cancels.delete(cancel);
        if (this.#suspendingSince !== started) return;
        this.#suspendingSince = null;
        const only = new Set([...this.suspended].map((k) => k.split("\u0000")[0]!));
        this.suspended.clear();
        this.#o.trace("restart.suspend_cancelled", { since: new Date(started).toISOString(), sessions: only.size });
        const ctx: RestartContext = { startedAt: this.#now(), bootAt: bootTime(this.#now()), marker: null, stopAt: null };
        void this.#pass("suspend_cancelled", ctx, { since: started - 1_000, only });
      }, SUSPEND_CANCELLED_AFTER_MS);
      this.#cancels.add(cancel);
    }, () => {});
    return answer;
  }

  /** The suspend ports, remembering each generation they record: its exit sleeps (row 12). */
  #recording(closed?: Set<string>): SuspendPorts {
    return {
      ...this.#o.suspend,
      record: async (t, r, turn) => {
        const recorded = await this.#o.suspend.record(t, r, turn);
        if (recorded) {
          this.suspended.add(`${t.session_id}\u0000${t.runtime_epoch}`);
          closed?.add(t.session_id);
        }
        return recorded;
      },
    };
  }

  /**
   * session.pause (KSP, KAI-220): the user pauses one agent. It closes the same safe way as a
   * suspend and stays paused until session.resume (Play), whatever else resumes agents.
   */
  async pause(body: Record<string, unknown>): Promise<PauseResult> {
    const commandId = body["command_id"];
    const sessionId = body["session_id"];
    const deadline = body["deadline_ms"] ?? SUSPEND_DEADLINE.default;
    if (typeof commandId !== "string" || commandId.length === 0 || typeof sessionId !== "string") return failWith({ code: "E_SCHEMA", message: "session.pause needs a command_id and a session_id", retryable: false });
    if (!Number.isInteger(deadline) || (deadline as number) < SUSPEND_DEADLINE.min || (deadline as number) > SUSPEND_DEADLINE.max) {
      return failWith({ code: "E_SCHEMA", message: `deadline_ms must be a whole number from ${SUSPEND_DEADLINE.min} to ${SUSPEND_DEADLINE.max}`, retryable: false });
    }
    const hash = inputHash({ command_id: commandId, session_id: sessionId, deadline_ms: deadline });
    const known = this.#pauseCommands.get(commandId);
    if (known !== undefined) {
      if (known.hash !== hash) return failWith({ code: "E_IDEMPOTENCY_CONFLICT", message: "command_id was already used for another request", retryable: false });
      return known.answer;
    }
    let answer = this.#pausing.get(sessionId);
    if (answer === undefined) {
      answer = this.#pauseOne(sessionId, deadline as number).finally(() => this.#pausing.delete(sessionId));
      this.#pausing.set(sessionId, answer);
    }
    this.#pauseCommands.set(commandId, { hash, answer });
    answer.catch(() => this.#pauseCommands.delete(commandId));
    return answer;
  }

  async #pauseOne(sessionId: string, deadline: number): Promise<PauseResult> {
    const s = await this.#session(sessionId);
    if (s === null) return failWith({ code: "E_NOT_FOUND", message: "no such agent session to pause", retryable: false });
    if (s.provider === PAUSE_SPARES_PROVIDER) return failWith({ code: "E_INVALID_ARGUMENT", message: "only an agent can be paused; a shell or command session has no conversation to resume", retryable: false });
    if (s.state === "starting" || s.state === "created") return failWith({ code: "E_NOT_READY", message: "the agent is still starting; pause it once it runs", retryable: true });
    if (!s.live) return { outcome: "already_ended", runtime_epoch: s.runtime_epoch };
    if (!s.conversation) return failWith({ code: "E_NOT_READY", message: "Kairos has not recorded this agent's conversation yet, so it could not be resumed; pause it once it has", retryable: true });
    const target = { session_id: s.session_id, runtime_epoch: s.runtime_epoch, provider: s.provider };
    const closed = await suspendAll({ ...this.#recording(), live: async () => [target] }, USER_PAUSE, deadline);
    return { outcome: closed.suspended > 0 ? "suspended" : closed.forced > 0 ? "forced" : "already_ended", runtime_epoch: s.runtime_epoch };
  }

  #session(sessionId: string): Promise<PausableSession | null> {
    return this.#o.session === undefined ? Promise.resolve(null) : this.#o.session(sessionId);
  }

  /**
   * session.resume of a paused agent (Play, KAI-220): `resume` runs as it is, then an agent paused
   * mid-turn or at a question gets the pause's note in the background. Any other session, and a
   * replayed command (its pause belongs to an older generation), gets none.
   */
  async played<T>(sessionId: string, resume: () => Promise<T>): Promise<T> {
    const before = await this.#session(sessionId).catch(() => null);
    const answer = await resume();
    const s = before?.suspend ?? null;
    const epoch = (answer as { runtime_epoch?: unknown } | null)?.runtime_epoch;
    if (before === null || s === null || (s.reason !== USER_PAUSE && s.reason !== "pause") || typeof epoch !== "number" || epoch <= before.runtime_epoch) return answer;
    const text = noteFor(s.turn, s.reason);
    if (text !== null) void typeNote(this.#o.resume, { session_id: sessionId, runtime_epoch: epoch }, before.provider, text, s.turn);
    return answer;
  }

  #clearHold(): void {
    if (this.#hold === null) return;
    this.#hold.cancel();
    this.#cancels.delete(this.#hold.cancel);
    this.#hold = null;
  }

  /**
   * session.resume_paused (KSP, KAI-220): every agent a pause left sleeping resumes now, as after a
   * restart, whatever the auto-resume setting (the user asked). Answers how many paused agents it
   * found at once; their resumes run in the background, RESUME_STAGGER_MS apart.
   */
  async resumePaused(body: Record<string, unknown>): Promise<{ paused: number }> {
    const commandId = body["command_id"];
    if (typeof commandId !== "string" || commandId.length === 0) return failWith({ code: "E_SCHEMA", message: "session.resume_paused needs a command_id", retryable: false });
    const hash = inputHash({ command_id: commandId });
    const known = this.#resumeCommands.get(commandId);
    if (known !== undefined) {
      if (known.hash !== hash) return failWith({ code: "E_IDEMPOTENCY_CONFLICT", message: "command_id was already used for another request", retryable: false });
      return known.answer;
    }
    const answer = (async () => {
      const now = this.#now();
      const found = (await this.#o.resume.candidates(now, 0)).filter((c) => c.suspend?.reason === "pause" && c.state === "sleeping").length;
      this.#clearHold();
      this.#o.trace("restart.resume_paused", { paused: found });
      const ctx: RestartContext = { startedAt: now, bootAt: bootTime(now), marker: null, stopAt: null, pauses: { since: 0, explicit: true } };
      void this.#pass("paused", ctx, { since: now });
      return { paused: found };
    })();
    this.#resumeCommands.set(commandId, { hash, answer });
    answer.catch(() => this.#resumeCommands.delete(commandId));
    return answer;
  }
}
