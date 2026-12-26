// KWB-18: the table of what is off on Windows. macOS and Linux must have nothing off.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLATFORM_FEATURES, featureOff, featuresOff, offReason, providerOffReason, switchedOffNote } from "../dist/platform-features.js";
import { remoteHostOs, setRemoteHost } from "../dist/host.js";

const OFF = ["vault", "latex", "openrouter", "schedule_commands", "email_password", "imessage", "keep_awake", "restart_hold", "canvas", "html_preview",
  "orchestrator_chat", "remote_access", "sync", "nodes", "liquid_glass", "worktree_trash"];

test("nothing is off on macOS and Linux", () => {
  for (const platform of ["darwin", "linux", "macos", "macOS", "MacIntel", "Linux x86_64"]) {
    assert.deepEqual(featuresOff(platform), [], platform);
    for (const feature of PLATFORM_FEATURES) assert.equal(offReason(feature, platform), null, `${feature} on ${platform}`);
    assert.equal(providerOffReason("openrouter", platform), null);
  }
});

test("the same features are off for every spelling of Windows", () => {
  assert.deepEqual([...PLATFORM_FEATURES], OFF);
  for (const platform of ["win32", "windows", "Win32 Mozilla/5.0 (Windows NT 10.0)"]) assert.deepEqual(featuresOff(platform).map((f) => f.feature), OFF, platform);
});

test("an unknown system has nothing off, and cannot be used to reach the table's own fields", () => {
  for (const platform of ["", "freebsd", "__proto__", "constructor"]) assert.deepEqual(featuresOff(platform), []);
  // A feature name from outside is not a type at run time: it reads as "no row", never as an inherited one.
  assert.equal(featureOff("toString", "win32"), null);
  assert.equal(featureOff("__proto__", "win32"), null);
});

test("each row has a title and one plain sentence for people", () => {
  for (const { feature, title, reason } of featuresOff("win32")) {
    assert.ok(title.length > 3 && title.length <= 60, feature);
    assert.match(reason, /^[A-Z].*\.$/, feature);
    assert.ok(reason.length <= 220, `${feature}: ${reason.length}`);
    // House rules for text that people read: no em dash and no arrows. ASCII also survives every Windows code page.
    assert.match(reason, /^[\x20-\x7e]+$/, feature);
  }
});

test("only OpenRouter agents are off", () => {
  assert.match(providerOffReason("openrouter", "win32"), /OpenRouter/);
  for (const provider of ["claude", "codex", "opencode", "generic", undefined, null, 7]) assert.equal(providerOffReason(provider, "win32"), null);
});

test("the services' system counts, as hello reports it", () => {
  setRemoteHost("windows");
  assert.equal(remoteHostOs(), "windows");
  assert.notEqual(offReason("vault", remoteHostOs()), null);
  setRemoteHost("macos");
  assert.equal(offReason("vault", remoteHostOs()), null);
});

test("the note for an assistant lists every row on Windows and is empty elsewhere", () => {
  assert.equal(switchedOffNote("darwin"), "");
  assert.equal(switchedOffNote("linux"), "");
  const lines = switchedOffNote("win32").split("\n");
  assert.equal(lines.length, PLATFORM_FEATURES.length + 1);
  for (const { title, reason } of featuresOff("win32")) assert.ok(lines.includes(`- ${title}: ${reason}`), title);
});
