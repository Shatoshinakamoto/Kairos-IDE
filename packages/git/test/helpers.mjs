// Scratch repositories for the M9 tests. Every Git call here goes through execFileSync with an
// argument array and a fixed identity, so a fixture never depends on the developer's config.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git } from "@kairos/git";
import { findProgram } from "../../../conformance/lib/system.mjs";

export const IDENTITY = {
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@localhost",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@localhost",
};

export const GIT_PATH = findProgram("git");

/** A Git with the test process's environment plus a fixed identity; no global config dependence for commits. */
export function testGit(overrides = {}) {
  return new Git({ gitPath: GIT_PATH, env: { ...process.env, ...IDENTITY }, ...overrides });
}

export function scratch(prefix = "kairos-git-") {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  // Windows refuses to delete a file for the moment in which another program, such as a virus scanner, looks at it: try again.
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

export function git(cwd, ...args) {
  return execFileSync(GIT_PATH, args, { cwd, encoding: "utf8", env: { ...process.env, ...IDENTITY, GIT_TERMINAL_PROMPT: "0" } }).trim();
}

/** A repository with one commit on `main` and a tracked file. */
export function makeRepo(parent, name = "repo") {
  const path = join(parent, name);
  execFileSync(GIT_PATH, ["init", "-q", "-b", "main", path]);
  // Git for Windows is installed with core.autocrlf=true, which writes other line endings than the test committed.
  git(path, "config", "core.autocrlf", "false");
  writeFileSync(join(path, "README.md"), "fixture\n");
  git(path, "add", "README.md");
  git(path, "commit", "-q", "-m", "init");
  return { primary: path, commonDir: join(path, ".git"), head: git(path, "rev-parse", "HEAD") };
}

/** Hash of every file under `root` except `.git` and `.worktrees`: the working-tree snapshot for M9-C10. */
export function treeHash(root) {
  const hash = createHash("sha256");
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      if (rel === "" && (name === ".git" || name === ".worktrees")) continue;
      const full = join(dir, name);
      const relative = rel === "" ? name : `${rel}/${name}`;
      if (statSync(full).isDirectory()) walk(full, relative);
      else hash.update(relative).update("\0").update(readFileSync(full)).update("\0");
    }
  };
  walk(root, "");
  return hash.digest("hex");
}

/** Every ref and its target, for before-and-after comparison. */
export function refs(primary) {
  return git(primary, "for-each-ref", "--format=%(refname) %(objectname)");
}

export const uuid = () => crypto.randomUUID();
