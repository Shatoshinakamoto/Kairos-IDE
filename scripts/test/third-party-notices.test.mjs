// The licence files of the installer (KWB-05, scripts/third-party-notices.mjs): which licences may go in, what
// stops a build, which texts are found, and that the same inputs give the same bytes. The big cases run in a
// small made-up repository, with made-up answers from cargo and rustc, so they need no build and no Rust.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { IDENTITY } from "../fork-identity.mjs";
import { ALLOWED, INSTALLER_PARTS, KNOWN_TEXTS, cleanText, crateParts, licenceTexts, pageParts, readLicence, workspacePackages, writeLicenses } from "../third-party-notices.mjs";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const TARGET = "x86_64-pc-windows-msvc";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

test("licence expressions: one side of an OR is enough, both sides of an AND are needed", () => {
  const cases = [
    ["MIT", "MIT", true],
    ["mit", "MIT", true],
    ["MIT/Apache-2.0", "MIT OR Apache-2.0", true],
    ["Apache-2.0 / MIT", "Apache-2.0 OR MIT", true],
    ["MIT or Apache-2.0", "MIT OR Apache-2.0", true],
    ["(MIT OR Apache-2.0) AND Unicode-3.0", "(MIT OR Apache-2.0) AND Unicode-3.0", true],
    ["Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT", "Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT", true],
    ["GPL-2.0-only OR MIT", "GPL-2.0-only OR MIT", true],
    ["MIT AND GPL-2.0-only", "MIT AND GPL-2.0-only", false],
    ["MIT AND (Apache-2.0 OR GPL-2.0-only)", "MIT AND (Apache-2.0 OR GPL-2.0-only)", true],
    ["MIT OR Zlib AND SSPL-1.0", "MIT OR (Zlib AND SSPL-1.0)", true],
    ["(MIT OR Zlib) AND SSPL-1.0", "(MIT OR Zlib) AND SSPL-1.0", false],
    ["GPL-2.0-only", "GPL-2.0-only", false],
    ["Apache-2.0 WITH Commons-Clause", "Apache-2.0 WITH Commons-Clause", false],
    // "UNLICENSED" is npm's word for "no permission at all". It is not the Unlicense.
    ["UNLICENSED", "UNLICENSED", false],
    ["Unlicense", "Unlicense", true],
    // An older GPL "or later" is not on the list either: such a package needs a look first.
    ["GPL-3.0-or-later", "GPL-3.0-or-later", false],
  ];
  for (const [input, text, allowed] of cases) assert.deepEqual(readLicence(input), { text, allowed }, input);
});

test("something that is not an expression is refused, and long input cannot exhaust the stack", () => {
  for (const input of ["", "  ", undefined, null, 7, "SEE LICENSE IN LICENSE.md", "MIT OR", "OR MIT", "AND", "(MIT", "MIT)", "MIT Apache-2.0", "MIT WITH", "MIT, BSD-3-Clause", "MIT; rm -rf /", "MIT\u0000", "()", "(".repeat(100_000)]) {
    assert.throws(() => readLicence(input), undefined, JSON.stringify(input)?.slice(0, 40));
  }
});

test("texts lose control characters and direction marks, and keep their words", () => {
  assert.equal(cleanText(Buffer.from("\uFEFFLine one  \r\nLine\u001B[31m two\u202E\r\n\r\n")), "Line one\nLine[31m two");
  assert.equal(cleanText(Buffer.from("© 2002 Café\tx")), "© 2002 Café\tx");
});

/** Writes files into a new folder that goes away after the test. */
function tree(t, files) {
  const root = mkdtempSync(join(tmpdir(), "kairos-notices-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
}

test("licence and notice files are found in subfolders, source files and links are not", (t) => {
  const root = tree(t, {
    "LICENSE": "one", "LICENCE.md": "two", "LICENSE-MIT": "three", "NOTICE": "four", "COPYING.LESSER": "five", "ThirdPartyNotices.txt": "six",
    "fonts/LICENSE_LIBERATION": "seven", "LICENSES/MIT.txt": "eight",
    "license.js": "no", "src/licenses.rs": "no", "notice.d.ts": "no", "README.md": "no", "licensed.txt": "no", "node_modules/other/LICENSE": "no", "empty/LICENSE": " \n",
  });
  const outside = tree(t, { "secret.txt": "a secret" });
  // Windows makes a file link only in Developer Mode or for administrators.
  if (process.platform !== "win32") symlinkSync(join(outside, "secret.txt"), join(root, "LICENSE.link"));
  assert.deepEqual(licenceTexts(root).map((text) => text.name), ["COPYING.LESSER", "LICENCE.md", "LICENSE", "LICENSE-MIT", "LICENSES/MIT.txt", "NOTICE", "ThirdPartyNotices.txt", "fonts/LICENSE_LIBERATION"]);
});

/** The built web page in the services, with its version. */
const WEB_PAGE = "payload/node_modules/@kairos/kairosd/remote-web/assets/index-a1.js";
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

/** A repository, services and a Rust toolchain in small. `change` edits the files before they are written. */
function fixture(t, change = () => {}) {
  const licence = readFileSync(join(repoRoot, "LICENSE"), "utf8");
  const npm = (name, version, extra = {}) => ({ name, version, license: "MIT", ...extra });
  const crate = (name, version, license, extra = {}) => ({ id: name, name, version, license, source: CRATES_IO, authors: ["Ann Example <ann@example.com>"], dir: `crates/${name}`, ...extra });
  const state = {
    files: {
      "repo/LICENSE": licence,
      "repo/apps/desktop/package.json": npm("@kairos/desktop", "0.0.0", { license: "AGPL-3.0-only", dependencies: { "@kairos/remote-web": "workspace:*", shown: "1.0.0" }, optionalDependencies: { "node-only": "1.0.0" }, devDependencies: { vite: "8.0.0", "test-tool": "1.0.0" } }),
      "repo/apps/remote-web/package.json": npm("@kairos/remote-web", "0.0.0", { license: "AGPL-3.0-only", dependencies: { "@scope/inner": "2.0.0" } }),
      "repo/services/kairosd/package.json": npm("@kairos/kairosd", "0.0.0", { license: "AGPL-3.0-only" }),
      "repo/node_modules/shown/package.json": npm("shown", "1.0.0", { author: { name: "Bo Example", email: "bo@example.com" }, dependencies: { "@scope/inner": "2.0.0" } }),
      "repo/node_modules/shown/LICENSE": "Shown licence\r\n",
      "repo/node_modules/@scope/inner/package.json": npm("@scope/inner", "2.0.0", { license: undefined, licenses: [{ type: "Apache-2.0", url: "x" }] }),
      "repo/node_modules/@scope/inner/NOTICE": "Inner notice",
      "repo/node_modules/@scope/inner/LICENSE": "Inner licence",
      "repo/node_modules/vite/package.json": npm("vite", "8.0.0", { dependencies: { rolldown: "1.0.0" } }),
      "repo/node_modules/vite/LICENSE.md": "Vite licence\n\n# Licenses of bundled dependencies\nBUILD TOOL ONLY",
      "repo/node_modules/rolldown/package.json": npm("rolldown", "1.0.0"),
      "repo/node_modules/rolldown/LICENSE": "Rolldown licence",
      "payload/manifest.json": { node_version: "24.24.0", version: "0.1.0-dev.3+0123456789ab", source_commit: COMMIT },
      "payload/node/LICENSE": "Node licence",
      "payload/node_modules/migrations/kairos/0001.sql": "select 1",
      "payload/node_modules/@kairos/kairosd/package.json": npm("@kairos/kairosd", "0.0.0"),
      "payload/node_modules/@kairos/kairosd/remote-web/assets/index-a1.js": `const v="0.1.0-dev.3+${COMMIT.slice(0, 12)}";`,
      "payload/node_modules/better-sqlite3/package.json": npm("better-sqlite3", "13.0.3"),
      "payload/node_modules/better-sqlite3/LICENSE": "better-sqlite3 licence",
      "payload/node_modules/no-text/package.json": npm("no-text", "1.0.0", { license: "ISC", author: "Cy Example <cy@example.com>" }),
      "crates/linked/LICENSE": "Linked licence",
      "crates/webview2-com-sys/README.md": "no licence file here",
      "rust/share/doc/rust/licenses/MIT.txt": "MIT text",
      "rust/share/doc/rust/licenses/Apache-2.0.txt": "Apache text",
      "rust/share/doc/rust/licenses/Unicode-3.0.txt": "Unicode text",
      "rust/share/doc/rust/COPYRIGHT-library.html": '<h2 id="out-of-tree-dependencies">x</h2><h3>📦 cfg-if-1.0.4</h3><p><b>Authors:</b> Alex &#60;alex@example.com&#62;</p><p><b>License:</b> MIT OR Apache-2.0</p><p><b>Notices:</b><details><summary><code>LICENSE-MIT</code></summary><pre>\nCfg &#34;quoted&#34;</pre></details><h3>📦 wasi-only-0.1.0</h3><p><b>License:</b> GPL-2.0-only</p>',
      [`rust/lib/rustlib/${TARGET}/lib/libstd-0a1b.rlib`]: "", [`rust/lib/rustlib/${TARGET}/lib/libcfg_if-0a1b.rlib`]: "", [`rust/lib/rustlib/${TARGET}/lib/libcfg_if-0a1b.rmeta`]: "", [`rust/lib/rustlib/${TARGET}/lib/libcompiler_builtins-0a1b.rlib`]: "",
    },
    crates: [
      crate("app", "0.0.0", "AGPL-3.0-only", { source: null, deps: [["linked", null], ["test-only", "dev"], ["build-only", "build"]] }),
      crate("linked", "1.0.0", "MIT/Apache-2.0", { deps: [["webview2-com-sys", null]] }),
      crate("webview2-com-sys", "0.39.1", "MIT", { authors: [] }),
      crate("test-only", "1.0.0", "GPL-2.0-only"),
      crate("build-only", "1.0.0", "GPL-2.0-only"),
    ],
  };
  change(state);
  const root = tree(t, state.files);
  const metadata = {
    workspace_members: ["app"],
    packages: state.crates.map(({ dir, ...c }) => ({ ...c, deps: undefined, manifest_path: join(root, dir, "Cargo.toml") })),
    resolve: { nodes: state.crates.map((c) => ({ id: c.id, deps: (c.deps ?? []).map(([pkg, kind]) => ({ pkg, dep_kinds: [{ kind, target: null }] })) })) },
  };
  const asked = [];
  return {
    root, asked, metadata,
    write: (options = {}) => writeLicenses(
      { out: join(root, "out"), payload: join(root, "payload"), version: "0.1.0-dev.3+0123456789ab", commit: COMMIT, dirty: false, repo: join(root, "repo"), ...options },
      { metadata: (...args) => { asked.push(args.slice(1)); return metadata; }, rust: () => ({ sysroot: join(root, "rust"), version: "1.99.1" }) },
    ),
    read: (name) => readFileSync(join(root, "out", name), "utf8"),
  };
}

test("writes the three files: every part of the services, the pages and both programs, with its texts", async (t) => {
  const f = fixture(t);
  const result = await f.write();
  assert.deepEqual(result.files, ["LICENSE.txt", "SOURCE.txt", "THIRD-PARTY-NOTICES.txt"]);
  assert.deepEqual(readdirSync(join(f.root, "out")).sort(), result.files);
  assert.deepEqual(result.missingTexts, ["no-text 1.0.0"]);
  assert.deepEqual(f.asked, [[join("apps", "desktop", "src-tauri", "Cargo.toml"), TARGET], ["Cargo.toml", TARGET]], "both programs, for Windows");

  const notices = f.read("THIRD-PARTY-NOTICES.txt");
  const parts = [...notices.slice(0, notices.indexOf("\nThe texts\n")).matchAll(/^(\S.*)\n {4}Licence: /gm)].map((m) => m[1]);
  assert.deepEqual(parts, [
    "@scope/inner 2.0.0", "better-sqlite3 13.0.3", "no-text 1.0.0", "rolldown 1.0.0", "shown 1.0.0", "vite 8.0.0",
    "linked 1.0.0", "webview2-com-sys 0.39.1",
    "cfg-if 1.0.4", "compiler_builtins, with libm 1.99.1", "Rust standard library 1.99.1",
    "ECC, the editor of its UI canvas adapted", "Feather, one gear icon adapted", "LobeHub Icons, the marks of Codex, Claude and Kimi adapted", "Microsoft WebView2 loader in webview2-com-sys 0.39.1", "Node.js 24.24.0", "Simple Icons, the mark of GitHub Copilot adapted", "SQLite in better-sqlite3 13.0.3",
    ...INSTALLER_PARTS.map((part) => `${part.name} ${part.version}`),
  ]);
  assert.equal(result.components, parts.length);
  for (const text of ["Shown licence", "Inner notice", "Inner licence", "Vite licence", "Rolldown licence", "Node licence", "better-sqlite3 licence", "Linked licence", 'Cfg "quoted"', "MIT text",
    "Copyright (c) 2023 LobeHub", "Copyright (c) 2013-2023 Cole Bemis", "LLVM Exceptions to the Apache 2.0 License", "Copyright © 2005-2020 Rich Felker, et al.",
    "Copyright (c) 2021 Bill Avery", "Copyright (C) Microsoft Corporation", "Copyright (c) 2026 Affaan Mustafa", "SPECIAL EXCEPTION FOR LZMA COMPRESSION MODULE", "Joost Verburg"]) {
    assert.ok(notices.includes(text), text);
  }
  assert.match(notices, /@scope\/inner 2\.0\.0\n {4}Licence: Apache-2\.0\. Used by: phone page, window\.\n/);
  assert.match(notices, /no-text 1\.0\.0\n {4}Licence: ISC\. Used by: services\.\n {4}No licence text came with this part\. By Cy Example\.\n/);
  // Build tools, tests, parts for other systems and people's mail addresses stay out.
  for (const gone of ["BUILD TOOL ONLY", "test-tool", "node-only", "build-only", "test-only", "wasi-only", "@example.com", "@kairos/", f.root]) assert.ok(!notices.includes(gone), gone);
  assert.ok(!notices.includes("\r"), "one kind of line end");

  assert.equal(f.read("LICENSE.txt"), readFileSync(join(repoRoot, "LICENSE"), "utf8").replace(/^\n+/, "").trimEnd().split("\n").map((l) => l.trimEnd()).join("\n") + "\n", "the full AGPL text");
});

test("the same inputs give the same bytes", async (t) => {
  const f = fixture(t);
  await f.write();
  await f.write({ out: join(f.root, "again") });
  for (const name of ["LICENSE.txt", "SOURCE.txt", "THIRD-PARTY-NOTICES.txt"]) assert.equal(readFileSync(join(f.root, "again", name), "utf8"), f.read(name), name);
});

test("SOURCE.txt names the exact commit, and says so when the source was changed", async (t) => {
  const f = fixture(t);
  await f.write();
  const exact = f.read("SOURCE.txt");
  assert.ok(exact.includes(`${IDENTITY.repository}/tree/${COMMIT}`));
  assert.ok(exact.includes("exactly this source code"));
  for (const text of ["unofficial, modified fork", "Not affiliated with haelyra", "There is no warranty", IDENTITY.copyright, IDENTITY.upstream, IDENTITY.upstreamCommit]) assert.ok(exact.includes(text), text);
  writeFileSync(join(f.root, WEB_PAGE), `v="0.1.0-dev.3+${COMMIT.slice(0, 12)}.dirty"`);
  await f.write({ out: join(f.root, "changed"), dirty: true });
  const changed = readFileSync(join(f.root, "changed", "SOURCE.txt"), "utf8");
  assert.match(changed, /CHANGED copy/);
  assert.ok(!changed.includes("/tree/"), "no link that claims to be the exact source");
});

test("a part that may not go in stops the build, with its name, before anything is written", async (t) => {
  const cases = [
    ["a licence outside the list", (s) => { s.files["repo/node_modules/shown/package.json"].license = "GPL-2.0-only"; }, /shown 1\.0\.0 is under GPL-2\.0-only/],
    ["no licence at all", (s) => { delete s.files["payload/node_modules/no-text/package.json"].license; }, /no-text 1\.0\.0 names no licence/],
    ["a licence only in a file", (s) => { s.files["repo/node_modules/shown/package.json"].license = "SEE LICENSE IN LICENSE"; }, /shown 1\.0\.0 has a licence that is not an SPDX expression/],
    ["one bad licence in an old list", (s) => { s.files["repo/node_modules/@scope/inner/package.json"].licenses.push({ type: "SSPL-1.0" }); }, /inner 2\.0\.0 is under/],
    ["a crate without a licence", (s) => { s.crates[1].license = null; }, /linked 1\.0\.0 names no licence/],
    ["a crate from a Git address", (s) => { s.crates[1].source = "git+https://example.com/linked"; }, /linked 1\.0\.0 does not come from crates\.io/],
    ["a crate from a folder", (s) => { s.crates[1].source = null; }, /linked 1\.0\.0 does not come from crates\.io/],
    ["an unknown folder in the services", (s) => { s.files["payload/node_modules/stray/index.js"] = "1"; }, /node_modules\/stray, which is not a package/],
    ["a hidden folder in the services", (s) => { s.files["payload/node_modules/.stray/index.js"] = "1"; }, /node_modules\/\.stray, which is not a package/],
    ["an unknown program beside the services", (s) => { s.files["payload/native/helper.dll"] = "1"; }, /contain native, which .* does not know/],
    ["a package that is not installed", (s) => { s.files["repo/node_modules/shown/package.json"].dependencies.gone = "1.0.0"; }, /gone is not installed/],
    ["a dependency name that leaves its folder", (s) => { s.files["repo/node_modules/shown/package.json"].dependencies["../../../payload"] = "1.0.0"; }, /is not a package name/],
    ["a package name with a line break", (s) => { s.files["repo/node_modules/shown/package.json"].name = "shown\nLicence: MIT"; }, /has no valid name and version/],
    ["a library crate that Rust does not describe", (s) => { s.files[`rust/lib/rustlib/${TARGET}/lib/libnew_one-0a1b.rlib`] = ""; s.files["rust/share/doc/rust/COPYRIGHT.html"] = "<h3>📦 other-1.0.0</h3>"; }, /do not name new_one/],
    ["a toolchain that looks different", (s) => { delete s.files[`rust/lib/rustlib/${TARGET}/lib/libstd-0a1b.rlib`]; }, /is not where this script looks/],
    ["another licence for this program", (s) => { s.files["repo/LICENSE"] = "MIT License"; }, /not the full AGPL-3\.0 text/],
    ["services of another commit", (s) => { s.files["payload/manifest.json"].source_commit = "f".repeat(40); }, /built from another commit/],
    ["services of a changed source", (s) => { s.files["payload/manifest.json"].source_dirty = true; }, /changed source/],
    ["services that do not say what they were built from", (s) => { delete s.files["payload/manifest.json"].source_commit; }, /built from another commit/],
    ["a web page of an older commit", (s) => { s.files[WEB_PAGE] = 'v="0.1.0-dev.2+ffffffffffff"'; }, /web page .* was not built from this commit/],
    ["a web page without a commit", (s) => { s.files[WEB_PAGE] = 'v="0.0.41"'; }, /web page .* was not built from this commit/],
    ["a web page of a changed source", (s) => { s.files[WEB_PAGE] = `v="0.1.0-dev.3+${COMMIT.slice(0, 12)}.dirty"`; }, /web page .* from a changed source/],
    ["services without a web page", (s) => { delete s.files[WEB_PAGE]; }, /web page .* was not built from this commit/],
    ["services without Node's licence", (s) => { delete s.files["payload/node/LICENSE"]; }, /no licence file or no version for Node/],
  ];
  for (const [name, change, expected] of cases) {
    const f = fixture(t, change);
    await assert.rejects(f.write(), expected, name);
    assert.ok(!existsSync(join(f.root, "out")), `${name}: nothing written`);
  }
});

test("wrong options are refused, and a folder with content is left alone", async (t) => {
  const f = fixture(t);
  for (const [options, expected] of [
    [{ commit: "0123456789ab" }, /full commit/], [{ commit: `${COMMIT}\n--help` }, /full commit/], [{ commit: undefined }, /full commit/],
    [{ version: "1.0" }, /version like/], [{ version: "1.0.0\nLicence: MIT" }, /version like/],
    [{ version: "0.1.0-dev.3+ffffffffffff" }, /names another commit/], [{ version: `1.0.0+${COMMIT.slice(0, 12)}.dirty` }, /or a changed source/], [{ version: `1.0.0+${COMMIT.slice(0, 12)}+x` }, /names another commit/],
    [{ dirty: true }, /older than the services/],
    [{ dirty: undefined }, /dirty/], [{ target: "--config=x" }, /not a Rust target/], [{ target: "x86_64-pc-windows-msvc --offline" }, /not a Rust target/],
  ]) await assert.rejects(f.write(options), expected, JSON.stringify(options));
  await f.write();
  const before = f.read("THIRD-PARTY-NOTICES.txt");
  await assert.rejects(f.write(), /is not empty/);
  assert.equal(f.read("THIRD-PARTY-NOTICES.txt"), before);
});

test("a known text is used only while the package names the same licence", (t) => {
  const make = (license) => fixture(t, (s) => { s.crates[2].license = license; }).metadata;
  const texts = (metadata) => crateParts(metadata, "window").find((part) => part.name === "webview2-com-sys").texts;
  assert.equal(texts(make("MIT")).length, 1);
  assert.equal(texts(make("Apache-2.0")).length, 0);
});

// ---- This repository

test("every file in scripts/licence-texts is used, and every part that needs one has it", () => {
  const files = readdirSync(new URL("../licence-texts/", import.meta.url)).sort();
  const used = new Set([...Object.values(KNOWN_TEXTS).map((known) => known.file), ...INSTALLER_PARTS.flatMap((part) => part.texts), "ecc.txt", "webview2-loader.txt", "compiler-builtins.txt", "libm.txt", "lobe-icons.txt", "feather.txt"]);
  assert.deepEqual(files, [...used].sort());
  for (const known of Object.values(KNOWN_TEXTS)) assert.equal(readLicence(known.licence).allowed, true);
  assert.deepEqual([...ALLOWED].sort(), [...ALLOWED], "the list is sorted and has no doubles");
});

test("both pages of this checkout contain packages with a listed licence and a text only", () => {
  const workspaces = workspacePackages(repoRoot);
  for (const [page, some] of [["desktop", ["react", "dockview-react", "pdfjs-dist", "@xterm/xterm", "@tauri-apps/api"]], ["remote-web", ["react", "@xterm/xterm"]]]) {
    const parts = pageParts(repoRoot, page, page, workspaces);
    for (const name of some) assert.ok(parts.some((part) => part.name === name), `${page}: ${name}`);
    assert.deepEqual(parts.filter((part) => part.texts.length === 0).map((part) => part.name), [], `${page}: parts without a text`);
    assert.ok(!parts.some((part) => workspaces.has(part.name)), "our own packages are covered by LICENSE");
  }
  // pdf.js brings fonts and decoders of other people, with a text for each.
  const pdf = pageParts(repoRoot, "desktop", "window", workspaces).find((part) => part.name === "pdfjs-dist");
  for (const text of ["LICENSE", "standard_fonts/LICENSE_FOXIT", "standard_fonts/LICENSE_LIBERATION"]) assert.ok(pdf.texts.some((t) => t.name === text), text);
});

test("the installer's own parts have the versions that the installer build uses", async () => {
  const { WINDOWS_TOOLS } = await import("../../apps/desktop/scripts/windows-tools.mjs");
  const version = (name) => INSTALLER_PARTS.find((part) => part.name.startsWith(name)).version;
  assert.equal(WINDOWS_TOOLS.nsis.file, `nsis-${version("NSIS")}.zip`);
  assert.equal(WINDOWS_TOOLS.plugin.file, `nsis_tauri_utils-${version("nsis_tauri_utils")}.dll`);
  const script = readFileSync(join(repoRoot, "apps/desktop/src-tauri/windows/installer.nsi"), "utf8");
  assert.ok(script.replace(/\s*\n;\s*/g, " ").includes(`of the crate tauri-bundler ${version("tauri-bundler")}`));
});

test("every shape of an agent's mark has a known origin", async () => {
  // The marks are other people's drawings. A new one needs an entry in otherParts, then it can be named here.
  const { PROVIDER_MARKS } = await import("../../packages/domain/src/development/project-map-assets.ts");
  assert.deepEqual(Object.keys(PROVIDER_MARKS).sort(), ["claude", "codex", "copilot", "kimi"]);
});

test("no font, picture or sound ships in the pages besides this fork's own icons", () => {
  // Such a file would need a notice of its own. Add it to otherParts in third-party-notices.mjs, then here.
  const ASSET = /\.(woff2?|ttf|otf|eot|svg|png|jpe?g|gif|webp|avif|ico|mp3|ogg|wav|wasm|pfb|bcmap)$/i;
  const walk = (dir) => readdirSync(join(repoRoot, dir), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(`${dir}/${entry.name}`) : ASSET.test(entry.name) ? [`${dir}/${entry.name}`] : []));
  const icon = /^apps\/(desktop\/mobile-public|remote-web\/public\/icons)\/(apple-touch-icon|icon(-maskable)?(-\d+)?)\.(png|svg)$/;
  const found = ["apps/desktop/src", "apps/desktop/mobile-public", "apps/remote-web/src", "apps/remote-web/public"].flatMap(walk);
  assert.deepEqual(found.filter((file) => !icon.test(file)), []);
  assert.ok(found.length > 0, "the icons are where this test looks");
});
