// SC5: node-pty must spawn a real process and return its output, not just load.
import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { spawn } from "node-pty";
import { assertExpectedRuntime } from "../../../scripts/expect-runtime.mjs";

const isWindows = process.platform === "win32";
const MARKER = "kairos-pty-smoke";

/**
 * On Windows node-pty reads the output in a thread of its own, and leaves that thread and the input pipe open after the child ended. Both
 * keep this process alive, so without this the file never ends although every test passed. The public way, kill(), is not used here: it starts
 * a helper process and then ends the child's old process number, which may belong to another program by now. The version of node-pty is pinned.
 */
function release(pty) {
  if (!isWindows) return;
  const agent = pty._agent;
  agent._conoutSocketWorker.dispose();
  agent.inSocket.destroy();
}

function run(file, args, input) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out: ${output}`)), 20_000);
    let output = "";
    const pty = spawn(file, args, { cols: 80, rows: 24, name: "xterm-256color" });
    pty.onData((data) => {
      output += data;
    });
    pty.onExit(({ exitCode }) => {
      clearTimeout(timer);
      release(pty);
      resolve({ exitCode, output });
    });
    if (input) {
      pty.write(input);
    }
  });
}

test("the expected runtime is running this test", () => {
  assertExpectedRuntime();
});

test("node-pty spawns a process and returns its output", async () => {
  const { exitCode, output } = isWindows
    ? await run("cmd.exe", ["/c", `echo ${MARKER}`])
    : await run("/bin/sh", ["-c", `printf '%s\\n' ${MARKER}`]);
  assert.equal(exitCode, 0);
  assert.match(output, new RegExp(MARKER));
});

test("node-pty delivers input to the child and reads its reply", async () => {
  const { exitCode, output } = isWindows
    ? await run("cmd.exe", ["/q", "/k"], `echo ${MARKER}-input\r\nexit\r\n`)
    : await run("/bin/sh", ["-c", "read line; printf 'got:%s\\n' \"$line\""], `${MARKER}-input\n`);
  assert.equal(exitCode, 0);
  assert.match(output, new RegExp(isWindows ? `${MARKER}-input` : `got:${MARKER}-input`));
});

test("node-pty reports the child's real exit code", async () => {
  const { exitCode } = isWindows ? await run("cmd.exe", ["/c", "exit 7"]) : await run("/bin/sh", ["-c", "exit 7"]);
  assert.equal(exitCode, 7);
});

test("Linux uses node-pty's own prebuilt binary, so no compiler is needed", { skip: process.platform !== "linux" }, () => {
  const entry = createRequire(import.meta.url).resolve("node-pty");
  const root = dirname(dirname(realpathSync(entry)));
  assert.ok(existsSync(join(root, `prebuilds/linux-${process.arch}/pty.node`)), "node-pty has no Linux prebuild for this machine");
  assert.ok(!existsSync(join(root, "build/Release/pty.node")), "node-pty was compiled although it has a prebuild");
});
