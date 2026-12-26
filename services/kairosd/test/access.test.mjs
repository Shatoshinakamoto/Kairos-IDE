// KAI-010 SC8 and M1-C9 on macOS: a private socket directory and socket, and a
// same-user client without the per-install token is refused. Refusing a second
// OS user needs a second account; the 0700 directory is the kernel barrier
// (M1 section 4.2), and that drill is recorded as a human-run step.
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { ADMINISTRATORS_SID, readWindowsAccess, SYSTEM_SID } from "@kairos/providers";
import { client, socketPath, startKairosd, startReady, tempSupport } from "./helpers.mjs";

const mode = (path) => lstatSync(path).mode & 0o777;

test("SC8: the run directory is 0700 and the socket, tokens, and install id are 0600, owned by this user", async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const run = join(support, "run");
  // Windows has no owner ids, modes or socket files. There the support folder's access list keeps other accounts out
  // (windows-acl.ts), so the real list is read. The endpoint is a named pipe, which is still open to other accounts
  // of the PC: closing it is KWB-29, and conformance/survival/sc8-other-user.mjs stays red until then.
  if (IS_WINDOWS) {
    const { user, access } = readWindowsAccess([support, run, join(run, "ksp.token"), join(run, "pty.token")]);
    for (const [path, { owner, rules }] of Object.entries(access)) {
      const allowed = rules.filter((rule) => rule.allow).map((rule) => rule.sid);
      assert.ok(allowed.includes(user), `${path}: this user may use it`);
      assert.deepEqual(allowed.filter((sid) => sid !== user && sid !== SYSTEM_SID), [], `${path}: nobody else may`);
      assert.ok([user, ADMINISTRATORS_SID].includes(owner), `${path}: owned by ${owner}`);
    }
  } else {
    assert.equal(mode(run), 0o700);
    assert.equal(lstatSync(run).uid, process.getuid());
    assert.ok(lstatSync(socketPath(support)).isSocket());
    assert.equal(mode(socketPath(support)), 0o600);
  }
  for (const name of ["ksp.token", "pty.token", "install.id", "coordinator.epoch", "kairosd.lock"]) {
    assert.ok(lstatSync(join(run, name)).isFile(), name);
    if (!IS_WINDOWS) assert.equal(mode(join(run, name)), 0o600, name);
  }
  assert.match(readFileSync(join(run, "ksp.token"), "utf8"), /^[0-9a-f]{64}$/);
  assert.match(readFileSync(join(run, "pty.token"), "utf8"), /^[0-9a-f]{64}$/);
  assert.match(readFileSync(join(run, "install.id"), "utf8"), /^[0-9a-f]{32}$/);
});

test("SC8: a wrong or empty token gets E_AUTH and the connection closes", async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const flipped = (token[0] === "a" ? "b" : "a") + token.slice(1);
  for (const bad of [flipped, "", token.slice(0, 63), `${token}0`]) {
    const c = await client.connect(socketPath(support));
    const res = await c.request("hello", client.helloBody(bad));
    assert.equal(res.ok, false);
    assert.equal(res.error.code, "E_AUTH");
    assert.equal(res.error.message, "authentication failed", "no detail about which part failed");
    await c.closed;
  }
});

test("SC8: a client with no token cannot reach session.list", async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const c = await client.connect(socketPath(support));
  const body = client.helloBody("x");
  delete body.token;
  const res = await c.request("hello", body);
  assert.equal(res.error.code, "E_SCHEMA");
  await assert.rejects(c.request("session.list"), /connection closed/);
  assert.equal(c.events.at(-1)?.body.code, "E_FRAME");
});

test("SC8: any request before hello is refused with E_FRAME and the connection closes", async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const c = await client.connect(socketPath(support));
  await assert.rejects(c.request("session.list"), /connection closed/);
  assert.equal(c.events[0]?.type, "connection.error");
  assert.equal(c.events[0]?.body.code, "E_FRAME");
});

test("M2 section 4.1: a malformed frame header closes the connection with E_FRAME", async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const c = await client.connect(socketPath(support));
  c.writeRaw(Buffer.from([0, 0, 0, 2, 0x09, 0, 0, 0, 0x7b, 0x7d]));
  await c.closed;
  assert.equal(c.events[0]?.body.code, "E_FRAME");
});

test("M2 section 4.4: a silent client is dropped after the 2 s hello timeout", async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const c = await client.connect(socketPath(support));
  const started = performance.now();
  await c.closed;
  const ms = performance.now() - started;
  assert.ok(ms >= 1_900 && ms < 6_000, `closed after ${ms.toFixed(0)} ms`);
});

test("M1 section 4.2: an unsafe run directory refuses start with exit 21", async (t) => {
  // Windows has no 0755: a folder there takes its access list from the support folder.
  if (!IS_WINDOWS) {
    const loose = tempSupport(t);
    mkdirSync(join(loose, "run"), { recursive: true, mode: 0o700 });
    chmodSync(join(loose, "run"), 0o755);
    const a = startKairosd(t, loose);
    assert.equal((await a.exit).code, 21, a.stderr());
  }

  const linked = tempSupport(t);
  const elsewhere = join(dirname(linked), "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  mkdirSync(linked, { mode: 0o700 });
  symlinkSync(elsewhere, join(linked, "run"), "junction"); // On Windows the link that needs no administrator rights; other systems ignore the word.
  const b = startKairosd(t, linked);
  assert.equal((await b.exit).code, 21, b.stderr());
});

test("M1 section 4.2: a token file readable by others refuses start with exit 21", { skip: IS_WINDOWS && "Windows has no file modes; the token takes its access list from the support folder" }, async (t) => {
  const support = tempSupport(t);
  const proc = await startReady(t, support);
  proc.child.kill("SIGTERM");
  await proc.exit;
  chmodSync(join(support, "run", "ksp.token"), 0o644);
  const again = startKairosd(t, support);
  assert.equal((await again.exit).code, 21, again.stderr());
});

test("M1 section 4.1: a socket path over 100 bytes refuses start with exit 21", async (t) => {
  const base = tempSupport(t);
  const deep = join(base, "x".repeat(Math.max(1, 101 - Buffer.byteLength(join(base, "run", "ksp.sock")))));
  if (IS_WINDOWS) return void (await startReady(t, deep)); // A pipe's name does not hold the folder, so a long folder has to work.
  const proc = startKairosd(t, deep);
  assert.equal((await proc.exit).code, 21, proc.stderr());
});

test("M1-C16: a protocol major mismatch keeps reads and refuses every mutation with guidance", async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await client.connect(socketPath(support));
  const hello = await c.request("hello", client.helloBody(token, { protocol: { major: 2, minor: 0 } }));
  assert.equal(hello.error.code, "E_PROTOCOL_MAJOR");
  assert.match(hello.error.details.guidance, /Upgrade/);
  assert.equal((await c.request("session.list")).ok, true);
  for (const type of ["session.create", "session.terminate", "session.resume", "terminal.resize", "lease.acquire"]) {
    const res = await c.request(type, {});
    assert.equal(res.error?.code, "E_PROTOCOL_MAJOR", type);
  }
  c.close();
});

test("SC8: tokens persist across restarts and another install's token is refused", async (t) => {
  const support = tempSupport(t);
  const first = await startReady(t, support);
  first.child.kill("SIGTERM");
  await first.exit;
  const second = await startReady(t, support);
  assert.equal(second.token, first.token, "tokens persist across restarts");
  // A token from another install is refused.
  const other = tempSupport(t);
  const otherProc = await startReady(t, other);
  const c = await client.connect(socketPath(support));
  const res = await c.request("hello", client.helloBody(otherProc.token));
  assert.equal(res.error.code, "E_AUTH");
});

test("review S7: input on a read-only connection is refused with E_PROTOCOL_MAJOR and a close, never dropped silently", async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await client.connect(socketPath(support));
  const hello = await c.request("hello", client.helloBody(token, { protocol: { major: 2, minor: 0 } }));
  assert.equal(hello.error.code, "E_PROTOCOL_MAJOR");
  c.writeRaw(client.inputFrame({ session_id: "11111111-1111-4111-8111-111111111111", runtime_epoch: 1 }, 1, 2, "x"));
  await c.closed;
  const error = c.events.find((e) => e.type === "connection.error");
  assert.equal(error?.body.code, "E_PROTOCOL_MAJOR");
});
