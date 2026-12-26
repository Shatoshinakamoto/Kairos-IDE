// Strategy section 6.1, locateTailscale: probe order, the app binary's CLI switch, and that a
// candidate only counts when `version` prints a version within 3 s.
import assert from "node:assert/strict";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { APP_BINARY, isAppVariant, locateTailscale, parseVersion } from "@kairos/remote";
import { TIMED_OUT, exit, fakeRunner, fixture, ok } from "./helpers.mjs";

const VERSION = fixture("version-homebrew.txt");
const existing = (...paths) => (path) => paths.includes(path);

test("parseVersion accepts the CLI's first line and rejects GUI text", () => {
  assert.equal(parseVersion(VERSION), "1.96.4");
  assert.equal(parseVersion("1.98.0-pre\n"), "1.98.0-pre");
  assert.equal(parseVersion(fixture("version-app-gui.txt")), null);
  assert.equal(parseVersion(""), null);
});

test("not installed: no candidate exists, so the result is null and nothing runs", async () => {
  const { runner, calls } = fakeRunner({});
  assert.equal(await locateTailscale({ runner, env: { PATH: "/usr/bin:/bin" }, exists: () => false }), null);
  assert.equal(calls.length, 0);
});

test("Homebrew on Apple silicon is found by its absolute path even with a Finder-minimal PATH", async () => {
  const { runner, calls } = fakeRunner({ version: ok(VERSION) });
  const bin = await locateTailscale({ runner, env: { PATH: "/usr/bin:/bin" }, exists: existing("/opt/homebrew/bin/tailscale") });
  assert.deepEqual(bin, { path: "/opt/homebrew/bin/tailscale", variant: "homebrew", env: {} });
  assert.deepEqual(calls.map((c) => [c.file, c.args, c.opts.timeoutMs]), [["/opt/homebrew/bin/tailscale", ["version"], 3000]]);
});

test("the app binary runs with TAILSCALE_BE_CLI=1 and wins over Homebrew", async () => {
  const { runner, calls } = fakeRunner({ [`${APP_BINARY} version`]: ({ opts }) => (opts.env?.TAILSCALE_BE_CLI === "1" ? ok(VERSION) : ok(fixture("version-app-gui.txt"))) });
  const bin = await locateTailscale({ runner, env: {}, exists: existing(APP_BINARY, "/opt/homebrew/bin/tailscale") });
  assert.equal(bin.variant, "app");
  assert.deepEqual(bin.env, { TAILSCALE_BE_CLI: "1" });
  assert.equal(calls.length, 1);
  assert.ok(isAppVariant(bin));
});

test("an app binary that exits 0 with GUI text is rejected and the next candidate is tried", async () => {
  const { runner, calls } = fakeRunner({
    [`${APP_BINARY} version`]: ok(fixture("version-app-gui.txt")),
    "/opt/homebrew/bin/tailscale version": ok(VERSION),
  });
  const bin = await locateTailscale({ runner, env: {}, exists: existing(APP_BINARY, "/opt/homebrew/bin/tailscale") });
  assert.equal(bin.variant, "homebrew");
  assert.deepEqual(calls.map((c) => c.file), [APP_BINARY, "/opt/homebrew/bin/tailscale"]);
});

test("a candidate that times out or fails is skipped", async () => {
  const { runner } = fakeRunner({
    [`${APP_BINARY} version`]: TIMED_OUT,
    "/usr/local/bin/tailscale version": exit(1, "permission denied"),
    "/opt/homebrew/bin/tailscale version": ok(VERSION),
  });
  const bin = await locateTailscale({ runner, env: {}, exists: existing(APP_BINARY, "/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale") });
  assert.equal(bin.path, "/opt/homebrew/bin/tailscale");
});

test("the Standalone launcher in /usr/local/bin is the standalone-cli variant", async () => {
  // /usr/local/bin/tailscale is absent on the development Mac, so its realpath does not resolve
  // into a Homebrew Cellar and the probe-order variant stands.
  const { runner } = fakeRunner({ "/usr/local/bin/tailscale version": ok(VERSION) });
  const bin = await locateTailscale({ runner, env: {}, exists: existing("/usr/local/bin/tailscale") });
  assert.equal(bin.variant, "standalone-cli");
  assert.ok(isAppVariant(bin));
});

test("KAIROS_TAILSCALE_BIN is probed first; PATH comes last and skips paths already tried", async () => {
  const tools = join("/opt/tools", "tailscale");
  const { runner, calls } = fakeRunner({ version: exit(1, "nope"), [`${tools} version`]: ok(VERSION) });
  const env = { KAIROS_TAILSCALE_BIN: "/custom/tailscale", PATH: ["/opt/homebrew/bin", "relative/dir", "/opt/tools"].join(delimiter) };
  const bin = await locateTailscale({ runner, env, exists: existing("/custom/tailscale", "/opt/homebrew/bin/tailscale", tools) });
  assert.deepEqual(bin, { path: tools, variant: "path", env: {} });
  assert.deepEqual(calls.map((c) => c.file), ["/custom/tailscale", "/opt/homebrew/bin/tailscale", tools]);
});

test("an override that answers is returned as the override variant", async () => {
  const { runner } = fakeRunner({ version: ok(VERSION) });
  const bin = await locateTailscale({ runner, env: { KAIROS_TAILSCALE_BIN: "/custom/tailscale" }, exists: existing("/custom/tailscale", "/opt/homebrew/bin/tailscale") });
  assert.deepEqual(bin, { path: "/custom/tailscale", variant: "override", env: {} });
  assert.equal(isAppVariant(bin), false);
});
