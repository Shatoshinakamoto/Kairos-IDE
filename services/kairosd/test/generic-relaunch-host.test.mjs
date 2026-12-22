// One new actual generic relaunch workflow, independent of force-termination fixtures.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { RELAUNCH_LABEL } from "@kairos/providers";
import { uuidv7 } from "@kairos/storage";
import { openReaderDatabase } from "../../../packages/storage/dist/open.js";
import { Client } from "../../../conformance/pty/lib/client.mjs";
import { waitConnectable } from "../../../conformance/pty/lib/harness.mjs";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";

const CLI = fileURLToPath(new URL("../../../apps/cli/dist/main.js", import.meta.url));
const MODEL = fileURLToPath(new URL("../../kairos-term/main.mjs", import.meta.url));
function lookup(file, args) {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 1_000, maxBuffer: 262_144 });
  assert.ifError(result.error); return result;
}
function birth(pid) {
  const result = lookup("/bin/ps", ["-p", String(pid), "-o", "lstart="]);
  if (result.status === 1 && result.stdout.trim() === "") return null;
  assert.equal(result.status, 0); return result.stdout.trim();
}
function signalOwned(row, signal) {
  if (birth(row.pid) !== row.started) return false;
  const executable = lookup("lsof", ["-a", "-p", String(row.pid), "-d", "txt", "-Fn"]);
  assert.equal(executable.status, 0); assert.ok(executable.stdout.split("\n").includes(`n${row.executable}`));
  const argv = lookup("/bin/ps", ["-ww", "-p", String(row.pid), "-o", "args="]);
  assert.equal(argv.status, 0); assert.equal(argv.stdout.trim(), row.argv.join(" "));
  if (birth(row.pid) !== row.started) return false;
  try { process.kill(row.pid, signal); return true; } catch (error) { if (error.code !== "ESRCH") throw error; return false; }
}

test("owned host loss permits one explicit generic relaunch through concurrent actual CLI commands and durable receipt replay", { timeout: 60_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  assert.equal(process.version, "v24.24.0");
  const node = realpathSync(process.env.KAIROS_PINNED_NODE ?? process.execPath), native = realpathSync(process.env.KAIROS_PTY_BIN);
  assert.equal(node, realpathSync(process.execPath)); assert.ok(existsSync(MODEL));
  const clients = [], commands = [], hosts = [], owned = [];
  let daemon, reader, endpoint, token, tokenFile, parent, script, proofDir, daemonEpoch = 0;
  const wait = async (predicate) => { for (;;) { const value = await predicate(); if (value) return value; await sleep(20, undefined, { signal: t.signal }); } };
  const proofs = () => proofDir && existsSync(proofDir) ? readdirSync(proofDir).filter((name) => /^child-\d+-\d+\.json$/.test(name)).map((name) => JSON.parse(readFileSync(join(proofDir, name), "utf8"))) : [];
  const collectChildren = () => {
    for (const proof of proofs()) if (!owned.some((row) => row.pid === proof.pid && row.started === proof.started)) {
      assert.ok(proof.started); assert.equal(proof.script, script);
      const child = { pid: proof.pid, started: proof.started, executable: node, argv: [node, script] }; owned.push(child);
      if (birth(proof.pid) !== proof.started) continue;
      const relation = lookup("/bin/ps", ["-p", String(proof.pid), "-o", "ppid="]); assert.equal(relation.status, 0);
      const keeperPid = Number(relation.stdout.trim()), started = birth(keeperPid); assert.ok(started);
      const parent = lookup("/bin/ps", ["-p", String(keeperPid), "-o", "ppid="]); assert.equal(parent.status, 0);
      assert.equal(Number(parent.stdout.trim()), hosts.at(-1).identity.pid, "fixture keeper must belong to the fresh owned host");
      child.keeper = { pid: keeperPid, started, executable: native, argv: [native, "--kairos-session-keeper"] }; owned.push(child.keeper);
    }
  };
  t.after(async () => {
    const errors = [], stage = async (action) => { try { await action(); } catch (error) { errors.push(error.message); } };
    for (const client of clients) client.close();
    for (const row of commands) await stage(async () => { if (!row.result) row.child.kill("SIGKILL"); await row.done; });
    await stage(async () => reader?.close());
    if (daemon) await stage(async () => { daemon.child.kill("SIGTERM"); await daemon.exit; });
    for (const host of hosts) if (host.child.exitCode === null && host.child.signalCode === null) await stage(async () => {
      const control = await Client.connect(endpoint, { token, epoch: daemonEpoch + 1 });
      try { await control.request("host.drain", { approval_id: randomUUID(), grace_ms: 0 }); assert.deepEqual(control.auditErrors, []); }
      finally { await control.close(); }
      await Promise.race([host.done, sleep(3_000)]);
    });
    await stage(async () => collectChildren());
    for (const row of owned) await stage(async () => {
      for (const signal of ["SIGTERM", "SIGKILL"]) {
        if (birth(row.pid) !== row.started) return;
        signalOwned(row, signal); const end = performance.now() + 3_000;
        while (birth(row.pid) === row.started && performance.now() < end) await sleep(20);
      }
      assert.notEqual(birth(row.pid), row.started, "owned original birth survived independent cleanup");
    });
    for (const row of owned) await stage(async () => assert.notEqual(birth(row.pid), row.started));
    assert.deepEqual(errors, [], "all independent cleanup and absence audits must finish");
  });
  const support = tempSupport(t); parent = dirname(support); const repo = join(parent, "repository");
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 }); mkdirSync(repo, { mode: 0o700 });
  proofDir = join(parent, "proofs"); mkdirSync(proofDir, { mode: 0o700 }); script = join(repo, "child.mjs");
  const marker = `GENERIC_RELAUNCH_${randomBytes(8).toString("hex")}`;
  // No HUP handler or escaped process group: ordinary child lifetime is intentional.
  writeFileSync(script, `import {writeFileSync,renameSync} from 'node:fs';\nimport {execFileSync} from 'node:child_process';\nconst started=execFileSync('/bin/ps',['-p',String(process.pid),'-o','lstart='],{encoding:'utf8',timeout:1000,maxBuffer:65536}).trim();\nconst file=${JSON.stringify(proofDir)}+'/child-'+process.pid+'-'+Date.now()+'.json';\nwriteFileSync(file+'.tmp',JSON.stringify({pid:process.pid,started,script:process.argv[1],cwd:process.cwd()}));renameSync(file+'.tmp',file);\nprocess.stdout.write('\\x1b[2J\\x1b[H${marker}\\n');process.stdin.on('data',bytes=>process.stdout.write('INPUT:'+bytes.toString()));\n`, { flag: "wx", mode: 0o600 });
  for (const args of [["init", "-q", "-b", "main", repo], ["-C", repo, "add", "child.mjs"], ["-C", repo, "-c", "user.name=Kairos Test", "-c", "user.email=fixture@localhost", "commit", "-q", "-m", "Generic relaunch fixture"]]) {
    const result = spawnSync("/usr/bin/git", args, { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }, encoding: "utf8", timeout: 10_000, maxBuffer: 262_144 });
    assert.ifError(result.error); assert.equal(result.status, 0, result.stderr);
  }
  endpoint = join(support, "run", "pty.sock"); tokenFile = join(support, "run", "pty.token"); token = randomBytes(32).toString("hex"); writeFileSync(tokenFile, token, { mode: 0o600 });
  const logRows = (host) => {
    if (!existsSync(host.log)) return [];
    const text = readFileSync(host.log, "utf8"); assert.ok(Buffer.byteLength(text) <= 262_144);
    return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line));
  };
  const startHost = async () => {
    const log = join(parent, `host-${hosts.length + 1}.log`), argv = [native, "--endpoint", endpoint, "--token-file", tokenFile, "--model", "process", "--model-entry", MODEL, "--node-path", node, "--log-file", log];
    const child = spawn(native, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    const host = { child, log, error: null, bytes: 0, stderr: "" }; hosts.push(host);
    child.once("error", (error) => { host.error = error; });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (bytes) => { host.bytes += bytes.length; if (host.bytes <= 262_144) host.stderr += bytes.toString(); });
    host.done = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
    host.identity = { pid: child.pid, started: birth(child.pid), executable: native, argv }; assert.ok(host.identity.started); owned.push(host.identity);
    await waitConnectable(endpoint);
    const ready = await wait(() => { assert.ifError(host.error); assert.equal(child.exitCode, null, host.stderr); assert.ok(host.bytes <= 262_144); return logRows(host).find((row) => row.event === "model_ready"); });
    const model = { pid: ready.pid, started: birth(ready.pid), executable: node, argv: [node, MODEL] }; assert.ok(model.started);
    const relation = lookup("/bin/ps", ["-p", String(model.pid), "-o", "ppid="]); assert.equal(relation.status, 0); assert.equal(Number(relation.stdout.trim()), child.pid);
    owned.push(model); host.model = model; return host;
  };
  const firstHost = await startHost(); daemon = await startReady(t, support);
  const connect = async () => {
    const client = await ksp.KspClient.connect(socketPath(support), { strict: true }); clients.push(client);
    const hello = await client.hello({ token: daemon.token, role: "cli", capabilities: ["terminal.stream"] }); assert.equal(hello.ok, true); daemonEpoch = hello.body.daemon_epoch;
    if (hello.body.host_link !== "attached") { client.close(); return false; } return client;
  };
  const observer = await wait(connect);
  const request = async (type, body) => { const response = await observer.request(type, body); assert.equal(response.ok, true, JSON.stringify(response.error)); return response.body; };
  const project = await request("project.create", { command_id: uuidv7(), name: "Generic host-loss workflow" });
  const repository = await request("project.add_repository", { command_id: uuidv7(), project_id: project.project_id, path: repo });
  const task = await request("task.create", { command_id: uuidv7(), project_id: project.project_id, title: "Explicit new generic process" });
  const created = await request("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "generic", provider_options: { argv: [node, script] }, cols: 80, rows: 24 });
  reader = openReaderDatabase({ supportDir: support });
  const session = () => reader.prepare("SELECT id,agent_id,task_id,workspace_id,runtime_id,epoch,state,ended FROM sessions WHERE id = ?").get(created.session_id);
  await wait(() => proofs().length === 1); collectChildren(); const firstChild = owned.find((row) => row.argv[1] === script);
  assert.equal(birth(firstChild.pid), firstChild.started); const before = session(); assert.equal(before.epoch, 1);
  assert.equal(reader.prepare("SELECT provider_session_id FROM agents WHERE id = ?").get(before.agent_id).provider_session_id, null);
  assert.equal(signalOwned(firstHost.identity, "SIGKILL"), true);
  await firstHost.done;
  await wait(() => [firstHost.identity, firstHost.model, firstChild, firstChild.keeper].every((row) => birth(row.pid) !== row.started));
  await wait(() => session().ended === "runtime_lost");
  assert.equal(session().epoch, 1); assert.equal(session().runtime_id, before.runtime_id);
  assert.equal(reader.prepare("SELECT COUNT(*) AS n FROM operations WHERE kind = 'session.resume'").get().n, 0);
  assert.equal(reader.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'runtime.started' AND aggregate_id = ?").get(created.session_id).n, 1, "host loss never starts a generation automatically");
  // The healthy KSP connection survives host loss. Explicit resume, rather
  // than background probing, adopts this newly started replacement host.
  const secondHost = await startHost();
  assert.equal(session().epoch, 1); assert.equal(session().runtime_id, before.runtime_id);
  assert.equal(logRows(secondHost).filter((row) => row.event === "spawn").length, 0, "replacement host alone cannot relaunch the session");
  const cli = (args) => {
    const child = spawn(node, [CLI, ...args, "--support", support], { stdio: ["pipe", "pipe", "pipe"] });
    const row = { child, stdout: "", stderr: "", bytes: 0, error: null, result: null }; commands.push(row);
    child.once("error", (error) => { row.error = error; });
    for (const field of ["stdout", "stderr"]) child[field].on("data", (bytes) => { row.bytes += bytes.length; if (row.bytes <= 262_144) row[field] += bytes.toString(); else child.kill("SIGKILL"); });
    row.done = new Promise((resolve) => child.once("close", (code, signal) => { row.result = { code, signal }; resolve(row.result); })); return row;
  };
  const finished = async (row) => { assert.deepEqual(await row.done, { code: 0, signal: null }, row.stderr); assert.ifError(row.error); assert.ok(row.bytes <= 262_144); return row; };
  const resumeId = uuidv7(), args = ["session", "resume", created.session_id, "--command-id", resumeId, "--json"];
  const pair = [cli(args), cli(args)]; for (const row of pair) row.child.stdin.end(); await Promise.all(pair.map(finished));
  const answers = pair.map((row) => JSON.parse(row.stdout));
  for (const answer of answers) {
    assert.equal(answer.status, "done"); assert.equal(answer.command_id, resumeId); assert.deepEqual(answer.receipt_problems, []);
    assert.equal(answer.receipt.type, "session.resume"); assert.equal(answer.response.body.session_id, created.session_id); assert.equal(answer.response.body.runtime_epoch, 2);
    assert.equal(answer.response.body.relaunch_label, RELAUNCH_LABEL);
  }
  assert.deepEqual(answers.map((answer) => answer.receipt.replayed).sort(), [false, true]);
  const adopted = await connect(); assert.ok(adopted, "completed explicit resume must attach the replacement host"); adopted.close();
  await wait(() => proofs().length === 2); collectChildren(); const secondChild = owned.find((row) => row.argv[1] === script && (row.pid !== firstChild.pid || row.started !== firstChild.started));
  assert.ok(secondChild); assert.equal(birth(secondChild.pid), secondChild.started);
  const after = session(); for (const field of ["id", "agent_id", "task_id", "workspace_id"]) assert.equal(after[field], before[field]);
  assert.equal(after.epoch, 2); assert.notEqual(after.runtime_id, before.runtime_id);
  assert.equal(reader.prepare("SELECT provider_session_id FROM agents WHERE id = ?").get(after.agent_id).provider_session_id, null);
  const operations = reader.prepare("SELECT kind,phase,client_role,recovery_payload FROM operations WHERE command_id = ?").all(resumeId);
  assert.equal(operations.length, 1); assert.deepEqual([operations[0].kind, operations[0].phase, operations[0].client_role], ["session.resume", "applied", "cli"]);
  assert.equal(JSON.parse(operations[0].recovery_payload).resume_mode, "relaunch");
  const receipts = reader.prepare("SELECT command_id,command_type,client_role,result_json FROM command_receipts WHERE command_id = ?").all(resumeId);
  assert.equal(receipts.length, 1); assert.equal(receipts[0].command_type, "session.resume"); assert.equal(receipts[0].client_role, "cli");
  assert.equal(logRows(secondHost).filter((row) => row.event === "spawn").length, 1);
  const effects = () => ({ session: session(), operations: reader.prepare("SELECT * FROM operations WHERE command_id = ?").all(resumeId), receipts: reader.prepare("SELECT * FROM command_receipts WHERE command_id = ?").all(resumeId), starts: reader.prepare("SELECT * FROM events WHERE type = 'runtime.started' AND aggregate_id = ? ORDER BY seq").all(created.session_id), spawns: logRows(secondHost).filter((row) => row.event === "spawn") });
  const durable = effects(), retry = cli(["retry", resumeId]); retry.child.stdin.end(); await finished(retry);
  assert.ok(retry.stdout.includes(RELAUNCH_LABEL)); assert.match(retry.stdout, /replayed    yes/); assert.deepEqual(effects(), durable);
  const view = cli(["session", "attach", created.session_id, "--epoch", "2"]);
  await wait(() => { assert.ifError(view.error); assert.equal(view.result, null, view.stderr); return view.stderr.includes("attached to") && view.stdout.includes(marker); });
  view.child.stdin.write("continued-generic\n"); await wait(() => view.stdout.includes("INPUT:continued-generic"));
  const from = observer.binaries.length, snapshot = await request("terminal.snapshot", { session_id: created.session_id, runtime_epoch: 2, max_bytes: 262_144 });
  const meta = snapshot.snapshot, chunks = await wait(() => { const rows = observer.binaries.slice(from).filter((row) => row.binType === ksp.BIN.snapshot_chunk && row.sessionId === created.session_id && row.runtimeEpoch === 2); return rows.length >= meta.chunks ? rows : false; });
  chunks.sort((left, right) => left.position - right.position); assert.deepEqual(chunks.map((row) => row.position), Array.from({ length: meta.chunks }, (_, index) => index));
  const payload = Buffer.concat(chunks.map((row) => row.payload)); assert.equal(payload.length, meta.bytes); assert.equal(createHash("sha256").update(payload).digest("hex"), meta.sha256);
  assert.equal(meta.engine.name, "@xterm/headless"); assert.equal(meta.engine.version, "6.0.0"); assert.equal(meta.fidelity, "declared"); assert.ok(payload.toString().includes(marker));
  view.child.stdin.end(); await finished(view); assert.equal(birth(secondChild.pid), secondChild.started);
  await request("session.terminate", { command_id: uuidv7(), session_id: created.session_id, runtime_epoch: 2, grace_ms: 0 }); await wait(() => birth(secondChild.pid) !== secondChild.started);
  for (const client of clients) assert.deepEqual(client.violations, []);
});
