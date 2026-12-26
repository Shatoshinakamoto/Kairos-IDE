// M19 canvas client (KAI-116, docs/modules/m19-canvas.md): the canvas panel's
// and the phone screen's KSP calls, over the views' bridge. Pure apart from the
// bridge and WebCrypto, so tests drive it with a fake bridge.
//
// The panel's loop: canvas.list picks a session; canvas.read pages its mockup
// in; canvas.watch long-polls (under the bridge's 10 s request timeout) for a
// new revision or a changed file. A Save and Finish or Apply sends the in-page
// editor's export as canvas.upload chunks, then one canvas.feedback that names
// the upload by size and SHA-256, so kairosd writes <name>.edited.html and
// <name>.edits.json beside the mockup before the agent's await returns.
//
// KAI-119: the session also has a draft on the server (canvas.draft.get/put),
// so the chosen canvas's unsent edits, viewport, and note survive a UI restart
// and move between the desktop, the browser page, and the phone.
import { CANVAS_LIMITS, VIEWPORT_PRESETS, clip, normalizeEdits, parseViewport, viewportSpec, type CanvasChatEntry, type CanvasPresence, type CanvasViewport } from "@kairos/domain/canvas";
import { offHere } from "@kairos/domain/platform-features";
import type { KairosBridge } from "../bridge.js";
import { uuidv7 } from "../uuid.js";

export type CanvasSummary = {
  key: string;
  file: string;
  task_id: string;
  task_key: string;
  title: string;
  status: "open" | "feedback" | "ended";
  pending: number;
  presence: CanvasPresence;
  viewer: "visible" | "hidden";
  revision: number;
  updated_at: string;
};

export type CanvasSessionView = Omit<CanvasSummary, "pending" | "viewer"> & {
  viewport: string;
  ended_by: "user" | "agent" | null;
  created_at: string;
  chat: CanvasChatEntry[];
  pending: { id: string; kind: string; text: string }[];
  agent_name: string | null;
  activity: { state: "thinking" | "typing"; at: string } | null;
  library: { status: "committed" | "pending" | "failed"; artifact_id: string | null; reason: string | null } | null;
  /** KAI-119: the server draft's revision, 0 when there is none; canvas.watch returns when it changes. */
  draft_revision?: number;
};

export type CanvasArtifact = { html: string; sha256: string; size: number };

/** What one panel action sends: a chat line, the edits so far, or Save and Finish. */
export type CanvasSend = {
  kind: "chat" | "edits" | "finish";
  text: string;
  anchor?: { selector: string; tag: string; snippet: string };
  /** The editor's uc:export, for edits and finish. */
  exported?: { html: string; edits: Record<string, unknown>[] };
  viewport?: CanvasViewport;
};

/** The bridge's request timeout is 10 s; a watch parks for less. */
export const WATCH_WAIT_MS = 8_000;

const ref = (s: { task_id: string; key: string }) => ({ task: s.task_id, key: s.key });

export async function listCanvases(bridge: KairosBridge, task?: string): Promise<CanvasSummary[]> {
  if (offHere("canvas") !== null) return []; // KWB-18: kairosd would refuse.
  const body = await bridge.ksp.call("canvas.list", task === undefined ? {} : { task });
  const sessions = (body["sessions"] ?? []) as CanvasSummary[];
  // Open sessions first, newest first: the one the agent is working on leads.
  return [...sessions].sort((a, b) => Number(a.status === "ended") - Number(b.status === "ended") || b.updated_at.localeCompare(a.updated_at));
}

export async function getCanvas(bridge: KairosBridge, s: { task_id: string; key: string }): Promise<CanvasSessionView> {
  return (await bridge.ksp.call("canvas.get", ref(s)))["session"] as CanvasSessionView;
}

/** The whole mockup, paged in CANVAS_LIMITS.pageBytes reads; a file that changes between pages is read again. */
export async function readCanvas(bridge: KairosBridge, s: { task_id: string; key: string }): Promise<CanvasArtifact> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts: Uint8Array[] = [];
    let offset = 0;
    let sha = "";
    let size = 0;
    let stable = true;
    do {
      const page = await bridge.ksp.call("canvas.read", { ...ref(s), offset });
      if (offset > 0 && page["sha256"] !== sha) { stable = false; break; }
      sha = String(page["sha256"]);
      size = Number(page["size"]);
      const bytes = fromBase64(String(page["data_base64"]));
      parts.push(bytes);
      offset += bytes.length;
      if (bytes.length === 0) break;
    } while (offset < size);
    if (stable) return { html: new TextDecoder().decode(concat(parts)), sha256: sha, size };
  }
  throw new Error("the mockup kept changing while it was read");
}

export type WatchResult = { changed: boolean; session: CanvasSessionView; artifactSha: string | null };

/** `draftRevision` (KAI-119): the last draft revision seen; the watch also returns when the server's differs. */
export async function watchCanvas(bridge: KairosBridge, s: { task_id: string; key: string }, revision: number, artifactSha: string | null, waitMs = WATCH_WAIT_MS, draftRevision?: number): Promise<WatchResult> {
  const body = await bridge.ksp.call("canvas.watch", { ...ref(s), revision, ...(artifactSha === null ? {} : { artifact_sha256: artifactSha }), wait_ms: waitMs, ...(draftRevision === undefined ? {} : { draft_revision: draftRevision }) });
  const artifact = body["artifact"] as { sha256: string } | null;
  return { changed: body["changed"] === true, session: body["session"] as CanvasSessionView, artifactSha: artifact?.sha256 ?? null };
}

/** Sends one item; edits and finish upload the editor's export first. Resolves to the session after it. */
export async function sendCanvas(bridge: KairosBridge, s: { task_id: string; key: string }, send: CanvasSend): Promise<CanvasSessionView> {
  let upload: { upload_id: string; sha256: string; bytes: number } | undefined;
  if (send.exported !== undefined) {
    const bytes = new TextEncoder().encode(JSON.stringify({ html: send.exported.html, edits: send.exported.edits }));
    if (bytes.length > CANVAS_LIMITS.uploadBytes) throw new Error("the edited page is larger than the 8 MB canvas upload limit");
    const uploadId = crypto.randomUUID();
    const count = Math.max(1, Math.ceil(bytes.length / CANVAS_LIMITS.pageBytes));
    for (let index = 0; index < count; index += 1) {
      const chunk = bytes.subarray(index * CANVAS_LIMITS.pageBytes, (index + 1) * CANVAS_LIMITS.pageBytes);
      await bridge.ksp.call("canvas.upload", { ...ref(s), upload_id: uploadId, index, count, data_base64: toBase64(chunk) });
    }
    upload = { upload_id: uploadId, sha256: await sha256Hex(bytes), bytes: bytes.length };
  }
  const item: Record<string, unknown> = { kind: send.kind };
  if (send.text.trim() !== "") item["text"] = send.text.trim();
  if (send.anchor !== undefined) item["anchor"] = send.anchor;
  if (send.exported !== undefined) item["edits"] = send.exported.edits;
  if (send.viewport !== undefined) item["viewport"] = send.viewport;
  const body = await bridge.ksp.call("canvas.feedback", { command_id: uuidv7(), ...ref(s), items: [item], ...(upload === undefined ? {} : { upload }) });
  return body["session"] as CanvasSessionView;
}

export async function endCanvas(bridge: KairosBridge, s: { task_id: string; key: string }): Promise<void> {
  await bridge.ksp.call("canvas.end", { command_id: uuidv7(), ...ref(s), by: "user" });
}

// ---- KAI-119: the server draft ---------------------------------------------
// Declared here from the KAI-119 interface contract until the generated KSP
// types land.

export type DraftSurface = "desktop" | "browser" | "phone";

export type CanvasDraft = {
  edits: Record<string, unknown>[];
  viewport: string;
  note: string;
  artifact_sha256: string | null;
  revision: number;
  updated_at: string;
  surface: DraftSurface;
};

/** What a surface autosaves: everything in a draft the server does not stamp. */
export type DraftState = { edits: Record<string, unknown>[]; viewport: string; note: string; artifact_sha256: string | null };

/** The autosave debounce: one canvas.draft.put per pause in editing. */
export const DRAFT_DEBOUNCE_MS = 400;

export async function getDraft(bridge: KairosBridge, s: { task_id: string; key: string }): Promise<CanvasDraft | null> {
  const draft = (await bridge.ksp.call("canvas.draft.get", ref(s)))["draft"];
  return draft === null || draft === undefined ? null : (draft as CanvasDraft);
}

/** The draft, or none; `draftRead` is false when the read failed (a daemon without drafts), so the surface must not autosave over it. */
export async function readDraft(bridge: KairosBridge, s: { task_id: string; key: string }): Promise<{ draftRead: boolean; draft: CanvasDraft | null }> {
  try { return { draftRead: true, draft: await getDraft(bridge, s) }; } catch { return { draftRead: false, draft: null }; }
}

/** The state as the server keeps it: known edit kinds only (at most 500), a note of at most 4,000 characters. */
export function draftBody(state: DraftState): DraftState {
  return { edits: normalizeEdits(state.edits), viewport: state.viewport, note: clip(state.note, CANVAS_LIMITS.textChars), artifact_sha256: state.artifact_sha256 };
}

export async function putDraft(bridge: KairosBridge, s: { task_id: string; key: string }, state: DraftState, surface: DraftSurface): Promise<CanvasDraft> {
  const body = await bridge.ksp.call("canvas.draft.put", { command_id: uuidv7(), ...ref(s), ...draftBody(state), surface });
  return body["draft"] as CanvasDraft;
}

/** The mockup's frame page path on kairosd (loopback server or remote gateway); the token in it expires, so ask again on reload. */
export async function canvasFrame(bridge: KairosBridge, s: { task_id: string; key: string }): Promise<{ path: string; expires_at: string }> {
  const body = await bridge.ksp.call("canvas.frame", ref(s));
  return { path: String(body["path"]), expires_at: String(body["expires_at"]) };
}

/** The browser session's URL; with `open`, kairosd also opens it in the default browser. */
export async function canvasBrowser(bridge: KairosBridge, s: { task_id: string; key: string }, open: boolean): Promise<string> {
  const body = await bridge.ksp.call("canvas.browser", { command_id: uuidv7(), ...ref(s), open });
  return String(body["url"]);
}

/** What restoring a draft does on a surface: its viewport, its note, and the uc:restore for the editor (null with no edits). */
export function restoreFromDraft(draft: CanvasDraft): { viewport: CanvasViewport | null; note: string; restore: { type: "uc:restore"; edits: Record<string, unknown>[] } | null } {
  return {
    viewport: parseViewport(draft.viewport),
    note: draft.note,
    restore: draft.edits.length === 0 ? null : { type: "uc:restore", edits: draft.edits },
  };
}

export { viewportSpec };

/** An element picked in the mockup, as the terminal insert and the panel's selection see it (the canvas anchor without size). */
export type SelectionAnchor = { selector: string; tag: string; snippet: string; members?: { selector: string }[] };

/** What picking an element types into the agent's terminal: the anchor's label as chatLine shows it, then a space. */
export function anchorInsert(anchor: SelectionAnchor): string {
  if ((anchor.members?.length ?? 0) > 1) return `[${anchor.members!.length} components: ${anchor.members!.map((member) => member.selector).join(", ").slice(0, 240)}] `;
  const label = anchor.snippet.trim() === "" ? anchor.selector : anchor.snippet;
  return `[${[...label].slice(0, 80).join("")}] `;
}

/** Canvases waiting on the user: the agent is parked on `canvas await` (its presence is "listening"). */
export function awaitingCount(summaries: readonly Pick<CanvasSummary, "status" | "presence">[]): number {
  return summaries.filter((s) => s.status !== "ended" && s.presence === "listening").length;
}

type Timers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

/**
 * Autosaves one canvas's draft: changes are debounced (DRAFT_DEBOUNCE_MS) into
 * one canvas.draft.put; a state equal to the last one saved or adopted sends
 * nothing. It also decides what to do when the server's draft revision moves
 * under it (another surface wrote): adopt it, or keep local changes that are
 * not yet sent (they are newer, and the last writer wins).
 */
export class DraftAutosaver {
  private baseline: string | null = null;
  private pending: DraftState | null = null;
  private timer: unknown = null;
  private inFlight: Promise<void> | null = null;
  private stopped = false;
  /** The draft revision this surface last wrote or adopted; 0 for none. */
  revision = 0;

  private readonly put: (state: DraftState) => Promise<CanvasDraft>;
  private readonly options: { delayMs?: number; timers?: Timers; onError?: (e: unknown) => void };

  constructor(put: (state: DraftState) => Promise<CanvasDraft>, options: { delayMs?: number; timers?: Timers; onError?: (e: unknown) => void } = {}) {
    this.put = put;
    this.options = options;
  }

  /** The server's state as this surface now shows it (after a restore, an adoption, or a send that cleared the draft). */
  adopt(state: DraftState, revision: number): void {
    this.cancel();
    this.baseline = JSON.stringify(draftBody(state));
    this.revision = revision;
  }

  /** A local change: saved after the debounce unless it matches what the server already has. */
  schedule(state: DraftState): void {
    if (this.stopped || this.baseline === null) return; // nothing restored yet: never overwrite an unread draft
    if (JSON.stringify(draftBody(state)) === this.baseline) { this.cancel(); return; }
    this.pending = state;
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = this.timers.set(() => { this.timer = null; void this.flush(); }, this.options.delayMs ?? DRAFT_DEBOUNCE_MS);
  }

  /** Sends a pending change now (unload, hide, or the debounce firing). */
  async flush(): Promise<void> {
    if (this.timer !== null) { this.timers.clear(this.timer); this.timer = null; }
    if (this.inFlight !== null) await this.inFlight.catch(() => {});
    const state = this.pending;
    if (state === null || this.stopped) return;
    this.pending = null;
    const run = (async () => {
      try {
        const draft = await this.put(state);
        this.baseline = JSON.stringify(draftBody(state));
        this.revision = draft.revision;
      } catch (e) {
        // Keep the change for the next attempt unless a newer one replaced it.
        if (this.pending === null) this.pending = state;
        this.options.onError?.(e);
      }
    })();
    this.inFlight = run;
    await run;
    if (this.inFlight === run) this.inFlight = null;
  }

  /** True while a change is waiting for the debounce or on its way. */
  get dirty(): boolean {
    return this.pending !== null || this.inFlight !== null;
  }

  /**
   * The server's draft revision as a watch saw it. "ignore": this surface's own
   * (or already adopted) revision; "keep": local changes are unsent and newer,
   * so they will overwrite it; "adopt": read the draft and show it.
   */
  consider(serverRevision: number): "adopt" | "keep" | "ignore" {
    if (serverRevision === this.revision) return "ignore";
    return this.dirty ? "keep" : "adopt";
  }

  /** Drops a pending change (the edits were just sent as feedback, which deletes the draft). */
  cancel(): void {
    if (this.timer !== null) { this.timers.clear(this.timer); this.timer = null; }
    this.pending = null;
  }

  dispose(): void {
    this.stopped = true;
    this.cancel();
  }

  private get timers(): Timers {
    return this.options.timers ?? realTimers;
  }
}

/** The session's viewport, or mobile when it names none the model accepts. */
export function sessionViewport(spec: string): CanvasViewport {
  return parseViewport(spec) ?? VIEWPORT_PRESETS.mobile;
}

/**
 * Where the preview sits inside the stage, and its zoom: a viewport larger
 * than the stage is scaled down to fit and centered (never scaled up); the
 * desktop preset fills the stage, as in Focus Queue.
 */
export function fitPreview(viewport: CanvasViewport, stage: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number; zoom: number } {
  if (viewport.preset === "desktop") return { ...stage, zoom: 1 };
  const zoom = Math.max(0.05, Math.min(1, stage.width / viewport.width, stage.height / viewport.height));
  const width = Math.round(viewport.width * zoom);
  const height = Math.round(viewport.height * zoom);
  return { x: Math.round(stage.x + (stage.width - width) / 2), y: Math.round(stage.y + Math.max(0, (stage.height - height) / 2)), width, height, zoom };
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}
