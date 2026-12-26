// Native Gemini CLI binding (KAI-218). Uses the real provider home; never copies credentials or
// writes the user's settings, trust or hooks.
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { geminiAdapter } from "@kairos/providers";
import { probeRun } from "./codex.js";
import { providerPath } from "./copilot.js";
import type { ProviderBinding } from "./pipeline.js";
import { providerBinary } from "./resolve-binary.js";

/** Gemini's settings text without `//` and block comments (it parses settings with strip-json-comments). */
export function stripJsonComments(text: string): string {
  let out = ""; let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === "\\") { out += text[i + 1] ?? ""; i++; } else if (c === "\"") inString = false;
    } else if (c === "\"") { inString = true; out += c; }
    else if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; }
    else if (c === "/" && text[i + 1] === "*") { const end = text.indexOf("*/", i + 2); i = end < 0 ? text.length : end + 1; out += " "; }
    else out += c;
  }
  return out;
}

/** A settings file's object, or null. Nonblocking and regular-file only, so a FIFO never stalls the daemon. */
function readSettings(path: string): Record<string, unknown> | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1_048_576) return null;
    const value: unknown = JSON.parse(stripJsonComments(readFileSync(fd, "utf8")));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Gemini skips a system settings file unless it and every folder above it are root-owned and not group or world writable. */
function rootSecured(path: string): boolean {
  try {
    for (let p = path; ; p = dirname(p)) {
      const s = statSync(p);
      if (s.uid !== 0 || (s.mode & 0o022) !== 0) return false;
      if (dirname(p) === p) return true;
    }
  } catch {
    return false;
  }
}

const fileNames = (settings: Record<string, unknown> | null): string[] | undefined => {
  const context = settings?.["context"];
  const value = typeof context === "object" && context !== null && !Array.isArray(context) ? (context as Record<string, unknown>)["fileName"] : undefined;
  if (typeof value === "string") return [value];
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value as string[] : undefined;
};

/**
 * Gemini's system settings overrides kairosd has, absolute paths only. The binding forwards them, so
 * Gemini reads the same files Kairos picked the context file name from.
 */
const systemSettingsEnv = (env: Record<string, string | undefined>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const k of ["GEMINI_CLI_SYSTEM_SETTINGS_PATH", "GEMINI_CLI_SYSTEM_DEFAULTS_PATH"]) { const v = env[k]; if (v && isAbsolute(v)) out[k] = v; }
  return out;
};

/**
 * The `context.fileName` Gemini 0.73 will use for this worktree, read only: system settings win, then
 * the worktree's own (Kairos trusts the worktree for the run), then the user's, then system defaults.
 * Null when none sets it (Gemini reads GEMINI.md).
 */
export function geminiContextFileNames(providerHome: string, cwd: string, env: Record<string, string | undefined>): string[] | null {
  const paths = systemSettingsEnv(env);
  const system = paths["GEMINI_CLI_SYSTEM_SETTINGS_PATH"] ?? "/Library/Application Support/GeminiCli/settings.json";
  const defaults = paths["GEMINI_CLI_SYSTEM_DEFAULTS_PATH"] ?? join(dirname(system), "system-defaults.json");
  const user = join(providerHome, "settings.json");
  const workspace = isAbsolute(cwd) ? join(cwd, ".gemini", "settings.json") : null;
  const ordered = [rootSecured(system) ? system : null, workspace !== user ? workspace : null, user, rootSecured(defaults) ? defaults : null];
  for (const path of ordered) {
    if (path === null) continue;
    const names = fileNames(readSettings(path));
    if (names !== undefined) return names;
  }
  return null;
}

export interface GeminiBindingOptions {
  env: Record<string, string | undefined>;
  resolveBinary?: (given: unknown) => string;
}
export function geminiBinding(options: GeminiBindingOptions): ProviderBinding {
  return { adapter: geminiAdapter, async prepare(input) {
    const binary = (options.resolveBinary ?? (given => providerBinary("gemini", given, options.env)))(input.options["binary"]);
    const configuredHome = options.env["GEMINI_CLI_HOME"];
    if (configuredHome !== undefined && !isAbsolute(configuredHome)) throw new Error("GEMINI_CLI_HOME must be an absolute path");
    // GEMINI_CLI_HOME stands in for the home folder; Gemini keeps its data in `.gemini` below it.
    const providerHome = join(resolve(configuredHome ?? options.env["HOME"] ?? homedir()), ".gemini");
    const env: Record<string, string> = {};
    for (const k of ["HOME", "PATH"]) if (options.env[k] !== undefined) env[k] = options.env[k]!;
    // Gemini is a Node script: its `env node` must find Node beside the binary or in the usual places.
    const path = providerPath(binary, options.env);
    env["PATH"] = path;
    // The version probe runs in a scratch home, so it never registers projects in the user's.
    const scratch = mkdtempSync(join(tmpdir(), "kairos-gemini-probe-"));
    let probe;
    try {
      probe = await geminiAdapter.probe({ os: "macos", binary, run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env: { ...env, GEMINI_CLI_HOME: scratch } }) });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    return { entry: probe.entry, version: probe.version, provider_home: providerHome,
      request: { binary, runtime_version: probe.version, context_file_names: geminiContextFileNames(providerHome, input.cwd, options.env) },
      env: { PATH: { literal: path }, ...(configuredHome !== undefined ? { GEMINI_CLI_HOME: { literal: resolve(configuredHome) } } : {}),
        ...Object.fromEntries(Object.entries(systemSettingsEnv(options.env)).map(([k, v]) => [k, { literal: v }])) },
    };
  } };
}
