// The reader of DLL lists (KWB-17): right answers for good files, an error for every broken one, and a
// stop for a program that needs the Visual C++ runtime. The files are made here, byte by byte.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkPrograms, foreignDlls, manifestProblem, readProgram, versionText, WINDOWS_DLLS, windowsProgramsUnder } from "../scripts/pe-imports.mjs";
import { program, RAW, SECTION } from "./fake-program.mjs";

test("both forms of a program file give their DLLs", () => {
  for (const wide of [true, false]) {
    const { bytes } = program({ wide, machine: wide ? 0x8664 : 0x14c, imports: ["KERNEL32.dll", "USER32.dll", "KERNEL32.dll"], delayed: ["node.exe"] });
    assert.deepEqual(readProgram(bytes), { machine: wide ? "x64" : "x86", imports: ["KERNEL32.dll", "USER32.dll"], delayed: ["node.exe"] });
  }
  assert.deepEqual(readProgram(program().bytes), { machine: "x64", imports: [], delayed: [] });
});

test("the version details of a program are read, and a file without them says nothing", () => {
  const { bytes } = program({ details: { FileDescription: "F", ProductName: "Kairos Fork Drill two", ProductVersion: "0.0.1-drill.1", Empty: "" } });
  assert.equal(versionText(bytes, "ProductName"), "Kairos Fork Drill two");
  assert.equal(versionText(bytes, "ProductVersion"), "0.0.1-drill.1");
  for (const name of ["Empty", "CompanyName"]) assert.equal(versionText(bytes, name), null, name);
  assert.equal(versionText(Buffer.from("ProductName\0", "utf16le"), "ProductName"), null, "cut off");
  // What a build with Microsoft's tools showed: the words stand in the program also before the version details.
  const decoy = Buffer.from("ProductVersion\0another text\0", "utf16le");
  decoy.copy(bytes, RAW + 0x900);
  assert.equal(versionText(bytes, "ProductVersion"), "0.0.1-drill.1", "only the version details count");
  assert.equal(versionText(program().bytes, "ProductVersion"), null, "no version details");
});

test("a program that calls TaskDialogIndirect needs the manifest for version 6 of the Common Controls", () => {
  const manifest = readFileSync(new URL("../src-tauri/windows/app-manifest.xml", import.meta.url));
  const calls = Buffer.from("q\0TaskDialogIndirect\0");
  assert.equal(manifestProblem(Buffer.from("nothing of the kind")), null);
  assert.match(manifestProblem(calls), /would not start it/);
  assert.equal(manifestProblem(Buffer.concat([calls, manifest])), null, "the manifest that build.rs puts in");
  assert.match(manifestProblem(Buffer.concat([calls, Buffer.from(manifest.toString().replace("6.0.0.0", "5.82.0.0"))])), /would not start it/);
});

test("only DLLs that Windows brings are accepted", () => {
  const foreign = (...imports) => foreignDlls({ imports, delayed: [] });
  assert.deepEqual(foreign("KERNEL32.dll", "ucrtbase.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "API-MS-WIN-CORE-SYNCH-L1-2-0.DLL"), []);
  assert.deepEqual(foreign("VCRUNTIME140.dll", "MSVCP140.dll", "VCRUNTIME140_1.dll", "WebView2Loader.dll", "libgcc_s_seh-1.dll"), ["VCRUNTIME140.dll", "MSVCP140.dll", "VCRUNTIME140_1.dll", "WebView2Loader.dll", "libgcc_s_seh-1.dll"]);
  assert.deepEqual(foreignDlls({ imports: [], delayed: ["evil.dll"] }), ["evil.dll"], "a DLL that is loaded late counts too");
  assert.deepEqual(foreignDlls({ imports: ["node.exe"], delayed: [] }, ["node.exe"]), []);
  for (const name of WINDOWS_DLLS) assert.doesNotMatch(name, /vcruntime|msvcp|concrt|vcomp|mfc/i);
});

test("a broken or prepared file ends in an error", () => {
  assert.throws(() => readProgram(Buffer.alloc(0)), /not a Windows program/);
  assert.throws(() => readProgram(Buffer.from("MZ")), /outside the file/);
  assert.throws(() => readProgram(Buffer.from("#!/bin/sh\n")), /not a Windows program/);
  const change = (edit, options = { imports: ["KERNEL32.dll"], delayed: ["node.exe"] }) => {
    const made = program(options);
    edit(made);
    return () => readProgram(made.bytes);
  };
  assert.throws(change(({ bytes }) => bytes.writeUInt32LE(0xfffffff0, 0x3c)), /outside the file/);
  assert.throws(change(({ bytes }) => bytes.writeUInt16LE(0, 0x86)), /0 sections/);
  assert.throws(change(({ bytes }) => bytes.writeUInt16LE(0xffff, 0x86)), /65535 sections/);
  assert.throws(change(({ bytes }) => bytes.writeUInt16LE(0x107, 0x98)), /unknown header form/);
  assert.throws(change(({ bytes }) => bytes.writeUInt16LE(112, 0x94)), /too short for its tables/, "a hidden table is not an empty one");
  assert.throws(change(({ bytes, tables }) => bytes.writeUInt32LE(0x7fffffff, tables + 8)), /outside every section/);
  assert.throws(change(({ bytes }) => bytes.writeUInt32LE(0xfffffff0, RAW + 12)), /outside every section/);
  assert.throws(change(({ bytes, section }) => bytes.writeUInt32LE(0xffffff00, section + 20)), /outside the file/);
  assert.throws(change(({ bytes }) => bytes.write("..\\x\n", RAW + 0x800, "latin1")), /not a file name/);
  assert.throws(change(() => {}, { delayed: ["a.dll"], delayFlag: 0 }), /old form/);
});

test("a table without an end is refused", () => {
  const { bytes, section } = program({ imports: ["KERNEL32.dll"] });
  // A bigger file in which every entry names a DLL.
  const large = Buffer.alloc(0x8000);
  bytes.copy(large, 0, 0, RAW);
  large.writeUInt32LE(0x7c00, section + 8);
  large.writeUInt32LE(0x7c00, section + 16);
  large.write("a.dll\0", RAW + 0x7000, "latin1");
  for (let at = 0; at + 20 <= 0x7000; at += 20) large.writeUInt32LE(SECTION + 0x7000, RAW + at + 12);
  assert.throws(() => readProgram(large), /without an end/);
});

test("no cut or changed file crashes the reader or runs without end", () => {
  const { bytes } = program({ imports: ["KERNEL32.dll", "USER32.dll"], delayed: ["node.exe"] });
  const read = (data) => {
    try { readProgram(data); } catch (error) { assert.match(error.message, /program/, error.stack); }
  };
  for (let length = 0; length < bytes.length; length += 7) read(bytes.subarray(0, length));
  // A fixed series instead of real chance, so that a failure can be repeated.
  let seed = 20261226;
  const next = (limit) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
  for (let round = 0; round < 3000; round += 1) {
    const copy = Buffer.from(bytes);
    for (let i = 0; i < 4; i += 1) copy[next(round % 2 ? 0x200 : copy.length)] = next(256);
    read(copy);
  }
});

test("broken version details end in an error or in no answer", () => {
  const made = () => program({ details: { ProductVersion: "1.2.3" } });
  const change = (edit) => { const { bytes, tables } = made(); edit(bytes, tables); return () => versionText(bytes, "ProductVersion"); };
  assert.equal(versionText(made().bytes, "ProductVersion"), "1.2.3");
  assert.throws(change((bytes, tables) => bytes.writeUInt32LE(0xfffffff0, tables + 16)), /outside every section/);
  assert.throws(change((bytes) => bytes.writeUInt16LE(0xffff, RAW + 0xb00 + 14)), /too many resources/);
  assert.throws(change((bytes) => bytes.writeUInt32LE(0x7fffffff, RAW + 0xb00 + 0x4c)), /outside the file/);
  assert.equal(change((bytes) => bytes.writeUInt32LE(0x80000000, RAW + 0xb00 + 0x30 + 20))(), null, "a folder where the bytes should be");
});

test("every program of a folder is read, also one with another name", (t) => {
  const root = mkdtempSync(join(tmpdir(), "kairos-pe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "deep/er"), { recursive: true });
  writeFileSync(join(root, "app.exe"), program({ imports: ["KERNEL32.dll"] }).bytes);
  writeFileSync(join(root, "deep/addon.node"), program({ imports: ["KERNEL32.dll"], delayed: ["node.exe"] }).bytes);
  writeFileSync(join(root, "deep/er/notes.txt"), "MIT licence");
  assert.deepEqual(checkPrograms(root).problems, []);
  assert.deepEqual(checkPrograms(root).programs.map(({ path }) => path), ["app.exe", "deep/addon.node"]);
  writeFileSync(join(root, "deep/er/hidden.dat"), program({ imports: ["VCRUNTIME140.dll"] }).bytes);
  writeFileSync(join(root, "old.dll"), program({ imports: ["KERNEL32.dll"], machine: 0x14c, wide: false }).bytes);
  writeFileSync(join(root, "linux.node"), "\x7fELF");
  assert.deepEqual(windowsProgramsUnder(root), ["app.exe", "deep/addon.node", "deep/er/hidden.dat", "linux.node", "old.dll"]);
  assert.deepEqual(checkPrograms(root).problems, [
    "deep/er/hidden.dat: needs VCRUNTIME140.dll, which Windows does not bring",
    "linux.node: not a Windows program",
    "old.dll: built for x86, not x64",
  ]);
  assert.deepEqual(checkPrograms(root, { own: ["vcruntime140.dll"] }).problems.length, 2);
});

test("an addon may ask for node.exe, a program may not", (t) => {
  const root = mkdtempSync(join(tmpdir(), "kairos-pe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "a.exe"), program({ imports: ["node.exe"] }).bytes);
  assert.deepEqual(checkPrograms(root).problems, ["a.exe: needs node.exe, which Windows does not bring"]);
});
