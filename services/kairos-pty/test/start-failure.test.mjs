// KWB-16: a terminal host that cannot start leaves the reason in its log file. A Windows task has no
// stderr, so every start here runs with its output closed, as it is there.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";

const HOST = process.env.KAIROS_PTY_BIN;
const TOKEN = "0123456789abcdef".repeat(4);

/** A folder with a token file, and the flags a service gives the host. */
function setup(t, token = TOKEN) {
  const dir = mkdtempSync(join(tmpdir(), "kp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const tokenFile = join(dir, "pty.token");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const log = join(dir, "kairos-pty.log");
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${basename(dir)}` : join(dir, "p.sock");
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { dir, log, lines, args: ["--endpoint", endpoint, "--token-file", tokenFile, "--model", "none", "--log-file", log] };
}

function start(t, args) {
  const child = spawn(HOST, args, { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  return { child, exit: new Promise((resolve, reject) => { child.on("error", reject); child.on("exit", (code) => resolve(code)); }) };
}

test("a host that cannot start says why in its log, and keeps its exit codes", { skip: !HOST && "needs KAIROS_PTY_BIN", timeout: 30_000 }, async (t) => {
  const refused = setup(t);
  assert.equal(await start(t, [...refused.args, `--from-a-newer-version-${TOKEN}`]).exit, 12);
  assert.deepEqual(refused.lines().map(({ event, code, message }) => ({ event, code, message })), [{ event: "startup_failed", code: 12, message: "unknown flag --from-a-newer-version-[hidden]" }]);

  const damaged = setup(t, `${TOKEN}\n`);
  assert.equal(await start(t, damaged.args).exit, 11);
  assert.match(damaged.lines()[0].message, /must hold 64 lowercase hex characters/);

  const missing = setup(t);
  rmSync(join(missing.dir, "pty.token"));
  assert.equal(await start(t, missing.args).exit, 11);
  assert.equal(missing.lines()[0].message, "token file unreadable");
});

test("no log of a running host or of a refused second one holds the token", { skip: !HOST && "needs KAIROS_PTY_BIN", timeout: 30_000 }, async (t) => {
  const { dir, args, lines } = setup(t);
  const first = start(t, args);
  for (const end = Date.now() + 10_000; !lines().some((line) => line.event === "serving"); ) {
    assert.ok(Date.now() < end && first.child.exitCode === null, "the host did not start");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(await start(t, args).exit, 10);
  assert.deepEqual(lines().filter((line) => line.event === "startup_failed").map(({ code, message }) => [code, message]), [[10, "another host serves the endpoint"]]);
  first.child.kill("SIGTERM");
  await first.exit;
  for (const name of readdirSync(dir).filter((file) => file.includes(".log"))) {
    assert.equal(readFileSync(join(dir, name), "utf8").includes(TOKEN), false, `${name} holds the token`);
  }
});
