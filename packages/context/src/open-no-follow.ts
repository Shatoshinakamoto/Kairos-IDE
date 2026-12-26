// Opens a file without following a link at its path, on every system. Added in this fork on 2026-12-26 (KWB-08).
//
// macOS and Linux have O_NOFOLLOW for this. Windows does not: Node's constant is undefined there, "undefined"
// counts as 0 in `flags | O_NOFOLLOW`, and the open silently follows the link. Two more things differ on
// Windows: O_EXCL follows a link whose target does not exist yet and creates that target (the same behaviour
// as in CVE-2025-0913 for Go), and lstat does not call every junction a link (see `leavesRoot`).
//
// Inputs: a path that another program could have changed, for example a scope file an agent may write.
// Outputs: an open handle, or an error with the code macOS and Linux give (ELOOP, or EEXIST for O_EXCL).
// SECURITY: link following (CWE-59) and a swap between check and use (CWE-367). Not covered on any system:
// hard links, and links in the folders above; for those see `checkPath` and `leavesRoot`.
// Used by this package and by kairosd. Its twin for synchronous reads is packages/domain/src/open-no-follow.ts;
// the two packages do not depend on each other. Dependencies: node: modules only, so not for the browser.
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { relative } from "node:path";

/** Undefined on Windows, whatever Node's types say. */
const NO_FOLLOW: number = constants.O_NOFOLLOW ?? 0;
/** How often a file that changed while it was opened is tried again. A writer that replaces files by rename needs 1. */
const TRIES = 5;

function refusal(code: "ELOOP" | "EEXIST", path: string): NodeJS.ErrnoException {
  const text = code === "ELOOP" ? "too many symbolic links encountered" : "file already exists";
  return Object.assign(new Error(`${code}: ${text}, open '${path}'`), { code, syscall: "open", path });
}

/**
 * True when the open file is the one its path names, and that path is no link. Both need `bigint: true`:
 * file numbers on Windows are longer than a JavaScript number holds exactly.
 */
export function isSameFile(named: BigIntStats, opened: BigIntStats): boolean {
  return !named.isSymbolicLink() && named.dev === opened.dev && named.ino === opened.ino;
}

/**
 * `open(path, flags, mode)` from node:fs/promises that refuses a link at `path` itself.
 * @param flags the numeric flags, without O_NOFOLLOW
 * @param noFollow for tests only: 0 takes the way of Windows on a system that has O_NOFOLLOW
 * @throws ELOOP for a link, or when the file kept changing while it was opened; EEXIST with O_EXCL when
 *   anything is at the path, a link included; otherwise what `open` throws
 */
export async function openNoFollow(path: string, flags: number, mode = 0o600, noFollow = NO_FOLLOW): Promise<FileHandle> {
  if (noFollow !== 0) return open(path, flags | noFollow, mode);
  const { O_CREAT, O_EXCL, O_TRUNC } = constants;
  const creates = (flags & O_CREAT) !== 0;
  const exclusive = creates && (flags & O_EXCL) !== 0;
  for (let attempt = 0; attempt < TRIES; attempt += 1) {
    // SECURITY: looked at before the open, so a link is not even opened: its target could be a pipe, or a
    // server on the network that Windows would sign in to (CWE-59, CWE-522).
    const before = await entryAt(path);
    if (before !== null && exclusive) throw refusal("EEXIST", path);
    if (before?.isSymbolicLink()) throw refusal("ELOOP", path);
    // A file that exists is opened, one that does not is created with O_EXCL: never "whatever is there by
    // then". O_TRUNC waits until the check below has passed, or it would empty the wrong file.
    const how = (before === null ? (creates ? flags | O_EXCL : flags) : flags & ~O_CREAT) & ~O_TRUNC;
    let handle;
    try {
      handle = await open(path, how, mode);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Made or removed by someone else since the look above.
      if (creates && !exclusive && code === (before === null ? "EEXIST" : "ENOENT")) continue;
      throw error;
    }
    try {
      // SECURITY: the open resolved the path again. If a link was put there in between, the handle is another
      // file than the one looked at (CWE-367). Nothing was read or written yet.
      const named = before ?? (await lstat(path, { bigint: true }));
      if (isSameFile(named, await handle.stat({ bigint: true }))) {
        if ((flags & O_TRUNC) !== 0) await handle.truncate(0);
        return handle;
      }
    } catch (error) {
      await handle.close();
      throw error;
    }
    await handle.close();
    if (exclusive) break;
    // Not only an attacker does this: a writer that renames a new file into place looks the same. Look again.
  }
  throw refusal("ELOOP", path);
}

async function entryAt(path: string): Promise<BigIntStats | null> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * True when `folder`, a path below `root`, really lies elsewhere: outside of `root`, or at another place in it,
 * so that one task's folder cannot stand for another's. Only Windows needs this, after a walk that found no link: Node's lstat calls a junction a link only when its target starts with a drive
 * letter (libuv, fs__readlink_handle). A junction to `\\?\Volume{...}\...` looks like a plain folder, and
 * every account may make one without any right. The real path of the system shows where it leads.
 * SECURITY: CWE-59. Answers false on other systems, where lstat reports every link.
 * @param folder must exist
 * @param real for tests only
 */
export async function leavesRoot(root: string, folder: string, real: ((path: string) => Promise<string>) | null = process.platform === "win32" ? realpath : null): Promise<boolean> {
  if (real === null) return false;
  let top: string;
  try {
    top = await real(root);
  } catch {
    return false; // A volume without a drive letter or folder gives no real paths: nothing to compare with.
  }
  let way: string;
  try {
    way = relative(top, await real(folder));
  } catch {
    return true;
  }
  // Windows gives the names as they are on the disk, which can be in other case than the ones asked for.
  return way.toLowerCase() !== relative(root, folder).toLowerCase();
}
