import { accessSync, constants, realpathSync } from "node:fs";
import { test } from "node:test";

if (process.env.KAIROS_PTY_BIN === undefined) {
  test("native Rust host integration omitted", { skip: "KAIROS_PTY_BIN is not set" }, () => {});
} else {
  if (process.versions.node !== "24.24.0") {
    throw new Error("native Rust host integration requires pinned Node 24.24.0");
  }
  const nodePath = realpathSync(process.execPath);
  accessSync(nodePath, constants.X_OK);
  if (process.env.KAIROS_PINNED_NODE === undefined) {
    process.env.KAIROS_PINNED_NODE = nodePath;
  } else if (realpathSync(process.env.KAIROS_PINNED_NODE) !== nodePath) {
    throw new Error("KAIROS_PINNED_NODE must name the Node executable running the test");
  }
  await import("./native-host.integration.mjs");
}
