// Native smoke tests call this first. Running under the wrong Node version
// fails the test, so a lane can never silently fall back to another runtime.
import assert from "node:assert/strict";

export const NODE_VERSION = "24.24.0";

export function assertExpectedRuntime() {
  assert.equal(process.versions.node, NODE_VERSION);
}
