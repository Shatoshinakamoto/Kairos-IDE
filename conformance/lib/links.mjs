// Links for tests that ask "is a link refused here?", on every system. Added in this fork on 2026-12-26 (KWB-08).
//
// macOS and Linux let everyone make links. Windows lets an account make a link to a FILE only with a right
// that most accounts lack (administrator, or Developer Mode); Wine makes no links at all. There a stand-in
// takes the place of the link, so the program's own check still runs instead of being skipped. A junction
// (a link to a FOLDER) needs no right on Windows, so real ones are used for folders.
//
// Inputs: paths in a test's own folder. Outputs: a link, or the stand-in, until the test ends.
// Only tests import this. Dependencies: node: modules.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, parse, resolve, sep } from "node:path";

/** path (resolved, lower case) -> { target, ino } of every stand-in that is in place; `ino` is null for a folder. */
const standIns = new Map();
const key = (path) => resolve(String(path)).toLowerCase();
let restore = null;

/**
 * Puts a link to the file `target` at `path`, or the stand-in where this account cannot make one.
 * @param {{ after(fn: () => void): void }} t the test's context
 * @param {string} target a full path; the file may be missing (then only a real link works)
 * @param {string} path
 * @returns {boolean} true for a real link
 */
export function plantLink(t, target, path) {
  if (makeLink(target, path, "file")) return true;
  standInLink(t, target, path);
  return false;
}

/**
 * Makes a real link and answers whether it is there.
 * @throws anything but "this Windows account cannot make links"
 */
function makeLink(target, path, type) {
  try {
    fs.symlinkSync(target, path, type);
  } catch (error) {
    if (process.platform !== "win32" || error.code === "EEXIST") throw error;
    return false;
  }
  // Asked again: Wine says yes to a link to a file and then has nothing at the path.
  return fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/**
 * What a program on Windows sees of a link, without one: opening the path opens the target (a hard link
 * does that), while lstat and realpath tell the truth about a link. Ends when the path holds something else.
 */
export function standInLink(t, target, path) {
  fs.linkSync(target, path);
  register(t, path, { target: resolve(target), ino: fs.statSync(path, { bigint: true }).ino });
}

function register(t, path, entry) {
  if (standIns.size === 0) patch();
  standIns.set(key(path), entry);
  t.after(() => {
    standIns.delete(key(path));
    if (standIns.size === 0) restore?.();
  });
}

/** Replaces the functions of node:fs that can tell a link from a file, for every module of this process. */
function patch() {
  const { lstatSync, realpathSync } = fs;
  const { lstat, realpath } = fs.promises;
  const standInAt = (path) => {
    const found = standIns.get(key(path));
    if (found === undefined || found.ino === null) return null;
    const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return now?.ino === found.ino ? found : null;
  };
  const follow = (path) => {
    for (const [from, { target, ino }] of standIns) if (ino === null && `${key(path)}${sep}`.startsWith(from + sep)) return resolve(target, `.${resolve(String(path)).slice(from.length)}`);
    return standInAt(path)?.target ?? path;
  };
  /** The same answer as a link: another file number and the link type. */
  const asLink = (path, stat) => {
    if (stat === undefined || standInAt(path) === null) return stat;
    const link = Object.assign(Object.create(Object.getPrototypeOf(stat)), stat);
    const big = typeof stat.ino === "bigint", type = fs.constants.S_IFMT, value = fs.constants.S_IFLNK;
    link.mode = big ? (stat.mode & ~BigInt(type)) | BigInt(value) : (stat.mode & ~type) | value;
    link.ino = big ? stat.ino + 1n : stat.ino + 1;
    link.nlink = big ? 1n : 1;
    return link;
  };
  fs.lstatSync = (path, options) => asLink(path, lstatSync(path, options));
  fs.promises.lstat = async (path, options) => asLink(path, await lstat(path, options));
  fs.realpathSync = Object.assign((path, options) => realpathSync(follow(path), options), { native: (path, options) => realpathSync.native(follow(path), options) });
  fs.promises.realpath = async (path, options) => realpath(follow(path), options);
  syncBuiltinESMExports();
  restore = () => {
    Object.assign(fs, { lstatSync, realpathSync });
    Object.assign(fs.promises, { lstat, realpath });
    syncBuiltinESMExports();
    restore = null;
  };
}

/**
 * Puts a link to the folder `target` at `path`: a junction on Windows, which needs no right.
 * @returns {boolean} false where the system makes none (Wine)
 */
export function plantFolderLink(target, path) {
  fs.mkdirSync(dirname(path), { recursive: true });
  return makeLink(target, path, "junction");
}

/**
 * Windows only: puts a junction to the folder `target` at `path` that names the volume by its id. Node's lstat
 * does not call that one a link. Where the system makes none, a plain folder stands in whose real path is `target`.
 * @returns {boolean} true for a real junction
 */
export function plantHiddenJunction(t, target, path) {
  const drive = parse(resolve(target)).root;
  try {
    const volume = execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "mountvol.exe"), [drive, "/L"], { encoding: "utf8", windowsHide: true }).trim();
    fs.symlinkSync(volume + resolve(target).slice(drive.length), path, "junction");
    return true;
  } catch { /* Wine: no mountvol, no junctions. */ }
  fs.mkdirSync(path);
  register(t, path, { target: resolve(target), ino: null });
  return false;
}
