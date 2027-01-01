import test from "node:test";
import assert from "node:assert/strict";
import {
  buildNexusLaunchSpec,
  isLoopbackEndpoint,
  isReviewedNexusVersion,
  validateNexusEndpoint,
} from "../dist/index.js";

test("closed version range accepts 0.1.x and refuses unreviewed versions", () => {
  assert.equal(isReviewedNexusVersion("0.1.0"), true);
  assert.equal(isReviewedNexusVersion("0.1.9"), true);
  assert.equal(isReviewedNexusVersion("0.2.0"), false);
  assert.equal(isReviewedNexusVersion("0.0.9"), false);

  const refused = buildNexusLaunchSpec({
    session_id: "sess-1",
    runtime_epoch: 1,
    version: "0.2.0",
  });
  assert.equal(refused.refused, true);
  assert.equal(refused.code, "E_LAUNCH_UNSUPPORTED");
});

test("loopback and auth validation", () => {
  assert.equal(isLoopbackEndpoint("http://127.0.0.1:8080/v1"), true);
  assert.equal(isLoopbackEndpoint("http://localhost:8080/v1"), true);
  assert.equal(isLoopbackEndpoint("http://[::1]:8080/v1"), true);
  assert.equal(isLoopbackEndpoint("http://192.168.1.50:8080/v1"), false);

  assert.equal(validateNexusEndpoint("http://127.0.0.1:8080/v1"), null);
  assert.ok(validateNexusEndpoint("http://192.168.1.50:8080/v1") !== null);
  assert.equal(validateNexusEndpoint("http://192.168.1.50:8080/v1", "vault:nexus-key"), null);
});

test("dash-prefixed prompt safety places `--` before prompt", () => {
  const spec = buildNexusLaunchSpec({
    session_id: "sess-2",
    runtime_epoch: 1,
    version: "0.1.0",
    prompt: "--help",
  });
  assert.equal("refused" in spec, false);
  const literals = spec.argv.map((a) => ("literal" in a ? a.literal : ""));
  const sepIdx = literals.indexOf("--");
  assert.ok(sepIdx > 0);
  assert.equal(literals[sepIdx + 1], "--help");
});

test("forbidden flags are refused", () => {
  const refused = buildNexusLaunchSpec({
    session_id: "sess-3",
    runtime_epoch: 1,
    version: "0.1.0",
    start_args: ["--bind-all"],
  });
  assert.equal(refused.refused, true);
  assert.equal(refused.code, "E_FORBIDDEN_FLAG");
});
