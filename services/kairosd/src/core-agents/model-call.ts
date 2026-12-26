// One structured, tool-free model call through the user's own subscription CLI (KAI-103),
// ported from Focus Queue's focus_queue_placement.py `model_command`, `run_model`, and
// `parse_reply`. Claude runs `claude -p` with no tools, no MCP servers, no settings (so no hooks:
// a core agent's call never reports itself as a user prompt), no saved session, and a JSON schema.
// Codex runs `codex exec` read-only and ephemeral with an output schema. Copilot excludes every
// tool source; native provider session persistence remains, sync is off.
import { copilotSnapshot, type CopilotModelUsage } from "@kairos/analytics";
import { copilotStructuredPrompt, oneLine } from "@kairos/domain/builtin-agent-instructions";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { resolveBinary } from "../launch/resolve-binary.js";
import { signalTree } from "../process-tree.js";
import { directCommand } from "../windows-command.js";
import { COPILOT_TOOL_FREE_ARGS, copilotEnvironment, copilotPrompt, copilotText } from "./copilot.js";
import type { ModelSettings } from "./settings.js";

/** Focus Queue's DEFAULT_TIMEOUT_SECONDS for both core agents. */
export const MODEL_TIMEOUT_MS = 30_000;
const OUTPUT_CAP = 1024 * 1024;

/** Identity variables a nested CLI must not inherit, or it could act as the parent agent (Focus Queue's SESSION_VARIABLES). */
export const SESSION_VARIABLES = [
  "CLAUDECODE", "CLAUDE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_PID", "CLAUDE_EFFORT", "CODEX_SESSION_ID",
  "CODEX_THREAD_ID", "COPILOT_SESSION_ID", "COPILOT_SESSION_CWD", "COPILOT_CUSTOM_INSTRUCTIONS_DIRS", "COPILOT_ALLOW_ALL", "COPILOT_ASSISTED_APPROVAL", "TMUX", "TMUX_PANE", "WEZTERM_PANE",
] as const;

export class ModelCallError extends Error {
  /** `retryable`: the provider ran but was slow or unreadable this once, so fallback.ts asks it again next time. */
  readonly retryable: boolean;
  constructor(message: string, retryable = false) { super(message); this.retryable = retryable; }
}

export interface ModelRequest {
  settings: ModelSettings;
  message: string;
  schema: object;
  systemPrompt: string;
  /** A shorter limit than the caller's timeout (fallback.ts, when a launch waits on the answer). */
  timeoutMs?: number;
}

export interface ModelRun {
  (argv: string[], stdin: string | null, options: { cwd: string; env: Record<string, string>; timeoutMs: number; redactErrors?: boolean }): Promise<string>;
}

/** The child environment: kairosd's, minus agent identity, every KAIROS_* variable, and FOCUS_QUEUE_*. */
export function childEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if ((SESSION_VARIABLES as readonly string[]).includes(key) || key.startsWith("KAIROS_") || key.startsWith("FOCUS_QUEUE_")) continue;
    out[key] = value;
  }
  // Nested provider CLIs can run hooks too; this marker lets a hook skip a core agent's own call.
  out["KAIROS_CORE_AGENT_CHILD"] = "1";
  return out;
}

/** argv and stdin for one call (Focus Queue's model_command, Claude and Codex). */
export function modelCommand(settings: ModelSettings, executable: string, workdir: string, message: string, schema: object, systemPrompt: string): { argv: string[]; stdin: string | null } {
  const { provider, model, effort } = settings;
  if (provider === "claude") {
    const argv = [executable, "-p", "--model", model];
    if (effort) argv.push("--effort", effort);
    argv.push("--tools", "", "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence",
      "--output-format", "json", "--json-schema", JSON.stringify(schema), "--system-prompt", systemPrompt);
    return { argv, stdin: message };
  }
  if (provider === "copilot") {
    const argv = [executable, ...COPILOT_TOOL_FREE_ARGS, "--trust-folder", "--usage-output-file", join(workdir, "usage.json"), "--model", model];
    if (effort) argv.push("--reasoning-effort", effort);
    argv.push("-p", copilotPrompt(copilotStructuredPrompt(systemPrompt, JSON.stringify(schema), message)));
    return { argv, stdin: null };
  }
  const argv = [executable, "exec", "-m", model];
  if (effort) argv.push("-c", `model_reasoning_effort=${effort}`);
  argv.push("--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--ignore-rules", "--ignore-user-config",
    "--color", "never", "--output-schema", join(workdir, "schema.json"), "-o", join(workdir, "answer.json"), "-C", workdir, "-");
  return { argv, stdin: `${systemPrompt}\n\n${message}` };
}

/** Runs one CLI call in its own process group, so a timeout ends every child. */
export const runModel: ModelRun = (argv, stdin, options) =>
  new Promise((resolve, reject) => {
    const [program, ...args] = directCommand(argv);
    const child = spawn(program!, args, { cwd: options.cwd, env: options.env, detached: true, windowsHide: true, stdio: [stdin === null ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      try { signalTree(child.pid!, "SIGKILL"); } catch { /* already gone */ }
      finish(new ModelCallError(`timed out after ${Math.round(options.timeoutMs / 1000)}s`, true));
    }, options.timeoutMs);
    child.stdout!.on("data", (d: Buffer) => { if (stdout.length < OUTPUT_CAP) stdout += d.toString("utf8"); });
    child.stderr!.on("data", (d: Buffer) => { if (stderr.length < OUTPUT_CAP) stderr += d.toString("utf8"); });
    child.on("error", (error) => finish(new ModelCallError(`could not start ${basename(argv[0]!)}: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) finish(null);
      else {
        // SECURITY: Copilot repeats the prompt on stdout, and it must not reach a log (CWE-532). On Windows the program is copilot.exe or copilot.cmd.
        const redact = options.redactErrors === true || /^copilot(?:\.exe|\.cmd)?$/i.test(basename(argv[0]!));
        const detail = redact ? (/authentication information|sign.in|not logged/i.test(stderr) ? "authentication required" : "") : oneLine(stderr || stdout, 200);
        finish(new ModelCallError(`${basename(argv[0]!)} exited ${String(code)}${detail ? `: ${detail}` : ""}`));
      }
    });
    if (stdin !== null) {
      child.stdin!.on("error", () => undefined);
      child.stdin!.end(stdin);
    }
  });

export { oneLine } from "@kairos/domain/builtin-agent-instructions";

/** The last top-level JSON object in free text. */
export function lastJsonObject(text: string): Record<string, unknown> {
  let found: Record<string, unknown> | null = null;
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    // Try the longest balanced candidate starting here.
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === "\"") inString = false;
        continue;
      }
      if (c === "\"") inString = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try {
          const value = JSON.parse(text.slice(start, i + 1)) as unknown;
          if (typeof value === "object" && value !== null && !Array.isArray(value)) found = value as Record<string, unknown>;
          start = i;
        } catch { /* not JSON; keep scanning */ }
        break;
      }
    }
  }
  if (found === null) throw new ModelCallError("the reply contained no JSON object", true);
  return found;
}

/** The structured answer (Focus Queue's parse_reply). */
export async function parseReply(provider: ModelSettings["provider"], stdout: string, workdir: string): Promise<Record<string, unknown>> {
  if (provider === "copilot") {
    let text: string;
    try { text = copilotText(stdout).replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, "$1"); }
    catch { throw new ModelCallError("Copilot returned no successful tool-free reply"); }
    let value: unknown;
    try { value = JSON.parse(text); }
    catch { throw new ModelCallError("Copilot returned malformed structured JSON"); }
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ModelCallError("Copilot returned no structured object");
    return value as Record<string, unknown>;
  }
  if (provider === "claude") {
    let envelope: unknown;
    try {
      envelope = JSON.parse(stdout);
    } catch {
      throw new ModelCallError("claude returned malformed JSON");
    }
    if (typeof envelope !== "object" || envelope === null || (envelope as Record<string, unknown>)["is_error"]) {
      throw new ModelCallError(`claude reported an error: ${oneLine(stdout, 200)}`);
    }
    const answer = (envelope as Record<string, unknown>)["structured_output"];
    if (typeof answer === "object" && answer !== null && !Array.isArray(answer)) return answer as Record<string, unknown>;
    return lastJsonObject(String((envelope as Record<string, unknown>)["result"] ?? ""));
  }
  try {
    return lastJsonObject(await readFile(join(workdir, "answer.json"), "utf8"));
  } catch (error) {
    if (error instanceof ModelCallError) throw error;
    throw new ModelCallError("codex wrote no answer");
  }
}

export interface CallOptions {
  env: Record<string, string | undefined>;
  run?: ModelRun;
  timeoutMs?: number;
  /** Counts only, from the one owned final snapshot; never added to its overlapping agent metrics. */
  recordCopilotUsage?: (rows: readonly CopilotModelUsage[]) => void;
  /** Finds the CLI; default: resolve-binary's installed-CLI lookup. */
  resolve?: (provider: string) => string | null;
}

/** One call, start to parsed answer. Throws ModelCallError on any failure. */
export async function callModel(request: ModelRequest, options: CallOptions): Promise<Record<string, unknown>> {
  const { settings } = request;
  const executable = (options.resolve ?? ((name: string) => resolveBinary(name, options.env)))(settings.provider);
  if (executable === null) throw new ModelCallError(`the ${settings.provider} CLI is not installed`);
  const workdir = await mkdtemp(join(tmpdir(), "kairos-core-agent-"));
  try {
    if (settings.provider === "codex") await writeFile(join(workdir, "schema.json"), JSON.stringify(request.schema));
    if (settings.provider === "copilot") {
      await mkdir(join(workdir, ".github", "copilot"), { recursive: true });
      await writeFile(join(workdir, ".github", "copilot", "settings.json"), JSON.stringify({ disableAllHooks: true }));
    }
    const { argv, stdin } = modelCommand(settings, executable, workdir, request.message, request.schema, request.systemPrompt);
    let stdout: string;
    try {
      stdout = await (options.run ?? runModel)(argv, stdin, { cwd: workdir, env: settings.provider === "copilot" ? copilotEnvironment(childEnvironment(options.env), executable) : childEnvironment(options.env), timeoutMs: Math.min(options.timeoutMs ?? MODEL_TIMEOUT_MS, request.timeoutMs ?? Infinity), ...(settings.provider === "copilot" ? { redactErrors: true } : {}) });
    } finally {
      if (settings.provider === "copilot" && options.recordCopilotUsage !== undefined) {
        try {
          const rows = copilotSnapshot(JSON.parse(await readFile(join(workdir, "usage.json"), "utf8")));
          if (rows !== null) options.recordCopilotUsage(rows);
        } catch { /* missing/malformed usage is unknown; never fail the model call for telemetry */ }
      }
    }
    return await parseReply(settings.provider, stdout, workdir);
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
}
