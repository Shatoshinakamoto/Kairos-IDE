// The programs that build the Windows installer: NSIS and Tauri's plug-in for it (KWB-11).
// package-windows.mjs calls this before and after `tauri build`.
//
// Tauri downloads both itself when they are missing, and checks them with SHA-1 only. Parts of both end up
// inside the installer. So the exact files are put where Tauri looks first (<target>/.tauri/NSIS, because
// the build sets bundle.useLocalToolsDir), each checked against the SHA-256 below, and Tauri has nothing left
// to download. After the build the folder is compared with the archive again.
//
// Inputs: two files from GitHub releases, or this build's cache folder. Outputs: files below <target>/.tauri.
// Trust boundary: the network and the cache folder.
// SECURITY: nothing is unpacked or used before its SHA-256 fits (CWE-494, CWE-328, NIST SR-4, SI-7), also when
//   it comes from the cache. A file that is not in the archive stops the build.
// Dependencies: Node's own modules, unzip.mjs, package-shared.mjs.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { removeFolder, renameWithPatience } from "./package-shared.mjs";
import { readZip } from "./unzip.mjs";

/** What Tauri's bundler 2.10.6 (@tauri-apps/cli 2.12.6) uses. When Tauri is updated, look up its versions again. */
export const WINDOWS_TOOLS = Object.freeze({
  nsis: {
    file: "nsis-3.13.zip",
    url: "https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.13/nsis-3.13.zip",
    sha256: "ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8",
    /** The one folder in the archive. Tauri wants it to be called NSIS. */
    top: "nsis-3.13/",
  },
  plugin: {
    file: "nsis_tauri_utils-0.5.3.dll",
    url: "https://github.com/tauri-apps/nsis-tauri-utils/releases/download/nsis_tauri_utils-v0.5.3/nsis_tauri_utils.dll",
    sha256: "5ba143b5db4a87d32d6e7802e033330aae56cbceabe0d1e3ba41948385ad4709",
    path: "Plugins/x86-unicode/additional/nsis_tauri_utils.dll",
  },
});

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The folder that Tauri looks in, for a Cargo target folder. */
export const toolsFolder = (targetDir) => join(targetDir, ".tauri");

/** One pinned file, from the cache or the network. Throws when it is not the pinned one. */
async function pinned({ file, url, sha256: expected }, { cache, get }) {
  const cached = join(cache, file);
  // SECURITY: the cache is checked like a download, because other programs of this user can write there.
  if (existsSync(cached)) {
    const bytes = readFileSync(cached);
    if (sha256(bytes) === expected) return bytes;
  }
  const response = await get(url);
  if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== expected) throw new Error(`${file} has sha256 ${sha256(bytes)}, expected ${expected}`);
  mkdirSync(cache, { recursive: true });
  const partial = `${cached}.partial-${process.pid}`;
  writeFileSync(partial, bytes);
  renameWithPatience(partial, cached);
  return bytes;
}

/**
 * Every file the tools folder may hold, with its content. On Linux only the plug-in: there Tauri starts the
 * system's makensis (package-windows.mjs --cross).
 */
async function expectedFiles({ cache, platform, tools, get }) {
  const files = new Map();
  if (platform === "win32") {
    const { top } = tools.nsis;
    for (const entry of readZip(await pinned(tools.nsis, { cache, get }))) {
      if (!entry.name.startsWith(top)) throw new Error(`${tools.nsis.file} holds ${entry.name}, which is outside ${top}`);
      if (!entry.folder) files.set(`NSIS/${entry.name.slice(top.length)}`, entry.read());
    }
  }
  files.set(`NSIS/${tools.plugin.path}`, await pinned(tools.plugin, { cache, get }));
  return files;
}

/**
 * Puts the pinned tools into an empty tools folder.
 * @param {{ targetDir: string, cache: string, platform?: string, tools?: typeof WINDOWS_TOOLS, get?: typeof fetch }} options
 *   tools and get are for tests
 * @returns {Promise<number>} the number of files
 */
export async function placeWindowsTools({ targetDir, cache, platform = process.platform, tools = WINDOWS_TOOLS, get = fetch }) {
  const files = await expectedFiles({ cache, platform, tools, get });
  const folder = toolsFolder(targetDir);
  removeFolder(folder);
  for (const [name, bytes] of files) {
    const path = join(folder, ...name.split("/"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  return files.size;
}

/**
 * Fails when the tools folder is not exactly what placeWindowsTools put there, as when a newer Tauri fetches
 * something that is not pinned here.
 */
export async function assertOnlyPinnedTools({ targetDir, cache, platform = process.platform, tools = WINDOWS_TOOLS, get = fetch }) {
  const files = await expectedFiles({ cache, platform, tools, get });
  const folder = toolsFolder(targetDir);
  const walk = (dir, base = "") => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name), `${base}${e.name}/`) : [`${base}${e.name}`]));
  const found = walk(folder);
  const problems = [
    ...found.filter((name) => !files.has(name)).map((name) => `${name} is not pinned`),
    ...[...files].filter(([name]) => !found.includes(name)).map(([name]) => `${name} is missing`),
    ...[...files].filter(([name, bytes]) => found.includes(name) && sha256(readFileSync(join(folder, ...name.split("/")))) !== sha256(bytes)).map(([name]) => `${name} was changed`),
  ];
  if (problems.length) throw new Error(`the installer's tools are not the pinned ones (windows-tools.mjs): ${problems.slice(0, 10).join("; ")}`);
  return files.size;
}
