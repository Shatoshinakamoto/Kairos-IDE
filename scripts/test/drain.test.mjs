// KAI-220: the drain wrapper pauses every agent, runs the command, and resumes the paused agents
// whatever happens to the command. A stub `kairos` records the calls; nothing touches kairosd.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { drain, parseDrainArgs, PAUSE_FAILED, RESUME_FAILED } from "../drain.mjs";
import { fakeWindowsProgram } from "./fake-program.mjs";

const script = fileURLToPath(new URL("../drain.mjs", import.meta.url));

/** A stub CLI: logs each call; pause-all exits `pauseExit`; resume-paused fails `resumeFails` times first. */
function stub(t, { pauseExit = 0, resumeFails = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-drain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls.log");
  const fails = join(dir, "fails");
  writeFileSync(fails, String(resumeFails));
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const command = (code) => [process.execPath, "-e", `require("node:fs").appendFileSync(${JSON.stringify(log)}, "command\\n"); process.exit(${code})`];
  if (process.platform === "win32") {
    // The same program as the script below, in the form Windows can start.
    const kairos = fakeWindowsProgram(t, dir, "kairos", `const { appendFileSync, readFileSync, writeFileSync } = await import("node:fs");
  appendFileSync(${JSON.stringify(log)}, "kairos " + args.join(" ") + "\\n");
  if (args[1] === "pause-all") process.exit(${pauseExit});
  if (args[1] !== "resume-paused") process.exit(9);
  const n = Number(readFileSync(${JSON.stringify(fails)}, "utf8"));
  if (n > 0) writeFileSync(${JSON.stringify(fails)}, String(n - 1));
  process.exit(n > 0 ? 1 : 0);`);
    return { dir, log, kairos, calls, command };
  }
  const kairos = join(dir, "kairos");
  writeFileSync(kairos, `#!/bin/sh
echo "kairos $*" >> "${log}"
case "$2" in
  pause-all) exit ${pauseExit} ;;
  resume-paused)
    n=$(cat "${fails}")
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > "${fails}"; exit 1; fi
    exit 0 ;;
esac
exit 9
`);
  chmodSync(kairos, 0o755);
  return { dir, log, kairos, calls, command };
}

const options = (s, argv, extra = {}) => ({ ...parseDrainArgs(["--kairos", s.kairos, "--", ...argv]), ...extra });

test("arguments: defaults, flags, and the command's own flags after --", () => {
  const parsed = parseDrainArgs(["--hold-minutes", "30", "--kairos", "/x/kairos", "--", "node", "--test", "a.mjs"]);
  assert.equal(parsed.holdMinutes, 30);
  assert.equal(parsed.kairos, "/x/kairos");
  assert.equal(parsed.command, "node");
  assert.deepEqual(parsed.args, ["--test", "a.mjs"]);
  assert.equal(parseDrainArgs(["sh"]).holdMinutes, 120);
  assert.equal(parseDrainArgs(["--resume-wait", "2", "sh"]).resumeWaitMs, 120_000);
  // pnpm forwards its own separator: `pnpm run drain -- --hold-minutes 0 -- cmd`.
  assert.equal(parseDrainArgs(["--", "--hold-minutes", "0", "--", "cmd"]).holdMinutes, 0);
  assert.throws(() => parseDrainArgs(["--hold-minutes", "1441", "sh"]), /0 to 1440/);
  assert.throws(() => parseDrainArgs(["--hold-minutes", "1.5", "sh"]), /whole number/);
  assert.throws(() => parseDrainArgs(["--bogus", "x", "sh"]), /unknown flag/);
  assert.throws(() => parseDrainArgs(["--hold-minutes", "5"]), /usage/);
});

test("pause, then the command, then resume; the exit code is the command's", async (t) => {
  const s = stub(t);
  assert.equal(await drain(options(s, s.command(0))), 0);
  assert.deepEqual(s.calls(), ["kairos session pause-all --deadline-ms 15000 --hold-minutes 120", "command", "kairos session resume-paused"]);
});

test("a failing command still resumes the paused agents and keeps its own exit code", async (t) => {
  const s = stub(t);
  assert.equal(await drain(options(s, s.command(3), { holdMinutes: 0 })), 3);
  assert.deepEqual(s.calls(), ["kairos session pause-all --deadline-ms 15000", "command", "kairos session resume-paused"]);
});

test("a failed pause never runs the command, and resumes whatever it closed", async (t) => {
  const s = stub(t, { pauseExit: 4 });
  assert.equal(await drain(options(s, s.command(0)), { retryMs: 10 }), PAUSE_FAILED);
  assert.deepEqual(s.calls(), ["kairos session pause-all --deadline-ms 15000 --hold-minutes 120", "kairos session resume-paused"]);
});

test("resume retries until kairosd answers (the command may have restarted it)", async (t) => {
  const s = stub(t, { resumeFails: 2 });
  assert.equal(await drain(options(s, s.command(0)), { retryMs: 10 }), 0);
  assert.deepEqual(s.calls().slice(1), ["command", "kairos session resume-paused", "kairos session resume-paused", "kairos session resume-paused"]);
});

test("a resume that never succeeds turns the command's success into RESUME_FAILED", async (t) => {
  const s = stub(t, { resumeFails: 1_000 });
  let clock = 0;
  const now = () => (clock += 1_000);
  assert.equal(await drain(options(s, s.command(0), { resumeWaitMs: 4_000 }), { retryMs: 10, now }), RESUME_FAILED);
  assert.ok(s.calls().filter((c) => c === "kairos session resume-paused").length >= 2);
});

// Windows has no SIGTERM to handle: a process is ended there without a word. The pause's own hold (120 minutes at
// first) then resumes the agents, as it does here when this script dies.
test("SIGTERM during the command ends the command, and the agents still resume", { skip: process.platform === "win32" && "Windows has no SIGTERM that a program can handle" }, async (t) => {
  const s = stub(t);
  const child = spawn(process.execPath, [script, "--kairos", s.kairos, "--", "/bin/sh", "-c", `echo command >> "${s.log}"; exec sleep 30`], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  const deadline = Date.now() + 10_000;
  while (!s.calls().includes("command")) {
    assert.ok(Date.now() < deadline, `the command never started: ${stderr}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill("SIGTERM");
  const code = await new Promise((resolve) => child.on("exit", (c) => resolve(c)));
  assert.equal(code, 128, stderr);
  assert.deepEqual(s.calls(), ["kairos session pause-all --deadline-ms 15000 --hold-minutes 120", "command", "kairos session resume-paused"]);
});
