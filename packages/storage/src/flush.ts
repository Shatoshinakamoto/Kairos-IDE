// Added in this fork on 2026-12-26 (KWB-08): one place that makes a finished file or folder durable.
// Inputs:  paths inside the support folder that the callers built themselves; nothing from a request.
// Outputs: none. An error is passed on, so a backup or restore that is not on the disk counts as failed.
// Why it exists: two copies of this opened the file read-only. macOS and Linux allow a flush through
// such a handle, Windows refuses it (FlushFileBuffers needs write access), so there every backup failed
// and no database could be upgraded.
// Security: fails closed; a backup is never reported before it is flushed (NIST SP 800-53 CP-9).
import { closeSync, fsyncSync, openSync } from "node:fs";

function flush(path: string, flags: "r" | "r+"): void {
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Flushes a finished file. "r+" gives the write access that Windows asks for and changes no byte. */
export function flushFile(path: string): void {
  flush(path, "r+");
}

/** Makes a new or renamed entry of `dir` durable. */
export function flushFolder(dir: string): void {
  // Windows refuses to flush a folder (EPERM); NTFS journals the rename itself.
  if (process.platform === "win32") return;
  flush(dir, "r");
}
