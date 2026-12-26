// KAI-240: one log file with a size limit, and no line or older log lost on the way.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openLog } from "../dist/log.js";
import { MAIN, startReady, tempSupport } from "./helpers.mjs";

const folder = (t) => {
  const dir = join(tempSupport(t), "logs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
};
const lines = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean);
const kept = (dir) => readdirSync(dir).filter((name) => name.startsWith("kairosd.kept-"));

test("at the limit the log moves to .1, and only the set number of old files stays", (t) => {
  const dir = folder(t);
  const path = join(dir, "kairosd.log");
  const write = openLog(path, { limit: 100, oldFiles: 2 });
  const all = Array.from({ length: 35 }, (_, n) => `line ${String(n).padStart(4, "0")}`); // 10 bytes each with its newline
  all.forEach(write);
  assert.deepEqual(readdirSync(dir).sort(), ["kairosd.log", "kairosd.log.1", "kairosd.log.2"]);
  const left = [`${path}.2`, `${path}.1`, path].flatMap(lines);
  assert.deepEqual(left, all.slice(10), "the newest lines, in order, with none lost between files");
  for (const name of readdirSync(dir)) {
    assert.ok(statSync(join(dir, name)).size <= 100, name);
    if (process.platform !== "win32") assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600, name);
  }
});

test("a restart goes on in the same file; a log over the limit is kept whole and never rotated away", (t) => {
  const dir = folder(t);
  const path = join(dir, "kairosd.log");
  const older = "from a version without a limit\n".repeat(20);
  writeFileSync(path, older);
  for (let start = 0; start < 3; start += 1) {
    const write = openLog(path, { limit: 100, oldFiles: 1 });
    for (let n = 0; n < 7; n += 1) write(`line ${start} ${n}!`);
  }
  assert.equal(kept(dir).length, 1);
  assert.equal(readFileSync(join(dir, kept(dir)[0]), "utf8"), older);
  assert.equal(lines(path).at(-1), "line 2 6!");
  writeFileSync(path, older); // an older version ran again
  openLog(path, { limit: 100, oldFiles: 1 })("new");
  assert.equal(kept(dir).length, 2, "the second one does not replace the first");
});

// Three starts of kairosd: Windows needs several times longer for one, and this test is not about how fast it is.
const START_MS = process.platform === "win32" ? 60_000 : 20_000;

test("a service's stderr file gets no copy of the log; a pipe does", { timeout: 3 * START_MS }, async (t) => {
  const piped = await startReady(t, tempSupport(t));
  assert.ok(piped.trace().some((line) => line.event === "startup.step"));

  const dir = folder(t);
  const support = join(dir, "..");
  const stderr = join(dir, "kairosd.stderr.log");
  const run = async (args) => {
    const fd = openSync(stderr, "a", 0o600);
    const child = spawn(process.execPath, [MAIN, "--support", support, ...args], { stdio: ["ignore", "ignore", fd], env: { ...process.env, KAIROS_PTY_BIN: "", KAIROS_DEVELOPMENT_STEWARD: "0" } });
    closeSync(fd);
    t.after(() => child.kill("SIGKILL"));
    const exit = new Promise((resolve) => child.on("exit", resolve));
    return { child, exit };
  };
  const log = join(dir, "kairosd.log");
  const { child, exit } = await run([]);
  for (const end = Date.now() + START_MS; !(existsSync(log) && readFileSync(log, "utf8").includes('"step":9')); ) {
    assert.ok(Date.now() < end, "kairosd did not get ready");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(readFileSync(stderr, "utf8").includes('"event":"startup.step"'), false);
  // A start that fails still says why there, where the install guide tells people to look.
  const second = await run([]);
  assert.notEqual(await second.exit, 0);
  assert.match(readFileSync(stderr, "utf8"), /"event":"startup\.failed"/);
  child.kill("SIGTERM");
  await exit;
});
