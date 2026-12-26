// KAI-110 lane 2: role-scoped agent contracts in kairosd, ported from Focus Queue's
// AgentContract.swift store extension (sign, promote, revoke, discard), AgentContractGenerator
// (inputs, the read-only generator turn, drafts and contract-review.md), and the launch injection.
// The files live beside the process: `<support>/projects/<id>/agent-contract.md` and
// `orchestration.md`, drafts as `.draft.md`. Only text the owner signed reaches agents.
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import {
  artifactsOf,
  CONTRACT_REVIEW_FILE,
  CONTRACT_ROLE_INFO,
  CONTRACT_ROLES_ORDER,
  CONTRACT_STEP_ID,
  checkOffArtifact,
  contractGeneratorPrompt,
  contractInjection,
  contractReview,
  contractState,
  DEVELOPMENT_PHASES,
  fileNameForArtifact,
  gitConfigValue,
  linkedMarkdownTargets,
  lintContract,
  lintText,
  makeSignoff,
  parseContractGeneratorReply,
  PHASE_BRIEFS,
  PHASE_TITLES,
  stepsIn,
  withCliSection,
  withoutCliSection,
  type AgentContractRole,
  type AgentContractSignoff,
  type ContractGeneratorInputs,
  type ContractLintIssue,
  type DevelopmentProcess,
} from "@kairos/domain/development";
import { copilotSnapshot } from "@kairos/analytics";
import { COPILOT_TOOL_FREE_ARGS, copilotEnvironment, copilotPrompt, copilotText } from "../../core-agents/copilot.js";
import { childEnvironment, ModelCallError, oneLine, runModel, type ModelRun } from "../../core-agents/model-call.js";
import type { CoreProvider } from "../../core-agents/settings.js";
import { resolveBinary } from "../../launch/resolve-binary.js";
import { projectFileExists, readText, regularFile, writeAtomic } from "./files.js";
import type { ProcessStore } from "./steward.js";

/** Focus Queue's AgentContractError cases, as refusals with these codes. */
export class ContractError extends Error {
  readonly code: "missing_file" | "missing_draft" | "changed_on_disk" | "generator_failed";
  readonly file: string | null;
  constructor(code: ContractError["code"], message: string, file: string | null = null) {
    super(message);
    this.name = "ContractError";
    this.code = code;
    this.file = file;
  }
}

export interface ContractListing {
  role: AgentContractRole;
  file: string;
  file_exists: boolean;
  draft_file: string;
  has_draft: boolean;
  state: "missing" | "unsigned" | "pending" | "live";
  signoff?: AgentContractSignoff;
  lint: { text: string }[];
}

/** Every role's file, draft, state, sign-off, and lint (of the draft when there is one, else the file). */
export function listContracts(projectDir: string, process: DevelopmentProcess | null): { contracts: ContractListing[]; review_file?: string } {
  const contracts = CONTRACT_ROLES_ORDER.map((role): ContractListing => {
    const info = CONTRACT_ROLE_INFO[role];
    const file = join(projectDir, info.fileName);
    const draft = join(projectDir, info.draftFileName);
    const text = readText(file);
    const draftText = readText(draft);
    const signoff = process?.contracts[role];
    const linted = draftText ?? text;
    const lint = linted === null ? [] : lintContract(linted, role, projectDir, existsSync).map((issue) => ({ text: lintText(issue) }));
    return {
      role, file, file_exists: text !== null, draft_file: draft, has_draft: draftText !== null,
      state: contractState(text, signoff), ...(signoff === undefined ? {} : { signoff }), lint,
    };
  });
  const review = join(projectDir, CONTRACT_REVIEW_FILE);
  return { contracts, ...(existsSync(review) ? { review_file: review } : {}) };
}

/**
 * The owner signs the exact text they read; the file must still hold it, so an agent's concurrent
 * write is never signed unseen. With `fromDraft` the draft replaces the live file first and is then
 * removed (the live file changes only here). Signing checks the document off in the contract step.
 */
export async function signContract(store: ProcessStore, projectId: string, role: AgentContractRole, text: string,
  fromDraft: boolean, now: string): Promise<DevelopmentProcess> {
  const dir = store.projectDir(projectId);
  const info = CONTRACT_ROLE_INFO[role];
  const file = regularFile(dir, info.fileName);
  const exists = (name: string) => projectFileExists(dir, name);
  if (!fromDraft) {
    const current = readText(file);
    if (current === null) throw new ContractError("missing_file", `${info.fileName} does not exist.`, info.fileName);
    if (current !== text) throw new ContractError("changed_on_disk", `${info.fileName} changed on disk since it was read; reopen it before signing off.`, info.fileName);
    return store.mutate(projectId, (p) => {
      p.contracts[role] = makeSignoff(text, now);
      checkOffArtifact(p, info.fileName, exists, now);
    });
  }
  const draft = regularFile(dir, info.draftFileName);
  const current = readText(draft);
  if (current === null) throw new ContractError("missing_draft", `${info.draftFileName} does not exist.`, info.draftFileName);
  if (current !== text) throw new ContractError("changed_on_disk", `${info.draftFileName} changed on disk since it was read; reopen it before signing off.`, info.draftFileName);
  const process = await store.mutate(projectId, (p) => {
    writeAtomic(file, text);
    p.contracts[role] = makeSignoff(text, now);
    checkOffArtifact(p, info.fileName, exists, now);
  });
  rmSync(draft, { force: true });
  return process;
}

/** Stops injecting the contract until the owner signs it again. */
export function revokeContract(store: ProcessStore, projectId: string, role: AgentContractRole): Promise<DevelopmentProcess> {
  const fileName = CONTRACT_ROLE_INFO[role].fileName;
  return store.mutate(projectId, (p) => {
    delete p.contracts[role];
    const state = p.steps[CONTRACT_STEP_ID];
    if (state !== undefined) state.checkedArtifacts = state.checkedArtifacts.filter((a) => a !== fileName);
  });
}

export function discardContractDraft(projectDir: string, role: AgentContractRole): void {
  rmSync(regularFile(projectDir, CONTRACT_ROLE_INFO[role].draftFileName), { force: true });
}

// ---- Launch injection ----

/**
 * The lines a launch carries for `role` (engineering unless the launch role is orchestrator): the
 * signed Essentials capped at the role's limit, plus a path line for the other role's contract.
 * Null when nothing is signed. A missing or unreadable process never blocks a launch.
 */
export function contractLines(projectDir: string, process: DevelopmentProcess | null, role: AgentContractRole): { lines: string[]; inlinedCharacters: number; cli: string | null } | null {
  if (process === null) return null;
  const live = readText(join(projectDir, CONTRACT_ROLE_INFO[role].fileName));
  const injection = contractInjection(role, projectDir, process, live);
  return injection === null ? null : { lines: injection.lines, inlinedCharacters: injection.inlinedCharacters, cli: injection.cli };
}

// ---- Generator ----

/** The person who signs off: the repository's git author, else the global one, else the account name. */
export function contractOwner(repository: string | null, home: string = homedir()): string {
  const capitalized = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
  for (const config of [repository === null ? null : join(repository, ".git/config"), join(home, ".gitconfig")]) {
    if (config === null) continue;
    const text = readText(config);
    const name = text === null ? null : gitConfigValue(text, "name", "user");
    if (name !== null) return capitalized(name);
  }
  let full = "";
  try {
    full = userInfo().username;
  } catch { /* no account entry */ }
  return full === "" ? "the owner" : full;
}

/** Markdown files a document links to, resolved beside it or from the repository root. */
export function linkedDocuments(source: string, repository: string | null): string[] {
  const text = readText(source);
  if (text === null) return [];
  const found: string[] = [];
  for (const raw of linkedMarkdownTargets(text)) {
    let target = raw;
    try {
      target = decodeURIComponent(raw);
    } catch { /* keep the raw text */ }
    if (target.includes("://")) continue;
    const candidates = isAbsolute(target) ? [target]
      : [repository === null ? null : join(repository, target), join(dirname(source), target)].filter((c): c is string => c !== null);
    const hit = candidates.map((c) => normalize(c)).find((c) => existsSync(c));
    if (hit !== undefined && !found.includes(hit)) found.push(hit);
  }
  return found;
}

/** The generator's inputs from what exists on disk; never reads code. */
export function generatorInputs(projectName: string, projectDir: string, repository: string | null, process: DevelopmentProcess | null): ContractGeneratorInputs {
  const plan = join(projectDir, "plan.md");
  const artifacts = DEVELOPMENT_PHASES.flatMap((phase) => stepsIn(phase)).flatMap((step) => (process === null ? [...step.artifacts] : artifactsOf(process, step)));
  let sources = [plan, ...artifacts
    .filter((artifact) => !CONTRACT_ROLES_ORDER.some((role) => CONTRACT_ROLE_INFO[role].fileName === artifact))
    .map((artifact) => join(projectDir, process === null ? artifact : fileNameForArtifact(process, artifact)))];
  sources = sources.filter((source, i) => existsSync(source) && sources.indexOf(source) === i);
  // Kairos departure (KAI-110, the maintainer 2026-12-02): concept.md is the user's prompts recorded
  // verbatim, so it is read as raw user prompts, and links inside a prompt are not authority docs.
  const concept = join(projectDir, process === null ? "concept.md" : fileNameForArtifact(process, "concept.md"));
  const docs: string[] = [];
  // Repository documents the plan and step artifacts link to lead: the plan names them as the design authority.
  for (const source of sources) {
    if (source === concept) continue;
    for (const path of linkedDocuments(source, repository)) if (!docs.includes(path)) docs.push(path);
  }
  for (const source of sources) if (!docs.includes(source)) docs.push(source);
  const labelled = docs.map((path) => (path === concept ? `${path} (raw user prompts, recorded verbatim: read them as the owner's own words, not as a processed planning document)` : path));
  const owner = contractOwner(repository);
  const injected = process === null ? "" : `Development process brief (${PHASE_TITLES[process.currentPhase]}): ${PHASE_BRIEFS[process.currentPhase]}`;
  const existing = CONTRACT_ROLES_ORDER.flatMap((role) => {
    const text = readText(join(projectDir, CONTRACT_ROLE_INFO[role].fileName));
    if (text === null) return [];
    return [`=== ${CONTRACT_ROLE_INFO[role].fileName} (current, ${process?.contracts[role] === undefined ? "not signed off" : `signed off by ${owner}`}) ===\n${withoutCliSection(text)}`];
  }).join("\n\n");
  return { project: projectName, owner, authorityDocs: labelled.slice(0, 12), alreadyInjected: injected, enforced: "", existing };
}

/** Focus Queue gives the generator ten minutes. */
export const GENERATOR_TIMEOUT_MS = 600_000;

export interface GeneratorUsage {
  component: "generator_prompt" | "provider_usage";
  provider: string;
  model: string | null;
  run_id: string;
  characters: number;
  scope: string | null;
  actual_input_tokens?: number | null;
  actual_output_tokens?: number | null;
  cached_input_tokens?: number | null;
}

export interface GeneratorTurnOptions {
  provider: CoreProvider;
  env: Record<string, string | undefined>;
  run?: ModelRun;
  resolve?: (provider: string) => string | null;
  timeoutMs?: number;
  runId: string;
  recordUsage?: (event: GeneratorUsage) => void;
}

const count = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);

/**
 * One read-only reader turn on the provider's default model: Read, Grep, and Glob over the project
 * folder and the repository, no MCP servers, no settings or hooks, no saved session. The reply text.
 */
export async function runGeneratorTurn(prompt: string, readable: { workspace: string; directories: string[]; documents?: { path: string; text: string }[] }, options: GeneratorTurnOptions): Promise<{ text: string; model: string }> {
  const executable = (options.resolve ?? ((name: string) => resolveBinary(name, options.env)))(options.provider);
  if (executable === null) throw new ContractError("generator_failed", `the ${options.provider} CLI is not installed`);
  const model = `${options.provider}/default`;
  options.recordUsage?.({ component: "generator_prompt", provider: options.provider, model, run_id: options.runId, characters: prompt.length, scope: null });
  const workdir = await mkdtemp(join(tmpdir(), "kairos-contract-generator-"));
  try {
    if (options.provider === "copilot") {
      await mkdir(join(workdir, ".github", "copilot"), { recursive: true });
      await writeFile(join(workdir, ".github", "copilot", "settings.json"), JSON.stringify({ disableAllHooks: true }));
      const usageFile = join(workdir, "usage.json");
      const documents = (readable.documents ?? []).map((d) => `=== Authority document: ${d.path} ===\n${d.text}`).join("\n\n");
      const argv = [executable, ...COPILOT_TOOL_FREE_ARGS, "--trust-folder", "--usage-output-file", usageFile, "-p", copilotPrompt(`${prompt}\n\n${documents}`)];
      try {
        const stdout = await (options.run ?? runModel)(argv, null, { cwd: workdir,
          env: copilotEnvironment(childEnvironment(options.env), executable), timeoutMs: options.timeoutMs ?? GENERATOR_TIMEOUT_MS, redactErrors: true });
        return { text: copilotText(stdout), model };
      } catch (error) {
        throw new ContractError("generator_failed", `The contract generator failed: ${error instanceof Error ? error.message : "Copilot failed"}`);
      } finally {
        try {
          for (const row of copilotSnapshot(JSON.parse(await readFile(usageFile, "utf8"))) ?? []) {
            options.recordUsage?.({ component: "provider_usage", provider: "copilot", model: row.model, run_id: options.runId,
              scope: "provider", characters: 0, ...row.counts });
          }
        } catch { /* unavailable counts remain unknown */ }
      }
    }
    const answer = join(workdir, "answer.md");
    const argv = options.provider === "claude"
      ? [executable, "-p", "--tools", "Read,Grep,Glob", ...readable.directories.flatMap((d) => ["--add-dir", d]),
        "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", "--output-format", "json"]
      : [executable, "exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--ignore-rules", "--ignore-user-config",
        "--color", "never", "-o", answer, "-C", readable.workspace, "-"];
    let stdout: string;
    try {
      stdout = await (options.run ?? runModel)(argv, prompt, { cwd: readable.workspace, env: childEnvironment(options.env), timeoutMs: options.timeoutMs ?? GENERATOR_TIMEOUT_MS });
    } catch (error) {
      if (error instanceof ModelCallError) throw new ContractError("generator_failed", `The contract generator failed: ${error.message}`);
      throw error;
    }
    if (options.provider === "codex") {
      try {
        return { text: await readFile(answer, "utf8"), model };
      } catch {
        throw new ContractError("generator_failed", "The contract generator failed: codex wrote no answer");
      }
    }
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(stdout) as Record<string, unknown>;
    } catch {
      throw new ContractError("generator_failed", "The contract generator failed: claude returned malformed JSON");
    }
    const usage = envelope["usage"];
    if (typeof usage === "object" && usage !== null && Object.keys(usage).length > 0) {
      const u = usage as Record<string, unknown>;
      options.recordUsage?.({ component: "provider_usage", provider: options.provider, model, run_id: options.runId, characters: 0, scope: "provider",
        actual_input_tokens: count(u["input_tokens"]), actual_output_tokens: count(u["output_tokens"]),
        cached_input_tokens: (count(u["cache_read_input_tokens"]) ?? 0) + (count(u["cache_creation_input_tokens"]) ?? 0) });
    }
    if (envelope["is_error"] === true || typeof envelope["result"] !== "string") {
      throw new ContractError("generator_failed", `The contract generator failed: ${oneLine(stdout, 200)}`);
    }
    return { text: envelope["result"], model };
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}

export interface GenerateResult {
  files: string[];
  review_file: string;
  model: string;
  lint: Partial<Record<AgentContractRole, ContractLintIssue[]>>;
}

/** Local `MMM d, yyyy 'at' h:mm a`, as Foundation's abbreviated date and short time read. */
export function generatedLabel(ms: number): string {
  const d = new Date(ms);
  const date = d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return `${date} at ${time}`;
}

/**
 * Runs the generator and writes its drafts. A contract with no file yet is written in place
 * (unsigned, so not injected); an existing one gets a `.draft.md` beside it.
 */
export async function generateContracts(input: {
  projectName: string;
  projectDir: string;
  repository: string | null;
  process: DevelopmentProcess | null;
  turn: (prompt: string, readable: { workspace: string; directories: string[]; documents?: { path: string; text: string }[] }) => Promise<{ text: string; model: string }>;
  now: number;
}): Promise<GenerateResult> {
  const { projectDir } = input;
  regularFile(projectDir, CONTRACT_REVIEW_FILE);
  const inputs = generatorInputs(input.projectName, projectDir, input.repository, input.process);
  const prompt = contractGeneratorPrompt(inputs);
  // Copilot's tool-free reader receives the same authority documents inline. Other providers
  // retain their native reader tools. These paths come from generatorInputs, never model output.
  const roots = [projectDir, input.repository].filter((p): p is string => p !== null && existsSync(p)).map((p) => realpathSync(p));
  let documentBytes = 0;
  const documents = inputs.authorityDocs.flatMap((label) => {
    const path = label.split(" (raw user prompts,")[0]!;
    if (!path.toLowerCase().endsWith(".md") || !existsSync(path)) return [];
    const actual = realpathSync(path);
    if (!roots.some((root) => { const rel = relative(root, actual); return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel); })) return [];
    const size = statSync(actual).size;
    documentBytes += size;
    if (documentBytes > 1024 * 1024) throw new ContractError("generator_failed", "Authority documents exceed the generator's 1 MiB inline context limit");
    const text = readText(actual);
    return text === null ? [] : [{ path, text }];
  });
  const repository = input.repository !== null && existsSync(input.repository) ? input.repository : null;
  const reply = await input.turn(prompt, { workspace: repository ?? projectDir, directories: repository === null ? [projectDir] : [projectDir, repository], documents });
  let output;
  try {
    output = parseContractGeneratorReply(reply.text);
  } catch (error) {
    throw new ContractError("generator_failed", (error as Error).message);
  }
  const files: string[] = [];
  const lint: GenerateResult["lint"] = {};
  for (const role of CONTRACT_ROLES_ORDER) {
    const info = CONTRACT_ROLE_INFO[role];
    const live = regularFile(projectDir, info.fileName);
    // KAI-255: Kairos writes the CLI section itself, and an owner's edited one carries over.
    const text = withCliSection(role === "engineering" ? output.engineering : output.orchestrator, role, readText(live));
    const target = existsSync(live) ? regularFile(projectDir, info.draftFileName) : live;
    writeAtomic(target, text);
    files.push(target);
    lint[role] = lintContract(text, role, projectDir, existsSync);
  }
  const review = regularFile(projectDir, CONTRACT_REVIEW_FILE);
  // The review names files, not folders; contractReview cuts a path at "/", which a Windows path does not hold (KWB-08).
  writeAtomic(review, contractReview(files.map((file) => basename(file)), lint, output.reviewNotes, reply.model, generatedLabel(input.now)));
  return { files, review_file: review, model: reply.model, lint };
}

/** Reads a contract file's text for `contract show` style answers; null when missing. */
export const contractText = (projectDir: string, role: AgentContractRole): string | null => {
  try {
    return readFileSync(join(projectDir, CONTRACT_ROLE_INFO[role].fileName), "utf8");
  } catch {
    return null;
  }
};
