// windows-tools.mjs: only the pinned installer tools are used, and nothing else gets in (KWB-11).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { assertOnlyPinnedTools, placeWindowsTools, toolsFolder, WINDOWS_TOOLS } from "../scripts/windows-tools.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A small ZIP file. */
function zip(files) {
  const parts = [], list = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const plain = Buffer.from(text), packed = deflateRawSync(plain), id = Buffer.from(name);
    const local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(id.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(crc32(plain), 16);
    entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(plain.length, 24); entry.writeUInt16LE(id.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(local, id, packed); list.push(entry, id);
    offset += 30 + id.length + packed.length;
  }
  const end = Buffer.alloc(22), names = Buffer.concat(list);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(names.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, names, end]);
}

function setup(t, { archive = zip({ "nsis-3.13/makensis.exe": "builder", "nsis-3.13/Include/MUI2.nsh": "pages" }) } = {}) {
  const root = mkdtempSync(join(tmpdir(), "kairos-tools-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plugin = Buffer.from("plug-in");
  const tools = { nsis: { ...WINDOWS_TOOLS.nsis, sha256: sha256(archive) }, plugin: { ...WINDOWS_TOOLS.plugin, sha256: sha256(plugin) } };
  const asked = [];
  const get = async (url) => { asked.push(url); return new Response(url === tools.nsis.url ? archive : plugin); };
  return { root, tools, asked, get, options: { targetDir: join(root, "target"), cache: join(root, "cache"), platform: "win32", tools, get } };
}

test("the pinned tools land where Tauri looks, and a second build needs no network", async (t) => {
  const { options, asked } = setup(t);
  assert.equal(await placeWindowsTools(options), 3);
  const folder = toolsFolder(options.targetDir);
  assert.equal(readFileSync(join(folder, "NSIS", "makensis.exe"), "utf8"), "builder");
  assert.equal(readFileSync(join(folder, "NSIS", "Plugins", "x86-unicode", "additional", "nsis_tauri_utils.dll"), "utf8"), "plug-in");
  assert.equal(asked.length, 2);
  await placeWindowsTools(options);
  assert.equal(await assertOnlyPinnedTools(options), 3);
  assert.equal(asked.length, 2);
});

test("a download or a cached file with another SHA-256 is never used", async (t) => {
  const { options, tools, asked } = setup(t);
  await assert.rejects(placeWindowsTools({ ...options, get: async () => new Response("something else") }), /has sha256 .*, expected/);
  mkdirSync(options.cache, { recursive: true });
  writeFileSync(join(options.cache, tools.nsis.file), "changed by another program");
  await placeWindowsTools(options);
  assert.ok(asked.includes(tools.nsis.url));
  await assert.rejects(placeWindowsTools({ ...options, cache: join(options.cache, "new"), get: async () => new Response("", { status: 404 }) }), /returned 404/);
});

test("anything that Tauri adds or changes stops the build", async (t) => {
  const { options } = setup(t);
  const folder = toolsFolder(options.targetDir);
  await placeWindowsTools(options);
  writeFileSync(join(folder, "MicrosoftEdgeWebview2Setup.exe"), "fetched");
  await assert.rejects(assertOnlyPinnedTools(options), /MicrosoftEdgeWebview2Setup\.exe is not pinned/);
  await placeWindowsTools(options); // Starts from an empty folder again.
  writeFileSync(join(folder, "NSIS", "makensis.exe"), "another");
  rmSync(join(folder, "NSIS", "Include", "MUI2.nsh"));
  await assert.rejects(assertOnlyPinnedTools(options), /MUI2\.nsh is missing; NSIS\/makensis\.exe was changed/);
});

test("an archive with a file outside its folder is refused, and Linux needs only the plug-in", async (t) => {
  const { options } = setup(t, { archive: zip({ "nsis-3.13/makensis.exe": "builder", "other/evil.dll": "x" }) });
  await assert.rejects(placeWindowsTools(options), /outside nsis-3\.13\//);
  assert.equal(await placeWindowsTools({ ...options, platform: "linux" }), 1);
});
