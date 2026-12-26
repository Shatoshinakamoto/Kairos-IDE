// KAI-240: what kairosd does differently where there is no launchd and no zsh.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SUPPORT_FOLDER, UNIX_FOLDER } from "@kairos/domain/fork-identity";
import { startHostCommand } from "../dist/host-link.js";
import { loginPathLookup } from "../dist/launch/resolve-binary.js";
import { defaultSupport, kspEndpoint, layoutFor, ptyEndpoint } from "../dist/paths.js";

test("naming the default support folder keeps the Linux endpoint a CLI without flags uses", () => {
  const env = { XDG_RUNTIME_DIR: "/run/user/7" };
  const own = layoutFor(defaultSupport("linux", env));
  const at = (layout, supportOverridden) => kspEndpoint(layout, "id", { platform: "linux", env, supportOverridden }).path;
  // `join` writes the slashes of the system the test runs on, as the program does.
  assert.equal(at(own, true), join(`/run/user/7/${UNIX_FOLDER}/ksp.sock`));
  assert.equal(at(own, true), at(own, false));
  assert.equal(ptyEndpoint(own, "id", { platform: "linux", env, supportOverridden: true }), join(`/run/user/7/${UNIX_FOLDER}/pty.sock`));
  assert.equal(at(layoutFor("/srv/drill"), true), join("/srv/drill/run/ksp.sock"), "a drill stays under its own folder");
  const mac = layoutFor(defaultSupport("darwin", {}));
  assert.equal(kspEndpoint(mac, "id", { platform: "darwin", env, supportOverridden: true }).path, join(homedir(), `Library/Application Support/${SUPPORT_FOLDER}/run/ksp.sock`));
});

test("the host start command runs as an argument list and reports why it failed", async () => {
  assert.deepEqual(await startHostCommand(JSON.stringify([process.execPath, "-e", ""])), { ok: true });
  const failed = await startHostCommand(JSON.stringify([process.execPath, "-e", "console.error('no unit'); process.exit(4)"]));
  assert.equal(failed.ok, false);
  assert.match(failed.message, /no unit/);
  for (const bad of ["systemctl start x", "[]", "[1]", "{}"]) assert.match((await startHostCommand(bad)).message, /not a JSON array/);
});

test("a program on the login shell's PATH is found without zsh, whatever the startup files print", { skip: process.platform === "win32" }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "kairos-login-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "tools"));
  writeFileSync(join(home, "tools", "fakecli"), "#!/bin/sh\n");
  chmodSync(join(home, "tools", "fakecli"), 0o755);
  writeFileSync(join(home, ".bash_profile"), 'echo "welcome"\nexport PATH="$HOME/tools:$PATH"\nalias other="fakecli"\n');
  const env = { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/bash" };
  assert.equal(loginPathLookup("fakecli", env), join(home, "tools", "fakecli"));
  assert.equal(loginPathLookup("other", env), null, "an alias never answers");
});
