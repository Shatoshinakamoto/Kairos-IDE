// KAI-240 (found by KAI-248): every relocatable wrapper finds its own runtime when it is started
// through a symlink. Node is a stand-in that prints its arguments.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { copyStubs, rewriteEntries } from "../../apps/desktop/scripts/assemble-daemon-payload.mjs";
import { placeKairosServices, runtimeWrapper } from "../cli-runtime.mjs";

const put = (path, body, mode) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body, { mode }); };

for (const [name, command, script, build] of [
  ["the staged runtime's kairos", "kairos", "apps/cli/dist/main.js", (rt) => put(join(rt, "bin/kairos"), runtimeWrapper("apps/cli/dist/main.js"), 0o755)],
  ["the app payload's kairos", "kairos", "lib/cli/dist/main.js", (rt) => {
    for (const directory of ["kairosd", "kairos-term"]) put(join(rt, directory, "main.js"), 'import "../apps/cli/x.js";\n');
    for (const file of ["dist/main.js", "x.js"]) put(join(rt, "lib/cli", file), "");
    mkdirSync(join(rt, "bin"));
    rewriteEntries(rt, [["apps/cli", "lib/cli"]]);
  }],
  ["kairos-services", "kairos-services", "bin/kairos-services.js", placeKairosServices],
  ["the stub payload's kairos-services", "kairos-services", "bin/kairos-services.js", copyStubs],
]) {
  test(`${name} runs directly and through absolute, relative and chained symlinks`, (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "kairos-wrapper-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const rt = join(root, "support folder", "runtime", "1");
    put(join(rt, "node/bin/node"), "#!/bin/sh\nprintf '%s|' \"$@\"\n", 0o755);
    build(rt);
    const real = join(rt, "bin", command), links = join(root, "deep", "er", "links");
    assert.ok(existsSync(real));
    mkdirSync(links, { recursive: true });
    symlinkSync(real, join(links, "absolute"));
    symlinkSync(relative(links, real), join(links, "relative"));
    symlinkSync("relative", join(links, "chained"));
    // A folder that is itself a link: ".." in the relative link means the real folder's parent.
    symlinkSync(links, join(root, "folder"));
    const run = (file, options = {}) => execFileSync(file, ["one arg", "$(false)"], { encoding: "utf8", ...options });
    const expected = `${join(rt, script)}|one arg|$(false)|`;
    for (const file of [real, ...["absolute", "relative", "chained"].map((link) => join(links, link)), join(root, "folder", "relative")]) assert.equal(run(file), expected, file);
    assert.equal(run("./relative", { cwd: links }), expected, "a relative command path");
    assert.equal(run("relative", { env: { ...process.env, PATH: `${links}:/usr/bin:/bin` } }), expected, "found on PATH");
  });
}
