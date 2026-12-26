// KAI-152: the task matcher. A launch that names no task (no resumed session, --task, or task key
// in its prompt) would create one; first, with a strategy chosen in Settings (`placement.strategy`),
// kairosd asks a small model whether the prompt belongs to one of the project's open
// tasks. The strategy's prompt and rule come from `<support>/user/task-matching/<id>.md` (the All
// project's folder, so Review opens and saves it), else the built-in default.
//
// The model is the first in Settings › Provider order that answers (core-agents/fallback.ts). Codex
// never joins on its own: at 0.6 it put 11 of 42 new launches in an unrelated task (2026-12-16), so
// what it is sure of is only offered to the user.
//
// The keyword ranking shortlists at most 10 tasks; the strategy's samples run in parallel (each
// with its own task order for relation strategies); `decideMatch` applies the rule at the Settings
// slider's confidence. A pick under it is returned with `join` false, which New Task offers the user.
// Every decision is appended to `<support>/placement-matches.jsonl` (0600) without the prompt text, so accuracy can
// be measured later against what the user did with the task. Any failure means no match: the launch
// creates its task as before, and is never refused because matching failed.
import { constants } from "node:fs";
import { appendFile, lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { openNoFollow } from "@kairos/context";
import { stepById, type DevelopmentProcess } from "@kairos/domain/development";
import type { MatchScope } from "@kairos/domain";
import {
  answerVotes, decideMatch, defaultStrategyFile, isStrategyId, legacyStrategyFile, matchMessage, matchSchema, MATCH_STRATEGIES, MATCH_SYSTEM_PROMPT,
  parseStrategyFile, shortlistCandidates, shuffled, strategyById, strategyFilePath, TASK_MATCHING_DIR,
  type MatchCandidate, type MatchStrategy, type MatchVote, type StrategyId,
} from "@kairos/domain/task-matching";
import { callWithFallback, ProviderCooldowns } from "../core-agents/fallback.js";
import { callModel, MODEL_TIMEOUT_MS, type ModelRequest } from "../core-agents/model-call.js";
import { matchingModel, readCoreSettings } from "../core-agents/settings.js";

export const MATCH_LEDGER = "placement-matches.jsonl";
/** The All project's folder (files-api: `isAppProject` resolves to `<support>/user`). */
const USER_FOLDER = "user";
const FILE_LIMIT = 64 * 1024;
/** How sure Codex must be before its pick is offered. */
const CODEX_ASK_CONFIDENCE = 0.85;

export interface TaskMatcherOptions {
  support: string;
  env: Record<string, string | undefined>;
  /** Test seam: one model call. Default: callModel through the installed CLI. */
  call?: (request: ModelRequest) => Promise<Record<string, unknown>>;
  /** Providers that refused lately, shared with the other core agents. */
  cooldowns?: ProviderCooldowns;
  /** The project's development process, for strategies that use modules. */
  development?: { load(projectId: string): Promise<DevelopmentProcess | null> };
  trace?: (event: string, fields: object) => void;
  now?: () => number;
  random?: () => number;
}

export interface TaskMatch {
  task_id: string;
  task_key: string;
  title: string;
  confidence: number;
  /** True: the launch joins this task. False: only likely, so the user is asked or a task is created. */
  join: boolean;
}

export interface TaskMatcher {
  /** The open task this prompt belongs or may belong to, or null. Never throws. */
  match(placementId: string, prompt: string, scope: MatchScope): Promise<TaskMatch | null>;
  /** Writes each strategy's default file when it is missing or still an older default, so Review can open and edit it. */
  seed(): Promise<void>;
}

/** The strategy file's text, or null when missing; a symlink or an oversized file is refused. */
async function readStrategyFile(support: string, id: StrategyId): Promise<string | null> {
  const path = join(support, USER_FOLDER, strategyFilePath(id));
  let handle;
  try {
    handle = await openNoFollow(path, constants.O_RDONLY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > FILE_LIMIT) throw new Error(`${strategyFilePath(id)} is not a text file of at most 64 KiB`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export async function seedStrategyFiles(support: string): Promise<string[]> {
  const user = join(support, USER_FOLDER);
  await mkdir(user, { recursive: true, mode: 0o700 });
  const dir = join(user, TASK_MATCHING_DIR);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const parent of [user, dir]) if ((await lstat(parent)).isSymbolicLink()) throw new Error(`${parent} is a symlink`);
  const written: string[] = [];
  for (const strategy of MATCH_STRATEGIES) {
    const text = defaultStrategyFile(strategy);
    if (text === null) continue;
    try {
      const handle = await openNoFollow(join(user, strategyFilePath(strategy.id)), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
      try { await handle.writeFile(text, "utf8"); } finally { await handle.close(); }
      written.push(strategy.id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await readStrategyFile(support, strategy.id) !== legacyStrategyFile(strategy)) continue;
      const handle = await openNoFollow(join(user, strategyFilePath(strategy.id)), constants.O_WRONLY | constants.O_TRUNC);
      try { await handle.writeFile(text, "utf8"); } finally { await handle.close(); }
      written.push(strategy.id);
    }
  }
  return written;
}

/** Candidates with their development step and module, and the project's modules, when the strategy uses them. */
async function withDevelopment(strategy: MatchStrategy, scope: MatchScope, options: TaskMatcherOptions): Promise<{ candidates: MatchCandidate[]; modules: { id: string; name: string }[] }> {
  const candidates: MatchCandidate[] = scope.tasks.map((t) => ({ key: t.key, task_id: t.task_id, status: t.status, title: t.title, summary: t.summary, updated_at: t.updated_at }));
  if (!strategy.developmentContext || options.development === undefined) return { candidates, modules: [] };
  let process: DevelopmentProcess | null = null;
  try {
    process = await options.development.load(scope.project_id);
  } catch (error) {
    options.trace?.("placement.match_development_unreadable", { message: String((error as Error).message).slice(0, 200) });
  }
  if (process === null || !process.enabled) return { candidates, modules: [] };
  const modules = process.modules.map((m) => ({ id: m.id, name: m.name }));
  for (const c of candidates) {
    const link = process.links[c.key];
    if (link === undefined) continue;
    c.step = link.step === null ? null : (stepById(link.step, link.phase)?.title ?? link.step);
    const module = link.moduleID === undefined ? undefined : modules.find((m) => m.id === link.moduleID);
    c.module = module === undefined ? (link.moduleID ?? null) : `${module.id} ${module.name}`;
  }
  return { candidates, modules };
}

export function createTaskMatcher(options: TaskMatcherOptions): TaskMatcher {
  const now = options.now ?? Date.now;
  const cooldowns = options.cooldowns ?? new ProviderCooldowns(now);
  const call = options.call ?? ((request: ModelRequest) => callModel(request, { env: options.env }));

  async function ledger(entry: object): Promise<void> {
    try {
      await appendFile(join(options.support, MATCH_LEDGER), `${JSON.stringify(entry)}\n`, { mode: 0o600, flag: "a" });
    } catch (error) {
      options.trace?.("placement.match_ledger_failed", { message: String((error as Error).message).slice(0, 200) });
    }
  }

  return {
    async seed() {
      try {
        const written = await seedStrategyFiles(options.support);
        if (written.length > 0) options.trace?.("placement.match_seeded", { strategies: written });
      } catch (error) {
        options.trace?.("placement.match_seed_failed", { message: String((error as Error).message).slice(0, 200) });
      }
    },
    async match(placementId, prompt, scope) {
      const started = now();
      const settings = readCoreSettings(options.support);
      const id = isStrategyId(settings["placement.strategy"]) ? settings["placement.strategy"] : "off";
      const strategy = strategyById(id);
      if (strategy.kind === null || scope.tasks.length === 0 || prompt.trim() === "") return null;
      const kind = strategy.kind;
      const record: Record<string, unknown> = { at: new Date(started).toISOString(), placement_id: placementId, strategy: id, project_id: scope.project_id, open_tasks: scope.tasks.length };
      try {
        let text: string | null = null;
        try {
          text = await readStrategyFile(options.support, id);
        } catch (error) {
          record["file_error"] = String((error as Error).message).slice(0, 200);
        }
        if (text === null) text = defaultStrategyFile(strategy)!;
        const parsed = parseStrategyFile(strategy, text);
        if (parsed.problems.length > 0) record["file_problems"] = parsed.problems;
        const rule = { ...parsed.rule, minConfidence: settings["placement.match_confidence"] };
        record["rule"] = rule;
        record["edited"] = text !== defaultStrategyFile(strategy);
        const { candidates, modules } = await withDevelopment(strategy, scope, options);
        const shortlist = shortlistCandidates(prompt, candidates);
        const order = shortlist.map((c) => c.key);
        record["shortlist"] = order;
        if (modules.length > 0) record["modules"] = modules.length;
        const keys = new Set(order);
        const schema = matchSchema(kind);
        const runs = await Promise.allSettled(Array.from({ length: rule.samples }, async (_, i) => {
          const listed = kind === "relations" && i > 0 ? shuffled(shortlist, options.random) : shortlist;
          const request = { settings: matchingModel(settings), schema, systemPrompt: MATCH_SYSTEM_PROMPT, message: matchMessage(parsed.instructions, { projectName: scope.project_name, modules }, listed, prompt) };
          // The launch waits on this, so every provider tried shares one call's time limit.
          return callWithFallback(request, call, { order: settings["models.provider_order"], cooldowns, trace: options.trace, budgetMs: MODEL_TIMEOUT_MS, now });
        }));
        const answers: MatchVote[][] = [];
        record["answers"] = runs.map((run) => {
          if (run.status === "rejected") return { error: String((run.reason as Error)?.message ?? run.reason).slice(0, 200) };
          const votes = answerVotes(kind, run.value.answer, keys);
          answers.push(votes);
          return { model: `${run.value.model.provider}/${run.value.model.model}`, votes };
        });
        const codex = runs.some((run) => run.status === "fulfilled" && run.value.model.provider === "codex");
        const decision = decideMatch(codex ? { ...rule, minConfidence: Math.max(rule.minConfidence, CODEX_ASK_CONFIDENCE) } : rule, answers, order);
        const join = decision.key !== null && !codex;
        const key = codex ? decision.key : decision.key ?? decision.suggestion?.key ?? null;
        const task = key === null ? undefined : scope.tasks.find((t) => t.key === key);
        record["tallies"] = decision.tallies;
        record["chosen"] = join ? key : null;
        record["suggested"] = join ? null : key;
        record["ms"] = now() - started;
        options.trace?.("placement.matched", { strategy: id, candidates: order.length, samples: rule.samples, failed: runs.filter((r) => r.status === "rejected").length, joined: join, suggested: !join && key !== null, ms: record["ms"] });
        await ledger(record);
        return task === undefined ? null : { task_id: task.task_id, task_key: task.key, title: task.title, confidence: decision.tallies.find((t) => t.key === task.key)!.confidence, join };
      } catch (error) {
        record["error"] = String((error as Error).message).slice(0, 200);
        record["ms"] = now() - started;
        options.trace?.("placement.match_failed", { strategy: id, message: record["error"] });
        await ledger(record);
        return null;
      }
    },
  };
}
