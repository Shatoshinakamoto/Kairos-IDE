// Focused actual CLI text against strict authenticated KSP. Scripted terminal
// receipts are component evidence only, never native/model continuity proof.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { HandlerRegistry, KspFailure, KspServer } from "@kairos/kairosd";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { kspAddress, prepareAddresses } from "../../../conformance/lib/system.mjs";
const LABEL = "relaunch: no conversation continuity"; // frozen provider contract
async function endpoint(t, { label = true, receipt = "valid", failure = false } = {}) {
  const support = mkdtempSync(join(tmpdir(), "kl-"));
  mkdirSync(join(support, "run"), { mode: 0o700 });
  prepareAddresses(support);
  const token = randomUUID(); writeFileSync(join(support, "run/ksp.token"), token, { mode: 0o600 });
  const stored = new Map(), calls = []; let effects = 0, server, listener;
  t.after(async () => {
    for (const connection of server?.connections ?? []) connection.socket.destroy();
    if (listener?.listening) await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    rmSync(support, { recursive: true, force: true });
  });
  const handlers = new HandlerRegistry().register("session.resume", (_request, body) => {
    calls.push({ type: "session.resume", command_id: body.command_id });
    const hash = ksp.inputHash(body), existing = stored.get(body.command_id);
    if (existing && existing.hash !== hash) throw new KspFailure(ksp.kspError("E_IDEMPOTENCY_CONFLICT", "original request differs"));
    if (!existing) {
      effects += 1;
      stored.set(body.command_id, { hash, body: { session_id: body.session_id, runtime_epoch: 2, ...(label ? { relaunch_label: LABEL } : {}) }, committed_at: new Date().toISOString() });
    }
    const original = stored.get(body.command_id);
    const proof = { command_id: receipt === "wrong-id" ? uuidv7() : body.command_id, type: receipt === "wrong-type" ? "session.create" : "session.resume", input_hash: receipt === "mismatch" ? "0".repeat(64) : hash, committed_at: original.committed_at, replayed: Boolean(existing) };
    if (failure) throw new KspFailure(ksp.kspError("E_SPAWN_FAILED", "scripted failed relaunch", { receipt: proof, relaunch_label: LABEL }));
    return { ...original.body, ...(receipt === "missing" ? {} : { receipt: proof }) };
  });
  server = new KspServer({ registry: ksp.kspRegistry(), handlers, kspToken: token, daemonEpoch: 1, daemonState: () => "ready", hostLink: () => "attached", runtimeToken: () => null,
    onInput() {}, onEvent() {}, onClose() {}, trace() {}, strictSends: true });
  listener = createServer((socket) => server.accept(socket));
  await new Promise((resolve, reject) => { listener.once("error", reject); listener.listen(kspAddress(support), resolve); });
  const command = async (args) => {
    let out = "", err = "";
    const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
    return { code, out, err };
  };
  return { support, command, calls, stored, effects: () => effects };
}
const labelLines = (text) => text.split("\n").filter((line) => line.trim() === LABEL);
test("actual default text resume and retry show the committed relaunch label; replay has no second effect", { timeout: 60_000 }, async (t) => {
  const f = await endpoint(t), session = uuidv7(), id = uuidv7();
  const first = await f.command(["session", "resume", session, "--command-id", id]);
  assert.equal(first.code, EXIT.ok, first.err); assert.equal(first.err, ""); assert.equal(labelLines(first.out).length, 1);
  assert.ok(first.out.includes(`session     ${session} epoch 2`)); assert.match(first.out, /replayed    no: this send ran the command/);
  const original = structuredClone(f.stored.get(id));
  const retry = await f.command(["retry", id]);
  assert.equal(retry.code, EXIT.ok, retry.err); assert.equal(retry.err, ""); assert.equal(labelLines(retry.out).length, 1);
  assert.match(retry.out, /replayed    yes: kairosd returned the stored outcome; nothing ran again/);
  const json = await f.command(["retry", id, "--json"]); assert.equal(json.code, EXIT.ok, json.err);
  const result = JSON.parse(json.out); assert.equal(result.response.body.relaunch_label, LABEL); assert.deepEqual(result.receipt_problems, []); assert.equal(result.receipt.replayed, true);
  assert.deepEqual(f.stored.get(id), original); assert.equal(f.effects(), 1);
  assert.deepEqual(f.calls, Array.from({ length: 3 }, () => ({ type: "session.resume", command_id: id })), "no provider inference or extra RPC");
  const journal = JSON.parse(readFileSync(join(f.support, "cli/commands", `${id}.json`), "utf8"));
  assert.deepEqual(journal.body, { session_id: session }); assert.equal(journal.response.body.relaunch_label, LABEL);
});
test("failed resume and its replay never print a successful relaunch label", { timeout: 60_000 }, async (t) => {
  const f = await endpoint(t, { failure: true }), id = uuidv7();
  for (const args of [["session", "resume", uuidv7(), "--command-id", id], ["retry", id]]) {
    const result = await f.command(args); assert.equal(result.code, EXIT.failed); assert.equal(result.out, "");
    assert.match(result.err, /E_SPAWN_FAILED/); assert.equal(result.err.includes(LABEL), false);
  }
  assert.equal(f.effects(), 1); assert.equal(f.calls.length, 2);
});
test("missing label or absent/forged receipt suppresses the relaunch notice on resume and replay while preserving legacy output", { timeout: 60_000 }, async (t) => {
  for (const options of [{ label: false }, { receipt: "missing" }, { receipt: "mismatch" }, { receipt: "wrong-id" }, { receipt: "wrong-type" }]) {
    const f = await endpoint(t, options), id = uuidv7(), session = uuidv7();
    for (const args of [["session", "resume", session, "--command-id", id], ["retry", id]]) {
      const result = await f.command(args);
      assert.equal(result.code, EXIT.ok, result.err); assert.equal(result.err, "");
      assert.ok(result.out.includes("session.resume done\n"), "legacy done status is unchanged");
      assert.ok(result.out.includes(`session     ${session} epoch 2`), "legacy key is unchanged");
      assert.equal(result.out.includes(LABEL), false, "unvalidated receipt cannot imply a committed generic relaunch");
      if (options.receipt === "mismatch") assert.match(result.out, /PROBLEM.*receipt input_hash/);
      if (options.receipt === "wrong-id") assert.match(result.out, /PROBLEM.*receipt command_id/);
      if (options.receipt === "wrong-type") assert.match(result.out, /PROBLEM.*receipt type/);
    }
    assert.equal(f.calls.length, 2); assert.equal(f.effects(), 1);
  }
});
