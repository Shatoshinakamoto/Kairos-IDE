// Opens a file for reading without following a link at its path, on every system. Added in this fork on
// 2026-12-26 (KWB-08).
//
// macOS and Linux have O_NOFOLLOW for this. Windows does not: Node's constant is undefined there, "undefined"
// counts as 0 in `flags | O_NOFOLLOW`, and the open silently follows the link.
//
// Inputs: a path another program could have changed: an agent's artifact, a provider's transcript.
// Outputs: an open file descriptor, or an error with the code macOS and Linux give (ELOOP).
// SECURITY: link following (CWE-59) and a swap between check and use (CWE-367). Not covered on any system:
// hard links, and links in the folders above.
// Used by artifacts.ts here and by the transcript readers of @kairos/providers, which read synchronously. Its twin
// for asynchronous reads and writes, with the longer explanation, is packages/context/src/open-no-follow.ts; the two
// packages do not depend on each other. Dependencies: node: modules only. Only the package's main entry
// exports this, which the browser build never imports (it takes the small entries like ./host).
import { closeSync, constants, fstatSync, lstatSync, openSync, type BigIntStats } from "node:fs";

/** How often a file that changed while it was opened is tried again. A writer that replaces files by rename needs 1. */
const TRIES = 5;

/**
 * True when the open file is the one its path names, and that path is no link. Both need `bigint: true`:
 * file numbers on Windows are longer than a JavaScript number holds exactly.
 */
export function isSameFile(named: BigIntStats, opened: BigIntStats): boolean {
  return !named.isSymbolicLink() && named.dev === opened.dev && named.ino === opened.ino;
}

/**
 * Opens `path` for reading. It does not wait when the path is a FIFO, so check that the descriptor is a regular file.
 * The caller closes the descriptor.
 * @param noFollow for tests only: 0 takes the way of Windows on a system that has O_NOFOLLOW
 * @throws ELOOP for a link, or when the file kept changing while it was opened; otherwise what `openSync` throws
 */
export function openReadNoFollowSync(path: string, noFollow: number = constants.O_NOFOLLOW ?? 0): number {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
  if (noFollow !== 0) return openSync(path, flags | noFollow);
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    // SECURITY: looked at before the open, so a link is not even opened: its target could be a pipe, or a
    // server on the network that Windows would sign in to (CWE-59, CWE-522).
    const named = lstatSync(path, { bigint: true });
    if (named.isSymbolicLink()) break;
    const fd = openSync(path, flags);
    try {
      // SECURITY: the open resolved the path again; a link put there in between leads to another file (CWE-367).
      if (isSameFile(named, fstatSync(fd, { bigint: true }))) return fd;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    closeSync(fd);
    // Not only an attacker does this: a writer that renames a new file into place looks the same. Look again.
  }
  throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, open '${path}'`), { code: "ELOOP", syscall: "open", path });
}
