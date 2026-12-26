// The rules of a Windows payload (KWB-10, KWB-17): file names Windows can hold, programs that need
// nothing but Windows, no test data, and no payload that was put together in a way it should not be.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertCanAssemble, renameWithPatience, rustHostBuild } from "../scripts/assemble-daemon-payload.mjs";
import { checkWindowsPayload, dropSchemaFixtures, MAX_PATH_IN_PAYLOAD, pathProblem, pathProblems, REQUIRED_PROGRAMS } from "../scripts/windows-payload.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-win-payload-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
const put = (path, body) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); };

test("only paths that Windows can hold, and that stay in their folder, get into the manifest", () => {
  for (const good of ["bin/kairos.cmd", "node_modules/@kairos/cli/dist/main.js", "a", "a/.b", "a b/c (1).js", "a/manifest.json", "console/com10.js", "nullable.js", "a".repeat(MAX_PATH_IN_PAYLOAD)]) assert.equal(pathProblem(good), null, good);
  const bad = ["", "/etc/passwd", "a//b", "a/", "./a", "a/./b", "../a", "a/../b", "a/..", "a\\b", "..\\..\\x", "C:/x", "C:x", "file.js:stream", "a/b.", "a /b", "a./b",
    "CON", "con.txt", "a/NUL", "a/nul.tar.gz", "nul .js", "a/com1  .txt", "\u00e9/x", "manifest.json", "Manifest.JSON", "aux/b", "COM1", "lpt9.log", "COM\u00b9", "CONIN$", "a\nb", "a\0b", "a\u007f", "a?b", "a*b", "a<b", "a>b", "a|b", 'a"b', "a".repeat(MAX_PATH_IN_PAYLOAD + 1)];
  for (const path of bad) assert.equal(typeof pathProblem(path), "string", JSON.stringify(path));
});

test("two paths that Windows takes for one file are refused", () => {
  assert.deepEqual(pathProblems(["a/B.js", "a/c.js"]), []);
  assert.match(pathProblems(["a/B.js", "A/b.js"]).join(), /are one file on Windows/);
});

test("the app, which reads the manifest, allows the same characters in a name", () => {
  // Two lists in two languages would drift apart: then a package is built that the app refuses at its first start.
  const rust = readFileSync(join(repo, "apps/desktop/src-tauri/src/lifecycle/staging.rs"), "utf8");
  const signs = /const NAME_SIGNS: &str = "([^"\n]+)";/.exec(rust)[1];
  for (let code = 1; code < 0x250; code += 1) {
    const character = String.fromCharCode(code);
    if (character === "/") continue; // It separates two names.
    const allowed = /[A-Za-z0-9]/.test(character) || signs.includes(character);
    assert.equal(pathProblem(`a${character}b`) === null, allowed, `U+${code.toString(16)}`);
  }
  assert.equal(Number(/const MAX_PATH_CHARS: usize = (\d+);/.exec(rust)[1]), MAX_PATH_IN_PAYLOAD);
});

/** The sources of what a payload holds: copyPackage in scripts/cli-runtime.mjs takes dist (made from src), manifest, hooks and the .mjs files beside package.json. */
function sources() {
  const found = [];
  const walk = (dir) => {
    for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.[cm]?[jt]s$/.test(entry.name) && !/\.test\.[cm]?[jt]s$/.test(entry.name)) found.push(path);
    }
  };
  const packages = ["services", "packages"].flatMap((group) => readdirSync(join(repo, group)).map((name) => join(repo, group, name)));
  for (const dir of [join(repo, "apps", "cli"), ...packages].filter((path) => existsSync(join(path, "package.json")))) {
    for (const part of ["src", "manifest", "hooks"]) walk(join(dir, part));
    found.push(...readdirSync(dir).filter((name) => name.endsWith(".mjs")).map((name) => join(dir, name)));
  }
  return found;
}

test("nothing in the shipped programs reads the test data that is left out", () => {
  const files = sources();
  assert.ok(files.length > 200, `only ${files.length} source files were found`);
  const reader = ["packages", "ksp", "src", "ksp", "fixtures.ts"].join(sep);
  const users = files.filter((path) => /\b(loadFixtures|checkFixtures)\b/.test(readFileSync(path, "utf8"))).map((path) => relative(repo, path));
  assert.deepEqual(users, [reader], "loadFixtures and checkFixtures are for tests; a payload has no fixtures");
  // The folder's name in a path: only the reader itself, and its own schema folder is read file by file, not as a tree.
  const named = files.filter((path) => /["'`/]fixtures["'`/]/.test(readFileSync(path, "utf8").replace(/^\s*(\/\/|\*|\/\*).*$/gm, ""))).map((path) => relative(repo, path));
  assert.deepEqual(named, [reader]);
  assert.doesNotMatch(readFileSync(join(repo, "packages/ksp/src/schema-core.ts"), "utf8"), /recursive: true/);
});

test("the test data goes, the schemas stay", (t) => {
  const rt = temp(t), schema = join(rt, "node_modules/@kairos/ksp/schema");
  put(join(schema, "ksp/v1/messages.json"), "{}");
  put(join(schema, "pty/v1/hello.schema.json"), "{}");
  for (const name of ["valid/a.json", "invalid/b.json", "envelope/valid/c.json"]) put(join(schema, "ksp/v1/fixtures", name), "{}");
  assert.equal(dropSchemaFixtures(rt), 3);
  assert.equal(existsSync(join(schema, "ksp/v1/fixtures")), false);
  assert.ok(existsSync(join(schema, "ksp/v1/messages.json")) && existsSync(join(schema, "pty/v1/hello.schema.json")));
  assert.equal(dropSchemaFixtures(rt), 0);
});

test("a payload without its programs, or with one of another system, is refused", (t) => {
  const out = temp(t);
  put(join(out, "node_modules/x/prebuilds/linux-x64.node"), "\x7fELF");
  put(join(out, "lib/libz.so.1"), "\x7fELF");
  put(join(out, "bin/kairos.cmd"), "");
  const check = () => checkWindowsPayload(out, ["node_modules/x/prebuilds/linux-x64.node", "lib/libz.so.1", "bin/kairos.cmd"]);
  assert.throws(check, (error) => {
    for (const path of REQUIRED_PROGRAMS) assert.ok(error.message.includes(`${path}: missing`), path);
    assert.match(error.message, /linux-x64\.node: not a Windows program/);
    assert.match(error.message, /libz\.so\.1: a library of another system/);
    assert.match(error.message, /bin\/kairos\.cmd: missing or empty/);
    return true;
  });
});

test("a payload is built for the system it is built on; a Windows one on Linux only for checks", () => {
  const ok = (options) => assert.doesNotThrow(() => assertCanAssemble(options), JSON.stringify(options));
  const no = (options, why) => assert.throws(() => assertCanAssemble(options), why, JSON.stringify(options));
  for (const on of ["darwin", "linux", "win32"]) ok({ platform: on, arch: "x64", cross: false, on });
  ok({ platform: "win32", arch: "x64", cross: true, host: "kairos-pty.exe", on: "linux" });
  no({ platform: "win32", arch: "x64", cross: true, on: "linux" }, /needs --host/);
  no({ platform: "win32", arch: "x64", cross: false, host: "x", on: "linux" }, /for the same system/);
  no({ platform: "win32", arch: "x64", cross: true, host: "x", on: "win32" }, /for the same system/);
  no({ platform: "win32", arch: "x64", cross: true, host: "x", on: "darwin" }, /for the same system/);
  no({ platform: "linux", arch: "x64", cross: true, host: "x", on: "linux" }, /for the same system/);
  no({ platform: "win32", arch: "arm64", cross: false, on: "win32" }, /for x64 only/);
  no({ platform: "freebsd", arch: "x64", cross: false, on: "freebsd" }, /for the same system/);
});

test("the Windows terminal host gets its C runtime built in, the others are built as before", () => {
  const windows = rustHostBuild("win32");
  assert.deepEqual(windows.args.slice(0, 7), ["build", "--release", "--locked", "-p", "kairos-pty", "--target", "x86_64-pc-windows-msvc"]);
  assert.deepEqual(windows.env, { CARGO_ENCODED_RUSTFLAGS: "-C\u001ftarget-feature=+crt-static" });
  assert.ok(windows.file.endsWith(join("target", "x86_64-pc-windows-msvc", "release", "kairos-pty.exe")));
  assert.ok(windows.file.startsWith(windows.args.at(-1)), "the program is looked for where Cargo puts it");
  for (const platform of ["darwin", "linux"]) {
    const { args, env, file } = rustHostBuild(platform);
    assert.deepEqual(args, ["build", "--release", "--locked", "-p", "kairos-pty"]);
    assert.deepEqual(env, {});
    assert.ok(file.endsWith(join("target", "release", "kairos-pty")));
  }
});

test("a folder that the virus scanner holds is renamed a little later, and only on Windows", () => {
  const run = (platform, failures, code = "EPERM") => {
    let calls = 0, waited = 0;
    const rename = () => { calls += 1; if (calls <= failures) throw Object.assign(new Error(code), { code }); };
    try { renameWithPatience("a", "b", { platform, rename, pause: (ms) => (waited += ms) }); } catch (error) { return { calls, waited, error: error.code }; }
    return { calls, waited };
  };
  assert.deepEqual(run("win32", 3), { calls: 4, waited: 750 });
  assert.deepEqual(run("win32", 1000), { calls: 41, waited: 10_000, error: "EPERM" });
  assert.deepEqual(run("win32", 1, "ENOENT"), { calls: 1, waited: 0, error: "ENOENT" });
  assert.deepEqual(run("linux", 1), { calls: 1, waited: 0, error: "EPERM" });
});
