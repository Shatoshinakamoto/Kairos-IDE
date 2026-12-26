import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createEngineTerminal } from "@kairos/terminal-state/testing";
import { Client } from "../../../conformance/pty/lib/client.mjs";
import {
  CHILD,
  DEFAULT_MODEL,
  REPO,
  baseEnv,
  childSpawn,
  shortDir,
  token,
  uuid,
  waitConnectable,
} from "../../../conformance/pty/lib/harness.mjs";

const MODEL_ENTRY = realpathSync(new URL("../main.mjs", import.meta.url));

function killGroup(pid) {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The clean host.drain path already reaped it.
    }
  }
}

function writeTerminal(terminal, bytes) {
  return new Promise((resolve) => terminal.write(bytes, resolve));
}

function visibleText(terminal) {
  const lines = [];
  for (let row = 0; row < terminal.rows; row += 1) {
    lines.push(terminal.buffer.active.getLine(row)?.translateToString(true) ?? "");
  }
  return lines.join("\n");
}

async function snapshot(client, key) {
  const stream = client.stream(key);
  const before = stream.snapshot.length;
  const response = await client.request("stream.snapshot", { ...key, max_bytes: 8_388_608, wait_ms: 100 });
  await client.until(
    () => stream.snapshot.length >= before + response.snapshot.chunks,
    10_000,
    "all real-model snapshot chunks",
  );
  const chunks = stream.snapshot.slice(before, before + response.snapshot.chunks)
    .sort((left, right) => left.index - right.index)
    .map((chunk) => chunk.payload);
  const payload = Buffer.concat(chunks);
  assert.equal(payload.length, response.snapshot.bytes);
  assert.equal(createHash("sha256").update(payload).digest("hex"), response.snapshot.sha256);
  return { meta: response.snapshot, payload };
}

test("Rust host uses the production model across detach, reattach, continued output, snapshot, and drain", async (t) => {
  const hostBinValue = process.env.KAIROS_PTY_BIN;
  const nodePathValue = process.env.KAIROS_PINNED_NODE;
  assert.ok(hostBinValue, "KAIROS_PTY_BIN must name the reviewed Rust kairos-pty binary");
  assert.ok(nodePathValue, "KAIROS_PINNED_NODE must name the pinned Node 24.24.0 binary");
  const hostBin = realpathSync(hostBinValue);
  const nodePath = realpathSync(nodePathValue);
  assert.ok(existsSync(hostBin));
  assert.ok(existsSync(nodePath));

  const support = shortDir("kterm-native");
  const endpoint = join(support, "pty.sock");
  const tokenValue = token();
  const tokenFile = join(support, "token");
  const logFile = join(support, "host.log");
  writeFileSync(tokenFile, tokenValue, { mode: 0o600 });
  const args = [
    "--endpoint", endpoint,
    "--token-file", tokenFile,
    "--model", "process",
    "--model-entry", MODEL_ENTRY,
    "--node-path", nodePath,
    "--log-file", logFile,
  ];
  assert.equal(args.includes("none"), false);
  const host = spawn(hostBin, args, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  host.stdout.on("data", () => {});
  host.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const exited = new Promise((resolve) => host.once("exit", (code, signal) => resolve({ code, signal })));
  let first = null;
  let second = null;
  t.after(async () => {
    await first?.close().catch(() => undefined);
    await second?.close().catch(() => undefined);
    if (host.exitCode === null && host.signalCode === null) killGroup(host.pid);
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    rmSync(support, { recursive: true, force: true });
  });

  await waitConnectable(endpoint);
  first = await Client.connect(endpoint, { token: tokenValue, epoch: 1 });
  if (first.welcome.model_state !== "ready") {
    await first.waitEvent("model.state", (body) => body.state === "ready", 10_000, "production model ready");
  }
  assert.equal(first.welcome.host.impl, "portable-pty");
  const key = { session_id: uuid(), runtime_epoch: 1 };
  const spawnBody = childSpawn("echo", [], {
    key,
    cwd: REPO,
    env: baseEnv(REPO),
    model: DEFAULT_MODEL,
  });
  spawnBody.argv = [nodePath, CHILD, "echo", spawnBody.argv.at(-1)];
  await first.request("pty.spawn", spawnBody);
  await first.subscribe(key, { mode: "lossy", from: "oldest" });
  await first.waitOutput(key, "READY;");
  first.input(key, 1, 1, Buffer.from("before-detach;"));
  await first.waitOutput(key, "before-detach;");
  const beforeDetach = await snapshot(first, key);
  const restoredBefore = createEngineTerminal({ cols: beforeDetach.meta.cols, rows: beforeDetach.meta.rows, scrollback: 2_000 });
  await writeTerminal(restoredBefore, beforeDetach.payload);
  assert.match(visibleText(restoredBefore), /before-detach;/);
  restoredBefore.dispose();
  assert.deepEqual(first.auditErrors, []);

  await first.close();
  first = null;
  second = await Client.connect(endpoint, { token: tokenValue, epoch: 2 });
  await second.subscribe(key, { mode: "lossy", from: beforeDetach.meta.seq + 1 });
  second.input(key, 2, 1, Buffer.from("after-reattach;"));
  await second.waitOutput(key, "after-reattach;");
  const afterReattach = await snapshot(second, key);
  const restoredAfter = createEngineTerminal({ cols: afterReattach.meta.cols, rows: afterReattach.meta.rows, scrollback: 2_000 });
  await writeTerminal(restoredAfter, afterReattach.payload);
  const text = visibleText(restoredAfter);
  assert.match(text, /before-detach;/);
  assert.match(text, /after-reattach;/);
  restoredAfter.dispose();
  assert.deepEqual(second.auditErrors, []);

  const drain = await second.request("host.drain", { approval_id: randomUUID(), grace_ms: 0 });
  assert.equal(drain.sessions, 1);
  assert.deepEqual(await exited, { code: 0, signal: null }, stderr || readFileSync(logFile, "utf8"));
});
