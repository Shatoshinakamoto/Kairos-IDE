// State behind the Remote access panel, its sidebar pill, and the pair modal
// (KAI-094 strategy sections 4.1, 4.2, and 6.3). Plain classes with
// subscribe/current, like ListModel, so tests drive them with a fake bridge
// and fake timers and the views stay pure.
//
// Probing rule (strategy section 1, lesson 3): nothing here polls in the
// background. The app reads `remote.status` once when the daemon is ready, then
// follows `remote.state` pushes; the 5 s poll runs only while the panel or the
// pair modal holds a `watch()`.
import { offHere } from "@kairos/domain/platform-features";
import type { KairosBridge, LoadMessage } from "../bridge.js";
import { asCommandError, runCommand, type CommandPhase } from "../commands.js";
import { eventMeaning } from "../load.js";
import type { Access, Device, DeviceList, OfferSummary, PairOffer, ProjectScope, RemoteConfigurePatch, RemoteStatus } from "./types.js";

export const REMOTE_POLL_MS = 5_000;

export type Clock = {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
};

export const systemClock: Clock = {
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export type RemoteView = {
  /** "unsupported": this kairosd (or relay) does not know `remote.status` yet, or remote access is off on its system (KWB-18), so the pill hides. */
  phase: "loading" | "ready" | "unsupported" | "failed";
  status: RemoteStatus | null;
  devices: Device[];
  offers: OfferSummary[];
  /** A `remote.configure` is in flight; the switch waits for saved intent instead of guessing. */
  saving: boolean;
  error: string | null;
};

const UNSUPPORTED = new Set(["E_UNKNOWN_TYPE", "E_IPC_DENIED"]);
const DEVICE_EVENTS = new Set(["device.paired", "device.updated", "device.revoked", "pairing.opened", "pairing.closed"]);

export function isRemoteStatus(body: unknown): body is RemoteStatus {
  const b = body as Partial<RemoteStatus> | null;
  return typeof b === "object" && b !== null && typeof b.enabled === "boolean" && typeof b.phase === "string" && Array.isArray(b.checks);
}

type Listener = (view: RemoteView) => void;

export class RemoteStore {
  private view: RemoteView = { phase: "loading", status: null, devices: [], offers: [], saving: false, error: null };
  private readonly listeners = new Set<Listener>();
  private readonly eventListeners = new Set<(type: string, payload: Record<string, unknown>) => void>();
  private watchers = 0;
  private timer: unknown = null;
  private statusInFlight = false;
  private offEvents: (() => void) | null = null;

  readonly bridge: KairosBridge;
  readonly clock: Clock;

  constructor(bridge: KairosBridge, clock: Clock = systemClock) {
    this.bridge = bridge;
    this.clock = clock;
  }

  get current(): RemoteView {
    return this.view;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Semantic and push events this store saw, for the pair flow. */
  onRemoteEvent(listener: (type: string, payload: Record<string, unknown>) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  private patch(next: Partial<RemoteView>): void {
    this.view = { ...this.view, ...next };
    for (const listener of this.listeners) listener(this.view);
  }

  /** Follows events and reads once. Returns the stop function. */
  start(): () => void {
    if (this.offEvents === null) this.offEvents = this.bridge.ksp.onEvent((msg) => this.handleMessage(msg));
    void this.refresh();
    return () => {
      this.offEvents?.();
      this.offEvents = null;
    };
  }

  handleMessage(msg: LoadMessage): void {
    if (msg.kind !== "event") return;
    const { type, payload } = eventMeaning(msg);
    if (type === "remote.state") {
      if (isRemoteStatus(msg.event.body)) this.patch({ status: msg.event.body, phase: "ready" });
    } else if (DEVICE_EVENTS.has(type)) {
      void this.refreshDevices();
    } else {
      return;
    }
    for (const listener of this.eventListeners) listener(type, payload);
  }

  /** Starts the 5 s `remote.status` poll for as long as any watcher holds it. */
  watch(): () => void {
    this.watchers += 1;
    if (this.timer === null) this.timer = this.clock.setInterval(() => void this.refreshStatus(), REMOTE_POLL_MS);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.watchers -= 1;
      if (this.watchers === 0 && this.timer !== null) {
        this.clock.clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  get polling(): boolean {
    return this.timer !== null;
  }

  async refresh(): Promise<void> {
    await Promise.all([this.refreshStatus(), this.refreshDevices()]);
  }

  async refreshStatus(): Promise<void> {
    if (this.statusInFlight) return;
    // KWB-18: kairosd would refuse, so the window does not ask.
    if (offHere("remote_access") !== null) { this.patch({ phase: "unsupported" }); return; }
    this.statusInFlight = true;
    try {
      const body = await this.bridge.ksp.call("remote.status", {});
      if (isRemoteStatus(body)) this.patch({ status: body, phase: "ready", error: null });
      else this.patch({ phase: "failed", error: "remote.status returned an unexpected shape" });
    } catch (error) {
      const e = asCommandError(error);
      if (UNSUPPORTED.has(e.code)) this.patch({ phase: "unsupported" });
      else this.patch({ phase: this.view.status === null ? "failed" : this.view.phase, error: `${e.code}: ${e.message}` });
    } finally {
      this.statusInFlight = false;
    }
  }

  async refreshDevices(): Promise<DeviceList | null> {
    if (offHere("remote_access") !== null) return null;
    try {
      const body = (await this.bridge.ksp.call("device.list", {})) as Partial<DeviceList>;
      const list = { devices: Array.isArray(body.devices) ? body.devices : [], offers: Array.isArray(body.offers) ? body.offers : [] };
      this.patch(list);
      return list;
    } catch (error) {
      const e = asCommandError(error);
      if (!UNSUPPORTED.has(e.code)) this.patch({ error: `${e.code}: ${e.message}` });
      return null;
    }
  }

  private mutate(type: string, label: string, body: Record<string, unknown>): Promise<CommandPhase> {
    return runCommand({
      type,
      progressLabel: label,
      call: (t, b) => this.bridge.ksp.call(t, b),
      body: (commandId) => ({ command_id: commandId, ...body }),
      onPhase: (p) => { if (p.phase === "failed") this.patch({ error: p.message }); },
    });
  }

  async configure(patch: RemoteConfigurePatch): Promise<CommandPhase> {
    this.patch({ saving: true, error: null });
    const result = await this.mutate("remote.configure", "Saving…", patch);
    if (result.phase === "done" && isRemoteStatus(result.body)) this.patch({ status: result.body, phase: "ready" });
    this.patch({ saving: false });
    return result;
  }

  async revoke(deviceId: string, reason?: string): Promise<CommandPhase> {
    const result = await this.mutate("device.revoke", "Revoking…", reason === undefined ? { device_id: deviceId } : { device_id: deviceId, reason });
    await this.refreshDevices();
    return result;
  }

  /** Revokes every active device one after another; stops at the first failure. */
  async revokeAll(): Promise<CommandPhase | null> {
    let last: CommandPhase | null = null;
    for (const device of activeDevices(this.view.devices)) {
      last = await this.mutate("device.revoke", "Revoking…", { device_id: device.device_id, reason: "revoke all" });
      if (last.phase !== "done") break;
    }
    await this.refreshDevices();
    return last;
  }

  async updateDevice(deviceId: string, patch: { label?: string; access?: Access; project_scope?: ProjectScope }): Promise<CommandPhase> {
    const result = await this.mutate("device.update", "Saving…", { device_id: deviceId, ...patch });
    await this.refreshDevices();
    return result;
  }

  pairBegin(access: Access, projectScope: ProjectScope): Promise<CommandPhase> {
    return this.mutate("device.pair_begin", "Making a code…", { access, project_scope: projectScope });
  }

  pairCancel(offerId: string): Promise<CommandPhase> {
    return this.mutate("device.pair_cancel", "Cancelling…", { offer_id: offerId });
  }
}

export function activeDevices(devices: Device[]): Device[] {
  return devices.filter((d) => d.revoked_at === null);
}

// ---- Pair a device (strategy section 4.2) ----

export type PairState =
  | { phase: "choose"; error: string | null }
  | { phase: "starting" }
  /** `requestedAt`: the local time `device.pair_begin` was sent; a device created after it is ours. */
  | { phase: "waiting"; offer: PairOffer; access: Access; projectScope: ProjectScope; requestedAt: number }
  | { phase: "success"; label: string; access: Access; projectScope: ProjectScope }
  | { phase: "expired"; burned: boolean }
  | { phase: "cancelled" };

/**
 * One pairing attempt. While waiting it ends on the first of: a `device.paired`
 * event, `device.list` showing the offer consumed (checked each poll tick, in
 * case the event was missed), the local clock passing `expires_at`, or the
 * offer closing elsewhere. `close()` cancels an offer still open.
 */
export class PairFlow {
  private state: PairState = { phase: "choose", error: null };
  private readonly listeners = new Set<(state: PairState) => void>();
  private timer: unknown = null;
  private stopWatch: (() => void) | null = null;
  private offEvents: (() => void) | null = null;
  private closed = false;
  private ticks = 0;
  readonly store: RemoteStore;
  readonly clock: Clock;

  constructor(store: RemoteStore, clock: Clock = store.clock) {
    this.store = store;
    this.clock = clock;
  }

  get current(): PairState {
    return this.state;
  }

  subscribe(listener: (state: PairState) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private set(state: PairState): void {
    this.state = state;
    for (const listener of this.listeners) listener(state);
  }

  /** Holds the store's 5 s status poll and follows pairing events while the modal is open. */
  open(): void {
    this.stopWatch ??= this.store.watch();
    this.offEvents ??= this.store.onRemoteEvent((type, payload) => {
      if (type === "device.paired") this.paired(payload);
      else if (type === "pairing.closed") void this.check();
    });
    this.timer ??= this.clock.setInterval(() => this.tick(), 1_000);
  }

  async begin(access: Access, projectScope: ProjectScope): Promise<void> {
    if (this.state.phase === "starting" || this.state.phase === "waiting") return;
    this.set({ phase: "starting" });
    const requestedAt = this.clock.now();
    const result = await this.store.pairBegin(access, projectScope);
    if (this.closed) {
      // The modal closed while the code was being made: cancel it at once.
      if (result.phase === "done" && typeof result.body["offer_id"] === "string") void this.store.pairCancel(result.body["offer_id"]);
      return;
    }
    if (result.phase === "done") {
      this.set({ phase: "waiting", offer: result.body as unknown as PairOffer, access, projectScope, requestedAt });
    } else {
      this.set({ phase: "choose", error: result.phase === "failed" ? result.message : "Needs a human" });
    }
  }

  /** Seconds left on the open offer by the local clock, or null when not waiting. */
  remainingMs(now = this.clock.now()): number | null {
    if (this.state.phase !== "waiting") return null;
    return Math.max(0, Date.parse(this.state.offer.expires_at) - now);
  }

  tick(now = this.clock.now()): void {
    const left = this.remainingMs(now);
    if (left === null) return;
    this.ticks += 1;
    if (left === 0) this.set({ phase: "expired", burned: false });
    else if (this.ticks % (REMOTE_POLL_MS / 1_000) === 0) void this.check();
  }

  private paired(payload: Record<string, unknown>): void {
    if (this.state.phase !== "waiting") return;
    const offerId = payload["offer_id"];
    if (offerId !== undefined && offerId !== this.state.offer.offer_id) return;
    const label = typeof payload["label"] === "string" ? payload["label"] : "your device";
    const access = (payload["access"] as Access | undefined) ?? this.state.access;
    const projectScope = (payload["project_scope"] as ProjectScope | undefined) ?? this.state.projectScope;
    this.set({ phase: "success", label, access, projectScope });
  }

  /** Reads `device.list` and settles the attempt if our offer is no longer open. */
  async check(): Promise<void> {
    if (this.state.phase !== "waiting") return;
    const { offer, access, projectScope, requestedAt } = this.state;
    const list = await this.store.refreshDevices();
    if (list === null || this.state.phase !== "waiting" || this.state.offer.offer_id !== offer.offer_id) return;
    const row = list.offers.find((o) => o.offer_id === offer.offer_id);
    if (row === undefined || row.state === "open") return;
    if (row.state === "consumed") {
      // The offer summary has no device_id: the newest device made since the code was shown is ours.
      const device = list.devices.filter((d) => Date.parse(d.created_at) >= requestedAt - 5_000).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
      this.set({ phase: "success", label: device?.label ?? "your device", access: device?.access ?? access, projectScope: device?.project_scope ?? projectScope });
    } else if (row.state === "cancelled") {
      this.set({ phase: "cancelled" });
    } else {
      this.set({ phase: "expired", burned: row.state === "burned" });
    }
  }

  /** Back to the access choice for a new code (the old one is already closed). */
  again(): void {
    if (this.state.phase === "waiting") void this.store.pairCancel(this.state.offer.offer_id);
    this.set({ phase: "choose", error: null });
  }

  /** Closing the modal cancels an offer still open (strategy section 4.2 step 3). */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer !== null) this.clock.clearInterval(this.timer);
    this.timer = null;
    this.offEvents?.();
    this.offEvents = null;
    this.stopWatch?.();
    this.stopWatch = null;
    if (this.state.phase === "waiting") {
      const { offer_id: offerId } = this.state.offer;
      this.set({ phase: "cancelled" });
      await this.store.pairCancel(offerId);
    }
  }
}
