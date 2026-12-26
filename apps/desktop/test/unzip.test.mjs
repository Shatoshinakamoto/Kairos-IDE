// The ZIP reader of the Windows build (KWB-10, KWB-11), against archives made here, good and hostile.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { readZip, safeName, unzip } from "../scripts/unzip.mjs";

/** Makes an archive. Each entry: name, data, and what to write wrongly on purpose. */
function zip(entries, { comment = "" } = {}) {
  const parts = [], list = [];
  let offset = 0;
  for (const { name, data = "", store = false, size, checksum, flags = 0, method, mode = 0 } of entries) {
    const plain = Buffer.from(data), packed = store ? plain : deflateRawSync(plain), label = Buffer.from(name);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(label.length, 26);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method ?? (store ? 0 : 8), 10);
    central.writeUInt32LE(checksum ?? crc32(plain), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(size ?? plain.length, 24);
    central.writeUInt16LE(label.length, 28);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    parts.push(local, label, packed);
    list.push(central, label);
    offset += 30 + label.length + packed.length;
  }
  const directory = Buffer.concat(list), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...parts, directory, end, Buffer.from(comment)]);
}

test("only the wanted files are written", (t) => {
  const out = mkdtempSync(join(tmpdir(), "kairos-unzip-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const bytes = zip([{ name: "top/" , store: true }, { name: "top/node.exe", data: "MZ".repeat(5000) }, { name: "top/LICENSE", data: "text", store: true }, { name: "top/npm.cmd", data: "@rem" }], { comment: "a comment" });
  assert.deepEqual(readZip(bytes).map(({ name, folder, size }) => [name, folder, size]), [["top/", true, 0], ["top/node.exe", false, 10000], ["top/LICENSE", false, 4], ["top/npm.cmd", false, 4]]);
  assert.deepEqual(unzip(bytes, out, { only: ["top/node.exe", "top/LICENSE"] }), ["top/node.exe", "top/LICENSE"]);
  assert.deepEqual(readdirSync(join(out, "top")).sort(), ["LICENSE", "node.exe"]);
  assert.equal(readFileSync(join(out, "top/node.exe"), "utf8"), "MZ".repeat(5000));
  assert.throws(() => unzip(bytes, out, { only: ["top/other"] }), /does not hold top\/other/);
});

test("a name that could leave the folder is refused before anything is written", (t) => {
  const root = mkdtempSync(join(tmpdir(), "kairos-unzip-")), out = join(root, "out");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["../evil", "a/../../evil", "/evil", "C:/evil", "C:evil", "a\\..\\evil", "a//b", "a/./b", "a/b.", "a/b ", "a\nb", "a\0b", "", "//server/share/x", "a/b:stream"]) {
    assert.equal(safeName(name), false, JSON.stringify(name));
    assert.throws(() => unzip(zip([{ name: "good", data: "x" }, { name, data: "x" }]), out), /cannot read the ZIP file/, JSON.stringify(name));
  }
  assert.equal(existsSync(out), false);
  assert.ok(safeName("nsis-3.13/Plugins/x86-unicode/nsExec.dll"));
});

test("a damaged or tricky archive is an error, not a file", () => {
  const read = (entry) => () => readZip(zip([{ name: "a", data: "hello", ...entry }])).forEach((e) => e.read());
  assert.doesNotThrow(read({}));
  assert.throws(read({ checksum: 1 }), /does not match its checksum/);
  assert.throws(read({ size: 4 }), /ERR_BUFFER_TOO_LARGE|larger than/i, "unpacks to more than it says");
  assert.throws(read({ size: 6 }), /does not match its checksum/);
  assert.throws(read({ size: 0xfffffff0 }), /has 4294967280 bytes/);
  assert.throws(read({ flags: 1 }), /is encrypted/);
  assert.throws(read({ method: 12 }), /packing method 12/);
  assert.throws(read({ mode: 0o120777 }), /is a link/);
  assert.throws(() => readZip(zip([{ name: "Same", data: "1" }, { name: "same", data: "2" }])), /is there twice/);
  assert.throws(() => readZip(Buffer.alloc(0)), /no end record/);
  assert.throws(() => readZip(Buffer.from("not a zip file, only some text that is long enough")), /no end record/);
  const good = zip([{ name: "a", data: "hello".repeat(50) }, { name: "b/c", data: "x" }]);
  for (let length = 0; length < good.length; length += 1) assert.throws(() => readZip(good.subarray(0, length)).forEach((e) => e.read()));
});
