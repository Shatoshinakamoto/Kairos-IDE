// Unpacks the two ZIP files a Windows build needs: the official Node archive (KWB-10) and the installer
// builder NSIS (KWB-11). Why not `tar`: the tar that comes with Windows reads ZIP files, the one that Git
// for Windows brings does not, and PATH decides which of them runs. This reader is the same on every
// system, so what is tested in the cloud is what runs on the PC.
//
// Inputs: the bytes of an archive that the caller has already compared with its pinned SHA-256.
// Outputs: files below one folder.
// Trust boundary: the archive. The hash comes first; the checks here are the second line.
// SECURITY: no entry can leave the folder (CWE-22), sizes and the number of entries are limited (CWE-409),
//   every position is checked against the file's length (CWE-125), and each file is compared with its
//   checksum. Links, encryption and ZIP64 are refused, because neither archive uses them.
// Dependencies: Node's own zlib.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";

const END = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;
const MAX_ENTRIES = 20_000;
/** The largest file in either archive is node.exe with about 90 MB. */
const MAX_FILE = 256 * 1024 * 1024;

/**
 * Whether an entry's name stays inside the folder on every system.
 * @param {string} name with "/", as ZIP files write it; a folder ends with "/"
 */
export function safeName(name) {
  const parts = name.replace(/\/$/, "").split("/");
  // SECURITY: an allow list of characters, so that no drive, no "\", no control character and no ":" gets through (CWE-22).
  return parts.every((part) => /^[A-Za-z0-9 ._()+@,'~&-]+$/.test(part) && part !== "." && part !== ".." && !/[. ]$/.test(part));
}

/**
 * Lists the archive.
 * @param {Buffer} bytes the whole archive
 * @returns {{ name: string, folder: boolean, size: number, read: () => Buffer }[]}
 * @throws {Error} when the archive is broken or uses something refused here
 */
export function readZip(bytes) {
  const broken = (why) => new Error(`cannot read the ZIP file: ${why}`);
  const at = (offset, length) => {
    if (offset < 0 || offset + length > bytes.length) throw broken(`position ${offset} is outside the file`);
    return offset;
  };
  // The end record is the last thing in the file, except for a comment of up to 65,535 bytes.
  let end = bytes.length - 22;
  while (end >= 0 && end > bytes.length - 22 - 0x10000 && bytes.readUInt32LE(end) !== END) end -= 1;
  if (end < 0 || bytes.readUInt32LE(end) !== END) throw broken("no end record");
  const count = bytes.readUInt16LE(end + 10);
  let next = bytes.readUInt32LE(end + 16);
  if (count === 0xffff || next === 0xffffffff) throw broken("ZIP64 is not supported");
  if (count > MAX_ENTRIES) throw broken(`${count} entries`);
  const entries = [], seen = new Set();
  for (let i = 0; i < count; i += 1) {
    at(next, 46);
    if (bytes.readUInt32LE(next) !== CENTRAL) throw broken("a damaged list of files");
    const flags = bytes.readUInt16LE(next + 8), method = bytes.readUInt16LE(next + 10), checksum = bytes.readUInt32LE(next + 16);
    const packed = bytes.readUInt32LE(next + 20), size = bytes.readUInt32LE(next + 24);
    const nameLength = bytes.readUInt16LE(next + 28), more = bytes.readUInt16LE(next + 30) + bytes.readUInt16LE(next + 32);
    const unixMode = bytes.readUInt32LE(next + 38) >>> 16, local = bytes.readUInt32LE(next + 42);
    at(next + 46, nameLength + more);
    const name = bytes.toString("utf8", next + 46, next + 46 + nameLength);
    next += 46 + nameLength + more;
    if (!safeName(name)) throw broken(`unsafe file name ${JSON.stringify(name)}`);
    // Windows does not tell "A" from "a": the second file would replace the first.
    if (seen.has(name.toLowerCase())) throw broken(`${name} is there twice`);
    seen.add(name.toLowerCase());
    if (flags & 1) throw broken(`${name} is encrypted`);
    if ((unixMode & 0o170000) === 0o120000) throw broken(`${name} is a link`); // CWE-59
    if (size > MAX_FILE) throw broken(`${name} has ${size} bytes`);
    const read = () => {
      at(local, 30);
      if (bytes.readUInt32LE(local) !== LOCAL) throw broken(`${name} is damaged`);
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      at(start, packed);
      const data = bytes.subarray(start, start + packed);
      // SECURITY: maxOutputLength stops a small entry that would unpack to far more than it says (CWE-409).
      const plain = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: Math.max(size, 1) }) : null;
      if (!plain) throw broken(`${name} uses packing method ${method}`);
      if (plain.length !== size || crc32(plain) !== checksum) throw broken(`${name} does not match its checksum`);
      return plain;
    };
    entries.push({ name, folder: name.endsWith("/"), size, read });
  }
  return entries;
}

/**
 * Writes files of an archive below a folder.
 * @param {Buffer} bytes the archive
 * @param {string} out the folder; it is created
 * @param {{ only?: string[] }} [options] only: the names wanted. One that is missing is an error. Default: all
 * @returns {string[]} the names written
 */
export function unzip(bytes, out, { only } = {}) {
  const files = readZip(bytes).filter((entry) => !entry.folder && (!only || only.includes(entry.name)));
  const missing = (only ?? []).filter((name) => !files.some((entry) => entry.name === name));
  if (missing.length) throw new Error(`the ZIP file does not hold ${missing.join(", ")}`);
  for (const { name, read } of files) {
    const path = join(out, ...name.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, read());
  }
  return files.map((entry) => entry.name);
}
