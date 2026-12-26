// KWB-18: what the command line itself does on Windows with a feature that is switched off there. Most
// commands only ask kairosd, which refuses (services/kairosd/test/platform-gate*.test.mjs). `kairos node`
// starts ssh from this process, and `kairos canvas` sends a path that Windows writes differently, so their
// refusals are tested here, with process.platform set to win32.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { featuresOff } from "@kairos/domain/platform-features";
import { EXIT, describeError, run } from "@kairos/cli";
import { finishedWorktreesHelp, removeLine, switchedOffHelp, trashLine } from "../dist/cli.js";

test("kairos node on Windows: each command that would connect says why not, and starts nothing", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kairos-cli-off-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // A copied SSH config that names the node: the refusal must not depend on it being absent.
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh", "config"), "Host build-2\n  HostName 192.0.2.1\n");
  const support = join(home, "support");
  mkdirSync(support);
  const started = [];
  const spawn = (file) => { started.push(file); throw new Error("a program started"); };
  const cli = async (args) => {
    let out = "";
    let err = "";
    const cut = args.includes("--") ? args.indexOf("--") : args.length;
    const code = await run([...args.slice(0, cut), "--support", support, ...args.slice(cut)], {
      io: { out: (s) => { out += s; }, err: (s) => { err += s; } }, env: { PATH: process.env.PATH, HOME: home }, cwd: home,
      nodes: { spawn, home, runner: async (file) => spawn(file), terminal: true },
    });
    return { code, out, err };
  };
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...real, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", real));
  for (const args of [
    ["node", "run", "--node", "build-2", "--", "id; true"],
    ["node", "run", "--node", "build-2", "--detach", "--", "id"],
    ["node", "jobs", "--node", "build-2"],
    ["node", "log", "job1", "--node", "build-2"],
    ["node", "cancel", "job1", "--node", "build-2"],
    ["node", "push", ".ssh", "--node", "build-2"],
    ["node", "pull", "x", "--node", "build-2"],
    ["node", "accounts", "--node", "build-2"],
    ["node", "sign-in", "codex", "--node", "build-2"],
    ["node", "configure", "build-2", "--queue", "/srv/jobs"],
  ]) {
    const { code, out, err } = await cli(args);
    assert.equal(code, EXIT.refused, `${args.join(" ")}: ${err}`);
    assert.match(err, /Cluster nodes and screen sharing are not available on Windows yet\.\n$/, args.join(" "));
    assert.equal(out, "");
  }
  assert.deepEqual(started, []);
  assert.deepEqual(readdirSync(support), [], "nothing is stored");
  assert.deepEqual(readdirSync(home).sort(), [".ssh", "support"], "no folder for ssh's shared connections is made");
});

test("kairos canvas on Windows: each command gives the reason, not a complaint about the path", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kairos-cli-off-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, "page.html");
  writeFileSync(file, "<!doctype html>");
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...real, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", real));
  for (const args of [["open", file, "--task", "A-1"], ["await", file, "--task", "A-1"], ["end", file, "--task", "A-1"], ["list"], ["pending"], ["browser", file, "--task", "A-1"]]) {
    let out = "";
    let err = "";
    // No kairosd runs for this support folder: an answer other than "refused" would mean that it was asked.
    const code = await run(["canvas", ...args, "--support", join(home, "support")], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } }, env: { PATH: process.env.PATH, HOME: home }, cwd: home });
    assert.equal(code, EXIT.refused, `${args.join(" ")}: ${err}`);
    assert.match(err, /^kairos canvas: The prototype canvas is switched off on Windows, .+\.\n$/);
    assert.equal(out, "");
  }
});

test("a Windows path that the protocol cannot carry yet is explained, and only there", () => {
  const refusal = (pointer, keyword = "pattern") => ({ code: "E_SCHEMA", retryable: false, message: "bad request", details: { pointer, keyword } });
  assert.match(describeError(refusal("/path"), "win32"), /Kairos cannot use a Windows folder or file here yet\. A later version will · at \/path \(pattern\)$/);
  for (const [error, platform] of [[refusal("/path"), "darwin"], [refusal("/path"), "linux"], [refusal("/slug"), "win32"], [refusal("/relative_path"), "win32"], [refusal("/path", "required"), "win32"]]) {
    assert.doesNotMatch(describeError(error, platform), /Windows folder/, `${error.details.pointer} ${error.details.keyword} ${platform}`);
  }
});

test("the help and the clean-up preview say what is lost on Windows, and stay as they were elsewhere", () => {
  assert.match(finishedWorktreesHelp("win32"), /stay until you run kairos cleanup/);
  assert.match(finishedWorktreesHelp("win32"), /Files that Git ignores, such as \.env, are lost\./);
  assert.match(trashLine("win32"), /^deleted {3}at once .*\.env, are lost\.$/);
  // A worktree without uncommitted changes is the usual case, and it loses its ignored files too.
  assert.match(removeLine("win32"), /^removed {3}at once \(no uncommitted changes\)\. .*\.env, are lost\.$/);
  // `kairos cleanup` keeps no order to restore (restore_on_reopen belongs to the automatic path only).
  assert.match(finishedWorktreesHelp("win32"), /restores only worktrees that the automatic clean-up removed, not\nthose you removed with kairos cleanup\./);
  for (const row of featuresOff("win32")) assert.ok(switchedOffHelp("win32").includes(row.reason), row.title);
  for (const platform of ["darwin", "linux"]) {
    assert.match(finishedWorktreesHelp(platform), /worktrees at once\.\n.*\n.*goes to the Mac Trash/);
    assert.match(finishedWorktreesHelp(platform), /\nMoving the task back to the queue restores the worktrees whose work was not integrated\. A\nworktree with a live session waits until the session ends; .*\non its own\.$/);
    assert.equal(removeLine(platform), "removed   at once (no uncommitted changes)");
    assert.match(trashLine(platform), /^trash {5}to the .* Trash \(uncommitted changes/);
    assert.equal(switchedOffHelp(platform), "");
  }
  for (const text of [finishedWorktreesHelp("win32"), removeLine("win32"), trashLine("win32"), switchedOffHelp("win32")]) assert.doesNotMatch(text, /Trash|Mac Trash/);
});
