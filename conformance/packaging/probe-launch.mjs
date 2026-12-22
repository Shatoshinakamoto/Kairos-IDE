// Launches a packaged Kairos.app once in probe mode and checks what it reports
// (M13-C8, M13-C10; M13-C12 timing only under the quiet-state preflight).
// The app must be built with the `probe` cargo feature
// (package-mac.mjs --features probe). Its probe (src-tauri/src/package_probe.rs)
// stages the payload, ensures kairosd, waits for the renderer's window_ready,
// observes the webview baseline from inside the webview, calls a command from a
// second webview, tries one navigation off the app origin, writes one report,
// and quits. This script adds bundle facts read from outside (entitlements) and
// an external launch-to-paint time.
//
// The baseline is M13 section 9.1 on Tauri, including its recorded CSP
// exception (2026-11-23): style-src allows 'unsafe-inline' for xterm 6.0.0's
// DOM renderer. freezePrototype is true again since KAI-082's patched xterm
// (patches/@xterm__*.patch, merged d0366e8) closed decision D1's exception
// (2026-11-24). Every other check is unchanged in intent from the
// pre-Tauri probe; that shell's fuses have no Tauri counterpart and are gone.
//
// Usage: node conformance/packaging/probe-launch.mjs --app <Kairos.app> [--out <json>] [--runs <n>]
// Environment passes through, so KAIROS_SUPPORT and KAIROS_SERVICE_LABEL_PREFIX
// keep a run off the user's support folder and units.
// Exit 0 when every baseline check passes; 1 otherwise.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { IDENTITY } from "../../scripts/fork-identity.mjs";

/** M13 section 9.1 "Content security policy", the shipped policy. */
export const EXPECTED_CSP = "default-src 'none'; script-src 'self'; connect-src ipc: http://ipc.localhost; img-src 'self' data:; font-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
/** M13 section 9.3: the Kairos command permissions, and nothing else. */
export const EXPECTED_PERMISSIONS = ["allow-window-ready", "allow-security-report", "allow-daemon-status", "allow-daemon-ensure-started", "allow-ksp-open", "allow-ksp-send", "allow-ksp-credit", "allow-ksp-close", "allow-open-external", "allow-provider-status", "allow-provider-sign-in", "allow-notification-show", "allow-notification-clicks", "allow-open-compact-queue", "allow-file-drops", "allow-dropped-file-stat", "allow-dropped-file-read", "allow-dropped-file-write", "allow-window-glass"];
/** M13 9.1 "Prototype freeze": on since the patched xterm (KAI-082, d0366e8) closed D1's exception. */
export const RECORDED_PROTOTYPE_FROZEN = true;

const directive = (csp, name) => csp.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `)) ?? null;

export function launchOnce(app, { timeoutMs = 60_000, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-probe-"));
  const report = join(dir, "report.json");
  const executable = join(app, "Contents", "MacOS", IDENTITY.binary);
  return new Promise((resolve, reject) => {
    const spawnedAt = Date.now();
    const child = spawn(executable, [], { env: { ...process.env, ...env, KAIROS_PROBE_REPORT: report, KAIROS_PROBE_OUT: join(dir, "webview.jsonl") }, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`no probe report within ${timeoutMs} ms; stderr: ${stderr.slice(-2000)}`));
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      try {
        const body = JSON.parse(readFileSync(report, "utf8"));
        body.timing.spawnedAt = spawnedAt;
        body.timing.spawnToReadyToShowMs = body.timing.readyToShowAt == null ? null : body.timing.readyToShowAt - spawnedAt;
        body.exit = { code, signal };
        resolve(body);
      } catch (error) {
        reject(new Error(`app exited ${code ?? signal} without a report: ${error.message}; stderr: ${stderr.slice(-2000)}`));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}

/** Facts read from the bundle itself, not from the running app. */
export function readBundleFacts(app) {
  const entitlements = spawnSync("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", join(app, "Contents", "MacOS", IDENTITY.binary)], { encoding: "utf8" });
  const xml = (entitlements.stdout ?? "").trim();
  return { appEntitlements: xml.includes("<key>") ? xml : null, codesignExit: entitlements.status };
}

export function checkBaseline(report, bundle) {
  const rust = report.security?.webview?.rust ?? {};
  const webview = report.security?.webview ?? {};
  const csp = rust.csp ?? "";
  const plugins = webview.ungrantedPlugin ?? {};
  return {
    packaged: report.app?.packaged === true,
    releaseBuild: report.app?.debugAssertions === false,
    devtoolsOff: rust.devtools === false,
    cspIsTheM13Policy: csp === EXPECTED_CSP,
    scriptSrcSelfOnly: directive(csp, "script-src") === "script-src 'self'",
    noUnsafeEvalAnywhere: !csp.includes("unsafe-eval"),
    unsafeInlineOnlyInStyleSrc: csp.split(";").filter((part) => part.includes("unsafe-inline")).map((part) => part.trim()).join("|") === "style-src 'self' 'unsafe-inline'",
    cspBlocksEval: webview.cspBlocksEval === true,
    nodeGlobalsAbsent: webview.nodeGlobalsAbsent === true,
    tauriGlobalAbsent: webview.tauriGlobalAbsent === true,
    prototypeFreezeAsRecorded: webview.prototypeFrozen === RECORDED_PROTOTYPE_FROZEN,
    onlyKairosPermissions: JSON.stringify(rust.permissions) === JSON.stringify(EXPECTED_PERMISSIONS),
    noWebviewPlugins: Array.isArray(rust.webviewPlugins) && rust.webviewPlugins.length === 0,
    ungrantedPluginCommandsDenied: ["updaterCheck", "fsRead", "shellOpen"].every((name) => plugins[name]?.denied === true),
    otherWebviewDenied: report.security?.otherWebview?.denied === true,
    navigationOffOriginRefused: report.security?.navigation?.refused === true,
    sandboxSwitchAbsent: rust.sandboxDisabled === false,
    appHasNoEntitlements: bundle.appEntitlements === null,
  };
}

function value(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const app = value(argv, "--app");
  if (!app) {
    console.error("usage: probe-launch.mjs --app <Kairos.app> [--out <json>] [--runs <n>]");
    process.exit(2);
  }
  const runs = Number(value(argv, "--runs") ?? 1);
  const bundle = readBundleFacts(app);
  const reports = [];
  for (let i = 0; i < runs; i += 1) {
    reports.push(await launchOnce(app));
  }
  const checks = checkBaseline(reports[0], bundle);
  const result = {
    measuredAt: new Date().toISOString(),
    app,
    bundle,
    checks,
    pass: Object.values(checks).every(Boolean),
    timingsMs: reports.map((r) => ({ launchToReadyToShow: r.timing.launchToReadyToShowMs, spawnToReadyToShow: r.timing.spawnToReadyToShowMs })),
    reports,
  };
  const text = `${JSON.stringify(result, null, 2)}\n`;
  const out = value(argv, "--out");
  if (out) writeFileSync(out, text);
  process.stdout.write(text);
  process.exit(result.pass ? 0 : 1);
}
