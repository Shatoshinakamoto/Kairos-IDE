// openReadNoFollowSync, and resolveArtifact behind a junction (KWB-08): a link is refused on every system, also on
// Windows, which has no O_NOFOLLOW. Added in this fork on 2026-12-26.
// Every case runs twice: the way of this system, and the way of Windows (`0`: no O_NOFOLLOW), so Linux and macOS
// prove the Windows way with real links. Where Windows makes no link, conformance/lib/links.mjs stands in.
// Inputs and outputs: a temp folder. Dependencies: node: modules, the built package.
import assert from "node:assert/strict";
import fs, { closeSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openReadNoFollowSync, resolveArtifact } from "@kairos/domain";
import { plantFolderLink, plantHiddenJunction, plantLink } from "../../../conformance/lib/links.mjs";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

function folder(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kd-nofollow-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function read(path, way) {
  const fd = openReadNoFollowSync(path, way);
  try { return readFileSync(fd, "utf8"); } finally { closeSync(fd); }
}

/** Runs `change` right after each of the next `times` lstats: the moment between the look and the open. Returns the end of it. */
function afterLook(t, change, times = 1) {
  const real = fs.lstatSync;
  let left = times;
  fs.lstatSync = (...args) => {
    try { return real(...args); } finally { if (left > 0) { left -= 1; change(); } }
  };
  syncBuiltinESMExports();
  const end = () => { left = 0; };
  t.after(() => { end(); fs.lstatSync = real; syncBuiltinESMExports(); });
  return end;
}

for (const [name, way] of [["this system's way", undefined], ["the way of Windows", 0]]) {
  test(`a file is read, a link is refused, a missing file is ENOENT: ${name}`, (t) => {
    const dir = folder(t);
    const file = join(dir, "a.txt"), link = join(dir, "link.txt");
    assert.throws(() => read(file, way), { code: "ENOENT" });
    writeFileSync(file, "text");
    assert.equal(read(file, way), "text");
    t.diagnostic(plantLink(t, file, link) ? "a real link" : "a stand-in for the link");
    assert.throws(() => read(link, way), { code: "ELOOP", path: link });
  });
}

test("a link put there between the look and the open is refused; a writer that renames a new file into place is not", (t) => {
  const dir = folder(t);
  const secret = join(dir, "secret.txt"), file = join(dir, "state.json");
  writeFileSync(secret, "secret");
  let n = 0;
  const replace = () => { writeFileSync(`${file}.tmp`, `version ${++n}`); renameSync(`${file}.tmp`, file); };
  replace();
  afterLook(t, replace, 2);
  assert.equal(read(file, 0), "version 3");
  const end = afterLook(t, replace, 100);
  assert.throws(() => read(file, 0), { code: "ELOOP" }, "changed at every try");
  end();
  rmSync(file);
  writeFileSync(file, "mine");
  afterLook(t, () => { rmSync(file); plantLink(t, secret, file); });
  assert.throws(() => read(file, 0), { code: "ELOOP" });
});

test("an artifact behind a linked folder is refused, also behind a junction of Windows that lstat calls a plain folder", (t) => {
  const dir = folder(t);
  const workspace = join(dir, "workspace"), away = join(dir, "away");
  mkdirSync(join(workspace, "out"), { recursive: true });
  mkdirSync(away);
  writeFileSync(join(workspace, "out", "a.txt"), "a");
  writeFileSync(join(away, "secret.txt"), "secret");
  const roots = { workspace, task: null };
  assert.equal(resolveArtifact({ path: "out/a.txt" }, roots).ok, true);
  if (plantFolderLink(away, join(workspace, "linked"))) assert.equal(resolveArtifact({ path: "linked/secret.txt" }, roots).evidence, "symlink");
  else t.diagnostic("no junctions here");
  if (!IS_WINDOWS) return; // lstat reports every link there.
  const real = plantHiddenJunction(t, away, join(workspace, "hidden"));
  if (!real) writeFileSync(join(workspace, "hidden", "secret.txt"), "secret");
  t.diagnostic(real ? "a real junction by volume id" : "a stand-in for the junction");
  const got = resolveArtifact({ path: "hidden/secret.txt" }, roots);
  assert.deepEqual([got.ok, got.evidence, got.sha256], [false, "symlink", undefined]);
});
