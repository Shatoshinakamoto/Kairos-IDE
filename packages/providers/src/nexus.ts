// NEXUS (nexus-router / nexus-runtime) OpenAI-compatible local/P2P provider descriptor & adapter.
// Pure translation layer: spawns nothing and writes nothing.

import type { EnvValue, LaunchRequest, LaunchSpec, Refusal, ArgPart } from "./adapter.js";
import { startArgsProblem } from "./adapter.js";

export const NEXUS_PROVIDER_ID = "nexus" as const;
export const NEXUS_DEFAULT_ENDPOINT = "http://127.0.0.1:8080/v1";
export const NEXUS_MIN_VERSION = "0.1.0";
export const NEXUS_MAX_EXCLUSIVE_VERSION = "0.2.0";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/;
const FORBIDDEN_FLAGS = new Set(["--dangerously-bypass-auth", "--no-sandbox", "--bind-all"]);

export interface NexusLaunchRequest extends LaunchRequest {
  endpoint?: string;
  api_key_secret_ref?: string;
  model?: string;
  prompt?: string;
  start_args?: string[];
  version?: string;
}

const refuse = (code: Refusal["code"], reason: string): Refusal => ({
  refused: true,
  code,
  reason,
});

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

/** Validate endpoint + auth: non-loopback endpoints require an explicit secret_ref. */
export function validateNexusEndpoint(endpoint: string, apiKeySecretRef?: string): string | null {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return `Unsupported NEXUS endpoint protocol: ${url.protocol}`;
    }
    if (!isLoopbackEndpoint(endpoint) && !apiKeySecretRef) {
      return "Non-loopback NEXUS endpoints require api_key_secret_ref";
    }
    return null;
  } catch {
    return `Invalid NEXUS endpoint URL: ${endpoint}`;
  }
}

/** Build a pure LaunchSpec for NEXUS, enforcing closed version range, loopback/auth, and dash-prompt safety. */
export function buildNexusLaunchSpec(req: NexusLaunchRequest): LaunchSpec | Refusal {
  const version = req.version ?? "0.1.0";
  if (!isReviewedNexusVersion(version)) {
    return refuse(
      "E_LAUNCH_UNSUPPORTED",
      `NEXUS version ${version} is outside the reviewed range [${NEXUS_MIN_VERSION}, ${NEXUS_MAX_EXCLUSIVE_VERSION})`
    );
  }

  const endpoint = req.endpoint ?? NEXUS_DEFAULT_ENDPOINT;
  const endpointErr = validateNexusEndpoint(endpoint, req.api_key_secret_ref);
  if (endpointErr) {
    return refuse("E_INVALID_ARGUMENT", endpointErr);
  }

  const argsProblem = startArgsProblem(req.start_args);
  if (argsProblem) {
    return refuse("E_INVALID_ARGUMENT", argsProblem);
  }

  for (const arg of req.start_args ?? []) {
    if (FORBIDDEN_FLAGS.has(arg)) {
      return refuse("E_FORBIDDEN_FLAG", `Forbidden NEXUS flag: ${arg}`);
    }
  }

  const argv: ArgPart[] = [
    { literal: "nexus-runtime" },
    { literal: "--endpoint" },
    { literal: endpoint },
  ];

  if (req.model) {
    argv.push({ literal: "--model" }, { literal: req.model });
  }

  for (const arg of req.start_args ?? []) {
    argv.push({ literal: arg });
  }

  // Dash-prefixed prompt safety: always terminate options with `--` before prompt.
  if (req.prompt !== undefined) {
    argv.push({ literal: "--" }, { literal: req.prompt });
  }

  const env: Record<string, EnvValue> = {
    NEXUS_ENDPOINT: { literal: endpoint },
  };
  if (req.api_key_secret_ref) {
    env.NEXUS_API_KEY = { secret_ref: req.api_key_secret_ref };
  }

  return {
    argv,
    cwd: req.cwd ?? process.cwd(),
    env,
    files: [],
    expects: {
      identity: [req.session_id],
      status: ["process"],
    },
    runtime: {
      provider: NEXUS_PROVIDER_ID,
      version,
      hooks: "none",
      hook_problems: [],
    },
    notices: [],
  };
}
