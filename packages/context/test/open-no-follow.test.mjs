// openNoFollow and leavesRoot (KWB-08): a link is refused on every system, also on Windows, which has no
// O_NOFOLLOW. Added in this fork on 2026-12-26.
// Every case runs twice: the way of this system, and the way of Windows (`0`: no O_NOFOLLOW), so Linux and macOS
// prove the Windows way with real links. Where Windows makes no link, conformance/lib/links.mjs stands in.
// Inputs and outputs: a temp folder. Dependencies: node: modules, the built package.
import assert from "node:assert/strict";
import fs, { constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { checkPath, isSameFile, leavesRoot, openNoFollow } from "@kairos/context";
import { plantFolderLink, plantHiddenJunction, plantLink } from "../../../conformance/lib/links.mjs";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC } = constants;
const WAYS = [["this system's way", undefined], ["the way of Windows", 0]];

function folder(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kc-nofollow-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Runs `change` once, right after the next lstat: the moment between the look and the open. */
function afterLook(t, change, times = 1) {
  const real = fs.promises.lstat;
  let left = times;
  fs.promises.lstat = async (...args) => {
    try { return await real(...args); } finally { if (left > 0) { left -= 1; change(); } }
  };
  syncBuiltinESMExports();
  t.after(() => { left = 0; fs.promises.lstat = real; syncBuiltinESMExports(); });
}

for (const [name, way] of WAYS) {
  test(`a link at the path is refused and its target untouched: ${name}`, async (t) => {
    const dir = folder(t);
    const secret = join(dir, "secret.txt"), link = join(dir, "link.txt");
    writeFileSync(secret, "secret");
    t.diagnostic(plantLink(t, secret, link) ? "a real link" : "a stand-in for the link");
    for (const flags of [O_RDONLY, O_RDWR | O_CREAT, O_WRONLY | O_TRUNC]) {
      await assert.rejects(openNoFollow(link, flags, 0o600, way), { code: "ELOOP", path: link });
    }
    await assert.rejects(openNoFollow(link, O_WRONLY | O_CREAT | O_EXCL, 0o600, way), { code: "EEXIST" });
    assert.equal(readFileSync(secret, "utf8"), "secret");
  });

  test(`plain files open, are emptied, and are created as with open(): ${name}`, async (t) => {
    const dir = folder(t);
    const file = join(dir, "a.txt");
    await assert.rejects(openNoFollow(file, O_RDONLY, 0o600, way), { code: "ENOENT" });
    let handle = await openNoFollow(file, O_WRONLY | O_CREAT | O_EXCL, 0o600, way);
    await handle.writeFile("first text");
    await handle.close();
    await assert.rejects(openNoFollow(file, O_WRONLY | O_CREAT | O_EXCL, 0o600, way), { code: "EEXIST" });
    handle = await openNoFollow(file, O_RDWR | O_CREAT, 0o600, way);
    assert.equal(await handle.readFile("utf8"), "first text");
    await handle.close();
    handle = await openNoFollow(file, O_WRONLY | O_TRUNC, 0o600, way);
    await handle.writeFile("2");
    await handle.close();
    assert.equal(readFileSync(file, "utf8"), "2");
    handle = await openNoFollow(join(dir, "b.txt"), O_RDWR | O_CREAT, 0o600, way);
    await handle.close();
    assert.equal(readFileSync(join(dir, "b.txt"), "utf8"), "");
  });
}

test("a link to a missing file or folder never creates it", async (t) => {
  const dir = folder(t);
  const missing = join(dir, "missing"), link = join(dir, "link");
  // A junction needs no right on Windows, and a file may be created through one as well.
  if (!plantFolderLink(missing, link)) return t.diagnostic("no links here; the test above covers a link to a file");
  for (const [, way] of WAYS) {
    await assert.rejects(openNoFollow(link, O_WRONLY | O_CREAT | O_EXCL, 0o600, way), { code: "EEXIST" });
    await assert.rejects(openNoFollow(link, O_RDWR | O_CREAT, 0o600, way), { code: "ELOOP" });
    assert.equal(existsSync(missing), false);
  }
  // Why O_EXCL alone is not enough on Windows; only reported, because it is about the system and not about Kairos.
  await open(link, "wx").then((handle) => handle.close(), () => {});
  t.diagnostic(`open(link, "wx") ${existsSync(missing) ? "created the link's target" : "created nothing"}`);
});

test("a link put there between the look and the open is refused, and nothing is read, emptied or created", async (t) => {
  const dir = folder(t);
  const secret = join(dir, "secret.txt"), file = join(dir, "file.txt");
  writeFileSync(secret, "secret");
  for (const flags of [O_RDONLY, O_WRONLY | O_TRUNC, O_RDWR | O_CREAT]) {
    rmSync(file, { force: true });
    writeFileSync(file, "mine");
    afterLook(t, () => { rmSync(file); plantLink(t, secret, file); });
    await assert.rejects(openNoFollow(file, flags, 0o600, 0), { code: "ELOOP" });
    assert.equal(readFileSync(secret, "utf8"), "secret");
  }
  // The same when nothing was there at the look.
  rmSync(file);
  afterLook(t, () => plantLink(t, secret, file));
  await assert.rejects(openNoFollow(file, O_RDWR | O_CREAT | O_TRUNC, 0o600, 0), { code: "ELOOP" });
  rmSync(file);
  afterLook(t, () => plantLink(t, secret, file));
  await assert.rejects(openNoFollow(file, O_RDONLY, 0o600, 0), { code: "ELOOP" });
  assert.equal(readFileSync(secret, "utf8"), "secret");
});

test("a writer that renames a new file into place is not taken for an attack; one that never stops is given up on", async (t) => {
  const dir = folder(t);
  const file = join(dir, "state.json");
  let n = 0;
  const replace = () => { writeFileSync(`${file}.tmp`, `version ${++n}`); renameSync(`${file}.tmp`, file); };
  replace();
  afterLook(t, replace, 2);
  const handle = await openNoFollow(file, O_RDONLY, 0o600, 0);
  assert.equal(await handle.readFile("utf8"), "version 3");
  await handle.close();
  afterLook(t, replace, 100);
  await assert.rejects(openNoFollow(file, O_RDONLY, 0o600, 0), { code: "ELOOP" });
});

test("two files are told apart by their whole number, and a link is never the file", () => {
  const stat = (ino, link = false) => ({ dev: 7n, ino, isSymbolicLink: () => link });
  const long = 2n ** 60n; // Numbers like this are normal on NTFS; as JavaScript numbers these two would be equal.
  assert.equal(Number(long), Number(long + 1n));
  assert.equal(isSameFile(stat(long), stat(long)), true);
  assert.equal(isSameFile(stat(long), stat(long + 1n)), false);
  assert.equal(isSameFile(stat(long, true), stat(long)), false);
  assert.equal(isSameFile({ ...stat(long), dev: 8n }, stat(long)), false);
});

test("leavesRoot compares real paths, and says yes when a folder has none", async () => {
  const root = resolve("support"), away = resolve("elsewhere");
  const real = (map) => async (path) => { const to = path in map ? map[path] : path; if (to === null) throw new Error("no real path"); return to; };
  const inside = join(root, "projects", "p1");
  assert.equal(await leavesRoot(root, inside, real({})), false);
  assert.equal(await leavesRoot(root, root, real({})), false);
  assert.equal(await leavesRoot(root, join(root, "..notes"), real({})), false);
  assert.equal(await leavesRoot(root, inside, real({ [inside]: join(away, "p1") })), true);
  assert.equal(await leavesRoot(root, inside, real({ [inside]: resolve(root, "..") })), true);
  assert.equal(await leavesRoot(root, inside, real({ [inside]: null })), true);
  assert.equal(await leavesRoot(root, inside, real({ [inside]: join(root, "projects", "p2") })), true, "another folder of the same root is not this one");
  assert.equal(await leavesRoot(root, inside, real({ [inside]: join(root, "Projects", "P1") })), false, "Windows gives the case the folder was made with");
  // The root itself may be reached through a link; only what is below it counts.
  assert.equal(await leavesRoot(root, inside, real({ [root]: away, [inside]: join(away, "projects", "p1") })), false);
  assert.equal(await leavesRoot(root, inside, real({ [root]: null })), false);
});

test("checkPath refuses a linked folder, also a junction of Windows that lstat calls a plain folder", async (t) => {
  const dir = folder(t);
  const root = join(dir, "support"), away = join(dir, "away");
  mkdirSync(join(root, "tasks"), { recursive: true });
  mkdirSync(away);
  assert.equal((await checkPath(root, "tasks/KAI-1/data.md")).ok, true, "a plain folder is made and accepted");
  if (plantFolderLink(away, join(root, "tasks", "KAI-2"))) {
    assert.equal(lstatSync(join(root, "tasks", "KAI-2")).isSymbolicLink(), true, "Node calls a junction with a drive letter a link");
    assert.equal((await checkPath(root, "tasks/KAI-2/data.md")).code, "R_PATH_SYMLINK");
  } else t.diagnostic("no junctions here");
  if (IS_WINDOWS) {
    const hidden = join(root, "tasks", "KAI-3");
    t.diagnostic(plantHiddenJunction(t, away, hidden) ? `a real junction by volume id; lstat calls it a link: ${lstatSync(hidden).isSymbolicLink()}` : "a stand-in for the junction");
    for (const path of ["tasks/KAI-3/data.md", "tasks/KAI-3/scopes/s1/data.md"]) assert.equal((await checkPath(root, path)).code, "R_PATH_SYMLINK", path);
  }
  assert.deepEqual(fs.readdirSync(away), [], "nothing was made behind a link");
});
