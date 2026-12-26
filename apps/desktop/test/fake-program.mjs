// A small Windows program file, made byte by byte, for pe-imports.test.mjs and package-windows.test.mjs
// (KWB-17). It has the header, one section and the two lists of DLLs, and cannot run.
export const SECTION = 0x1000, RAW = 0x400;

/** A small but complete program file with the given import and delay-load tables, and version details such as { ProductName: "x" }. */
export function program({ imports = [], delayed = [], machine = 0x8664, wide = true, delayFlag = 1, details = {} } = {}) {
  const bytes = Buffer.alloc(0x1400);
  bytes.write("MZ", 0);
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write("PE\0\0", 0x80, "latin1");
  bytes.writeUInt16LE(machine, 0x84);
  bytes.writeUInt16LE(1, 0x86); // one section
  const optional = 0x98, tables = optional + (wide ? 112 : 96), optionalSize = tables - optional + 16 * 8;
  bytes.writeUInt16LE(optionalSize, 0x94);
  bytes.writeUInt16LE(wide ? 0x20b : 0x10b, optional);
  bytes.writeUInt32LE(RAW, optional + 60);
  bytes.writeUInt32LE(16, tables - 4);
  const section = optional + optionalSize;
  bytes.write(".rdata", section);
  bytes.writeUInt32LE(0x1000, section + 8);
  bytes.writeUInt32LE(SECTION, section + 12);
  bytes.writeUInt32LE(0x1000, section + 16);
  bytes.writeUInt32LE(RAW, section + 20);
  let names = 0x800;
  const name = (text) => {
    const address = SECTION + names;
    bytes.write(`${text}\0`, RAW + names, "latin1");
    names += text.length + 1;
    return address;
  };
  if (imports.length) {
    bytes.writeUInt32LE(SECTION, tables + 8);
    imports.forEach((dll, i) => bytes.writeUInt32LE(name(dll), RAW + i * 20 + 12));
  }
  if (delayed.length) {
    bytes.writeUInt32LE(SECTION + 0x400, tables + 13 * 8);
    delayed.forEach((dll, i) => {
      bytes.writeUInt32LE(delayFlag, RAW + 0x400 + i * 32);
      bytes.writeUInt32LE(name(dll), RAW + 0x400 + i * 32 + 4);
    });
  }
  const data = 0xc00;
  let at = RAW + data;
  for (const [key, text] of Object.entries(details)) {
    // As in a real file: each text starts at a multiple of four bytes.
    at += bytes.write(`${key}\0`, at, "utf16le");
    at += at % 4;
    at += bytes.write(`${text}\0`, at, "utf16le");
    at += at % 4;
  }
  if (Object.keys(details).length) {
    // The resources as Windows keeps them: a folder for the kind (16, the version details), in it one for the
    // name, in that one for the language, and at its end where the bytes are.
    const tree = 0xb00, folder = (offset, id, to) => {
      bytes.writeUInt16LE(1, RAW + tree + offset + 14);
      bytes.writeUInt32LE(id, RAW + tree + offset + 16);
      bytes.writeUInt32LE(to, RAW + tree + offset + 20);
    };
    bytes.writeUInt32LE(SECTION + tree, tables + 2 * 8);
    folder(0, 16, 0x80000000 + 0x18);
    folder(0x18, 1, 0x80000000 + 0x30);
    folder(0x30, 0x409, 0x48);
    bytes.writeUInt32LE(SECTION + data, RAW + tree + 0x48);
    bytes.writeUInt32LE(at - RAW - data, RAW + tree + 0x4c);
  }
  return { bytes, tables, section };
}
