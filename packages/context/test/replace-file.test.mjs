// Replacing a file that somebody reads, without overwriting an edit that lands meanwhile (KWB-08). Added in this fork on 2026-12-26.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replaceFile } from "../dist/replace-file.js";

const failing = (code, times) => {
  const rename = async () => { rename.calls += 1; if (rename.calls <= times) throw Object.assign(new Error(code), { code }); };
  rename.calls = 0;
  return rename;
};

test("it tries again only on Windows, only for a file in use, and not for ever", async () => {
  const same = async () => true;
  const twice = failing("EPERM", 2);
  await replaceFile("a", "b", same, { rename: twice, platform: "win32" });
  assert.equal(twice.calls, 3);
  for (const [code, platform] of [["EPERM", "linux"], ["ENOENT", "win32"]]) {
    const rename = failing(code, 1);
    await assert.rejects(replaceFile("a", "b", same, { rename, platform }), { code });
    assert.equal(rename.calls, 1, `${code} on ${platform}`);
  }
  const never = failing("EBUSY", Infinity);
  await assert.rejects(replaceFile("a", "b", same, { rename: never, platform: "win32" }), { code: "EBUSY" });
  assert.equal(never.calls, 8);
});

test("an edit that lands during the wait is kept", async () => {
  const rename = failing("EPERM", 1);
  await assert.rejects(replaceFile("a", "b", async () => false, { rename, platform: "win32" }), { code: "EPERM" });
  assert.equal(rename.calls, 1, "no second try once the content is another one");
});
