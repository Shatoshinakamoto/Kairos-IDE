// M9-C7: user Git setup is preserved. A post-checkout hook that needs node from the captured PATH
// fires under a launchd-style minimal environment; a held index.lock gives E_GIT_LOCKED after the
// 5 s backoff with the lock untouched; no `-c` overrides and no shell; only allowlisted variables
// are captured; SSH_AUTH_SOCK is re-read, never stored; kairosd's own variables win except PATH.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { CAPTURE_ALLOWLIST, Git, LOCK_BACKOFF, captureLoginEnvironment, gitChildEnvironment, parseEnvZ } from "@kairos/git";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { GIT_PATH, IDENTITY, makeRepo, scratch, testGit } from "./helpers.mjs";

/** PATH as this system writes it. */
const path = (...dirs) => dirs.join(delimiter);

const fakeShell = (env) => async (_shell, args, timeoutMs) => {
  assert.deepEqual(args, ["-l", "-c", "env -0"]);
  assert.equal(timeoutMs, 10_000);
  return { ok: true, stdout: Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\0") + "\0" };
};

test("M9-C7: the capture keeps only the allowlist and never stores SSH_AUTH_SOCK", async () => {
  const captured = await captureLoginEnvironment("/bin/zsh", fakeShell({ PATH: "/opt/x/bin:/usr/bin", HOME: "/Users/u", GITHUB_TOKEN: "secret", AWS_SECRET_ACCESS_KEY: "s", SSH_AUTH_SOCK: "/tmp/sock-1", GNUPGHOME: "/g", MULTI: "a\nb" }));
  assert.deepEqual(captured.stored, { PATH: "/opt/x/bin:/usr/bin", HOME: "/Users/u", GNUPGHOME: "/g" });
  assert.equal(captured.sshAuthSock, "/tmp/sock-1");
  for (const key of Object.keys(captured.stored)) assert.ok(CAPTURE_ALLOWLIST.includes(key), key);
  assert.equal("SSH_AUTH_SOCK" in captured.stored, false);
  assert.equal(await captureLoginEnvironment("/bin/zsh", async () => ({ ok: false, stdout: "" })), null);
  assert.deepEqual(parseEnvZ("A=1\0B=x=y\0C=line\nnext\0"), { A: "1", B: "x=y", C: "line\nnext" });
});

test("M9-C7: fill, never override, except PATH; a re-login's new SSH_AUTH_SOCK is used", () => {
  const own = { PATH: path("/usr/bin", "/bin", "/own/bin"), HOME: "/launchd/home", KAIROSD_ONLY: "1" };
  const stored = { PATH: path("/opt/node/bin", "/usr/bin"), HOME: "/captured/home", LANG: "en_US.UTF-8" };
  const first = gitChildEnvironment(own, stored, "/tmp/sock-1");
  assert.equal(first.HOME, "/launchd/home", "a variable kairosd already has passes unchanged");
  assert.equal(first.LANG, "en_US.UTF-8", "a missing variable is filled");
  assert.equal(first.PATH, path("/opt/node/bin", "/usr/bin", "/bin", "/own/bin"), "captured PATH first, then kairosd's missing entries");
  assert.equal(first.KAIROSD_ONLY, "1");
  assert.equal(first.SSH_AUTH_SOCK, "/tmp/sock-1");
  const afterRelogin = gitChildEnvironment(own, stored, "/tmp/sock-2");
  assert.equal(afterRelogin.SSH_AUTH_SOCK, "/tmp/sock-2");
  assert.equal(gitChildEnvironment({ ...own, SSH_AUTH_SOCK: "/launchd/sock" }, stored, "/tmp/sock-2").SSH_AUTH_SOCK, "/launchd/sock");
});

test("M9-C7: a post-checkout hook needing node from the captured PATH fires on 20 of 20 provisions under a minimal environment", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const log = join(s.dir, "hook.log");
  const hook = join(repo.commonDir, "hooks", "post-checkout");
  writeFileSync(hook, `#!/usr/bin/env node\nrequire("node:fs").appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");\n`);
  chmodSync(hook, 0o755);
  // launchd's minimal environment, and what Windows gives every program: no node on PATH.
  const system = process.env.SystemRoot ?? "C:\\Windows";
  const plain = IS_WINDOWS ? [join(system, "System32"), system] : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  const minimal = { PATH: path(...plain), HOME: process.env.HOME ?? "/", ...IDENTITY };
  const stored = { PATH: path(dirname(process.execPath), ...plain.slice(0, 2)) };

  const control = new Git({ gitPath: GIT_PATH, env: gitChildEnvironment(minimal, {}, null) });
  // Without the captured PATH, /usr/bin/env cannot find node: the hook exits 127, and Git
  // reports the hook's failure although it created the worktree.
  await assert.rejects(control.worktreeAdd(repo, join(s.dir, "control"), "kairos/control", repo.head), { code: "E_GIT_FAILED" });
  assert.equal(existsSync(log), false, "control: the hook never ran node");

  const runs = [];
  const g = new Git({ gitPath: GIT_PATH, env: gitChildEnvironment(minimal, stored, null), onRun: (args) => runs.push(args) });
  for (let i = 0; i < 20; i += 1) await g.worktreeAdd(repo, join(s.dir, "wt", String(i)), `kairos/p-${i}`, repo.head);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 20);
  assert.equal(runs.filter((args) => args.includes("-c")).length, 0, "no -c overrides");
});

test("M9-C7: an agent's held index.lock gives E_GIT_LOCKED after the 5 s backoff, and the lock is untouched", async (t) => {
  const s = scratch();
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const g = testGit();
  const path = join(s.dir, "wt");
  await g.worktreeAdd(repo, path, "kairos/locked", repo.head);
  const lock = join((await g.gitDirs(path)).gitDir, "index.lock");
  writeFileSync(lock, "held by the agent\n");
  const hash = () => createHash("sha256").update(readFileSync(lock)).digest("hex");
  const before = hash();
  const started = Date.now();
  await assert.rejects(g.detach(path), { code: "E_GIT_LOCKED", retryable: true });
  assert.ok(Date.now() - started >= LOCK_BACKOFF.totalMs, "waited out the full backoff");
  assert.equal(existsSync(lock), true);
  assert.equal(hash(), before);
});

test("M9-C7 lint: packages/git runs Git through execFile only, with no shell and no -c", () => {
  // KAI-193: `gh repo clone` leads its own process group, which only spawn can start. It is gh, not Git, with an argument array.
  const ghClone = "spawn(this.ghPath, args, {";
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
  for (const file of readdirSync(src).filter((f) => f.endsWith(".ts"))) {
    const text = readFileSync(join(src, file), "utf8").replace(ghClone, "");
    assert.doesNotMatch(text, /(?<![.\w])(exec|execSync|spawn|spawnSync|execFileSync)\(/, `${file}: only execFile`);
    assert.doesNotMatch(text, /shell:\s*true/, `${file}: no shell`);
    assert.doesNotMatch(text, /\["-c",|"-c"\]/, `${file}: no -c override in a Git argv`);
  }
});

test("M9-C7 LFS: not tested when git-lfs is absent, and the run says so", async (t) => {
  const g = testGit();
  const run = await g.run(["lfs", "version"], { cwd: "/", read: true });
  if (run.code !== 0) {
    t.diagnostic("git-lfs is not installed on this machine: the LFS clause of M9-C7 is NOT TESTED");
    t.skip("git-lfs not installed: LFS not tested");
    return;
  }
  t.diagnostic("git-lfs is installed but the LFS fixture is not built yet: NOT TESTED");
  t.skip("LFS fixture pending");
});
