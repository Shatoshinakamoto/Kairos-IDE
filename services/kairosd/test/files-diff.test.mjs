// `file.diff` (KAI-091 lane 9; outline 3.7): an agent worktree against its workspace base_oid,
// on a real temp Git repository. Lane 2's fixture seeds storage; this suite makes its worktree a
// repository, records base_oid, then changes files every way the Changes panel shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git, gitChildEnvironment } from "@kairos/git";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { cliDiffGit, createDiffService, DIFF_MAX_FILES } from "../dist/files-api/index.js";
import { createHash } from "node:crypto";
import { findProgram, IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { code, filesFixture } from "./files-helpers.mjs";

const T = { timeout: 120_000 };
const GIT = process.env["KAIROS_GIT"] ?? (IS_WINDOWS ? findProgram("git") : "/usr/bin/git");
const ENV = { ...gitChildEnvironment(process.env, {}, null), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (cwd, ...args) => execFileSync(GIT, args, { cwd, env: ENV, encoding: "utf8" }).trim();
const frameBytes = (body) => Buffer.byteLength(JSON.stringify({ v: 1, kind: "res", id: uuidv7(), type: "file.diff", ok: true, body }));

/** Every argv the service runs, for the read-only audit. */
function auditedGit(runs, timeouts) {
  return new Git({ gitPath: GIT, env: ENV, onRun: (args) => runs.push([...args]), ...(timeouts ? { timeouts } : {}) });
}

/** The lane 2 fixture with its worktree turned into a repository at a base commit. */
async function diffFixture(t, { timeouts } = {}) {
  const runs = [];
  const f = await filesFixture(t, { serviceOptions: { git: cliDiffGit(auditedGit(runs, timeouts)) } });
  const w = f.worktree;
  git(w, "init", "-q", "-b", "main");
  writeFileSync(join(w, ".gitignore"), "ignored/\n*.log\n");
  writeFileSync(join(w, "README.md"), "# Title\n\nline two\nline three\n");
  writeFileSync(join(w, "keep.txt"), "unchanged\n");
  writeFileSync(join(w, "gone.txt"), "a\nb\nc\n");
  mkdirSync(join(w, "src"));
  writeFileSync(join(w, "src", "old-name.ts"), Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
  writeFileSync(join(w, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 1, 2, 3]));
  git(w, "add", "-A");
  git(w, "commit", "-q", "-m", "base");
  const base = git(w, "rev-parse", "HEAD");
  await f.store.sql("UPDATE workspaces SET base_oid = ? WHERE id = ?", base, f.ids.workspace);
  const diff = (extra = {}) => f.call("file.diff", { root: f.roots.workspace, ...extra });
  return { ...f, w, base, runs, diff };
}

/** Changes every kind: committed, staged, unstaged, untracked, deleted, renamed, binary. */
function change(w) {
  writeFileSync(join(w, "README.md"), "# Title\n\nline two changed\nline three\nline four\n");
  git(w, "commit", "-q", "-am", "agent commit");
  renameSync(join(w, "src", "old-name.ts"), join(w, "src", "new-name.ts"));
  writeFileSync(join(w, "src", "new-name.ts"), readFileSync(join(w, "src", "new-name.ts"), "utf8").replace("v3 = 3", "v3 = 33"));
  git(w, "add", "-A", "src");
  unlinkSync(join(w, "gone.txt"));
  writeFileSync(join(w, "staged-new.md"), "staged\n");
  git(w, "add", "staged-new.md");
  writeFileSync(join(w, "untracked.md"), "one\ntwo\nthree");
  writeFileSync(join(w, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 9, 9, 9, 9]));
  mkdirSync(join(w, "ignored"));
  writeFileSync(join(w, "ignored", "secret.txt"), "never listed\n");
  writeFileSync(join(w, "debug.log"), "never listed\n");
}

test("file.diff lists committed, staged, unstaged, untracked, deleted, renamed and binary changes against base_oid, sorted, with counts", T, async (t) => {
  const f = await diffFixture(t);
  change(f.w);
  const body = await f.diff();
  assert.equal(body.base_oid, f.base);
  assert.equal(body.head_oid, git(f.w, "rev-parse", "HEAD"));
  assert.notEqual(body.head_oid, f.base);
  assert.equal(body.truncated, false);
  assert.deepEqual(body.files, [
    { path: "README.md", old_path: null, status: "modified", additions: 2, deletions: 1, binary: false },
    { path: "gone.txt", old_path: null, status: "deleted", additions: 0, deletions: 3, binary: false },
    { path: "logo.png", old_path: null, status: "modified", additions: 0, deletions: 0, binary: true },
    { path: "src/new-name.ts", old_path: "src/old-name.ts", status: "renamed", additions: 1, deletions: 1, binary: false },
    { path: "staged-new.md", old_path: null, status: "added", additions: 1, deletions: 0, binary: false },
    { path: "untracked.md", old_path: null, status: "added", additions: 3, deletions: 0, binary: false },
  ]);
  assert.ok(!body.files.some((e) => e.path.startsWith("ignored") || e.path.endsWith(".log") || e.path === "keep.txt"));
});

test("file.diff with path returns base and work texts; a rename reads its base from old_path; deleted and untracked sides are null", T, async (t) => {
  const f = await diffFixture(t);
  change(f.w);
  const readme = await f.diff({ path: "README.md" });
  assert.equal(readme.base_text, "# Title\n\nline two\nline three\n");
  assert.equal(readme.work_text, "# Title\n\nline two changed\nline three\nline four\n");
  assert.equal(readme.binary, false);
  assert.equal(readme.too_large, false);
  assert.equal(readme.base_oid, f.base);

  const renamed = await f.diff({ path: "src/new-name.ts", old_path: "src/old-name.ts" });
  assert.match(renamed.base_text, /v3 = 3;/);
  assert.match(renamed.work_text, /v3 = 33;/);
  assert.equal(renamed.old_path, "src/old-name.ts");
  // Without old_path the new name has no base blob.
  assert.equal((await f.diff({ path: "src/new-name.ts" })).base_text, null);

  const gone = await f.diff({ path: "gone.txt" });
  assert.deepEqual([gone.base_text, gone.work_text], ["a\nb\nc\n", null]);
  const fresh = await f.diff({ path: "untracked.md" });
  assert.deepEqual([fresh.base_text, fresh.work_text], [null, "one\ntwo\nthree"]);
  const png = await f.diff({ path: "logo.png" });
  assert.deepEqual([png.binary, png.base_text, png.work_text], [true, null, null]);
  const same = await f.diff({ path: "keep.txt" });
  assert.equal(same.base_text, same.work_text);
  await assert.rejects(f.diff({ path: "never-existed.md" }), code("E_NOT_FOUND"));
});

test("file.diff marks a large file too_large within the 240,000-byte text budget, and a non-UTF-8 file binary", T, async (t) => {
  const f = await diffFixture(t);
  writeFileSync(join(f.w, "big.txt"), "x".repeat(150_000) + "\n");
  git(f.w, "add", "big.txt");
  git(f.w, "commit", "-q", "-m", "big");
  await f.store.sql("UPDATE workspaces SET base_oid = ? WHERE id = ?", git(f.w, "rev-parse", "HEAD"), f.ids.workspace);
  writeFileSync(join(f.w, "big.txt"), "y".repeat(150_000) + "\n");
  const big = await f.diff({ path: "big.txt" });
  assert.deepEqual([big.too_large, big.binary, big.base_text, big.work_text], [true, false, null, null]);
  // One side alone under budget passes.
  writeFileSync(join(f.w, "half.txt"), "z".repeat(200_000));
  const half = await f.diff({ path: "half.txt" });
  assert.equal(half.too_large, false);
  assert.equal(half.work_text.length, 200_000);
  assert.ok(frameBytes(half) < 262_144, `${frameBytes(half)} frame bytes`);
  // Escapes count: 100,000 newlines are 100,000 bytes on disk and 200,000 encoded, twice over budget with a base.
  writeFileSync(join(f.w, "lines.txt"), "\n".repeat(130_000));
  assert.equal((await f.diff({ path: "lines.txt" })).too_large, true);
  writeFileSync(join(f.w, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  assert.equal((await f.diff({ path: "latin1.txt" })).binary, true);
  // A BOM is dropped, as file.read drops it.
  writeFileSync(join(f.w, "bom.md"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hi\n")]));
  assert.equal((await f.diff({ path: "bom.md" })).work_text, "hi\n");
});

test("file.diff refuses a missing base: no base_oid recorded, or a base commit the repository lacks", T, async (t) => {
  const f = await diffFixture(t);
  await f.store.sql("UPDATE workspaces SET base_oid = NULL WHERE id = ?", f.ids.workspace);
  await assert.rejects(f.diff(), code("E_NOT_FOUND", (e) => e.details?.reason === "no_base"));
  await f.store.sql("UPDATE workspaces SET base_oid = ? WHERE id = ?", "a".repeat(40), f.ids.workspace);
  await assert.rejects(f.diff(), code("E_NOT_FOUND", (e) => e.details?.reason === "base_missing" && e.details?.base_oid === "a".repeat(40)));
  await assert.rejects(f.diff({ path: "README.md" }), code("E_NOT_FOUND"));
});

test("file.diff keeps Lane 2's root and path rules: workspace roots only, no traversal, no .git, symlinks inside the root", T, async (t) => {
  const f = await diffFixture(t);
  const handler = f.handlers.get("file.diff").handler;
  const human = { role: "desktop", readonly: false, binding: null };
  await assert.rejects(handler(human, { root: f.roots.task }), code("E_INVALID_ARGUMENT"));
  await assert.rejects(handler(human, { root: { kind: "workspace", agent_id: uuidv7() } }), code("E_NOT_FOUND"));
  await assert.rejects(handler(human, { root: { kind: "workspace", agent_id: f.ids.trashedAgent } }), code("E_WORKSPACE_UNAVAILABLE"));
  await assert.rejects(f.diff({ path: "../outside.txt" }), code("E_PATH_TRAVERSAL"));
  await assert.rejects(f.diff({ path: ".git/config" }), code("E_PATH_TRAVERSAL"));
  await assert.rejects(f.diff({ path: "README.md", old_path: "../../etc/passwd" }), code("E_PATH_TRAVERSAL"));
  // A symlink diffs as its target text, the way Git stores it; one through an escaping folder is refused.
  symlinkSync("README.md", join(f.w, "link.md"));
  const link = await f.diff({ path: "link.md" });
  assert.equal(link.work_text, "README.md");
  assert.ok((await f.diff()).files.some((e) => e.path === "link.md" && e.additions === 1));
  symlinkSync(tmpdir(), join(f.w, "escape"), "junction");
  await assert.rejects(f.diff({ path: "escape/x.txt" }), code("E_PATH_SYMLINK"));
});

test("file.diff is bounded: at most 5,000 files and 240,000 encoded bytes, truncated: true, frame under the control-body cap", T, async (t) => {
  const f = await diffFixture(t);
  const dir = join(f.w, "many", "components");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < DIFF_MAX_FILES + 200; i += 1) writeFileSync(join(dir, `Component${String(i).padStart(5, "0")}.tsx`), "x\n");
  const body = await f.diff();
  assert.equal(body.truncated, true);
  assert.ok(body.files.length > 1_000 && body.files.length <= DIFF_MAX_FILES, `${body.files.length} files`);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 240_000);
  assert.ok(frameBytes(body) < 262_144);
  assert.equal(body.files[0].path, "many/components/Component00000.tsx");
  assert.equal(body.files[0].additions, 1);
});

test("file.diff stops counting untracked lines past its read budget and says counts_truncated", T, async (t) => {
  const f = await diffFixture(t);
  writeFileSync(join(f.w, "a.txt"), "1\n2\n");
  writeFileSync(join(f.w, "b.txt"), "x".repeat(4_096) + "\n");
  const runs = [];
  const service = createDiffService({
    resolver: { resolve: async () => ({ kind: "workspace", path: f.w, readOnly: false, baseOid: f.base }) },
    git: cliDiffGit(auditedGit(runs)),
    countBudget: 1_024,
  });
  const body = await service.diff({ root: f.roots.workspace });
  assert.equal(body.counts_truncated, true);
  const a = body.files.find((e) => e.path === "a.txt");
  const b = body.files.find((e) => e.path === "b.txt");
  assert.equal(a.additions, 2);
  assert.equal(b.additions, 0);
  assert.equal(ksp.kspRegistry().validateBody("file.diff", "response", body), null);
});

test("file.diff only reads: the Git argv set is read-only and the repository's index, refs and HEAD are untouched", T, async (t) => {
  const f = await diffFixture(t);
  change(f.w);
  const gitDir = join(f.w, ".git");
  const snapshot = () => {
    const files = ["index", "HEAD", "ORIG_HEAD", "FETCH_HEAD"].filter((n) => { try { statSync(join(gitDir, n)); return true; } catch { return false; } });
    return JSON.stringify({ files: files.map((n) => [n, readFileSync(join(gitDir, n)).toString("base64"), statSync(join(gitDir, n)).mtimeMs]), refs: git(f.w, "for-each-ref"), objects: readdirSync(join(gitDir, "objects")).sort() });
  };
  const before = snapshot();
  await f.diff();
  for (const path of ["README.md", "gone.txt", "logo.png", "untracked.md"]) await f.diff({ path });
  await f.diff({ path: "src/new-name.ts", old_path: "src/old-name.ts" });
  assert.equal(snapshot(), before);
  assert.ok(f.runs.some((args) => args[0] === "cat-file" && args[1] === "blob"), "blob reads go through the shared, audited runner");
  const verbs = new Set(f.runs.map((args) => args[0]));
  assert.deepEqual([...verbs].sort(), ["cat-file", "diff", "ls-files", "ls-tree", "rev-parse"]);
  for (const args of f.runs) assert.ok(!args.includes("-c"), `no -c override: ${args.join(" ")}`);
  for (const args of f.runs.filter((a) => a[0] === "diff")) {
    assert.ok(args.includes("--no-ext-diff") && args.includes("--no-textconv"), args.join(" "));
  }
});

test("file.diff Git calls time out into E_GIT_FAILED with error_class timeout", T, async (t) => {
  const f = await diffFixture(t, { timeouts: { read: 1 } });
  await assert.rejects(f.diff(), (error) => {
    const e = error?.error;
    assert.equal(e?.code, "E_GIT_FAILED", JSON.stringify(e));
    assert.equal(e.details?.error_class, "timeout");
    return true;
  });
});

test("file.diff is registered as a Files Query for desktop and cli, with no hook grants", () => {
  const row = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/messages.json", import.meta.url), "utf8")).messages.find((m) => m.type === "file.diff");
  assert.equal(row.class, "Query");
  assert.deepEqual(row.roles, ["desktop", "cli"]);
  assert.deepEqual(row.hook_tokens, []);
});

test("kairosd serves file.diff on the wire: strict schemas, desktop role, workspace roots resolved from storage", { timeout: 60_000 }, async (t) => {
  const { socketPath, startReady, tempSupport } = await import("./helpers.mjs");
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const unknown = await c.request("file.diff", { root: { kind: "workspace", agent_id: uuidv7() } });
  assert.equal(unknown.error?.code, "E_NOT_FOUND", JSON.stringify(unknown));
  const one = await c.request("file.diff", { root: { kind: "workspace", agent_id: uuidv7() }, path: "a.md" });
  assert.equal(one.error?.code, "E_NOT_FOUND", JSON.stringify(one));
});

// Review of 909eba9 ------------------------------------------------------------------------

test("review 1: file.diff never rewrites or locks the real index, even when a tracked file's stat data is stale", T, async (t) => {
  const f = await diffFixture(t);
  // Content unchanged, stat dirty: plain `git diff <base>` would refresh and rewrite the index.
  const later = new Date(Date.now() + 5_000);
  utimesSync(join(f.w, "README.md"), later, later);
  utimesSync(join(f.w, "keep.txt"), later, later);
  const index = join(f.w, ".git", "index");
  const hash = () => createHash("sha256").update(readFileSync(index)).digest("hex");
  const before = { hash: hash(), mtime: statSync(index).mtimeMs };
  const seen = [];
  const watcher = watch(join(f.w, ".git"), (_event, name) => { if (name !== null) seen.push(String(name)); });
  t.after(() => watcher.close());
  const body = await f.diff();
  await f.diff();
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(body.files, [], "a touched but unchanged file is not a change");
  assert.equal(hash(), before.hash, "the real index bytes are unchanged");
  assert.equal(statSync(index).mtimeMs, before.mtime);
  assert.ok(!seen.includes("index.lock"), `no index.lock under .git: ${seen.join(", ")}`);
  assert.ok(!existsSync(`${index}.lock`));
  // The low-level operations copy the index themselves when a caller passes no copy.
  const direct = cliDiffGit(auditedGit([]));
  await Promise.all([direct.nameStatus(f.w, f.base), direct.numstat(f.w, f.base), direct.untracked(f.w)]);
  assert.equal(hash(), before.hash, "direct DiffGit calls leave the real index alone too");
  // Sanity: the same touch makes plain `git diff` rewrite the index, so the check can fail.
  git(f.w, "diff", "--quiet", f.base, "--");
  assert.notEqual(hash(), before.hash, "plain git diff refreshes the index");
});

test("review 1: an agent's git add during a review is never blocked by an index lock", T, async (t) => {
  const f = await diffFixture(t);
  for (let i = 0; i < 40; i += 1) writeFileSync(join(f.w, `n${i}.txt`), `${i}\n`);
  const later = new Date(Date.now() + 5_000);
  utimesSync(join(f.w, "README.md"), later, later);
  const reviews = Promise.all(Array.from({ length: 6 }, () => f.diff()));
  for (let i = 0; i < 10; i += 1) git(f.w, "add", `n${i}.txt`);
  await reviews;
  assert.match(git(f.w, "status", "--porcelain"), /^A  n9\.txt$/m);
});

test("review 2: tracked changes fill the list before untracked files, so a flood of untracked files never hides src/a.ts", T, async (t) => {
  const f = await diffFixture(t);
  mkdirSync(join(f.w, "src", "a-dir"), { recursive: true });
  writeFileSync(join(f.w, "src", "old-name.ts"), "changed\n");
  const deps = join(f.w, "a_node_modules", "pkg");
  mkdirSync(deps, { recursive: true });
  for (let i = 0; i < DIFF_MAX_FILES + 500; i += 1) writeFileSync(join(deps, `m${String(i).padStart(5, "0")}.js`), "x\n");
  const body = await f.diff();
  assert.equal(body.truncated, true);
  assert.ok(body.files.some((e) => e.path === "src/old-name.ts" && e.status === "modified"), "the tracked change survives truncation");
  assert.ok(body.files.length <= DIFF_MAX_FILES);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 240_000);
  assert.deepEqual(body.files.map((e) => e.path), [...body.files.map((e) => e.path)].sort(), "the response stays in path order");
});

test("review nit: untracked line counts stop at the deadline and say counts_truncated", T, async (t) => {
  const f = await diffFixture(t);
  for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(f.w, name), "1\n2\n");
  let clock = 0;
  const service = createDiffService({
    resolver: { resolve: async () => ({ kind: "workspace", path: f.w, readOnly: false, baseOid: f.base }) },
    git: cliDiffGit(auditedGit([])),
    countDeadlineMs: 10,
    now: () => (clock += 6),
  });
  const body = await service.diff({ root: f.roots.workspace });
  assert.equal(body.counts_truncated, true);
  assert.deepEqual(body.files.map((e) => [e.path, e.additions]), [["a.txt", 2], ["b.txt", 0], ["c.txt", 0]]);
});

test("review nit: core.fsmonitor never runs under file.diff", T, async (t) => {
  const f = await diffFixture(t);
  const marker = join(f.w, "..", "fsmonitor-ran");
  const hook = join(f.w, "..", "fsmonitor.sh");
  // Git gives this setting to its own shell, on Windows too. A shell drops "\", and a small Git has no `touch`.
  const forShell = (path) => (IS_WINDOWS ? path.replaceAll("\\", "/") : path);
  writeFileSync(hook, `#!/bin/sh\n: >"${forShell(marker)}"\nexit 1\n`);
  chmodSync(hook, 0o755);
  git(f.w, "config", "core.fsmonitor", forShell(hook));
  writeFileSync(join(f.w, "README.md"), "changed\n");
  await f.diff();
  await f.diff({ path: "README.md" });
  assert.equal(existsSync(marker), false, "the configured fsmonitor hook did not run");
  // Sanity: Git itself runs it, so the probe can fail.
  git(f.w, "diff", "--quiet", "HEAD", "--", "keep.txt");
  assert.equal(existsSync(marker), true, "plain git runs core.fsmonitor");
  rmSync(marker, { force: true });
});

test("review nits: line-ending and BOM-only changes are flagged; a file replaced by a folder reads deleted; a nested repository reads binary", T, async (t) => {
  const f = await diffFixture(t);
  writeFileSync(join(f.w, "keep.txt"), "unchanged\r\n");
  const crlf = await f.diff({ path: "keep.txt" });
  assert.deepEqual([crlf.eol_changed, crlf.bom_changed], [true, false]);
  writeFileSync(join(f.w, "keep.txt"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("unchanged\n")]));
  const bom = await f.diff({ path: "keep.txt" });
  assert.deepEqual([bom.eol_changed, bom.bom_changed, bom.base_text === bom.work_text], [false, true, true]);
  const plain = await f.diff({ path: "README.md" });
  assert.deepEqual([plain.eol_changed, plain.bom_changed], [false, false]);
  unlinkSync(join(f.w, "gone.txt"));
  mkdirSync(join(f.w, "gone.txt"));
  writeFileSync(join(f.w, "gone.txt", "inner.md"), "x\n");
  const replaced = await f.diff({ path: "gone.txt" });
  assert.deepEqual([replaced.base_text, replaced.work_text, replaced.binary], ["a\nb\nc\n", null, false]);
  const list = await f.diff();
  assert.ok(list.files.some((e) => e.path === "gone.txt" && e.status === "deleted"));
  assert.ok(list.files.some((e) => e.path === "gone.txt/inner.md" && e.status === "added"));
  const nested = join(f.w, "vendor-repo");
  mkdirSync(nested);
  git(nested, "init", "-q");
  writeFileSync(join(nested, "x.txt"), "x\n");
  git(nested, "add", "x.txt");
  git(nested, "commit", "-qm", "x");
  const withNested = await f.diff();
  assert.ok(withNested.files.some((e) => e.path === "vendor-repo" && e.binary), JSON.stringify(withNested.files.map((e) => e.path)));
  assert.equal((await f.diff({ path: "vendor-repo" })).binary, true);
});

test("Git.runBytes stops at maxBytes, reports truncated, and goes through the argv audit", T, async (t) => {
  const f = await diffFixture(t);
  const runs = [];
  const g = auditedGit(runs);
  const oid = git(f.w, "rev-parse", `${f.base}:README.md`);
  const head = await g.runBytes(["cat-file", "blob", oid], { cwd: f.w, read: true, maxBytes: 4 });
  assert.deepEqual([head.truncated, head.bytes.toString()], [true, "# Ti"]);
  const whole = await g.runBytes(["cat-file", "blob", oid], { cwd: f.w, read: true, maxBytes: 1_000 });
  assert.deepEqual([whole.truncated, whole.bytes.toString()], [false, "# Title\n\nline two\nline three\n"]);
  assert.equal(runs.length, 2);
});
