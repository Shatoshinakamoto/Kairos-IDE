// The central context file service: creates the B2 layout, keeps the index in step with the
// disk, and rescans on startup, reconnect, and watcher gaps. Watchers are invalidation hints,
// never authority (M6 section 8): every trigger runs the same full rescan.

import { createHash, randomUUID } from "node:crypto";
import { constants, type FSWatcher } from "node:fs";
import { lstat, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { openNoFollow } from "../open-no-follow.js";
import { replaceFile } from "../replace-file.js";
import { watchFolder } from "../watch-folder.js";
import type { FileIndex, ScopeFacts } from "./file-index.js";
import { classifyPath, ensureLayout, expectedEntries, renderGenerated, type EnsureResult, type LayoutEntry, type LayoutInput } from "./layout.js";
import { reconcile, type RescanReport } from "./reconcile.js";
import { scanContextFiles } from "./scan.js";

export type RescanReason = "startup" | "reconnect" | "watcher-gap" | "watcher-hint" | "ensure" | "manual";

/** How often a lost watcher is tried again. */
const REWATCH_MS = 30_000;
/** More hints than this in one window means the watcher cannot be trusted: do a full rescan, as for a gap. */
export const HINT_OVERFLOW = 1024;
/** A steady stream of hints is rescanned at least this often. */
export const HINT_MAX_WAIT_MS = 1000;
const WATCHED_ROOTS = ["user", "projects", "tasks"];

export interface ContextFilesOptions {
  support: string;
  index: FileIndex;
  /** Layout input. Needed to ensure the layout and to regenerate generated files. */
  input?: LayoutInput;
  now?: () => number;
  /** Debounce for watcher hints, in milliseconds. */
  hintDelayMs?: number;
  /** Distinct hints in one debounce window that count as a watcher gap. Default `HINT_OVERFLOW`; tests lower it. */
  hintOverflow?: number;
  /** Called after every completed rescan, whatever triggered it. */
  onRescan?: (report: RescanReport) => void;
  /** Called when a background rescan (hint, overflow, watcher error) fails. It is never thrown into the watcher. */
  onError?: (reason: RescanReason, error: unknown) => void;
}

const sha256 = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

export type GeneratedWrite = "created" | "replaced" | "kept-disk" | "unchanged" | "not-generated";

export class ContextFiles {
  readonly support: string;
  readonly #index: FileIndex;
  readonly #now: () => number;
  readonly #hintDelay: number;
  readonly #hintOverflow: number;
  readonly #onRescan: ((report: RescanReport) => void) | undefined;
  readonly #onError: ((reason: RescanReason, error: unknown) => void) | undefined;
  #input: LayoutInput | undefined;
  readonly #written = new Map<string, string>();
  readonly #hints = new Set<string>();
  #hintTimer: NodeJS.Timeout | null = null;
  #firstHintAt: number | null = null;
  #running: Promise<RescanReport> | null = null;
  #again: RescanReason | null = null;
  readonly reports: RescanReport[] = [];

  constructor(options: ContextFilesOptions) {
    this.support = options.support;
    this.#index = options.index;
    this.#input = options.input;
    this.#now = options.now ?? Date.now;
    this.#hintDelay = options.hintDelayMs ?? 50;
    this.#hintOverflow = options.hintOverflow ?? HINT_OVERFLOW;
    this.#onRescan = options.onRescan;
    this.#onError = options.onError;
  }

  setInput(input: LayoutInput): void {
    this.#input = input;
  }

  /**
   * Creates the files `input` expects that this index has never seen, then indexes them. A path the
   * index already holds is never recreated, even if its file is gone: a deleted file stays shown as
   * missing (M6 section 8) until a person restores it or `regenerateMissing` rebuilds a generated one.
   */
  async ensure(input: LayoutInput | undefined = this.#input): Promise<EnsureResult> {
    if (!input) {
      throw new Error("ensure needs a layout input");
    }
    this.#input = input;
    const known = new Set((await this.#index.all()).map((row) => row.path));
    const result = await ensureLayout(this.support, input, known);
    for (const path of result.created) {
      const entry = classifyPath(path);
      if (entry?.class === "generated") {
        const content = renderGenerated(entry, input);
        if (content !== null) {
          this.#written.set(path, sha256(content));
        }
      }
    }
    if (result.created.length > 0) {
      await this.rescan("ensure");
    }
    return result;
  }

  async startup(): Promise<RescanReport> {
    return this.rescan("startup");
  }

  async reconnect(): Promise<RescanReport> {
    return this.rescan("reconnect");
  }

  /** The watcher dropped events or errored: a full rescan finds whatever it missed. */
  async reportGap(): Promise<RescanReport> {
    this.#hints.clear();
    this.#cancelHintTimer();
    return this.rescan("watcher-gap");
  }

  /**
   * A watcher saw `path` change. It is only a hint: a trailing debounce (reset by each hint, capped at
   * `HINT_MAX_WAIT_MS`) turns a burst into one full rescan. A burst of more than `HINT_OVERFLOW` distinct
   * paths means the watcher can no longer be trusted to be complete, so that rescan is a watcher gap.
   */
  hint(path: string): void {
    this.#hints.add(path);
    if (this.#hints.size > this.#hintOverflow) {
      this.#hints.clear();
      this.#cancelHintTimer();
      this.#background("watcher-gap");
      return;
    }
    const now = performance.now();
    this.#firstHintAt ??= now;
    if (this.#hintTimer !== null) {
      if (now - this.#firstHintAt >= HINT_MAX_WAIT_MS) {
        return; // The timer already pending fires soon; a steady stream must not postpone it forever.
      }
      clearTimeout(this.#hintTimer);
    }
    this.#hintTimer = setTimeout(() => {
      this.#hintTimer = null;
      this.#firstHintAt = null;
      this.#hints.clear();
      this.#background("watcher-hint");
    }, this.#hintDelay);
    this.#hintTimer.unref();
  }

  #cancelHintTimer(): void {
    if (this.#hintTimer !== null) {
      clearTimeout(this.#hintTimer);
      this.#hintTimer = null;
    }
    this.#firstHintAt = null;
  }

  #background(reason: RescanReason): void {
    this.rescan(reason).catch((error: unknown) => this.#onError?.(reason, error));
  }

  /**
   * Watches `<support>` and turns events under `user/`, `projects/` and `tasks/` into hints. Events
   * anywhere else (the database, logs, sockets) are ignored: a daemon whose own log lives under
   * `<support>` would otherwise rescan on every line it writes. Returns a function that stops it.
   */
  watch(): () => void {
    let watcher: FSWatcher | null = null;
    let again: NodeJS.Timeout | null = null;
    let stopped = false;
    /** After the watcher was lost: watch the folder again as soon as it is back. */
    const later = (): void => {
      if (stopped) return;
      again = setTimeout(() => {
        if (start()) this.#background("watcher-gap");
        else later();
      }, REWATCH_MS);
      again.unref();
    };
    const start = (): boolean => {
      try {
        watcher = watchFolder(this.support, { recursive: true, persistent: false }, (_event, name) => {
          const relative = name === null ? "" : name.replaceAll("\\", "/");
          if (relative === "" || WATCHED_ROOTS.some((root) => relative === root || relative.startsWith(`${root}/`))) {
            this.hint(relative);
          }
        }, (deleted) => {
          // SECURITY: a deleted folder would keep a processor core busy (CWE-835), see watch-folder.ts.
          watcher = null;
          this.#hints.clear();
          // With the folder gone, no rescan now, also none that is already waiting: it would take every file for
          // deleted. Any other failure is made good at once, as before.
          if (deleted) this.#cancelHintTimer();
          else this.#background("watcher-gap");
          later();
        });
        return true;
      } catch {
        return false;
      }
    };
    if (!start()) {
      this.#background("watcher-gap");
      later();
    }
    return () => {
      stopped = true;
      if (again !== null) clearTimeout(again);
      watcher?.close();
    };
  }

  /** Runs one full rescan. Triggers that arrive mid-scan coalesce into one follow-up scan. */
  rescan(reason: RescanReason = "manual"): Promise<RescanReport> {
    if (this.#running) {
      this.#again = reason;
      return this.#running.then(() => this.#running ?? this.#runOnce(reason));
    }
    this.#running = this.#runOnce(reason).finally(() => {
      this.#running = null;
      const again = this.#again;
      this.#again = null;
      if (again) {
        this.#background(again);
      }
    });
    return this.#running;
  }

  async #runOnce(reason: RescanReason): Promise<RescanReport> {
    const startedAt = this.#now();
    const started = performance.now();
    const previous = await this.#index.all();
    const scan = await scanContextFiles(this.support);
    const expected = new Map<string, string>();
    if (this.#input) {
      for (const entry of expectedEntries(this.#input)) {
        const content = renderGenerated(entry, this.#input);
        if (content !== null) {
          expected.set(entry.path, sha256(content));
        }
      }
    }
    const { upsert, report } = reconcile(previous, scan, this.#now(), this.#written, expected);
    const facts: ScopeFacts[] = [];
    for (const [path, observation] of scan.observations) {
      if (observation.facts === null) continue;
      const { scope, ownerId } = observation.entry;
      facts.push({ path, scope, targetId: ownerId ?? "user", sha256: observation.sha256, facts: observation.facts });
    }
    await this.#index.upsert(upsert, facts);
    for (const row of upsert) {
      this.#written.delete(row.path);
    }
    const full: RescanReport = { reason, startedAt, durationMs: performance.now() - started, ...report };
    this.reports.push(full);
    this.#onRescan?.(full);
    if (this.reports.length > 50) {
      this.reports.shift();
    }
    return full;
  }

  /**
   * Writes a generated file. Under the current rule (disk is the authority for generated files too),
   * Kairos creates it when missing and replaces it only while it still holds exactly what Kairos
   * wrote. A file someone edited is kept, and the caller learns that.
   */
  async writeGenerated(path: string): Promise<GeneratedWrite> {
    const entry: LayoutEntry | null = classifyPath(path);
    if (!entry || entry.class !== "generated" || !this.#input) {
      return "not-generated";
    }
    const content = renderGenerated(entry, this.#input);
    if (content === null) {
      return "not-generated";
    }
    const absolute = join(this.support, ...path.split("/"));
    const rows = await this.#index.all();
    const row = rows.find((candidate) => candidate.path === path);
    let present = true;
    try {
      const info = await lstat(absolute);
      if (!info.isFile()) {
        return "kept-disk";
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
      present = false;
    }
    let outcome: GeneratedWrite;
    if (!present) {
      const handle = await openNoFollow(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      outcome = "created";
    } else {
      const current = sha256(await readFile(absolute));
      if (current === sha256(content)) {
        return "unchanged";
      }
      if (row?.writtenSha256 == null || current !== row.writtenSha256) {
        return "kept-disk";
      }
      const temp = `${absolute}.${randomUUID()}.tmp`;
      const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try {
        await handle.writeFile(content, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Re-read just before the rename (the M6 step-7 discipline): an edit that landed since is kept.
      if (sha256(await readFile(absolute)) !== current) {
        await rm(temp, { force: true });
        return "kept-disk";
      }
      await replaceFile(temp, absolute, async () => sha256(await readFile(absolute)) === current);
      outcome = "replaced";
    }
    this.#written.set(path, sha256(content));
    await this.rescan("manual");
    return outcome;
  }

  /** Regenerates every generated file whose row says missing. Existing files are never touched. */
  async regenerateMissing(): Promise<string[]> {
    const rows = await this.#index.all();
    const done: string[] = [];
    for (const row of rows) {
      if (row.class === "generated" && row.state === "missing" && (await this.writeGenerated(row.path)) === "created") {
        done.push(row.path);
      }
    }
    return done;
  }
}
