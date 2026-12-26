// KWB-14: deleting files of this program and nothing else. Real folders and symlinks in a temporary
// folder; a locked file, which only Windows has, is played by the injected file calls.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { ASIDE, isWithin, pathKey, removeRuntime, removeTree, sizeOf } from "../service-manager/remove-files.mjs";

const raw = String.raw;
/** A link to a folder: a junction on Windows, which needs no administrator rights there. */
const linkFolder = (target, path) => symlinkSync(target, path, "junction");
const fail = (code) => { throw Object.assign(new Error(`${code}: secret`), { code }); };

function temp(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kairos-remove-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function put(path, text = "x") {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
}
/** File calls where some files are locked, and a clock that only waiting moves. */
function locked(paths, { until = Infinity } = {}) {
  let time = 0;
  const held = (path) => time < until && paths.some((one) => one === path || one.startsWith(`${path}${sep}`));
  return {
    now: () => time, pause: (ms) => { time += ms; },
    unlink: (path) => (held(path) ? fail("EBUSY") : unlinkSync(path)),
    rename: (from, to) => (held(from) ? fail("EPERM") : renameSync(from, to)),
  };
}

test("paths are compared as Windows reads them", () => {
  assert.equal(pathKey(raw`C:\Users\Jörg\AppData\KairosFork\\`, "win32"), pathKey(raw`c:/users/JÖRG/appdata/x/../kairosfork`, "win32"));
  assert.equal(pathKey(raw`\\?\C:\a`, "win32"), pathKey("C:/A", "win32"));
  assert.ok(isWithin(raw`C:\data`, raw`c:\DATA\run\x`, "win32"));
  assert.ok(!isWithin(raw`C:\data`, raw`C:\data2\x`, "win32"), "a longer name is another folder");
  assert.ok(!isWithin(raw`C:\data`, raw`C:\data\..\other`, "win32"));
  assert.ok(!isWithin("/data", "/DATA/x", "linux"));
  assert.ok(isWithin("/", "/x", "linux"));
});

test("a folder goes with everything in it, a second time is fine, and its neighbours stay", (t) => {
  const root = temp(t);
  put(join(root, "a", "b", "c.txt"));
  put(join(root, "a", "d.txt"));
  put(join(root, "ab", "keep.txt"));
  assert.deepEqual(removeTree(join(root, "a"), { root }), []);
  assert.deepEqual(removeTree(join(root, "a"), { root }), []);
  assert.deepEqual(removeTree(join(root, "none", "deeper"), { root }), []);
  assert.deepEqual(readdirSync(root), ["ab"]);
  for (const outside of [root, join(root, ".."), join(root, "a", "..", "..", "x"), "/"]) assert.throws(() => removeTree(outside, { root }), /only something inside/, outside);
});

test("a link is deleted and never followed, wherever it is", (t) => {
  const base = temp(t), root = join(base, "data");
  const outside = put(join(base, "repository", "work.txt"), "mine");
  mkdirSync(join(root, "tasks", "KAI-1"), { recursive: true });
  linkFolder(join(base, "repository"), join(root, "tasks", "KAI-1", "link"));
  if (process.platform !== "win32") symlinkSync(outside, join(root, "tasks", "file-link"));
  linkFolder(join(base, "gone"), join(root, "tasks", "broken"));
  assert.deepEqual(removeTree(join(root, "tasks"), { root }), []);
  assert.ok(!existsSync(join(root, "tasks")));
  assert.equal(readFileSync(outside, "utf8"), "mine");
  linkFolder(join(base, "repository"), join(root, "logs"));
  assert.deepEqual(removeTree(join(root, "logs", "work.txt"), { root }).map((one) => one.reason), ["it is reached through a link"]);
  assert.deepEqual(removeTree(join(root, "logs"), { root }), [], "the link itself may go");
  assert.equal(readFileSync(outside, "utf8"), "mine");
});

test("a folder that leads elsewhere without looking like a link is not entered", (t) => {
  const root = temp(t), odd = join(root, "a", "mount");
  put(join(odd, "work.txt"));
  put(join(root, "a", "plain.txt"));
  // Windows has more kinds of links than Node reports as one. Only the real path shows them.
  const system = { realpath: (path) => (path === odd ? "/somewhere/else" : realpathSync(path)) };
  assert.deepEqual(removeTree(join(root, "a"), { root, system }), [{ path: odd, reason: "it leads to another folder" }]);
  assert.ok(existsSync(join(odd, "work.txt")));
  assert.ok(!existsSync(join(root, "a", "plain.txt")));
});

test("the data folder itself may be a link that the user made", (t) => {
  const base = temp(t);
  put(join(base, "other-drive", "runtime", "1", "x"));
  linkFolder(join(base, "other-drive"), join(base, "data"));
  assert.deepEqual(removeTree(join(base, "data", "runtime"), { root: join(base, "data") }), []);
  assert.deepEqual(readdirSync(join(base, "other-drive")), []);
});

test("a locked file is tried again for a short time, and then named while the rest goes", (t) => {
  const root = temp(t), busy = put(join(root, "a", "node.exe"));
  put(join(root, "a", "b", "other"));
  const system = locked([busy]);
  const stayed = removeTree(join(root, "a"), { root, system });
  assert.deepEqual(stayed, [{ path: busy, reason: "another program uses it, or access is denied" }]);
  assert.ok(system.now() >= 8_000 && system.now() < 9_000);
  assert.deepEqual(readdirSync(join(root, "a")), ["node.exe"]);
  assert.deepEqual(removeTree(join(root, "a"), { root, system: locked([busy], { until: 2_000 }) }), [], "it was let go in time");
});

test("an error that waiting does not mend is named at once, without the message", (t) => {
  const root = temp(t), odd = put(join(root, "a", "x"));
  const system = { ...locked([]), unlink: () => fail("EIO") };
  assert.deepEqual(removeTree(join(root, "a"), { root, system }), [{ path: odd, reason: "error EIO" }]);
  assert.equal(system.now(), 0);
});

test("a runtime is whole or out of the way, never half there under its own name", (t) => {
  const root = temp(t), rt = join(root, "runtime", "1.0.0");
  const node = put(join(rt, "node", "node.exe"));
  put(join(rt, "manifest.json"));
  // A running program: Windows refuses the new name.
  const whole = removeRuntime(rt, { root, system: locked([node]) });
  assert.equal(whole.state, "in use");
  assert.deepEqual(readdirSync(rt).sort(), ["manifest.json", "node"]);
  // The new name works, but one file inside is held afterwards.
  const held = { now: locked([]).now, pause: () => {}, unlink: (path) => (path.endsWith("node.exe") ? fail("EBUSY") : unlinkSync(path)) };
  const partly = removeRuntime(rt, { root, system: held, retryMs: 0 });
  assert.equal(partly.state, "partly deleted");
  assert.ok(!existsSync(rt));
  const [left] = readdirSync(join(root, "runtime"));
  assert.ok(left.startsWith(`${ASIDE}1.0.0-`));
  assert.deepEqual(removeTree(join(root, "runtime", left), { root }), []);
  put(join(rt, "x"));
  assert.deepEqual(removeRuntime(rt, { root }), { state: "deleted", stayed: [] });
  assert.deepEqual(removeRuntime(rt, { root }), { state: "deleted", stayed: [] });
  assert.deepEqual(readdirSync(join(root, "runtime")), []);
});

test("a program copy behind a link is not even renamed", (t) => {
  const base = temp(t), root = join(base, "data");
  put(join(base, "work", "src", "precious.txt"));
  mkdirSync(root);
  linkFolder(join(base, "work"), join(root, "runtime"));
  const { state, stayed } = removeRuntime(join(root, "runtime", "src"), { root });
  assert.deepEqual([state, stayed[0].reason], ["in use", "it is reached through a link"]);
  assert.deepEqual(readdirSync(join(base, "work")), ["src"]);
});

test("a size leaves out what a link leads to, and says when it is not the whole", (t) => {
  const base = temp(t), root = join(base, "data");
  put(join(base, "big", "file"), "x".repeat(5_000));
  put(join(root, "a", "b"), "x".repeat(10));
  put(join(root, "c"), "x".repeat(5));
  linkFolder(join(base, "big"), join(root, "a", "link"));
  assert.deepEqual(sizeOf(root), { bytes: 15, complete: true });
  assert.deepEqual(sizeOf(join(root, "none")), { bytes: 0, complete: false });
  let time = 0;
  assert.equal(sizeOf(root, { system: { now: () => (time += 3_000) } }).complete, false);
});
