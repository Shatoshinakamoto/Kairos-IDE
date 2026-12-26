// Private-file helpers for M1 sections 2 to 4: every file 0600, every
// directory 0700, atomic replace for state that must never be half-written.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { replaceFileSync } from "@kairos/domain";
import { makeFolderPrivate } from "./windows-acl.js";

export class StartupError extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message: string) {
    super(message);
    this.exitCode = exitCode;
  }
}

export const EXIT = { clean: 0, alreadyRunning: 20, endpointUnsafe: 21, dataError: 22, internal: 70 } as const;

const POSIX = process.platform !== "win32";

export function writeFileAtomic(path: string, data: string): void {
  const temp = join(dirname(path), `.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  replaceFileSync(temp, path, { longest: 80 });
}

/**
 * M1 section 4.2 step 1: the directory must be owned by this user, mode 0700,
 * and not a symlink. A missing directory is created 0700. Otherwise exit 21.
 */
export function ensurePrivateDir(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  verifyPrivateDir(path);
}

export function verifyPrivateDir(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    throw new StartupError(EXIT.endpointUnsafe, `${path} is a symlink`);
  }
  if (!stat.isDirectory()) {
    throw new StartupError(EXIT.endpointUnsafe, `${path} is not a directory`);
  }
  if (!POSIX) {
    // Modes mean nothing here; the support folder's access list protects it.
    return;
  }
  if (stat.uid !== process.getuid?.()) {
    throw new StartupError(EXIT.endpointUnsafe, `${path} is owned by uid ${stat.uid}, not ${process.getuid?.()}`);
  }
  if ((stat.mode & 0o777) !== 0o700) {
    throw new StartupError(EXIT.endpointUnsafe, `${path} has mode ${(stat.mode & 0o777).toString(8)}, not 700`);
  }
}

function verifyPrivateFile(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new StartupError(EXIT.endpointUnsafe, `${path} is not a regular file`);
  }
  if (POSIX && (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)) {
    throw new StartupError(EXIT.endpointUnsafe, `${path} must be owned by this user with mode 600`);
  }
}

/**
 * Reads a hex secret, creating it on first run (M1 sections 4.1 and 4.4).
 * The file holds the hex string with no trailing newline (M2 section 3).
 */
export function readOrCreateSecret(path: string, bytes: number): string {
  const pattern = new RegExp(`^[0-9a-f]{${bytes * 2}}$`);
  try {
    const fd = openSync(path, "wx", 0o600);
    try {
      writeSync(fd, randomBytes(bytes).toString("hex"));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error;
    }
  }
  verifyPrivateFile(path);
  const value = readFileSync(path, "utf8");
  if (!pattern.test(value)) {
    throw new StartupError(EXIT.dataError, `${path} does not hold ${bytes * 2} lowercase hex characters`);
  }
  return value;
}

/** Windows only: private by access list, which every file inside inherits (windows-acl.ts). */
export function protectSupportFolder(path: string): void {
  try {
    makeFolderPrivate(path);
  } catch (error) {
    throw new StartupError(EXIT.endpointUnsafe, (error as Error).message);
  }
}

/** Constant-time comparison (M1 section 4.4). Length differences also fail. */
export function tokenMatches(expected: string, presented: unknown): boolean {
  if (typeof presented !== "string") {
    return false;
  }
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  // Compare equal-length buffers so timing does not depend on the presented value.
  const padded = Buffer.alloc(a.length);
  b.copy(padded, 0, 0, Math.min(a.length, b.length));
  return timingSafeEqual(a, padded) && a.length === b.length;
}
