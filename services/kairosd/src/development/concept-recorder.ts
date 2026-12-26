// KAI-110 lane 1, Kairos departure (the maintainer, 2026-12-02): concept.md records the user's brainstorm
// and initial prompts verbatim, extracted and never processed. For an enabled process this appends
// each task's first prompt and every prompt of the concept-linked tasks (selectConceptPrompts) to
// the project's concept document (appendConceptPrompts), writing only when something was added:
// atomic, 0600, never through a symlink. Sources: stored user prompts (user_prompts) and the
// launch prompts prompt.record saw with no agent session (passed in as `extra`). Gated by
// `capture.store_user_prompts`, the setting that gates every other copy of prompt text.
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  CONCEPT_FILE_NAME,
  appendConceptPrompts,
  fileNameForArtifact,
  currentTaskKey,
  selectConceptPrompts,
  type ConceptPrompt,
} from "@kairos/domain/development";
import { DEVELOPMENT_CONCEPT_PROMPTS_QUERY, DEVELOPMENT_PROJECT_QUERY, type ConceptPromptRow, type ProjectRow } from "./storage.js";
import { checkNotLink, readText, writeOwnerOnly, type DevelopmentStore } from "./store.js";

export interface ConceptRecorderOptions {
  store: Pick<DevelopmentStore, "load" | "projectDir"> & Partial<Pick<DevelopmentStore, "keyAliases">>;
  storage: { query<T = unknown>(name: string, params?: unknown): Promise<T> };
  support: string;
  /** `capture.store_user_prompts`, read per run (missing means on, malformed means off). */
  storePrompts: () => boolean;
  trace?: (event: string, fields: object) => void;
}

/**
 * A prompt seen directly, with no user_prompts row. Only a task's launch prompt (prompt.record for
 * a task it created) can be that task's first prompt; any other live prompt counts only for a
 * concept-linked task, since the recorder has no history to tell whether it came first.
 */
export type LiveConceptPrompt = ConceptPrompt & { launch: boolean };

export interface ConceptRecorder {
  /** Appends the project's unrecorded concept prompts; resolves with how many were added. */
  record(projectId: string, extra?: readonly LiveConceptPrompt[]): Promise<number>;
  /** Fire and forget: failures are traced, never thrown. */
  schedule(projectId: string, extra?: readonly LiveConceptPrompt[]): void;
  /** Resolves when every run started so far has finished (tests and shutdown). */
  settled(): Promise<void>;
}

/** The prompt a caller saw directly (prompt.record without an agent session), as a ConceptPrompt. */
export function livePrompt(input: { taskKey: string; text: string; receivedAt: number; truncated: boolean; source: string; launch: boolean }): LiveConceptPrompt {
  return {
    launch: input.launch,
    sha256: createHash("sha256").update(input.text, "utf8").digest("hex"),
    text: input.text,
    receivedAt: new Date(input.receivedAt).toISOString(),
    taskKey: input.taskKey,
    source: input.source,
    ...(input.truncated ? { truncated: true } : {}),
  };
}

const fromRow = (row: ConceptPromptRow): ConceptPrompt => ({
  sha256: row.sha256,
  text: row.text,
  receivedAt: new Date(row.received_at).toISOString(),
  taskKey: row.task_key,
  source: row.provider,
  ...(row.truncated === 1 ? { truncated: true } : {}),
});

export function createConceptRecorder(options: ConceptRecorderOptions): ConceptRecorder {
  const trace = options.trace ?? (() => {});
  const chains = new Map<string, Promise<unknown>>();
  const inflight = new Set<Promise<unknown>>();

  async function run(projectId: string, extra: readonly LiveConceptPrompt[]): Promise<number> {
    if (!options.storePrompts()) return 0;
    const process = await options.store.load(projectId);
    if (process === null || !process.enabled) return 0;
    const conceptKeys = Object.entries(process.links).filter(([, l]) => l.step === "concept").map(([key]) => key);
    const project = await options.storage.query<ProjectRow>(DEVELOPMENT_PROJECT_QUERY, { project_id: projectId, machine_id: null });
    if (project.project === null) return 0;
    const rows = await options.storage.query<ConceptPromptRow[]>(DEVELOPMENT_CONCEPT_PROMPTS_QUERY, { project_id: projectId, concept_keys: conceptKeys });
    const concept = new Set(conceptKeys.map((k) => k.toUpperCase()));
    // KAI-156 lane F: the process is on current keys; a live prompt may still carry a former key.
    const aliases = options.store.keyAliases === undefined ? new Map<string, string>() : await options.store.keyAliases(projectId);
    const live = extra
      .map((p) => (p.taskKey === undefined || !aliases.has(p.taskKey.toUpperCase()) ? p : { ...p, taskKey: currentTaskKey(aliases, p.taskKey) }))
      .filter((p) => p.launch || (p.taskKey !== undefined && concept.has(p.taskKey.toUpperCase()))).map(({ launch: _launch, ...prompt }) => prompt);
    const selected = selectConceptPrompts([...rows.map(fromRow), ...live], conceptKeys);
    if (selected.length === 0) return 0;
    const name = fileNameForArtifact(process, CONCEPT_FILE_NAME);
    // artifactNames is owner-written; the record never leaves the project folder.
    if (name.includes("/") || name.includes("\\") || name.startsWith(".")) {
      trace("development.concept_refused", { project_id: projectId, reason: "artifact name is not a plain file name" });
      return 0;
    }
    const dir = options.store.projectDir(projectId);
    await checkNotLink(join(options.support, "projects"));
    if (!(await checkNotLink(dir))) return 0;
    const file = join(dir, name);
    const existing = await readText(file);
    const { markdown, added } = appendConceptPrompts(existing, selected, project.project.name);
    if (added === 0) return 0;
    await checkNotLink(file);
    await writeOwnerOnly(file, markdown, existing);
    trace("development.concept_recorded", { project_id: projectId, added });
    return added;
  }

  function record(projectId: string, extra: readonly LiveConceptPrompt[] = []): Promise<number> {
    const previous = chains.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => run(projectId, extra));
    chains.set(projectId, next);
    const tracked: Promise<unknown> = next.then(() => undefined, () => undefined).finally(() => {
      inflight.delete(tracked);
      if (chains.get(projectId) === next) chains.delete(projectId);
    });
    inflight.add(tracked);
    return next;
  }

  return {
    record,
    schedule(projectId, extra) {
      record(projectId, extra).catch((error: unknown) => {
        trace("development.concept_failed", { project_id: projectId, message: (error as Error).message });
      });
    },
    async settled() {
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    },
  };
}
