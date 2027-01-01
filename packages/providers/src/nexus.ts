// NEXUS (nexus-router / nexus-runtime) OpenAI-compatible local/P2P provider descriptor & adapter.
// Pure translation layer: spawns nothing and writes nothing.

import { createHash } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { ArgPart, EnvValue, GeneratedFile, LaunchRequest, LaunchSpec, Refusal } from "./adapter.js";
import { START_ARGS_MAX_BYTES, startArgsProblem } from "./adapter.js";
import type { PermissionMode } from "./permissions.js";

export const NEXUS_PROVIDER_ID = "nexus" as const;
export const NEXUS_DEFAULT_ENDPOINT = "http://127.0.0.1:8080/v1";
export const NEXUS_MIN_VERSION = "0.1.0";
export const NEXUS_MAX_EXCLUSIVE_VERSION = "0.2.0";
export const NEXUS_BINARY_NAMES = ["nexus-runtime", "nexus-router"] as const;
export const NEXUS_CONTEXT_FILE = "nexus-instructions.md";
export const NEXUS_START_ARGS_MAX_BYTES = START_ARGS_MAX_BYTES;
export const NEXUS_CONTEXT_HARD_MAX_BYTES = 16 * 1024 * 1024;
export const NEXUS_WAIT_MIN_SECS = 1;
export const NEXUS_WAIT_MAX_SECS = 900;
export const NEXUS_WAIT_MAX_ACTIVE = 16;

export const NEXUS_SUPPORTED_PERMISSION_MODES = ["ask", "plan", "auto"] as const;
export type NexusPermissionMode = (typeof NEXUS_SUPPORTED_PERMISSION_MODES)[number];

export const NEXUS_PERMISSION_FLAG_MAP: Readonly<Record<NexusPermissionMode, readonly string[]>> = Object.freeze({
  ask: Object.freeze([]),
  plan: Object.freeze(["--permission-mode", "plan"]),
  auto: Object.freeze(["--permission-mode", "auto"]),
});

export type NexusWaitBoardStatus = "working" | "waiting_timer" | "waiting_approval" | "idle";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const NON_NEGATIVE_NUM_RE = /^\d+(?:\.\d+)?$/;
const PLAIN_FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENV_SECRET_REF_RE = /^env:([A-Za-z_][A-Za-z0-9_]{0,127})$/;
const BROKER_SECRET_REF_RE = /^(?:vault|keychain):([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/;
const WINDOWS_SHELL_EXT_RE = /\.(?:bat|cmd|ps1|vbs|vbe|js|jse|wsf|wsh|msc|sh)$/i;
const ANSI_ESCAPE_RE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Flags explicitly forbidden because they weaken isolation, auth, or Kairos-owned launch invariants. */
const FORBIDDEN_FLAGS = new Set([
  "--dangerously-bypass-auth",
  "--dangerously-skip-permissions",
  "--no-sandbox",
  "--bind-all",
  "--yolo",
  "--always-approve",
  "--permission-mode",
  "--endpoint",
  "--instructions-file",
  "-r",
  "--resume",
  "-c",
  "--continue",
  "-s",
  "--session-id",
  "--shell",
  "--cmd",
  "--eval",
]);

/** Strict allowlist for caller-supplied optional flags outside prompt words. */
const REVIEWED_VALUE_FLAGS = new Set(["--model", "--profile", "--max-tokens", "--temperature"]);

export interface NexusLaunchRequest extends Omit<LaunchRequest, "cwd" | "start_args"> {
  cwd?: string | undefined;
  endpoint?: string | undefined;
  api_key_secret_ref?: string | undefined;
  allow_insecure_http?: boolean | undefined;
  model?: string | undefined;
  prompt?: string | undefined;
  instructions?: string | undefined;
  model_summary?: string | null | undefined;
  start_args?: string[] | undefined;
  version?: string | undefined;
}

export interface NexusResumeRequest extends NexusLaunchRequest {
  provider_session_id: string | null;
}

export interface NexusBinaryLookupOptions {
  explicit?: string | null | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  platform?: NodeJS.Platform | undefined;
  candidateNames?: readonly string[] | undefined;
  exists?: ((candidate: string) => boolean) | undefined;
  isExecutable?: ((candidate: string) => boolean) | undefined;
}

export interface NexusContextPayloadOptions {
  fileName?: string | undefined;
  runtimeDir?: string | undefined;
  cwd?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  alwaysFile?: boolean | undefined;
  maxBytes?: number | undefined;
}

export interface NexusLongContextPayload {
  delivery: "inline" | "file";
  file: GeneratedFile;
  contents: string;
  byte_length: number;
  sha256: string;
  truncated: false;
  exceeds_start_args_cap: boolean;
  file_path?: string;
}

export interface NexusApprovalPreviewInput {
  action: string;
  argv: readonly string[];
  cwd?: string | undefined;
  permissionMode: NexusPermissionMode;
  modelSummary?: string | null | undefined;
}

export interface NexusApprovalPreview {
  raw_action: string;
  raw_argv: string[];
  permission_mode: NexusPermissionMode;
  cwd?: string;
  summary_label?: "Model-written summary (untrusted)";
  summary_source?: "model";
  summary_text?: string;
  lines: string[];
}

export interface NexusLaunchSpec extends LaunchSpec {
  approval_preview: NexusApprovalPreview;
  context_payload?: NexusLongContextPayload;
}

export interface NexusWaitTimerInput {
  id: string;
  duration_secs?: number | undefined;
  created_at_ms?: number | undefined;
  expires_at_ms?: number | undefined;
  resolved_at_ms?: number | null | undefined;
  reason: "active" | "timer" | "event" | "cancelled";
  label?: string | undefined;
}

export interface NexusWaitBoardInput {
  active_work?: boolean | undefined;
  pending_approval?: boolean | undefined;
  now_ms?: number | undefined;
  timers: readonly NexusWaitTimerInput[];
  max_active?: number | undefined;
  max_wait_secs?: number | undefined;
}

export interface NexusWaitBoardMapping {
  status: NexusWaitBoardStatus;
  interrupts_foreground: false;
  active_timer_count: number;
  active_timer_ids: string[];
  max_remaining_secs: number;
  cap_secs: number;
  ready_for_parallel_work: boolean;
  notices: string[];
}

const refuse = (code: Refusal["code"], reason: string): Refusal => ({
  refused: true,
  code,
  reason,
});

function pathModuleFor(platform: NodeJS.Platform): typeof win32 | typeof posix {
  return platform === "win32" ? win32 : posix;
}

function readEnvValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  platform: NodeJS.Platform
): string | undefined {
  if (platform !== "win32") return env[name];
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function isAbsoluteForAny(value: string, platform: NodeJS.Platform): boolean {
  return pathModuleFor(platform).isAbsolute(value);
}

function isInsideOrEqual(candidate: string, parent: string, platform: NodeJS.Platform): boolean {
  const pathMod = pathModuleFor(platform);
  const rel = pathMod.relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !pathMod.isAbsolute(rel));
}

function isDisallowedWindowsShim(candidate: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && WINDOWS_SHELL_EXT_RE.test(candidate);
}

function defaultIsExecutable(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Strip terminal escape sequences, control chars, and bidi overrides for approval surfaces (`NTI-69`, `CWE-150`).
 * Never truncates visible text.
 */
export function sanitizeApprovalText(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(CONTROL_AND_BIDI_RE, " ");
}

/**
 * Format an approval preview strictly per `NTI-69`:
 * raw action and full untruncated argv come FIRST; any model-written summary is LAST and explicitly labelled.
 */
export function formatNexusApprovalPreview(input: NexusApprovalPreviewInput): NexusApprovalPreview {
  const rawAction = sanitizeApprovalText(input.action);
  const rawArgv = input.argv.map((arg) => sanitizeApprovalText(arg));
  const lines: string[] = [`Action: ${rawAction}`];

  rawArgv.forEach((arg, idx) => {
    lines.push(`${idx === 0 ? "Program:" : "  arg:"} ${arg}`);
  });
  lines.push(`Permission mode: ${input.permissionMode}`);
  if (input.cwd !== undefined) {
    lines.push(`Folder: ${sanitizeApprovalText(input.cwd)}`);
  }

  const preview: NexusApprovalPreview = {
    raw_action: rawAction,
    raw_argv: rawArgv,
    permission_mode: input.permissionMode,
    ...(input.cwd !== undefined ? { cwd: sanitizeApprovalText(input.cwd) } : {}),
    lines,
  };

  if (typeof input.modelSummary === "string") {
    const cleaned = sanitizeApprovalText(input.modelSummary).trim();
    if (cleaned.length > 0) {
      preview.summary_label = "Model-written summary (untrusted)";
      preview.summary_source = "model";
      preview.summary_text = cleaned;
      preview.lines.push(`${preview.summary_label}: ${cleaned}`);
    }
  }

  return preview;
}

/**
 * Resolve `nexus-runtime` / `nexus-router` from an explicit absolute path or `PATH` (never via shell).
 * Cross-platform: requires `.exe` (no `.bat`/`.cmd`/`.ps1` shell shims) on Windows and skips relative `PATH` entries.
 */
export function resolveNexusBinaryPath(options: NexusBinaryLookupOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  const pathMod = pathModuleFor(platform);
  const env = options.env ?? process.env;
  const sep = platform === "win32" ? ";" : ":";
  const candidateNames = options.candidateNames ?? NEXUS_BINARY_NAMES;
  const checkExec =
    options.isExecutable ?? options.exists ?? defaultIsExecutable;

  if (options.explicit !== undefined && options.explicit !== null && options.explicit !== "") {
    const explicit = options.explicit;
    if (explicit.includes("\0") || !pathMod.isAbsolute(explicit)) return null;
    if (isDisallowedWindowsShim(explicit, platform)) return null;
    if (platform === "win32" && !explicit.toLowerCase().endsWith(".exe")) return null;
    return checkExec(explicit) ? explicit : null;
  }

  const rawPath = readEnvValue(env, "PATH", platform) ?? "";
  const dirs = rawPath
    .split(sep)
    .filter((dir) => dir !== "" && !dir.includes("\0") && pathMod.isAbsolute(dir));

  for (const name of candidateNames) {
    if (!name || name.includes("\0") || name.includes("/") || name.includes("\\")) continue;
    const fileName =
      platform === "win32" && !name.toLowerCase().endsWith(".exe") ? `${name}.exe` : name;
    if (isDisallowedWindowsShim(fileName, platform)) continue;
    for (const dir of dirs) {
      const candidate = pathMod.join(dir, fileName);
      if (checkExec(candidate)) return candidate;
    }
  }

  return null;
}

/** Closed version range check: >=0.1.0 and <0.2.0. */
export function isReviewedNexusVersion(version: string | null | undefined): boolean {
  if (!version) return false;
  const m = SEMVER_RE.exec(version.trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major === 0 && minor === 1;
}

/** Loopback check for local nexus-runtime / nexus-router endpoints. */
export function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** Strictly validate secret_ref syntax (`env:<VAR>`, `vault:<KEY>`, or `keychain:<KEY>`). */
export function isValidNexusSecretRef(ref: unknown): ref is string {
  if (typeof ref !== "string") return false;
  if (ENV_SECRET_REF_RE.test(ref)) return true;
  const match = BROKER_SECRET_REF_RE.exec(ref);
  return match !== null && !match[1]!.includes("..");
}

/** Validate endpoint + auth: non-loopback endpoints require a valid secret_ref and HTTPS unless opted in. */
export function validateNexusEndpoint(
  endpoint: string,
  apiKeySecretRef?: string,
  options?: { allowInsecureRemoteHttp?: boolean }
): string | null {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return `Unsupported NEXUS endpoint protocol: ${url.protocol}`;
    }
    if (url.username !== "" || url.password !== "") {
      return "NEXUS endpoint URL must not embed credentials";
    }
    if (apiKeySecretRef !== undefined && !isValidNexusSecretRef(apiKeySecretRef)) {
      return "NEXUS api_key_secret_ref must use env:<NAME>, vault:<KEY>, or keychain:<KEY>";
    }
    if (!isLoopbackEndpoint(endpoint)) {
      if (!apiKeySecretRef) {
        return "Non-loopback NEXUS endpoints require api_key_secret_ref";
      }
      if (url.protocol !== "https:" && options?.allowInsecureRemoteHttp !== true) {
        return "Non-loopback NEXUS endpoints require HTTPS unless allow_insecure_http is true";
      }
    }
    return null;
  } catch {
    return `Invalid NEXUS endpoint URL: ${endpoint}`;
  }
}

/**
 * Strict permission-mode mapping for NEXUS.
 * Only reviewed modes (`ask`, `plan`, `auto`) are accepted; `acceptEdits`, `dontAsk`, `bypass`, and unknown modes refuse.
 */
export function mapNexusPermissionMode(
  requested: PermissionMode | string | undefined
): { mode: NexusPermissionMode; flags: readonly string[]; notice: string | null } | Refusal {
  const mode = requested ?? "ask";
  if (mode === "ask" || mode === "plan" || mode === "auto") {
    return {
      mode,
      flags: NEXUS_PERMISSION_FLAG_MAP[mode],
      notice:
        mode === "auto"
          ? "NEXUS auto mode approves routine requests except explicit denies; it is not bypass."
          : null,
    };
  }
  return refuse(
    "E_LAUNCH_UNSUPPORTED",
    `NEXUS permission mode ${String(mode)} is not qualified; refusing unreviewed flag fallback.`
  );
}

/** Validate caller-supplied extra flags strictly against `FORBIDDEN_FLAGS` and `REVIEWED_VALUE_FLAGS`. */
function validateReviewedFlags(args: readonly string[]): Refusal | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.includes("\0")) {
      return refuse("E_INVALID_ARGUMENT", "NEXUS arguments must not contain NUL");
    }
    const eqIdx = arg.indexOf("=");
    const flagName = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;

    if (FORBIDDEN_FLAGS.has(flagName)) {
      return refuse("E_FORBIDDEN_FLAG", `Forbidden NEXUS flag: ${flagName}`);
    }
    if (!REVIEWED_VALUE_FLAGS.has(flagName)) {
      return refuse("E_FORBIDDEN_FLAG", `Unreviewed NEXUS flag: ${flagName}`);
    }

    const value = eqIdx >= 0 ? arg.slice(eqIdx + 1) : args[++i];
    if (value === undefined || value.trim() === "" || value.startsWith("-") || value.includes("\0")) {
      return refuse("E_INVALID_ARGUMENT", `${flagName} requires a non-flag value`);
    }
    if (flagName === "--max-tokens" && !POSITIVE_INT_RE.test(value)) {
      return refuse("E_INVALID_ARGUMENT", "--max-tokens requires a positive integer");
    }
    if (flagName === "--temperature" && !NON_NEGATIVE_NUM_RE.test(value)) {
      return refuse("E_INVALID_ARGUMENT", "--temperature requires a non-negative number");
    }
  }
  return null;
}

function validateStartArgs(startArgs: readonly string[] | undefined): { flags: string[]; promptWords: string[] } | Refusal {
  const argsProblem = startArgsProblem(startArgs);
  if (argsProblem) {
    return refuse("E_INVALID_ARGUMENT", argsProblem);
  }
  if (!startArgs || startArgs.length === 0) {
    return { flags: [], promptWords: [] };
  }
  const sepIdx = startArgs.indexOf("--");
  const flagSlice = sepIdx >= 0 ? startArgs.slice(0, sepIdx) : startArgs;
  const promptWords = sepIdx >= 0 ? startArgs.slice(sepIdx + 1) : [];

  const flagRefusal = validateReviewedFlags(flagSlice);
  if (flagRefusal) return flagRefusal;

  return { flags: [...flagSlice], promptWords: [...promptWords] };
}

function validateBinaryArg(binary: string | undefined, platform: NodeJS.Platform): Refusal | null {
  if (binary === undefined) return null;
  if (binary.includes("\0") || !isAbsoluteForAny(binary, platform)) {
    return refuse("E_INVALID_ARGUMENT", "NEXUS binary must be an absolute, NUL-free path");
  }
  if (isDisallowedWindowsShim(binary, platform)) {
    return refuse("E_INVALID_ARGUMENT", "NEXUS binary must not be a shell script or shim");
  }
  return null;
}

function validateProviderSessionId(id: string | null | undefined): string | null {
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  if (!trimmed || trimmed.includes("..") || !SAFE_SESSION_ID_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Whole-arrival long-context payload builder (`> 64 KiB` delivered intact via owner-only file without truncation).
 */
export function buildNexusLongContextPayload(
  instructions: string,
  options: NexusContextPayloadOptions = {}
): NexusLongContextPayload | Refusal {
  if (typeof instructions !== "string") {
    return refuse("E_INVALID_ARGUMENT", "NEXUS instructions must be a string");
  }
  if (instructions.includes("\0")) {
    return refuse("E_INVALID_ARGUMENT", "NEXUS instructions must not contain NUL");
  }

  const maxBytes = options.maxBytes ?? NEXUS_CONTEXT_HARD_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > NEXUS_CONTEXT_HARD_MAX_BYTES) {
    return refuse(
      "E_INVALID_ARGUMENT",
      `NEXUS instructions maxBytes must be between 1 and ${NEXUS_CONTEXT_HARD_MAX_BYTES}`
    );
  }

  const byteLength = Buffer.byteLength(instructions, "utf8");
  if (byteLength > maxBytes) {
    return refuse(
      "E_INVALID_ARGUMENT",
      `NEXUS instructions carry ${byteLength} bytes; the hard ceiling is ${maxBytes}`
    );
  }

  const fileName = options.fileName ?? NEXUS_CONTEXT_FILE;
  if (!PLAIN_FILE_NAME_RE.test(fileName) || fileName.includes("..")) {
    return refuse("E_INVALID_ARGUMENT", `Invalid NEXUS instructions file name: ${fileName}`);
  }

  const platform = options.platform ?? process.platform;
  const pathMod = pathModuleFor(platform);
  const sha256 = createHash("sha256").update(instructions, "utf8").digest("hex");
  const exceedsStartArgsCap = byteLength > NEXUS_START_ARGS_MAX_BYTES;
  const delivery: "inline" | "file" =
    exceedsStartArgsCap || options.alwaysFile === true || options.runtimeDir !== undefined
      ? "file"
      : "inline";

  const file: GeneratedFile = {
    name: fileName,
    contents: instructions,
    mode: 0o600,
  };

  let filePath: string | undefined;
  if (options.runtimeDir !== undefined) {
    const dir = options.runtimeDir;
    if (dir.includes("\0") || !pathMod.isAbsolute(dir)) {
      return refuse("E_INVALID_ARGUMENT", "NEXUS runtime_dir must be an absolute, NUL-free path");
    }
    if (options.cwd !== undefined && pathMod.isAbsolute(options.cwd) && isInsideOrEqual(dir, options.cwd, platform)) {
      return refuse("E_INVALID_ARGUMENT", "NEXUS runtime_dir must reside outside the worktree");
    }
    if (options.cwd !== undefined && pathMod.isAbsolute(options.cwd) && isInsideOrEqual(options.cwd, dir, platform)) {
      return refuse("E_INVALID_ARGUMENT", "NEXUS runtime_dir must not contain the worktree");
    }
    filePath = pathMod.join(dir, fileName);
  }

  return {
    delivery,
    file,
    contents: instructions,
    byte_length: byteLength,
    sha256,
    truncated: false,
    exceeds_start_args_cap: exceedsStartArgsCap,
    ...(filePath !== undefined ? { file_path: filePath } : {}),
  };
}

/**
 * Map live NEXUS WaitBoard state into a non-interrupting status (`CCR-1`, `WAIT-01..05`).
 * Enforces `1..=900 s` cap per active timer and `<= 16` concurrent active timers (`CWE-400`).
 */
export function mapNexusWaitBoardStatus(
  input: NexusWaitBoardInput
): NexusWaitBoardMapping | Refusal {
  const capSecs = input.max_wait_secs ?? NEXUS_WAIT_MAX_SECS;
  if (!Number.isFinite(capSecs) || capSecs < NEXUS_WAIT_MIN_SECS || capSecs > NEXUS_WAIT_MAX_SECS) {
    return refuse(
      "E_INVALID_ARGUMENT",
      `WaitBoard cap must be between ${NEXUS_WAIT_MIN_SECS} and ${NEXUS_WAIT_MAX_SECS} seconds`
    );
  }

  const maxActive = input.max_active ?? NEXUS_WAIT_MAX_ACTIVE;
  if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > NEXUS_WAIT_MAX_ACTIVE) {
    return refuse(
      "E_INVALID_ARGUMENT",
      `WaitBoard active limit must be between 1 and ${NEXUS_WAIT_MAX_ACTIVE}`
    );
  }

  const activeIds: string[] = [];
  let maxRemainingSecs = 0;
  const notices: string[] = [];

  for (const timer of input.timers) {
    if (timer.reason !== "active") continue;
    if (typeof timer.id !== "string" || timer.id.trim() === "" || timer.id.includes("\0")) {
      return refuse("E_INVALID_ARGUMENT", "Active WaitBoard timer must have a valid id");
    }

    let timerRemainingSecs: number | undefined;
    if (timer.duration_secs !== undefined) {
      if (
        !Number.isFinite(timer.duration_secs) ||
        timer.duration_secs < NEXUS_WAIT_MIN_SECS ||
        timer.duration_secs > capSecs
      ) {
        return refuse(
          "E_INVALID_ARGUMENT",
          `WaitBoard timer ${timer.id} duration ${timer.duration_secs}s exceeds allowed range [${NEXUS_WAIT_MIN_SECS}, ${capSecs}]s`
        );
      }
      timerRemainingSecs = Math.ceil(timer.duration_secs);
    }

    if (timer.created_at_ms !== undefined && timer.expires_at_ms !== undefined) {
      const spanMs = timer.expires_at_ms - timer.created_at_ms;
      const spanSecs = spanMs / 1000;
      if (!Number.isFinite(spanSecs) || spanSecs < NEXUS_WAIT_MIN_SECS || spanSecs > capSecs) {
        return refuse(
          "E_INVALID_ARGUMENT",
          `WaitBoard timer ${timer.id} span ${spanSecs}s exceeds allowed range [${NEXUS_WAIT_MIN_SECS}, ${capSecs}]s`
        );
      }
      if (input.now_ms !== undefined) {
        const remainingSecs = Math.max(0, Math.ceil((timer.expires_at_ms - input.now_ms) / 1000));
        if (remainingSecs > capSecs) {
          return refuse(
            "E_INVALID_ARGUMENT",
            `WaitBoard timer ${timer.id} remaining ${remainingSecs}s exceeds ${capSecs}s cap`
          );
        }
        timerRemainingSecs = remainingSecs;
      } else {
        timerRemainingSecs = Math.ceil(spanSecs);
      }
    } else if (input.now_ms !== undefined && timer.expires_at_ms !== undefined) {
      const remainingSecs = Math.max(0, Math.ceil((timer.expires_at_ms - input.now_ms) / 1000));
      if (remainingSecs > capSecs) {
        return refuse(
          "E_INVALID_ARGUMENT",
          `WaitBoard timer ${timer.id} remaining ${remainingSecs}s exceeds ${capSecs}s cap`
        );
      }
      timerRemainingSecs = remainingSecs;
    }

    if (timerRemainingSecs !== undefined) {
      maxRemainingSecs = Math.max(maxRemainingSecs, timerRemainingSecs);
    }

    activeIds.push(timer.id);
  }

  if (activeIds.length > maxActive) {
    return refuse(
      "E_INVALID_ARGUMENT",
      `Active WaitBoard timers (${activeIds.length}) exceed limit (${maxActive})`
    );
  }

  let status: NexusWaitBoardStatus;
  if (input.pending_approval === true) {
    status = "waiting_approval";
    notices.push("Approval pending in background queue; foreground window is not interrupted.");
  } else if (input.active_work === true) {
    status = "working";
    if (activeIds.length > 0) {
      notices.push(`${activeIds.length} background timer(s) active while ready work continues.`);
    }
  } else if (activeIds.length > 0) {
    status = "waiting_timer";
  } else {
    status = "idle";
  }

  return {
    status,
    interrupts_foreground: false,
    active_timer_count: activeIds.length,
    active_timer_ids: activeIds,
    max_remaining_secs: maxRemainingSecs,
    cap_secs: capSecs,
    ready_for_parallel_work: status !== "waiting_approval",
    notices,
  };
}

interface BuildCommonResult {
  version: string;
  endpoint: string;
  binary: string;
  cwd: string;
  perm: { mode: NexusPermissionMode; flags: readonly string[]; notice: string | null };
  extraFlags: string[];
  contextPayload: NexusLongContextPayload | undefined;
  env: Record<string, EnvValue>;
  files: GeneratedFile[];
  notices: string[];
}

function validateCommonNexusRequest(
  req: NexusLaunchRequest,
  platform: NodeJS.Platform
): BuildCommonResult | Refusal {
  const version = req.version ?? req.runtime_version ?? "0.1.0";
  if (!isReviewedNexusVersion(version)) {
    return refuse(
      "E_LAUNCH_UNSUPPORTED",
      `NEXUS version ${version} is outside the reviewed range [${NEXUS_MIN_VERSION}, ${NEXUS_MAX_EXCLUSIVE_VERSION})`
    );
  }

  const binaryRefusal = validateBinaryArg(req.binary, platform);
  if (binaryRefusal) return binaryRefusal;

  const endpoint = req.endpoint ?? NEXUS_DEFAULT_ENDPOINT;
  const endpointErr = validateNexusEndpoint(endpoint, req.api_key_secret_ref, {
    allowInsecureRemoteHttp: req.allow_insecure_http === true,
  });
  if (endpointErr) {
    return refuse("E_INVALID_ARGUMENT", endpointErr);
  }

  const perm = mapNexusPermissionMode(req.permissions);
  if ("refused" in perm) return perm;

  const extraArgv = req.argv ?? [];
  if (!Array.isArray(extraArgv) || extraArgv.some((a) => typeof a !== "string")) {
    return refuse("E_INVALID_ARGUMENT", "NEXUS argv must be an array of strings");
  }
  const extraFlagRefusal = validateReviewedFlags(extraArgv);
  if (extraFlagRefusal) return extraFlagRefusal;

  const cwd = req.cwd ?? process.cwd();
  const instructionsText = req.instructions ?? req.context?.text;
  let contextPayload: NexusLongContextPayload | undefined;
  const files: GeneratedFile[] = [];
  const env: Record<string, EnvValue> = {
    NEXUS_ENDPOINT: { literal: endpoint },
  };
  if (req.api_key_secret_ref) {
    env.NEXUS_API_KEY = { secret_ref: req.api_key_secret_ref };
  }

  if (instructionsText !== undefined) {
    const built = buildNexusLongContextPayload(instructionsText, {
      ...(req.runtime_dir !== undefined ? { runtimeDir: req.runtime_dir } : {}),
      cwd,
      platform,
    });
    if ("refused" in built) return built;
    contextPayload = built;
    files.push(built.file);
    env.NEXUS_INSTRUCTIONS_FILE = { literal: built.file_path ?? built.file.name };
    env.NEXUS_INSTRUCTIONS_BYTES = { literal: String(built.byte_length) };
    env.NEXUS_INSTRUCTIONS_SHA256 = { literal: built.sha256 };
  }

  const notices: string[] = [];
  if (perm.notice) notices.push(perm.notice);

  return {
    version,
    endpoint,
    binary: req.binary ?? "nexus-runtime",
    cwd,
    perm,
    extraFlags: [...extraArgv],
    contextPayload,
    env,
    files,
    notices,
  };
}

/**
 * Build a pure LaunchSpec for NEXUS enforcing closed version range, loopback/auth, strict permissions/flags,
 * whole-arrival long-context payload delivery (`> 64 KiB` without truncation), dash-prompt safety, and `NTI-69` preview.
 */
export function buildNexusLaunchSpec(req: NexusLaunchRequest): NexusLaunchSpec | Refusal {
  const platform = process.platform;
  const common = validateCommonNexusRequest(req, platform);
  if ("refused" in common) return common;

  const startValidated = validateStartArgs(req.start_args);
  if ("refused" in startValidated) return startValidated;

  const argvLiterals: string[] = [
    common.binary,
    "--endpoint",
    common.endpoint,
    ...common.perm.flags,
  ];

  if (req.model) {
    if (req.model.includes("\0") || req.model.trim() === "" || req.model.startsWith("-")) {
      return refuse("E_INVALID_ARGUMENT", "NEXUS model must be a non-empty, non-flag value");
    }
    argvLiterals.push("--model", req.model);
  }

  if (common.contextPayload?.file_path !== undefined) {
    argvLiterals.push("--instructions-file", common.contextPayload.file_path);
  }

  argvLiterals.push(...common.extraFlags, ...startValidated.flags);

  // Dash-prefixed prompt safety: always terminate options with `--` before prompt words.
  if (req.prompt !== undefined) {
    if (req.prompt.includes("\0")) {
      return refuse("E_INVALID_ARGUMENT", "NEXUS prompt must not contain NUL");
    }
    argvLiterals.push("--", req.prompt, ...startValidated.promptWords);
  } else if (startValidated.promptWords.length > 0) {
    argvLiterals.push("--", ...startValidated.promptWords);
  }

  const argv: ArgPart[] = argvLiterals.map((literal) => ({ literal }));
  const approvalPreview = formatNexusApprovalPreview({
    action: "nexus.session.launch",
    argv: argvLiterals,
    cwd: common.cwd,
    permissionMode: common.perm.mode,
    modelSummary: req.model_summary,
  });

  return {
    argv,
    cwd: common.cwd,
    env: common.env,
    files: common.files,
    expects: {
      identity: [req.session_id],
      status: ["process"],
    },
    runtime: {
      provider: NEXUS_PROVIDER_ID,
      version: common.version,
      hooks: "none",
      hook_problems: [],
    },
    notices: common.notices,
    approval_preview: approvalPreview,
    ...(common.contextPayload !== undefined ? { context_payload: common.contextPayload } : {}),
  };
}

/**
 * Build a pure LaunchSpec to resume an existing NEXUS conversation WITHOUT replaying initial `prompt` or `start_args`.
 */
export function buildNexusResumeLaunch(req: NexusResumeRequest): NexusLaunchSpec | Refusal {
  const platform = process.platform;
  const common = validateCommonNexusRequest(req, platform);
  if ("refused" in common) return common;

  const conversationId = validateProviderSessionId(req.provider_session_id);
  if (!conversationId) {
    return refuse(
      "E_RESUME_NOT_AVAILABLE",
      "NEXUS resume requires a valid non-empty provider_session_id"
    );
  }

  const argvLiterals: string[] = [
    common.binary,
    "--endpoint",
    common.endpoint,
    ...common.perm.flags,
  ];

  if (req.model) {
    if (req.model.includes("\0") || req.model.trim() === "" || req.model.startsWith("-")) {
      return refuse("E_INVALID_ARGUMENT", "NEXUS model must be a non-empty, non-flag value");
    }
    argvLiterals.push("--model", req.model);
  }

  if (common.contextPayload?.file_path !== undefined) {
    argvLiterals.push("--instructions-file", common.contextPayload.file_path);
  }

  argvLiterals.push(...common.extraFlags, "--resume", conversationId);

  const notices = [...common.notices];
  if (req.prompt !== undefined || (req.start_args !== undefined && req.start_args.length > 0)) {
    notices.push("Initial prompt and start_args were omitted on resume to prevent replay.");
  }

  const argv: ArgPart[] = argvLiterals.map((literal) => ({ literal }));
  const approvalPreview = formatNexusApprovalPreview({
    action: "nexus.session.resume",
    argv: argvLiterals,
    cwd: common.cwd,
    permissionMode: common.perm.mode,
    modelSummary: req.model_summary,
  });

  return {
    argv,
    cwd: common.cwd,
    env: common.env,
    files: common.files,
    expects: {
      identity: [req.session_id, conversationId, "argv:--resume"],
      status: ["process"],
    },
    runtime: {
      provider: NEXUS_PROVIDER_ID,
      version: common.version,
      hooks: "none",
      hook_problems: [],
    },
    notices,
    ...(common.contextPayload === undefined ? { context_in_conversation: true as const } : {}),
    approval_preview: approvalPreview,
    ...(common.contextPayload !== undefined ? { context_payload: common.contextPayload } : {}),
  };
}
