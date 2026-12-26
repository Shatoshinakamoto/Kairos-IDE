// watchFolder: a deleted folder ends its watcher (KWB-08). On Windows fs.watch would otherwise report the
// folder itself without end, with no error, and keep a processor core busy (CWE-835). Added 2026-12-26.
// The first tests give it a stand-in for fs.watch and run on every system; the last one deletes a real folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { watchFolder } from "../dist/index.js";

/** A stand-in for fs.watch that the test drives by hand. */
function fake(platform = "win32") {
  const seen = { events: [], gone: [], closed: 0 };
  let emit, fail;
  const watch = (folder, options, callback) => {
    seen.asked = [folder, options];
    emit = callback;
    return { on: (_name, handler) => { fail = handler; }, close: () => { seen.closed += 1; } };
  };
  watchFolder("C:\\a", { recursive: true, persistent: false }, (event, name) => seen.events.push([event, name]), (deleted) => { seen.gone.push(deleted); }, { watch, platform });
  return { seen, emit: (...args) => emit(...args), fail: () => fail(new Error("EPERM")) };
}

test("on Windows the folder's own name closes the watcher, once, and nothing after it is passed on", () => {
  const { seen, emit, fail } = fake();
  emit("rename", "child.json");
  emit("change", null);
  emit("rename", "\\\\?\\C:\\a");
  emit("rename", "\\\\?\\C:\\a");
  emit("rename", "late.json");
  fail();
  assert.deepEqual(seen.events, [["rename", "child.json"], ["change", null]]);
  assert.deepEqual([seen.gone, seen.closed], [[true], 1]);
  assert.deepEqual(seen.asked, ["C:\\a", { recursive: true, persistent: false }]);
});

test("an error closes the watcher and says so", () => {
  const { seen, fail } = fake();
  fail();
  assert.deepEqual([seen.gone, seen.closed, seen.events], [[false], 1, []]);
});

test("elsewhere a name may begin with backslashes, and is an ordinary file", () => {
  const { seen, emit } = fake("linux");
  emit("rename", "\\\\odd name");
  assert.deepEqual([seen.gone, seen.events.length], [[], 1]);
});

// Plain and recursive watching, and a folder that is made again at once.
for (const [what, recursive, again] of [["a folder", false, false], ["a folder watched with all below it", true, false], ["a folder that is made again at once", false, true]]) {
  test(`after ${what} is really deleted the process ends by itself`, { skip: process.platform !== "win32" && "only Windows keeps reporting a deleted folder" }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "kairos-watch-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // `persistent` is left on: the process can end only when the watcher is closed.
    const script = `import { mkdirSync, rmSync } from "node:fs"; import { watchFolder } from ${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)};
      watchFolder(${JSON.stringify(dir)}, { recursive: ${recursive} }, () => {}, (deleted) => console.log("gone", deleted));
      setTimeout(() => { rmSync(${JSON.stringify(dir)}, { recursive: true }); if (${again}) try { mkdirSync(${JSON.stringify(dir)}); } catch {} }, 300);`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 });
    assert.deepEqual([run.error, run.status, run.stdout.trim()], [undefined, 0, "gone true"]);
  });
}
