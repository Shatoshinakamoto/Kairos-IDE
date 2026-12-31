// The third-party license file the app ships (KAI-252): every npm package and Rust crate in the
// bundle, with its license, source and full license text. The packaging scripts write it to
// build/THIRD-PARTY-LICENSES.txt, bundle it as a resource, and check the finished bundle.
//
//   npm    the `dependencies` closure of the workspaces that ship: the two web apps, the CLI and the
//          services. Vite bundles a part of it and cli-runtime.mjs stages the rest, so this may list
//          a package whose code was dropped, never the reverse. Optional dependencies do not ship.
//   Rust   the normal dependencies of the app and of kairos-pty for the target, from `cargo metadata`.
//   other  Node, with its own LICENSE (which covers what Node bundles), and the Rust standard library.
//
// A package with no license, or no license text, fails the build: see build-resources/licenses.
// Usage: node apps/desktop/scripts/third-party-licenses.mjs --node-license <file> [--out <file>] [--features <list>]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NODE_VERSION } from "../../../scripts/cli-runtime.mjs";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(desktopDir, "..", "..");
const textsDir = join(desktopDir, "build-resources", "licenses");

/** The file's name in the bundle's resources; src-tauri/src/external.rs opens the same name. */
export const LICENSES_FILE = "THIRD-PARTY-LICENSES.txt";
export const LICENSES_BUILD_PATH = join(desktopDir, "build", LICENSES_FILE);
/** The `bundle.resources` entry, relative to src-tauri like the payload's. */
export const LICENSES_RESOURCE = { [`../build/${LICENSES_FILE}`]: LICENSES_FILE };

export const NPM_ROOTS = ["apps/desktop", "apps/remote-web", "apps/cli", "services/kairosd", "services/kairos-term"];
export const CARGO_ROOTS = ["apps/desktop/src-tauri/Cargo.toml", "Cargo.toml"];

/** Packages that publish no license text: the text to use, by repository and license. */
export const SUPPLEMENTS = [
  { repository: "https://github.com/madsmtm/objc2", license: "MIT", file: "objc2-MIT.txt" },
  { repository: "https://github.com/h4llow3En/mac-notification-sys", license: "MIT", file: "mac-notification-sys-MIT.txt" },
  { repository: "https://github.com/tauri-apps/plugins-workspace", license: "MIT", file: "tauri-plugins-MIT.txt" },
  { repository: "https://github.com/servo/stylo", license: "MPL-2.0", file: "MPL-2.0.txt" },
  { repository: "https://github.com/OpenByteDev/dlopen2", license: "MIT", file: "dlopen2-MIT.txt" },
  { repository: "https://crates.io/crates/libappindicator-sys", license: "MIT", file: "libappindicator-MIT.txt" },
];

const LICENSE_NAME = /^(licen[cs]e|copying|notice|unlicense|copyright)/i;
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0);

/** The license names in an SPDX expression, or in the older "MIT/Apache-2.0" form, sorted. */
export const licenseIds = (license) => [...new Set(license.split(/\s+(?:OR|AND)\s+|\s*\/\s*|[()]/).map((id) => id.trim()).filter(Boolean))].sort();

/** An npm or Cargo repository value as a plain https address without `.git` or a path inside the repository. */
export function repositoryUrl(value) {
  const text = typeof value === "string" ? value : value?.url;
  if (!text) return null;
  const short = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(text);
  const url = short ? `https://github.com/${short[1]}` : text.replace(/^git\+/, "").replace(/^(?:git|ssh|http):\/\/(?:git@)?/, "https://").replace(/^git@([^:]+):/, "https://$1/");
  return url.replace(/\/tree\/.*$/, "").replace(/\/$/, "").replace(/\.git$/, "");
}

/** Every license text in a package, also beside bundled fonts and wasm. `.spdx` files only name a license. */
export function licenseTexts(dir) {
  const texts = [];
  const walk = (at, depth) => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) {
        if (LICENSE_NAME.test(entry.name) || (depth < 2 && !["node_modules", "src", "test", "tests", "examples", "benches"].includes(entry.name))) walk(path, depth + 1);
      } else if (entry.isFile() && (LICENSE_NAME.test(entry.name) || LICENSE_NAME.test(at.split(/[\\/]/).at(-1))) && !/\.(spdx|html|json|[cm]?[jt]s|rs)$/i.test(entry.name)) {
        const text = readFileSync(path, "utf8").replace(/\r\n?/g, "\n").trim();
        if (text) texts.push(text);
      }
    }
  };
  walk(dir, 0);
  return texts;
}

function installed(owner, name) {
  for (let at = owner; ; at = dirname(at)) {
    const candidate = join(at, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(at) === at) throw new Error(`${name}, a dependency of ${owner}, is not installed; run pnpm install`);
  }
}

/** The external packages in the `dependencies` closure of the workspaces at `roots`. */
export function npmPackages(repo, roots = NPM_ROOTS) {
  const seen = new Set(), found = [];
  const visit = (dir, workspace) => {
    if (seen.has(dir)) return;
    seen.add(dir);
    const meta = json(join(dir, "package.json"));
    if (!workspace) found.push({ kind: "npm", name: meta.name, version: meta.version, license: typeof meta.license === "string" ? meta.license : meta.license?.type ?? null, repository: repositoryUrl(meta.repository) ?? meta.homepage ?? `https://www.npmjs.com/package/${meta.name}`, dir });
    for (const [name, range] of Object.entries(meta.dependencies ?? {})) visit(installed(dir, name), range.startsWith("workspace:"));
  };
  for (const root of roots) visit(realpathSync(join(repo, root)), true);
  return found;
}

/** The crates linked into a `cargo metadata` root: its normal dependencies, without build and dev ones or this repository's own. */
export function cratesOf(metadata) {
  const packages = new Map(metadata.packages.map((item) => [item.id, item]));
  const nodes = new Map(metadata.resolve.nodes.map((node) => [node.id, node]));
  const seen = new Set(), queue = [...metadata.workspace_members], found = [];
  while (queue.length) {
    const id = queue.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const item = packages.get(id);
    if (!metadata.workspace_members.includes(id)) found.push({ kind: "cargo", name: item.name, version: item.version, license: item.license ?? null, repository: repositoryUrl(item.repository) ?? `https://crates.io/crates/${item.name}`, dir: dirname(item.manifest_path) });
    for (const dep of nodes.get(id).deps) if (dep.dep_kinds.some((kind) => kind.kind === null)) queue.push(dep.pkg);
  }
  return found;
}

const RUST_ARCH = { arm64: "aarch64", x64: "x86_64" };
const RUST_OS = { darwin: "apple-darwin", linux: "unknown-linux-gnu", win32: "pc-windows-msvc" };
export function rustTarget(platform = process.platform, arch = process.arch) {
  if (!RUST_ARCH[arch] || !RUST_OS[platform]) throw new Error(`no Rust target for ${platform}-${arch}`);
  return `${RUST_ARCH[arch]}-${RUST_OS[platform]}`;
}

function cargoPackages(repo, target, features) {
  return CARGO_ROOTS.flatMap((manifest) => {
    const extra = features.length && manifest === CARGO_ROOTS[0] ? ["--features", features.join(",")] : [];
    return cratesOf(JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--filter-platform", target, "--manifest-path", join(repo, manifest), ...extra], { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] })));
  });
}

/** Gives each package its texts: its own, else a sibling's from the same repository under the same license, else a committed one. */
export function withTexts(packages, supplements = SUPPLEMENTS) {
  const unique = [...new Map(packages.map((item) => [`${item.kind} ${item.name} ${item.version}`, item])).values()].sort(byName);
  const own = unique.map((item) => ({ ...item, texts: item.texts ?? licenseTexts(item.dir) }));
  const problems = [];
  const rows = own.map((item) => {
    if (!item.license) problems.push(`${item.name} ${item.version} names no license`);
    if (item.texts.length || !item.license) return item;
    const ids = licenseIds(item.license);
    const sibling = own.find((other) => other.texts.length && other.license && other.repository === item.repository && licenseIds(other.license).join() === ids.join());
    if (sibling) return { ...item, texts: sibling.texts };
    const kept = supplements.find((entry) => entry.repository === item.repository && ids.includes(entry.license));
    if (kept) return { ...item, texts: [readFileSync(join(textsDir, kept.file), "utf8").trim()] };
    problems.push(`${item.name} ${item.version} (${item.license}, ${item.repository}) ships no license text`);
    return item;
  });
  if (problems.length) throw new Error(`third-party licenses are incomplete; see apps/desktop/build-resources/licenses/README.md:\n${problems.join("\n")}`);
  return rows;
}

const KINDS = [["other", "Runtimes"], ["npm", "npm packages"], ["cargo", "Rust crates"]];

/** The file: one line per package, then each distinct license text once. */
export function renderLicenses(rows) {
  const texts = new Map();
  const numbered = rows.map((row) => ({ ...row, refs: row.texts.map((text) => {
    const key = text.replace(/\s+/g, " ");
    if (!texts.has(key)) texts.set(key, { number: texts.size + 1, text });
    return texts.get(key).number;
  }) }));
  const lines = ["THIRD-PARTY LICENSES", "", "Kairos includes the software listed here. Each line gives the package, its version, its license,", "where its source is, and the numbers of its license texts below.", ""];
  for (const [kind, title] of KINDS) {
    const group = numbered.filter((row) => row.kind === kind);
    if (!group.length) continue;
    lines.push(`${title} (${group.length})`, "");
    for (const row of group) lines.push(`${kind}: ${row.name} ${row.version} | ${row.license} | ${row.repository} | ${[...new Set(row.refs)].map((n) => `[${n}]`).join(" ")}`);
    lines.push("");
  }
  for (const { number, text } of texts.values()) lines.push("=".repeat(80), `[${number}]`, "", text, "");
  return `${lines.join("\n")}\n`;
}

/** The packages a license file lists, as "npm: react 19.3.1". */
export const listedPackages = (text) => new Set([...text.matchAll(/^((?:other|npm|cargo): \S.* \S+) \| [^|\n]+ \| [^|\n]+ \| \[\d+\]/gm)].map((match) => match[1]));

export function writeThirdPartyLicenses({ repo = repoRoot, out = LICENSES_BUILD_PATH, nodeLicense, nodeVersion = NODE_VERSION, platform = process.platform, arch = process.arch, features = [] }) {
  const other = [
    { kind: "other", name: "Node.js", version: nodeVersion, license: "MIT", repository: "https://github.com/nodejs/node", texts: [readFileSync(nodeLicense, "utf8").trim()] },
    { kind: "other", name: "Rust standard library", version: execFileSync("rustc", ["--version"], { cwd: repo, encoding: "utf8" }).split(" ")[1], license: "MIT OR Apache-2.0", repository: "https://github.com/rust-lang/rust", texts: [readFileSync(join(textsDir, "rust-MIT.txt"), "utf8").trim()] },
  ];
  const rows = withTexts([...other, ...npmPackages(repo), ...cargoPackages(repo, rustTarget(platform, arch), features)]);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, renderLicenses(rows));
  return rows.map((row) => `${row.kind}: ${row.name} ${row.version}`);
}

/**
 * Checks a finished bundle's `resources` folder: the file is there, it lists every package in
 * `expected` (what the build resolved), and every npm package really in the service payload.
 */
export function verifyBundledLicenses(resources, expected = []) {
  const file = join(resources, LICENSES_FILE);
  if (!existsSync(file)) return { packages: 0, problems: [`${LICENSES_FILE} is missing from the bundle`] };
  const listed = listedPackages(readFileSync(file, "utf8"));
  const modules = join(resources, "daemon", "node_modules");
  const present = existsSync(modules)
    ? readdirSync(modules).flatMap((name) => (name.startsWith("@") ? readdirSync(join(modules, name)).map((part) => `${name}/${part}`) : [name]))
      .filter((name) => !name.startsWith("@kairos/") && existsSync(join(modules, name, "package.json")))
      .map((name) => `npm: ${name} ${json(join(modules, name, "package.json")).version}`)
    : [];
  const problems = [...new Set([...expected, ...present])].filter((item) => !listed.has(item)).map((item) => `${item} is not in ${LICENSES_FILE}`);
  if (!listed.size) problems.push(`${LICENSES_FILE} lists no package`);
  return { packages: listed.size, problems };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
  if (!value("--node-license")) throw new Error("usage: third-party-licenses.mjs --node-license <file> [--out <file>] [--features <list>]");
  const out = resolve(value("--out") ?? LICENSES_BUILD_PATH);
  const packages = writeThirdPartyLicenses({ out, nodeLicense: value("--node-license"), features: value("--features")?.split(",") ?? [] });
  console.error(`${out}: ${packages.length} packages`);
}
