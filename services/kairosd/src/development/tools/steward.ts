// KAI-110 lane 2: the background development steward in kairosd, ported from Focus Queue's
// DevelopmentStewardRunner, DevelopmentSteward.runPass, and focus_queue_placement.py `develop`.
// One structured model call on the placement model (KAI-103's callModel, unchanged) proposes task
// links and step evidence; the domain's applyStewardReply validates and applies them under the
// store lock. A model failure is recorded on the process (steward.error), never thrown, and is
// retried after 30 minutes; a pass runs only when the signature changed and 120 s have passed.
import { join } from "node:path";
import {
  applyConceptEvidence,
  applyStewardReply,
  fileNameForArtifact,
  recordedConceptPromptCount,
  decodeStewardReply,
  DEVELOPMENT_MESSAGE_LIMIT,
  DEVELOPMENT_MINIMUM_TIMEOUT_MS,
  DEVELOPMENT_SCHEMA,
  DEVELOPMENT_SYSTEM_PROMPT,
  stewardIsDue,
  stewardMessage,
  stewardSignature,
  type DevelopmentProcess,
  type DevelopmentStewardReply,
  type DevelopmentTicket,
} from "@kairos/domain/development";
import { callModel, MODEL_TIMEOUT_MS, ModelCallError, runModel, type ModelRun } from "../../core-agents/model-call.js";
import { callWithFallback, ProviderCooldowns } from "../../core-agents/fallback.js";
import { placementModel, readCoreSettings, type ModelSettings } from "../../core-agents/settings.js";
import { leavesFolder, projectFiles, readText } from "./files.js";

/** How many prompts the project's concept record holds (Kairos: the concept step's only evidence). */
export function conceptPromptCount(projectDir: string, process: DevelopmentProcess): number {
  const name = fileNameForArtifact(process, "concept.md");
  if (leavesFolder(name)) return 0; // SECURITY: "..\" leaves the folder on Windows, too (CWE-22).
  try {
    return recordedConceptPromptCount(readText(join(projectDir, name)));
  } catch {
    return 0;
  }
}

/** The settings key that turns the background steward off (default on). */
export const STEWARD_SETTING = "development.steward" as const;
/** How often the background loop looks for due projects; each project still waits 120 s between passes. */
export const STEWARD_TICK_MS = 60_000;

/** A steward call that could not produce a proposal; the reason is recorded on the process. */
export class StewardUnavailable extends Error {}

/** One usage row, in @kairos/analytics UsageEventInput's shape (kairosd adds nothing). */
export interface StewardUsageEvent {
  id: string;
  ts: number;
  source: "development";
  component: "steward_prompt" | "provider_usage";
  provider: string;
  model: string | null;
  run_id: string;
  scope: string | null;
  characters: number;
  actual_input_tokens?: number | null;
  actual_output_tokens?: number | null;
  cached_input_tokens?: number | null;
}

export type StewardCall = (message: string) => Promise<DevelopmentStewardReply>;

export interface StewardCallOptions {
  support: string;
  env: Record<string, string | undefined>;
  newId: () => string;
  now?: () => number;
  run?: ModelRun;
  resolve?: (provider: string) => string | null;
  recordUsage?: (event: StewardUsageEvent) => void;
  /** Providers that refused lately, shared with the other core agents. */
  cooldowns?: ProviderCooldowns;
}

const count = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);

/** The steward's model: the placement model, unless placement is off (focus_queue_placement.py `develop`). */
export function stewardModel(support: string): ModelSettings | null {
  const settings = readCoreSettings(support);
  return settings["placement.enabled"] ? placementModel(settings) : null;
}

/** Whether Settings lets the background steward run (default on). */
export function stewardEnabled(support: string): boolean {
  return readCoreSettings(support)[STEWARD_SETTING];
}

/** `develop`: the app's prompt in, the model's lossy-decoded proposal out. Throws StewardUnavailable. */
export function createStewardCall(options: StewardCallOptions): StewardCall {
  const now = options.now ?? Date.now;
  const cooldowns = options.cooldowns ?? new ProviderCooldowns(now);
  return async (raw) => {
    const primary = stewardModel(options.support);
    if (primary === null) throw new StewardUnavailable("development: the placement model is off or has no provider");
    const message = raw.trim();
    if (message === "") throw new StewardUnavailable("development: the steward prompt is empty");
    if (message.length > DEVELOPMENT_MESSAGE_LIMIT) throw new StewardUnavailable(`development: the steward prompt exceeds ${DEVELOPMENT_MESSAGE_LIMIT} characters`);
    const runId = options.newId();
    // The model being asked: the placement model, then each fallback.
    let settings = primary;
    const usage = (event: Omit<StewardUsageEvent, "id" | "ts" | "source" | "provider" | "model" | "run_id">) =>
      options.recordUsage?.({ id: options.newId(), ts: now(), source: "development", provider: settings.provider, model: settings.model, run_id: runId, ...event });
    const run = options.run ?? runModel;
    let stdout = "";
    try {
      const { answer } = await callWithFallback({ settings, message, schema: DEVELOPMENT_SCHEMA, systemPrompt: DEVELOPMENT_SYSTEM_PROMPT }, (request) => {
        settings = request.settings;
        stdout = "";
        usage({ component: "steward_prompt", scope: null, characters: message.length + DEVELOPMENT_SYSTEM_PROMPT.length });
        return callModel(request, {
          env: options.env,
          recordCopilotUsage: (rows) => {
            for (const row of rows) options.recordUsage?.({ id: options.newId(), ts: now(), source: "development", component: "provider_usage",
              provider: "copilot", model: row.model, run_id: runId, scope: "provider", characters: 0, ...row.counts });
          },
          timeoutMs: Math.max(MODEL_TIMEOUT_MS, DEVELOPMENT_MINIMUM_TIMEOUT_MS),
          ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
          run: async (argv, stdin, runOptions) => (stdout = await run(argv, stdin, runOptions)),
        });
      }, { order: readCoreSettings(options.support)["models.provider_order"], cooldowns, now });
      return { ...decodeStewardReply(answer), model: `${settings.provider}/${settings.model}` };
    } catch (error) {
      if (error instanceof ModelCallError) throw new StewardUnavailable(`development: model unavailable (${error.message})`);
      throw error;
    } finally {
      if (settings.provider === "claude" && stdout !== "") {
        try {
          const reported = (JSON.parse(stdout) as { usage?: Record<string, unknown> }).usage;
          if (reported && Object.keys(reported).length > 0) {
            usage({ component: "provider_usage", scope: "provider", characters: 0,
              actual_input_tokens: count(reported["input_tokens"]), actual_output_tokens: count(reported["output_tokens"]),
              cached_input_tokens: (count(reported["cache_read_input_tokens"]) ?? 0) + (count(reported["cache_creation_input_tokens"]) ?? 0) });
          }
        } catch { /* not a JSON envelope: no provider counts */ }
      }
    }
  };
}

/** The process store as lane 1 defines it (services/kairosd/src/development/store.ts). */
export interface ProcessStore {
  projectDir(projectId: string): string;
  load(projectId: string): Promise<DevelopmentProcess | null>;
  mutate(projectId: string, body: (p: DevelopmentProcess) => void | Promise<void>): Promise<DevelopmentProcess>;
}

/** Thrown when a project has no enabled process (Focus Queue: "<name> has no enabled development process."). */
export class NoEnabledProcess extends Error {}

export interface StewardPassInput {
  projectId: string;
  projectName: string;
  store: ProcessStore;
  tickets: readonly DevelopmentTicket[];
  call: StewardCall;
  now?: () => number;
}

/**
 * One complete pass: read the files, build the prompt, ask the model, then validate and apply
 * under the store lock. The signature is recorded after applying, so a task the model skipped does
 * not re-trigger a pass until something else changes. A failure keeps the old signature.
 */
export async function runStewardPass(input: StewardPassInput): Promise<DevelopmentProcess> {
  const { store, projectId, tickets } = input;
  const now = input.now ?? Date.now;
  const process = await store.load(projectId);
  if (process === null || !process.enabled) throw new NoEnabledProcess(`${input.projectName} has no enabled development process.`);
  const files = projectFiles(store.projectDir(projectId));
  const before = stewardSignature(process, tickets, files);
  let outcome: { reply: DevelopmentStewardReply } | { error: string };
  try {
    outcome = { reply: await input.call(stewardMessage(input.projectName, process, tickets, files)) };
  } catch (error) {
    if (!(error instanceof StewardUnavailable)) throw error;
    outcome = { error: error.message.slice(0, 200) };
  }
  return store.mutate(projectId, (current) => {
    const ranAt = new Date(now()).toISOString();
    const concept = conceptPromptCount(store.projectDir(projectId), current);
    if ("reply" in outcome) {
      const summary = applyStewardReply(outcome.reply, current, tickets, ranAt, concept);
      current.steward = { signature: stewardSignature(current, tickets, files), ranAt, summary,
        ...(outcome.reply.model === null ? {} : { model: outcome.reply.model }) };
    } else {
      // Deterministic, so it applies even when the model is unavailable.
      applyConceptEvidence(current, concept, ranAt);
      const previous = current.steward;
      current.steward = { signature: before, ranAt, error: outcome.error,
        ...(previous?.model === undefined ? {} : { model: previous.model }),
        ...(previous?.summary === undefined ? {} : { summary: previous.summary }) };
    }
  });
}

export interface StewardSchedulerOptions {
  store: ProcessStore;
  projectIds: () => Promise<string[]>;
  projectName: (projectId: string) => Promise<string>;
  tickets: (projectId: string) => Promise<DevelopmentTicket[]>;
  call: StewardCall;
  /** Settings: the steward switch; checked before every background tick. */
  enabled: () => boolean;
  now?: () => number;
  tickMs?: number;
  trace?: (event: string, fields: object) => void;
}

export interface StewardScheduler {
  /** Starts the background loop (unref'd timer). */
  start(): void;
  stop(): void;
  /** One background tick: every enabled project whose signature is due gets a pass. Returns the projects run. */
  tick(): Promise<string[]>;
  /** An on-demand pass (development.sync), whatever the signature; at most one per project at a time. */
  sync(projectId: string): Promise<DevelopmentProcess>;
  running(projectId: string): boolean;
}

export function createStewardScheduler(options: StewardSchedulerOptions): StewardScheduler {
  const now = options.now ?? Date.now;
  const trace = options.trace ?? (() => {});
  const running = new Map<string, Promise<DevelopmentProcess>>();
  let timer: NodeJS.Timeout | null = null;
  let ticking: Promise<string[]> | null = null;

  async function pass(projectId: string, tickets?: DevelopmentTicket[]): Promise<DevelopmentProcess> {
    const active = running.get(projectId);
    if (active !== undefined) return active;
    const work = (async () => {
      const started = now();
      const [projectName, list] = await Promise.all([options.projectName(projectId), tickets ?? options.tickets(projectId)]);
      const process = await runStewardPass({ projectId, projectName, store: options.store, tickets: list, call: options.call, now });
      trace("development.steward", { project_id: projectId, ms: now() - started, error: process.steward?.error ?? null, summary: process.steward?.summary ?? null });
      return process;
    })();
    running.set(projectId, work);
    try {
      return await work;
    } finally {
      running.delete(projectId);
    }
  }

  async function tickOnce(): Promise<string[]> {
    if (!options.enabled()) return [];
    const ran: string[] = [];
    for (const projectId of await options.projectIds()) {
      try {
        const process = await options.store.load(projectId);
        if (process === null || !process.enabled || running.has(projectId)) continue;
        // The concept record needs no model: its evidence applies on every tick.
        if (process.currentPhase === "planning" && conceptPromptCount(options.store.projectDir(projectId), process) > 0 && process.steps["concept"]?.status !== "done"
          && process.steps["concept"]?.status !== "accepted") {
          await options.store.mutate(projectId, (p) => {
            applyConceptEvidence(p, conceptPromptCount(options.store.projectDir(projectId), p), new Date(now()).toISOString());
          });
        }
        const tickets = await options.tickets(projectId);
        const signature = stewardSignature(process, tickets, projectFiles(options.store.projectDir(projectId)));
        if (!stewardIsDue(process, signature, now())) continue;
        await pass(projectId, tickets);
        ran.push(projectId);
      } catch (error) {
        trace("development.steward_failed", { project_id: projectId, error: (error as Error).message });
      }
    }
    return ran;
  }

  return {
    start() {
      if (timer !== null) return;
      timer = setInterval(() => { void this.tick(); }, options.tickMs ?? STEWARD_TICK_MS);
      timer.unref();
    },
    stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
    tick() {
      // Ticks never overlap: a slow model call delays the next look instead of stacking.
      ticking ??= tickOnce().finally(() => { ticking = null; });
      return ticking;
    },
    sync: (projectId) => pass(projectId),
    running: (projectId) => running.has(projectId),
  };
}
