// Running Tectonic (KAI-122 lane I; the maintainer 2026-12-04 approved it as a native dependency).
// kairosd is TypeScript, so Tectonic is an external process, never a linked crate. Each run:
//
// - uses `--untrusted` (shell escape and every other known-insecure feature off, whatever the
//   document asks for) and never passes `-Z shell-escape`;
// - runs under a macOS sandbox profile (sandbox-exec) that may read the root, Tectonic's cache and
//   system files but nothing else in the user's home or temp folders, and may write only the run's
//   private output folder and Tectonic's cache. So a document cannot `\input{/Users/.../secret}`
//   into its PDF, and nothing is ever written into the agent's worktree or the task folder;
// - is killed with its whole process group after the time limit;
// - keeps at most OUTPUT_CAPTURE_BYTES of stdout and stderr (the tail).
//
// Tectonic downloads its TeX bundle files on first use (network), into its cache
// (~/Library/Caches/TectonicProject.Tectonic by default; TECTONIC_CACHE_DIR is passed explicitly
// so the sandbox can name it). Later runs read the cache only.
import { spawn } from "node:child_process";
import { access, constants, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { signalTree } from "../process-tree.js";

/** Bytes of stdout plus stderr kept per run (the tail); TeX transcripts can be long. */
export const OUTPUT_CAPTURE_BYTES = 1024 * 1024;

/**
 * Where Homebrew and the usual installers put tectonic; launchd's PATH has none of them.
 * SECURITY: Windows gets no Unix folder. There `/usr/local/bin` is a folder on the current drive, which another
 * account may be able to create and fill with programs (CWE-426, as SYSTEM_DIRS in launch/resolve-binary.ts).
 */
export const TECTONIC_FALLBACK_DIRS = [...(process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin"]), join(homedir(), ".cargo", "bin")];

export function defaultTectonicCacheDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return join(homedir(), "Library", "Caches", "TectonicProject.Tectonic");
  if (platform === "win32") return join(process.env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local"), "TectonicProject", "Tectonic");
  return join(process.env["XDG_CACHE_HOME"] || join(homedir(), ".cache"), "Tectonic");
}

async function executable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds the tectonic binary: `explicit` (KAIROS_TECTONIC) when set, else the first `tectonic` on
 * PATH, else the fallback folders. Null when there is none; the caller reports tectonic_missing.
 */
export async function findTectonic({ explicit = process.env["KAIROS_TECTONIC"], path = process.env["PATH"] ?? "", fallback = TECTONIC_FALLBACK_DIRS }: { explicit?: string | undefined; path?: string; fallback?: readonly string[] } = {}): Promise<string | null> {
  if (explicit !== undefined && explicit !== "") return isAbsolute(explicit) && (await executable(explicit)) ? explicit : null;
  const dirs = [...path.split(delimiter).filter((dir) => dir !== "" && isAbsolute(dir)), ...fallback];
  for (const dir of dirs) {
    const candidate = join(dir, process.platform === "win32" ? "tectonic.exe" : "tectonic");
    if (await executable(candidate)) return candidate;
  }
  return null;
}

export type RunResult = {
  /** Exit code, or null when a signal ended the run. */
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** stdout then stderr interleaved in arrival order, the tail when longer than the cap. */
  output: string;
  outputTruncated: boolean;
  durationMs: number;
  /** spawn itself failed (ENOENT, EACCES): nothing ran. */
  spawnError: string | null;
};

export type RunOptions = {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  captureBytes?: number;
  now?: () => number;
};

/** Runs a process in its own group, keeps the output tail, and kills the group at the time limit. */
export function runBounded(options: RunOptions): Promise<RunResult> {
  const now = options.now ?? Date.now;
  const cap = options.captureBytes ?? OUTPUT_CAPTURE_BYTES;
  const started = now();
  return new Promise((resolve) => {
    let chunks: Buffer[] = [];
    let kept = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const keep = (chunk: Buffer): void => {
      chunks.push(chunk);
      kept += chunk.length;
      if (kept > cap * 2) {
        const all = Buffer.concat(chunks);
        chunks = [all.subarray(all.length - cap)];
        kept = cap;
        truncated = true;
      }
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null, spawnError: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let all = Buffer.concat(chunks);
      if (all.length > cap) {
        all = all.subarray(all.length - cap);
        truncated = true;
      }
      resolve({ code, signal, timedOut, output: all.toString("utf8"), outputTruncated: truncated, durationMs: Math.max(0, now() - started), spawnError });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (error) {
      const e = error as NodeJS.ErrnoException;
      resolve({ code: null, signal: null, timedOut: false, output: "", outputTruncated: false, durationMs: 0, spawnError: e.code ?? e.message });
      return;
    }
    const kill = (): void => {
      if (child.pid === undefined) return;
      try {
        signalTree(child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    child.on("error", (error: NodeJS.ErrnoException) => finish(null, null, error.code ?? error.message));
    child.on("close", (code, signal) => finish(code, signal, null));
  });
}

/** A path for a sandbox profile string: backslashes and quotes escaped. */
const sbString = (path: string): string => `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export type SandboxPaths = {
  /** Folders the run may read (the root, Tectonic's install folder). */
  read: readonly string[];
  /** Folders the run may read and write (its output folder, Tectonic's cache). */
  write: readonly string[];
  /** Folders whose contents are hidden unless listed above (home, temp folders, other volumes). */
  hide: readonly string[];
};

/**
 * The sandbox-exec profile. Later rules win, so the order is: allow everything (Tectonic needs
 * the network for bundle downloads, system libraries and fonts), deny every write, deny reads
 * under the hidden folders, then allow the run's own folders back.
 */
export function sandboxProfile(paths: SandboxPaths): string {
  const subpaths = (list: readonly string[]): string => list.map((path) => `(subpath ${sbString(path)})`).join(" ");
  // Reading a hidden folder's own entry (not its contents) is needed to walk into an allowed child.
  const literals = (list: readonly string[]): string => list.map((path) => `(literal ${sbString(path)})`).join(" ");
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${subpaths(paths.write)} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`,
  ];
  if (paths.hide.length > 0) {
    lines.push(`(deny file-read* ${subpaths(paths.hide)})`);
    const ancestors = new Set<string>();
    for (const allowed of [...paths.read, ...paths.write]) {
      for (const hidden of paths.hide) {
        const rel = relative(hidden, allowed);
        if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
        let at = hidden;
        ancestors.add(at);
        for (const part of rel.split(sep).slice(0, -1)) {
          at = join(at, part);
          ancestors.add(at);
        }
      }
    }
    lines.push(`(allow file-read* ${subpaths([...paths.read, ...paths.write])}${ancestors.size > 0 ? ` ${literals([...ancestors])}` : ""})`);
  }
  return `${lines.join("\n")}\n`;
}

/** Folders whose contents a compile never needs: the user's files and every temp folder. */
export async function defaultHiddenFolders(): Promise<string[]> {
  const out = new Set<string>();
  for (const path of [homedir(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders", "/Volumes"]) {
    try {
      out.add(await realpath(path));
    } catch {
      // Not on this machine.
    }
  }
  return [...out];
}

/** The folder a binary's install lives in: Homebrew's Cellar keg, or the binary's own folder. */
export async function installFolder(binary: string): Promise<string> {
  const real = await realpath(binary).catch(() => binary);
  const parent = dirname(real);
  return parent.endsWith(`${sep}bin`) ? dirname(parent) : parent;
}
