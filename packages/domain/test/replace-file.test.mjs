// Replacing a file that somebody reads (KWB-08). Added in this fork on 2026-12-26. Own temporary folders only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { replaceFile, replaceFileSync } from "../dist/index.js";

const failing = (code, times) => {
  const rename = () => { rename.calls += 1; if (rename.calls <= times) throw Object.assign(new Error(code), { code }); };
  rename.calls = 0;
  return rename;
};

for (const [name, replace] of [["replaceFile", replaceFile], ["replaceFileSync", async (...all) => replaceFileSync(...all)]]) {
  test(`${name}: another program reads the old file for a moment, and the new content still arrives`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "kairos-replace-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const target = join(dir, "x.json"), temp = `${target}.tmp`;
    writeFileSync(target, "old");
    writeFileSync(temp, "new");
    const reader = spawn(process.execPath, ["-e", "require('node:fs').openSync(process.argv[1], 'r'); console.log('open'); setTimeout(() => {}, 300)", target], { stdio: ["ignore", "pipe", "inherit"] });
    const ended = once(reader, "exit");
    await once(reader.stdout, "data");
    await replace(temp, target);
    assert.equal(readFileSync(target, "utf8"), "new");
    assert.deepEqual(readdirSync(dir), ["x.json"], "no temporary file is left");
    await ended;
  });

  test(`${name} tries again only on Windows, only for a file in use, and not for ever`, async () => {
    for (const code of ["EPERM", "EACCES", "EBUSY"]) {
      const rename = failing(code, 2);
      await replace("a", "b", { rename, platform: "win32" });
      assert.equal(rename.calls, 3, code);
    }
    for (const [code, platform] of [["EPERM", "darwin"], ["EPERM", "linux"], ["ENOENT", "win32"]]) {
      const rename = failing(code, 1);
      await assert.rejects(replace("a", "b", { rename, platform }), { code });
      assert.equal(rename.calls, 1, `${code} on ${platform}`);
    }
    const never = failing("EPERM", Infinity);
    await assert.rejects(replace("a", "b", { rename: never, platform: "win32" }), { code: "EPERM" });
    assert.equal(never.calls, 8);
  });
}

for (const [name, replace] of [["replaceFile", replaceFile], ["replaceFileSync", async (...all) => replaceFileSync(...all)]]) {
  test(`${name}: what somebody else wrote while the file was busy is not overwritten`, async () => {
    let asked = 0;
    const rename = failing("EBUSY", 1);
    await assert.rejects(replace("a", "b", { rename, platform: "win32", unchanged: () => { asked += 1; return false; } }), { code: "EBUSY" });
    assert.deepEqual([rename.calls, asked], [1, 1]);
    const same = failing("EBUSY", 1);
    await replace("a", "b", { rename: same, platform: "win32", unchanged: () => true });
    assert.equal(same.calls, 2);
  });
}

test("a service that must not wait long gives up sooner", () => {
  const never = failing("EBUSY", Infinity);
  assert.throws(() => replaceFileSync("a", "b", { rename: never, platform: "win32", longest: 80 }), { code: "EBUSY" });
  assert.equal(never.calls, 5);
});
