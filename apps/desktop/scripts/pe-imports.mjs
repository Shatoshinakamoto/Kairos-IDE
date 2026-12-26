// Reads which DLLs a Windows program asks for, straight from the file (KWB-17). A clean Windows 11 has
// no Visual C++ runtime, so a program that needs VCRUNTIME140.dll would not start there. The package
// scripts read every program they ship and stop when one asks for a DLL that Windows does not bring.
//
// Inputs: the bytes of an .exe, .dll or .node file, or a folder. Outputs: the DLL names per file, and problems.
// Trust boundary: the bytes. Some of the files are third-party builds (Node, better-sqlite3).
// SECURITY: every offset in the file is checked against the file's length before it is used, and every
//   loop has a limit, so a broken or prepared file ends in an error, never in a wrong answer
//   (CWE-125, CWE-190, CWE-835, NIST SI-10).
// Limit: it sees the DLLs that the file names itself (import and delay-load tables). A DLL that a
//   program loads later by name (LoadLibrary) is not in these tables.
// Dependencies: none, on purpose. Format: https://learn.microsoft.com/windows/win32/debug/pe-format
import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

/** The processor types a file can be for, by the number in its header. */
const MACHINES = { 0x8664: "x64", 0x14c: "x86", 0xaa64: "arm64" };
const MAX_SECTIONS = 96; // the Windows loader's own limit
const MAX_IMPORTS = 512;
const MAX_NAME = 256;
const IMPORT_TABLE = 1, RESOURCE_TABLE = 2, DELAY_IMPORT_TABLE = 13;
const MAX_ENTRIES = 4096;
const VERSION_RESOURCE = 16; // RT_VERSION

/** Reads numbers and names from the file, and refuses every position outside it. */
class Reader {
  constructor(bytes) {
    this.bytes = bytes;
  }
  /** SECURITY: the one place that decides whether a position is inside the file (CWE-125). */
  check(offset, length) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset + length > this.bytes.length) throw new Error(`broken program file: position ${offset} is outside the file`);
    return offset;
  }
  u16(offset) { return this.bytes.readUInt16LE(this.check(offset, 2)); }
  u32(offset) { return this.bytes.readUInt32LE(this.check(offset, 4)); }
  /** A DLL's name: printable ASCII that ends with a zero byte. */
  name(offset) {
    this.check(offset, 1);
    const end = this.bytes.subarray(offset, offset + MAX_NAME).indexOf(0);
    const text = end < 0 ? "" : this.bytes.toString("latin1", offset, offset + end);
    // SECURITY: the name goes into messages and is compared with a list, so only plain file names pass (CWE-117).
    if (!/^[A-Za-z0-9_.+-]+$/.test(text)) throw new Error("broken program file: a DLL name is not a file name");
    return text;
  }
}

/** Whether the bytes start as every Windows program does ("MZ"). */
export const isWindowsProgram = (bytes) => bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a;

/** The parts of a program's header that the readers below need. Throws when it is not a Windows program. */
function layout(bytes) {
  const file = new Reader(bytes);
  if (!isWindowsProgram(bytes)) throw new Error("not a Windows program");
  const header = file.u32(0x3c);
  if (file.u32(header) !== 0x00004550) throw new Error("not a Windows program: no PE header");
  const machine = file.u16(header + 4);
  const sectionCount = file.u16(header + 6);
  const optionalSize = file.u16(header + 20);
  const optional = header + 24;
  const magic = file.u16(optional);
  if (magic !== 0x10b && magic !== 0x20b) throw new Error("not a Windows program: unknown header form");
  if (sectionCount === 0 || sectionCount > MAX_SECTIONS) throw new Error(`broken program file: ${sectionCount} sections`);
  const wide = magic === 0x20b;
  const headersSize = file.u32(optional + 60);
  const tableCount = file.u32(optional + (wide ? 108 : 92));
  const tables = optional + (wide ? 112 : 96);

  const sections = [];
  for (let i = 0; i < sectionCount; i += 1) {
    const at = optional + optionalSize + i * 40;
    sections.push({ virtualSize: file.u32(at + 8), address: file.u32(at + 12), rawSize: file.u32(at + 16), raw: file.u32(at + 20) });
  }
  /** Turns an address in memory into a position in the file. */
  const position = (address) => {
    if (address < headersSize) return address;
    const section = sections.find((s) => address >= s.address && address - s.address < Math.max(s.virtualSize, s.rawSize));
    // The part of a section after rawSize is zeros in memory and not in the file.
    if (!section || address - section.address >= section.rawSize) throw new Error("broken program file: a table is outside every section");
    return section.raw + (address - section.address);
  };
  return { file, machine, optional, optionalSize, tableCount, tables, position };
}

/**
 * Reads one program file.
 * @param {Buffer} bytes the whole file
 * @returns {{ machine: string, imports: string[], delayed: string[] }} the processor it is for, the DLLs
 *   Windows loads before it starts, and those it loads at first use. Names as written in the file.
 * @throws {Error} when the file is not a Windows program or its tables point outside it
 */
export function readProgram(bytes) {
  const { file, machine, optional, optionalSize, tableCount, tables, position } = layout(bytes);
  /** The names in one table. Each entry has `size` bytes, with the name's address at `nameAt`. An entry without a name ends the table. */
  const names = (index, size, nameAt, entryCheck = () => {}) => {
    if (index >= tableCount) return [];
    // SECURITY: a header that promises more tables than it holds could hide its DLLs from this check.
    if ((index + 1) * 8 > optionalSize - (tables - optional)) throw new Error("broken program file: the header is too short for its tables");
    const address = file.u32(tables + index * 8);
    if (address === 0) return [];
    const start = position(address), found = [];
    for (let i = 0; ; i += 1) {
      if (i > MAX_IMPORTS) throw new Error("broken program file: an import table without an end");
      const at = start + i * size, name = file.u32(at + nameAt);
      if (name === 0) return [...new Map(found.map((dll) => [dll.toLowerCase(), dll])).values()];
      entryCheck(at);
      found.push(file.name(position(name)));
    }
  };
  return {
    machine: MACHINES[machine] ?? `0x${machine.toString(16)}`,
    imports: names(IMPORT_TABLE, 20, 12),
    delayed: names(DELAY_IMPORT_TABLE, 32, 4, (at) => {
      // Bit 0 says that the entry holds addresses relative to the program, as every linker since 2002 writes.
      if ((file.u32(at) & 1) === 0) throw new Error("unsupported program file: old form of delay loading");
    }),
  };
}

/**
 * The bytes of the version details (the resource of kind RT_VERSION), or null when the file is not a program or has none.
 * The resources are a tree of three levels: kind, name, language. The depth is fixed, so no file can make this run without end.
 * @param {Buffer} bytes the whole file
 * @returns {Buffer | null}
 * @throws {Error} when the tree points outside the file
 */
function versionDetails(bytes) {
  if (!isWindowsProgram(bytes)) return null;
  const { file, tableCount, optional, optionalSize, tables, position } = layout(bytes);
  if (RESOURCE_TABLE >= tableCount) return null;
  if ((RESOURCE_TABLE + 1) * 8 > optionalSize - (tables - optional)) throw new Error("broken program file: the header is too short for its tables");
  const address = file.u32(tables + RESOURCE_TABLE * 8);
  if (address === 0) return null;
  const root = position(address);
  /** Where the entry that `wanted` picks points to: [position, is it a folder], or null. */
  const follow = (folder, wanted) => {
    const count = file.u16(folder + 12) + file.u16(folder + 14);
    if (count > MAX_ENTRIES) throw new Error("broken program file: too many resources");
    for (let i = 0; i < count; i += 1) {
      const at = folder + 16 + i * 8;
      if (!wanted(file.u32(at))) continue;
      const to = file.u32(at + 4);
      return [root + (to % 0x80000000), to >= 0x80000000];
    }
    return null;
  };
  const kind = follow(root, (id) => id === VERSION_RESOURCE);
  const named = kind?.[1] ? follow(kind[0], () => true) : null;
  const language = named?.[1] ? follow(named[0], () => true) : null;
  if (!language || language[1]) return null;
  const at = position(file.u32(language[0])), length = file.u32(language[0] + 4);
  file.check(at, length);
  return bytes.subarray(at, at + length);
}

/**
 * One text of a program's version details, which Windows shows under "Properties", such as "ProductName".
 * @param {Buffer} bytes the whole file
 * @param {string} name
 * @returns {string | null} null when the program does not say it
 */
export function versionText(bytes, name) {
  // SECURITY: only the version details are searched. The same words stand elsewhere in a program too: a real
  // Microsoft build holds a text "ProductVersion" long before them (seen on a real PC, 2026-12-26).
  const details = versionDetails(bytes);
  if (details === null) return null;
  // The name ends with a zero, then come zeros up to the next multiple of four bytes, then the text and a zero.
  const key = Buffer.from(`${name}\0`, "utf16le"), at = details.indexOf(key);
  if (at < 0) return null;
  const rest = details.toString("utf16le", at + key.length, at + key.length + 2 * MAX_NAME).replace(/^\0/, "");
  const end = rest.indexOf("\0");
  return end > 0 ? rest.slice(0, end) : null;
}

/**
 * Why Windows would refuse to start this program although it has every DLL, or null. comctl32.dll exists twice in
 * Windows. A program gets version 6, the one with TaskDialogIndirect, only when its manifest asks for it.
 * Otherwise it ends at once with 0xc0000139, before any code of ours could say why (seen on a real PC, 2026-12-26).
 * @param {Buffer} bytes the whole file
 * @returns {string | null}
 */
export function manifestProblem(bytes) {
  if (!bytes.includes("TaskDialogIndirect", 0, "latin1")) return null;
  const at = bytes.indexOf('name="Microsoft.Windows.Common-Controls"', 0, "latin1");
  return at >= 0 && /version="6\.0\.0\.0"/.test(bytes.toString("latin1", Math.max(0, at - MAX_NAME), at + MAX_NAME)) ? null
    : "calls TaskDialogIndirect, but has no manifest for version 6 of the Common Controls, so Windows would not start it";
}

/**
 * The DLLs that belong to Windows 11 itself, among those our programs ask for. Checked against real
 * files on 2026-12-26. The C runtime of Windows is ucrtbase and api-ms-win-crt-*. VCRUNTIME140 and
 * MSVCP140 belong to Visual Studio and are deliberately missing here.
 * Adding a name: only a DLL that Windows 11 installs in System32 by default.
 */
export const WINDOWS_DLLS = new Set([
  "advapi32", "bcrypt", "bcryptprimitives", "combase", "comctl32", "comdlg32", "crypt32", "dbghelp", "dwmapi", "gdi32", "imm32", "iphlpapi",
  "kernel32", "msvcrt", "ntdll", "ole32", "oleaut32", "propsys", "psapi", "rpcrt4", "shell32", "shlwapi", "ucrtbase", "user32", "userenv", "uxtheme", "version",
  "winmm", "ws2_32",
].map((name) => `${name}.dll`));
/** API sets: names that Windows itself maps to its own DLLs. */
const API_SET = /^(api|ext)-ms-win-[a-z0-9-]+\.dll$/;

/**
 * The DLLs of a program that Windows does not bring.
 * @param {{ imports: string[], delayed: string[] }} program from readProgram
 * @param {string[]} [own] further names that are fine for this file, such as "node.exe" for an addon
 * @returns {string[]}
 */
export function foreignDlls({ imports, delayed }, own = []) {
  const known = new Set(own.map((name) => name.toLowerCase()));
  return [...imports, ...delayed].filter((name) => {
    const lower = name.toLowerCase();
    return !WINDOWS_DLLS.has(lower) && !API_SET.test(lower) && !known.has(lower);
  });
}

/** Every file under a folder that is a Windows program by name or by content, relative to it with "/". Links are not followed. */
export function windowsProgramsUnder(root) {
  const found = [];
  const walk = (dir, base) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name), name = `${base}${entry.name}`;
      if (entry.isDirectory()) walk(path, `${name}/`);
      else if (entry.isFile()) {
        // By content too: a program under another name would otherwise not be read.
        const head = Buffer.alloc(2), handle = openSync(path, "r");
        try { readSync(handle, head, 0, 2, 0); } finally { closeSync(handle); }
        if (/\.(exe|dll|node)$/i.test(entry.name) || isWindowsProgram(head)) found.push(name);
      }
    }
  };
  walk(root, "");
  return found.sort();
}

/**
 * Reads every program under a folder. Each must be for x64 and ask only for DLLs of Windows itself.
 * @param {string} root the folder
 * @param {{ own?: string[] }} [options] own: DLLs that lie beside the program and are shipped with it
 * @returns {{ programs: { path: string, imports: string[], delayed: string[] }[], problems: string[] }}
 */
export function checkPrograms(root, { own = [] } = {}) {
  const programs = [], problems = [];
  for (const path of windowsProgramsUnder(root)) {
    try {
      const { machine, imports, delayed } = readProgram(readFileSync(join(root, path)));
      programs.push({ path, imports, delayed });
      if (machine !== "x64") problems.push(`${path}: built for ${machine}, not x64`);
      // An addon asks for node.exe, which is the program that loads it.
      const foreign = foreignDlls({ imports, delayed }, [...own, ...(path.endsWith(".node") ? ["node.exe"] : [])]);
      if (foreign.length) problems.push(`${path}: needs ${foreign.join(", ")}, which Windows does not bring`);
    } catch (error) {
      problems.push(`${path}: ${error.message}`);
    }
  }
  return { programs, problems };
}
