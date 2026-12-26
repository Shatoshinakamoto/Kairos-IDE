// KAI-240 (found by KAI-248): every relocatable wrapper finds its own runtime when it is started
// through a symlink. Node is a stand-in that prints its arguments.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { copyStubs, rewriteEntries } from "../../apps/desktop/scripts/assemble-daemon-payload.mjs";
import { IS_WINDOWS } from "../../conformance/lib/system.mjs";
import { placeKairosServices, runtimeWrapper, windowsCommand } from "../cli-runtime.mjs";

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
  test(`${name} runs directly and through absolute, relative and chained symlinks`, { skip: IS_WINDOWS && "an sh script started through a symlink; Windows starts no sh script by itself, and only administrators can link a file. kairos.cmd is tested below, and bin\\kairos-services.js is started with the runtime's node.exe there" }, (t) => {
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

// The same promise for the command that cmd and PowerShell take. The runtime's node is the real one here, a second
// name for the file, because Windows starts no script in its place.
for (const [name, script, build] of [
  ["the staged runtime's kairos.cmd", "apps/cli/dist/main.js", (rt) => put(join(rt, "bin/kairos.cmd"), windowsCommand("apps/cli/dist/main.js"))],
  ["the app payload's kairos.cmd", "lib/cli/dist/main.js", (rt) => {
    for (const directory of ["kairosd", "kairos-term"]) put(join(rt, directory, "main.js"), 'import "../apps/cli/x.js";\n');
    for (const file of ["dist/main.js", "x.js"]) put(join(rt, "lib/cli", file), "");
    mkdirSync(join(rt, "bin"));
    rewriteEntries(rt, [["apps/cli", "lib/cli"]]);
  }],
]) {
  test(`${name} runs its own runtime by its full path, by a relative path and from PATH`, { skip: !IS_WINDOWS && "only Windows runs .cmd files" }, (t) => {
    const root = mkdtempSync(join(tmpdir(), "kairos-wrapper-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const rt = join(root, "support folder & co", "runtime", "1"), node = join(rt, "node", "bin", "node.exe"), bin = join(rt, "bin");
    build(rt);
    put(join(rt, script), "process.stdout.write([process.execPath, process.argv[1], ...process.argv.slice(2)].join('|'));");
    mkdirSync(dirname(node), { recursive: true });
    try { linkSync(process.execPath, node); } catch { copyFileSync(process.execPath, node); } // Another drive needs a copy.
    // Only cmd starts a .cmd file. The words are this file's own.
    const run = (command, options = {}) => execFileSync(`"${command}" "one arg" "$(false)" "a & b"`, { encoding: "utf8", shell: true, cwd: root, ...options });
    const expected = [node, join(rt, script), "one arg", "$(false)", "a & b"].join("|");
    assert.equal(run(join(bin, "kairos.cmd")), expected);
    assert.equal(run("..\\bin\\kairos.cmd", { cwd: bin }), expected, "a relative command path");
    assert.equal(run("kairos", { env: { ...process.env, PATH: `${bin};${process.env.PATH}` } }), expected, "found on PATH");
  });
}
