// A long-lived hands-on QA session for the desktop app (KAI-095): a private
// kairosd and PTY host on test launchd labels, plus a built Kairos.app opened
// on the desktop against it. Unlike the KAI-091 QA harness
// (test/live/kai091-qa/run.mjs), nothing is torn down until `down`, so a
// person can click through the app for as long as they like.
//
// It never touches the installed kairosd (SERVICE_LABELS in scripts/fork-identity.mjs):
// the daemon's support folder lives under /tmp/kai095-qa, its units carry test
// labels, and the app reaches it through KAIROS_SUPPORT.
//
//   pnpm run heavy -- pnpm exec node apps/desktop/scripts/qa-session.mjs build
//   pnpm exec node apps/desktop/scripts/qa-session.mjs up [--app <Kairos.app>] [--host-bin <kairos-pty>] [--seed]
//   pnpm exec node apps/desktop/scripts/qa-session.mjs open [--app <Kairos.app>]
//   pnpm exec node apps/desktop/scripts/qa-session.mjs start   (open if live, else a fresh seeded up)
//   pnpm exec node apps/desktop/scripts/qa-session.mjs status
//   pnpm exec node apps/desktop/scripts/qa-session.mjs down
//
// `build` makes a debug Kairos.app with the bundle identifier
// <identifier>.qa and copies it out of the shared Tauri target to
// ~/Library/Caches/kairos/kai095-qa/app (run it through `pnpm run heavy`).
// The separate identifier matters: the app's single-instance plugin
// (src-tauri/src/lib.rs) makes a second launch with the same identifier exit
// at once, so a QA window on the real identifier made every agent's
// ci:quick launch smoke fail (KAI-095, 2026-11-27).
// `up` needs `pnpm run build` first and that app. `--seed` adds a sample project with a scratch Git
// repository and one task; without it the app starts empty, so the first-run
// walkthrough begins from "Create your first project".
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";
import { stageRuntime } from "../../../scripts/cli-runtime.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const desktop = join(repo, "apps", "desktop");
const home = join(homedir(), "Library", "Caches", "kairos", "kai095-qa");
const root = "/tmp/kai095-qa/daemon";
const statePath = join(home, "session.json");
const APP_BUNDLE = `${IDENTITY.product}.app`;
const defaultApp = join(home, "app", APP_BUNDLE);
const sampleRepo = join(home, "sample-repo");

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { app: { type: "string" }, "host-bin": { type: "string" }, seed: { type: "boolean" } },
});
const [verb] = positionals;
if (!["build", "up", "start", "open", "status", "down"].includes(verb ?? "")) {
  console.error("usage: qa-session.mjs build|up|start|open|status|down [--app <Kairos.app>] [--host-bin <kairos-pty>] [--seed]");
  process.exit(2);
}

const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" });
const readState = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null);
const appBinary = (app) => join(app, "Contents", "MacOS", IDENTITY.binary);

/** The cached release kairos-pty whose Rust sources match HEAD (same rule as the KAI-091 harness). */
function hostBinary() {
  if (values["host-bin"]) return values["host-bin"];
  if (process.env.KAIROS_PTY_BIN) return process.env.KAIROS_PTY_BIN;
  const cache = join(homedir(), "Library", "Caches", "kairos", "kairos-pty-release");
  for (const dir of existsSync(cache) ? readdirSync(cache) : []) {
    const bin = join(cache, dir, "kairos-pty");
    if (!/^[0-9a-f]{7,40}$/.test(dir) || !existsSync(bin)) continue;
    if (git("cat-file", "-e", `${dir}^{commit}`).status !== 0) continue;
    if (git("diff", "--quiet", dir, "HEAD", "--", "services/kairos-pty/rust", "Cargo.toml", "Cargo.lock").status === 0) return bin;
  }
  return null;
}

/** PIDs of app processes started from this session's app bundle. */
function appPids(app) {
  const r = spawnSync("pgrep", ["-f", appBinary(app)], { encoding: "utf8" });
  return r.stdout.split("\n").filter(Boolean).map(Number);
}

function quitApp(app) {
  for (const pid of appPids(app)) {
    try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  }
  for (let i = 0; i < 50 && appPids(app).length; i += 1) spawnSync("sleep", ["0.1"]);
  return appPids(app).length === 0;
}

function cli(support, ...args) {
  const r = spawnSync(process.execPath, [join(repo, "apps", "cli", "dist", "main.js"), ...args], { encoding: "utf8", env: { ...process.env, KAIROS_SUPPORT: support }, cwd: repo });
  let parsed = null;
  try { parsed = JSON.parse(r.stdout); } catch { /* not json */ }
  const body = parsed?.response?.body ?? parsed?.body ?? null;
  if (r.status !== 0 || body === null) throw new Error(`kairos ${args.slice(0, 3).join(" ")} failed (${r.status}): ${(r.stderr || r.stdout).slice(0, 400)}`);
  return body;
}

/** A scratch Git repository a QA project can point at; recreated on every `up`. */
function makeSampleRepo() {
  rmSync(sampleRepo, { recursive: true, force: true });
  mkdirSync(sampleRepo, { recursive: true });
  writeFileSync(join(sampleRepo, "README.md"), "# Kairos QA sample\n\nA scratch repository for hands-on desktop QA.\n");
  writeFileSync(join(sampleRepo, "notes.txt"), "notes seed line\n");
  const run = (...args) => execFileSync("git", args, { cwd: sampleRepo, encoding: "utf8" });
  run("init", "-q", "-b", "main");
  run("add", ".");
  run("-c", "user.name=Kairos QA", "-c", "user.email=qa@kairos.invalid", "commit", "-q", "-m", "QA sample");
}

function seed(support) {
  const project = cli(support, "project", "create", "--name", "QA sample", "--json");
  const projectId = project.project_id;
  cli(support, "project", "add-repository", projectId, "--path", sampleRepo, "--json");
  cli(support, "task", "create", "--project", projectId, "--title", "Try the Kairos desktop app", "--json");
  return projectId;
}

function openApp(state) {
  const app = resolve(values.app ?? state.app);
  if (!existsSync(appBinary(app))) throw new Error(`no app at ${app}; build one first (see the header of this script)`);
  quitApp(app);
  const env = ["--env", `KAIROS_SUPPORT=${state.support}`];
  // -n: a new instance even if another Kairos is open; -F: no restored windows from a previous run.
  const r = spawnSync("open", ["-n", "-F", ...env, app], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`open failed: ${r.stderr.trim()}`);
  for (let i = 0; i < 100 && appPids(app).length === 0; i += 1) spawnSync("sleep", ["0.1"]);
  const pids = appPids(app);
  if (pids.length === 0) throw new Error("the app did not start; see Console.app for Kairos");
  // Bring the window to the front so it is visible on the current desktop.
  spawnSync("osascript", ["-e", `tell application "System Events" to set frontmost of (first process whose unix id is ${pids[0]}) to true`]);
  writeFileSync(statePath, JSON.stringify({ ...state, app, app_pid: pids[0], opened_at: new Date().toISOString() }, null, 2));
  return pids[0];
}

if (verb === "build") {
  // The shared target needs fresh mtimes on the crate's files (project rule), and the
  // bundle is copied out at once: nothing runs from the shared target.
  const target = process.env.CARGO_TARGET_DIR ?? join(homedir(), "Library", "Caches", "kairos", "cargo-target-tauri");
  execFileSync("find", ["src-tauri", "-path", "src-tauri/target", "-prune", "-o", "-type", "f", "-exec", "touch", "{}", "+"], { cwd: desktop, stdio: "inherit" });
  execFileSync("pnpm", ["exec", "tauri", "build", "--debug", "--bundles", "app", "--config", JSON.stringify({ identifier: `${IDENTITY.identifier}.qa` })],
    { cwd: desktop, stdio: "inherit", env: { ...process.env, CARGO_TARGET_DIR: target } });
  mkdirSync(dirname(defaultApp), { recursive: true });
  rmSync(defaultApp, { recursive: true, force: true });
  execFileSync("ditto", [join(target, "debug", "bundle", "macos", APP_BUNDLE), defaultApp]);
  const commit = git("rev-parse", "HEAD").stdout.trim();
  const dirty = git("status", "--short").stdout.trim();
  writeFileSync(join(dirname(defaultApp), "commit.txt"), `${commit}\n${dirty}`);
  console.log(JSON.stringify({ ok: true, app: defaultApp, commit, dirty: dirty !== "" }));
} else if (verb === "up") {
  if (readState()) throw new Error(`a QA session is already up (${statePath}); run down first, or open to relaunch the app`);
  const host = hostBinary();
  if (!host) throw new Error("no cached release kairos-pty matches HEAD's Rust sources; build one as a heavy job and pass --host-bin");
  for (const built of [join(repo, "services", "kairosd", "dist", "main.js"), join(repo, "apps", "cli", "dist", "main.js")]) {
    if (!existsSync(built)) throw new Error(`missing ${built}; run pnpm run build first`);
  }
  mkdirSync(home, { recursive: true });
  const commit = git("rev-parse", "HEAD").stdout.trim();
  // The PTY host runs kairos-term from a copy outside ~/Documents: a launchd
  // host reading it from the worktree stalled on macOS folder protection (KAI-091 O3).
  const runtime = join(home, "runtime");
  rmSync(runtime, { recursive: true, force: true });
  stageRuntime({ repo, out: runtime, commit, host, relocatable: true });
  const modelEntry = join(runtime, "services", "kairos-term", "main.mjs");
  const up = spawnSync(process.execPath, [join(desktop, "test", "live", "throwaway-kairosd.mjs"), "up", "--root", root, "--tag", "kai095qa", "--host-bin", host, "--model-entry", modelEntry], { encoding: "utf8", cwd: repo });
  if (up.status !== 0) throw new Error(`daemon up failed: ${up.stderr.trim() || up.stdout.trim()}`);
  const daemon = JSON.parse(up.stdout.trim().split("\n").at(-1));
  makeSampleRepo();
  const state = { commit, root, support: daemon.support, labels: daemon.labels, runtime, sample_repo: sampleRepo, app: resolve(values.app ?? defaultApp), started_at: new Date().toISOString() };
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  const project = values.seed ? seed(daemon.support) : null;
  const pid = openApp(state);
  console.log(JSON.stringify({ ok: true, support: daemon.support, sample_repo: sampleRepo, seeded_project: project, app_pid: pid, state: statePath }));
} else if (verb === "start") {
  // One step for a person (the `kk` command and the Desktop launcher): reopen the app when the QA
  // daemon is live, otherwise bring a fresh seeded session up. A restart wipes /tmp and unloads
  // the test units, which leaves session.json describing a daemon that no longer exists.
  const state = readState();
  const live = state !== null && existsSync(state.support)
    && Object.values(state.labels).every((label) => spawnSync("launchctl", ["print", `gui/${process.getuid()}/${label}`]).status === 0);
  if (live) {
    console.log(JSON.stringify({ ok: true, reused: true, app_pid: openApp(state) }));
  } else {
    if (state !== null) {
      quitApp(state.app);
      spawnSync(process.execPath, [join(desktop, "test", "live", "throwaway-kairosd.mjs"), "down", "--root", state.root], { encoding: "utf8", cwd: repo });
      rmSync(statePath, { force: true });
    }
    const up = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "up", "--seed", ...(values.app ? ["--app", values.app] : []), ...(values["host-bin"] ? ["--host-bin", values["host-bin"]] : [])], { encoding: "utf8", cwd: repo, stdio: ["ignore", "inherit", "inherit"] });
    process.exit(up.status ?? 1);
  }
} else if (verb === "open") {
  const state = readState();
  if (!state) throw new Error("no QA session; run up first");
  const pid = openApp(state);
  console.log(JSON.stringify({ ok: true, app_pid: pid }));
} else if (verb === "status") {
  const state = readState();
  if (!state) { console.log(JSON.stringify({ up: false })); process.exit(0); }
  const loaded = Object.values(state.labels).map((label) => ({ label, loaded: spawnSync("launchctl", ["print", `gui/${process.getuid()}/${label}`]).status === 0 }));
  console.log(JSON.stringify({ up: true, ...state, units: loaded, app_running: appPids(state.app) }, null, 2));
} else {
  const state = readState();
  if (!state) { console.log(JSON.stringify({ ok: true, note: "no QA session" })); process.exit(0); }
  const appQuit = quitApp(state.app);
  const down = spawnSync(process.execPath, [join(desktop, "test", "live", "throwaway-kairosd.mjs"), "down", "--root", state.root], { encoding: "utf8", cwd: repo });
  if (down.status !== 0) throw new Error(`daemon down failed: ${down.stderr.trim() || down.stdout.trim()}`);
  rmSync(state.runtime, { recursive: true, force: true });
  rmSync(statePath, { force: true });
  console.log(JSON.stringify({ ok: true, app_quit: appQuit, daemon: JSON.parse(down.stdout.trim()) }));
}
