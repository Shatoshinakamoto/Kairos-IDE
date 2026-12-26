// KAI-194: the fake pty hosts must never bind a socket outside a fresh mkdtemp directory.
// Exercises the guard in-process only; never spawns a host fixture.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { assertSafeEndpoint, fixtureArg, fixtureEndpoint } from "./fixtures/fixture-args.mjs";
import { IS_WINDOWS, ptyAddress, removeFolder } from "../../../conformance/lib/system.mjs";

const argv = (...rest) => [process.execPath, "/x/gate-host.mjs", ...rest];

test("KAI-194: a missing --endpoint is refused instead of falling back to argv[0] (the node binary)", () => {
  assert.throws(() => fixtureArg("--endpoint", argv()), /--endpoint <value> is required/);
  assert.throws(() => fixtureArg("--endpoint", argv("--endpoint")), /required/);
  assert.throws(() => fixtureArg("--endpoint", argv("--endpoint", "--token-file", "t")), /required/);
  assert.throws(() => fixtureEndpoint(argv()), /required/);
});

test("KAI-194: a socket inside the Node install is refused", () => {
  const bin = dirname(process.execPath);
  const prefix = IS_WINDOWS ? bin : dirname(bin); // Windows has no bin folder: node.exe sits in the install itself.
  for (const endpoint of [process.execPath, join(bin, "pty.sock"), join(prefix, "lib", "pty.sock")]) {
    assert.throws(() => assertSafeEndpoint(endpoint), /inside the Node install/, endpoint);
  }
  // Even when the temp root is (mis)set to the Node install, the install check wins.
  assert.throws(() => assertSafeEndpoint(join(bin, "x", "pty.sock"), { tempRoot: dirname(bin) }), /inside the Node install/);
});

test("KAI-194: a socket must sit in a fresh mkdtemp directory under the temp root", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  t.after(() => removeFolder(dir));
  const good = join(dir, "s", "run", "pty.sock");
  assert.equal(fixtureEndpoint(argv("--endpoint", good, "--token-file", "t")), good);
  assert.throws(() => assertSafeEndpoint(join(tmpdir(), "pty.sock")), /fresh mkdtemp directory/);
  assert.throws(() => assertSafeEndpoint("/Users/nobody/pty.sock"), /fresh mkdtemp directory/);
  if (!IS_WINDOWS) return;
  // A host listens on Kairos's own pipe there, which is no file. Nothing else that looks like one is taken.
  assert.equal(assertSafeEndpoint(ptyAddress(dir)), ptyAddress(dir));
  for (const endpoint of ["\\\\.\\pipe\\someone-else", "\\\\.\\pipe\\kairos\\..\\x"]) assert.throws(() => assertSafeEndpoint(endpoint), undefined, endpoint);
});
