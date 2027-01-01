// NEXUS (nexus-runtime / nexus-router 0.1.x) daemon launch binding for pipeline P1.
// Wraps @kairos/providers' pure translation functions (buildNexusLaunchSpec,
// buildNexusResumeLaunch, resolveNexusBinaryPath) without fabricating manifest facts:
// until a verified manifest entry covers hooks/transcripts, probe returns unknownEntry
// (process status only, Rule 1 / Rule 2).
import {
  NEXUS_BINARY_NAMES,
  NEXUS_DEFAULT_ENDPOINT,
  NEXUS_MAX_EXCLUSIVE_VERSION,
  NEXUS_MIN_VERSION,
  NEXUS_PROVIDER_ID,
  PROBE_TIMEOUT_MS,
  buildNexusLaunchSpec,
  buildNexusResumeLaunch,
  isReviewedNexusVersion,
  isValidNexusSecretRef,
  reportEnvironment,
  resolveNexusBinaryPath,
  unknownEntry,
  validateNexusEndpoint,
  type LaunchRequest,
  type LaunchSpec,
  type ManifestEntry,
  type NexusLaunchSpec,
  type Os,
  type ProbeContext,
  type ProviderAdapter,
  type Refusal,
  type ResumeRequest,
} from "@kairos/providers";
import { probeRun } from "./codex.js";
import type { ProviderBinding, SecretBroker, SecretResolveContext } from "./pipeline.js";
import { installHint } from "./resolve-binary.js";

const NEXUS_VERSION_RE = /^(?:nexus-(?:runtime|router)\s+)?v?(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)(?:\s+\([0-9a-f]+\))?\s*$/i;

export const NEXUS_INSTALL_HINT =
  "Install nexus-runtime or nexus-router (0.1.x) on PATH, or pass provider_options.binary with an absolute path.";

/** Parse `nexus-runtime 0.1.0 (0878ed5d4fcc)`, `nexus-router 0.1.0`, or bare `0.1.0`. */
export function parseNexusVersion(stdout: string): string | null {
  const m = NEXUS_VERSION_RE.exec(stdout.trim());
  return m?.[1] ?? null;
}

function nexusOs(platform: NodeJS.Platform): Os {
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return "macos";
}

function checkVersion(req: LaunchRequest): string | Refusal {
  const raw = (req as { version?: unknown }).version ?? req.runtime_version;
  if (typeof raw !== "string" || !isReviewedNexusVersion(raw)) {
    const shown = typeof raw === "string" && raw.trim() !== "" ? raw : "unknown";
    return {
      refused: true,
      code: "E_LAUNCH_UNSUPPORTED",
      reason: `NEXUS version ${shown} is outside the reviewed range [${NEXUS_MIN_VERSION}, ${NEXUS_MAX_EXCLUSIVE_VERSION})`,
    };
  }
  return raw;
}

function withReportEnv(spec: NexusLaunchSpec, req: LaunchRequest): NexusLaunchSpec {
  return {
    ...spec,
    env: {
      ...reportEnvironment(req),
      ...spec.env,
    },
  };
}

/** ProviderAdapter wrapper around buildNexusLaunchSpec and buildNexusResumeLaunch. */
export const nexusAdapter: ProviderAdapter = {
  provider: NEXUS_PROVIDER_ID,
  stateMap: {},
  async probe(ctx) {
    const out = await ctx.run([ctx.binary, "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    const version = out?.code === 0 && !out.timedOut ? parseNexusVersion(out.stdout) : null;
    const entry = unknownEntry(NEXUS_PROVIDER_ID, version, ctx.os);
    const matched = version !== null && isReviewedNexusVersion(version);
    const notice = version === null
      ? "NEXUS version probe failed or returned an unreadable version; every capability is unknown and launch is refused."
      : matched
        ? "NEXUS runs with process status only until a verified manifest entry covers hooks and transcripts."
        : `NEXUS version ${version} is outside the reviewed range [${NEXUS_MIN_VERSION}, ${NEXUS_MAX_EXCLUSIVE_VERSION}); every capability is unknown and launch is refused.`;
    return { version, entry, matched, notice };
  },
  launchSpec(req: LaunchRequest, _m: ManifestEntry): LaunchSpec | Refusal {
    const version = checkVersion(req);
    if (typeof version !== "string") return version;
    const spec = buildNexusLaunchSpec({ ...req, version });
    return "refused" in spec ? spec : withReportEnv(spec, req);
  },
  resumeSpec(req: ResumeRequest, _m: ManifestEntry): LaunchSpec | Refusal {
    const version = checkVersion(req);
    if (typeof version !== "string") return version;
    const spec = buildNexusResumeLaunch({ ...req, version });
    return "refused" in spec ? spec : withReportEnv(spec, req);
  },
  normalizeHook() {
    return { rejected: true, reason: "NEXUS lifecycle hooks are not qualified" };
  },
};

export interface NexusBindingOptions {
  /** Daemon environment (PATH/Path, HOME/USERPROFILE, and explicit `env:<VAR>` secret refs). */
  env: Record<string, string | undefined>;
  /** Target platform override (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Optional injected secret broker for `vault:*` / `keychain:*` (or overriding `env:*`). */
  secretBroker?: SecretBroker;
  /** Set false to disallow `env:<VAR>` fallback lookup and require an injected broker. */
  allowEnvSecrets?: boolean;
  /** Optional binary resolver override for tests. */
  resolveBinary?: (given: unknown) => string | null;
  /** Optional probe runner override for tests. */
  runProbe?: ProbeContext["run"];
}

export interface NexusSecretResolveOptions {
  env: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform | undefined;
  secretBroker?: SecretBroker | undefined;
  allowEnvSecrets?: boolean | undefined;
}

function readSecretFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  varName: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") return env[varName];
  const target = varName.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function assertUsableSecret(value: string, ref: string): string {
  if (value.length === 0 || /[\0\r\n]/.test(value)) {
    throw new Error(`NEXUS secret_ref ${ref} resolved to an empty or invalid value`);
  }
  return value;
}

/**
 * Fail-closed spawn-time resolver for NEXUS `secret_ref` env entries.
 * Validates ref syntax and endpoint transport (HTTPS required for remote non-loopback
 * unless `allow_insecure_http` is explicitly true) before touching any broker or env var.
 */
export function resolveNexusSecretRef(
  ref: string,
  context: SecretResolveContext,
  options: NexusSecretResolveOptions,
): string | Promise<string> {
  if (!isValidNexusSecretRef(ref)) {
    // Do not echo the rejected value in case a raw secret was pasted instead of a ref.
    throw new Error("Invalid NEXUS secret_ref format (expected env:<NAME>, vault:<KEY>, or keychain:<KEY>)");
  }

  const endpointValue = context.spec.env["NEXUS_ENDPOINT"];
  if (endpointValue !== undefined && !("literal" in endpointValue)) {
    throw new Error("NEXUS_ENDPOINT must be a literal URL before resolving secret_ref");
  }
  const endpoint = endpointValue === undefined ? NEXUS_DEFAULT_ENDPOINT : endpointValue.literal;
  const endpointProblem = validateNexusEndpoint(endpoint, ref, {
    allowInsecureRemoteHttp: context.allow_insecure_http === true,
  });
  if (endpointProblem !== null) {
    throw new Error(endpointProblem);
  }

  const broker = options.secretBroker ?? context.broker;
  const fallback = (): string => {
    if (ref.startsWith("env:") && options.allowEnvSecrets !== false) {
      const platform = options.platform ?? process.platform;
      const raw = readSecretFromEnv(options.env, ref.slice(4), platform);
      if (raw === undefined) {
        throw new Error(`NEXUS secret_ref ${ref} is not set in environment`);
      }
      return assertUsableSecret(raw, ref);
    }

    throw new Error(
      broker !== undefined
        ? `NEXUS secret_ref ${ref} was not found in the secret broker`
        : `NEXUS secret_ref ${ref} requires a configured secret broker`,
    );
  };

  if (broker !== undefined) {
    const resolved = broker(ref, context);
    if (resolved !== null && resolved !== undefined && typeof (resolved as PromiseLike<unknown>).then === "function") {
      return Promise.resolve(resolved).then((value) => (typeof value === "string" ? assertUsableSecret(value, ref) : fallback()));
    }
    if (typeof resolved === "string") return assertUsableSecret(resolved, ref);
  }

  return fallback();
}

function buildProbeEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["PATH", "Path", "HOME", "USERPROFILE", "SYSTEMROOT", "SystemRoot"]) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function nexusBinding(options: NexusBindingOptions): ProviderBinding {
  const platform = options.platform ?? process.platform;
  return {
    adapter: nexusAdapter,
    async prepare(input) {
      const opts = input.options;
      const given = opts["binary"];
      if (given !== undefined && given !== null && given !== "" && typeof given !== "string") {
        throw new Error("provider_options.binary must be an absolute path string");
      }
      const explicit = typeof given === "string" && given !== "" ? given : undefined;
      const binary = options.resolveBinary
        ? options.resolveBinary(given)
        : resolveNexusBinaryPath({ explicit, env: options.env, platform });
      if (!binary) {
        const hint = installHint(NEXUS_PROVIDER_ID, platform) ?? NEXUS_INSTALL_HINT;
        throw new Error(
          explicit !== undefined
            ? `NEXUS binary ${explicit} is not a valid executable path. ${hint}`
            : `nexus is not installed (${NEXUS_BINARY_NAMES.join(" / ")}). ${hint}`,
        );
      }

      const probeEnv = buildProbeEnv(options.env);
      const probe = await nexusAdapter.probe({
        os: nexusOs(platform),
        binary,
        run: options.runProbe ?? ((argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env: probeEnv })),
      });

      const request: Record<string, unknown> = {
        binary,
        runtime_version: probe.version,
        // Never let a failed probe fall back to a default version inside buildNexusLaunchSpec.
        version: probe.version ?? "",
      };
      for (const key of ["endpoint", "api_key_secret_ref", "model", "prompt", "instructions"] as const) {
        const value = opts[key];
        if (typeof value === "string") request[key] = value;
      }
      if (typeof opts["allow_insecure_http"] === "boolean") {
        request["allow_insecure_http"] = opts["allow_insecure_http"];
      }
      if (typeof opts["model_summary"] === "string" || opts["model_summary"] === null) {
        request["model_summary"] = opts["model_summary"];
      }
      if (Array.isArray(opts["argv"]) && opts["argv"].every((a) => typeof a === "string")) {
        request["argv"] = [...(opts["argv"] as string[])];
      }

      return {
        entry: probe.entry,
        version: probe.version,
        request,
      };
    },
    resolveSecret: (ref, context) =>
      resolveNexusSecretRef(ref, context, {
        env: options.env,
        platform,
        secretBroker: options.secretBroker,
        allowEnvSecrets: options.allowEnvSecrets,
      }),
  };
}
