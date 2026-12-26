import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { coordinatorCanPause } from "../drain-install.mjs";
import { ALREADY_RUNNING, LABEL, innerCommand, launch, parseArgs, reportText } from "../drain-launch.mjs";

const SHA = "a".repeat(40);

test("launch refuses while a drain job runs, clears a finished one and registers the job from its own plist", (t) => {
  const home = mkdtempSync(join(tmpdir(), "drain-launch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const options = parseArgs(["--home", home, "--expected", SHA, "--notify-task", "KAI-9", "--kairos", process.execPath]);
  assert.throws(() => launch({ ...options, kairos: join(home, "missing") }), /does not exist/);
  const calls = [];
  const fake = (printed) => (...args) => { calls.push(args); return args[0] === "print" ? printed : { status: 0, stdout: "", stderr: "" }; };
  assert.equal(launch(options, { run: fake({ status: 0, stdout: "\tstate = running\n" }) }).code, ALREADY_RUNNING);
  assert.deepEqual(calls.map((c) => c[0]), ["print"]);
  calls.length = 0;
  const result = launch(options, { run: fake({ status: 0, stdout: "\tstate = not running\n" }) });
  assert.equal(result.code, 0);
  assert.deepEqual(calls.map((c) => c[0]), ["print", "bootout", "bootstrap"]);
  const plist = readFileSync(calls[2][2], "utf8");
  assert.ok(result.state.startsWith(join(home, "Library/Caches/kairos/drain-")), "the plist lives in the state directory, never in LaunchAgents");
  assert.match(plist, new RegExp(`<string>${LABEL}</string>`));
  assert.match(plist, /<string>--job<\/string><string>--state<\/string>/);
  assert.ok(plist.includes(`<string>--expected</string><string>${SHA}</string><string>--notify-task</string><string>KAI-9</string><string>--kairos</string><string>${process.execPath}</string>`), plist);
});

test("the report names what was installed, what arrived late and what is carried", () => {
  const receipt = { status: "installed", cutoff: "c".repeat(40), previous_drain: "p".repeat(40), expected: SHA,
    drained: [{ sha: "d".repeat(40), subject: "feat: table (KAI-9)" }], arrived_after_request: [{ sha: "e".repeat(40) }], carried: [{ sha: "f".repeat(40) }] };
  const report = reportText({ code: 0, receipt, options: { state: "/s", dryRun: false } });
  assert.equal(report.title, "Drain done: installed cccccccc");
  assert.match(report.body, /dddddddd feat: table \(KAI-9\)/);
  assert.match(report.body, /Merged after the request and installed too: 1/);
  assert.match(report.body, /Carried to the next drain \(merged during it\): ffffffff/);
  assert.equal(reportText({ code: 75, receipt: null, options: { state: "/s", dryRun: false } }).title, "Drain did not run (exit 75); nothing was stopped");
});

test("a coordinator from before KAI-220 is drained without the pause; an unknown one keeps it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "drain-pause-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runtime = (name, ksp, text) => {
    const dir = join(root, name, ksp, "dist", "ksp");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "schema-documents.generated.js"), text);
    return join(root, name);
  };
  assert.equal(coordinatorCanPause(runtime("app-new", "node_modules/@kairos/ksp", '"session.resume_paused.request"')), true);
  assert.equal(coordinatorCanPause(runtime("cli-new", "packages/ksp", '"session.resume_paused.request"')), true);
  assert.equal(coordinatorCanPause(runtime("app-old", "node_modules/@kairos/ksp", '"session.suspend_for_restart.request"')), false);
  assert.equal(coordinatorCanPause(join(root, "empty")), null);

  const options = { ...parseArgs(["--home", root, "--expected", SHA, "--kairos", process.execPath]), state: "/s" };
  const scripts = (argv) => argv.filter((arg) => /drain(-install)?\.mjs$/.test(arg)).map((arg) => arg.split(/[\\/]/).pop());
  const old = innerCommand(options, false, "node");
  assert.equal(old.pause, "skipped");
  assert.deepEqual(scripts(old.argv), ["drain-install.mjs"]);
  for (const canPause of [true, null]) {
    const paused = innerCommand(options, canPause, "node");
    assert.equal(paused.pause, "drain.mjs");
    assert.deepEqual(scripts(paused.argv), ["drain.mjs", "drain-install.mjs"]);
    assert.deepEqual(paused.argv.slice(paused.argv.indexOf("--kairos"), paused.argv.indexOf("--kairos") + 2), ["--kairos", process.execPath]);
  }
  assert.match(reportText({ code: 0, receipt: null, options: { state: "/s", dryRun: false }, pause: "skipped" }).body, /predates KAI-220's pause, so agents were not paused first/);
  assert.doesNotMatch(reportText({ code: 0, receipt: null, options: { state: "/s", dryRun: false } }).body, /predates/);
});
