#!/usr/bin/env node
// Copies the fork's name (scripts/fork-identity.mjs) into the files that cannot import it, and checks
// that every copy still agrees (KWB-02).
//
// Usage: node scripts/sync-identity.mjs --write | --check
//   --write   rewrites the copies
//   --check   changes nothing, and names each copy that differs
// Exit: 0 all copies agree (or were written), 1 a copy differs, 2 wrong usage.
//
// Inputs: scripts/fork-identity.mjs and the target files of this repository. Outputs: those files, and
// one line per difference. Trust boundary: none; it reads and writes only this checkout.
// SECURITY: a value that could break out of a quoted string in Rust, TypeScript, JSON, PowerShell, a
// task name or a pipe name is refused before anything is written (CWE-94, CWE-116; NIST SI-10).
// Dependencies: node: modules only.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDENTITY, SERVICE_LABELS, SYSTEMD_UNITS } from "./fork-identity.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The allowed form of each value. Letters, digits and a few harmless signs only: these names end up in paths, tasks, pipes and generated code. */
const FORMS = {
  product: /^[A-Za-z0-9][A-Za-z0-9 ]{0,38}[A-Za-z0-9]$/,
  binary: /^[A-Za-z][A-Za-z0-9]{0,30}$/,
  // A Tauri identifier, a launchd label and a systemd unit prefix at once. Lower case, so two spellings can never be two programs on Linux and one on Windows.
  identifier: /^[a-z0-9]+(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)+$/,
  supportFolder: /^[A-Za-z][A-Za-z0-9-]{0,30}$/,
  unixFolder: /^[a-z][a-z0-9-]{0,30}$/,
  pipePrefix: /^[a-z][a-z0-9-]{0,30}$/,
  publisher: /^[A-Za-z0-9][A-Za-z0-9 .()-]{0,60}$/,
  copyright: /^[A-Za-z0-9©][A-Za-z0-9© .,()-]{0,200}$/,
  repository: /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/,
  upstream: /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/,
  upstreamCommit: /^[0-9a-f]{40}$/,
  tagPrefix: /^[a-z][a-z-]*-v$/,
};

/**
 * Checks the values themselves.
 * @param {Record<string, string>} identity the values, normally IDENTITY
 * @returns {string[]} one message per problem; empty when all are fine
 */
export function problems(identity = IDENTITY) {
  const found = [];
  for (const [name, form] of Object.entries(FORMS)) {
    if (typeof identity[name] !== "string" || !form.test(identity[name])) found.push(`fork-identity: ${name} is not in the allowed form: ${JSON.stringify(identity[name])}`);
  }
  for (const name of Object.keys(identity)) if (!Object.hasOwn(FORMS, name)) found.push(`fork-identity: ${name} has no rule in sync-identity.mjs`);
  if (found.length) return found;
  // The point of the file: nothing may still be the original's (CWE-668).
  const lower = (text) => text.toLowerCase();
  if (identity.identifier.includes("haelyra")) found.push("fork-identity: identifier belongs to the original author");
  for (const [name, original] of [["product", "kairos"], ["binary", "kairos"], ["supportFolder", "kairos"], ["unixFolder", "kairos"], ["pipePrefix", "kairos"]]) {
    if (lower(identity[name]) === original) found.push(`fork-identity: ${name} is the original's`);
  }
  // Windows folder names ignore case. The build files next to the support folder must not land inside it.
  if (lower(identity.supportFolder) === lower(identity.unixFolder)) found.push("fork-identity: supportFolder and unixFolder are one folder on Windows");
  return found;
}

const HEADER = "Written by scripts/sync-identity.mjs from scripts/fork-identity.mjs. Do not edit by hand.";
const constant = (name) => name.replaceAll(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase();
/** What the programs need. The rest (the tag prefix) is for scripts only. */
const RUNTIME = ["product", "identifier", "supportFolder", "unixFolder", "pipePrefix", "repository", "upstream", "upstreamCommit"];
const NOTES = {
  product: "The name people see.",
  identifier: "The app identifier, and the prefix of both services' names.",
  supportFolder: "The per-user data folder on Windows and macOS.",
  unixFolder: "The data, socket and cache folder on Linux.",
  pipePrefix: "The start of both Windows pipe names.",
  repository: "Where the source of this program is.",
  upstream: "The original program. For credit only.",
  upstreamCommit: "The last commit of the original that this program contains.",
};

function typescript() {
  return `// ${HEADER}
// The fork's name for the TypeScript parts: kairosd, the command line and the pages. Constants only.
${RUNTIME.map((name) => `/** ${NOTES[name]} */\nexport const ${constant(name)} = ${JSON.stringify(IDENTITY[name])};`).join("\n")}
`;
}

function rust() {
  // The desktop app uses fewer of them; an unused constant would be a warning, and warnings fail the lint.
  const used = ["product", "supportFolder", "unixFolder", "pipePrefix", "repository", "upstream"];
  return `// ${HEADER}
// The fork's name for the desktop app. Constants only.
${used.map((name) => `/// ${NOTES[name]}\npub const ${constant(name)}: &str = ${JSON.stringify(IDENTITY[name])};`).join("\n")}
/// The launchd label and the Windows task name of the coordinator (kairosd).
pub const COORDINATOR_LABEL: &str = ${JSON.stringify(SERVICE_LABELS.coordinator)};
/// The coordinator's systemd user unit.
pub const COORDINATOR_UNIT: &str = ${JSON.stringify(`${SYSTEMD_UNITS.coordinator}.service`)};
`;
}

/** Replaces the one place that `pattern` finds; a file that changed its shape is an error, never a silent skip. */
function once(text, pattern, value, where) {
  const matches = text.match(new RegExp(pattern.source, `${pattern.flags}g`));
  if (matches?.length !== 1) throw new Error(`${where}: expected one place for ${pattern}, found ${matches?.length ?? 0}`);
  return text.replace(pattern, (_all, before, after) => `${before}${value}${after}`);
}
/** Replaces the identifier in every place that `pattern` finds, and insists on their number. */
function every(text, pattern, count, where, form = (id) => id) {
  const found = text.match(pattern)?.length ?? 0;
  if (found !== count) throw new Error(`${where}: expected ${count} places for ${pattern}, found ${found}`);
  return text.replace(pattern, (_all, before) => `${before}${form(IDENTITY.identifier)}`);
}
const jsonField = (name) => new RegExp(`(^\\s*"${name}": ")[^"]*(")`, "m");

/** Every copy: its path, and its text as it should be, given the text it has now. */
export const TARGETS = [
  { path: "packages/domain/src/fork-identity.ts", render: typescript },
  { path: "apps/desktop/src-tauri/src/identity.rs", render: rust },
  {
    path: "apps/desktop/src-tauri/tauri.conf.json",
    render(text) {
      let next = text;
      for (const [field, value] of [["productName", IDENTITY.product], ["mainBinaryName", IDENTITY.binary], ["identifier", IDENTITY.identifier], ["title", IDENTITY.product], ["copyright", IDENTITY.copyright], ["publisher", IDENTITY.publisher], ["homepage", IDENTITY.repository]]) {
        next = once(next, jsonField(field), value, `tauri.conf.json ${field}`);
      }
      return next;
    },
  },
  { path: "apps/desktop/src-tauri/gen/apple/project.yml", render: (text) => every(text, /((?:bundleIdPrefix|PRODUCT_BUNDLE_IDENTIFIER): )[a-z0-9.-]+/g, 2, "project.yml") },
  { path: "apps/desktop/src-tauri/gen/apple/kairos-desktop.xcodeproj/project.pbxproj", render: (text) => every(text, /(PRODUCT_BUNDLE_IDENTIFIER = )"?[a-z0-9.-]+"?(?=;)/g, 2, "project.pbxproj", (id) => `"${id}"`) },
  { path: "apps/desktop/src-tauri/tauri.ios.conf.json", render: (text) => once(text, jsonField("title"), IDENTITY.product, "tauri.ios.conf.json") },
  // The stand-in services run from a folder of their own, so they cannot import the source either.
  { path: "conformance/packaging/stubs/common.mjs", render: (text) => once(text, /(^export const LABEL_PREFIX = ")[^"]*(")/m, IDENTITY.identifier, "stubs/common.mjs") },
  { path: "scripts/install.ps1", render: (text) => once(text, /(^\$ForkFolder = ')[^']*(')/m, IDENTITY.unixFolder, "install.ps1") },
  { path: "scripts/install.sh", render: (text) => once(once(text, /(^FORK_FOLDER=")[^"]*(")/m, IDENTITY.unixFolder, "install.sh"), /(^FORK_PRODUCT=")[^"]*(")/m, IDENTITY.product, "install.sh") },
];

const read = (path) => { try { return readFileSync(path, "utf8"); } catch (error) { if (error.code === "ENOENT") return ""; throw error; } };

/**
 * Compares every copy with the source, and writes the ones that differ when asked.
 * @param {{ root?: string, write?: boolean }} options
 * @returns {string[]} the paths that differed
 */
export function sync({ root = ROOT, write = false } = {}) {
  const wrong = problems();
  if (wrong.length) throw new Error(wrong.join("\n"));
  const differed = [];
  for (const { path, render } of TARGETS) {
    const file = join(root, path), now = read(file), wanted = render(now);
    if (now === wanted) continue;
    differed.push(path);
    if (write) writeFileSync(file, wanted);
  }
  return differed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !["--write", "--check"].includes(mode)) {
    console.error("usage: node scripts/sync-identity.mjs --write | --check");
    process.exit(2);
  }
  const differed = sync({ write: mode === "--write" });
  for (const path of differed) console.log(mode === "--write" ? `wrote ${path}` : `differs: ${path} (run: node scripts/sync-identity.mjs --write)`);
  process.exit(mode === "--check" && differed.length ? 1 : 0);
}
