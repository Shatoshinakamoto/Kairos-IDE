#!/usr/bin/env node
// SC8 / M1-C9 drill: a second OS user cannot reach this user's kairosd socket.
//
// Runs as the kairosd owner. Starts a real kairosd under /tmp (the
// owner's home is 0750, so a support root there would refuse the other user
// for the wrong reason). Then, as the other user via `sudo -n -u <user>`, it:
//   1. control: connects to a world-open socket in a world-open directory.
//      This must succeed, or the method cannot detect a connection at all.
//   2. probe: connects to kairosd's KSP socket. This must fail with a
//      permission error from connect(), so kairosd never accepts it.
// The other user runs only /usr/bin/nc and /usr/bin/stat, so nothing the
// owner can read is needed on their side.
//
// Usage (prime sudo first, in the same terminal):
//   sudo -v && node conformance/survival/sc8-other-user.mjs --out <dir>
// Options: --user <name> (default nobody), --runner self (no sudo; a harness
// self-check in which the probe is expected to connect, never evidence).
import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { readToken, waitForReady } from "./client/ksp-client.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, "..", "..", "services", "kairosd", "dist", "main.js");
const NC = "/usr/bin/nc";
/** Mode and owner, in BSD's and in GNU's spelling. */
const STAT_FORMAT = process.platform === "darwin" ? ["-f", "%Sp %u"] : ["-c", "%A %u"];

const modeOf = (path) => {
  try {
    const s = lstatSync(path);
    return { path, mode: (s.mode & 0o777).toString(8).padStart(3, "0"), uid: s.uid, type: s.isSocket() ? "socket" : s.isDirectory() ? "dir" : "file" };
  } catch (error) {
    return { path, error: error.code };
  }
};

/** Runs argv as the other user. `self` runs it directly (self-check only). */
// Async, so this process's own control server keeps accepting meanwhile.
function asOther(runner, user, argv, input = "") {
  const full = runner === "self" ? argv : ["sudo", "-n", "-u", user, ...argv];
  return new Promise((resolve) => {
    const child = spawn(full[0], full.slice(1), { cwd: "/", stdio: ["pipe", "pipe", "pipe"], timeout: 10_000 });
    let stdout = "";
    let stderr = "";
    let error = null;
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.on("error", () => {});
    child.on("error", (e) => (error = e.code));
    child.on("close", (status, signal) => resolve({ argv: full, status, signal, stdout: stdout.trim(), stderr: stderr.trim(), error }));
    child.stdin.end(input);
  });
}

/** Waits until kairosd has written its token and answers hello as ready. */
async function readyAs(owner, support, sock, deadlineMs) {
  const deadline = performance.now() + deadlineMs;
  for (;;) {
    try {
      const { client } = await waitForReady(sock, readToken(support), { deadlineMs: 1_000 });
      client.close();
      return;
    } catch (error) {
      if (owner.exitCode !== null) throw new Error(`kairosd exited ${owner.exitCode}`);
      if (performance.now() > deadline) throw error;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

const PERMISSION = /permission denied|operation not permitted|EACCES/i;

export async function runDrill({ user = "nobody", runner = "sudo" } = {}) {
  // Everything here is sudo, nc and the modes of a socket file. On Windows kairosd listens on a named pipe, and
  // that pipe is not yet closed to other accounts (row KWB-29 of the plan). A drill for it belongs to that work:
  // until then this fails and says why, so that nobody reads a skipped check as a protection that is there.
  if (process.platform === "win32") throw new Error("SC8 is not proven on Windows: the pipe of kairosd is not closed to other accounts yet (KWB-29), and this drill knows only sudo and socket files");
  // realpath: /tmp is a link to /private/tmp on macOS.
  const base = mkdtempSync(join(realpathSync("/tmp"), "kai010-sc8-"));
  chmodSync(base, 0o755);
  const support = join(base, "s");
  const sock = join(support, "run", "ksp.sock");
  const record = { drill: "SC8 second-OS-user refusal (M1-C9)", runner, user, owner_uid: process.getuid(), base, started_at: new Date().toISOString() };
  let daemon = null;
  let control = null;
  try {
    record.other_uid = await asOther(runner, user, ["/usr/bin/id", "-u"]);
    if (record.other_uid.status !== 0) {
      record.verdict = "ERROR";
      record.reason = `could not run as ${user}: ${record.other_uid.stderr || record.other_uid.error}. Prime sudo with 'sudo -v' in this terminal first.`;
      return record;
    }

    // 1. Control: a world-open socket that the other user must be able to reach.
    const open = join(base, "open");
    mkdirSync(open, { mode: 0o755 });
    chmodSync(open, 0o755);
    const controlPath = join(open, "c.sock");
    let controlHits = 0;
    control = createServer((s) => {
      controlHits += 1;
      s.on("error", () => {});
      s.end("hello\n");
    });
    await new Promise((r) => control.listen(controlPath, r));
    chmodSync(controlPath, 0o666);
    record.control = { modes: [modeOf(base), modeOf(open), modeOf(controlPath)], attempt: await asOther(runner, user, [NC, "-U", controlPath], "x\n") };
    record.control.server_saw_connection = controlHits > 0;

    // 2. Probe: the real kairosd endpoint.
    daemon = spawn(process.execPath, [MAIN, "--support", support], { stdio: ["ignore", "ignore", "ignore"] });
    await readyAs(daemon, support, sock, 15_000);
    record.probe = {
      modes: [modeOf(base), modeOf(support), modeOf(join(support, "run")), modeOf(sock)],
      stat: await asOther(runner, user, ["/usr/bin/stat", ...STAT_FORMAT, sock]),
      attempt: await asOther(runner, user, [NC, "-U", sock], "x\n"),
    };
    // The owner can still connect, so the socket was live during the probe.
    await readyAs(daemon, support, sock, 5_000);
    record.probe.owner_reconnected = true;

    const controlOk = record.control.attempt.status === 0 && record.control.server_saw_connection;
    const refused = record.probe.attempt.status !== 0 && PERMISSION.test(`${record.probe.attempt.stderr} ${record.probe.stat.stderr}`);
    if (runner === "self") {
      record.verdict = "SELF-CHECK";
      record.reason = "Ran without sudo as the owner; the probe is expected to connect. Not evidence.";
    } else if (!controlOk) {
      record.verdict = "ERROR";
      record.reason = "The control connect failed, so this method cannot tell refusal from breakage.";
    } else {
      record.verdict = refused ? "PASS" : "FAIL";
      record.reason = refused
        ? `${user} reached the open control socket but was refused at kairosd's private directory.`
        : `${user} was not refused with a permission error.`;
    }
    return record;
  } finally {
    record.finished_at = new Date().toISOString();
    control?.close();
    if (daemon && daemon.exitCode === null) {
      daemon.kill("SIGTERM");
      await new Promise((r) => daemon.once("exit", r));
    }
    rmSync(base, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { values } = parseArgs({ options: { user: { type: "string", default: "nobody" }, runner: { type: "string", default: "sudo" }, out: { type: "string" } } });
  const record = await runDrill({ user: values.user, runner: values.runner });
  const text = `${JSON.stringify(record, null, 2)}\n`;
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    writeFileSync(join(values.out, "sc8-other-user.json"), text);
  }
  process.stdout.write(text);
  process.stdout.write(`\nSC8 other-user drill: ${record.verdict}. ${record.reason}\n`);
  process.exitCode = record.verdict === "PASS" || record.verdict === "SELF-CHECK" ? 0 : 1;
}
