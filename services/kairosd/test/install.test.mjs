// KAI-195: install.status and install.drain. A fake canonical checkout (a git repository whose
// scripts/install-tier.mjs prints a recorded `pending --json` answer and whose drain-launch.mjs
// records its arguments) stands in for the real scripts, so no launchd job is ever registered.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { InstallMonitor, canonicalRepository, newestDrainLog, owedFrom, runtimeCli } from "../dist/install.js";
import { startDaemon } from "../dist/daemon.js";
import { socketPath } from "./helpers.mjs";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";

const OLD = "a".repeat(40);

function checkout(dir, { owed = true } = {}) {
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "x\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const head = git("rev-parse", "HEAD");
  const pending = {
    repository: repo, target: head, checked_at: "2026-12-14T00:00:00.000Z",
    last_drain: { commit: OLD, finished: "2026-12-11T20:00:00.000Z", receipt: "/x" }, coordinator: null, drain_owed: owed,
    drain: { from: OLD, to: head, tier: owed ? "drain" : "coordinator", count: 2, reasons: [],
      commits: owed ? [{ sha: head, subject: "KAI-193: migration 0026", tier: "drain", declared: "drain", reasons: ["services/kairosd/migrations/0026.sql"], tasks: ["KAI-193"] }] : [] },
    coordinator_range: null,
  };
  writeFileSync(join(repo, "scripts", "install-tier.mjs"), `process.stdout.write(${JSON.stringify(JSON.stringify(pending))});\n`);
  writeFileSync(join(repo, "scripts", "drain-launch.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(dir, "launch-args.json"))}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(JSON.stringify({ code: 0, log: "/tmp/drain.log" }) + "\\n");\n`);
  const support = join(dir, "support");
  mkdirSync(support, { recursive: true });
  writeFileSync(join(support, `cli-install-${OLD}-1000.json`), JSON.stringify({ status: "installed", source: { repository: repo } }));
  return { repo, head, support };
}

test("the canonical checkout is the newest installed receipt's repository; the newest drain log wins", () => {
  const dir = mkdtempSync(join(tmpdir(), "kd-install-"));
  try {
    const support = join(dir, "s");
    mkdirSync(support);
    writeFileSync(join(support, `cli-install-${OLD}-1000.json`), JSON.stringify({ status: "installed", source: { repository: "/old" } }));
    writeFileSync(join(support, `cli-install-${"b".repeat(40)}-3000.json`), JSON.stringify({ status: "failed", source: { repository: "/failed" } }));
    writeFileSync(join(support, `cli-install-${"c".repeat(40)}-2000.json`), JSON.stringify({ status: "installed", source: { repository: "/new" } }));
    assert.equal(canonicalRepository(support), "/new");
    assert.equal(canonicalRepository(join(dir, "missing")), null);
    const caches = join(dir, "Library", "Caches", "kairos");
    for (const [name, at] of [["drain-20261211T100000Z", 2000], ["drain-20261214T100000Z", 1000], ["kai193-drain2", 9000]]) {
      mkdirSync(join(caches, name), { recursive: true });
      writeFileSync(join(caches, name, "drain.log"), "");
      utimesSync(join(caches, name, "drain.log"), at, at);
    }
    assert.equal(newestDrainLog(dir), join(caches, "drain-20261211T100000Z", "drain.log"));
    const owed = owedFrom({ target: "f".repeat(40), drain_owed: true, last_drain: null, drain: null }, "/r", "t");
    assert.equal(owed.drain_owed, false);
    assert.match(owed.note, /unknown/);
  } finally { removeFolder(dir); }
});

test("install.status and install.drain round-trip through a strict kairosd", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kd-install-"));
  const { repo, head, support } = checkout(dir);
  let running = false;
  const monitor = new InstallMonitor({ support, home: dir, jobRunning: async () => running, cli: "/rt/bin/kairos" });
  const daemon = await startDaemon({ support: join(dir, "kd"), supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testInstall: monitor });
  const c = await ksp.KspClient.connect(socketPath(join(dir, "kd")), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; removeFolder(dir); });
  const hello = await c.hello({ token: readFileSync(join(dir, "kd", "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));

  const status = await c.request("install.status", {});
  assert.equal(status.ok, true, JSON.stringify(status.error));
  if (IS_WINDOWS) {
    // A drain is a launchd job, so a Windows computer installs with the installer: Kairos says so and starts nothing.
    assert.deepEqual([status.body.available, status.body.repository, status.body.drain_owed, status.body.commits], [false, null, false, []]);
    assert.match(status.body.note, /not available on Windows.*installer/);
    const refused = await c.request("install.drain", { command_id: uuidv7(), expected: head });
    assert.deepEqual([refused.body.started, refused.body.reason], [false, "unavailable"]);
    assert.equal(existsSync(join(dir, "launch-args.json")), false, "no script of the checkout ran");
    return;
  }
  assert.deepEqual([status.body.available, status.body.repository, status.body.target, status.body.drain_owed, status.body.last_drain],
    [true, repo, head, true, { commit: OLD, finished: "2026-12-11T20:00:00.000Z" }]);
  assert.deepEqual(status.body.commits, [{ sha: head, subject: "KAI-193: migration 0026", tasks: ["KAI-193"], reasons: ["services/kairosd/migrations/0026.sql"] }]);
  assert.deepEqual(status.body.job, { running: false, log: null, waiting: false, ahead: [], expected_start: null, expected_end: null });

  const stray = await c.request("install.drain", { command_id: uuidv7(), expected: OLD });
  assert.deepEqual([stray.ok, stray.error?.code], [false, "E_INVALID_ARGUMENT"]);
  assert.match(stray.error.message, /not on origin\/main/);

  const id = uuidv7();
  const started = await c.request("install.drain", { command_id: id, expected: head });
  assert.equal(started.ok, true, JSON.stringify(started.error));
  assert.deepEqual([started.body.started, started.body.reason, started.body.log], [true, null, "/tmp/drain.log"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "launch-args.json"), "utf8")),
    ["--json", "--repo", repo, "--support", support, "--home", dir, "--expected", head, "--notify-task", "KAI-193", "--kairos", "/rt/bin/kairos"]);

  running = true;
  const again = await c.request("install.drain", { command_id: id, expected: head });
  assert.deepEqual(again.body, started.body, "a repeated command_id answers the first response");
  const busy = await c.request("install.drain", { command_id: uuidv7(), expected: head });
  assert.deepEqual([busy.body.started, busy.body.reason], [false, "running"]);
  assert.equal((await c.request("install.status", { max_age_ms: 0 })).body.job.running, true);
});

test("install.drain refuses when nothing is owed or the checkout is unknown", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kd-install-"));
  try {
    const { head, support } = checkout(dir, { owed: false });
    const monitor = new InstallMonitor({ support, home: dir, jobRunning: async () => false });
    // Windows never has a drain, so it has its own reason and note (see the test above).
    assert.deepEqual(await monitor.drain(uuidv7(), head).then((r) => [r.started, r.reason]), [false, IS_WINDOWS ? "unavailable" : "not_owed"]);
    const empty = new InstallMonitor({ support: join(dir, "none"), home: dir, jobRunning: async () => false });
    const status = await empty.status();
    assert.deepEqual([status.available, status.drain_owed], [false, false]);
    assert.match(status.note, IS_WINDOWS ? /not available on Windows/ : /install-cli receipt/);
    assert.deepEqual(await empty.drain(uuidv7(), head).then((r) => [r.started, r.reason]), [false, "unavailable"]);
    const runtime = join(dir, "runtime", "0.0.1+abc");
    mkdirSync(join(runtime, "bin"), { recursive: true }); mkdirSync(join(runtime, "node_modules/@kairos/kairosd/dist"), { recursive: true });
    writeFileSync(join(runtime, "manifest.json"), "{}"); writeFileSync(join(runtime, "bin", "kairos"), "");
    assert.equal(runtimeCli(join(runtime, "node_modules/@kairos/kairosd/dist")), join(runtime, "bin", "kairos"));
    assert.equal(runtimeCli(join(dir, "repo", "scripts")), null);
  } finally { removeFolder(dir); }
});
