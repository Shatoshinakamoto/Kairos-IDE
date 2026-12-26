// Native macOS Gemini CLI (KAI-218). Pure specs; user settings, folder trust and provider sessions are never written here.
import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { GEMINI_CONTEXT_FILE, GEMINI_CONTEXT_FOLDER } from "@kairos/domain/builtin-agent-instructions";
import { PROBE_TIMEOUT_MS, reportEnvironment, startArgsProblem, type LaunchRequest, type LaunchSpec, type ProviderAdapter, type Refusal, type ResumeRequest } from "./adapter.js";
import { within } from "./codex-hooks.js";
import { gatedValue, loadManifest, selectEntry, stateMapFor, unknownEntry, type ManifestEntry } from "./manifest.js";
import { permissionPlan } from "./permissions.js";
import { geminiTranscriptSource } from "./gemini-transcript.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Kairos's per-runtime trust file for its own context folder (GEMINI_CLI_TRUSTED_FOLDERS_PATH), beside that folder. */
export const GEMINI_TRUSTED_FOLDERS_FILE = "gemini-trusted-folders.json";
export const GEMINI_CONTEXT_NAME_NOTICE = "Gemini's context.fileName setting names no plain file name, so Kairos context does not reach this agent.";
// An epoch gets a fresh UUID; an explicit resume uses only the recorded provider UUID.
export function geminiSessionIdFor(sessionId: string, epoch: number): string {
  const h = createHash("sha256").update(`kairos:gemini:${sessionId}:${epoch}`).digest("hex").slice(0, 32).split("");
  h[12] = "4"; h[16] = "8";
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}
const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });
// These options take ownership away from the native PTY launch, pick another conversation, replay a
// prompt, leave interactive mode, or override the permission mode Kairos sets.
const FORBIDDEN = new Set(["-p", "--prompt", "-i", "--prompt-interactive", "--session-id", "-r", "--resume", "--session-file", "--list-sessions", "--delete-session", "--acp", "--experimental-acp", "-w", "--worktree", "-o", "--output-format", "--approval-mode", "-y", "--yolo", "-l", "--list-extensions", "--list-models", "-v", "--version", "-h", "--help", "--raw-output", "--accept-raw-output-risk"]);
// Array options take one value each: yargs gives a bare array option every later non-dash word.
const VALUES = new Set(["-m", "--model", "--policy", "--admin-policy", "--allowed-mcp-server-names", "--allowed-tools", "-e", "--extensions", "--include-directories"]);
const SWITCHES = new Set(["-d", "--debug", "--skip-trust", "--screen-reader"]);
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

/** The owned folder Gemini reads Kairos context from (`--include-directories`), or undefined without a runtime folder. */
export const geminiContextDir = (req: Pick<LaunchRequest, "runtime_dir">): string | undefined => req.runtime_dir === undefined ? undefined : join(req.runtime_dir, GEMINI_CONTEXT_FOLDER);

/**
 * The file name Gemini loads context from. It reads only the names in its `context.fileName`
 * setting (default GEMINI.md), so a setting without GEMINI.md gets its first plain name.
 */
export function geminiContextFileName(names: readonly string[] | null | undefined): string | null {
  if (!Array.isArray(names) || names.length === 0 || names.includes(GEMINI_CONTEXT_FILE)) return GEMINI_CONTEXT_FILE;
  return names.find((n) => typeof n === "string" && PLAIN_NAME.test(n)) ?? null;
}

/** Whether this launch hands Gemini Kairos's context folder through `--include-directories`. */
const injectsContext = (req: LaunchRequest, m: ManifestEntry): boolean =>
  geminiContextDir(req) !== undefined && !!req.context?.text && gatedValue(m.launch.context_file_flag) === "--include-directories" && geminiContextFileName(req.context_file_names) !== null;

function check(req: LaunchRequest, m: ManifestEntry, fresh: boolean): Refusal | null {
  if (m.adapter !== "full" || gatedValue(m.launch.supported) !== true) return refuse("E_LAUNCH_UNSUPPORTED", "Gemini requires the qualified macOS Gemini CLI 0.73; native identity and transcript are unknown for this binary.");
  if (typeof req.binary !== "string" || !isAbsolute(req.binary) || req.binary.includes("\0") || typeof req.cwd !== "string" || req.cwd.includes("\0") || !isAbsolute(req.cwd) || !UUID.test(req.session_id) || !Number.isSafeInteger(req.runtime_epoch) || req.runtime_epoch < 1) return refuse("E_INVALID_ARGUMENT", "Gemini needs an absolute binary/cwd and a valid runtime identity");
  if (req.context && (typeof req.context.text !== "string" || typeof req.context.path !== "string" || !isAbsolute(req.context.path) || req.context.path.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Gemini context must name an absolute owned file and text");
  if (req.context?.text && req.runtime_dir === undefined) return refuse("E_INVALID_ARGUMENT", "Gemini context needs an owned runtime folder");
  const dir = req.runtime_dir;
  // --include-directories splits on commas, and an included folder becomes a workspace folder.
  // SECURITY: compared with within(), which knows the separators and the case rules of this system, so the check holds on Windows too (CWE-22).
  if (dir !== undefined && (typeof dir !== "string" || !isAbsolute(dir) || dir.includes("\0") || dir.includes(",") || within(dir, req.cwd) || within(req.cwd, dir))) return refuse("E_INVALID_ARGUMENT", "Gemini context needs an owned absolute folder outside the worktree, without comma or NUL");
  if (req.context_file_names !== undefined && req.context_file_names !== null && (!Array.isArray(req.context_file_names) || req.context_file_names.some((n) => typeof n !== "string"))) return refuse("E_INVALID_ARGUMENT", "Gemini context file names must be strings");
  const extra = req.argv ?? [];
  if (!Array.isArray(extra) || extra.some(a => typeof a !== "string" || a.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Gemini argv must be NUL-free strings");
  // Allow reviewed options only. Unknown flags, negations and positionals fail closed rather than
  // becoming a subcommand, another prompt, or a conversation selector.
  for (let i = 0; i < extra.length; i++) {
    const a = extra[i]!; const name = a.split("=", 1)[0]!;
    if (name === "-s" || name === "--sandbox") return refuse("E_LAUNCH_UNSUPPORTED", "Gemini's sandbox relaunches the CLI inside sandbox-exec or a container; it is not qualified for Kairos launches");
    if (FORBIDDEN.has(name)) return refuse("E_FORBIDDEN_FLAG", `${name} is owned by Kairos for Gemini launches`);
    if (VALUES.has(name)) { if (!a.includes("=")) { if (!extra[i + 1] || extra[i + 1]!.startsWith("-")) return refuse("E_INVALID_ARGUMENT", `${name} needs a value`); i++; } }
    else if (!SWITCHES.has(a)) return refuse("E_FORBIDDEN_FLAG", `unreviewed Gemini argument ${name}`);
    // This run's trusted-folders file names only Kairos's context folder, so another included folder
    // would stop the launch at Gemini's folder-trust dialog (evidence G15).
    if (name === "--include-directories" && injectsContext(req, m)) return refuse("E_FORBIDDEN_FLAG", "--include-directories is owned by Kairos while it passes its context folder; add folders in the session with /directory add");
  }
  if (fresh) {
    const problem = startArgsProblem(req.start_args);
    if (problem) return refuse("E_INVALID_ARGUMENT", problem);
    const start = req.start_args ?? [];
    if (start.length !== 0 && geminiPromptText(start) === null) return refuse("E_INVALID_ARGUMENT", "Gemini start_args must be [-i, interactive prompt]");
  }
  return null;
}

/** The first prompt `start_args` carry: `-i <text>`, `--prompt-interactive <text>` or `--prompt-interactive=<text>`. */
export function geminiPromptText(start: readonly string[]): string | null {
  const text = start.length === 2 && (start[0] === "-i" || start[0] === "--prompt-interactive") ? start[1]! : start.length === 1 && start[0]!.startsWith("--prompt-interactive=") ? start[0]!.slice("--prompt-interactive=".length) : null;
  return text !== null && text.trim() !== "" ? text : null;
}

function spec(req: LaunchRequest, m: ManifestEntry, id: string, fresh: boolean): LaunchSpec {
  const permissions = permissionPlan(m, req.permissions, "Gemini");
  const files: LaunchSpec["files"] = [];
  const env = reportEnvironment(req);
  // The worktree is trusted for this run, unsaved (as Kimi's KIMI_CODE_TRUST_WORKSPACE). Gemini loads
  // GEMINI.md files, the included context folder's among them, only in a trusted workspace, and forces
  // an untrusted one to the default approval mode.
  env["GEMINI_CLI_TRUST_WORKSPACE"] = { literal: "true" };
  // One process: Gemini otherwise relaunches itself as a child to raise its memory limit.
  env["GEMINI_CLI_NO_RELAUNCH"] = { literal: "true" };
  const notices: string[] = [];
  const contextDir = geminiContextDir(req);
  const name = geminiContextFileName(req.context_file_names);
  const include: string[] = [];
  if (contextDir && req.runtime_dir && req.context?.text && name !== null && injectsContext(req, m)) {
    files.push({ name: `${GEMINI_CONTEXT_FOLDER}/${name}`, contents: req.context.text, mode: 0o600 });
    // An included folder outside the saved trusted folders opens a trust dialog first. This run's
    // trusted-folders file names only Kairos's own folder; the user's saved file is never read or written.
    files.push({ name: GEMINI_TRUSTED_FOLDERS_FILE, contents: `${JSON.stringify({ [contextDir]: "TRUST_FOLDER" }, null, 2)}\n`, mode: 0o600 });
    env["GEMINI_CLI_TRUSTED_FOLDERS_PATH"] = { literal: join(req.runtime_dir, GEMINI_TRUSTED_FOLDERS_FILE) };
    include.push(`--include-directories=${contextDir}`);
  } else if (req.context?.text) notices.push(name === null ? GEMINI_CONTEXT_NAME_NOTICE : "Scoped context injection is not verified for this Gemini version.");
  const start = fresh ? req.start_args ?? [] : [];
  const text = start.length === 0 ? null : geminiPromptText(start);
  // yargs reads a leading-hyphen word after -i as another option; the equals form keeps it one value.
  const prompt = text === null ? [] : text.startsWith("-") ? [`--prompt-interactive=${text}`] : ["-i", text];
  const args = [req.binary!, fresh ? "--session-id" : "-r", id, ...include, ...permissions.args, ...(req.argv ?? []), ...prompt];
  return { argv: args.map(literal => ({ literal })), cwd: req.cwd, env, files,
    expects: { identity: ["transcript:header.sessionId"], status: ["transcript", "process", "heuristic"] },
    runtime: { provider: "gemini", version: req.runtime_version ?? null, hooks: "none", hook_problems: [] },
    notices: [...(permissions.notice ? [permissions.notice] : []), ...notices] };
}

export const geminiAdapter: ProviderAdapter = {
  provider: "gemini",
  get stateMap() { const m = loadManifest().find(e => e.provider === "gemini"); return m ? stateMapFor(m) : {}; },
  async probe(ctx) {
    const run = await ctx.run([ctx.binary, "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    const version = run?.code === 0 && !run.timedOut ? /^(\d+\.\d+\.\d+)\r?\n?$/.exec(run.stdout)?.[1] ?? null : null;
    const entry = selectEntry(loadManifest(), "gemini", version, ctx.os);
    return { version, entry: entry ?? unknownEntry("gemini", version, ctx.os), matched: entry !== null, notice: entry ? null : `Gemini CLI ${version ?? "version probe failed"}: native launch requires reviewed Gemini CLI 0.73 on macOS. Gemini CLI updates itself unless general.enableAutoUpdate is false in its settings.` };
  },
  launchSpec(req, m) { return check(req, m, true) ?? spec(req, m, geminiSessionIdFor(req.session_id, req.runtime_epoch), true); },
  resumeSpec(req: ResumeRequest, m) {
    const bad = check(req, m, false); if (bad) return bad;
    if (gatedValue(m.resume.supported) !== true || !req.provider_session_id || !UUID.test(req.provider_session_id)) return refuse("E_RESUME_NOT_AVAILABLE", "Gemini resume needs the recorded exact conversation UUID");
    return spec(req, m, req.provider_session_id, false);
  },
  transcriptSource(m) { return gatedValue(m.status_sources.find(s => s.kind === "transcript")?.available) === true ? geminiTranscriptSource(m) : null; },
  // Kairos rides no hook on Gemini launches; status comes from the read-only chat transcript.
  normalizeHook() { return { rejected: true, reason: "Gemini launches carry no Kairos hooks" }; },
};
