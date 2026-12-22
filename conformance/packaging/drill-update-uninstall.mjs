// Install, update, and uninstall drill on the Tauri app with the real runtime
// (M13-C5, C6, C8, C9, C10; KAI-081, re-proof of KAI-008 SC7, SC8, SC9, R6).
//
// It never touches the user's install: the app goes into a scratch folder, the
// support folder is a scratch folder (KAIROS_SUPPORT), and both LaunchAgents
// use a throwaway label prefix (KAIROS_SERVICE_LABEL_PREFIX), which
// kairos-services requires for any non-default support folder. The user's real
// units are read (never written) before and after, and the record proves they
// did not change. With --cleanup (the default) the drill removes its scratch
// folder, its two throwaway units, and any process running from its folder.
//
// Builds: v1 and v2 from package-mac.mjs --drill --features probe (the probe
// reports staging, daemon, and the C10 baseline; --drill adds the updater
// archive signed with the Keychain drill key).
//
//  1. Install v1 from its DMG into the scratch Applications folder; the bundled
//     payload equals its manifest.json (inventory risk 7).
//  2. Launch v1: it stages runtime/<v1>, kairos-services installs both units and
//     starts kairosd; the drill opens one agent session (kairosd starts the host).
//  3. The app has quit: zero daemons stopped (R6). Stop kairosd; relaunch reaches ready within 5 s.
//  4. Update to v2 with a real tauri-plugin-updater run against a loopback feed
//     (latest.json, .app.tar.gz, .sig). If it refuses, record its words and swap
//     the bundle with ditto, so the daemon half still runs (M13-C6 fallback).
//  5. With v1 daemons live: PIDs and binary hashes unchanged (U1).
//  6. Launch v2: runtime/<v2> staged side by side, daemons untouched.
//  7. Activate v2: only kairosd restarts; host and agent unchanged (U4, U5). GC keeps v1 (U6).
//  8. Uninstall: refused with a live session; --drain removes both units; user data kept.
//  9. The user's real units and support folder are unchanged.
//
// Usage: node conformance/packaging/drill-update-uninstall.mjs --v1 <release dir> --v2 <release dir> --out <json> [--keep]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { IDENTITY } from "../../scripts/fork-identity.mjs";
import { verifyBundledPayload } from "../../apps/desktop/scripts/package-mac.mjs";
import { LABELS, labelsFor } from "../../scripts/service-units.mjs";
import { checkBaseline, launchOnce, readBundleFacts } from "./probe-launch.mjs";

const argv = process.argv.slice(2);
const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
const releases = { v1: value("--v1"), v2: value("--v2") };
const outFile = value("--out");
if (!releases.v1 || !releases.v2 || !outFile) {
  console.error("usage: drill-update-uninstall.mjs --v1 <release dir> --v2 <release dir> --out <json> [--keep]");
  process.exit(2);
}

const HOME = homedir();
const uid = process.getuid();
// Short: the KSP socket path must fit in 104 bytes.
const ROOT = mkdtempSync(join(HOME, "Library", "Caches", "kairos", "k81d-"));
const BUNDLE = `${IDENTITY.product}.app`;
const APP = join(ROOT, "Applications", BUNDLE);
const SUPPORT = join(ROOT, "s");
const PREFIX = `${IDENTITY.identifier}.drill-${randomBytes(4).toString("hex")}`;
const DRILL = labelsFor(PREFIX);
const LABEL = { kairosd: DRILL.coordinator, "kairos-pty": DRILL.host };
const AGENTS = join(HOME, "Library", "LaunchAgents");
const PLISTS = { kairosd: join(AGENTS, `${LABEL.kairosd}.plist`), "kairos-pty": join(AGENTS, `${LABEL["kairos-pty"]}.plist`) };
const ENV = { KAIROS_SUPPORT: SUPPORT, KAIROS_SERVICE_LABEL_PREFIX: PREFIX };
const AGENT_SECONDS = String(3000 + Math.floor(Math.random() * 600));

const steps = [];
const record = {
  startedAt: new Date().toISOString(),
  host: execFileSync("sysctl", ["-n", "hw.model"], { encoding: "utf8" }).trim(),
  macos: execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim(),
  account: "developer account with a scratch app folder, scratch support folder, and throwaway unit labels (not a clean account; the clean-account run, M13-C1, is Phase 5: 5.4)",
  scratch: { root: ROOT, app: APP, support: SUPPORT, labelPrefix: PREFIX },
  releases,
  steps,
};
const save = () => writeFileSync(outFile, `${JSON.stringify(record, null, 2)}\n`);

// Every step records its checks, even after an earlier step failed, so one
// failure never hides the rest of the drill.
let failures = 0;
function step(name, data, checks) {
  const pass = Object.values(checks).every(Boolean);
  if (!pass) failures += 1;
  steps.push({ name, at: new Date().toISOString(), pass, checks, data });
  console.error(`${pass ? "PASS" : "FAIL"} ${name} ${JSON.stringify(checks)}`);
  save();
  return pass;
}

const sh = (command, args, env = {}) => {
  const r = spawnSync(command, args, { encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
};
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function launchd(label) {
  const printed = sh("launchctl", ["print", `gui/${uid}/${label}`]);
  if (printed.code !== 0) return { loaded: false, pid: null };
  const pid = /^\s*pid = (\d+)$/m.exec(printed.out);
  return { loaded: true, pid: pid ? Number(pid[1]) : null };
}

/** The user's real units and support folder, read only. */
function realState() {
  const support = join(HOME, "Library", "Application Support", IDENTITY.supportFolder);
  const plist = (label) => join(AGENTS, `${label}.plist`);
  return {
    coordinator: { ...launchd(LABELS.coordinator), plistSha256: existsSync(plist(LABELS.coordinator)) ? sha256(plist(LABELS.coordinator)) : null },
    host: { ...launchd(LABELS.host), plistSha256: existsSync(plist(LABELS.host)) ? sha256(plist(LABELS.host)) : null },
    supportRuntime: existsSync(join(support, "runtime")) ? readdirSync(join(support, "runtime")).sort() : null,
  };
}

function processInfo(pid) {
  if (!pid) return null;
  const ps = sh("ps", ["-o", "ppid=,command=", "-p", String(pid)]);
  if (ps.code !== 0) return null;
  const [ppid, ...rest] = ps.out.trim().split(/\s+/);
  const lsof = sh("lsof", ["-p", String(pid), "-Fn"]).out.split("\n").filter((line) => line.startsWith("n/")).map((line) => line.slice(1));
  const executable = rest[0] ?? null;
  const script = rest.find((arg) => arg.endsWith("/main.js")) ?? null;
  return {
    pid,
    ppid: Number(ppid),
    command: rest.join(" "),
    executable,
    executableSha256: executable && existsSync(executable) ? sha256(executable) : null,
    script,
    scriptSha256: script && existsSync(script) ? sha256(script) : null,
    addons: lsof.filter((path) => path.endsWith(".node")),
  };
}

// The Rust host may run each session under its own keeper process, so the
// agent and the terminal model are found by command line, not by parent.
const pidOf = (pattern) => Number(sh("pgrep", ["-f", pattern]).out.split("\n").filter(Boolean)[0] ?? 0) || null;

function snapshot() {
  const kairosd = launchd(LABEL.kairosd);
  const host = launchd(LABEL["kairos-pty"]);
  return {
    kairosd: { ...kairosd, process: processInfo(kairosd.pid) },
    host: { ...host, process: processInfo(host.pid) },
    agent: processInfo(pidOf(`^/bin/sleep ${AGENT_SECONDS}$`)),
    // Node running kairos-term; the host's own command line also names
    // kairos-term/main.js (--model-entry), so match the Node executable first.
    term: processInfo(pidOf(`^${SUPPORT}/runtime/[^ ]+/node/bin/node [^ ]+/kairos-term/main\\.js`)),
  };
}

/** kairosd's `hello` body through the runtime's own CLI connection (daemon_state, host_link). */
function daemonHello(rt) {
  const cli = join(rt, "node_modules", "@kairos", "cli", "dist");
  const script = `import { open } from ${JSON.stringify(pathToFileURL(join(cli, "connect.js")).href)};
import { resolveEndpoint } from ${JSON.stringify(pathToFileURL(join(cli, "endpoint.js")).href)};
try { const c = await open(resolveEndpoint({ support: process.argv[1] }), { timeoutMs: 1000 }); process.stdout.write(JSON.stringify(c.hello)); c.close(); }
catch (error) { process.stdout.write(JSON.stringify({ error: String(error?.message ?? error) })); }`;
  const result = sh(join(rt, "node", "bin", "node"), ["--input-type=module", "-e", script, SUPPORT]);
  try {
    return JSON.parse(result.out);
  } catch {
    return { error: result.out.slice(0, 300) };
  }
}

/** Polls until kairosd says ready; returns the last hello and the wait in ms. */
async function untilReady(rt, limitMs) {
  const started = Date.now();
  let hello = daemonHello(rt);
  while (hello.daemon_state !== "ready" && Date.now() - started < limitMs) {
    await sleep(100);
    hello = daemonHello(rt);
  }
  return { hello, waitedMs: Date.now() - started };
}

const same = (a, b, key) => Boolean(a?.[key]) && a[key] === b?.[key];
// The CLI flags go before "--": everything after it is the agent's own argv.
const kairos = (rt, args) => {
  const flags = ["--json", "--support", SUPPORT];
  const at = args.indexOf("--");
  return sh(join(rt, "bin", "kairos"), at < 0 ? [...args, ...flags] : [...args.slice(0, at), ...flags, ...args.slice(at)], ENV);
};
const kairosServices = (rt, args) => sh(join(rt, "bin", "kairos-services"), args, ENV);
const appVersion = () => sh("defaults", ["read", join(APP, "Contents", "Info.plist"), "CFBundleShortVersionString"]).out;
const bodyOf = (result) => JSON.parse(result.out).response?.body;

function runAsync(command, env, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(command, [], { env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ exit: { code, signal }, stderr: stderr.slice(-4000) });
    });
  });
}

const feedRequests = [];
function serveFeed(dir, version) {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      feedRequests.push({ at: new Date().toISOString(), url: req.url });
      const name = basename(decodeURIComponent(new URL(req.url, "http://x").pathname));
      if (name === "latest.json") {
        const { port } = server.address();
        const body = JSON.stringify({
          version,
          notes: "KAI-081 drill",
          pub_date: new Date().toISOString(),
          platforms: { "darwin-aarch64": { signature: readFileSync(join(dir, `${BUNDLE}.tar.gz.sig`), "utf8").trim(), url: `http://127.0.0.1:${port}/${encodeURIComponent(BUNDLE)}.tar.gz` } },
        });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }).end(body);
        return;
      }
      const file = join(dir, name);
      if (name !== `${BUNDLE}.tar.gz` || !existsSync(file)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Length": statSync(file).size });
      createReadStream(file).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// ---- 0. Preconditions.
const realBefore = realState();
record.realUnitsBefore = realBefore;
if (!step("0 preconditions: fresh scratch folder, drill labels unused, real units read", { realBefore }, { scratchEmpty: readdirSync(ROOT).length === 0, drillUnitsUnloaded: !launchd(LABEL.kairosd).loaded && !launchd(LABEL["kairos-pty"]).loaded, drillPlistsAbsent: !existsSync(PLISTS.kairosd) && !existsSync(PLISTS["kairos-pty"]) })) {
  process.exit(1);
}

let ok = true;
let rt1 = null;
try {
  // ---- 1. First install from the DMG.
  const dmg = join(releases.v1, readdirSync(releases.v1).find((f) => f.endsWith(".dmg")));
  const mount = mkdtempSync(join(ROOT, "dmg-"));
  const attach = sh("hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, dmg]);
  mkdirSync(join(ROOT, "Applications"), { recursive: true });
  const copy = sh("ditto", [join(mount, BUNDLE), APP]);
  sh("hdiutil", ["detach", mount]);
  const payload = verifyBundledPayload(APP);
  const v1Version = appVersion();
  step("1 install v1 from its DMG; bundled payload equals manifest.json (risk 7)", { dmg, version: v1Version, payload }, { attached: attach.code === 0, copied: copy.code === 0, versionReadable: /^\d+\.\d+\.\d+/.test(v1Version), payloadMatchesManifest: payload.problems.length === 0, realRuntime: /^[0-9a-f]{40}$/.test(payload.sourceCommit ?? "") });

  // ---- 2. First launch: staging, units, daemons, then one agent.
  const first = await launchOnce(APP, { env: ENV, timeoutMs: 90_000 });
  rt1 = join(SUPPORT, "runtime", payload.version);
  const baseline = checkBaseline(first, readBundleFacts(APP));
  // M13 section 8 step 2: a first start may answer "recovering" until the host
  // attaches; the drill then requires "ready" within 5 s of the app's exit.
  const firstReady = await untilReady(rt1, 5000);
  const project = bodyOf(kairos(rt1, ["project", "create", "--name", "kai-081-drill"]));
  const task = bodyOf(kairos(rt1, ["task", "create", "--project", project?.project_id ?? "none", "--title", "drill"]));
  const created = kairos(rt1, ["session", "create", "--task", task?.task_id ?? "none", "--agent", "drill-agent", "--cwd", ROOT, "--", "/bin/sleep", AGENT_SECONDS]);
  await sleep(1500);
  const afterFirst = snapshot();
  const stagedSig = sh("codesign", ["--verify", "--strict", "--verbose=2", join(rt1, "node", "bin", "node"), join(rt1, "kairos-pty", "kairos-pty"), join(rt1, "node_modules", "better-sqlite3", "prebuilds", "darwin-arm64.node")]);
  step(
    "2 first launch stages v1, starts both units from runtime/<v1>, and runs an agent (M13-C5, C8, C10)",
    { staging: first.staging, daemon: first.daemon, firstReady, baseline, security: first.security, sessionCreate: created.out.slice(0, 600), snapshot: afterFirst, stagedSignatures: stagedSig.out },
    {
      staged: first.staging?.status === "staged" && first.staging?.rt === rt1,
      daemonAnswered: ["ready", "recovering"].includes(first.daemon?.state),
      daemonReachesReady: firstReady.hello.daemon_state === "ready",
      startedByKairosServices: first.daemon?.startedBy === "kairos-services",
      readyWithin5s: (first.daemon?.elapsedMs ?? 1e9) <= 5000,
      webviewBaseline: Object.values(baseline).every(Boolean),
      sessionCreated: created.code === 0,
      kairosdFromRuntime: afterFirst.kairosd.process?.executable === join(rt1, "node", "bin", "node") && afterFirst.kairosd.process?.script === join(rt1, "kairosd", "main.js"),
      hostFromRuntime: afterFirst.host.process?.executable === join(rt1, "kairos-pty", "kairos-pty"),
      sqliteAddonFromRuntime: Boolean(afterFirst.kairosd.process?.addons.some((p) => p.startsWith(join(rt1, "node_modules", "better-sqlite3")))),
      agentAlive: Boolean(afterFirst.agent?.pid),
      termFromRuntime: afterFirst.term?.script === join(rt1, "kairos-term", "main.js"),
      stagedSignaturesVerify: stagedSig.code === 0,
      daemonsAreNotAppChildren: afterFirst.kairosd.process?.ppid === 1 && afterFirst.host.process?.ppid === 1,
    },
  );
  record.baselineChecks = baseline;

  // ---- 3. App quit stopped nothing; app start with a stopped kairosd reaches ready.
  const appGone = sh("pgrep", ["-f", join(APP, "Contents", "MacOS", IDENTITY.binary)]).code !== 0;
  sh("launchctl", ["kill", "SIGTERM", `gui/${uid}/${LABEL.kairosd}`]);
  await sleep(1500);
  const stopped = launchd(LABEL.kairosd);
  const relaunch = await launchOnce(APP, { env: ENV, timeoutMs: 90_000 });
  await sleep(1000);
  const afterRelaunch = snapshot();
  step(
    "3 quitting the app stops zero daemons; a stopped kairosd is started within 5 s (M13-C8, R6)",
    { stoppedKairosd: stopped, relaunchDaemon: relaunch.daemon, snapshot: afterRelaunch },
    {
      appExited: appGone,
      daemonsSurvivedQuit: Boolean(afterFirst.kairosd.pid && afterFirst.host.pid && afterFirst.agent?.pid),
      kairosdStoppedBySigterm: stopped.pid === null,
      relaunchReady: relaunch.daemon?.state === "ready" && relaunch.daemon?.startedBy === "kairos-services",
      readyWithin5s: (relaunch.daemon?.elapsedMs ?? 1e9) <= 5000,
      hostUntouched: afterRelaunch.host.pid === afterFirst.host.pid,
      agentUntouched: same(afterRelaunch.agent, afterFirst.agent, "pid"),
    },
  );
  const before = afterRelaunch;

  // ---- 4. Update with a real tauri-plugin-updater run.
  const v2Info = JSON.parse(readFileSync(join(releases.v2, "build-record.json"), "utf8"));
  const feed = await serveFeed(releases.v2, v2Info.version);
  const feedUrl = `http://127.0.0.1:${feed.address().port}/latest.json`;
  const updateReport = join(ROOT, "update.json");
  // The feed lives in this process, so the app runs without blocking the event loop.
  const updater = await runAsync(join(APP, "Contents", "MacOS", IDENTITY.binary), { ...ENV, KAIROS_UPDATE_DRILL_REPORT: updateReport, KAIROS_UPDATE_URL: feedUrl }, 180_000);
  feed.close();
  const update = existsSync(updateReport) ? JSON.parse(readFileSync(updateReport, "utf8")) : { outcome: "no-report" };
  update.process = updater.exit;
  update.stderrTail = updater.stderr.slice(-1500);
  update.feedRequests = feedRequests;
  let swappedBy = "tauri-plugin-updater";
  if (appVersion() !== v2Info.version) {
    // The updater refused or never ran: swap the bundle so the daemon half still runs.
    swappedBy = `manual ditto swap (tauri-plugin-updater outcome: ${update.outcome})`;
    rmSync(APP, { recursive: true, force: true });
    sh("ditto", [join(releases.v2, BUNDLE), APP]);
  }
  const v2Version = appVersion();
  const afterSwap = snapshot();
  step("4 update to v2 through tauri-plugin-updater from the signed .app.tar.gz feed (M13-C6)", { feedUrl, update, swappedBy, version: v2Version }, { tauriUpdaterInstalled: swappedBy === "tauri-plugin-updater" && update.outcome === "installed", bundleIsV2: v2Version === v2Info.version });
  record.updaterOutcome = { swappedBy, outcome: update.outcome, error: update.error ?? null };
  step(
    "5 the app update touched no running daemon (U1)",
    { before, after: afterSwap },
    {
      bundleIsV2: v2Version === v2Info.version,
      kairosdPid: same(before.kairosd, afterSwap.kairosd, "pid"),
      kairosdBinary: same(before.kairosd.process, afterSwap.kairosd.process, "executableSha256") && same(before.kairosd.process, afterSwap.kairosd.process, "scriptSha256"),
      hostPid: same(before.host, afterSwap.host, "pid"),
      hostBinary: same(before.host.process, afterSwap.host.process, "executableSha256"),
      agentPid: same(before.agent, afterSwap.agent, "pid"),
      termPid: same(before.term, afterSwap.term, "pid"),
    },
  );

  // ---- 6. v2 first launch stages side by side and leaves daemons alone.
  const v2Launch = await launchOnce(APP, { env: ENV, timeoutMs: 90_000 });
  const afterV2 = snapshot();
  const rt2 = join(SUPPORT, "runtime", verifyBundledPayload(APP).version);
  step(
    "6 v2 stages runtime/<v2> beside runtime/<v1>; daemons unchanged (U2, U3)",
    { staging: v2Launch.staging, stagingNote: v2Launch.stagingNote, daemon: v2Launch.daemon, runtimes: readdirSync(join(SUPPORT, "runtime")) },
    {
      staged: v2Launch.staging?.status === "staged" && v2Launch.staging?.rt === rt2,
      v1Kept: existsSync(join(rt1, "manifest.json")),
      daemonAlreadyRunning: v2Launch.daemon?.startedBy === "already-running",
      kairosdPid: same(before.kairosd, afterV2.kairosd, "pid"),
      hostPid: same(before.host, afterV2.host, "pid"),
      agentPid: same(before.agent, afterV2.agent, "pid"),
    },
  );

  // ---- 7. Activation restarts kairosd only; the host waits (U4, U5); GC keeps v1 (U6).
  const activate = kairosServices(rt2, ["activate"]);
  await sleep(2500);
  const afterActivate = snapshot();
  const listed = kairos(rt2, ["session", "list", "--all"]);
  const gc = kairosServices(rt2, ["gc"]);
  step(
    "7 activation moves kairosd to v2; host, agent, and term stay on v1; v1 is kept",
    { activate: activate.out, gc: gc.out, sessions: listed.out.slice(0, 600), snapshot: afterActivate },
    {
      activated: activate.code === 0,
      kairosdRestarted: afterActivate.kairosd.pid !== null && afterActivate.kairosd.pid !== before.kairosd.pid,
      kairosdOnV2: afterActivate.kairosd.process?.script === join(rt2, "kairosd", "main.js"),
      kairosdAnswersAndSeesAgent: listed.code === 0 && JSON.parse(listed.out).sessions.some((s) => s.state === "running"),
      hostPid: same(before.host, afterActivate.host, "pid"),
      hostStillV1: afterActivate.host.process?.executable === join(rt1, "kairos-pty", "kairos-pty"),
      hostRewriteDeferred: /deferred/.test(activate.out),
      agentPid: same(before.agent, afterActivate.agent, "pid"),
      termPid: same(before.term, afterActivate.term, "pid"),
      gcKeptBoth: gc.code === 0 && existsSync(rt1) && existsSync(rt2),
    },
  );

  // ---- 8. Uninstall: refuse with a live session, drain on request, keep user data.
  mkdirSync(join(SUPPORT, "user"), { recursive: true });
  writeFileSync(join(SUPPORT, "user", "drill-user-data.txt"), "user data must survive uninstall\n");
  const refused = kairosServices(rt2, ["remove"]);
  const afterRefusal = snapshot();
  // Read now: the drain below removes both plists.
  const unitsAfterRefusal = { kairosd: existsSync(PLISTS.kairosd), "kairos-pty": existsSync(PLISTS["kairos-pty"]), loaded: launchd(LABEL.kairosd).loaded && launchd(LABEL["kairos-pty"]).loaded };
  const removed = kairosServices(rt2, ["remove", "--drain"]);
  await sleep(2000);
  const list = sh("launchctl", ["list"]).out.split("\n").filter((line) => line.includes(PREFIX));
  const leftovers = sh("pgrep", ["-fl", ROOT]).out;
  step(
    "8 uninstall refuses with a live agent, then --drain removes both units and keeps user data (M13-C9)",
    { refused: refused.out, removed: removed.out, launchctlList: list, leftovers, afterActivate: { kairosd: afterActivate.kairosd.pid, host: afterActivate.host.pid, agent: afterActivate.agent?.pid }, afterRefusal, unitsAfterRefusal },
    {
      refusalExit3: refused.code === 3,
      refusalKeptKairosd: afterRefusal.kairosd.pid !== null && afterRefusal.kairosd.pid === afterActivate.kairosd.pid,
      refusalKeptAgent: same(afterRefusal.agent, before.agent, "pid"),
      refusalKeptUnits: unitsAfterRefusal.kairosd && unitsAfterRefusal["kairos-pty"] && unitsAfterRefusal.loaded,
      removed: removed.code === 0,
      noUnitInLaunchctl: list.length === 0 && !launchd(LABEL.kairosd).loaded && !launchd(LABEL["kairos-pty"]).loaded,
      plistsGone: !existsSync(PLISTS.kairosd) && !existsSync(PLISTS["kairos-pty"]),
      noProcessFromScratch: leftovers === "",
      agentGone: processInfo(before.agent?.pid) === null,
      userDataKept: existsSync(join(SUPPORT, "user", "drill-user-data.txt")),
    },
  );
} catch (error) {
  ok = false;
  steps.push({ name: "drill aborted", error: String(error.stack ?? error) });
  save();
} finally {
  const realAfter = realState();
  record.realUnitsAfter = realAfter;
  step("9 the user's real units and support folder are unchanged", { realBefore: record.realUnitsBefore, realAfter }, { unchanged: JSON.stringify(realAfter) === JSON.stringify(record.realUnitsBefore) });
  ok = ok && failures === 0;
  record.pass = ok;
  if (!argv.includes("--keep")) {
    // Only this drill's units, plists, processes, and scratch folder.
    for (const label of Object.values(LABEL)) sh("launchctl", ["bootout", `gui/${uid}/${label}`]);
    for (const file of Object.values(PLISTS)) rmSync(file, { force: true });
    sh("pkill", ["-f", ROOT]);
    rmSync(ROOT, { recursive: true, force: true });
    record.cleanup = `removed ${ROOT}, the two ${PREFIX} units, and any process running from the scratch folder`;
  }
  record.finishedAt = new Date().toISOString();
  save();
}
process.exit(ok ? 0 : 1);
