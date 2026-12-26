// M13-C11 / KAI-008 SC5: installer size with the real payload, and where the
// bytes go. Reads a built Kairos.app plus its DMG and its update archive (the
// Tauri updater's .app.tar.gz); writes JSON.
//
// Installed bytes are exact. Compressed shares are estimates: each component
// is deflated alone at level 9, so the shares show which parts dominate, not
// byte-exact DMG or archive contributions.
//
// Usage: node conformance/packaging/size-breakdown.mjs --app <Kairos.app> --dmg <file> --updater <.app.tar.gz>
//        [--rust-host <kairos-pty binary>] [--out <json>]
import { lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";

export const LIMIT_BYTES = 314_572_800; // 300 MiB, master plan §5.2 [MP]

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) return [];
    return entry.isDirectory() ? files(full) : [full];
  });
}

// First matching rule wins. Paths are relative to Kairos.app/Contents.
export const COMPONENTS = [
  ["Main executable (Tauri: Rust core with the front end compiled in)", (p) => p.startsWith("MacOS/")],
  ["Daemon runtime: standalone Node 24.24.0", (p) => p.startsWith("Resources/daemon/node/")],
  ["PTY host: Rust kairos-pty", (p) => p.startsWith("Resources/daemon/kairos-pty/")],
  ["Addon: better-sqlite3 (SQLite 3.53.4)", (p) => p.startsWith("Resources/daemon/node_modules/better-sqlite3/") || p.startsWith("Resources/daemon/native/better-sqlite3/")],
  ["Real runtime: kairosd, kairos-term, CLI, workspace packages", (p) => p.startsWith("Resources/daemon/node_modules/@kairos/")],
  ["Runtime dependencies and migrations", (p) => p.startsWith("Resources/daemon/node_modules/")],
  ["PTY host: node-pty addon, spawn-helper, JS", (p) => p.startsWith("Resources/daemon/native/node-pty/")],
  ["Daemon entries, kairos-services, manifest", (p) => p.startsWith("Resources/daemon/")],
  ["Icons and other resources", (p) => p.startsWith("Resources/")],
  ["Bundle metadata", () => true],
];

export function breakdown(app) {
  const contents = join(app, "Contents");
  const totals = new Map(COMPONENTS.map(([name]) => [name, { name, files: 0, bytes: 0, deflatedBytes: 0 }]));
  for (const file of files(contents)) {
    const rel = relative(contents, file).split(sep).join("/");
    const [name] = COMPONENTS.find(([, match]) => match(rel));
    const entry = totals.get(name);
    const size = lstatSync(file).size;
    entry.files += 1;
    entry.bytes += size;
    entry.deflatedBytes += size === 0 ? 0 : deflateRawSync(readFileSync(file), { level: 9 }).length;
  }
  return [...totals.values()].filter((entry) => entry.files > 0);
}

function parseArgs(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  return { app: value("--app"), dmg: value("--dmg"), updater: value("--updater"), rustHost: value("--rust-host"), out: value("--out") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.app || !args.dmg || !args.updater) {
    console.error("usage: size-breakdown.mjs --app <Kairos.app> --dmg <file> --updater <.app.tar.gz> [--rust-host <bin>] [--out <json>]");
    process.exit(2);
  }
  const components = breakdown(args.app);
  const installed = components.reduce((sum, c) => sum + c.bytes, 0);
  const deflated = components.reduce((sum, c) => sum + c.deflatedBytes, 0);
  const artifacts = Object.fromEntries(
    [
      ["dmg", args.dmg],
      ["updaterArchive", args.updater],
    ].map(([kind, file]) => {
      const bytes = statSync(file).size;
      return [kind, { file, bytes, mib: +(bytes / 1048576).toFixed(2), limitBytes: LIMIT_BYTES, underLimit: bytes < LIMIT_BYTES, headroomBytes: LIMIT_BYTES - bytes }];
    }),
  );
  const result = {
    measuredAt: new Date().toISOString(),
    artifacts,
    installedBytes: installed,
    components: components.map((c) => ({ ...c, installedShare: +(c.bytes / installed).toFixed(4), estimatedCompressedShare: +(c.deflatedBytes / deflated).toFixed(4) })),
  };
  if (args.rustHost) {
    // R1: a Rust host replaces the node-pty addon, spawn-helper, and host JS;
    // kairosd still needs the standalone Node (D2), so that row stays.
    const nodePty = components.find((c) => c.name.startsWith("PTY host"));
    const rust = statSync(args.rustHost).size;
    const rustDeflated = deflateRawSync(readFileSync(args.rustHost), { level: 9 }).length;
    result.rustHostCandidate = { binary: args.rustHost, bytes: rust, deflatedBytes: rustDeflated, replaces: nodePty?.name, installedDeltaBytes: rust - (nodePty?.bytes ?? 0), estimatedCompressedDeltaBytes: rustDeflated - (nodePty?.deflatedBytes ?? 0) };
  }
  const text = `${JSON.stringify(result, null, 2)}\n`;
  if (args.out) writeFileSync(args.out, text);
  process.stdout.write(text);
  process.exit(Object.values(artifacts).every((a) => a.underLimit) ? 0 : 1);
}
