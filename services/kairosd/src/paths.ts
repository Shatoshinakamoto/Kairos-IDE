// Per-user locations from M13 section 5 and M1 sections 2 and 4.1.
// Code may be tested on macOS only, but it must not assume macOS, so every
// platform branch is written out even where Phase 0 never exercises it.
import { homedir } from "node:os";
import { join } from "node:path";
import { PIPE_PREFIX, SUPPORT_FOLDER, UNIX_FOLDER } from "@kairos/domain/fork-identity";

export const MAX_SOCKET_PATH_BYTES = 100;

export type Layout = {
  support: string;
  run: string;
  logs: string;
  lock: string;
  epoch: string;
  installId: string;
  kspToken: string;
  ptyToken: string;
  sessions: string;
  crashCount: string;
  cleanStop: string;
  fault: string;
  log: string;
  /** Directory that holds the KSP socket; it gets the same 0700 rule as run/. */
  endpointDir: string | null;
};

export function defaultSupport(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === "darwin") {
    return join(homedir(), "Library", "Application Support", SUPPORT_FOLDER);
  }
  if (platform === "win32") {
    return join(env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local"), SUPPORT_FOLDER);
  }
  return join(env["XDG_DATA_HOME"] || join(homedir(), ".local", "share"), UNIX_FOLDER);
}

export function layoutFor(support: string): Layout {
  const run = join(support, "run");
  return {
    support,
    run,
    logs: join(support, "logs"),
    lock: join(run, "kairosd.lock"),
    epoch: join(run, "coordinator.epoch"),
    installId: join(run, "install.id"),
    kspToken: join(run, "ksp.token"),
    ptyToken: join(run, "pty.token"),
    sessions: join(run, "spike-sessions.json"),
    crashCount: join(run, "kairosd.crash-count"),
    cleanStop: join(run, "kairosd.clean-stop"),
    fault: join(run, "kairosd.fault"),
    log: join(support, "logs", "kairosd.log"),
    endpointDir: null,
  };
}

/**
 * M1 section 4.1. Linux prefers $XDG_RUNTIME_DIR/<UNIX_FOLDER> when it is set, and an
 * explicit support override (tests, drills) always keeps the endpoint under it.
 * Naming the default folder is not an override: the service unit passes it as
 * `--support`, and a CLI without flags must look in the same place (KAI-240).
 */
export function kspEndpoint(
  layout: Layout,
  installId: string,
  { platform = process.platform, env = process.env, supportOverridden = false } = {},
): { path: string; dir: string | null } {
  if (platform === "win32") {
    return { path: `\\\\.\\pipe\\${PIPE_PREFIX}-ksp-${installId}`, dir: null };
  }
  const elsewhere = supportOverridden && layout.support !== defaultSupport(platform, env);
  if (platform === "linux" && env["XDG_RUNTIME_DIR"] && !elsewhere) {
    const dir = join(env["XDG_RUNTIME_DIR"], UNIX_FOLDER);
    return { path: join(dir, "ksp.sock"), dir };
  }
  return { path: join(layout.run, "ksp.sock"), dir: layout.run };
}

export function ptyEndpoint(layout: Layout, installId: string, { platform = process.platform, env = process.env, supportOverridden = false } = {}): string {
  const ksp = kspEndpoint(layout, installId, { platform, env, supportOverridden });
  if (platform === "win32") {
    return `\\\\.\\pipe\\${PIPE_PREFIX}-pty-${installId}`;
  }
  return join(ksp.dir ?? layout.run, "pty.sock");
}
