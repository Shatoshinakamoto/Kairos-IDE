#!/usr/bin/env node
// Installs the built iOS app on the paired iPhone and relaunches it (KAI-114).
// The phone app bundles its UI (dist/mobile-web) at build time, so a phone only
// shows a change after `ios:build` and this install. Run the build as a heavy
// job first; this script only installs, so it never takes the heavy lock:
//
//   pnpm run heavy -- --label "ios build" -- pnpm --filter @kairos/desktop run ios:build
//   pnpm --filter @kairos/desktop run ios:install
//
// Options: --device <udid> picks a phone when several are paired; --allow-stale
// installs an ipa older than HEAD's commit (by default that stops, because it
// is the usual reason a phone "does not show the fix"). The phone must be
// unlocked; the first install on a free team needs Settings > General > VPN &
// Device Management > trust the developer.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";
import { keepForRenewal } from "./ios-renew.mjs";

const BUNDLE_ID = IDENTITY.identifier;
const desktop = fileURLToPath(new URL("..", import.meta.url));
const ipa = join(desktop, "src-tauri/gen/apple/build/arm64/Kairos.ipa");
const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

const fail = (message) => { console.error(`ios-install: ${message}`); process.exit(1); };
const run = (cmd, argv) => execFileSync(cmd, argv, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

/** Paired physical iPhones, as devicectl lists them. */
export function pairedPhones(listing) {
  return (listing?.result?.devices ?? [])
    .filter((d) => d.hardwareProperties?.reality === "physical" && d.hardwareProperties?.platform === "iOS" && d.connectionProperties?.pairingState === "paired")
    .map((d) => ({ udid: d.hardwareProperties.udid, name: d.deviceProperties?.name ?? d.hardwareProperties.udid }));
}

function main() {
  if (!existsSync(ipa)) fail(`no build at ${ipa}; run ios:build first (see the top of this script)`);
  const built = statSync(ipa).mtimeMs;
  const committed = Number(run("git", ["-C", desktop, "log", "-1", "--format=%ct"]).trim()) * 1000;
  if (built < committed && !args.includes("--allow-stale")) {
    fail(`the ipa (${new Date(built).toISOString()}) is older than HEAD's commit (${new Date(committed).toISOString()}); rebuild with ios:build, or pass --allow-stale`);
  }

  const work = mkdtempSync(join(tmpdir(), "kairos-ios-install-"));
  try {
    const listing = join(work, "devices.json");
    run("xcrun", ["devicectl", "list", "devices", "--json-output", listing]);
    const phones = pairedPhones(JSON.parse(readFileSync(listing, "utf8")));
    const wanted = option("--device");
    const phone = wanted !== undefined ? phones.find((p) => p.udid === wanted) : phones.length === 1 ? phones[0] : undefined;
    if (phone === undefined) {
      fail(phones.length === 0 ? "no paired iPhone; connect it by cable once and trust this Mac"
        : `pick one with --device: ${phones.map((p) => `${p.udid} (${p.name})`).join(", ")}`);
    }

    run("unzip", ["-q", ipa, "-d", work]);
    const app = join(work, "Payload", readdirSync(join(work, "Payload")).find((f) => f.endsWith(".app")) ?? fail("the ipa has no .app"));
    console.log(`ios-install: installing ${ipa} (built ${new Date(built).toISOString()}) on ${phone.name}`);
    execFileSync("xcrun", ["devicectl", "device", "install", "app", "--device", phone.udid, app], { stdio: "inherit" });
    keepForRenewal(app); // ios-renew.mjs re-signs this copy before the 7-day profile ends
    execFileSync("xcrun", ["devicectl", "device", "process", "launch", "--device", phone.udid, "--terminate-existing", BUNDLE_ID], { stdio: "inherit" });
    console.log("ios-install: installed and relaunched");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
