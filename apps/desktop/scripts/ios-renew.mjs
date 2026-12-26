#!/usr/bin/env node
// Keeps the iPhone app openable on a free Apple team (KAI-226). Apple signs a
// free team's app for 7 days; after that iOS says it is "no longer available".
// Renewing needs no rebuild: ask Xcode for a fresh profile, sign the last
// installed app with it, and install it over itself (the app's data stays).
//
//   node scripts/ios-renew.mjs                 renew and install when the profile runs low
//   node scripts/ios-renew.mjs --force         renew and install now
//   node scripts/ios-renew.mjs --profile-only  only register the phone and fetch a fresh profile
//                                              (ios:build runs this first)
//   node scripts/ios-renew.mjs --install-agent run it every 6 hours through launchd
//
// `tauri ios build` targets "any iOS device", so it can neither register the
// phone ("Your team has no devices") nor refresh a profile with hours left. A
// build aimed at the phone does both, so this script builds a tiny project with
// the app's bundle ID. ios-install.mjs keeps a copy of each app it installs in
// `home` below. The launchd agent runs a copy of this file from there, because
// launchd jobs cannot rely on reading ~/Documents; keep this file self-contained.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";

const BUNDLE_ID = IDENTITY.identifier;
const LABEL = `${BUNDLE_ID}.ios-renew`;
const DAY = 86_400_000;
const home = join(homedir(), `Library/Application Support/${IDENTITY.supportFolder}/ios-renew`);
const kept = join(home, "Kairos.app");
const profiles = join(homedir(), "Library/Developer/Xcode/UserData/Provisioning Profiles");

const run = (cmd, argv, options = {}) =>
  execFileSync(cmd, argv, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 300_000, maxBuffer: 64 << 20, ...options });

/** Renew at night with up to 5 days left, so installing never interrupts use; by day only when 2 days or less are left. */
export function shouldRenew(expiresAt, now) {
  const left = expiresAt - now.getTime();
  const night = now.getHours() >= 1 && now.getHours() < 7;
  return left <= (night ? 5 : 2) * DAY;
}

/** The smallest Xcode project that makes Xcode sign `bundleId`. */
export function signingProject(bundleId) {
  return `// !$*UTF8*$!
{
  archiveVersion = 1; classes = {}; objectVersion = 77;
  objects = {
    A1 = {isa = PBXProject; buildConfigurationList = A8; compatibilityVersion = "Xcode 16.0"; mainGroup = A2; productRefGroup = A2; projectDirPath = ""; projectRoot = ""; targets = (A3); attributes = {}; };
    A2 = {isa = PBXGroup; children = (A4, A5); sourceTree = "<group>"; };
    A3 = {isa = PBXNativeTarget; name = Sign; productName = Sign; productReference = A5; productType = "com.apple.product-type.application"; buildConfigurationList = A9; buildPhases = (A6); buildRules = (); dependencies = (); };
    A4 = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = main.swift; sourceTree = "<group>"; };
    A5 = {isa = PBXFileReference; explicitFileType = wrapper.application; path = Sign.app; sourceTree = BUILT_PRODUCTS_DIR; };
    A6 = {isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = (A7); runOnlyForDeploymentPostprocessing = 0; };
    A7 = {isa = PBXBuildFile; fileRef = A4; };
    A8 = {isa = XCConfigurationList; buildConfigurations = (B1); defaultConfigurationName = Debug; };
    A9 = {isa = XCConfigurationList; buildConfigurations = (B2); defaultConfigurationName = Debug; };
    B1 = {isa = XCBuildConfiguration; name = Debug; buildSettings = {SDKROOT = iphoneos; }; };
    B2 = {isa = XCBuildConfiguration; name = Debug; buildSettings = {PRODUCT_NAME = Sign; PRODUCT_BUNDLE_IDENTIFIER = "${bundleId}"; CODE_SIGN_STYLE = Automatic; GENERATE_INFOPLIST_FILE = YES; IPHONEOS_DEPLOYMENT_TARGET = 17.0; SWIFT_VERSION = 5.0; TARGETED_DEVICE_FAMILY = 1; }; };
  };
  rootObject = A1;
}
`;
}

/** Why a signing build failed, in words the user can act on. */
export function explain(output) {
  if (/No Accounts/.test(output)) return "Xcode is signed out: sign in under Xcode > Settings > Accounts";
  if (/no devices from which/.test(output)) return "Apple has no registered phone for this team: connect the iPhone and unlock it";
  if (/Unable to find a (device|destination)|not available|is not connected/.test(output)) return "the iPhone was not reachable: unlock it on this Mac's Wi-Fi or plug it in";
  return output.split("\n").filter((l) => /error:/i.test(l)).slice(0, 3).join(" ").trim() || "the signing build failed";
}

function readProfile(path) {
  const plist = run("security", ["cms", "-D", "-i", path]);
  const pick = (key) => execFileSync("plutil", ["-extract", key, "raw", "-o", "-", "-"], { input: plist, encoding: "utf8" }).trim();
  return { expiresAt: Date.parse(pick("ExpirationDate")), appId: pick("Entitlements.application-identifier") };
}

function team() {
  if (process.env.APPLE_DEVELOPMENT_TEAM) return process.env.APPLE_DEVELOPMENT_TEAM;
  let teams = {};
  try {
    teams = JSON.parse(run("plutil", ["-extract", "IDEProvisioningTeamByIdentifier", "json", "-o", "-", join(homedir(), "Library/Preferences/com.apple.dt.Xcode.plist")]));
  } catch { /* no account recorded */ }
  const id = Object.values(teams).flat().find((t) => t.teamID)?.teamID;
  if (!id) throw new Error("Xcode is signed out: sign in under Xcode > Settings > Accounts");
  return id;
}

function phoneUdid(work) {
  const listing = join(work, "devices.json");
  run("xcrun", ["devicectl", "list", "devices", "--json-output", listing]);
  const phones = (JSON.parse(readFileSync(listing, "utf8")).result?.devices ?? []).filter((d) =>
    d.hardwareProperties?.reality === "physical" && d.hardwareProperties?.platform === "iOS" && d.connectionProperties?.pairingState === "paired");
  const at = process.argv.indexOf("--device");
  const wanted = at >= 0 ? process.argv[at + 1] : undefined;
  const found = wanted ? phones.filter((d) => d.hardwareProperties.udid === wanted) : phones;
  if (found.length !== 1) throw new Error(found.length === 0 ? "no paired iPhone" : "several paired iPhones: pass --device <udid>");
  return found[0].hardwareProperties.udid;
}

/** Registers the phone, makes Xcode fetch a new profile, and answers the signed project's app. */
function freshlySigned(work, udid) {
  const dir = join(work, "sign");
  mkdirSync(join(dir, "Sign.xcodeproj"), { recursive: true });
  writeFileSync(join(dir, "Sign.xcodeproj/project.pbxproj"), signingProject(BUNDLE_ID));
  writeFileSync(join(dir, "main.swift"), "import UIKit\nUIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, nil)\n");
  // Xcode reuses a local profile until it expires, so set ours aside; put it back if no new one arrives.
  const aside = [];
  for (const name of existsSync(profiles) ? readdirSync(profiles).filter((f) => f.endsWith(".mobileprovision")) : []) {
    const from = join(profiles, name);
    if (!readProfile(from).appId.endsWith(`.${BUNDLE_ID}`)) continue;
    const to = join(work, name);
    copyFileSync(from, to);
    rmSync(from);
    aside.push([to, from]);
  }
  try {
    run("xcodebuild", ["-project", join(dir, "Sign.xcodeproj"), "-scheme", "Sign", "-destination", `id=${udid}`, "-derivedDataPath", join(dir, "dd"),
      "-allowProvisioningUpdates", "-allowProvisioningDeviceRegistration", `DEVELOPMENT_TEAM=${team()}`, "build"]);
  } catch (error) {
    for (const [from, to] of aside) if (!existsSync(to)) copyFileSync(from, to);
    throw error.stdout === undefined ? error : new Error(explain(`${error.stdout}\n${error.stderr}`));
  }
  return join(dir, "dd/Build/Products/Debug-iphoneos/Sign.app");
}

/** Signs `app` in place with the identity, entitlements and profile of `signed`. */
function resign(app, signed, work) {
  const certs = join(work, "cert");
  run("codesign", ["-d", `--extract-certificates=${certs}`, signed]);
  const identity = createHash("sha1").update(readFileSync(`${certs}0`)).digest("hex").toUpperCase();
  const entitlements = join(work, "entitlements.plist");
  writeFileSync(entitlements, run("codesign", ["-d", "--entitlements", "-", "--xml", signed]));
  copyFileSync(join(signed, "embedded.mobileprovision"), join(app, "embedded.mobileprovision"));
  for (const f of readdirSync(app).filter((n) => n.endsWith(".dylib"))) run("codesign", ["-f", "-s", identity, join(app, f)]);
  run("codesign", ["-f", "-s", identity, "--entitlements", entitlements, "--generate-entitlement-der", app]);
  run("codesign", ["--verify", "--deep", "--strict", app]);
}

/** Keeps `app` as the copy the next renewal signs. */
export function keepForRenewal(app) {
  mkdirSync(home, { recursive: true });
  const next = `${kept}.new`;
  rmSync(next, { recursive: true, force: true });
  run("ditto", [app, next]);
  rmSync(kept, { recursive: true, force: true });
  renameSync(next, kept);
}

function notifyOnce(message) {
  const stamp = join(home, "last-notice");
  if (existsSync(stamp) && Date.now() - statSync(stamp).mtimeMs < 20 * 3_600_000) return;
  const title = "The Kairos iPhone app will stop opening soon";
  try {
    run(join(homedir(), ".local/bin/kairos"), ["notify", "--task", "KAI-226", "--title", title, "--body", message], { timeout: 60_000 });
  } catch {
    run("osascript", ["-e", "on run a", "-e", "display notification (item 2 of a) with title (item 1 of a)", "-e", "end run", title, message], { timeout: 60_000 });
  }
  writeFileSync(stamp, "");
}

function installAgent() {
  mkdirSync(home, { recursive: true });
  const script = join(home, "ios-renew.mjs");
  copyFileSync(fileURLToPath(import.meta.url), script);
  const plist = join(homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
  const node = existsSync("/opt/homebrew/bin/node") ? "/opt/homebrew/bin/node" : process.execPath;
  const log = join(home, "renew.log");
  const config = {
    Label: LABEL, ProgramArguments: [node, script], StandardOutPath: log, StandardErrorPath: log, ProcessType: "Background",
    StartCalendarInterval: [4, 10, 16, 22].map((Hour) => ({ Hour, Minute: 30 })),
  };
  execFileSync("plutil", ["-convert", "xml1", "-o", plist, "-"], { input: JSON.stringify(config) });
  const domain = `gui/${process.getuid()}`;
  try { run("launchctl", ["bootout", `${domain}/${LABEL}`]); } catch { /* not loaded yet */ }
  run("launchctl", ["bootstrap", domain, plist]);
  console.log(`ios-renew: ${LABEL} runs at 04:30, 10:30, 16:30 and 22:30; log ${log}`);
}

function main() {
  const has = (flag) => process.argv.includes(flag);
  if (has("--install-agent")) return installAgent();
  const say = (text) => console.log(`${new Date().toISOString()} ios-renew: ${text}`);
  const work = mkdtempSync(join(tmpdir(), "kairos-ios-renew-"));
  let expiresAt;
  try {
    if (has("--profile-only")) {
      const signed = freshlySigned(work, phoneUdid(work));
      say(`fresh profile until ${new Date(readProfile(join(signed, "embedded.mobileprovision")).expiresAt).toISOString()}`);
      return;
    }
    if (!existsSync(kept)) throw new Error(`no app at ${kept}; run ios:build and ios:install once`);
    expiresAt = readProfile(join(kept, "embedded.mobileprovision")).expiresAt;
    if (!has("--force") && !shouldRenew(expiresAt, new Date())) return say(`nothing to do; signed until ${new Date(expiresAt).toISOString()}`);
    const udid = phoneUdid(work);
    const signed = freshlySigned(work, udid);
    const app = join(work, "Kairos.app");
    run("ditto", [kept, app]);
    resign(app, signed, work);
    run("xcrun", ["devicectl", "device", "install", "app", "--device", udid, app]);
    keepForRenewal(app);
    say(`renewed; signed until ${new Date(readProfile(join(app, "embedded.mobileprovision")).expiresAt).toISOString()}`);
  } catch (error) {
    const reason = `${error.message}${error.stderr ? `\n${error.stderr}` : ""}`.trim();
    say(`failed: ${reason}`);
    process.exitCode = 1;
    if (expiresAt !== undefined && expiresAt - Date.now() <= 2 * DAY) {
      notifyOnce(`Its signature ends ${new Date(expiresAt).toLocaleString()} and the automatic renewal failed: ${reason.slice(0, 300)}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
