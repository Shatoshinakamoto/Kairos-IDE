// Native macOS Copilot. Pure specs; user settings and provider sessions are never written here.
import { createHash } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { makeObservation } from "@kairos/domain";
import { COPILOT_INSTRUCTIONS_FILE } from "@kairos/domain/builtin-agent-instructions";
import { PROBE_TIMEOUT_MS, reportEnvironment, startArgsProblem, type LaunchRequest, type LaunchSpec, type ProviderAdapter, type Refusal, type ResumeRequest } from "./adapter.js";
import { within } from "./codex-hooks.js";
import { gatedValue, loadManifest, selectEntry, stateMapFor, statusPolicyFor, unknownEntry, type ManifestEntry } from "./manifest.js";
import { permissionPlan } from "./permissions.js";
import { copilotTranscriptSource } from "./copilot-transcript.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const COPILOT_HOOK_EVENTS = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "Stop", "SubagentStart", "SubagentStop", "ErrorOccurred", "PreCompact"] as const;
// An epoch gets a fresh UUID; an explicit resume uses only the recorded provider UUID.
export function copilotSessionIdFor(sessionId: string, epoch: number): string {
  const h = createHash("sha256").update(`kairos:copilot:${sessionId}:${epoch}`).digest("hex").slice(0, 32).split("");
  h[12] = "4"; h[16] = "8";
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}
const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });
export const COPILOT_UNTRUSTED_NOTICE = "Copilot will ask whether to trust this worktree, which is outside its trusted folders: answer in the agent's terminal. Trusting the repository folder once in Copilot covers its later worktrees.";
// These options take ownership away from the native PTY launch, replay prompts, or suppress context.
const FORBIDDEN = new Set(["-p", "--prompt", "-i", "--interactive", "--session-id", "-r", "--resume", "--continue", "-C", "--acp", "--connect", "--worktree", "--no-custom-instructions", "--plugin-dir", "--output-format", "--share", "--share-gist", "--decision", "--attachment", "--usage-output-file"]);
function check(req: LaunchRequest, m: ManifestEntry, fresh: boolean): Refusal | null {
  if (m.adapter !== "full" || gatedValue(m.launch.supported) !== true) return refuse("E_LAUNCH_UNSUPPORTED", "Copilot requires the qualified macOS CLI version 1.0.121; native identity and hooks are unknown for this binary.");
  if (typeof req.binary !== "string" || !isAbsolute(req.binary) || req.binary.includes("\0") || typeof req.cwd !== "string" || req.cwd.includes("\0") || !isAbsolute(req.cwd) || !UUID.test(req.session_id) || !Number.isSafeInteger(req.runtime_epoch) || req.runtime_epoch < 1) return refuse("E_INVALID_ARGUMENT", "Copilot needs an absolute binary/cwd and a valid runtime identity");
  if (req.permissions === "auto") return refuse("E_LAUNCH_UNSUPPORTED", "Copilot Assisted approval is only supported in non-interactive prompt/workflow mode, not native interactive agents");
  if (req.permissions !== undefined && req.permissions !== "ask" && req.permissions !== "bypass") return refuse("E_INVALID_ARGUMENT", "Copilot interactive permissions must be ask or bypass");
  if (req.context && (typeof req.context.text !== "string" || typeof req.context.path !== "string" || !isAbsolute(req.context.path) || req.context.path.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Copilot context must name an absolute owned file and text");
  const dir = req.runtime_dir ?? (req.context ? dirname(req.context.path) : undefined);
  // SECURITY: compared with within(), which knows the separators and the case rules of this system, so the check holds on Windows too (CWE-22).
  if (dir !== undefined && (typeof dir !== "string" || !isAbsolute(dir) || dir.includes("\0") || dir.includes(",") || within(dir, req.cwd))) return refuse("E_INVALID_ARGUMENT", "Copilot instructions need an owned absolute directory outside the worktree, without comma or NUL");
  const extra = req.argv ?? [];
  if (!Array.isArray(extra) || extra.some(a => typeof a !== "string" || a.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Copilot argv must be NUL-free strings");
  // Allow known value options only. Unknown flags and positional commands fail closed rather than
  // interpreting a flag's value as a subcommand, another prompt, or a conversation selector.
  const values = new Set(["--model", "--reasoning-effort", "--context", "--mode", "--add-dir", "--allow-tool", "--deny-tool", "--allow-url", "--deny-url", "--available-tools", "--excluded-tools", "--disable-mcp-server", "--enable-mcp-server", "--additional-mcp-config", "--max-ai-credits", "--max-autopilot-continues", "--log-level", "--log-dir", "--agent"]);
  const switches = new Set(["--no-auto-update", "--allow-all", "--yolo", "--allow-all-tools", "--allow-all-paths", "--allow-all-urls", "--sandbox", "--no-ask-user", "--disable-builtin-mcps", "--no-mouse", "--screen-reader", "--no-color", "--plan", "--autopilot", "--fleet", "--no-bash-env"]);
  for (let i = 0; i < extra.length; i++) {
    const a = extra[i]!; const name = a.split("=", 1)[0]!;
    if (name === "--assisted-approval") return refuse("E_LAUNCH_UNSUPPORTED", "Copilot Assisted approval is not supported in interactive mode");
    if (FORBIDDEN.has(name)) return refuse("E_FORBIDDEN_FLAG", `${name} is owned by Kairos for Copilot launches`);
    if (values.has(name)) { if (!a.includes("=")) { if (!extra[i + 1] || extra[i + 1]!.startsWith("-")) return refuse("E_INVALID_ARGUMENT", `${name} needs a value`); i++; } }
    else if (!switches.has(a)) return refuse("E_FORBIDDEN_FLAG", `unreviewed Copilot argument ${name}`);
  }
  if (fresh) {
    const problem = startArgsProblem(req.start_args);
    if (problem) return refuse("E_INVALID_ARGUMENT", problem);
    const start = req.start_args ?? [];
    if (start.length !== 0 && !((start.length === 2 && start[0] === "-i" && start[1]?.trim()) || (start.length === 1 && start[0]?.startsWith("--interactive=") && start[0].slice("--interactive=".length).trim()))) return refuse("E_INVALID_ARGUMENT", "Copilot start_args must be [-i, interactive prompt]");
  }
  return null;
}

function spec(req: LaunchRequest, m: ManifestEntry, id: string, fresh: boolean): LaunchSpec {
  const permissions = permissionPlan(m, req.permissions, "Copilot");
  const dir = req.runtime_dir ?? (req.context ? dirname(req.context.path) : undefined);
  const files: LaunchSpec["files"] = [];
  const env = reportEnvironment(req);
  if (dir && req.context?.text && gatedValue(m.launch.context_config_key) === "COPILOT_CUSTOM_INSTRUCTIONS_DIRS") {
    files.push({ name: COPILOT_INSTRUCTIONS_FILE, contents: req.context.text, mode: 0o600 });
    env["COPILOT_CUSTOM_INSTRUCTIONS_DIRS"] = { literal: dir };
  }
  // KAI-148: interactive Copilot asks "Do you trust the files in this folder?" before anything else in a
  // folder outside its saved trust, and --trust-folder is prompt-mode only. Like Codex's per-run trust
  // and Kimi's KIMI_CODE_TRUST_WORKSPACE, Allow all trusts the worktree for this run, unsaved:
  // COPILOT_ALLOW_ALL set to exactly "true" also trusts the working directory (copilot help environment).
  // Configured default has no unsaved way to trust, so the native question stays and a notice says so.
  const allowAll = permissions.mode === "bypass" && permissions.args.includes("--allow-all");
  if (allowAll) env["COPILOT_ALLOW_ALL"] = { literal: "true" };
  const start = fresh ? req.start_args ?? [] : [];
  // Clap treats a leading-hyphen value after -i as another option. Equals form keeps it one value.
  const prompt = start[1]?.startsWith("-") ? [`--interactive=${start[1]}`] : start;
  const args = [req.binary!, "--no-auto-update", fresh ? "--session-id" : "--resume", id, ...permissions.args, ...(req.argv ?? []), ...prompt];
  return { argv: args.map(literal => ({ literal })), cwd: req.cwd, env, files,
    expects: { identity: ["transcript:session.start.sessionId"], status: ["transcript", "process", "heuristic"] },
    runtime: { provider: "copilot", version: req.runtime_version ?? null, hooks: "none", hook_problems: [] },
    notices: [...(permissions.notice ? [permissions.notice] : []), ...(req.context?.text && !env["COPILOT_CUSTOM_INSTRUCTIONS_DIRS"] ? ["Scoped context injection is not verified for this Copilot version."] : []), ...((req.permissions ?? "ask") === "ask" ? ["Copilot uses its configured approval default and existing allow rules."] : []), ...(!allowAll && req.folder_trusted === false ? [COPILOT_UNTRUSTED_NOTICE] : [])] };
}

export const copilotAdapter: ProviderAdapter = {
  provider: "copilot",
  get stateMap() { const m = loadManifest().find(e => e.provider === "copilot"); return m ? stateMapFor(m) : {}; },
  async probe(ctx) {
    const run = await ctx.run([ctx.binary, "--no-auto-update", "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    const version = run?.code === 0 && !run.timedOut ? /^GitHub Copilot CLI (\d+\.\d+\.\d+)\.(?:\r?\n|$)/.exec(run.stdout)?.[1] ?? null : null;
    const entry = selectEntry(loadManifest(), "copilot", version, ctx.os);
    return { version, entry: entry ?? unknownEntry("copilot", version, ctx.os), matched: entry !== null, notice: entry ? null : `Copilot ${version ?? "version probe failed"}: native launch requires reviewed CLI 1.0.121 on macOS.` };
  },
  launchSpec(req, m) { return check(req, m, true) ?? spec(req, m, copilotSessionIdFor(req.session_id, req.runtime_epoch), true); },
  resumeSpec(req: ResumeRequest, m) {
    const bad = check(req, m, false); if (bad) return bad;
    if (gatedValue(m.resume.supported) !== true || !req.provider_session_id || !UUID.test(req.provider_session_id)) return refuse("E_RESUME_NOT_AVAILABLE", "Copilot resume needs the recorded exact conversation UUID");
    const resumed = spec(req, m, req.provider_session_id, false);
    // Configured default means native persisted state, including elevated approvals. It does not
    // promise a manual reset. Assisted remains the native probabilistic judge, subject to policy.
    resumed.notices.push("Copilot resume retains saved native permissions, including Allow all. Configured default does not reset them.");
    return resumed;
  },
  transcriptSource(m) { return gatedValue(m.status_sources.find(s => s.kind === "transcript")?.available) === true ? copilotTranscriptSource(m) : null; },
  normalizeHook(raw, m, binding) {
    let bytes: number; try { bytes = Buffer.byteLength(JSON.stringify(raw) ?? ""); } catch { return { rejected: true, reason: "not serializable" }; }
    if (bytes > 65_536 || !raw || typeof raw !== "object" || Array.isArray(raw)) return { rejected: true, reason: "invalid hook payload" };
    const p = raw as Record<string, unknown>; const event = p["hook_event_name"];
    if (typeof event !== "string" || !(COPILOT_HOOK_EVENTS as readonly string[]).includes(event)) return { rejected: true, reason: "unknown hook event" };
    const id = p["session_id"];
    if (typeof id !== "string" || !UUID.test(id) || id !== (binding.provider_session_id ?? copilotSessionIdFor(binding.session_id, binding.runtime_epoch))) return { rejected: true, reason: "hook names a different conversation" };
    const subagent = typeof p["agent_id"] === "string" || typeof p["parent_agent_id"] === "string";
    const tool = typeof p["tool_name"] === "string" ? p["tool_name"] : undefined;
    const question = tool === "ask_user" && (event === "PreToolUse" || event === "PermissionRequest");
    const key = question ? `${event}[tool_name=ask_user]` : event;
    const map = gatedValue(m.status_sources.find(s => s.kind === "hook")?.maps_to_runtime_states) ?? {};
    const state = subagent ? null : map[key] ?? null;
    const at = typeof p["kairos_observed_at"] === "number" && Number.isFinite(p["kairos_observed_at"]) ? Math.min(p["kairos_observed_at"], binding.received_at) : binding.received_at;
    const detail = { provider_session_id: id, ...(subagent ? { subagent: true } : {}), ...(tool ? { tool_name: tool.slice(0, 256) } : {}), ...(typeof p["source"] === "string" ? { source: p["source"] } : {}) };
    return makeObservation({ session_id: binding.session_id, runtime_epoch: binding.runtime_epoch, source: "hook", channel: `copilot:hook:${event}`, observed_at: at, received_at: binding.received_at, state, provider_state: key, ends: subagent ? null : event === "Stop" ? "turn" : event === "SessionEnd" ? "session" : null, detail }, statusPolicyFor(m));
  },
};
