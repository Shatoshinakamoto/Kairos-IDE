// The CLI's receipt and retry rules (M4 section 7) against the scripted
// kairosd: a lost answer is retried with the same command_id, kairosd's
// receipt is replayed, and no command_id ever causes a second effect.
// Development evidence for M4-C6, M4-C7 and M1-C12; the gate rows run
// against real kairosd in cli-host.test.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, Journal, resolveEndpoint, run, runMutation } from "@kairos/cli";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";
import { replaceFile } from "../dist/journal.js";
import { cli, startFake } from "./fake-kairosd.mjs";

const create = (fake, extra = [], env = {}) => cli(run, ["session", "create", "--support", fake.support, "--task", "t1", "--agent", "a1", "--cwd", "/tmp", "--json", ...extra, "--", "/bin/cat"], { env });
const journalOf = (fake) => new Journal(resolveEndpoint({ support: fake.support }).journalDir);
/** A UUIDv7 whose timestamp is `ms`. */
const v7At = (ms) => {
  const hex = ms.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7abc-8def-0123456789ab`;
};

for (const servesReceipts of [false, true]) {
  const label = servesReceipts ? "kairosd serving M4 receipts" : "today's Phase 0 kairosd";
  test(`create journals before sending, succeeds once, and records the outcome (${label})`, async (t) => {
    const fake = await startFake(t, { servesReceipts });
    const r = await create(fake);
    assert.equal(r.code, EXIT.ok, r.err);
    const result = r.json();
    assert.equal(result.status, "done");
    assert.equal(result.attempts, 1);
    assert.equal(fake.totalSpawns(), 1);
    assert.equal(result.receipt?.replayed ?? null, servesReceipts ? false : null);
    assert.deepEqual(result.receipt_problems, []);
    const entry = journalOf(fake).read(result.command_id);
    assert.equal(entry.status, "done");
    assert.equal(entry.input_hash, result.input_hash);
    // Windows has no file modes: there the journal is private because the support folder is in the user's profile, which other accounts cannot read.
    if (!IS_WINDOWS) assert.equal(journalOf(fake).modeOf(result.command_id), 0o600);
  });

  test(`a lost answer after the effect is retried with the same command_id and replays, one spawn (${label})`, async (t) => {
    const fake = await startFake(t, { servesReceipts });
    fake.faults.dropAfterEffect = 1;
    const r = await create(fake);
    assert.equal(r.code, EXIT.ok, r.err);
    const result = r.json();
    assert.equal(result.attempts, 2);
    assert.equal(fake.effects.spawns.get(result.command_id), 1);
    assert.deepEqual(new Set(fake.requests.map((q) => q.command_id)), new Set([result.command_id]), "every attempt reused one command_id");
    if (servesReceipts) assert.equal(result.receipt.replayed, true);
    assert.equal(fake.sessions.length, 1);
  });
}

test("a connection dropped before the effect is retried and runs exactly once", async (t) => {
  const fake = await startFake(t);
  fake.faults.dropBeforeEffect = 2;
  const r = await create(fake);
  assert.equal(r.code, EXIT.ok, r.err);
  assert.equal(r.json().attempts, 3);
  assert.equal(fake.totalSpawns(), 1);
});

test("retryable errors are retried; E_HOST_LOST with host_error E_AUTH and other non-retryable codes are not", async (t) => {
  const fake = await startFake(t);
  fake.faults.errorsBefore.push({ code: "E_HOST_LOST", message: "no host", retryable: true }, { code: "E_BUSY", message: "busy", retryable: true });
  const ok = await create(fake);
  assert.equal(ok.code, EXIT.ok, ok.err);
  assert.equal(ok.json().attempts, 3);

  fake.faults.errorsBefore.push({ code: "E_HOST_LOST", message: "host refused kairosd", retryable: false, details: { host_error: "E_AUTH" } });
  const auth = await create(fake);
  assert.equal(auth.code, EXIT.refused);
  assert.equal(auth.json().attempts, 1);
  assert.equal(auth.json().status, "refused");

  fake.faults.errorsBefore.push({ code: "E_LIMIT_SESSIONS", message: "full", retryable: true }, { code: "E_INVALID_ARGUMENT", message: "bad", retryable: false });
  const invalid = await create(fake);
  assert.equal(invalid.code, EXIT.refused);
  assert.equal(invalid.json().attempts, 2);
  assert.equal(fake.totalSpawns(), 1, "only the first command ran");
});

test("E_IN_PROGRESS waits at least 1 s before asking again, and phase review stops for a human", async (t) => {
  const fake = await startFake(t);
  const waits = [];
  const sleep = async (ms) => void waits.push(ms);
  fake.faults.errorsBefore.push({ code: "E_IN_PROGRESS", message: "open", retryable: true, details: { operation_id: "op", phase: "intended" } });
  const r = await cli(run, ["session", "create", "--support", fake.support, "--task", "t", "--agent", "a", "--json", "--", "/bin/cat"], { sleep });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.ok(waits[0] >= 1_000, `waited ${waits[0]} ms`);

  fake.faults.errorsBefore.push({ code: "E_IN_PROGRESS", message: "stopped", retryable: true, details: { operation_id: "op", phase: "review" } });
  const review = await cli(run, ["session", "create", "--support", fake.support, "--task", "t", "--agent", "a", "--", "/bin/cat"], { sleep });
  assert.equal(review.code, EXIT.pending);
  assert.match(review.err, /stopped for review/);
  assert.match(review.err, /kairos retry [0-9a-f-]{36}/);
});

test("E_NOT_READY while kairosd recovers is retried until it is ready", async (t) => {
  const fake = await startFake(t, { recoveringMs: 300 });
  const r = await cli(run, ["session", "create", "--support", fake.support, "--task", "t", "--agent", "a", "--json", "--", "/bin/cat"], { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.ok(r.json().attempts >= 2);
  assert.equal(fake.totalSpawns(), 1);
});

test("an unknown outcome stays pending in the journal, and `kairos retry` later replays it without a second effect", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  fake.faults.dropAfterEffect = 1;
  fake.faults.dropReplies = 2;
  const first = await create(fake, ["--retries", "2"]);
  assert.equal(first.code, EXIT.pending);
  const { command_id } = first.json();
  assert.equal(journalOf(fake).read(command_id).status, "pending");
  assert.equal(fake.totalSpawns(), 1, "the effect landed once although no answer arrived");

  const again = await cli(run, ["retry", command_id, "--support", fake.support, "--json"]);
  assert.equal(again.code, EXIT.ok, again.err);
  assert.equal(again.json().receipt.replayed, true);
  assert.equal(again.json().command_id, command_id);
  assert.equal(fake.totalSpawns(), 1);
  assert.equal(journalOf(fake).read(command_id).status, "done");
});

test("two concurrent sends of one command_id cause one effect, and both get the same body", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  fake.faults.delayMs = 50;
  const id = v7At(Date.now());
  const [a, b] = await Promise.all([create(fake, ["--command-id", id]), create(fake, ["--command-id", id])]);
  assert.equal(a.code, EXIT.ok, a.err);
  assert.equal(b.code, EXIT.ok, b.err);
  assert.equal(fake.effects.spawns.get(id), 1);
  const [ra, rb] = [a.json(), b.json()];
  assert.equal(ra.response.body.session_id, rb.response.body.session_id);
  assert.deepEqual([ra.receipt.replayed, rb.receipt.replayed].sort(), [false, true]);
});

test("M4-C7 through the CLI: a reused command_id with another body or type is refused with no effect, and the original journal entry is kept", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  const original = await create(fake);
  const id = original.json().command_id;
  const before = readFileSync(join(journalOf(fake).dir, `${id}.json`), "utf8");

  const changed = await cli(run, ["session", "create", "--support", fake.support, "--task", "t1", "--agent", "a1", "--cwd", "/tmp", "--json", "--command-id", id, "--", "/bin/sh"]);
  assert.equal(changed.code, EXIT.refused);
  assert.equal(changed.json().response.error.code, "E_IDEMPOTENCY_CONFLICT");
  assert.equal(changed.json().journaled, false);

  const otherType = await cli(run, ["session", "terminate", original.json().response.body.session_id, "--epoch", "1", "--support", fake.support, "--json", "--command-id", id]);
  assert.equal(otherType.code, EXIT.refused);
  assert.equal(otherType.json().response.error.code, "E_IDEMPOTENCY_CONFLICT");

  assert.equal(fake.totalSpawns(), 1);
  assert.equal(fake.effects.terminations.size, 0);
  assert.equal(readFileSync(join(journalOf(fake).dir, `${id}.json`), "utf8"), before);
});

test("M4-C7 through the CLI: an expired command_id without a receipt is refused once; one with a receipt replays", async (t) => {
  const fake = await startFake(t, { servesReceipts: true, ageCheck: true });
  const old = v7At(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const expired = await create(fake, ["--command-id", old]);
  assert.equal(expired.code, EXIT.refused);
  assert.equal(expired.json().response.error.code, "E_COMMAND_EXPIRED");
  assert.equal(expired.json().attempts, 1);
  assert.equal(fake.totalSpawns(), 0);

  // A receipt committed long ago (the fake skips the age check for a known command_id, as section 7.2's order requires).
  const kept = v7At(Date.now() - 8 * 24 * 60 * 60 * 1000 + 1);
  fake.receipts.set(kept, { command_id: kept, type: "session.create", hash: expired.json().input_hash, response: { ok: true, body: { session_id: "0190a8f2-1111-7222-8333-444455556666", runtime_epoch: 1, created: true } }, committed_at: "2026-11-10T00:00:00.000Z" });
  const replay = await create(fake, ["--command-id", kept]);
  assert.equal(replay.code, EXIT.ok, replay.err);
  assert.equal(replay.json().receipt.replayed, true);
  assert.equal(fake.totalSpawns(), 0);
});

test("E_SPAWN_FAILED is a receipted outcome: exit 1, and a retry replays the same error without a second spawn", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  const r = await cli(run, ["session", "create", "--support", fake.support, "--task", "t", "--agent", "a", "--json", "--", "/nonexistent"]);
  assert.equal(r.code, EXIT.failed);
  const id = r.json().command_id;
  assert.equal(r.json().response.error.code, "E_SPAWN_FAILED");
  assert.equal(r.json().receipt.replayed, false);
  const again = await cli(run, ["retry", id, "--support", fake.support, "--json"]);
  assert.equal(again.code, EXIT.failed);
  assert.equal(again.json().receipt.replayed, true);
  assert.equal(fake.effects.spawns.get(id), 1);
});

test("env values never reach the journal; a retry reads them from its own shell and refuses a changed value", async (t) => {
  const fake = await startFake(t);
  fake.faults.dropAfterEffect = 1;
  fake.faults.dropReplies = 1;
  const secret = "s3cr3t-value-7f1a";
  const r = await create(fake, ["--retries", "1", "--env", "API_KEY", "--env", `LITERAL=${secret}-lit`], { API_KEY: secret });
  assert.equal(r.code, EXIT.pending);
  const id = r.json().command_id;
  const file = readFileSync(join(journalOf(fake).dir, `${id}.json`), "utf8");
  assert.ok(!file.includes(secret), "the journal holds no env value");
  assert.deepEqual(JSON.parse(file).env_from_environment, ["API_KEY", "LITERAL"]);
  assert.equal(fake.sessions[0].env.API_KEY, secret, "kairosd received the value");

  const missing = await cli(run, ["retry", id, "--support", fake.support]);
  assert.equal(missing.code, EXIT.refused);
  assert.match(missing.err, /set API_KEY, LITERAL in this shell first/);
  const changed = await cli(run, ["retry", id, "--support", fake.support], { env: { API_KEY: "other", LITERAL: `${secret}-lit` } });
  assert.equal(changed.code, EXIT.refused);
  assert.match(changed.err, /E_IDEMPOTENCY_CONFLICT/);
  const same = await cli(run, ["retry", id, "--support", fake.support, "--json"], { env: { API_KEY: secret, LITERAL: `${secret}-lit` } });
  assert.equal(same.code, EXIT.ok, same.err);
  assert.equal(fake.totalSpawns(), 1);
});

test("M4-C6 development run: 1,000 commands over create and terminate with one fault each give 0 command_ids with more than one effect", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  const endpoint = resolveEndpoint({ support: fake.support });
  const journal = new Journal(endpoint.journalDir);
  const faults = ["dropBeforeEffect", "dropAfterEffect", "transient", "none"];
  const live = [];
  let n = 0;
  for (let i = 0; i < 1_000; i += 1) {
    const fault = faults[i % faults.length];
    if (fault === "transient") fake.faults.errorsBefore.push({ code: "E_BUSY", message: "busy", retryable: true });
    else if (fault !== "none") fake.faults[fault] = 1;
    const terminate = i % 2 === 1 && live.length > 0;
    const result = terminate
      ? await runMutation("session.terminate", { ...live.pop(), grace_ms: 0 }, { endpoint, journal, sleep: async () => {} })
      : await runMutation("session.create", { cols: 80, rows: 24, argv: ["/bin/cat"], cwd: "/tmp", env: {}, task_id: "c6", agent_id: "c6", resume_argv: null }, { endpoint, journal, sleep: async () => {} });
    assert.equal(result.status, "done", JSON.stringify(result));
    if (!terminate) live.push({ session_id: result.response.body.session_id, runtime_epoch: result.response.body.runtime_epoch });
    n += 1;
  }
  const effects = [...fake.effects.spawns.values(), ...fake.effects.terminations.values()];
  assert.equal(effects.length, n, "every command had its effect");
  assert.equal(effects.filter((count) => count > 1).length, 0, "no command_id had a second effect");
});

test("a journal file that another program is reading is still replaced (Windows refuses that for as long as it is open)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-journal-"));
  t.after(() => removeFolder(dir));
  const journal = new Journal(dir);
  const entry = { version: 1, command_id: v7At(Date.now()), type: "task.create", input_hash: "0", body: {}, env_from_environment: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(), status: "pending", attempts: [], response: null };
  journal.write(entry);
  // A virus scanner, or `kairos commands` in another terminal: the file is open for a moment.
  const reader = spawn(process.execPath, ["-e", "require('node:fs').openSync(process.argv[1], 'r'); console.log('open'); setTimeout(() => {}, 300)", join(dir, `${entry.command_id}.json`)], { stdio: ["ignore", "pipe", "inherit"] });
  const ended = once(reader, "exit");
  await once(reader.stdout, "data");
  journal.write({ ...entry, status: "done" });
  assert.equal(journal.read(entry.command_id).status, "done");
  assert.deepEqual(readdirSync(dir), [`${entry.command_id}.json`], "no temporary file is left");
  await ended;
});

test("replaceFile tries again only on Windows, only for a file in use, and not for ever", () => {
  const failing = (code, times) => {
    const rename = () => { rename.calls += 1; if (rename.calls <= times) throw Object.assign(new Error(code), { code }); };
    rename.calls = 0;
    return rename;
  };
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    const rename = failing(code, 2);
    replaceFile("a", "b", rename, "win32");
    assert.equal(rename.calls, 3, code);
  }
  for (const [code, platform] of [["EPERM", "darwin"], ["EPERM", "linux"], ["ENOENT", "win32"]]) {
    const rename = failing(code, 1);
    assert.throws(() => replaceFile("a", "b", rename, platform), { code });
    assert.equal(rename.calls, 1, `${code} on ${platform}`);
  }
  const never = failing("EPERM", Infinity);
  assert.throws(() => replaceFile("a", "b", never, "win32"), { code: "EPERM" });
  assert.equal(never.calls, 8);
});
