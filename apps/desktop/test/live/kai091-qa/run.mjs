// KAI-091 real-app QA run (lane 8). One heavy job: build, a throwaway kairosd
// plus Rust PTY host, a seeded project, the probe dev app (tauri dev), the
// KAI-091 flows, window screenshots, an app restart, REPORT.md, teardown.
//
//   pnpm run heavy --label "KAI-091 QA" -- pnpm exec node apps/desktop/test/live/kai091-qa/run.mjs [options]
//
// Options:
//   --tag <t>          run tag (default <yyyymmdd-HHMMSS>-<sha7>)
//   --out <dir>        evidence folder (default: FQ tasks/KAI-091/evidence/qa/<tag>)
//   --host-bin <path>  kairos-pty release binary (default: the cached build whose Rust sources match HEAD)
//   --port <n>         probe Vite port (default: the first free port in 5240-5299)
//   --no-build         skip `pnpm run build` (the tree must already be built)
//   --no-stage         run kairos-term from the worktree instead of a staged copy under ~/Library/Caches
//   --no-app           infrastructure dry run: build, throwaway, seed, teardown; no tauri dev
//   --flows <a,b>      run only these flow ids (launch always runs)
//
// KAI-174's drop-* flows (file drops on the New task and New Agent sheets, Queue chat, an agent
// terminal, and Review) build the app with the cargo feature `probe`, whose KAIROS_PROBE_DROPS
// feed turns lines this script writes into the native drop events wry reports. For example:
//   pnpm run heavy --label "KAI-174 drops" -- pnpm exec node apps/desktop/test/live/kai091-qa/run.mjs --flows drop-new-task,drop-new-agent,drop-qchat,drop-terminal,drop-review,drop-prototype --out <dir>
//
// Never touches the installed kairosd: the daemon and host are launchd units
// with test labels under /tmp/kai091-qa-<hhmmss> (socket path well under 100
// bytes), and teardown boots them out, deletes the root, and checks that no
// throwaway, app, Vite, or agent process is left. See README.md.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { crc32, deflateSync } from "node:zlib";
import { ksp } from "@kairos/ksp";
import { stageRuntime } from "../../../../../scripts/cli-runtime.mjs";
import { writeReport } from "./report.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../../..");
const desktop = join(repo, "apps", "desktop");
const { values } = parseArgs({
  options: {
    tag: { type: "string" }, out: { type: "string" }, "host-bin": { type: "string" }, port: { type: "string" },
    "no-build": { type: "boolean", default: false }, "no-stage": { type: "boolean", default: false }, "no-app": { type: "boolean", default: false }, flows: { type: "string" },
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...a) => spawnSync("git", a, { cwd: repo, encoding: "utf8" });
const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
const sha = git("rev-parse", "HEAD").stdout.trim();
const tag = values.tag ?? `${stamp}-${sha.slice(0, 7)}`;
const out = resolve(values.out ?? join(homedir(), "Library", "Application Support", "ECC Focus Queue", "tasks", "KAI-091", "evidence", "qa", tag));
/** The first port in 5240-5299 nothing listens on (other agents run their own Vite servers, lane 4 on 5191). */
async function freePort() {
  const { createServer } = await import("node:net");
  for (let p = 5240; p < 5300; p += 1) {
    const ok = await new Promise((r) => { const srv = createServer().once("error", () => r(false)).listen(p, "localhost", () => srv.close(() => r(true))); });
    if (ok) return p;
  }
  throw new Error("no free port in 5240-5299");
}
const port = values.port ? Number(values.port) : await freePort();
const base = `http://localhost:${port}`;
const root = `/tmp/kai091-qa-${stamp.slice(-6)}`;
const marker = `kai091qa-${stamp.slice(-6)}`; // $0 of every seeded agent, so teardown can find leftovers
const scratchRepo = join(homedir(), "Library", "Caches", "kairos", "kai091-qa-repo");
const scratchRepo2 = join(homedir(), "Library", "Caches", "kairos", "kai091-qa-repo2");
const targetDir = process.env.CARGO_TARGET_DIR ?? join(homedir(), "Library", "Caches", "kairos", "cargo-target-tauri");
// kairos-term runs from a staged copy outside ~/Documents: on 2026-11-26 a launchd PTY host's
// model reading the worktree under ~/Documents stalled on TCC (model.hello failed), see README.
const runtimeDir = join(homedir(), "Library", "Caches", "kairos", "kai091-qa-runtime", stamp);
const only = values.flows ? new Set(values.flows.split(",")) : null;
// KAI-174: the drop flows need the probe feature's scripted drop feed and their own fixtures.
const DROP_FLOWS = ["drop-new-task", "drop-new-agent", "drop-qchat", "drop-terminal", "drop-review", "drop-prototype"];
const wantsDrops = only === null || DROP_FLOWS.some((id) => only.has(id));
const dropDir = join(homedir(), "Library", "Caches", "kairos", "kai174-drop");
mkdirSync(out, { recursive: true });

const runLog = join(out, "run.log");
const log = (line) => {
  const entry = `${new Date().toTimeString().slice(0, 8)} ${line}`;
  process.stderr.write(`kai091-qa: ${entry}\n`);
  appendFileSync(runLog, `${entry}\n`);
};

const result = {
  run: { tag, commit: sha, dirty: git("status", "--porcelain").stdout.trim() !== "", branch: git("branch", "--show-current").stdout.trim(), started_at: new Date().toISOString(), root, port, evidence: out, no_app: values["no-app"] },
  steps: [],
  flows: [],
  teardown: null,
};
const save = () => writeFileSync(join(out, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
const step = (name, details) => { result.steps.push({ name, at: new Date().toISOString(), ...details }); save(); log(`${name}: ${JSON.stringify(details).slice(0, 400)}`); };

// --- Screen state and screenshots -------------------------------------------
function screenState(pid) {
  const r = spawnSync("swift", [join(here, "screen-state.swift"), ...(pid ? ["--pid", String(pid)] : [])], { encoding: "utf8", timeout: 120_000 });
  try { return JSON.parse(r.stdout); } catch { return { locked: null, error: (r.stderr || r.stdout || "").slice(0, 300), windows: [] }; }
}
let appWindow = null;
async function findWindow(pid, ms = 60_000) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    last = screenState(pid);
    const w = (last.windows ?? []).filter((x) => x.layer === 0 && x.width >= 300 && x.height >= 200).sort((a, b) => Number(b.onscreen) - Number(a.onscreen))[0];
    if (w?.onscreen) return { window: w, locked: last.locked };
    await sleep(1_000);
  }
  return { window: (last?.windows ?? []).find((x) => x.layer === 0) ?? null, locked: last?.locked ?? null, onscreen: false };
}
const shots = [];
async function screenshot(name) {
  const state = screenState(app?.pid);
  const w = (state.windows ?? []).filter((x) => x.layer === 0 && x.width >= 300).sort((a, b) => Number(b.onscreen) - Number(a.onscreen))[0] ?? appWindow;
  const file = join(out, `${String(shots.length + 1).padStart(2, "0")}-${name}.png`);
  if (!w) { shots.push({ name, file: null, locked: state.locked, error: "no app window" }); return null; }
  let r = spawnSync("screencapture", ["-x", "-o", "-l", String(w.id), file], { encoding: "utf8" });
  // "could not create image from window" happens now and then with the screen unlocked: retry once.
  if (r.status !== 0) { await sleep(400); r = spawnSync("screencapture", ["-x", "-o", "-l", String(w.id), file], { encoding: "utf8" }); }
  const entry = { name, file: r.status === 0 && existsSync(file) ? file : null, window: w.id, onscreen: w.onscreen, locked: state.locked, at: new Date().toISOString(), ...(r.status !== 0 ? { error: r.stderr.trim() } : {}) };
  shots.push(entry);
  result.screenshots = shots;
  save();
  return entry.file;
}

// --- Probes (dev-probe.ts and this lane's qa-probe.js) -----------------------
async function post(path, command, ms = 10_000) {
  const res = await fetch(`${base}${path}`, { method: "POST", body: JSON.stringify(command), signal: AbortSignal.timeout(ms + 2_000) });
  const body = await res.json();
  if (!res.ok) throw new Error(`${path} ${command.op}: ${JSON.stringify(body)}`);
  return body;
}
/**
 * KAI-107: the Supervise multiplexer shows several terminals at once, so terminal
 * ops name the session openAgent last opened (dev-probe.ts falls back to the
 * most recently mounted view when none is named).
 */
let currentSession;
const TERMINAL_OPS = new Set(["terminal", "grid", "type", "keys", "mouse"]);
const probe = (op, extra = {}) => post("/__kairos_probe", { op, ...(TERMINAL_OPS.has(op) && currentSession !== undefined && extra.session === undefined ? { session: currentSession } : {}), ...extra });
const qa = (op, extra = {}) => post("/__kairos_qa", { op, ...extra });
async function until(what, check, ms = 20_000, every = 250) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check().catch(() => null);
    if (value) return value;
    // Someone at the Mac can close the test window, which ends the app: say so at once.
    if (app && !alive(app.pid)) throw new Error(`the test app is gone (was its window closed?) while waiting for ${what}`);
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(every);
  }
}
async function gridLines() {
  const g = await probe("grid");
  if (!g.grid) return { seq: null, lines: [] };
  return { seq: g.appliedSeq, ready: g.ready, lines: g.grid.lines.map((l) => l.map((c) => c.chars || " ").join("").trimEnd()) };
}

// --- KSP on the throwaway ---------------------------------------------------
let support = null;
async function kspCall(type, body) {
  const token = readFileSync(join(support, "run", "ksp.token"), "utf8").trim();
  const client = await ksp.KspClient.connect(join(support, "run", "ksp.sock"), { timeoutMs: 10_000, onEvent: () => {} });
  try {
    const hello = await client.hello({ token, role: "desktop", capabilities: [], client: { name: "kai091-qa", version: "0" } });
    if (!hello.ok) throw new Error(`hello: ${hello.error.code}`);
    const r = await client.request(type, body);
    return r.ok ? { ok: true, body: r.body } : { ok: false, code: r.error.code, message: r.error.message, details: r.error.details };
  } finally { client.close(); }
}
const uuid7 = () => {
  const b = Buffer.from(randomUUID().replaceAll("-", ""), "hex");
  const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i += 1) b[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const cliEnv = () => ({ ...process.env, KAIROS_SUPPORT: support });
function cli(...args) {
  const r = spawnSync(process.execPath, [join(repo, "apps", "cli", "dist", "main.js"), ...args], { encoding: "utf8", env: cliEnv(), cwd: repo });
  let parsed = null;
  try { parsed = JSON.parse(r.stdout); } catch { /* not json */ }
  const body = parsed?.response?.body ?? parsed?.body ?? null;
  if (r.status !== 0 || body === null) throw new Error(`kairos ${args.slice(0, 3).join(" ")} failed (${r.status}): ${(r.stderr || r.stdout).slice(0, 400)}`);
  return body;
}
async function taskById(taskId) {
  const r = await kspCall("task.get", { task_id: taskId });
  return r.ok ? r.body.task : null;
}
async function allTasks(projectId) {
  const r = await kspCall("task.list", { project_id: projectId, cursor: null, limit: 200 });
  return r.ok ? r.body.tasks : [];
}
async function sessions() {
  const r = await kspCall("session.list", { cursor: null, limit: 200 });
  return r.ok ? r.body.sessions ?? [] : [];
}

// --- Build, throwaway, seed --------------------------------------------------
function hostBinary() {
  if (values["host-bin"]) return { path: values["host-bin"], source: "--host-bin" };
  const cache = join(homedir(), "Library", "Caches", "kairos", "kairos-pty-release");
  for (const dir of existsSync(cache) ? readdirSync(cache) : []) {
    const bin = join(cache, dir, "kairos-pty");
    if (!/^[0-9a-f]{7,40}$/.test(dir) || !existsSync(bin)) continue;
    if (git("cat-file", "-e", `${dir}^{commit}`).status !== 0) continue;
    if (git("diff", "--quiet", dir, "HEAD", "--", "services/kairos-pty/rust", "Cargo.toml", "Cargo.lock").status === 0) return { path: bin, source: `cache ${dir} (Rust sources match HEAD)` };
  }
  return null;
}

function makeScratchRepo(dir, files) {
  if (!dir.endsWith("/Library/Caches/kairos/kai091-qa-repo") && !dir.endsWith("/Library/Caches/kairos/kai091-qa-repo2")) throw new Error(`refusing scratch repo ${dir}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const g = (...a) => { const r = spawnSync("git", a, { cwd: dir, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); };
  g("init", "-q", "-b", "main");
  g("add", "-A");
  g("-c", "user.name=Kairos QA", "-c", "user.email=qa@kairos.invalid", "commit", "-q", "-m", "KAI-091 QA scratch repository");
}

const seed = { titles: {}, tasks: {}, agents: {}, plan: null };
async function seedProject() {
  makeScratchRepo(scratchRepo, {
    "README.md": "# KAI-091 QA scratch repository\n\nThrowaway repository for the real-app QA run.\n",
    "notes.txt": "notes seed line\n",
    "src/hello.js": "export const hello = () => \"hello from the QA repo\";\n",
  });
  makeScratchRepo(scratchRepo2, { "README.md": "# KAI-091 QA second repository\n" });
  const project = cli("project", "create", "--name", "KAI-091 QA", "--json");
  seed.project = project.project_id;
  const repoAdded = cli("project", "add-repository", project.project_id, "--path", scratchRepo, "--json");
  seed.repository = repoAdded.repository_id;
  seed.titles = { alpha: "QA alpha: clock agent", beta: "QA beta: echo agent", gamma: "QA gamma: plan and files" };
  for (const [k, title] of Object.entries(seed.titles)) seed.tasks[k] = cli("task", "create", "--project", project.project_id, "--title", title, "--json").task_id;
  // Lane 1 fields; recorded either way (task.update lands with lane 1).
  const upd = await kspCall("task.update", { command_id: uuid7(), task_id: seed.tasks.alpha, expected_revision: (await taskById(seed.tasks.alpha))?.revision ?? 1, summary: "What: a clock agent. Why: live output. How: date every second.", priority: "high" });
  seed.task_update = upd.ok ? "ok" : `${upd.code}: ${upd.message ?? ""}`;
  const launch = (taskKey, script) => cli("session", "create", "--task", seed.tasks[taskKey], "--provider", "generic", "--cols", "100", "--rows", "30", "--json", "--", "/bin/sh", "-c", script, marker);
  seed.agents.clock = launch("alpha", "while :; do date; sleep 1; done");
  seed.agents.echo = launch("beta", "echo echo-agent ready; while IFS= read -r line; do echo \"got: $line\"; done");
  // KAI-174: a program that turns on bracketed paste (as Claude Code does) and shows the bytes it reads.
  if (wantsDrops) seed.agents.bracket = launch("alpha", "echo bracket-agent ready; printf '\\033[?2004h'; exec cat -v");
  // Lane 2: a plan document in gamma's task context folder.
  seed.planMarker = `QA plan marker ${stamp.slice(-6)}`;
  // Task creation writes a plan.md already, so save over the revision on disk (null means "must not exist").
  const planRoot = { kind: "task", task_id: seed.tasks.gamma };
  const existing = await kspCall("file.read", { root: planRoot, path: "plan.md" });
  seed.plan_existing = existing.ok ? { bytes: existing.body.bytes, disk_revision: existing.body.disk_revision } : existing.code;
  const plan = await kspCall("file.save", { command_id: uuid7(), root: planRoot, path: "plan.md", text: `# ${seed.planMarker}\n\n- first bullet\n- second bullet\n\n\`\`\`\ncode block\n\`\`\`\n`, expected_disk_revision: existing.ok ? existing.body.disk_revision : null });
  seed.plan = plan.ok ? "ok" : `${plan.code}: ${plan.message ?? ""}`;
  const read = await kspCall("file.read", { root: { kind: "workspace", agent_id: seed.agents.clock.agent_id }, path: "notes.txt" });
  seed.file_read = read.ok ? `ok (${read.body.tier}, ${read.body.bytes} bytes, ${read.body.disk_revision.slice(0, 15)}…)` : `${read.code}: ${read.message ?? ""}`;
  const updated = await taskById(seed.tasks.alpha);
  seed.task_update_applied = updated ? { priority: updated.priority ?? null, summary: updated.summary ?? null, revision: updated.revision } : null;
  await until("both agents running", async () => (await sessions()).filter((s) => s.state === "running").length >= 2, 20_000);
}

// --- The app -------------------------------------------------------------------
let vite = null;
let tauri = null;
let app = null; // { pid }
const WINDOW = { label: "workbench", title: "Kairos automated test (closes by itself)", width: 1280, height: 800, minWidth: 640, minHeight: 400, visible: false, create: false, backgroundThrottling: "disabled" };
function appEnv() {
  return { ...process.env, KAIROS_SUPPORT: support, CARGO_TARGET_DIR: targetDir, KAIROS_PROBE_OUT: join(out, "probe.jsonl"), KAI091_QA_PORT: String(port), ...(wantsDrops ? { KAIROS_PROBE_DROPS: dropFeed } : {}) };
}
async function startVite() {
  const busy = await fetch(`${base}/`).then(() => true, () => false);
  if (busy) throw new Error(`port ${port} is already serving; pick another --port`);
  vite = spawn("pnpm", ["exec", "vite", "--config", "test/live/kai091-qa/vite.qa.config.mjs"], { cwd: desktop, env: appEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
  vite.stdout.on("data", (d) => appendFileSync(join(out, "vite.log"), d));
  vite.stderr.on("data", (d) => appendFileSync(join(out, "vite.log"), d));
  await until("vite", async () => (await fetch(`${base}/`)).ok, 60_000);
}
function descendants(pid) {
  const rows = spawnSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
  const found = [];
  const walk = (p) => { for (const r of rows) if (r.ppid === p) { found.push(r); walk(r.pid); } };
  walk(pid);
  return found;
}
function touchSrcTauri() {
  spawnSync("bash", ["-c", "find apps/desktop/src-tauri -type f -exec touch {} +"], { cwd: repo });
}
async function launchApp(label) {
  touchSrcTauri(); // project rule: before every cargo or tauri command on src-tauri
  const conf = JSON.parse(readFileSync(join(desktop, "src-tauri", "tauri.conf.json"), "utf8"));
  const devCsp = String(conf.app.security.devCsp ?? "").replaceAll("ws://localhost:5173", `ws://localhost:${port}`);
  // Its own identifier: the single-instance plugin (src-tauri/src/lib.rs) hands a launch with the
  // installed app's identifier to a running ~/Applications/Kairos.app, and the dev app exits 0 at once.
  const config = JSON.stringify({ identifier: "io.github.shatoshinakamoto.kairos-fork.kai091qa", build: { beforeDevCommand: "", devUrl: `${base}` }, app: { windows: [WINDOW], security: { devCsp } } });
  const t0 = Date.now();
  tauri = spawn("pnpm", ["exec", "tauri", "dev", ...(wantsDrops ? ["--features", "probe"] : []), "--config", config], { cwd: desktop, env: appEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true });
  tauri.stdout.on("data", (d) => appendFileSync(join(out, "tauri-dev.log"), d));
  tauri.stderr.on("data", (d) => appendFileSync(join(out, "tauri-dev.log"), d));
  const exited = new Promise((r) => tauri.once("exit", (code) => r(code)));
  // First launch compiles Rust: allow 25 minutes.
  await Promise.race([
    until("the app answers the QA probe", async () => (await qa("snapshot", { chars: 200 })) !== null, 25 * 60_000, 1_000),
    exited.then((code) => { throw new Error(`tauri dev exited (${code}) before the app answered; see tauri-dev.log`); }),
  ]);
  const proc = await until("app process", async () => descendants(tauri.pid).find((p) => { const exe = p.command.split(" ")[0]; return /\/debug\/[^/]+$/.test(exe) && !/^(cargo|rustc)$/.test(exe.split("/").at(-1)); }) ?? null, 30_000);
  app = { pid: proc.pid, command: proc.command };
  const w = await findWindow(app.pid);
  appWindow = w.window;
  step(`app up (${label})`, { pid: app.pid, command: app.command, seconds: Math.round((Date.now() - t0) / 1000), window: appWindow, window_onscreen: w.window?.onscreen ?? false, locked: w.locked });
  // The first-run walkthrough (KAI-095, after this harness's last full pass) opens a modal over
  // the workbench that takes focus; the flows test the app under it, so skip the tour.
  const tour = await until("first-run walkthrough", async () => { const c = await qa("click", { selector: "button", exact: "Skip" }); return c.clicked ? c : null; }, 8_000).catch(() => null);
  step(`walkthrough (${label})`, { skipped: tour !== null });
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function stopApp() {
  if (app && alive(app.pid)) {
    process.kill(app.pid, "SIGTERM");
    await until("app exit", async () => !alive(app.pid), 15_000).catch(() => { try { process.kill(app.pid, "SIGKILL"); } catch { /* gone */ } });
  }
  if (tauri) { try { process.kill(-tauri.pid, "SIGTERM"); } catch { /* gone */ } }
  await sleep(1_000);
  if (tauri) { try { process.kill(-tauri.pid, "SIGKILL"); } catch { /* gone */ } }
  app = null;
  tauri = null;
}

// --- Flows -------------------------------------------------------------------
async function flow(id, criteria, title, fn) {
  if (only && id !== "launch" && !only.has(id)) return;
  const rec = { id, criteria, title, status: "not-run", reason: "", evidence: [], checks: {}, started_at: new Date().toISOString() };
  log(`flow ${id}: start`);
  try { await fn(rec); } catch (error) { rec.status = "fail"; rec.reason = `${rec.reason ? `${rec.reason}; ` : ""}${error.message}`; }
  if (rec.status === "fail") {
    // A hidden or minimized window stops drawing, and then tabs do not switch (seen 2026-12-15).
    const page = await qa("snapshot", { chars: 1 }).catch(() => null);
    if (page?.visibility === "hidden") rec.reason = `${rec.reason} (the test window was hidden, so the page had stopped drawing)`;
    // What the window showed and what the terminal view saw, for a cold reader.
    const report = await probe("report").catch((e) => ({ text: String(e) }));
    const terminal = await probe("terminal").catch((e) => ({ error: String(e) }));
    delete terminal.grid;
    rec.diagnostics = {
      pane_text: String(report.text ?? "").slice(-1_500),
      buttons: report.buttons,
      terminal,
      port_log: (await probe("portlog").catch(() => ({ log: [] }))).log.slice(-20),
      sent: (await probe("sent").catch(() => ({}))).sentKinds,
    };
    await shot(rec, `${id}-failure`).catch(() => null);
  }
  rec.finished_at = new Date().toISOString();
  result.flows.push(rec);
  save();
  log(`flow ${id}: ${rec.status.toUpperCase()} ${rec.reason}`);
}
const shot = async (rec, name) => { const f = await screenshot(name); if (f) rec.evidence.push(f); return f; };
const passIf = (rec, ok, reason) => { rec.status = ok ? "pass" : "fail"; if (!ok || reason) rec.reason = reason ?? rec.reason; };
const notRun = (rec, reason) => { rec.status = "not-run"; rec.reason = reason; };

const card = (key) => `[data-task-id="${seed.tasks[key]}"]`;
/** Clicks a work-mode radio and waits for it to be checked. */
async function setMode(label) {
  const r = await qa("click", { selector: "[aria-label='Work mode'] [role=radio]", exact: label });
  await until(`${label} mode`, async () => (await qa("count", { selector: "[aria-label='Work mode'] [role=radio][aria-checked=true]", exact: label })).count === 1, 5_000).catch(() => null);
  await sleep(500);
  return r.clicked === true;
}
/** Clicks an item in the open fixed-position rail menu (Menu.tsx renders role=menu outside the card). */
const menuPick = (re) => qa("click", { selector: "[role=menu] [role=menuitemcheckbox], [role=menu] button", re });

/** Opens an agent's terminal from its row in the task card (expanding the Agents disclosure when needed). */
async function openAgent(agentId, taskKey, sessionId) {
  let c = await qa("click", { selector: `[data-agent-id="${agentId}"]` });
  if (!c.clicked && taskKey) {
    await qa("click", { selector: `${card(taskKey)} .fq-agents-toggle` });
    await sleep(300);
    c = await qa("click", { selector: `[data-agent-id="${agentId}"]` });
  }
  if (!c.clicked) throw new Error(`no control opens agent ${agentId}`);
  if (sessionId !== undefined) currentSession = sessionId;
  // The dev probe tracks the most recently mounted terminal view. Re-activating an existing tab
  // does not remount, so accept either the probe on this session or the visible tab of this task.
  const title = taskKey ? seed.titles[taskKey] : null;
  await until(`terminal for ${agentId} ready`, async () => {
    const t = await probe("terminal");
    if (t.ready === true && t.key?.session_id && (sessionId === undefined || t.key.session_id === sessionId)) return t;
    if (title === null) return null;
    const v = await qa("visibleTerminals");
    return v.activeTabs.some((x) => x.includes(title)) && v.terminals.some((rows) => rows.length > 0) ? v : null;
  }, 30_000);
  return c;
}

/** A KSP view on a session that records every terminal.resized event and the snapshot's dimensions. */
async function resizeWatcher(sessionId) {
  const token = readFileSync(join(support, "run", "ksp.token"), "utf8").trim();
  const events = [];
  const client = await ksp.KspClient.connect(join(support, "run", "ksp.sock"), { timeoutMs: 10_000, onEvent: (e) => { const s = JSON.stringify(e); if (s.includes("resize")) events.push({ at: Date.now(), event: e }); }, onBinary: () => {} });
  const hello = await client.hello({ token, role: "desktop", capabilities: ["terminal.stream"], client: { name: "kai091-qa-resize", version: "0" } });
  if (!hello.ok) { client.close(); throw new Error(`hello: ${hello.error.code}`); }
  const attach = await client.request("session.attach", { session_id: sessionId, runtime_epoch: 1, after_seq: null, view_id: uuid7() });
  const dims = attach.ok ? { cols: attach.body.snapshot?.cols, rows: attach.body.snapshot?.rows } : { error: attach.error.code };
  return { events, dims, close: () => client.close() };
}
async function sessionDims(sessionId) {
  const w = await resizeWatcher(sessionId);
  w.close();
  return w.dims;
}
const dimsOf = (e) => { const b = e.event?.body ?? e.event ?? {}; return { cols: b.cols ?? b.size?.cols ?? null, rows: b.rows ?? b.size?.rows ?? null }; };

// --- KAI-174 file drops --------------------------------------------------------
// Nothing here can post a real Finder drag (no Accessibility access), so the probe build's
// KAIROS_PROBE_DROPS feed (src-tauri/src/drops.rs, probe module) plays each line written below on
// the app's own view as AppKit plays a Finder drag (src-tauri/src/drops_native_probe.rs): a real
// pasteboard, wry's capture, Tauri's event, the grants, the channel, the renderer's router, and
// every surface run for real. Only the mouse and Finder are not. Each step's answer from the view
// comes back in drops.native.jsonl.
const dropFeed = join(out, "drops.jsonl");
const dropAnswers = join(out, "drops.native.jsonl");
/** What the view under the last played drop answered: its class, and whether it took the files. */
const nativeAnswers = () => (existsSync(dropAnswers) ? readFileSync(dropAnswers, "utf8").trim().split("\n").filter((l) => l !== "").map((l) => JSON.parse(l)) : []);
const lastNativeDrop = () => nativeAnswers().filter((l) => l.step === "drop").at(-1) ?? null;
/** Plays one step and waits for the view's answer, then for the page to act on it. */
async function playDrop(event) {
  const before = nativeAnswers().length;
  feedDrop(event);
  await until(`the view's answer to ${event.kind}`, async () => nativeAnswers().length > before, 5_000, 50);
  await sleep(150);
}
const drops = {};
/** A real RGB PNG (a gradient), so the viewer has something to decode. */
function pngBytes(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) raw.set([x * 4, y * 5, 160], y * row + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** Files outside every project root, with names that need quoting and escaping. */
function makeDropFixtures() {
  rmSync(dropDir, { recursive: true, force: true });
  mkdirSync(dropDir, { recursive: true });
  drops.dir = dropDir;
  drops.png = join(dropDir, "shot one.png");
  writeFileSync(drops.png, pngBytes(64, 48));
  drops.marker = `KAI-174 dropped marker ${stamp.slice(-6)}`;
  drops.md = join(dropDir, "notes (draft).md");
  writeFileSync(drops.md, `# ${drops.marker}\n\n- dropped bullet one\n- dropped bullet two\n\n\`\`\`\ndropped code\n\`\`\`\n`);
  // A page with a script that builds part of it, an event handler, and formatting worth keeping.
  drops.html = join(dropDir, "mock page.html");
  drops.htmlText = `<!doctype html>\n<!-- kept -->\n<html lang="en">\n<head>\n  <meta charset="utf-8">\n  <title>${drops.marker}</title>\n  <style>\n    h1 { color: rgb(20, 60, 160); }\n  </style>\n</head>\n<body>\n  <h1 id="title">Dropped page</h1>\n  <button onclick="document.title = 'clicked'">Press</button>\n  <ul id="list"></ul>\n  <script>\n    for (const n of [1, 2, 3]) document.getElementById("list").append(Object.assign(document.createElement("li"), { textContent: "built " + n }));\n  </script>\n</body>\n</html>\n`;
  writeFileSync(drops.html, drops.htmlText);
  drops.outside = join(scratchRepo, "README.md"); // exists, never dropped: the shell must refuse it
  drops.child = join(dropDir, "inside.txt"); // inside the folder the review flow drops, never dropped itself
  writeFileSync(drops.child, "inside the dropped folder\n");
}
// Expected text, written out independently of the renderer's file-drop/text.ts.
const shellWord = (p) => p.replace(/[^A-Za-z0-9_\-./:@%+,=]/g, (c) => `\\${c}`);
const promptWord = (p) => (/[\s"]/.test(p) ? `"${p}"` : p);
const feedDrop = (event) => appendFileSync(dropFeed, `${JSON.stringify(event)}\n`);
/**
 * Drags `paths` over `target` (a qa find command) as Finder would: enter, then over at
 * candidate points until the highlight names `want`, a screenshot, then drop there.
 */
async function dropOnto(rec, name, target, paths, want) {
  const box = await qa("rect", target);
  if (!box.found) throw new Error(`no drop target ${JSON.stringify(target)}`);
  const at = (fx, fy) => ({ x: Math.round(box.x + box.width * fx), y: Math.round(box.y + box.height * fy) });
  const points = [at(0.5, 0.5), at(0.5, 0.25), at(0.25, 0.5), at(0.75, 0.5), at(0.5, 0.75), at(0.25, 0.25), at(0.75, 0.75)];
  await playDrop({ kind: "enter", paths, x: Math.max(1, points[0].x - 30), y: Math.max(1, points[0].y - 30) });
  let point = points[0];
  let hover = null;
  for (const p of points) {
    await playDrop({ kind: "over", ...p }); // Else the highlight read below is the last point's.
    hover = await until("drop highlight", async () => { const s = await qa("dropState"); return s.overlay !== null && s.overlay.label !== "" ? s : null; }, 3_000).catch(() => qa("dropState"));
    point = p;
    if (hover.overlay?.label === want) break;
  }
  await shot(rec, `${name}-hover`);
  await playDrop({ kind: "drop", paths, ...point });
  await sleep(500);
  const after = await qa("dropState");
  const native = lastNativeDrop();
  return { native, target: { tag: box.tag, cls: box.cls, width: Math.round(box.width), height: Math.round(box.height) }, point, hover, highlighted: hover?.overlay?.label === want, cleared: !after.fileDrag && after.overlay === null && after.over.length === 0 };
}
/** files/PageView.tsx pageKey, written out again so the harness needs no built renderer. */
function pageKey(path) {
  let a = 0x811c9dc5, b = 0x01000193;
  for (let i = 0; i < path.length; i += 1) {
    a = Math.imul(a ^ path.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b + path.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`.slice(0, 12);
}
const fieldValue = async (selector) => (await qa("values", { selector })).values[0] ?? null;

async function dropFlows() {
  if (!wantsDrops) return;
  makeDropFixtures();
  step("drop fixtures", { dir: drops.dir, png: drops.png, md: drops.md, feed: dropFeed });
  const both = [drops.png, drops.md];
  const promptWant = (before) => `${before} ${promptWord(drops.png)} ${promptWord(drops.md)} `;
  await until("gamma's card", async () => (await qa("count", { selector: card("gamma") })).count > 0, 30_000);

  await flow("drop-new-task", ["KAI-174 1"], "Files dropped on the New task sheet add their paths to the prompt", async (rec) => {
    const open = await qa("click", { selector: "[aria-label='New task']" });
    if (!open.clicked) { notRun(rec, "no New task control"); return; }
    const field = "[role=dialog] textarea[aria-label='Task prompt']";
    await until("New task sheet", async () => (await qa("count", { selector: field })).count > 0, 5_000);
    await qa("fill", { selector: field, value: "Look at" });
    rec.checks.drop = await dropOnto(rec, "new-task", { selector: "[role=dialog]" }, both, "Add to the prompt");
    const got = await until("prompt holds the paths", async () => { const v = await fieldValue(field); return v?.value.includes(drops.png) ? v : null; }, 3_000).catch(() => fieldValue(field));
    rec.checks.prompt = got;
    rec.checks.want = promptWant("Look at");
    await shot(rec, "new-task-dropped");
    await qa("click", { selector: "[role=dialog] button", exact: "Cancel" });
    const ok = rec.checks.drop.highlighted && rec.checks.drop.cleared && got?.value === rec.checks.want;
    passIf(rec, ok, ok ? "" : `highlight ${rec.checks.drop.hover?.overlay?.label ?? "none"}, cleared ${rec.checks.drop.cleared}, prompt ${JSON.stringify(got?.value)}`);
  });

  await flow("drop-new-agent", ["KAI-174 1"], "Files dropped on the New Agent sheet add their paths to the prompt", async (rec) => {
    const button = { selector: `${card("gamma")} .fq-split-main` };
    let open = await qa("click", button);
    if (!open.clicked) { await qa("click", { selector: `${card("gamma")} .fq-agents-toggle` }); await sleep(300); open = await qa("click", button); }
    if (!open.clicked) { notRun(rec, "no New Agent button on the task card"); return; }
    const field = "[role=dialog] textarea[aria-label='Agent prompt']";
    await until("New Agent sheet", async () => (await qa("count", { selector: field })).count > 0, 5_000);
    await qa("fill", { selector: field, value: "Look at" });
    rec.checks.drop = await dropOnto(rec, "new-agent", { selector: "[role=dialog]" }, both, "Add to the prompt");
    const got = await until("prompt holds the paths", async () => { const v = await fieldValue(field); return v?.value.includes(drops.png) ? v : null; }, 3_000).catch(() => fieldValue(field));
    rec.checks.prompt = got;
    rec.checks.want = promptWant("Look at");
    await shot(rec, "new-agent-dropped");
    await qa("click", { selector: "[role=dialog] button", exact: "Cancel" });
    const ok = rec.checks.drop.highlighted && rec.checks.drop.cleared && got?.value === rec.checks.want;
    passIf(rec, ok, ok ? "" : `highlight ${rec.checks.drop.hover?.overlay?.label ?? "none"}, cleared ${rec.checks.drop.cleared}, prompt ${JSON.stringify(got?.value)}`);
  });

  await flow("drop-qchat", ["KAI-174 2"], "A file dropped on Queue chat adds its path to the message", async (rec) => {
    const open = await qa("click", { selector: "[role=tab]", exact: "QChat" });
    if (!open.clicked) { notRun(rec, "no QChat tab"); return; }
    const field = ".qchat-composer textarea";
    await until("Queue chat composer", async () => (await qa("count", { selector: field })).count > 0, 10_000);
    await qa("fill", { selector: field, value: "" });
    rec.checks.drop = await dropOnto(rec, "qchat", { selector: ".qchat" }, [drops.png], "Add to the message");
    const got = await until("composer holds the path", async () => { const v = await fieldValue(field); return v?.value.includes(drops.png) ? v : null; }, 3_000).catch(() => fieldValue(field));
    rec.checks.composer = got;
    rec.checks.want = `${promptWord(drops.png)} `;
    await shot(rec, "qchat-dropped");
    await qa("fill", { selector: field, value: "" }); // the draft persists per conversation
    await qa("click", { selector: "[aria-label='Back to the task queue']" });
    const ok = rec.checks.drop.highlighted && rec.checks.drop.cleared && got?.value === rec.checks.want;
    passIf(rec, ok, ok ? "" : `highlight ${rec.checks.drop.hover?.overlay?.label ?? "none"}, cleared ${rec.checks.drop.cleared}, composer ${JSON.stringify(got?.value)}`);
  });

  await flow("drop-terminal", ["KAI-174 3"], "A file dropped on an agent terminal pastes its escaped path; bracketed when the program asks", async (rec) => {
    const terminal = async (agent, banner) => {
      const byText = await qa("rect", { selector: ".terminal-wrap", text: banner });
      rec.checks[`target_${banner.split("-")[0]}`] = byText.found ? "by text" : "by tile";
      return byText.found ? { selector: ".terminal-wrap", text: banner } : { selector: `.sv-tile[data-agent="${agent.agent_id}"] .terminal-wrap` };
    };
    // What a session's view holds: rows, lease, focus, and its visible lines.
    const view = async (session) => {
      const t = await probe("terminal", { session });
      return t.ready === undefined ? null : { ready: t.ready, rows: t.rows, cols: t.cols, leaseHeld: t.leaseHeld, focused: t.focused, lines: (t.grid ?? []).filter((l) => l.trim() !== "").slice(-8) };
    };
    // A plain line reader: the shell word arrives as typed text.
    await openAgent(seed.agents.echo.agent_id, "beta", seed.agents.echo.session_id);
    rec.checks.supervise_pane = (await qa("count", { selector: `.sv-tile[data-agent="${seed.agents.echo.agent_id}"] .terminal-wrap` })).count;
    rec.checks.echo_drop = await dropOnto(rec, "terminal-echo", await terminal(seed.agents.echo, "echo-agent ready"), [drops.png], "Paste path into the terminal");
    const word = shellWord(drops.png);
    rec.checks.echo_typed = await until("path on the prompt line", async () => (await gridLines()).lines.find((l) => l.includes(word)) ?? null, 5_000).catch(() => null);
    await until("lease held", async () => (await probe("terminal")).leaseHeld === true, 10_000).catch(() => null);
    await probe("type", { text: "\r" });
    rec.checks.echo_got = await until("the agent read the path", async () => (await gridLines()).lines.find((l) => l.includes(`got: ${word}`)) ?? null, 10_000).catch(() => null);
    await shot(rec, "terminal-echo-dropped");
    // A program with bracketed paste on (as Claude Code turns on): the paste arrives wrapped.
    await openAgent(seed.agents.bracket.agent_id, "alpha", seed.agents.bracket.session_id);
    rec.checks.bracket_drop = await dropOnto(rec, "terminal-bracket", await terminal(seed.agents.bracket, "bracket-agent ready"), [drops.md], "Paste path into the terminal");
    await until("lease held", async () => (await probe("terminal")).leaseHeld === true, 10_000).catch(() => null);
    await probe("type", { text: "\r" });
    const wrapped = `^[[200~${shellWord(drops.md)} ^[[201~`;
    rec.checks.bracket_want = wrapped;
    // The pasted line is longer than the view is wide: rejoin rows that fill the width (xterm
    // wrapped them) before looking for it.
    const logical = (t) => { const out = []; let cur = ""; for (const row of t.grid ?? []) { cur += row; if (row.length < t.cols) { out.push(cur); cur = ""; } } if (cur !== "") out.push(cur); return out; };
    rec.checks.bracket_got = await until("cat -v shows the bracketed paste", async () => logical(await probe("terminal", { session: seed.agents.bracket.session_id })).find((l) => l.includes(wrapped)) ?? null, 10_000).catch(async () => (await gridLines()).lines.slice(-6));
    if (typeof rec.checks.bracket_got !== "string") rec.checks.views = { bracket: await view(seed.agents.bracket.session_id), clock: await view(seed.agents.clock.session_id) };
    await shot(rec, "terminal-bracket-dropped");
    const echoOk = rec.checks.echo_drop.highlighted && rec.checks.echo_drop.cleared && typeof rec.checks.echo_got === "string";
    const bracketOk = rec.checks.bracket_drop.highlighted && typeof rec.checks.bracket_got === "string";
    passIf(rec, echoOk && bracketOk, echoOk && bracketOk ? "" : `echo: highlight ${rec.checks.echo_drop.hover?.overlay?.label ?? "none"}, got ${JSON.stringify(rec.checks.echo_got)}; bracket: highlight ${rec.checks.bracket_drop.hover?.overlay?.label ?? "none"}, got ${JSON.stringify(rec.checks.bracket_got)}`);
  });

  await flow("drop-review", ["KAI-174 4", "KAI-174 5"], "Files dropped on Review render there and save in place once edited; the shell touches only dropped paths", async (rec) => {
    const before = (await qa("text", { selector: "[aria-label='Work mode'] [role=radio][aria-checked=true]" })).texts[0] ?? null;
    rec.checks.mode_before = before;
    if (!(await setMode("Review"))) { notRun(rec, "no Review mode control"); return; }
    rec.checks.drop = await dropOnto(rec, "review", { selector: ".wb" }, both, "Open in Review");
    const tabs = async () => (await qa("snapshot")).tabs.map((t) => t.text);
    rec.checks.tabs = await until("both viewers open", async () => { const t = await tabs(); return t.some((x) => x.includes("shot one.png")) && t.some((x) => x.includes("notes (draft).md")) ? t : null; }, 10_000).catch(() => tabs());
    await qa("click", { selector: ".dv-tab", text: "notes (draft).md" });
    // KAI-181: Markdown opens in Live Preview, rendered (no "#") and editable, with no Edit step.
    const rendered_md = async () => (await qa("editors")).editors.find((e) => e.text.includes(drops.marker)) ?? null;
    rec.checks.markdown = await until("Markdown rendered", async () => { const e = await rendered_md(); return e !== null && !e.text.includes("#") && !e.readOnly ? e : null; }, 10_000).catch(rendered_md);
    await shot(rec, "review-markdown");
    await qa("click", { selector: ".dv-tab", text: "shot one.png" });
    rec.checks.image = await until("image decoded", async () => (await qa("images")).images.find((i) => i.naturalWidth === 64 && i.naturalHeight === 48) ?? null, 10_000).catch(async () => (await qa("images")).images);
    await shot(rec, "review-image");
    // A folder is not viewable: the drop says so instead of opening it.
    rec.checks.folder_drop = await dropOnto(rec, "review-folder", { selector: ".wb" }, [drops.dir], "Open in Review");
    rec.checks.folder_note = (await qa("text", { selector: ".wb-banner" })).texts.find((t) => /cannot be viewed/.test(t)) ?? null;
    await shot(rec, "review-folder-note");
    await qa("click", { selector: ".wb-banner button", exact: "Dismiss" });
    // The grant model, through the commands the renderer uses: dropped paths read, others refused.
    rec.checks.stat_dropped = await qa("invoke", { command: "dropped_file_stat", args: { path: drops.png } });
    rec.checks.read_dropped = await qa("invoke", { command: "dropped_file_read", args: { path: drops.png, offset: 0, length: 8 } });
    rec.checks.stat_outside = await qa("invoke", { command: "dropped_file_stat", args: { path: drops.outside } });
    rec.checks.read_outside = await qa("invoke", { command: "dropped_file_read", args: { path: drops.outside, offset: 0, length: 16 } });
    rec.checks.read_relative = await qa("invoke", { command: "dropped_file_read", args: { path: "README.md", offset: 0, length: 16 } });
    rec.checks.read_child_of_dropped_folder = await qa("invoke", { command: "dropped_file_read", args: { path: drops.child, offset: 0, length: 16 } });
    rec.checks.write_outside = await qa("invoke", { command: "dropped_file_write", args: { path: drops.outside, text: "overwritten", expected: null } });
    rec.checks.outside_untouched = !readFileSync(drops.outside, "utf8").includes("overwritten");
    // Typing changes the buffer; Save writes the file where it is.
    await qa("click", { selector: ".dv-tab", text: "notes (draft).md" });
    await sleep(500);
    // The caret moves to the end first: typed in the same turn, the text went in at the top.
    await qa("editorType", { caretOnly: true });
    await sleep(300);
    const line = `edited in place ${stamp.slice(-6)}`;
    rec.checks.typed = await qa("editorType", { text: `\n${line}\n` });
    await sleep(300);
    rec.checks.save_click = await qa("click", { selector: "button", exact: "Save" });
    rec.checks.saved = await until("the dropped file holds the edit", async () => readFileSync(drops.md, "utf8").includes(line) || null, 10_000).catch(() => false);
    rec.checks.disk = readFileSync(drops.md, "utf8");
    rec.checks.kept = rec.checks.disk.startsWith(`# ${drops.marker}\n\n- dropped bullet one\n`);
    await shot(rec, "review-edited-in-place");
    if (before !== null && before !== "Review") await setMode(before);
    const code = (r) => r?.error?.code ?? null;
    const viewers = rec.checks.drop.highlighted && rec.checks.drop.cleared && Array.isArray(rec.checks.tabs) && rec.checks.tabs.some((x) => x.includes("shot one.png")) && rec.checks.tabs.some((x) => x.includes("notes (draft).md"));
    const rendered = rec.checks.markdown !== null && !rec.checks.markdown.text.includes("#") && !Array.isArray(rec.checks.image) && rec.checks.image !== null;
    const grants = code(rec.checks.read_child_of_dropped_folder) === "E_NOT_DROPPED" && rec.checks.stat_dropped.ok && rec.checks.stat_dropped.value?.kind === "file" && rec.checks.read_dropped.value?.bytes === 8
      && code(rec.checks.stat_outside) === "E_NOT_DROPPED" && code(rec.checks.read_outside) === "E_NOT_DROPPED" && code(rec.checks.read_relative) === "E_INVALID_ARGUMENT"
      && code(rec.checks.write_outside) === "E_NOT_DROPPED" && rec.checks.outside_untouched;
    const edited = rec.checks.saved === true && rec.checks.kept;
    const folder = rec.checks.folder_note !== null;
    passIf(rec, viewers && rendered && grants && folder && edited, `viewers ${viewers}, rendered ${rendered}, grants ${grants}, folder note ${folder}, edited in place ${edited}`);
  });

  await flow("drop-prototype", ["KAI-174 6"], "Files dropped on Prototype render there; a page edits in Design and saves in place, its scripts untouched", async (rec) => {
    const modeOf = async () => (await qa("text", { selector: "[aria-label='Work mode'] [role=radio][aria-checked=true]" })).texts[0] ?? null;
    const before = await modeOf();
    if (!(await setMode("Prototype"))) { notRun(rec, "no Prototype mode control"); return; }
    const onDisk = () => readFileSync(drops.html, "utf8");
    rec.checks.drop = await dropOnto(rec, "prototype", { selector: ".wb" }, [drops.html], "Open in Prototype");
    rec.checks.page = await until("the page view", async () => (await qa("count", { selector: ".files-page .cv-stage" })).count === 1 || null, 10_000).catch(() => false);
    rec.checks.mode = await modeOf();
    await sleep(1_500);
    await shot(rec, "prototype-page-running");
    rec.checks.design_click = await qa("click", { selector: "button", exact: "Design" });
    // The surface is a webview of its own, so edits are sent on the channel the inspector uses; its
    // key is the one the panel computes (files/PageView.tsx pageKey).
    const key = pageKey(drops.html);
    const send = (message) => qa("invoke", { command: "preview_canvas_send", args: { key, message } });
    rec.checks.ready = await until("the page answers a selection", async () => { await send({ type: "uc:select", selector: "#title" }); return (await qa("text", { selector: ".cv-inspector-title" })).texts.find((t) => t.startsWith("h1")) ?? null; }, 15_000).catch(() => null);
    rec.checks.styled = await send({ type: "uc:style", property: "color", value: "rgb(200, 30, 30)" });
    rec.checks.dirty = await until("Undo is offered", async () => (await qa("count", { selector: ".cv-edit-bar button:not([disabled])", exact: "Undo" })).count === 1 || null, 5_000).catch(() => false);
    await shot(rec, "prototype-page-design");
    rec.checks.untouched_before_save = onDisk() === drops.htmlText;
    rec.checks.save_click = await qa("click", { selector: "button", exact: "Save" });
    rec.checks.saved = await until("the page holds the edit", async () => /rgb\(200, 30, 30\)/.test(onDisk()) || null, 10_000).catch(() => false);
    rec.checks.disk = onDisk();
    const changed = (a, b) => a.split("\n").filter((l) => !b.split("\n").includes(l));
    rec.checks.lines_removed = changed(drops.htmlText, rec.checks.disk);
    rec.checks.lines_added = changed(rec.checks.disk, drops.htmlText);
    // Dropped right on the page itself: the drag reports on that webview, over the workbench's.
    rec.checks.over_page = await dropOnto(rec, "prototype-over-page", { selector: ".files-page .cv-stage" }, both, "Open in Prototype");
    const tabs = async () => (await qa("snapshot")).tabs.map((t) => t.text);
    rec.checks.tabs = await until("the other files open", async () => { const t = await tabs(); return t.some((x) => x.includes("shot one.png")) && t.some((x) => x.includes("notes (draft).md")) ? t : null; }, 10_000).catch(() => tabs());
    rec.checks.mode_after = await modeOf();
    await qa("click", { selector: ".dv-tab", text: "shot one.png" });
    rec.checks.image = await until("image decoded", async () => (await qa("images")).images.find((i) => i.naturalWidth === 64 && i.naturalHeight === 48) ?? null, 10_000).catch(() => null);
    await shot(rec, "prototype-image");
    if (before !== null && before !== "Prototype") await setMode(before);
    const opened = rec.checks.drop.highlighted && rec.checks.drop.cleared && rec.checks.page === true && rec.checks.mode === "Prototype";
    const edited = rec.checks.ready !== null && rec.checks.untouched_before_save && rec.checks.saved === true;
    const small = rec.checks.lines_removed.length === 1 && rec.checks.lines_added.length === 1 && rec.checks.lines_added[0].includes('id="title"');
    const others = rec.checks.over_page.highlighted && rec.checks.mode_after === "Prototype" && rec.checks.tabs.some((x) => x.includes("shot one.png")) && rec.checks.tabs.some((x) => x.includes("notes (draft).md")) && rec.checks.image !== null;
    passIf(rec, opened && edited && small && others, `opened ${opened}, edited in place ${edited}, only the edited line changed ${small}, dropped over the page ${others}`);
  });
}

async function runFlows() {
  await flow("launch", [8], "App window opens against the throwaway kairosd", async (rec) => {
    const snap = await until("rail content", async () => { const s = await qa("snapshot"); return s.text && !/Coordinator starting/.test(s.text) ? s : null; }, 60_000);
    const report = await probe("report");
    rec.checks = { window: appWindow, locked: screenState().locked, visibility: snap.visibility, csp_violations: report.violations.length, storage_keys_at_first_launch: Object.keys(snap.storage ?? {}), unavailable: /Coordinator unavailable/.test(snap.text), dockview: snap.dockview, tabs: snap.tabs };
    await shot(rec, "launch");
    passIf(rec, appWindow !== null && !rec.checks.unavailable && rec.checks.csp_violations === 0, appWindow === null ? "no app window found" : rec.checks.unavailable ? "the app shows Coordinator unavailable" : rec.checks.csp_violations ? `${rec.checks.csp_violations} CSP violations` : "");
  });

  await flow("task-list", [1], "Queue rail shows the seeded project, tasks, and agents", async (rec) => {
    const titles = Object.values(seed.titles);
    const snap = await until("all seeded task titles", async () => { const s = await qa("snapshot"); return titles.every((t) => s.text.includes(t)) ? s : null; }, 30_000).catch(async () => qa("snapshot"));
    const has = (re) => re.test(snap.text) || snap.buttons.some((b) => re.test(b));
    rec.checks = {
      titles: Object.fromEntries(titles.map((t) => [t, snap.text.includes(t)])),
      project_name: snap.text.includes("KAI-091 QA"),
      priority_badge: has(/\b(critical|high|medium|low)\b/i),
      status_badge: has(/\b(backlog|in[- ]progress|qa|resolved|cancelled)\b/i),
      focus_tab: has(/\bfocus\b/i),
      completed_tab: has(/\bcompleted\b/i),
      search: snap.inputs.some((i) => /search|filter/i.test(`${i.aria} ${i.placeholder} ${i.type}`)),
      new_agent: has(/new agent|launch/i),
      cards: (await qa("count", { selector: "[data-task-id]" })).count,
      seeded_summary_shown: snap.text.includes("What: a clock agent"),
    };
    await shot(rec, "task-list");
    const allTitles = Object.values(rec.checks.titles).every(Boolean);
    passIf(rec, allTitles, allTitles ? "" : `missing titles: ${titles.filter((t) => !rec.checks.titles[t]).join(", ")}`);
  });

  await flow("fq-cards", [1], "Task cards carry FQ details: priority and status badges, Focus and Completed tabs, search, New Agent", async (rec) => {
    const tl = result.flows.find((f) => f.id === "task-list")?.checks ?? {};
    const want = ["priority_badge", "status_badge", "focus_tab", "completed_tab", "search", "new_agent", "seeded_summary_shown"];
    rec.checks = Object.fromEntries(want.map((k) => [k, tl[k] === true]));
    rec.evidence = result.flows.find((f) => f.id === "task-list")?.evidence ?? [];
    if (!rec.checks.focus_tab && !rec.checks.completed_tab) { notRun(rec, "no Focus or Completed tab (lane 3's queue rail not in this build)"); return; }
    const missing = want.filter((k) => !rec.checks[k]);
    passIf(rec, missing.length === 0, missing.length ? `missing: ${missing.join(", ")}` : "");
  });

  await flow("terminal", [4], "Agent terminal attaches in a workbench panel and shows live output", async (rec) => {
    rec.checks.opened_by = await openAgent(seed.agents.clock.agent_id, "alpha", seed.agents.clock.session_id);
    await sleep(1_500);
    const a = await gridLines();
    await sleep(2_500);
    const b = await gridLines();
    const dates = (g) => g.lines.filter((l) => /\d\d:\d\d:\d\d/.test(l));
    const snap = await qa("snapshot");
    rec.checks = { ...rec.checks, date_lines_first: dates(a).length, date_lines_second: dates(b).length, last_first: dates(a).at(-1) ?? null, last_second: dates(b).at(-1) ?? null, seq_first: a.seq, seq_second: b.seq, dockview: snap.dockview, tabs: snap.tabs };
    await shot(rec, "terminal-live");
    const live = dates(b).length > 0 && rec.checks.last_first !== rec.checks.last_second && b.seq > a.seq;
    passIf(rec, live, live ? "" : "no new date line within 2.5 s");
  });

  await flow("typing", [4], "Typing in the terminal reaches the agent", async (rec) => {
    await openAgent(seed.agents.echo.agent_id, "beta", seed.agents.echo.session_id);
    await until("lease held", async () => (await probe("terminal")).leaseHeld === true, 15_000);
    const word = `kai091 ping ${stamp.slice(-6)}`;
    rec.checks.typed = await probe("type", { text: `${word}\r` });
    const seen = await until("echoed line", async () => (await gridLines()).lines.find((l) => l.includes(`got: ${word}`)) ?? null, 10_000).catch(() => null);
    rec.checks.echo = seen;
    await shot(rec, "typing");
    passIf(rec, seen !== null, seen ? "" : `the agent never printed "got: ${word}"`);
  });

  await flow("hidden-tab-resize", [4], "A hidden agent tab never resizes its PTY to 2x1", async (rec) => {
    const clock = seed.agents.clock;
    const watch = await resizeWatcher(clock.session_id);
    rec.checks.dims_start = watch.dims;
    // KAI-107: Supervise shows agents in its multiplexer, not Dockview tabs; Prototype still opens agent tabs.
    rec.checks.mode = await setMode("Prototype");
    try {
      await openAgent(clock.agent_id, "alpha", clock.session_id); // visible
      await sleep(1_000);
      await openAgent(seed.agents.echo.agent_id, "beta", seed.agents.echo.session_id); // hides the clock tab in the terminal group
      const hidden = await qa("snapshot");
      rec.checks.tabs_while_hidden = hidden.tabs;
      await shot(rec, "clock-tab-hidden");
      await sleep(3_000);
      rec.checks.dims_while_hidden = await sessionDims(clock.session_id);
      await openAgent(clock.agent_id, "alpha", clock.session_id); // shown again
      await sleep(1_500);
    } finally { watch.close(); await setMode("Supervise"); }
    rec.checks.dims_end = await sessionDims(clock.session_id);
    rec.checks.resized_events = watch.events.map((e) => ({ at: e.at, ...dimsOf(e) }));
    const tiny = (d) => d && typeof d.cols === "number" && (d.cols <= 2 || d.rows <= 1);
    const bad = rec.checks.resized_events.filter(tiny);
    const twoTabs = (rec.checks.tabs_while_hidden ?? []).length >= 2;
    rec.checks.clock_was_hidden = twoTabs;
    if (!twoTabs) { notRun(rec, "the two agents did not share a tab group, so no tab was hidden"); return; }
    const ok = bad.length === 0 && !tiny(rec.checks.dims_while_hidden) && !tiny(rec.checks.dims_end);
    passIf(rec, ok, ok ? "" : `PTY resized to a tiny size: ${JSON.stringify(bad.length ? bad : rec.checks.dims_while_hidden)}`);
  });

  await flow("no-polling", [1], "Rail updates from the event stream without polling task lists", async (rec) => {
    const before = (await probe("sent")).sentKinds;
    await sleep(6_000);
    const idle = (await probe("sent")).sentKinds;
    const title = `QA delta: created outside the app ${stamp.slice(-6)}`;
    seed.tasks.delta = cli("task", "create", "--project", seed.project, "--title", title, "--json").task_id;
    seed.titles.delta = title;
    const t0 = Date.now();
    const shown = await until("externally created task in the rail", async () => (await qa("snapshot", { chars: 20_000 })).text.includes(title), 10_000).then(() => Date.now() - t0, () => null);
    const after = (await probe("sent")).sentKinds;
    const d = (a, b, k) => (b[k] ?? 0) - (a[k] ?? 0);
    rec.checks = { idle_task_list_requests: d(before, idle, "req:task.list"), idle_project_list_requests: d(before, idle, "req:project.list"), shown_after_ms: shown, task_list_requests_while_updating: d(idle, after, "req:task.list"), sent_after: after };
    await shot(rec, "external-task");
    const ok = shown !== null && rec.checks.idle_task_list_requests === 0 && rec.checks.idle_project_list_requests === 0;
    passIf(rec, ok, ok ? "" : shown === null ? "externally created task never appeared" : "task or project lists were requested while idle");
  });

  await flow("launch-agent", [4], "New Agent (Shell) on a task card launches a generic agent", async (rec) => {
    const before = new Set((await sessions()).map((s) => s.session_id));
    const tabsBefore = (await qa("snapshot")).tabs;
    const word = `launched-${stamp.slice(-6)}`;
    // An interactive shell, so the files flow can make it write a file in its own worktree. Double quotes: the field's only quoting.
    const command = `/bin/sh -c "echo ${word}; /bin/sh -i" ${marker}`;
    let open = await qa("click", { selector: `${card("gamma")} [aria-label="New agent options"]` });
    if (!open.clicked) { await qa("click", { selector: `${card("gamma")} .fq-agents-toggle` }); await sleep(300); open = await qa("click", { selector: `${card("gamma")} [aria-label="New agent options"]` }); }
    rec.checks.open = open;
    if (!open.clicked) { notRun(rec, "no New Agent options control on the task card"); return; }
    await sleep(300);
    rec.checks.provider = await qa("click", { selector: `${card("gamma")} [role=radio]`, exact: "Shell" });
    await sleep(200);
    rec.checks.field = await qa("fill", { selector: `${card("gamma")} input.launch-field`, value: command });
    await shot(rec, "new-agent-options");
    rec.checks.submit = await qa("click", { selector: `${card("gamma")} button`, re: "^Launch Shell$" });
    const created = await until("new session", async () => (await sessions()).find((s) => !before.has(s.session_id)) ?? null, 20_000).catch(() => null);
    rec.checks.session = created ? { session_id: created.session_id, agent_id: created.agent_id, state: created.state } : null;
    if (created) {
      // session.list rows carry no agent_id; the task's agents name the runtime's session.
      const agents = (await taskById(seed.tasks.gamma))?.agents ?? [];
      const agent = agents.find((x) => JSON.stringify(x).includes(created.session_id)) ?? (agents.length === 1 ? agents[0] : null);
      rec.checks.agent_id = agent?.agent_id ?? null;
      if (agent) seed.agents.launched = { agent_id: agent.agent_id, session_id: created.session_id };
    }
    const shown = created ? await until("terminal shows the launch output", async () => (await gridLines()).lines.some((l) => l.includes(word)), 20_000).then(() => true, () => false) : false;
    rec.checks.output_shown = shown;
    const after = await qa("snapshot");
    rec.checks.workbench_panel = after.dockview > 0 ? after.tabs.map((t) => t.text) : null;
    // KAI-107: in Supervise the launch is revealed as a multiplexer tile instead of a new tab.
    rec.checks.multiplexer_tile = rec.checks.agent_id ? (await qa("count", { selector: `.sv-tile[data-agent="${rec.checks.agent_id}"]` })).count : 0;
    rec.checks.tabs_before = tabsBefore.map((t) => t.text);
    await shot(rec, "launch-agent");
    passIf(rec, created !== null && shown, created === null ? "no new session" : shown ? "" : "terminal did not show the launch output");
  });

  await flow("agent-panel", [4], "A launched agent opens as a workbench terminal panel or a Supervise multiplexer tile", async (rec) => {
    const la = result.flows.find((f) => f.id === "launch-agent");
    rec.evidence = la?.evidence ?? [];
    if (!la || la.status !== "pass") { notRun(rec, `launch-agent did not pass (${la?.status ?? "not run"})`); return; }
    if (la.checks.workbench_panel === null) { notRun(rec, "no Dockview workbench in this build (lane 4)"); return; }
    rec.checks.tabs = la.checks.workbench_panel;
    rec.checks.tabs_before = la.checks.tabs_before;
    rec.checks.multiplexer_tile = la.checks.multiplexer_tile;
    const grew = la.checks.workbench_panel.length > la.checks.tabs_before.length;
    const tiled = la.checks.multiplexer_tile > 0;
    passIf(rec, grew || tiled, grew || tiled ? "" : "no new workbench tab or multiplexer tile after the launch");
  });

  await flow("supervise", [4, 5], "Supervise multiplexer: task tiles side by side, open a task, tabs past six agents, back, rail reveal", async (rec) => {
    rec.checks.mode = await setMode("Supervise");
    if ((await qa("count", { selector: ".sv" })).count === 0) { notRun(rec, "no Supervise multiplexer in this build (KAI-107)"); return; }
    if ((await qa("count", { selector: ".sv-back" })).count > 0) { await qa("click", { selector: ".sv-back" }); await sleep(500); }
    const svText = async (selector) => (await qa("text", { selector })).texts[0] ?? null;
    const svCount = async (selector) => (await qa("count", { selector })).count;
    // task.list rows carry no agents; task.get does.
    const withAgents = async () => (await Promise.all((await allTasks(seed.project)).map((t) => taskById(t.task_id)))).filter((t) => (t?.agents?.length ?? 0) > 0).length;
    // Seven more agents in one task: the opened task needs two tabs (six plus one).
    const title = `QA zeta: multiplexer ${stamp.slice(-6)}`;
    seed.tasks.zeta = cli("task", "create", "--project", seed.project, "--title", title, "--json").task_id;
    seed.titles.zeta = title;
    for (let i = 1; i <= 7; i += 1) cli("session", "create", "--task", seed.tasks.zeta, "--provider", "generic", "--cols", "80", "--rows", "24", "--json", "--", "/bin/sh", "-c", `echo mux-agent-${i} ready; while :; do sleep 30; done`, marker);
    const expected = await withAgents();
    rec.checks.tasks_with_agents = expected;
    // Tasks level: one terminal tile per task with agents (at most six on a page).
    const tasksLevel = await until("a tile per task with agents", async () => (await svCount(".sv-tile")) === Math.min(6, expected) ? true : null, 20_000).catch(() => false);
    rec.checks.tasks_level = { title: await svText(".sv-title"), tiles: await svCount(".sv-tile"), terminals: await svCount(".sv-tile .xterm"), open_buttons: await svCount(".sv-tile-open"), back: await svCount(".sv-back"), tabs: (await qa("snapshot")).tabs.map((t) => t.text) };
    await shot(rec, "supervise-tasks");
    // Open the zeta task: its agents side by side, a back button on top, and two tabs.
    // Whichever tasks-level tab holds zeta (queue order decides its page).
    const tabCount = await svCount(".sv-tabs [role=tab]");
    for (let i = 0; i < tabCount && (await qa("count", { selector: ".sv-tile-open", text: title })).count === 0; i += 1) {
      await qa("click", { selector: ".sv-tabs [role=tab]", index: i });
      await sleep(400);
    }
    rec.checks.open_zeta = await qa("click", { selector: ".sv-tile-open", text: title });
    const agentsLevel = await until("zeta's first six agents", async () => (await svCount(".sv-tile .xterm")) === 6 && (await svText(".sv-title")) === title ? true : null, 20_000).catch(() => false);
    const lines = await until("multiplexer terminals show agent output", async () => { const v = await qa("visibleTerminals"); const n = v.terminals.filter((rows) => rows.some((r) => /mux-agent-\d ready/.test(r))).length; return n >= 6 ? n : null; }, 20_000).catch(() => 0);
    rec.checks.agents_level = { title: await svText(".sv-title"), back: await svCount(".sv-back"), tiles: await svCount(".sv-tile"), terminals: await svCount(".sv-tile .xterm"), terminals_with_output: lines, tabs: (await qa("text", { selector: ".sv-tabs" })).texts[0] ?? null };
    await shot(rec, "supervise-zeta-page1");
    rec.checks.page2_click = await qa("click", { selector: ".sv-tabs [role=tab]", re: "^Agents 7" });
    const page2 = await until("zeta's seventh agent on the second tab", async () => (await svCount(".sv-tile")) === 1 ? true : null, 10_000).catch(() => false);
    rec.checks.page2 = { tiles: await svCount(".sv-tile"), terminals: await svCount(".sv-tile .xterm"), selected: (await qa("text", { selector: ".sv-tabs [role=tab][aria-selected=true]" })).texts[0] ?? null };
    await shot(rec, "supervise-zeta-page2");
    // Back: the tasks level, on the page holding zeta.
    rec.checks.back_click = await qa("click", { selector: ".sv-back" });
    const back = await until("tasks level again", async () => (await svText(".sv-title")) === "All tasks" ? true : null, 10_000).catch(() => false);
    rec.checks.back = { title: await svText(".sv-title"), zeta_tile: await svCount(`.sv-tile-open`) > 0 && (await qa("count", { selector: ".sv-tile-open", text: title })).count === 1 };
    await shot(rec, "supervise-back");
    // A rail click reveals the agent in the multiplexer; no second terminal panel opens.
    const dvTabs = async () => (await qa("snapshot")).tabs.filter((t) => !/^(Tasks|Agents) \d/.test(t.text)).length;
    const before = await dvTabs();
    const clicked = await qa("click", { selector: `[data-agent-id="${seed.agents.clock.agent_id}"]` });
    if (!clicked.clicked) { await qa("click", { selector: `${card("alpha")} .fq-agents-toggle` }); await sleep(300); await qa("click", { selector: `[data-agent-id="${seed.agents.clock.agent_id}"]` }); }
    const revealed = await until("alpha's agents shown", async () => (await svText(".sv-title")) === seed.titles.alpha ? true : null, 10_000).catch(() => false);
    rec.checks.reveal = { title: await svText(".sv-title"), clock_tile: await svCount(`.sv-tile[data-agent="${seed.agents.clock.agent_id}"]`), workbench_tabs_before: before, workbench_tabs_after: await dvTabs() };
    await shot(rec, "supervise-reveal");
    const failures = [
      [tasksLevel && rec.checks.tasks_level.terminals === rec.checks.tasks_level.tiles && rec.checks.tasks_level.back === 0, "tasks level did not show one terminal tile per task"],
      [agentsLevel && rec.checks.agents_level.back === 1 && lines >= 6, "the opened task did not show six live terminals with a back button"],
      [/Agents 1–6/.test(rec.checks.agents_level.tabs ?? "") && /Agents 7/.test(rec.checks.agents_level.tabs ?? ""), "seven agents did not split into two tabs"],
      [page2 && rec.checks.page2.terminals === 1, "the second tab did not show the seventh agent alone"],
      [back && rec.checks.back.zeta_tile, "back did not return to the tasks level showing zeta"],
      [revealed && rec.checks.reveal.clock_tile === 1 && rec.checks.reveal.workbench_tabs_after === before, "a rail click did not reveal the agent in place"],
    ].filter(([ok]) => !ok).map(([, why]) => why);
    passIf(rec, failures.length === 0, failures.join("; "));
  });

  await flow("create-task", [2], "Create a task from the New Task sheet", async (rec) => {
    const title = `QA epsilon: created in the app ${stamp.slice(-6)}`;
    const open = await qa("click", { selector: "[aria-label='New task']" });
    rec.checks.open = open;
    if (!open.clicked) { notRun(rec, "no New Task control"); return; }
    await until("New Task sheet", async () => (await qa("count", { selector: "[role=dialog] input" })).count > 0, 5_000);
    rec.checks.title = await qa("fill", { selector: "[role=dialog] input", value: title });
    rec.checks.summary = await qa("fill", { selector: "[role=dialog] textarea", value: "What: QA task. Why: create flow. How: the sheet." });
    rec.checks.priority = await qa("click", { selector: "[role=dialog] [role=radio]", exact: "High" });
    await shot(rec, "new-task-sheet");
    rec.checks.submit = await qa("click", { selector: "[role=dialog] button[type=submit]" });
    const made = await until("task in kairosd", async () => (await allTasks(seed.project)).find((t) => t.title === title) ?? null, 10_000).catch(() => null);
    const shown = await until("task in the rail", async () => (await qa("snapshot", { chars: 20_000 })).text.includes(title), 10_000).then(() => true, () => false);
    rec.checks.task = made ? { task_id: made.task_id, priority: made.priority, summary: made.summary ?? null } : null;
    rec.checks.shown = shown;
    if (made) { seed.tasks.epsilon = made.task_id; seed.titles.epsilon = title; }
    await shot(rec, "task-created");
    const ok = made !== null && shown && made.priority === "high" && /QA task/.test(made.summary ?? "");
    passIf(rec, ok, made === null ? "kairosd has no such task" : !shown ? "the rail does not show it" : ok ? "" : `fields not saved: priority ${made.priority}, summary ${made.summary}`);
  });

  await flow("edit-task", [2], "Edit priority and status; pin, reorder, complete, reopen", async (rec) => {
    const g = seed.tasks.gamma;
    const applied = (name, check, ms = 6_000) => until(name, async () => check(await taskById(g)), ms).then(() => "applied", () => "not applied");
    rec.checks.priority_open = await qa("click", { selector: `${card("gamma")} [aria-label^="Priority:"]` });
    if (!rec.checks.priority_open.clicked) { notRun(rec, "no priority badge menu on the task card"); return; }
    await sleep(200);
    rec.checks.priority_pick = await menuPick("^Critical$");
    rec.checks.priority = await applied("priority critical", (t) => t.priority === "critical");
    await qa("click", { selector: `${card("gamma")} [aria-label^="Status:"]` });
    await sleep(200);
    rec.checks.status_pick = await menuPick("^In progress$");
    rec.checks.status = await applied("status in-progress", (t) => t.status === "in-progress");
    await qa("click", { selector: `${card("gamma")} [aria-label^="More options for"]` });
    await sleep(200);
    rec.checks.pin_pick = await menuPick("^Pin$");
    rec.checks.pin = await applied("pinned", (t) => t.pinned === true);
    await shot(rec, "task-edited");
    // Reorder an unpinned task: Move down, or Move up when it is already last.
    const a = seed.tasks.alpha;
    const keyBefore = (await taskById(a)).order_key;
    for (const re of ["^Move down$", "^Move up$"]) {
      await qa("click", { selector: `${card("alpha")} [aria-label^="More options for"]` });
      await sleep(200);
      const pick = await menuPick(re);
      if (pick.clicked) { rec.checks.reorder_pick = { re, ...pick }; break; }
      await qa("key", { key: "Escape" });
    }
    rec.checks.reorder = await until("order_key changed", async () => (await taskById(a)).order_key !== keyBefore, 6_000).then(() => "applied", () => "not applied");
    rec.checks.order_keys = { before: keyBefore, after: (await taskById(a)).order_key };
    // Complete and reopen the task created outside the app (no agents).
    const d = seed.tasks.delta;
    if (d) {
      rec.checks.complete_click = await qa("click", { selector: `[data-task-id="${d}"] button[aria-label^="Mark "]` });
      rec.checks.complete = await until("resolved", async () => (await taskById(d)).status === "resolved", 6_000).then(() => "applied", () => "not applied");
      rec.checks.completed_tab = await qa("click", { selector: "[role=tab]", re: "^Completed" });
      await sleep(800);
      await shot(rec, "completed-tab");
      rec.checks.reopen_click = await until("Reopen button", async () => { const c = await qa("click", { selector: `[data-task-id="${d}"] button[aria-label^="Reopen"]` }); return c.clicked ? c : null; }, 6_000).catch(() => ({ clicked: false }));
      rec.checks.reopen = await until("reopened", async () => !["resolved", "cancelled"].includes((await taskById(d)).status), 6_000).then(() => "applied", () => "not applied");
      await qa("click", { selector: "[role=tab]", re: "^Focus" });
      await sleep(500);
    } else rec.checks.complete = rec.checks.reopen = "no delta task (no-polling flow did not run)";
    // Revision race: change the task outside the app while its priority menu is open, then pick.
    await qa("click", { selector: `${card("gamma")} [aria-label^="Priority:"]` });
    await sleep(200);
    const cur = await taskById(g);
    const outside = await kspCall("task.update", { command_id: uuid7(), task_id: g, expected_revision: cur.revision, summary: `changed outside the app ${stamp.slice(-6)}` });
    rec.checks.outside_update = outside.ok ? `ok (revision ${outside.body.task.revision})` : outside.code;
    await menuPick("^Low$");
    await sleep(2_000);
    const end = await taskById(g);
    const message = await qa("text", { selector: `${card("gamma")} .fq-card-message` });
    rec.checks.conflict = { final_priority: end.priority, outside_summary_kept: /changed outside the app/.test(end.summary ?? ""), card_message: message.texts?.[0] ?? null, revision: end.revision };
    await shot(rec, "task-after-race");
    const want = ["priority", "status", "pin", "reorder", "complete", "reopen"];
    const failed = want.filter((k) => rec.checks[k] !== "applied");
    passIf(rec, failed.length === 0, failed.length ? `not applied: ${failed.join(", ")}` : "");
  });

  await flow("plan-doc", [6], "View Plan renders the task plan as Markdown", async (rec) => {
    rec.checks.seeded = seed.plan;
    if (seed.plan !== "ok") { notRun(rec, `could not seed plan.md through file.save (${seed.plan})`); return; }
    rec.checks.open = await qa("click", { selector: `${card("gamma")} button`, re: "View Plan" });
    if (!rec.checks.open.clicked) { notRun(rec, "no View Plan control on the task card"); return; }
    const md = await until("rendered plan", async () => { const m = await qa("markdown", { marker: seed.planMarker }); return m.found ? m : null; }, 10_000).catch(() => null);
    rec.checks.markdown = md;
    rec.checks.tabs = (await qa("snapshot")).tabs;
    await shot(rec, "plan-doc");
    const ok = md?.rendered === true && md.headings.some((h) => h.includes(seed.planMarker)) && !md.rawHashes;
    passIf(rec, ok, ok ? "" : md === null ? "plan text never appeared" : "plan shown but not rendered as Markdown");
  });

  await flow("context", [6], "View Context opens the task folder tree", async (rec) => {
    rec.checks.open = await qa("click", { selector: `${card("gamma")} button`, re: "View Context" });
    if (!rec.checks.open.clicked) { notRun(rec, "no View Context control on the task card"); return; }
    const items = await until("task folder entries", async () => { const t = await qa("text", { selector: "[role=treeitem]" }); return t.texts.some((x) => x.includes("plan.md")) ? t.texts : null; }, 10_000).catch(() => null);
    rec.checks.entries = items;
    rec.checks.has = Object.fromEntries(["plan.md", "data.md", "agent-log.md", "evidence"].map((n) => [n, (items ?? []).some((x) => x.includes(n))]));
    await shot(rec, "context-tree");
    passIf(rec, items !== null, items ? "" : "the tree never listed plan.md");
  });

  await flow("files", [6], "Edit and save a file in the agent's worktree; the agent's own write raises the conflict choice", async (rec) => {
    const agent = seed.agents.launched ?? seed.agents.clock;
    const key = seed.agents.launched ? "gamma" : "alpha";
    const root = { kind: "workspace", agent_id: agent.agent_id };
    const probeRead = await kspCall("file.read", { root, path: "notes.txt" });
    rec.checks.file_read_api = probeRead.ok ? "ok" : probeRead.code;
    if (!probeRead.ok) { notRun(rec, `file.read on the workspace root failed (${probeRead.code})`); return; }
    await qa("click", { selector: `${card(key)} [aria-label^="More options for"]` });
    await sleep(200);
    rec.checks.details = await menuPick("^View details$");
    await sleep(300);
    rec.checks.open_tree = await qa("click", { selector: `${card(key)} button`, re: "Open workspace files" });
    if (!rec.checks.open_tree.clicked) { notRun(rec, "no Open workspace files control"); return; }
    const item = await until("notes.txt in the tree", async () => { const r = await qa("click", { selector: "[role=treeitem][data-path='notes.txt']" }); return r.clicked ? r : null; }, 10_000).catch(() => null);
    rec.checks.tree_item = item;
    if (!item) { await shot(rec, "file-tree"); passIf(rec, false, "file tree never listed notes.txt"); return; }
    const ed = await until("editor with notes.txt", async () => (await qa("editors")).editors.find((e) => e.text.includes("notes seed line")) ?? null, 10_000).catch(() => null);
    rec.checks.editor_open = ed !== null;
    if (!ed) { await shot(rec, "file-tree"); passIf(rec, false, "no CodeMirror editor showed notes.txt"); return; }
    const word = `qa edit ${stamp.slice(-6)}`;
    rec.checks.typed = await qa("editorType", { text: `\n${word}` });
    await sleep(300);
    rec.checks.buffer_has_edit = (await qa("editors")).editors.some((e) => e.text.includes(word));
    await shot(rec, "editor-dirty");
    rec.checks.save_key = await qa("key", { selector: ".cm-content", key: "s", meta: true });
    const onDisk = (text) => until(`disk has "${text}"`, async () => { const r = await kspCall("file.read", { root, path: "notes.txt" }); return r.ok && r.body.text.includes(text) ? r.body : null; }, 6_000).catch(() => null);
    let saved = await onDisk(word);
    if (!saved) { rec.checks.save_button = await qa("click", { selector: "button[title^='Save']" }); saved = await onDisk(word); }
    rec.checks.saved = saved ? { disk_revision: saved.disk_revision, bytes: saved.bytes, text: saved.text } : null;
    // The edit went where it was typed: after the seed line, which stays first and intact.
    rec.checks.edit_at_end = saved !== null && saved.text.startsWith("notes seed line\n") && saved.text.trimEnd().endsWith(word);
    await shot(rec, "file-saved");
    // Dirty the buffer, then the agent writes the same file from its own shell.
    await qa("editorType", { text: "\nunsaved local line" });
    let writer = "outside client (file.save)";
    if (seed.agents.launched) {
      await openAgent(agent.agent_id, key, agent.session_id);
      await probe("type", { text: `printf 'agent wrote ${stamp.slice(-6)}\\n' >> notes.txt\r` });
      writer = "the agent's shell";
    } else {
      const cur = await kspCall("file.read", { root, path: "notes.txt" });
      await kspCall("file.save", { command_id: uuid7(), root, path: "notes.txt", text: `${cur.body.text}agent wrote ${stamp.slice(-6)}\n`, expected_disk_revision: cur.body.disk_revision });
    }
    rec.checks.writer = writer;
    rec.checks.agent_write_on_disk = (await onDisk(`agent wrote ${stamp.slice(-6)}`)) !== null;
    const conflict = await until("conflict choice", async () => { const s = await qa("snapshot"); return /changed on disk/i.test(s.text) && s.buttons.some((b) => /keep mine|take disk/i.test(b)) ? s.buttons.filter((b) => /keep mine|take disk|save copy|compare/i.test(b)) : null; }, 8_000).catch(() => null);
    rec.checks.conflict_choice = conflict;
    await shot(rec, "file-conflict");
    passIf(rec, saved !== null && rec.checks.edit_at_end && conflict !== null, saved === null ? "the edit never reached disk" : !rec.checks.edit_at_end ? `saved text is not the seed line plus the edit: ${JSON.stringify(saved.text)}` : conflict ? "" : `no conflict choice after ${writer} changed the file`);
  });

  await flow("mode", [5], "Work mode switch changes the workbench layout", async (rec) => {
    const before = await qa("snapshot");
    rec.checks.before = before.tabs.map((t) => t.text);
    const r = await qa("click", { selector: "[aria-label='Work mode'] [role=radio]", exact: "Review" });
    rec.checks.review_click = r;
    if (!r.clicked) { notRun(rec, "no Work mode switch"); return; }
    await sleep(800);
    const review = await qa("snapshot");
    rec.checks.review = review.tabs.map((t) => t.text);
    rec.checks.review_checked = (await qa("count", { selector: "[aria-label='Work mode'] [role=radio][aria-checked=true]", exact: "Review" })).count === 1;
    await shot(rec, "mode-review");
    await qa("click", { selector: "[aria-label='Work mode'] [role=radio]", exact: "Supervise" });
    await sleep(800);
    const back = await qa("snapshot");
    rec.checks.back = back.tabs.map((t) => t.text);
    rec.checks.supervise_checked = (await qa("count", { selector: "[aria-label='Work mode'] [role=radio][aria-checked=true]", exact: "Supervise" })).count === 1;
    await shot(rec, "mode-supervise");
    const changed = rec.checks.review.join("|") !== rec.checks.before.join("|");
    passIf(rec, rec.checks.review_checked && rec.checks.supervise_checked && changed, !changed ? "the layout did not change between Supervise and Review" : rec.checks.review_checked && rec.checks.supervise_checked ? "" : "the mode radio did not follow the click");
  });

  await flow("project", [3], "Create a project and give it a repository", async (rec) => {
    const name = `QA project ${stamp.slice(-6)}`;
    const open = await qa("click", { selector: "[aria-label='New project']" });
    rec.checks.open = open;
    if (!open.clicked) { notRun(rec, "no New Project control"); return; }
    await until("New Project sheet", async () => (await qa("count", { selector: "[role=dialog] input" })).count > 0, 5_000);
    rec.checks.name = await qa("fill", { selector: "[role=dialog] input:not(.mono)", value: name });
    rec.checks.repository = await qa("fill", { selector: "[role=dialog] input.mono", value: scratchRepo2 });
    await shot(rec, "new-project-sheet");
    rec.checks.submit = await qa("click", { selector: "[role=dialog] button[type=submit]" });
    const made = await until("project in kairosd", async () => { const r = await kspCall("project.list", { cursor: null, limit: 200 }); return (r.body?.projects ?? []).find((p) => p.name === name) ?? null; }, 10_000).catch(() => null);
    await sleep(1_000);
    const still = await qa("text", { selector: "[role=dialog]" });
    if (made && still.texts.length && /Add Repository/.test(still.texts[0])) {
      rec.checks.second_submit = await qa("click", { selector: "[role=dialog] button[type=submit]" });
      await sleep(1_500);
    }
    rec.checks.dialog_after = (await qa("text", { selector: "[role=dialog]" })).texts[0] ?? null;
    await shot(rec, "project-created");
    rec.checks.project = made;
    // project.list carries no repositories: a generic launch succeeds only when the project has one.
    let repo = null;
    if (made) {
      try {
        const t = cli("task", "create", "--project", made.project_id, "--title", "QA repository probe", "--json");
        const s = cli("session", "create", "--task", t.task_id, "--provider", "generic", "--cols", "80", "--rows", "24", "--json", "--", "/bin/sh", "-c", "exit 0", marker);
        repo = `session.create ok (${s.session_id})`;
      } catch (error) { repo = `no: ${error.message.slice(0, 200)}`; }
    }
    rec.checks.repository_attached = repo;
    // Back to the seeded project for the restart flow.
    if (await qa("click", { selector: "[title='Switch project']" }).then((c) => c.clicked)) { await sleep(200); rec.checks.switch_back = await menuPick("^KAI-091 QA$"); await sleep(800); }
    const ok = made !== null && repo?.startsWith("session.create ok") === true;
    passIf(rec, ok, made === null ? "kairosd has no such project" : ok ? "" : `repository not attached: ${repo}`);
  });

  await dropFlows();

  await flow("restart", [5], "Layout survives an app restart", async (rec) => {
    await openAgent(seed.agents.clock.agent_id, "alpha", seed.agents.clock.session_id).catch(() => null);
    await sleep(800);
    const before = await qa("snapshot");
    const terminalBefore = await probe("terminal").catch(() => ({}));
    rec.checks.before = { tabs: before.tabs, dockview: before.dockview, storage_keys: Object.keys(before.storage ?? {}), terminal_session: terminalBefore.key?.session_id ?? null, editors: before.editors.length, mode: (await qa("text", { selector: "[aria-label='Work mode'] [role=radio][aria-checked=true]" })).texts[0] ?? null };
    await shot(rec, "before-restart");
    await stopApp();
    await launchApp("restart");
    await until("rail content after restart", async () => { const s = await qa("snapshot"); return s.text && !/Coordinator starting/.test(s.text) ? s : null; }, 60_000);
    await sleep(3_000);
    const after = await qa("snapshot");
    const terminalAfter = await until("terminal reattached", async () => { const t = await probe("terminal"); return t.ready ? t : null; }, 20_000).catch(() => ({}));
    rec.checks.after = { tabs: after.tabs, dockview: after.dockview, terminal_session: terminalAfter.key?.session_id ?? null, editors: after.editors.length, mode: (await qa("text", { selector: "[aria-label='Work mode'] [role=radio][aria-checked=true]" })).texts[0] ?? null };
    await shot(rec, "after-restart");
    if (!before.dockview) { notRun(rec, "no Dockview workbench in this build"); return; }
    const names = (tabs) => tabs.map((t) => t.text).sort().join("|");
    rec.checks.terminal_reattached = terminalAfter.ready === true;
    const same = before.tabs.length > 0 && names(before.tabs) === names(after.tabs) && rec.checks.before.mode === rec.checks.after.mode;
    passIf(rec, same, same ? "" : `panels before [${names(before.tabs)}] (${rec.checks.before.mode}) after [${names(after.tabs)}] (${rec.checks.after.mode})`);
  });
}

// --- Teardown ----------------------------------------------------------------
let tornDown = false;
async function teardown() {
  if (tornDown) return;
  tornDown = true;
  const t = { at: new Date().toISOString() };
  try { await stopApp(); t.app = "stopped"; } catch (error) { t.app = `error: ${error.message}`; }
  if (vite) { try { process.kill(-vite.pid, "SIGTERM"); } catch { /* gone */ } await sleep(500); try { process.kill(-vite.pid, "SIGKILL"); } catch { /* gone */ } }
  const hostLog = support ? join(support, "logs", "kairos-pty.log") : null;
  if (hostLog && existsSync(hostLog)) {
    const events = readFileSync(hostLog, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l).event; } catch { return null; } });
    result.environment = { ...(result.environment ?? {}), model_ready: events.filter((e) => e === "model_ready").length, model_crash: events.filter((e) => e === "model_crash").length, model_entry: result.run.model_entry };
  }
  if (support && existsSync(join(support, "logs"))) {
    // Keep kairosd's and the host's logs: down deletes the root.
    const copied = spawnSync("cp", ["-R", join(support, "logs"), join(out, "throwaway-logs")], { encoding: "utf8" });
    t.logs = copied.status === 0 ? join(out, "throwaway-logs") : `copy failed: ${copied.stderr.trim()}`;
  }
  if (existsSync(join(root, "throwaway.json"))) {
    const down = spawnSync(process.execPath, [join(desktop, "test", "live", "throwaway-kairosd.mjs"), "down", "--root", root], { encoding: "utf8", cwd: repo });
    t.throwaway = down.status === 0 ? JSON.parse(down.stdout) : `down failed (${down.status}): ${down.stderr.trim()}`;
  } else t.throwaway = "never started";
  if (existsSync(runtimeDir) && runtimeDir.includes("/Library/Caches/kairos/kai091-qa-runtime/")) {
    rmSync(runtimeDir, { recursive: true, force: true });
    t.runtime = `removed ${runtimeDir}`;
  }
  if (existsSync(dropDir) && dropDir.includes("/Library/Caches/kairos/kai174-drop")) {
    rmSync(dropDir, { recursive: true, force: true });
    t.drop_fixtures = `removed ${dropDir}`;
  }
  await sleep(1_000);
  const pg = (pattern) => spawnSync("pgrep", ["-fl", pattern], { encoding: "utf8" }).stdout.trim().split("\n").filter((l) => l && !l.includes("pgrep"));
  const labels = result.steps.find((s) => s.name === "throwaway up")?.labels ?? {};
  t.leftovers = {
    root_processes: pg(root),
    // The app and its children carry the root only in their environment (KAIROS_SUPPORT).
    env_processes: spawnSync("ps", ["-axeww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout.split("\n").filter((l) => l.includes(`${root}/`) && !l.includes("ps -axeww")).map((l) => l.trim().slice(0, 160)),
    agent_processes: pg(marker),
    vite_alive: vite !== null && alive(vite.pid),
    labels_loaded: Object.values(labels).filter((l) => spawnSync("launchctl", ["print", `gui/${process.getuid()}/${l}`]).status === 0),
    root_exists: existsSync(root),
  };
  t.clean = t.leftovers.root_processes.length === 0 && t.leftovers.env_processes.length === 0 && t.leftovers.agent_processes.length === 0 && !t.leftovers.vite_alive && t.leftovers.labels_loaded.length === 0 && !t.leftovers.root_exists;
  result.teardown = t;
  result.run.finished_at = new Date().toISOString();
  save();
  log(`teardown: ${JSON.stringify(t)}`);
}
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { log(`${sig}: tearing down`); void teardown().finally(() => { writeReport(result, out); process.exit(1); }); });

// --- Main --------------------------------------------------------------------
let exitCode = 0;
try {
  const screen = screenState();
  result.run.screen_locked_at_start = screen.locked;
  step("identity", { commit: sha, dirty: result.run.dirty, tag, locked: screen.locked, node: process.version });
  const host = hostBinary();
  if (!host) throw new Error("no cached release kairos-pty matches HEAD's Rust sources; build one (cargo build --release --locked -p kairos-pty) as a heavy job and pass --host-bin");
  result.run.host_bin = { ...host, sha256: createHash("sha256").update(readFileSync(host.path)).digest("hex") };
  step("host binary", result.run.host_bin);
  if (!values["no-build"]) {
    const t0 = Date.now();
    const b = spawnSync("pnpm", ["run", "build"], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    writeFileSync(join(out, "build.log"), `${b.stdout}\n${b.stderr}`);
    step("build", { status: b.status, seconds: Math.round((Date.now() - t0) / 1000) });
    if (b.status !== 0) throw new Error("pnpm run build failed; see build.log");
  }
  let modelEntry = null;
  if (!values["no-stage"]) {
    const t0 = Date.now();
    stageRuntime({ repo, out: runtimeDir, commit: sha, host: host.path, relocatable: true });
    modelEntry = join(runtimeDir, "services", "kairos-term", "main.mjs");
    step("runtime staged", { dir: runtimeDir, model_entry: modelEntry, seconds: Math.round((Date.now() - t0) / 1000) });
  }
  result.run.model_entry = modelEntry ?? join(repo, "services", "kairos-term", "main.mjs");
  const up = spawnSync(process.execPath, [join(desktop, "test", "live", "throwaway-kairosd.mjs"), "up", "--root", root, "--tag", `kai091qa${stamp.slice(-6)}`, "--host-bin", host.path, ...(modelEntry ? ["--model-entry", modelEntry] : [])], { encoding: "utf8", cwd: repo });
  if (up.status !== 0) throw new Error(`throwaway up failed: ${up.stderr.trim() || up.stdout.trim()}`);
  const upBody = JSON.parse(up.stdout.trim().split("\n").at(-1));
  support = upBody.support;
  step("throwaway up", upBody);
  await seedProject();
  step("seed", { project: seed.project, repository: seed.repository, tasks: seed.tasks, agents: Object.fromEntries(Object.entries(seed.agents).map(([k, v]) => [k, { agent_id: v.agent_id, session_id: v.session_id }])), task_update: seed.task_update, task_update_applied: seed.task_update_applied, plan: seed.plan, file_read: seed.file_read });
  result.seed = { ...seed };
  if (values["no-app"]) {
    step("no-app", { note: "dry run: infrastructure only" });
  } else {
    await startVite();
    step("vite", { url: base });
    await launchApp("first");
    await runFlows();
  }
} catch (error) {
  exitCode = 1;
  result.error = error.stack ?? String(error);
  log(`error: ${result.error}`);
  await screenshot("error").catch(() => null);
} finally {
  await teardown();
  writeReport(result, out);
  log(`report: ${join(out, "REPORT.md")}`);
  if (!result.teardown?.clean) exitCode = 1;
}
process.exit(exitCode);
