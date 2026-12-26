// Real production terminal model across KSP/CLI detach and coordinator adoption.
// Public quick omits the native binary; full native verification must run this case.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { Client } from "../../../conformance/pty/lib/client.mjs";
import { waitConnectable } from "../../../conformance/pty/lib/harness.mjs";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";

const CLI = fileURLToPath(new URL("../../../apps/cli/dist/main.js", import.meta.url));
const MODEL = fileURLToPath(new URL("../../kairos-term/main.mjs", import.meta.url));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
function lookup(file, args) {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 1_000, maxBuffer: 262_144 });
  assert.ifError(result.error); return result;
}
function birth(pid) {
  const result = lookup("/bin/ps", ["-p", String(pid), "-o", "lstart="]);
  if (result.status === 1 && result.stdout.trim() === "") return null;
  assert.equal(result.status, 0); return result.stdout.trim();
}

test("real process model restores actual CLI screen while coordinator restart retains the native host and child", { timeout: 60_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  assert.equal(process.version, "v24.24.0", "native verification must run pinned Node, never a model substitute");
  const node = realpathSync(process.env.KAIROS_PINNED_NODE ?? process.execPath), native = realpathSync(process.env.KAIROS_PTY_BIN);
  assert.equal(realpathSync(process.execPath), node, "the daemon, CLI and model must share pinned Node");
  assert.ok(existsSync(MODEL), "the production model entry must be integrated");
  const clients = [], views = [], owned = [];
  let daemon, host, hostExit, endpoint, token, epoch = 0, key, proofPath;
  const wait = async (predicate) => {
    for (;;) { const value = await predicate(); if (value) return value; await sleep(20, undefined, { signal: t.signal }); }
  };
  const stopOwned = async (row) => {
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      const current = birth(row.pid); if (current === null || current !== row.started) return;
      const exe = lookup("lsof", ["-a", "-p", String(row.pid), "-d", "txt", "-Fn"]);
      assert.equal(exe.status, 0); assert.ok(exe.stdout.split("\n").includes(`n${row.executable}`));
      if (row.argv) {
        const args = lookup("/bin/ps", ["-ww", "-p", String(row.pid), "-o", "args="]);
        assert.equal(args.status, 0); assert.equal(args.stdout.trim(), row.argv.join(" "));
      }
      assert.equal(birth(row.pid), row.started, "birth changed before signal; refuse replacement PID");
      try { process.kill(row.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
      const end = performance.now() + 3_000;
      while (birth(row.pid) === row.started && performance.now() < end) await sleep(20);
      if (birth(row.pid) !== row.started) return;
    }
    assert.fail("owned model fixture process survived cleanup");
  };
  t.after(async () => {
    const errors = [];
    const stage = async (action) => { try { await action(); } catch (error) { errors.push(error); } };
    for (const client of clients) client.close();
    for (const view of views) await stage(async () => { if (view.child.exitCode === null && view.child.signalCode === null) view.child.kill("SIGKILL"); await view.done; });
    if (daemon) await stage(async () => { daemon.child.kill("SIGTERM"); await daemon.exit; });
    if (host && host.exitCode === null && host.signalCode === null) await stage(async () => {
      const control = await Client.connect(endpoint, { token, epoch: epoch + 1 });
      try { await control.request("host.drain", { approval_id: randomUUID(), grace_ms: 0 }); assert.deepEqual(control.auditErrors, []); }
      finally { await control.close(); }
      await Promise.race([hostExit, sleep(3_000)]);
    });
    // Capture the fixture's own proof even if an earlier attach assertion failed.
    if (proofPath && existsSync(proofPath)) await stage(async () => {
      const proof = JSON.parse(readFileSync(proofPath, "utf8"));
      if (!owned.some((row) => row.pid === proof.pid)) {
        assert.ok(proof.started, "fixture must record its own first birth, never adopt a later PID");
        owned.push({ pid: proof.pid, started: proof.started, executable: node, argv: [node, proof.script] });
      }
    });
    for (const row of owned) await stage(() => stopOwned(row));
    for (const row of owned) await stage(async () => assert.notEqual(birth(row.pid), row.started));
    assert.deepEqual(errors.map((error) => error.message), [], "independent fixture cleanup stages must all finish");
  });
  const support = tempSupport(t), parent = dirname(support), repo = join(parent, "repository");
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 }); mkdirSync(repo, { mode: 0o700 });
  proofPath = join(parent, "child-proof.json");
  const marker = `REAL_MODEL_${randomBytes(8).toString("hex")}`, script = join(repo, "child.mjs");
  writeFileSync(script, `import {writeFileSync} from 'node:fs';\nimport {execFileSync} from 'node:child_process';\nconst started=execFileSync('/bin/ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',timeout:1000,maxBuffer:65536}).trim();\nwriteFileSync(${JSON.stringify(proofPath)},JSON.stringify({pid:process.pid,started,script:process.argv[1],cwd:process.cwd()}));\nprocess.stdout.write('\\x1b[2J\\x1b[H${marker}\\n');\nprocess.stdin.on('data',bytes=>process.stdout.write('INPUT:'+bytes.toString()));\n`, { flag: "wx", mode: 0o600 });
  for (const args of [["init", "-q", "-b", "main", repo], ["-C", repo, "add", "child.mjs"],
    ["-C", repo, "-c", "user.name=Kairos Test", "-c", "user.email=fixture@localhost", "commit", "-q", "-m", "Model fixture"]]) {
    const result = spawnSync("/usr/bin/git", args, { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, encoding: "utf8", timeout: 10_000, maxBuffer: 262_144 });
    assert.ifError(result.error); assert.equal(result.status, 0, result.stderr);
  }
  endpoint = join(support, "run", "pty.sock"); token = randomBytes(32).toString("hex");
  const tokenFile = join(support, "run", "pty.token"), log = join(parent, "native.log");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const hostArgs = ["--endpoint", endpoint, "--token-file", tokenFile, "--model", "process", "--model-entry", MODEL, "--node-path", node, "--log-file", log];
  host = spawn(native, hostArgs, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "", captured = 0, hostError;
  host.once("error", (error) => { hostError = error; });
  const collect = (bytes) => { captured += bytes.length; if (captured <= 262_144) stderr += bytes.toString(); };
  host.stdout.on("data", collect); host.stderr.on("data", collect);
  hostExit = new Promise((resolve) => host.once("close", (code, signal) => resolve({ code, signal })));
  const hostBirth = birth(host.pid); assert.ok(hostBirth); owned.push({ pid: host.pid, started: hostBirth, executable: native, argv: [native, ...hostArgs] });
  await waitConnectable(endpoint);
  const modelReady = await wait(() => {
    assert.ifError(hostError); assert.equal(host.exitCode, null, stderr); assert.ok(captured <= 262_144, "host capture overflow");
    if (!existsSync(log)) return false;
    const text = readFileSync(log, "utf8"); assert.ok(Buffer.byteLength(text) <= 262_144, "native readiness log exceeds fixture bound");
    const complete = text.slice(0, text.lastIndexOf("\n") + 1);
    return complete.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((row) => row.event === "model_ready");
  });
  const modelBirth = birth(modelReady.pid); assert.ok(modelBirth); owned.push({ pid: modelReady.pid, started: modelBirth, executable: node, argv: [node, MODEL] });
  const connect = async () => {
    const client = await ksp.KspClient.connect(socketPath(support), { strict: true }); clients.push(client);
    const hello = await client.hello({ token: daemon.token, role: "cli", capabilities: ["terminal.stream"] });
    assert.equal(hello.ok, true); assert.equal(hello.body.host_link, "attached"); epoch = hello.body.daemon_epoch; return client;
  };
  daemon = await startReady(t, support); let observer = await connect();
  const request = async (type, body) => { const result = await observer.request(type, body); assert.equal(result.ok, true, JSON.stringify(result.error)); return result.body; };
  const project = await request("project.create", { command_id: uuidv7(), name: "Model integration" });
  const repository = await request("project.add_repository", { command_id: uuidv7(), project_id: project.project_id, path: repo });
  const task = await request("task.create", { command_id: uuidv7(), project_id: project.project_id, title: "Real terminal model" });
  const created = await request("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "generic", provider_options: { argv: [node, script] }, cols: 80, rows: 24 });
  key = { session_id: created.session_id, runtime_epoch: created.runtime_epoch };
  const proof = await wait(() => existsSync(proofPath) && JSON.parse(readFileSync(proofPath, "utf8")));
  const childBirth = proof.started; assert.ok(childBirth); assert.equal(birth(proof.pid), childBirth); owned.push({ pid: proof.pid, started: childBirth, executable: node, argv: [node, script] });
  const attach = async () => {
    const child = spawn(node, [CLI, "session", "attach", key.session_id, "--epoch", String(key.runtime_epoch), "--support", support], { stdio: ["pipe", "pipe", "pipe"] });
    const row = { child, stdout: "", stderr: "", bytes: 0, result: null, error: null };
    child.once("error", (error) => { row.error = error; });
    for (const field of ["stdout", "stderr"]) child[field].on("data", (bytes) => { row.bytes += bytes.length; if (row.bytes <= 262_144) row[field] += bytes.toString(); else child.kill("SIGKILL"); });
    row.done = new Promise((resolve) => child.once("close", (code, signal) => { row.result = { code, signal }; resolve(row.result); })); views.push(row);
    await wait(() => { assert.ifError(row.error); assert.equal(row.result, null, row.stderr); assert.ok(row.bytes <= 262_144); return row.stderr.includes("attached to") && row.stdout.includes(marker); });
    return row;
  };
  const first = await attach(); first.child.stdin.end(); assert.deepEqual(await first.done, { code: 0, signal: null });
  assert.match(first.stderr, /input finished; detached, and the session keeps running/);
  assert.equal(birth(host.pid), hostBirth); assert.equal(birth(proof.pid), childBirth);
  const verifySnapshot = async (meta, from) => {
    assert.equal(meta.session_id, key.session_id); assert.equal(meta.runtime_epoch, key.runtime_epoch);
    const chunks = await wait(() => { const rows = observer.binaries.slice(from).filter((row) => row.binType === ksp.BIN.snapshot_chunk && row.sessionId === key.session_id && row.runtimeEpoch === key.runtime_epoch); return rows.length >= meta.chunks ? rows : false; });
    assert.equal(chunks.length, meta.chunks); assert.equal(new Set(chunks.map((row) => row.position)).size, meta.chunks);
    chunks.sort((left, right) => left.position - right.position);
    assert.deepEqual(chunks.map((row) => row.position), Array.from({ length: meta.chunks }, (_, index) => index));
    const bytes = Buffer.concat(chunks.map((row) => row.payload));
    assert.equal(bytes.length, meta.bytes); assert.equal(sha(bytes), meta.sha256); assert.equal(meta.fidelity, "declared");
    assert.equal(meta.engine.name, "@xterm/headless"); assert.equal(meta.engine.version, "6.0.0"); assert.ok(bytes.toString().includes(marker));
    return meta;
  };
  const snapshot = async () => {
    // A second attached view exercises shared native subscription and the
    // attached-query hold/tail path without acquiring the CLI's writer lease.
    const beforeAttach = observer.binaries.length;
    const attached = await request("session.attach", { ...key, after_seq: null, view_id: "observer-snapshot" });
    assert.equal(attached.mode, "snapshot"); assert.ok(attached.snapshot);
    await verifySnapshot(attached.snapshot, beforeAttach);
    const beforeQuery = observer.binaries.length;
    const result = await request("terminal.snapshot", { ...key, max_bytes: 262_144 });
    return verifySnapshot(result.snapshot, beforeQuery);
  };
  await snapshot(); observer.close(); daemon.child.kill("SIGTERM"); assert.equal((await daemon.exit).code, 0, daemon.stderr());
  assert.equal(birth(host.pid), hostBirth); assert.equal(birth(proof.pid), childBirth); assert.equal(birth(modelReady.pid), modelBirth);
  daemon = await startReady(t, support); observer = await connect();
  const second = await attach(); second.child.stdin.write("continued-after-restart\n");
  await wait(() => second.stdout.includes("INPUT:continued-after-restart")); await snapshot();
  assert.equal(birth(host.pid), hostBirth); assert.equal(birth(proof.pid), childBirth); assert.equal(birth(modelReady.pid), modelBirth);
  second.child.stdin.end(); assert.deepEqual(await second.done, { code: 0, signal: null });
  assert.match(second.stderr, /input finished; detached, and the session keeps running/);
  for (const client of clients) assert.deepEqual(client.violations, []);
  const terminated = await request("session.terminate", { command_id: uuidv7(), ...key, grace_ms: 0 }); assert.equal(terminated.receipt.replayed, false);
  await wait(() => birth(proof.pid) !== childBirth);
});
