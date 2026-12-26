// The licence files that an installer of this fork carries (KWB-05). AGPL-3.0 sections 4 to 6 ask for the
// licence text and the source, and the licences of the parts we use ask for their own notices.
//
// Writes three files into an empty folder:
//   LICENSE.txt              the full AGPL-3.0 text of this program (a copy of LICENSE)
//   THIRD-PARTY-NOTICES.txt  every npm package, Rust crate and other part in the program, with its texts
//   SOURCE.txt               the repository and the exact commit of this build, and how to get it
//
// Inputs: the assembled services (`payload`), this checkout (`repo`), the installed node_modules, the crate
// sources that cargo has fetched, the documents of the pinned Rust toolchain, and scripts/licence-texts/ for
// the few parts that come without a text.
// Outputs: the three files. The same inputs give the same bytes: no dates, no folders of this computer, and
// one fixed order.
//
// Trust boundary: package manifests and licence texts are written by strangers.
// SECURITY: a part without a known licence, from an unknown place, or with a licence outside the list stops
// the build (fail closed, NIST SA-4 and SR-3). Names are checked before they become a path (CWE-22). Texts
// lose their control characters, so that a terminal shows them as text only (CWE-150). Programs are started
// with an argument list and no shell (CWE-78).
// Dependencies: Node's own modules, and cargo and rustc of the pinned toolchain.
//
// To try it by hand, for example after adding a dependency:
//   node scripts/third-party-notices.mjs <assembled services> <empty folder>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDENTITY } from "./fork-identity.mjs";

/**
 * The licences whose code may be part of an AGPL-3.0 program, by SPDX id. A new one is added here only after
 * a look at its text. MPL-2.0 fits through its section 3.3, as long as a package does not opt out of that
 * ("Incompatible With Secondary Licenses"); none of ours does.
 */
export const ALLOWED = Object.freeze([
  "0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "BSL-1.0", "CC0-1.0", "ISC", "MIT", "MIT-0",
  "MPL-2.0", "Unicode-3.0", "Unicode-DFS-2016", "Unlicense", "Zlib",
]);
/** Exceptions that only add permissions to a licence of the list. */
const EXCEPTIONS = Object.freeze(["LLVM-exception"]);

const canonical = new Map([...ALLOWED, ...EXCEPTIONS].map((id) => [id.toLowerCase(), id]));

/**
 * Reads an SPDX expression ("MIT OR (Apache-2.0 AND Zlib)"), and the old spelling with a slash, which means OR.
 * Returns the tidy expression, and whether this program may use the part: one side of an OR is enough, both
 * sides of an AND are needed. Throws when it is not an expression.
 * SECURITY: short input only, so that nested brackets cannot exhaust the stack (CWE-674).
 */
export function readLicence(expression) {
  if (typeof expression !== "string" || expression.trim() === "") throw new Error("names no licence");
  if (expression.length > 300) throw new Error("has a licence expression that is too long");
  const tokens = expression.match(/[()/]|[A-Za-z0-9.+-]+|[^\s]/g);
  let at = 0;
  const word = () => (/^[A-Za-z0-9]/.test(tokens[at] ?? "") ? tokens[at] : null);
  const is = (operator) => tokens[at]?.toUpperCase() === operator;
  const wrong = () => new Error(`has a licence that is not an SPDX expression: ${JSON.stringify(expression)}`);

  /** One licence, with its exception if it has one, or an expression in brackets. */
  const single = () => {
    if (is("(")) {
      at += 1;
      const inner = either();
      if (!is(")")) throw wrong();
      at += 1;
      return inner;
    }
    const id = word();
    if (id === null || ["AND", "OR", "WITH"].includes(id.toUpperCase())) throw wrong();
    at += 1;
    const licence = canonical.get(id.toLowerCase()) ?? id;
    if (!is("WITH")) return { text: licence, allowed: ALLOWED.includes(licence), kind: "one" };
    at += 1;
    const exception = canonical.get(word()?.toLowerCase()) ?? word();
    if (exception === null) throw wrong();
    at += 1;
    return { text: `${licence} WITH ${exception}`, allowed: ALLOWED.includes(licence) && EXCEPTIONS.includes(exception), kind: "one" };
  };
  const both = () => {
    const parts = [single()];
    while (is("AND")) { at += 1; parts.push(single()); }
    if (parts.length === 1) return parts[0];
    return { text: parts.map((p) => (p.kind === "or" ? `(${p.text})` : p.text)).join(" AND "), allowed: parts.every((p) => p.allowed), kind: "and" };
  };
  const either = () => {
    const parts = [both()];
    while (is("OR") || is("/")) { at += 1; parts.push(both()); }
    if (parts.length === 1) return parts[0];
    return { text: parts.map((p) => (p.kind === "and" ? `(${p.text})` : p.text)).join(" OR "), allowed: parts.some((p) => p.allowed), kind: "or" };
  };

  const result = either();
  if (at !== tokens.length) throw wrong();
  return { text: result.text, allowed: result.allowed };
}

/** The tidy licence of a part, or an error with the part's name. */
function approved(what, expression) {
  let licence;
  try { licence = readLicence(expression); } catch (error) { throw new Error(`${what} ${error.message}`); }
  if (!licence.allowed) throw new Error(`${what} is under ${licence.text}, which is not on the list of licences that may go into this program (scripts/third-party-notices.mjs)`);
  return licence.text;
}

/** package.json's licence as one expression. Old packages have an object, or a list; every entry of a list must fit. */
function npmLicence(manifest) {
  const old = Array.isArray(manifest.licenses) ? manifest.licenses : [];
  const names = manifest.license !== undefined ? [manifest.license] : old;
  return names.map((entry) => (typeof entry === "object" && entry !== null ? entry.type : entry)).map((name) => (names.length > 1 ? `(${name})` : name)).join(" AND ");
}

// ---- Texts

const TEXT_NAME = /^(un)?licen[cs]es?([-_. ]|$)|^(copying|copyright|notices?|third[-_ ]?party([-_ ]?(notices?|licen[cs]es?))?)([-_. ]|$)/i;
const NOT_A_TEXT = /\.(js|mjs|cjs|jsx|ts|mts|cts|tsx|rs|c|cc|cpp|h|hpp|py|go|json|toml|ya?ml|map|css|svg|png|exe|dll|lib|node)$/i;
const MAX_TEXT = 4 * 1024 * 1024;

/** LF line ends, no space at line ends, no control characters except tab and line feed. */
export function cleanText(bytes) {
  const text = bytes.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // SECURITY: escape sequences and direction marks could make a shown text lie (CWE-150, CWE-1007).
  // oxlint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "").split("\n").map((line) => line.trimEnd()).join("\n").replace(/^\n+|\n+$/g, "");
}

/** One line for the list: no line breaks, no control characters, not longer than `max`. */
const oneLine = (value, max = 200) => cleanText(Buffer.from(String(value))).replace(/\s+/g, " ").trim().slice(0, max);

/** Every licence and notice file in a package folder, in subfolders too (pdf.js keeps the texts of its fonts there). */
export function licenceTexts(dir, base = "") {
  const found = [];
  for (const entry of readdirSync(join(dir, base), { withFileTypes: true })) {
    const path = base === "" ? entry.name : `${base}/${entry.name}`;
    // SECURITY: links are not followed, so a text cannot come from outside the package (CWE-59).
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== ".git") found.push(...licenceTexts(dir, path));
    } else if (entry.isFile() && !NOT_A_TEXT.test(entry.name) && (TEXT_NAME.test(entry.name) || /(^|\/)licen[cs]es$/i.test(base))) {
      if (statSync(join(dir, path)).size > MAX_TEXT) throw new Error(`${path} is too long for a licence text`);
      const text = cleanText(readFileSync(join(dir, path)));
      if (text !== "") found.push({ name: path, text });
    }
  }
  return found.sort((a, b) => order(a.name, b.name));
}

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const OWN_TEXTS = fileURLToPath(new URL("./licence-texts/", import.meta.url));
const ownText = (file) => cleanText(readFileSync(join(OWN_TEXTS, file)));

/**
 * Texts for packages that are published without one. Each file was copied unchanged from the address next to
 * it on 2026-12-26. It is used only while the package still names the same licence.
 */
export const KNOWN_TEXTS = Object.freeze({
  "npm @tauri-apps/plugin-deep-link": { licence: "MIT OR Apache-2.0", file: "tauri-plugins.txt", from: "https://github.com/tauri-apps/plugins-workspace/blob/v2/LICENSE_MIT" },
  "npm @tauri-apps/plugin-notification": { licence: "MIT OR Apache-2.0", file: "tauri-plugins.txt", from: "https://github.com/tauri-apps/plugins-workspace/blob/v2/LICENSE_MIT" },
  "npm @xterm/addon-serialize": { licence: "MIT", file: "xterm.txt", from: "https://github.com/xtermjs/xterm.js/blob/6.0.0/LICENSE" },
  "npm @xterm/headless": { licence: "MIT", file: "xterm.txt", from: "https://github.com/xtermjs/xterm.js/blob/6.0.0/LICENSE" },
  "crate alloc-stdlib": { licence: "BSD-3-Clause", file: "alloc-stdlib.txt", from: "https://github.com/dropbox/rust-alloc-no-stdlib/blob/master/LICENSE" },
  // The text of MPL-2.0 is the same for everybody. This copy is the one in the crate cssparser 0.37.0.
  "crate selectors": { licence: "MPL-2.0", file: "mpl-2.0.txt", from: "https://crates.io/crates/cssparser/0.37.0" },
  "crate webview2-com": { licence: "MIT", file: "webview2-rs.txt", from: "https://github.com/wravery/webview2-rs/blob/main/LICENSE" },
  "crate webview2-com-macros": { licence: "MIT", file: "webview2-rs.txt", from: "https://github.com/wravery/webview2-rs/blob/main/LICENSE" },
  "crate webview2-com-sys": { licence: "MIT", file: "webview2-rs.txt", from: "https://github.com/wravery/webview2-rs/blob/main/LICENSE" },
});

/** The texts of a package: its own, or the known one. A summary in SPDX form is a notice, not a licence text. */
function textsFor(key, licence, dir) {
  const own = licenceTexts(dir);
  if (own.some((text) => !text.name.endsWith(".spdx"))) return own;
  const known = KNOWN_TEXTS[key];
  return known !== undefined && known.licence === licence ? [...own, { name: "LICENSE", text: ownText(known.file) }] : own;
}

/** Names of authors, without their mail addresses. */
const people = (list) => list.map((person) => oneLine(typeof person === "string" ? person : person?.name ?? "").replace(/\s*[<(].*$/, "")).filter(Boolean);

// ---- npm packages

const NPM_NAME = /^(@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const VERSION = /^\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/;
const json = (file) => JSON.parse(readFileSync(file, "utf8"));

/** This repository's own packages: name to folder. */
export function workspacePackages(repo) {
  const found = new Map();
  for (const group of ["apps", "services", "packages"]) {
    if (!existsSync(join(repo, group))) continue;
    for (const entry of readdirSync(join(repo, group))) {
      const dir = join(repo, group, entry);
      if (existsSync(join(dir, "package.json"))) found.set(json(join(dir, "package.json")).name, realpathSync(dir));
    }
  }
  return found;
}

function npmPart(dir, usedIn, { text = (texts) => texts } = {}) {
  const manifest = json(join(dir, "package.json"));
  // SECURITY: the name goes into an address and a list that people read.
  if (!NPM_NAME.test(manifest.name ?? "") || !VERSION.test(manifest.version ?? "")) throw new Error(`the npm package ${JSON.stringify(oneLine(manifest.name))} has no valid name and version`);
  const licence = approved(`the npm package ${manifest.name} ${manifest.version}`, npmLicence(manifest));
  return {
    group: "npm", name: manifest.name, version: manifest.version, licence, usedIn: [usedIn],
    authors: people([manifest.author, ...(Array.isArray(manifest.contributors) ? manifest.contributors : [])].filter(Boolean)),
    source: `https://www.npmjs.com/package/${manifest.name}/v/${manifest.version}`,
    texts: text(textsFor(`npm ${manifest.name}`, licence, dir)),
  };
}

/** What the assembled services consist of (assemble-daemon-payload.mjs). All but node and node_modules is ours. */
const SERVICE_ENTRIES = Object.freeze(["bin", "kairos-pty", "kairos-term", "kairosd", "manifest.json", "node", "node_modules", "package.json"]);

/** Every package in the services' node_modules that is not ours. */
export function payloadParts(payload, workspaces) {
  const parts = [];
  // SECURITY: something we cannot name must not ship without a word, neither here nor below.
  for (const name of readdirSync(payload)) if (!SERVICE_ENTRIES.includes(name)) throw new Error(`the services contain ${oneLine(name)}, which scripts/third-party-notices.mjs does not know`);
  const scan = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const names = entry.isDirectory() && entry.name.startsWith("@") ? readdirSync(join(folder, entry.name)).map((name) => `${entry.name}/${name}`) : [entry.name];
      for (const name of names) {
        // The SQL migrations of this repository sit there without a manifest (assemble-daemon-payload.mjs).
        if (name === "migrations") continue;
        const dir = join(folder, name);
        if (!existsSync(join(dir, "package.json"))) throw new Error(`the services contain node_modules/${oneLine(name)}, which is not a package`);
        if (!workspaces.has(json(join(dir, "package.json")).name)) parts.push(npmPart(dir, "services"));
        if (existsSync(join(dir, "node_modules"))) scan(join(dir, "node_modules"));
      }
    }
  };
  scan(join(payload, "node_modules"));
  return parts;
}

/** Where Node would find a package, from the folder that asks for it. */
function installed(owner, name) {
  // SECURITY: a dependency's name becomes part of a path (CWE-22).
  if (!NPM_NAME.test(name)) throw new Error(`${JSON.stringify(oneLine(name))} is not a package name`);
  for (let at = owner; ; at = dirname(at)) {
    const candidate = join(at, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(at) === at) throw new Error(`the npm package ${name} is not installed; run pnpm install first`);
  }
}

/**
 * Every package a page can contain: the production dependencies of its workspace package, all the way down.
 * Optional ones are left out: they are programs for Node (pdf.js names one), and a page cannot load them.
 */
export function pageParts(repo, page, usedIn, workspaces) {
  const start = join(realpathSync(repo), "apps", page);
  const parts = [];
  const seen = new Set();
  const visit = (dir) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    const manifest = json(join(dir, "package.json"));
    if (workspaces.get(manifest.name) !== dir) parts.push(npmPart(dir, usedIn));
    for (const name of Object.keys(manifest.dependencies ?? {})) visit(workspaces.get(name) ?? installed(dir, name));
  };
  visit(start);
  // The page builder adds small helpers of its own to every page: how to load a part, and how to join modules.
  // Its licence file goes on with the licences of the build tool's own parts, which stay out of the page.
  const vite = installed(start, "vite");
  parts.push(npmPart(vite, usedIn, { text: (texts) => texts.map((t) => ({ ...t, text: t.text.split("\n# Licenses of bundled dependencies")[0].trimEnd() })) }));
  parts.push(npmPart(installed(vite, "rolldown"), usedIn));
  return parts;
}

// ---- Rust crates

/** Both programs of the installer. */
const PROGRAMS = Object.freeze([
  { manifest: join("apps", "desktop", "src-tauri", "Cargo.toml"), usedIn: "window" },
  { manifest: "Cargo.toml", usedIn: "terminal host" },
]);

/** What cargo says about one program for one target. --locked: the versions of Cargo.lock, with its checksums. */
function cargoMetadata(repo, manifest, target) {
  return JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", target, "--manifest-path", join(repo, manifest)], { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] }));
}

/** The crates that a program links or that write code into it: normal dependencies only, all the way down. */
export function crateParts(metadata, usedIn) {
  const packages = new Map(metadata.packages.map((p) => [p.id, p]));
  const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
  const seen = new Set();
  const parts = [];
  const visit = (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const crate = packages.get(id);
    if (!metadata.workspace_members.includes(id)) {
      const what = `the Rust crate ${oneLine(crate.name)} ${oneLine(crate.version)}`;
      // SECURITY: only crates.io, where the version in Cargo.lock has a checksum and stays available.
      if (crate.source !== "registry+https://github.com/rust-lang/crates.io-index") throw new Error(`${what} does not come from crates.io`);
      if (!/^[A-Za-z0-9_-]+$/.test(crate.name) || !VERSION.test(crate.version)) throw new Error(`${what} has no valid name and version`);
      const licence = approved(what, crate.license);
      parts.push({
        group: "crate", name: crate.name, version: crate.version, licence, usedIn: [usedIn], authors: people(crate.authors ?? []),
        source: `https://crates.io/crates/${crate.name}/${crate.version}`, texts: textsFor(`crate ${crate.name}`, licence, dirname(crate.manifest_path)),
      });
    }
    for (const dependency of nodes.get(id).deps) if (dependency.dep_kinds.some((kind) => kind.kind === null)) visit(dependency.pkg);
  };
  metadata.workspace_members.forEach(visit);
  return parts;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"' };
const plain = (html) => html.replace(/<[^>]*>/g, "").replace(/&(?:#(\d{1,7})|(amp|lt|gt|quot));/g, (_, code, name) => (name ? ENTITIES[name] : String.fromCodePoint(Math.min(Number(code), 0x10FFFF))));

/** Where the pinned Rust toolchain keeps its licence documents and its built libraries, and its version. */
function rustToolchain(repo) {
  const rustc = (...args) => execFileSync("rustc", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  return { sysroot: rustc("--print", "sysroot"), version: /^rustc (\S+)/.exec(rustc("--version"))[1] };
}

/**
 * The parts of the standard library that live in Rust's own repository. All but compiler_builtins are under
 * Rust's own licence. That one has another licence and copyrights of its own, which Rust's pages do not name.
 */
const RUST_OWN = /^(alloc|compiler_builtins|core|panic_abort|panic_unwind|proc_macro|profiler_builtins|rustc_std_workspace_\w+|std|std_detect|sysroot|test|unwind)$/;

/** The crates that one of Rust's copyright pages describes, by the name of their library file. */
function copyrightPage(file) {
  const html = readFileSync(file, "utf8");
  const found = new Map();
  for (const block of html.split("<h3>").slice(1)) {
    const title = /^\W*([A-Za-z0-9_-]+?)-(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)$/.exec(plain(block.slice(0, block.indexOf("</h3>"))).trim());
    if (title === null) continue;
    const field = (name) => plain(new RegExp(`<b>${name}:</b>([^]*?)</p>`).exec(block)?.[1] ?? "").trim();
    const texts = [...block.matchAll(/<summary>([^]*?)<\/summary>\s*<pre>([^]*?)<\/pre>/g)].map((m) => ({ name: oneLine(plain(m[1])), text: cleanText(Buffer.from(plain(m[2]))) })).filter((t) => t.text !== "");
    const library = title[1].replaceAll("-", "_");
    found.set(library, [...(found.get(library) ?? []), { name: title[1], version: title[2], licence: field("License"), authors: people(field("Authors").split(",")), texts }]);
  }
  return found;
}

/**
 * Rust's standard library, which is built into both programs. Its library files for the target say which
 * crates it contains, and the toolchain's own copyright pages say who wrote them.
 */
export function standardLibraryParts({ sysroot, version }, target) {
  const docs = join(sysroot, "share", "doc", "rust");
  const libraries = join(sysroot, "lib", "rustlib", target, "lib");
  if (!existsSync(libraries)) throw new Error(`Rust's standard library for ${target} is not installed; run: rustup target add ${target}`);
  const usedIn = ["Rust's standard library"];
  const text = (name) => ({ name, text: cleanText(readFileSync(join(docs, "licenses", name))) });
  const parts = [{
    group: "std", name: "Rust standard library", version, licence: "(MIT OR Apache-2.0) AND Unicode-3.0", usedIn, authors: ["The Rust Project Developers"],
    source: `https://github.com/rust-lang/rust/tree/${version}/library`, texts: [text("Apache-2.0.txt"), text("MIT.txt"), text("Unicode-3.0.txt")],
  }];
  const names = new Set(readdirSync(libraries).map((file) => /^lib(\w+)-[0-9a-f]+\.rlib$/.exec(file)?.[1]).filter(Boolean));
  // SECURITY: a changed layout of the toolchain must not lead to an empty list without a word.
  if (!names.has("std")) throw new Error(`Rust's standard library for ${target} is not where this script looks for it`);
  // Its two texts were copied unchanged on 2026-12-26 from LICENSE.txt and libm/LICENSE.txt in library/compiler-builtins of Rust 1.99.1.
  if (names.has("compiler_builtins")) parts.push({
    group: "std", name: "compiler_builtins, with libm", version, licence: "MIT AND Apache-2.0 WITH LLVM-exception", usedIn, authors: ["The Rust Project Developers", "the authors of LLVM's compiler-rt and of musl libc"],
    source: `https://github.com/rust-lang/rust/tree/${version}/library/compiler-builtins`, texts: ["compiler-builtins.txt", "libm.txt"].map((name) => ({ name, text: ownText(name) })),
  });
  let page = copyrightPage(join(docs, "COPYRIGHT-library.html"));
  for (const library of [...names].filter((name) => !RUST_OWN.test(name)).sort(order)) {
    // The page for the library misses a few crates of some targets. The page for the whole of Rust has them.
    if (!page.has(library)) page = new Map([...copyrightPage(join(docs, "COPYRIGHT.html")), ...page]);
    if (!page.has(library)) throw new Error(`Rust's copyright pages do not name ${library}, which is part of its standard library`);
    for (const crate of page.get(library)) {
      const licence = approved(`the crate ${crate.name} ${crate.version} in Rust's standard library`, crate.licence);
      parts.push({ ...crate, group: "std", licence, usedIn, source: `https://crates.io/crates/${crate.name}/${crate.version}` });
    }
  }
  return parts;
}

// ---- Other parts

/**
 * What the installer program itself is made of. It only carries this program and is not part of it, so
 * ALLOWED does not apply to it (AGPL-3.0 section 5, "aggregate"). Facts, checked 2026-12-26:
 *   - NSIS: its own COPYING in nsis-3.13.zip, SHA-256
 *     ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8. The start program, the plug-ins
 *     (System, nsDialogs and others) and the page texts are under the zlib licence, the LZMA unpacker under
 *     CPL-1.0 with an exception for programs that contain it.
 *   - The pages come from "Modern UI 2", its licence is in Docs/Modern UI 2/License.txt of the same file.
 *   - nsis_tauri_utils: LICENSE_MIT and Cargo.toml of its tag nsis_tauri_utils-v0.5.3. The crates semver and
 *     windows-sys are built into it, under the same two licences.
 *   - The installer script started as a copy of the one in Tauri's bundler: License-MIT.md in that crate.
 * The versions must be the ones that the installer build uses (apps/desktop/scripts/windows-tools.mjs). The
 * test of this file compares them.
 */
export const INSTALLER_PARTS = Object.freeze([
  { name: "NSIS", version: "3.13", licence: "Zlib, and CPL-1.0 with a special exception for the LZMA unpacker", authors: ["The NSIS contributors"], source: "https://nsis.sourceforge.io/", texts: ["nsis.txt", "nsis-modern-ui.txt"] },
  { name: "nsis_tauri_utils", version: "0.5.3", licence: "MIT OR Apache-2.0", authors: ["Tauri Programme within the Commons Conservancy", "David Tolnay (the crate semver in it)", "Microsoft Corporation (the crate windows-sys in it)"], source: "https://github.com/tauri-apps/nsis-tauri-utils/tree/nsis_tauri_utils-v0.5.3", texts: ["nsis-tauri-utils.txt"] },
  { name: "tauri-bundler, installer script", version: "2.10.6", licence: "MIT OR Apache-2.0", authors: ["Tauri Programme within the Commons Conservancy", "Cargo-Bundle developers"], source: "https://crates.io/crates/tauri-bundler/2.10.6", texts: ["tauri-bundler.txt"] },
]);

/** Node, and what sits inside other parts without being a package of its own. */
function otherParts(payload, npm, crates) {
  const node = join(payload, "node", "LICENSE");
  const { node_version: version } = json(join(payload, "manifest.json"));
  if (!existsSync(node) || !VERSION.test(version ?? "")) throw new Error("the services have no licence file or no version for Node");
  const parts = [{
    group: "other", name: "Node.js", version, licence: "MIT, and the licences of its parts, which its text names", usedIn: ["services"], authors: ["The Node.js contributors"],
    source: `https://github.com/nodejs/node/tree/v${version}`, texts: [{ name: "LICENSE", text: cleanText(readFileSync(node)) }],
  }];
  const sqlite = npm.find((part) => part.name === "better-sqlite3");
  if (sqlite) parts.push({ group: "other", name: "SQLite", version: `in better-sqlite3 ${sqlite.version}`, licence: "public domain", usedIn: ["services"], authors: [], source: "https://sqlite.org/copyright.html", texts: [{ name: "Public domain", text: "The authors of SQLite have dedicated its code to the public domain. See https://sqlite.org/copyright.html" }] });
  // build.rs of that crate links Microsoft's WebView2LoaderStatic.lib into the window's program.
  const webview = crates.find((part) => part.name === "webview2-com-sys");
  if (webview) parts.push({ group: "other", name: "Microsoft WebView2 loader", version: `in webview2-com-sys ${webview.version}`, licence: "BSD-3-Clause", usedIn: ["window"], authors: ["Microsoft Corporation"], source: "https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.3800.47/License", texts: [{ name: "LICENSE.txt", text: ownText("webview2-loader.txt") }] });
  // packages/domain/src/development/project-map-assets.ts has the marks of four agents as shapes, without saying
  // where they come from. Compared point by point on 2026-12-26: three are LobeHub's, one is from Simple Icons.
  parts.push({ group: "other", name: "LobeHub Icons, the marks of Codex, Claude and Kimi", version: "adapted", licence: "MIT", usedIn: ["services", "window"], authors: ["LobeHub"], source: "https://github.com/lobehub/lobe-icons", texts: [{ name: "LICENSE", text: ownText("lobe-icons.txt") }] });
  parts.push({ group: "other", name: "Simple Icons, the mark of GitHub Copilot", version: "adapted", licence: "CC0-1.0", usedIn: ["services", "window"], authors: ["Simple Icons Collaborators"], source: "https://github.com/simple-icons/simple-icons", texts: [{ name: "CC0", text: "The authors of Simple Icons have dedicated their work to the public domain under CC0 1.0 Universal. See https://creativecommons.org/publicdomain/zero/1.0/legalcode" }] });
  // GearIcon in apps/desktop/src/renderer/mobile/common.tsx is Feather's "settings" icon with rounded numbers.
  parts.push({ group: "other", name: "Feather, one gear icon", version: "adapted", licence: "MIT", usedIn: ["window"], authors: ["Cole Bemis"], source: "https://github.com/feathericons/feather", texts: [{ name: "LICENSE", text: ownText("feather.txt") }] });
  // packages/domain/src/canvas-editor.js names it as its origin. About 340 of its lines are still the same.
  parts.push({ group: "other", name: "ECC, the editor of its UI canvas", version: "adapted", licence: "MIT", usedIn: ["window", "services"], authors: ["Affaan Mustafa"], source: "https://github.com/affaan-m/everything-claude-code", texts: [{ name: "LICENSE", text: ownText("ecc.txt") }] });
  return parts;
}

const installerParts = () => INSTALLER_PARTS.map((part) => ({ ...part, group: "installer", usedIn: ["installer"], texts: part.texts.map((file) => ({ name: file, text: ownText(file) })) }));

// ---- The files

const GROUPS = [
  ["npm", "npm packages"],
  ["crate", "Rust crates"],
  ["std", "Rust's standard library, and the crates in it"],
  ["other", "Other parts"],
  ["installer", "The installer program itself"],
];

/** One entry for each part, sorted, with every place that uses it. */
function merged(parts) {
  const byKey = new Map();
  for (const part of parts) {
    const key = `${part.group} ${part.name} ${part.version}`;
    const known = byKey.get(key);
    if (known) known.usedIn = [...new Set([...known.usedIn, ...part.usedIn])].sort(order);
    else byKey.set(key, { ...part, usedIn: [...part.usedIn].sort(order) });
  }
  const rank = (part) => GROUPS.findIndex(([group]) => group === part.group);
  return [...byKey.values()].sort((a, b) => rank(a) - rank(b) || order(a.name.toLowerCase(), b.name.toLowerCase()) || order(a.version, b.version));
}

const line = (char) => char.repeat(78);

/** THIRD-PARTY-NOTICES.txt: the list first, then every text once, with the parts it belongs to. */
export function noticesText(parts, { version, target }) {
  const texts = new Map();
  const list = [];
  for (const [group, title] of GROUPS) {
    const members = parts.filter((part) => part.group === group);
    if (members.length === 0) continue;
    list.push("", `${title} (${members.length})`, line("-"), "");
    for (const part of members) {
      const numbers = part.texts.map(({ name, text }) => {
        // Copies of one text often differ in line breaks only. They are printed once.
        const key = createHash("sha256").update(text.replace(/\s+/g, " ")).digest("hex");
        if (!texts.has(key)) texts.set(key, { number: texts.size + 1, name, text, parts: [] });
        const entry = texts.get(key);
        const label = `${part.name} ${part.version}`;
        if (!entry.parts.includes(label)) entry.parts.push(label);
        return entry.number;
      });
      const authors = part.authors.length === 0 ? "" : ` By ${part.authors.join(", ")}.`;
      list.push(
        `${part.name} ${part.version}`,
        `    Licence: ${part.licence}.${group === "npm" || group === "other" || group === "crate" ? ` Used by: ${part.usedIn.join(", ")}.` : ""}`,
        numbers.length === 0 ? `    No licence text came with this part.${authors}` : `    Texts: ${[...new Set(numbers)].sort((a, b) => a - b).join(", ")}.${authors}`,
        `    ${part.source}`,
      );
    }
  }
  const microsoft = target.endsWith("-msvc") ? [
    "",
    "Not in the list: the programs also contain parts of Microsoft's Visual C++ runtime, which",
    "Microsoft's compiler builds into every program. We treat it as a system library in the sense",
    "of section 1 of the AGPL. Copyright Microsoft Corporation.",
  ] : [];
  return `${[
    `Third-party notices of ${IDENTITY.product} ${version}`,
    line("="),
    "",
    "This program contains the parts below, which other people wrote. Each stays under its own licence.",
    `${IDENTITY.product} itself is under the GNU Affero General Public License, version 3: see LICENSE.txt.`,
    "Its source code: see SOURCE.txt. The source code of a part is at the address under its name.",
    "",
    "The list can be longer than needed: it names everything the build could take code from.",
    `First the list with ${parts.length} parts, then the ${texts.size} texts, by number.`,
    ...microsoft,
    ...list,
    "",
    line("="),
    "The texts",
    line("="),
    ...[...texts.values()].flatMap((entry) => ["", line("-"), `Text ${entry.number} (${entry.name})`, `For: ${entry.parts.join(", ")}`, line("-"), "", entry.text]),
  ].join("\n")}\n`;
}

/** SOURCE.txt: which source this build was made from, and how to get it (AGPL-3.0 section 6). */
export function sourceText({ version, commit, dirty }) {
  const exact = dirty ? [
    "This build was made from a CHANGED copy of the commit below. Nobody can get its exact source from",
    "the repository. It is a test build: do not pass it on. The licence asks everybody who passes a",
    "program on to offer the exact source.",
    "",
    `  Repository:     ${IDENTITY.repository}`,
    `  Nearest commit: ${commit}`,
  ] : [
    "This build was made from exactly this source code:",
    "",
    `  Repository: ${IDENTITY.repository}`,
    `  Commit:     ${commit}`,
    `  Page:       ${IDENTITY.repository}/tree/${commit}`,
    "",
    "To get it, download it from that page, or with Git:",
    "",
    `  git clone ${IDENTITY.repository}`,
    `  cd ${IDENTITY.repository.split("/").at(-1)}`,
    `  git checkout ${commit}`,
    "",
    "The pages in docs/fork say how to build it.",
  ];
  return `${[
    `${IDENTITY.product} ${version}`,
    "",
    "An unofficial, modified fork of Kairos. Not affiliated with haelyra.",
    IDENTITY.copyright,
    "Licence: GNU Affero General Public License, version 3 only. See LICENSE.txt.",
    "There is no warranty, to the extent permitted by applicable law.",
    "",
    ...exact,
    "",
    `The original program: ${IDENTITY.upstream}`,
    `This fork contains its commits up to ${IDENTITY.upstreamCommit}.`,
    "Please do not report problems with this fork there.",
  ].join("\n")}\n`;
}

/**
 * Stops when the version, the services or the web page in them come from another source than SOURCE.txt will say.
 * SECURITY: a file that names the wrong source is false for everybody who gets the program (CWE-345, NIST CM-8).
 */
function assertOneSource({ payload, version, commit, dirty }) {
  const short = commit.slice(0, 12);
  const suffix = version.includes("+") ? version.slice(version.indexOf("+") + 1) : null;
  const said = suffix === null ? null : /^([0-9a-f]+)(\.dirty(?:\.[0-9a-f]{8})?)?$/.exec(suffix);
  if (suffix !== null && (said === null || ![short, commit].includes(said[1]) || (said[2] !== undefined && !dirty))) throw new Error("third-party-notices: the version names another commit, or a changed source");
  // The services say themselves what they were built from.
  const built = json(join(payload, "manifest.json"));
  if (built.source_commit !== commit || (built.source_dirty === true && !dirty)) throw new Error("third-party-notices: the services were built from another commit, or from a changed source");
  // So does the web page, which is built before the services are put together and can be older (scripts/page-version.mjs).
  const assets = join(payload, "node_modules", "@kairos", "kairosd", "remote-web", "assets");
  const page = existsSync(assets) ? readdirSync(assets).filter((name) => name.endsWith(".js")).map((name) => readFileSync(join(assets, name), "utf8")).join("\n") : "";
  const says = new RegExp(`\\+${short}(\\.dirty(?:\\.[0-9a-f]{8})?)?(?![0-9A-Za-z.])`).exec(page);
  if (says === null) throw new Error("third-party-notices: the web page in the services was not built from this commit; run pnpm run build, then assemble the services again");
  if ((says[1] !== undefined) !== dirty) throw new Error(`third-party-notices: the web page in the services was built from ${dirty ? "an unchanged source, so it is older than the services" : "a changed source: a file was changed, or a new one is in no commit"}; run pnpm run build, then assemble the services again`);
}

/**
 * Writes the three licence files into `out`.
 *
 * @param {object} options
 * @param {string} options.out an empty folder, or one that does not exist yet
 * @param {string} options.payload the assembled services (build/daemon), with manifest.json
 * @param {string} options.version the version of this build, with or without +commit
 * @param {string} options.commit the full commit it was built from (40 hex digits)
 * @param {boolean} options.dirty whether the source differed from that commit
 * @param {string} options.repo this checkout, with node_modules installed
 * @param {string} [options.target] the Rust target of both programs
 * @param {object} [tools] replaces cargo and rustc in tests
 * @returns {Promise<{ files: string[], components: number, missingTexts: string[] }>} `missingTexts` names the
 *   parts that came without a text; the list then has their licence and authors only.
 * @throws when a part has no licence, or one outside ALLOWED, and when the version, the services or the web
 *   page come from another source than `commit` and `dirty` say. Nothing is written then.
 */
export async function writeLicenses({ out, payload, version, commit, dirty, repo, target = "x86_64-pc-windows-msvc" }, { metadata = cargoMetadata, rust = rustToolchain } = {}) {
  // SECURITY: these values go into an address, a file for people, and cargo's arguments.
  if (!VERSION.test(version ?? "")) throw new Error("third-party-notices: a version like 1.2.3 is needed");
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw new Error("third-party-notices: the full commit is needed, 40 hex digits");
  if (typeof dirty !== "boolean") throw new Error("third-party-notices: say with dirty: true or false whether the source was changed");
  if (!/^[a-z0-9_]+(-[a-z0-9_.]+)+$/.test(target)) throw new Error("third-party-notices: this is not a Rust target");
  if (existsSync(out) && readdirSync(out).length > 0) throw new Error("third-party-notices: the folder for the licence files is not empty");
  const licence = cleanText(readFileSync(join(repo, "LICENSE")));
  if (!/^\s*GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3\b/.test(licence) || licence.length < 30_000) throw new Error("third-party-notices: LICENSE is not the full AGPL-3.0 text");

  assertOneSource({ payload, version, commit, dirty });

  const workspaces = workspacePackages(repo);
  const npm = [
    ...payloadParts(payload, workspaces),
    ...pageParts(repo, "desktop", "window", workspaces),
    ...pageParts(repo, "remote-web", "phone page", workspaces),
  ];
  const crates = PROGRAMS.flatMap(({ manifest, usedIn }) => crateParts(metadata(repo, manifest, target), usedIn));
  const parts = merged([...npm, ...crates, ...standardLibraryParts(rust(repo), target), ...otherParts(payload, npm, crates), ...installerParts()]);

  const files = {
    "LICENSE.txt": `${licence}\n`,
    "SOURCE.txt": sourceText({ version, commit, dirty }),
    "THIRD-PARTY-NOTICES.txt": noticesText(parts, { version, target }),
  };
  mkdirSync(out, { recursive: true });
  // SECURITY: "wx" never follows or replaces something that appeared there in the meantime (CWE-367).
  for (const [name, text] of Object.entries(files)) writeFileSync(join(out, name), text, { flag: "wx" });
  const missing = parts.filter((part) => !part.texts.some((text) => !text.name.endsWith(".spdx")));
  return { files: Object.keys(files), components: parts.length, missingTexts: missing.map((part) => `${part.name} ${part.version}`) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [payload, out] = process.argv.slice(2);
  if (!payload || !out) {
    console.error("usage: node scripts/third-party-notices.mjs <assembled services> <empty folder>");
    process.exit(2);
  }
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const { version, source_commit: commit, source_dirty: dirty = false } = json(join(payload, "manifest.json"));
  console.log(JSON.stringify(await writeLicenses({ out, payload, version, commit, dirty, repo }), null, 2));
}
