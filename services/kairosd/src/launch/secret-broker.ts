// Daemon launch-time secret broker wiring per-project VaultService lookups (`vault:<KEY>`)
// and an optional OS-keychain lookup adapter (`keychain:<KEY>`).
//
// Security boundaries:
// - Only `desktop` and `cli` launches may resolve `vault:<KEY>` or `keychain:<KEY>` (`remote`,
//   `peer`, `hook`, and missing roles fail closed without touching the vault or keychain).
// - `vault:<KEY>` delegates strictly to `VaultService.readForLaunch`, which verifies that the
//   launching task belongs to `project_id` and records an `exec` / `exec_denied` audit entry.
// - `env:<NAME>` returns `null` so provider bindings handle explicit env lookup with their own
//   endpoint/allowEnvSecrets guards.
// - Values are never logged, echoed in error messages, or stored.
import { execFile } from "node:child_process";
import type { VaultService } from "../vault/service.js";
import type { SecretBroker } from "./pipeline.js";

/** Dedicated macOS Keychain service name for `keychain:<KEY>` launch secret refs. */
export const DAEMON_SECRET_KEYCHAIN_SERVICE = "io.github.haelyra.kairos.secret";

const KEYCHAIN_ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SECURITY_ITEM_NOT_FOUND = 44;
const KEYCHAIN_TIMEOUT_MS = 10_000;
const ALLOWED_LAUNCH_ROLES = new Set(["desktop", "cli"]);

export type OsKeychainRunner = (
  bin: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ code: number | string | null; stdout: string; timedOut: boolean }>;

export type OsKeychainReader = (key: string) => Promise<string | null>;

export interface OsKeychainReaderOptions {
  platform?: NodeJS.Platform;
  service?: string;
  bin?: string;
  timeoutMs?: number;
  run?: OsKeychainRunner;
}

const defaultKeychainRunner: OsKeychainRunner = (bin, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(bin, [...args], { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error === null) {
        resolve({ code: 0, stdout: String(stdout), timedOut: false });
        return;
      }
      const failed = error as unknown as { code?: number | string; killed?: boolean; signal?: string | null };
      resolve({
        code: failed.code ?? null,
        stdout: "",
        timedOut: failed.killed === true || Boolean(failed.signal),
      });
    });
  });

/**
 * Reads a `keychain:<KEY>` entry from the OS keychain on macOS using `/usr/bin/security`
 * (no shell, dedicated service name). Returns `null` when absent, when `security` is missing,
 * or on hosts without built-in OS keychain support (Windows/Linux).
 */
export function createOsKeychainReader(options: OsKeychainReaderOptions = {}): OsKeychainReader {
  const platform = options.platform ?? process.platform;
  const service = options.service ?? DAEMON_SECRET_KEYCHAIN_SERVICE;
  const bin = options.bin ?? "/usr/bin/security";
  const timeoutMs = options.timeoutMs ?? KEYCHAIN_TIMEOUT_MS;
  const run = options.run ?? defaultKeychainRunner;

  return async (key) => {
    if (!KEYCHAIN_ACCOUNT_RE.test(key)) return null;
    if (platform !== "darwin") return null;
    const result = await run(bin, ["find-generic-password", "-s", service, "-a", key, "-w"], timeoutMs);
    if (result.timedOut) {
      throw new Error("OS keychain lookup timed out");
    }
    if (result.code === 0) {
      const value = result.stdout.trim();
      return value.length > 0 ? value : null;
    }
    if (result.code === SECURITY_ITEM_NOT_FOUND || result.code === "ENOENT") {
      return null;
    }
    throw new Error(`OS keychain lookup failed (exit ${String(result.code)})`);
  };
}

export interface LaunchSecretBrokerOptions {
  /** Lazily supplies the daemon's VaultService (null if unavailable -> fail closed). */
  vault: () => Pick<VaultService, "readForLaunch"> | null;
  /** Optional OS-keychain lookup adapter for `keychain:<KEY>` (defaults to createOsKeychainReader()). */
  keychain?: OsKeychainReader;
}

/**
 * Builds the daemon's async per-project `SecretBroker` for `LaunchRuntime` / `LaunchPipeline`.
 * Returns `null` for `env:<NAME>` and missing entries so callers fail closed cleanly.
 */
export function createLaunchSecretBroker(options: LaunchSecretBrokerOptions): SecretBroker {
  const keychain = options.keychain ?? createOsKeychainReader();

  return async (ref, context) => {
    if (ref.startsWith("vault:")) {
      if (context.client_role === null || context.client_role === undefined || !ALLOWED_LAUNCH_ROLES.has(context.client_role)) {
        throw new Error(`secret_ref ${ref} is only allowed for desktop or cli launches`);
      }
      const vault = options.vault();
      if (vault === null) return null;
      if (typeof context.project_id !== "string" || context.project_id.length === 0) return null;
      if (typeof context.task_id !== "string" || context.task_id.length === 0) return null;
      const key = ref.slice("vault:".length);
      return vault.readForLaunch({
        project_id: context.project_id,
        task_id: context.task_id,
        key,
        client_role: context.client_role,
        agent_id: context.agent_id ?? null,
        task_key: context.task_key ?? null,
      });
    }

    if (ref.startsWith("keychain:")) {
      if (context.client_role === null || context.client_role === undefined || !ALLOWED_LAUNCH_ROLES.has(context.client_role)) {
        throw new Error(`secret_ref ${ref} is only allowed for desktop or cli launches`);
      }
      const key = ref.slice("keychain:".length);
      return keychain(key);
    }

    // Leave `env:<NAME>` to the provider binding's env lookup and fail closed on unknown schemes.
    return null;
  };
}
