// Process-table access for the session tree (M2 section 7.6). On Unix the tree
// is every process whose controlling terminal is the session's PTY, plus
// descendants found by parent walk. Windows uses a parent walk (Phase P: P.2).
import { execFile } from "node:child_process";

export type ProcRow = { pid: number; ppid: number; pgid: number; tty: string; zombie: boolean };

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) {
        reject(error);
      } else {
        resolve(stdout);
      }
    });
  });
}

// Every session's tree walk shares one snapshot: concurrent callers join the read in
// flight, and a result is reused for SNAPSHOT_TTL_MS. Thirty terminating sessions polling
// every 50 ms would otherwise start hundreds of ps processes.
const SNAPSHOT_TTL_MS = 25;
let inflight: Promise<ProcRow[]> | null = null;
let cached: { at: number; rows: ProcRow[] } | null = null;

export function processTable(): Promise<ProcRow[]> {
  if (cached !== null && performance.now() - cached.at < SNAPSHOT_TTL_MS) {
    return Promise.resolve(cached.rows);
  }
  if (inflight === null) {
    const started = performance.now();
    inflight = readProcessTable()
      .then((rows) => {
        cached = { at: started, rows };
        return rows;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

async function readProcessTable(): Promise<ProcRow[]> {
  if (process.platform === "win32") {
    const out = await run("powershell.exe", [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId)\" }",
    ]);
    return out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        return { pid: pid as number, ppid: ppid as number, pgid: 0, tty: "", zombie: false };
      });
  }
  const out = await run("ps", ["-A", "-o", "pid=,ppid=,pgid=,tty=,stat="]);
  const rows: ProcRow[] = [];
  for (const line of out.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5) {
      continue;
    }
    rows.push({
      pid: Number(parts[0]),
      ppid: Number(parts[1]),
      pgid: Number(parts[2]),
      tty: parts[3] as string,
      zombie: (parts[4] as string).startsWith("Z"),
    });
  }
  return rows;
}

export async function ttyOf(pid: number): Promise<string | null> {
  if (process.platform === "win32") {
    return null;
  }
  try {
    const tty = (await run("ps", ["-o", "tty=", "-p", String(pid)])).trim();
    return tty === "" || tty.startsWith("?") ? null : tty;
  } catch {
    return null;
  }
}

/**
 * Live (non-zombie) members of a session tree.
 *
 * Pass `tty` only while the session's terminal device is still its own
 * (Session.deviceHeld): a freed macOS device goes straight to the next openpty,
 * and a match by name would then take in another session's processes. The
 * `rootPid` matches outlive the root by kernel rule: XNU forkproc never hands out
 * a PID that is still a process, zombie, process group ID, or session ID, so a
 * stranger can match only after the allocator wraps through PID_MAX (99,999)
 * back to `rootPid` within one walk window (grace plus 1 s). Documented, not
 * guarded, as in the Rust host (procs.rs).
 */
export function sessionTree(table: readonly ProcRow[], rootPid: number, tty: string | null, exclude: number): number[] {
  // SECURITY: without a real number there is no session to look for. On Windows 0 is the parent of the system's own processes (CWE-20).
  if (!(rootPid > 0)) return [];
  const members = new Set<number>();
  for (const row of table) {
    if (row.pid === rootPid || (tty !== null && row.tty === tty) || row.pgid === rootPid) {
      members.add(row.pid);
    }
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of table) {
      if (!members.has(row.pid) && members.has(row.ppid)) {
        members.add(row.pid);
        grew = true;
      }
    }
  }
  const live = new Set(table.filter((row) => !row.zombie).map((row) => row.pid));
  members.delete(exclude);
  return [...members].filter((pid) => live.has(pid)).sort((a, b) => a - b);
}

export function signalAll(pids: readonly number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    // SECURITY: 0 means "this program" on Windows and "my own group" elsewhere, so the host would end itself and every terminal (CWE-20).
    if (!(pid > 0)) continue;
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

export function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    return;
  }
  try {
    process.kill(-pgid, signal);
  } catch {
    // Group already empty.
  }
}
