// The real-runtime payload layout (KAI-081): stageRuntime's linked tree is
// hoisted into one node_modules/ with no symlink, because the app's Rust
// staging copies regular files only, and the runtime still runs with its
// source repository gone. A fixture repository stands in for the checkout.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { hoistRuntime, placeKairosServices, pruneForeignPrebuilds, rewriteEntries, runtimeVersion } from "../../../apps/desktop/scripts/assemble-daemon-payload.mjs";
import { executableName, stageRuntime } from "../../../scripts/cli-runtime.mjs";
import { IS_WINDOWS } from "../../lib/system.mjs";

function put(path, body) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-real-payload-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const pkg = (part, name, dependencies = {}) => put(join(repo, part, "package.json"), JSON.stringify({ name, type: "module", exports: "./dist/index.js", dependencies }));
  pkg("apps/cli", "@kairos/cli", { "@kairos/kairosd": "workspace:*", "@kairos/storage": "workspace:*", "@fixture/dep": "1.0.0" });
  pkg("services/kairosd", "@kairos/kairosd", { "@kairos/storage": "workspace:*", "@fixture/dep": "1.0.0" });
  pkg("packages/storage", "@kairos/storage", { "@fixture/dep": "1.0.0" });
  pkg("services/kairos-term", "@kairos/kairos-term", { "@kairos/storage": "workspace:*" });
  // A module-level counter shows whether one process loads a package twice.
  put(join(repo, "packages/storage/dist/index.js"), 'import { readFileSync } from "node:fs"; globalThis.storageLoads = (globalThis.storageLoads ?? 0) + 1; export const data = readFileSync(new URL("../../../migrations/kairos/0001-fixture.sql", import.meta.url), "utf8");\n');
  put(join(repo, "services/kairosd/dist/index.js"), 'export { data } from "@kairos/storage";\n');
  put(join(repo, "services/kairosd/dist/main.js"), 'import { data } from "@kairos/storage"; import dep from "@fixture/dep"; console.log(`kairosd ${data}${dep}`);\n');
  put(join(repo, "services/kairosd/dist/build-flags.js"), "export const BUILD_FLAGS = { testHooks: true };\n");
  put(join(repo, "services/kairos-term/main.mjs"), 'import { data } from "@kairos/storage"; console.log(`term ${data}`);\n');
  put(join(repo, "apps/cli/dist/main.js"), 'import { data } from "@kairos/kairosd"; import "@kairos/storage"; import dep from "@fixture/dep"; console.log(`${data}${dep}${globalThis.storageLoads} ${process.argv.slice(2).join("|")}`);\n');
  put(join(repo, "migrations/kairos/0001-fixture.sql"), "migration:");
  put(join(repo, "apps/remote-web/dist/index.html"), "<!doctype html><title>Kairos</title>\n");
  put(join(repo, "node_modules/@fixture/dep/package.json"), '{"name":"@fixture/dep","version":"1.0.0","type":"module","exports":"./index.js","dependencies":{"leaf":"1.0.0"}}');
  put(join(repo, "node_modules/@fixture/dep/index.js"), 'import leaf from "leaf"; export default leaf;\n');
  put(join(repo, "node_modules/leaf/package.json"), '{"name":"leaf","version":"1.0.0","type":"module","exports":"./index.js"}');
  put(join(repo, "node_modules/leaf/index.js"), 'export default "dependency:";\n');
  put(join(repo, "target/release", executableName("kairos-pty")), "host fixture");
  return { root, repo, out: join(root, "payload"), commit: "b".repeat(40) };
}

/** Runs the runtime's own `kairos` command: on Windows bin/kairos.cmd, which only cmd can start (KWB-08). The arguments are this file's own words. */
const kairos = (rt, ...args) =>
  (IS_WINDOWS
    ? execFileSync([join(rt, "bin", "kairos.cmd"), ...args].map((word) => `"${word}"`).join(" "), { encoding: "utf8", shell: true })
    : execFileSync(join(rt, "bin/kairos"), args, { encoding: "utf8" })
  ).trim();

const symlinks = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) return [full];
    return entry.isDirectory() ? symlinks(full) : [];
  });

test("the hoisted runtime has no symlink, loads each package once, and runs without its repository", (t) => {
  const f = fixture(t);
  stageRuntime({ ...f, relocatable: true });
  assert.ok(symlinks(f.out).length > 0, "stageRuntime links packages");
  const moved = hoistRuntime(f.out, ["apps/cli", "services/kairosd", "services/kairos-term"]);
  rewriteEntries(f.out, moved);
  placeKairosServices(f.out);
  assert.deepEqual(symlinks(f.out), []);
  assert.deepEqual(readdirSync(join(f.out, "node_modules")).sort(), ["@fixture", "@kairos", "leaf", "migrations"]);
  for (const gone of ["apps", "services", "packages", "vendor", "migrations"]) assert.equal(existsSync(join(f.out, gone)), false, gone);
  // M12 (KAI-094): the phone PWA moves with kairosd's package, where the gateway looks first.
  assert.equal(readFileSync(join(f.out, "node_modules/@kairos/kairosd/remote-web/index.html"), "utf8"), "<!doctype html><title>Kairos</title>\n");
  rmSync(f.repo, { recursive: true });
  const node = join(f.out, executableName("node/bin/node"));
  assert.equal(kairos(f.out, "a b", "$(false)"), "migration:dependency:1 a b|$(false)");
  assert.equal(execFileSync(node, [join(f.out, "kairosd/main.js")], { encoding: "utf8" }).trim(), "kairosd migration:dependency:");
  assert.equal(execFileSync(node, [join(f.out, "kairos-term/main.js")], { encoding: "utf8" }).trim(), "term migration:");
  assert.match(readFileSync(join(f.out, "bin/kairos-services"), "utf8"), /bin\/kairos-services\.js/);
  assert.ok(lstatSync(join(f.out, "bin/service-units.mjs")).isFile());
});

test("a Windows payload's kairos.cmd names the CLI where hoisting put it (KWB-10)", (t) => {
  const f = fixture(t);
  put(join(f.repo, "target/release/kairos-pty.exe"), "host fixture");
  stageRuntime({ ...f, relocatable: true, platform: "win32" });
  const command = () => readFileSync(join(f.out, "bin/kairos.cmd"), "utf8");
  const target = () => /^@"%~dp0\.\.\\node\\bin\\node\.exe" "%~dp0\.\.\\([^"%]+)" %\*\r\n$/.exec(command())[1].split("\\");
  assert.ok(existsSync(join(f.out, ...target())), "before hoisting");
  rewriteEntries(f.out, hoistRuntime(f.out, ["apps/cli", "services/kairosd", "services/kairos-term"]), "win32");
  assert.deepEqual(target(), ["node_modules", "@kairos", "cli", "dist", "main.js"]);
  assert.ok(existsSync(join(f.out, ...target())), "after hoisting");
  assert.ok(existsSync(join(f.out, "node/bin/node.exe")));
  // Git Bash on Windows uses the sh command, which needs no XDG_RUNTIME_DIR there.
  const sh = readFileSync(join(f.out, "bin/kairos"), "utf8");
  assert.match(sh, /"\$rt\/node_modules\/@kairos\/cli\/dist\/main\.js"/);
  assert.doesNotMatch(sh, /XDG_RUNTIME_DIR/);
});

test("the programs of a changed source do not say that they are the bare commit", (t) => {
  for (const [changed, version] of [[false, "0.0.0+bbbbbbbbbbbb"], [true, "0.0.0+bbbbbbbbbbbb.dirty"]]) {
    const f = fixture(t);
    assert.equal(stageRuntime({ ...f, relocatable: true, changed }).app_version, version);
    for (const part of ["apps/cli", "services/kairosd"]) assert.equal(JSON.parse(readFileSync(join(f.out, part, "package.json"), "utf8")).version, version, part);
  }
});

test("two packages that claim one name fail hoisting instead of shadowing each other", (t) => {
  const f = fixture(t);
  stageRuntime({ ...f, relocatable: true });
  put(join(f.out, "services/kairos-term/package.json"), JSON.stringify({ name: "@kairos/kairosd" }));
  assert.throws(() => hoistRuntime(f.out, ["apps/cli", "services/kairosd", "services/kairos-term"]), /two packages claim @kairos\/kairosd/);
});

test("the runtime version carries the source commit and passes the Rust staging's safe-character rule", () => {
  const version = runtimeVersion("0.3.0", "0123456789abcdef0123456789abcdef01234567");
  assert.equal(version, "0.3.0+0123456789ab");
  assert.match(version, /^[A-Za-z0-9.+-]+$/);
});

test("two builds of a changed checkout get two versions, so the app does not go on with the first one's services", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567", file = (sha256) => [{ path: "kairosd/main.js", sha256, bytes: 1, mode: "100644" }];
  const first = runtimeVersion("0.1.0-dev.4", commit, file("a".repeat(64))), second = runtimeVersion("0.1.0-dev.4", commit, file("b".repeat(64)));
  assert.match(first, /^0\.1\.0-dev\.4\+0123456789ab\.dirty\.[0-9a-f]{8}$/);
  assert.notEqual(first, second);
  assert.equal(first, runtimeVersion("0.1.0-dev.4", commit, file("a".repeat(64))), "the same files are the same version");
  assert.ok(first.length <= 64, "the longest version that the app takes");
});

test("only this target's better-sqlite3 prebuild ships; a missing one fails assembly", (t) => {
  const rt = mkdtempSync(join(tmpdir(), "kairos-prune-"));
  t.after(() => rmSync(rt, { recursive: true, force: true }));
  const dir = join(rt, "node_modules", "better-sqlite3");
  for (const name of ["prebuilds/darwin-arm64.node", "prebuilds/darwin-x64.node", "prebuilds/linux-x64.node", "deps/sqlite3/sqlite3.c", "src/better_sqlite3.cpp", "lib/index.js"]) put(join(dir, name), "x");
  assert.deepEqual(pruneForeignPrebuilds(rt, "darwin", "arm64").sort(), ["deps/", "prebuilds/darwin-x64.node", "prebuilds/linux-x64.node", "src/"]);
  assert.deepEqual(readdirSync(join(dir, "prebuilds")), ["darwin-arm64.node"]);
  assert.ok(existsSync(join(dir, "lib/index.js")));
  assert.throws(() => pruneForeignPrebuilds(rt, "darwin", "x64"), /no prebuild darwin-x64/);
});
