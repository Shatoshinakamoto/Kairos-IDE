// Payload assembly and service-unit contract checks that need no built app:
// the lockfile pins the D2 Node archive, the stub layout imports cleanly, and
// the LaunchAgent plists carry exactly the M13 section 6.1 keys.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { copyStubs, hardenedFor, nodeArchiveFromLockfile, NODE_VERSION } from "../../../apps/desktop/scripts/assemble-daemon-payload.mjs";

const lock = readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");
const out = mkdtempSync(join(tmpdir(), "kai008-payload-"));
after(() => rmSync(out, { recursive: true, force: true }));

test("the lockfile pins one official Node 24.24.0 archive per release target", () => {
  for (const [platform, arch, ext] of [
    ["darwin", "arm64", "tar.gz"],
    ["darwin", "x64", "tar.gz"],
    ["linux", "x64", "tar.gz"],
    ["win32", "x64", "zip"],
  ]) {
    const archive = nodeArchiveFromLockfile(lock, platform, arch);
    assert.equal(NODE_VERSION, "24.24.0");
    assert.equal(archive.url, `https://nodejs.org/download/release/v24.24.0/node-v24.24.0-${platform === "win32" ? "win" : platform}-${arch}.${ext}`);
    assert.match(archive.sha256, /^[0-9a-f]{64}$/);
  }
  assert.throws(() => nodeArchiveFromLockfile(lock, "sunos", "sparc"), /pins no Node 24\.24\.0 archive/);
});

test("ad hoc signing skips hardened runtime; any real identity turns it on", () => {
  assert.equal(hardenedFor("-"), false);
  assert.equal(hardenedFor("Developer ID Application: Example (ABCDE12345)"), true);
});

const stubs = (async () => {
  copyStubs(out);
  const { plistFor, rtNamedBy, ...rest } = await import(pathToFileURL(join(out, "bin", "kairos-services.js")).href);
  // A plist is only ever written on macOS. This check of its text also runs on Windows, where node:path joins with
  // "\\" (KWB-08): read it with "/" there. On macOS and Linux nothing is replaced.
  return {
    ...rest,
    plistFor: (...args) => plistFor(...args).replaceAll(sep, "/"),
    rtNamedBy: (plist) => rtNamedBy(plist.replace(/(?<=<string>)[^<]*/g, (value) => value.replaceAll("/", sep))).replaceAll(sep, "/"),
  };
})();

test("the LaunchAgent plists carry the M13 section 6.1 keys and parse", async () => {
  const { plistFor, rtNamedBy, label } = await stubs;
  const rt = "/Users/someone/Library/Application Support/Kairos/runtime/0.1.0";
  const kairosd = plistFor("kairosd", rt);
  const host = plistFor("kairos-pty", rt);
  assert.equal(label("kairosd"), "io.github.shatoshinakamoto.kairos-fork.kairosd");
  assert.match(kairosd, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(kairosd, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(kairosd, /<key>ThrottleInterval<\/key>\s*<integer>5<\/integer>/);
  assert.match(host, /<key>RunAtLoad<\/key>\s*<false\/>/);
  assert.match(host, /<key>KeepAlive<\/key>\s*<false\/>/);
  assert.doesNotMatch(host, /ThrottleInterval/);
  for (const plist of [kairosd, host]) {
    assert.match(plist, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
    assert.match(plist, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);
    assert.doesNotMatch(plist, /AbandonProcessGroup/);
    assert.equal(rtNamedBy(plist), rt);
  }
  assert.match(kairosd, new RegExp(`<string>${rt}/node/bin/node</string>\\s*<string>${rt}/kairosd/main.js</string>`));
  assert.match(host, /--model-entry<\/string>\s*<string>[^<]+\/kairos-term\/main\.js</);
  if (process.platform === "darwin") {
    const file = join(out, "probe.plist");
    for (const plist of [kairosd, host]) {
      writeFileSync(file, plist);
      assert.match(execFileSync("plutil", ["-lint", file], { encoding: "utf8" }), /OK/);
    }
  }
});

test("with host_impl portable-pty the host plist names the Rust binary and keeps the M2 flags", async () => {
  const { plistFor, rtNamedBy } = await stubs;
  const rt = "/Users/someone/Library/Application Support/Kairos/runtime/0.1.0";
  const strings = (plist) => [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  const node = strings(plistFor("kairos-pty", rt, "node-pty"));
  const rust = strings(plistFor("kairos-pty", rt, "portable-pty"));
  assert.deepEqual(node.slice(1, 3), [`${rt}/node/bin/node`, `${rt}/kairos-pty/main.js`]);
  assert.equal(rust[1], `${rt}/kairos-pty/kairos-pty`);
  assert.deepEqual(rust.slice(2), node.slice(3), "the same flags and keys follow the program");
  assert.equal(rtNamedBy(plistFor("kairos-pty", rt, "portable-pty")), rt);
  assert.equal(plistFor("kairosd", rt, "portable-pty"), plistFor("kairosd", rt, "node-pty"), "kairosd's unit does not depend on the host");
  assert.equal(plistFor("kairos-pty", rt), plistFor("kairos-pty", rt, "node-pty"), "a runtime with no manifest keeps the Node host");
});

test("runtime versions sort numerically for garbage collection (U6)", async () => {
  const { compareVersions } = await stubs;
  assert.deepEqual(["0.10.0", "0.2.0", "0.9.1", "1.0.0"].sort(compareVersions), ["0.2.0", "0.9.1", "0.10.0", "1.0.0"]);
});

test("a stub refuses to run outside <support>/runtime/<version>/", () => {
  const run = (() => {
    try {
      execFileSync(process.execPath, [join(out, "kairos-term", "main.js")], { stdio: "pipe", encoding: "utf8" });
      return { code: 0, stderr: "" };
    } catch (error) {
      return { code: error.status, stderr: error.stderr };
    }
  })();
  assert.equal(run.code, 22);
  assert.match(run.stderr, /refusing to run outside <support>\/runtime\/<version>\//);
});
