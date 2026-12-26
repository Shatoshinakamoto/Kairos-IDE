// The helpers that the package scripts share (KWB-09): they load without HOME, pick the right build
// folder per system, and find every difference between a payload and its manifest.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";
import { buildManifest } from "../scripts/assemble-daemon-payload.mjs";
import { cargoTargetDir, verifyPayload } from "../scripts/package-shared.mjs";

test("the package scripts load on a PC without HOME, as Windows is", () => {
  const { HOME: _home, CARGO_TARGET_DIR: _target, ...env } = process.env;
  for (const name of ["package-shared.mjs", "package-mac.mjs", "package-linux.mjs"]) {
    const url = new URL(`../scripts/${name}`, import.meta.url).href;
    const { status, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)});`], { env, encoding: "utf8" });
    assert.equal(status, 0, `${name}: ${stderr}`);
  }
});

test("each system has its own build folder, and CARGO_TARGET_DIR wins", () => {
  assert.equal(cargoTargetDir({ platform: "darwin", env: {}, home: "/h" }), join("/h", "Library", "Caches", "kairos", "cargo-target-tauri"));
  assert.equal(cargoTargetDir({ platform: "linux", env: {}, home: "/h" }), join("/h", ".cache", "kairos", "cargo-target-tauri"));
  assert.equal(cargoTargetDir({ platform: "win32", env: { LOCALAPPDATA: "L" }, home: "/h" }), join("L", IDENTITY.unixFolder, "Cache", "cargo-target-tauri"));
  for (const platform of ["darwin", "linux", "win32"]) assert.equal(cargoTargetDir({ platform, env: { CARGO_TARGET_DIR: "/t" }, home: "/h" }), "/t");
});

test("a payload that differs from its manifest in any way is reported", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-verify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  for (const name of ["a.js", "b.js", "bin/c.js", "d.js"]) writeFileSync(join(dir, name), `// ${name}\n`);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(await buildManifest(dir, "1.2.3")));
  assert.deepEqual(verifyPayload(dir).problems, []);
  writeFileSync(join(dir, "a.js"), "// A.js\n");
  writeFileSync(join(dir, "b.js"), "longer than before\n");
  rmSync(join(dir, "bin/c.js"));
  writeFileSync(join(dir, "extra.dll"), "x");
  if (process.platform !== "win32") chmodSync(join(dir, "d.js"), 0o755);
  const { problems } = verifyPayload(dir, { modes: false });
  assert.deepEqual(problems.map((problem) => problem.split(":")[0]).sort(), ["a.js", "b.js", "b.js", "bin/c.js", "extra.dll"]);
  // File modes count where the system has them. Windows has none, so a manifest for it always says 100644.
  if (process.platform !== "win32") assert.ok(verifyPayload(dir).problems.some((problem) => problem.startsWith("d.js: mode 100755")));
});
