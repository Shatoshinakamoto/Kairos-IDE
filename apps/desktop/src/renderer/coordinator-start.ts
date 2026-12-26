// What the window shows until kairosd is ready (KWB-13): the state behind App's DaemonGate.
//
// Inputs: the bridge's `daemon.status` and `daemon.ensureStarted`, and the time. Outputs: one `StartView` at a
// time, and `onReady` once. The rule is that no state is a dead end: an answer of "starting" is asked
// again, a call that never answers gets a Retry after a while, and everything else offers Retry at once.
//
// Trust boundary: the reasons come from the desktop shell, which bounds them and hides tokens
// (src-tauri/src/lifecycle/daemon.rs). SECURITY: the gate shows them as text, never as HTML (CWE-79).
// Dependencies: none. Timers are passed in, so tests need no real minutes.
import type { DaemonStatus, KairosBridge } from "./bridge.js";

/** When a start that still runs says why it can take long. */
export const NOTE_AFTER_MS = 10_000;
/**
 * When a start that still runs offers Retry. After the copy, the desktop shell gives up by itself within 90
 * seconds (60 for the setup on Windows, 30 for the answer), so an answer is late from here on.
 */
export const LATE_AFTER_MS = 90_000;
/** How long after "starting" or "recovering" to ask again. */
export const ASK_AGAIN_MS = 2_000;

/** What is on screen. `late`: Retry is offered although the start may still finish. */
export type StartView =
  | { state: "starting"; note: string | null; late: boolean }
  | { state: "unavailable"; reason: string }
  | { state: "ready" };

export const STARTING: StartView = { state: "starting", note: null, late: false };

const FIRST_START = "The first start after an installation copies the services and sets them up. This can take a few minutes.";
const STILL_WAITING = "Still waiting for an answer.";
const LATE = "This takes longer than expected. It can still finish by itself, or you can try again.";

type Timers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
const REAL_TIMERS: Timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

export class CoordinatorStart {
  /** The newest attempt. Only its bad news counts; good news counts from every attempt. */
  #attempt = 0;
  #done = false;
  #timers = new Set<unknown>();
  readonly #daemon: KairosBridge["daemon"];
  readonly #options: { local: boolean; onView: (view: StartView) => void; onReady: () => void; timers: Timers };

  /** `local`: this window starts kairosd on its own computer. A phone only waits for a connection. */
  constructor(daemon: KairosBridge["daemon"], options: { local: boolean; onView: (view: StartView) => void; onReady: () => void; timers?: Timers }) {
    this.#daemon = daemon;
    this.#options = { timers: REAL_TIMERS, ...options };
  }

  /** The window opened. On Windows and Linux `status` starts kairosd too; on macOS it only looks. */
  open(): void {
    this.#begin(() => this.#daemon.status());
  }

  /** Starts kairosd, or waits for a start that already runs: the desktop shell does one at a time. */
  retry(): void {
    this.#begin(() => this.#daemon.ensureStarted());
  }

  dispose(): void {
    this.#done = true;
    this.#clear();
  }

  #begin(ask: () => Promise<DaemonStatus>): void {
    if (this.#done) return;
    this.#attempt += 1;
    this.#clear();
    this.#show(STARTING);
    this.#after(NOTE_AFTER_MS, () => this.#show({ state: "starting", note: this.#options.local ? FIRST_START : STILL_WAITING, late: false }));
    this.#after(LATE_AFTER_MS, () => this.#show({ state: "starting", note: LATE, late: true }));
    this.#ask(this.#attempt, ask);
  }

  #ask(attempt: number, ask: () => Promise<DaemonStatus>): void {
    ask().then((status) => this.#answered(attempt, status), (error: unknown) => {
      this.#answered(attempt, { state: "failed", remediation: error instanceof Error ? error.message : String(error) });
    });
  }

  #answered(attempt: number, status: DaemonStatus): void {
    if (this.#done) return;
    if (status.state === "ready") {
      this.dispose();
      this.#show({ state: "ready" });
      this.#options.onReady();
      return;
    }
    if (attempt !== this.#attempt) return;
    if (status.state === "starting" || status.state === "recovering") {
      // Asking goes on after Retry is offered: a long recovery then ends without a click.
      this.#after(ASK_AGAIN_MS, () => this.#ask(attempt, () => this.#daemon.ensureStarted()));
      return;
    }
    this.#clear();
    this.#show({ state: "unavailable", reason: status.remediation || "kairosd is not running." });
  }

  #show(view: StartView): void {
    this.#options.onView(view);
  }

  #after(ms: number, run: () => void): void {
    const { timers } = this.#options;
    const handle = timers.setTimeout(() => { this.#timers.delete(handle); run(); }, ms);
    this.#timers.add(handle);
  }

  #clear(): void {
    for (const handle of this.#timers) this.#options.timers.clearTimeout(handle);
    this.#timers.clear();
  }
}
