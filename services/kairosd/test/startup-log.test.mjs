// KWB-16: a kairosd that ends by itself leaves the reason in logs/kairosd.log. A Windows task has no
// stderr file, so each failing start here runs with its output closed, as it is there.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { failureLine, recordFailure } from "../dist/log.js";
import { layoutFor } from "../dist/paths.js";
import { assessCrashLoop, CRASH_LIMIT } from "../dist/state.js";
import { MAIN, tempSupport } from "./helpers.mjs";

const logOf = (support) => join(support, "logs", "kairosd.log");
const events = (support) => readFileSync(logOf(support), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));

/** Starts kairosd with no output at all. `exit` gives its exit code. */
function startSilent(t, args, main = MAIN) {
  const env = { ...process.env, KAIROS_DEVELOPMENT_STEWARD: "0" };
  delete env.KAIROS_PTY_BIN;
  const child = spawn(process.execPath, [main, ...args], { stdio: "ignore", env });
  t.after(() => child.kill("SIGKILL"));
  const exit = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code));
  });
  return { child, exit };
}
const runSilent = (...args) => startSilent(...args).exit;

test("a start that fails says why in the log, with nobody reading stderr", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 });
  // A damaged token file: 63 characters. Its content must not reach the log.
  const damaged = "ab".repeat(31) + "c";
  writeFileSync(join(support, "run", "ksp.token"), damaged, { mode: 0o600 });
  assert.equal(await runSilent(t, ["--support", support]), 22);
  const failed = events(support).filter((line) => line.event === "startup.failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].exit, 22);
  assert.match(failed[0].message, /ksp\.token does not hold 64 lowercase hex characters/);
  assert.equal(readFileSync(logOf(support), "utf8").includes(damaged), false);
});

test("an argument kairosd does not know is in the log when a service started it", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  assert.equal(await runSilent(t, ["--support", support, "--from-a-newer-version\n{\"event\":\"forged\"}"]), 70);
  const [line, ...more] = events(support);
  assert.deepEqual(more, [], "one failure, one line");
  assert.equal(line.event, "startup.failed");
  assert.match(line.message, /unknown argument --from-a-newer-version/);
});

/** The main.js of a copy of kairosd without daemon.js, the shape of an install that lost a file. */
function incompleteCopy(support) {
  const copy = join(dirname(support), "kairosd");
  const source = join(dirname(MAIN), "..");
  cpSync(join(source, "dist"), join(copy, "dist"), { recursive: true, filter: (path) => path !== join(source, "dist", "daemon.js") });
  cpSync(join(source, "package.json"), join(copy, "package.json"));
  // One link for each package, to its real folder: a link to the whole of node_modules holds links itself, and
  // on a Windows PC Node did not find a package through the two of them.
  const { dependencies } = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  for (const name of Object.keys(dependencies)) {
    mkdirSync(dirname(join(copy, "node_modules", name)), { recursive: true });
    symlinkSync(realpathSync(join(source, "node_modules", name)), join(copy, "node_modules", name), "junction");
  }
  return join(copy, "dist", "main.js");
}

test("a part that cannot be loaded is a failed start with its reason, not silence", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  assert.equal(await runSilent(t, ["--support", support], incompleteCopy(support)), 70);
  const [line] = events(support);
  assert.equal(line.event, "startup.failed");
  assert.match(line.message, /daemon\.js/);
});

test("--version fails when a part is missing, because the installers prove a new runtime with it", { timeout: 60_000 }, (t) => {
  const main = incompleteCopy(tempSupport(t));
  const asked = spawnSync(process.execPath, [main, "--version"], { encoding: "utf8" });
  assert.notEqual(asked.status, 0);
  assert.equal(asked.stdout, "");
  assert.match(asked.stderr, /daemon\.js/);
});

test("no log of a good or a refused start holds a token", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const first = startSilent(t, ["--support", support]);
  for (const end = Date.now() + 20_000; !(existsSync(logOf(support)) && readFileSync(logOf(support), "utf8").includes('"step":9')); ) {
    assert.ok(Date.now() < end && first.child.exitCode === null, "kairosd did not get ready");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // A second one is refused while the first runs, and says so in the same log.
  assert.equal(await runSilent(t, ["--support", support]), 20);
  assert.ok(events(support).some((line) => line.event === "startup.failed" && line.exit === 20));
  first.child.kill("SIGTERM");
  await first.exit;
  const tokens = ["ksp.token", "pty.token"].filter((name) => existsSync(join(support, "run", name))).map((name) => readFileSync(join(support, "run", name), "utf8").trim());
  assert.ok(tokens.length > 0 && tokens.every((token) => /^[0-9a-f]{64}$/.test(token)), "the start made its tokens");
  const files = readdirSync(join(support, "logs"));
  assert.ok(files.includes("kairosd.log"));
  for (const name of files) {
    const text = readFileSync(join(support, "logs", name), "utf8");
    for (const token of tokens) assert.equal(text.includes(token), false, `${name} holds a token`);
  }
});

test("the window names the right files for a kairosd that is locked after crashes", (t) => {
  // apps/desktop/src-tauri/src/lifecycle/daemon.rs reads kairosd.fault and tells the person to delete kairosd.crash-count.
  const support = tempSupport(t);
  const run = join(support, "run");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  const layout = layoutFor(support);
  writeFileSync(layout.epoch, "1");
  const minute = 60_000;
  let now = Date.now();
  // One start a minute, as the Windows task does it: the lock never ends by itself.
  const locked = Array.from({ length: 60 }, () => assessCrashLoop(layout, (now += minute)).faulted);
  assert.deepEqual([locked.indexOf(true), locked.slice(4).every(Boolean)], [CRASH_LIMIT - 1, true]);
  assert.ok(existsSync(join(run, "kairosd.fault")));
  rmSync(join(run, "kairosd.crash-count"));
  assert.equal(assessCrashLoop(layout, now + minute).faulted, false);
});

test("a failure line is one line, hides what looks like a token, and has a limit", () => {
  const token = "0123456789abcdef".repeat(4);
  const line = failureLine("startup.failed", 70, new Error(`bad ${token} and ${token.toUpperCase()}\r\n{"event":"forged"}\u001b[2J\u009b\u2028\u202e end`));
  assert.equal(line.includes(token), false);
  assert.equal(line.toLowerCase().includes(token), false);
  assert.match(line, /^[\x20-\x7e]*$/, "nothing a terminal or an editor would act on");
  const read = JSON.parse(line);
  assert.match(read.message, /^bad \[hidden\] and \[hidden\]\r\n/);
  assert.match(read.message, /\u202e end$/, "escaped, not lost");
  // A token cut by the limit has lost its shape, so hiding comes first.
  const long = JSON.parse(failureLine("startup.failed", 70, `${"x".repeat(1_970)}${token}${"y".repeat(9_000)}`)).message;
  assert.equal(long.length, 2_000);
  assert.equal(long.includes("0123456789abcdef"), false);
  for (const odd of [undefined, null, 7, { a: 1 }, new Error("")]) assert.equal(typeof JSON.parse(failureLine("startup.failed", 70, odd)).message, "string");
  assert.match(JSON.parse(failureLine("crashed", null, new Error("boom"))).message, /^Error: boom\n\s+at /, "a crash keeps its stack");
});

test("a log that cannot be written stops nothing, and a linked log folder is left alone", (t) => {
  const support = tempSupport(t);
  mkdirSync(support, { recursive: true, mode: 0o700 });
  const elsewhere = join(dirname(support), "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  symlinkSync(elsewhere, join(support, "logs"), "junction");
  recordFailure(support, "{}");
  assert.deepEqual(readdirSync(elsewhere), []);
  // The support folder is a file.
  const file = join(dirname(support), "file");
  writeFileSync(file, "");
  recordFailure(file, "{}");
  assert.equal(readFileSync(file, "utf8"), "");
});
