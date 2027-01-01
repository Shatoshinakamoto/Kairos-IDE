// NEXUS (nexus-runtime / nexus-router 0.1.x) daemon launch binding for pipeline P1.
// Wraps @kairos/providers' pure translation functions (buildNexusLaunchSpec,
// buildNexusResumeLaunch, resolveNexusBinaryPath) without fabricating manifest facts:
// until a verified manifest entry covers hooks/transcripts, probe returns unknownEntry
// (process status only, Rule 1 / Rule 2).
import {
  NEXUS_BINARY_NAMES,
  NEXUS_MAX_EXCLUSIVE_VERSION,
  NEXUS_MIN_VERSION,
  NEXUS_PROVIDER_ID,
  PROBE_TIMEOUT_MS,
  buildNexusLaunchSpec,
  buildNexusResumeLaunch,
  isReviewedNexusVersion,
  reportEnvironment,
  resolveNexusBinaryPath,
  unknownEntry,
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
import type { ProviderBinding } from "./pipeline.js";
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
  /** Daemon environment (PATH/Path, HOME/USERPROFILE) used for binary lookup and version probe. */
  env: Record<string, string | undefined>;
  /** Target platform override (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Optional binary resolver override for tests. */
  resolveBinary?: (given: unknown) => string | null;
  /** Optional probe runner override for tests. */
  runProbe?: ProbeContext["run"];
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
  };
}
