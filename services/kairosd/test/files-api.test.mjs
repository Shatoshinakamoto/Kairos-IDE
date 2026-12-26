// The Files group over real storage and temp directories (KAI-091 lane 2, draft M17 sections 4 to 7).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { uuidv7 } from "@kairos/storage";
import { isWindowsAlias } from "../dist/files-api/paths.js";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { code, filesFixture } from "./files-helpers.mjs";

const rev = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const T = { timeout: 60_000 };

test("M17 roots: workspace, task, project and repository resolve from storage to their directories", T, async (t) => {
  const f = await filesFixture(t);
  writeFileSync(join(f.worktree, "w.txt"), "w");
  writeFileSync(join(f.support, "tasks", f.key, "plan.md"), "# Task plan\n");
  writeFileSync(join(f.support, "projects", f.ids.project, "prd.md"), "# PRD\n");
  writeFileSync(join(f.repo, "README.md"), "repo\n");
  assert.deepEqual((await f.call("file.list", { root: f.roots.workspace, path: "" })).entries.map((e) => e.name), ["w.txt"]);
  assert.deepEqual((await f.call("file.list", { root: f.roots.task, path: "" })).entries.map((e) => e.name), ["plan.md"]);
  assert.deepEqual((await f.call("file.list", { root: f.roots.project, path: "" })).entries.map((e) => e.name), ["prd.md"]);
  assert.equal((await f.call("file.read", { root: f.roots.repository, path: "README.md" })).text, "repo\n");
});

test("M17 roots: unknown agent_id, task_id and project_id answer E_NOT_FOUND; a trashed workspace answers E_WORKSPACE_UNAVAILABLE", T, async (t) => {
  const f = await filesFixture(t);
  const list = (root) => f.call("file.list", { root, path: "" });
  await assert.rejects(list({ kind: "workspace", agent_id: uuidv7() }), code("E_NOT_FOUND", (e) => e.details.root_kind === "workspace"));
  await assert.rejects(list({ kind: "workspace", agent_id: f.ids.bare }), code("E_NOT_FOUND", (e) => e.details.reason === "no_workspace"));
  await assert.rejects(list({ kind: "workspace", agent_id: f.ids.trashedAgent }), code("E_WORKSPACE_UNAVAILABLE", (e) => e.details.state === "trashed"));
  await assert.rejects(list({ kind: "task", task_id: uuidv7() }), code("E_NOT_FOUND", (e) => e.details.root_kind === "task"));
  await assert.rejects(list({ kind: "project", project_id: uuidv7() }), code("E_NOT_FOUND"));
  await assert.rejects(list({ kind: "repository", project_id: uuidv7() }), code("E_NOT_FOUND"));
  await assert.rejects(list({ kind: "repository", project_id: f.ids.otherProject }), code("E_NOT_FOUND", (e) => e.details.reason === "no_repository"));
  // The root itself must exist: Bare has no context folder yet.
  await assert.rejects(list({ kind: "project", project_id: f.ids.otherProject }), code("E_NOT_FOUND", (e) => e.details.reason === "root_missing"));
});

// KAI-182: a project's Kairos scratch repository (KAI-099), registered first, yields to a real one added later.
test("M17 roots: the repository root skips a scratch repository registered before the real checkout", T, async (t) => {
  const f = await filesFixture(t);
  const scratchRepo = join(f.support, "scratch-workspaces", f.ids.otherProject);
  const realRepo = join(f.base, "real");
  for (const dir of [scratchRepo, realRepo]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(scratchRepo, "README.md"), "scratch\n");
  writeFileSync(join(realRepo, "README.md"), "real\n");
  const [scratchId, realId] = [uuidv7(), uuidv7()].sort();
  for (const [id, path] of [[scratchId, scratchRepo], [realId, realRepo]]) {
    await f.store.sql("INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES (?, 'files-machine', ?, ?, ?)", id, join(path, ".git"), path, Date.now());
    await f.store.sql("INSERT INTO project_repositories (project_id, repository_id) VALUES (?, ?)", f.ids.otherProject, id);
  }
  assert.equal((await f.call("file.read", { root: { kind: "repository", project_id: f.ids.otherProject }, path: "README.md" })).text, "real\n");
});

test("M17 roots: a symlinked task context folder is refused with E_PATH_SYMLINK (M6 section 4.3 step 2)", T, async (t) => {
  const f = await filesFixture(t);
  const elsewhere = join(f.base, "elsewhere");
  mkdirSync(elsewhere);
  rmSync(join(f.support, "tasks", f.key), { recursive: true });
  symlinkSync(elsewhere, join(f.support, "tasks", f.key), "junction");
  await assert.rejects(f.call("file.list", { root: f.roots.task, path: "" }), code("E_PATH_SYMLINK"));
});

test("M17 file.list: directories first, then names; .git never listed; depth walks pre-order; missing and file paths refused", T, async (t) => {
  const f = await filesFixture(t);
  mkdirSync(join(f.worktree, "src", "nested"), { recursive: true });
  mkdirSync(join(f.worktree, "docs"));
  mkdirSync(join(f.worktree, ".git"));
  writeFileSync(join(f.worktree, ".git", "HEAD"), "ref");
  mkdirSync(join(f.worktree, "src", ".GIT"));
  writeFileSync(join(f.worktree, "b.md"), "bb");
  writeFileSync(join(f.worktree, "A.md"), "a");
  writeFileSync(join(f.worktree, "file10.txt"), "");
  writeFileSync(join(f.worktree, "file9.txt"), "");
  writeFileSync(join(f.worktree, "src", "main.ts"), "x");
  writeFileSync(join(f.worktree, "src", "nested", "deep.ts"), "y");
  symlinkSync("b.md", join(f.worktree, "link.md"));
  const top = await f.call("file.list", { root: f.roots.workspace, path: "" });
  assert.deepEqual(top.entries.map((e) => [e.path, e.kind]), [
    ["docs", "dir"], ["src", "dir"], ["A.md", "file"], ["b.md", "file"], ["file9.txt", "file"], ["file10.txt", "file"], ["link.md", "symlink"],
  ]);
  assert.equal(top.truncated, false);
  assert.equal(top.entries[0].size, null);
  assert.equal(top.entries[3].size, 2);
  assert.ok(top.entries.every((e) => Number.isInteger(e.mtime_ms) && e.mtime_ms > 0));
  const deep = await f.call("file.list", { root: f.roots.workspace, path: "src", depth: 3 });
  assert.deepEqual(deep.entries.map((e) => e.path), ["src/nested", "src/nested/deep.ts", "src/main.ts"]);
  const normalized = await f.call("file.list", { root: f.roots.workspace, path: "./src//" });
  assert.equal(normalized.path, "src");
  await assert.rejects(f.call("file.list", { root: f.roots.workspace, path: "gone" }), code("E_NOT_FOUND"));
  await assert.rejects(f.call("file.list", { root: f.roots.workspace, path: "b.md" }), code("E_INVALID_ARGUMENT"));
});

test("M17 file.list caps at 5,000 entries with truncated: true (byte budget lifted by the test seam)", T, async (t) => {
  const f = await filesFixture(t, { serviceOptions: { listMaxBytes: Infinity } });
  mkdirSync(join(f.worktree, "many"));
  for (let i = 0; i < 5_001; i += 1) writeFileSync(join(f.worktree, "many", `f${i}.txt`), "");
  const full = await f.call("file.list", { root: f.roots.workspace, path: "many" });
  assert.equal(full.entries.length, 5_000);
  assert.equal(full.truncated, true);
  writeFileSync(join(f.worktree, "one.txt"), "");
  const exact = await f.call("file.list", { root: f.roots.workspace, path: "", depth: 2 });
  assert.equal(exact.entries.length, 5_000);
  assert.equal(exact.truncated, true);
});

test("M17 safety: traversal, absolute, backslash and .git paths answer E_PATH_TRAVERSAL on every method", T, async (t) => {
  const f = await filesFixture(t);
  mkdirSync(join(f.worktree, ".git"));
  writeFileSync(join(f.worktree, ".git", "config"), "[core]");
  const bad = ["../outside.txt", "a/../../outside.txt", "a/../b.txt", "/etc/passwd", "a\\b.txt", ".git/config", "src/.Git/x", ".git"];
  // More names that Windows opens as .git, as a hidden stream of a file, on another drive, or as a device.
  if (IS_WINDOWS) bad.push(".git./config", ".git /hooks", ".git::$INDEX_ALLOCATION/config", "real.md:hidden", "C:x.txt", "C:/x.txt", "nul", "docs/COM1.txt");
  for (const path of bad) {
    await assert.rejects(f.call("file.read", { root: f.roots.workspace, path }), code("E_PATH_TRAVERSAL"), path);
    const [entry] = (await f.call("file.stat", { root: f.roots.workspace, paths: [path] })).entries;
    assert.equal(entry.exists, false, path);
    assert.equal(entry.error.code, "E_PATH_TRAVERSAL", path);
    await assert.rejects(f.save(f.roots.workspace, path, "x", null), code("E_PATH_TRAVERSAL"), path);
    await assert.rejects(f.call("file.list", { root: f.roots.workspace, path }), code("E_PATH_TRAVERSAL"), path);
  }
  await assert.rejects(f.call("file.read", { root: f.roots.workspace, path: ".git/config" }), code("E_PATH_TRAVERSAL", (e) => e.details.rule === "git"));
  // The short name of .git on Windows, where the disk has short names: no new file gets in there either.
  await assert.rejects(f.save(f.roots.workspace, "GIT~1/hook", "x", null));
  assert.deepEqual(readdirSync(join(f.worktree, ".git")), ["config"]);
  assert.equal(readFileSync(join(f.worktree, ".git", "config"), "utf8"), "[core]");
  assert.deepEqual(readdirSync(f.base).sort(), ["repo", "support", "trashed", "worktree"]);
});

// Added in this fork on 2026-12-26 (KWB-08).
test("names that Windows reads as another one are told apart, and only there", () => {
  for (const name of [".git.", ".git ", ".git::$INDEX_ALLOCATION", "a.txt:x", "C:", "NUL", "nul.txt", "Com1", "lpt9.md", "con"]) {
    assert.equal(isWindowsAlias(name, "win32"), true, name);
    assert.equal(isWindowsAlias(name, "darwin"), false, name);
  }
  for (const name of [".git", ".gitignore", "null", "console.ts", "com10.txt", "a b.txt", "main.ts", "GIT~1"]) assert.equal(isWindowsAlias(name, "win32"), false, name);
});

test("M17 safety: a symlink resolving outside the root, into .git, or nowhere answers E_PATH_SYMLINK; one inside is followed", T, async (t) => {
  const f = await filesFixture(t);
  writeFileSync(join(f.base, "secret.txt"), "secret");
  mkdirSync(join(f.base, "outdir"));
  mkdirSync(join(f.worktree, ".git"));
  writeFileSync(join(f.worktree, ".git", "config"), "[core]");
  writeFileSync(join(f.worktree, "real.md"), "inside\n");
  symlinkSync(join(f.base, "secret.txt"), join(f.worktree, "out.txt"));
  symlinkSync(join(f.base, "outdir"), join(f.worktree, "outdir"));
  symlinkSync(".git/config", join(f.worktree, "gitlink"));
  symlinkSync("missing.md", join(f.worktree, "dangling.md"));
  symlinkSync("real.md", join(f.worktree, "in.md"));
  for (const path of ["out.txt", "outdir/new.txt", "gitlink", "dangling.md"]) {
    await assert.rejects(f.call("file.read", { root: f.roots.workspace, path }), code("E_PATH_SYMLINK"), path);
    const [entry] = (await f.call("file.stat", { root: f.roots.workspace, paths: [path] })).entries;
    assert.equal(entry.error?.code, "E_PATH_SYMLINK", path);
    assert.equal(entry.disk_revision, null, path);
    await assert.rejects(f.save(f.roots.workspace, path, "x", null), code("E_PATH_SYMLINK"), path);
  }
  await assert.rejects(f.call("file.list", { root: f.roots.workspace, path: "outdir" }), code("E_PATH_SYMLINK"));
  assert.equal(readFileSync(join(f.base, "secret.txt"), "utf8"), "secret");
  assert.deepEqual(readdirSync(join(f.base, "outdir")), []);
  const read = await f.call("file.read", { root: f.roots.workspace, path: "in.md" });
  assert.equal(read.text, "inside\n");
  const [stat] = (await f.call("file.stat", { root: f.roots.workspace, paths: ["in.md"] })).entries;
  assert.equal(stat.kind, "symlink");
  assert.equal(stat.disk_revision, read.disk_revision);
  // A save through an inside symlink writes the target and keeps the link.
  await f.save(f.roots.workspace, "in.md", "changed\n", read.disk_revision);
  assert.equal(readFileSync(join(f.worktree, "real.md"), "utf8"), "changed\n");
  assert.ok(statSync(join(f.worktree, "in.md")).isFile());
});

test("M17 file.read: encoding, line endings, BOM, binary and long-line detection with sha256 disk revisions", T, async (t) => {
  const f = await filesFixture(t);
  const cases = {
    "lf.txt": [Buffer.from("a\nb\n"), { encoding: "utf-8", eol: "lf", text: "a\nb\n" }],
    "crlf.txt": [Buffer.from("a\r\nb\r\n"), { encoding: "utf-8", eol: "crlf", text: "a\r\nb\r\n" }],
    "mixed.txt": [Buffer.from("a\r\nb\n"), { encoding: "utf-8", eol: "mixed" }],
    "none.txt": [Buffer.from("one line"), { encoding: "utf-8", eol: "none" }],
    "bom.md": [Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("# Hé\n")]), { encoding: "utf-8-bom", text: "# Hé\n" }],
    "latin1.txt": [Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), { encoding: "other", tier: "full" }],
    "logo.png": [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]), { tier: "binary", text: null, encoding: "other" }],
    "empty.txt": [Buffer.alloc(0), { tier: "full", text: "", eol: "none", truncated: false }],
  };
  for (const [name, [bytes, expected]] of Object.entries(cases)) {
    writeFileSync(join(f.worktree, name), bytes);
    const read = await f.call("file.read", { root: f.roots.workspace, path: name });
    assert.equal(read.disk_revision, rev(bytes), name);
    assert.equal(read.bytes, bytes.length, name);
    for (const [field, value] of Object.entries(expected)) assert.equal(read[field], value, `${name} ${field}`);
  }
  writeFileSync(join(f.worktree, "long.txt"), `${"é".repeat(10_001)}\nshort\n`);
  writeFileSync(join(f.worktree, "edge.txt"), `${"x".repeat(10_000)}\r\n`);
  assert.equal((await f.call("file.read", { root: f.roots.workspace, path: "long.txt" })).long_lines, true);
  assert.equal((await f.call("file.read", { root: f.roots.workspace, path: "edge.txt" })).long_lines, false);
  mkdirSync(join(f.worktree, "dir"));
  await assert.rejects(f.call("file.read", { root: f.roots.workspace, path: "dir" }), code("E_INVALID_ARGUMENT"));
  await assert.rejects(f.call("file.read", { root: f.roots.workspace, path: "gone.txt" }), code("E_NOT_FOUND"));
});

test("M17 file.read tiers: full to 2 MiB, plain to 16 MiB, viewer above; windows page on character boundaries and reassemble", { timeout: 120_000 }, async (t) => {
  const f = await filesFixture(t);
  const MiB = 1024 * 1024;
  const line = "naïve 漢字 line\n"; // Multi-byte characters straddle window edges.
  const make = (bytes) => Buffer.from(line.repeat(Math.ceil(bytes / Buffer.byteLength(line)))).subarray(0, bytes);
  const full = Buffer.from(line.repeat(Math.floor((2 * MiB) / Buffer.byteLength(line))));
  writeFileSync(join(f.worktree, "full.txt"), full);
  writeFileSync(join(f.worktree, "plain.txt"), Buffer.from(line.repeat(Math.ceil((3 * MiB) / Buffer.byteLength(line)))));
  writeFileSync(join(f.worktree, "viewer.log"), make(17 * MiB));
  const first = await f.call("file.read", { root: f.roots.workspace, path: "full.txt" });
  assert.equal(first.tier, "full");
  assert.equal(first.truncated, true);
  assert.ok(first.length <= 196_608);
  const plainBytes = readFileSync(join(f.worktree, "plain.txt"));
  let offset = 0;
  let text = "";
  let pages = 0;
  for (;;) {
    const page = await f.call("file.read", { root: f.roots.workspace, path: "plain.txt", offset });
    assert.equal(page.tier, "plain");
    assert.equal(page.offset, offset);
    assert.equal(page.disk_revision, rev(plainBytes));
    text += page.text;
    offset = page.offset + page.length;
    pages += 1;
    if (offset >= page.bytes) break;
  }
  assert.equal(text, plainBytes.toString("utf8"));
  assert.ok(pages >= 16, `${pages} pages`);
  const viewerBytes = readFileSync(join(f.worktree, "viewer.log"));
  const mid = await f.call("file.read", { root: f.roots.workspace, path: "viewer.log", offset: 9 * MiB + 1, length: 4096 });
  assert.equal(mid.tier, "viewer");
  assert.equal(mid.truncated, true);
  assert.equal(mid.disk_revision, rev(viewerBytes));
  assert.equal(mid.text, viewerBytes.subarray(mid.offset, mid.offset + mid.length).toString("utf8"));
  assert.ok(mid.offset >= 9 * MiB + 1 && mid.offset <= 9 * MiB + 4, String(mid.offset));
  assert.ok(!mid.text.includes("�"));
  const end = await f.call("file.read", { root: f.roots.workspace, path: "viewer.log", offset: 40 * MiB });
  assert.equal(end.text, "");
  assert.equal(end.length, 0);
});

test("M17 file.stat: request order, missing files, directories, revision follows the disk", T, async (t) => {
  const f = await filesFixture(t);
  writeFileSync(join(f.worktree, "a.md"), "one");
  mkdirSync(join(f.worktree, "d"));
  const first = await f.call("file.stat", { root: f.roots.workspace, paths: ["a.md", "missing.md", "d", "d/nope/x.md"] });
  assert.deepEqual(first.entries.map((e) => [e.path, e.exists, e.kind]), [["a.md", true, "file"], ["missing.md", false, null], ["d", true, "dir"], ["d/nope/x.md", false, null]]);
  assert.equal(first.entries[0].disk_revision, rev("one"));
  assert.equal(first.entries[0].size, 3);
  assert.equal(first.entries[2].disk_revision, null);
  writeFileSync(join(f.worktree, "a.md"), "two!");
  const second = await f.call("file.stat", { root: f.roots.workspace, paths: ["a.md"] });
  assert.equal(second.entries[0].disk_revision, rev("two!"));
  const sixtyFour = Array.from({ length: 64 }, (_, i) => `f${i}.md`);
  assert.equal((await f.call("file.stat", { root: f.roots.workspace, paths: sixtyFour })).entries.length, 64);
  await assert.rejects(f.call("file.stat", { root: f.roots.workspace, paths: [...sixtyFour, "f64.md"] }), /maxItems/);
});

test("M17 file.save: null expected creates, stale or missing expectations conflict with details.disk_revision", T, async (t) => {
  const f = await filesFixture(t);
  const created = await f.save(f.roots.workspace, "new.md", "hello\n", null);
  assert.deepEqual({ ...created, receipt: undefined }, { path: "new.md", disk_revision: rev("hello\n"), bytes: 6, receipt: undefined });
  assert.equal(created.receipt.replayed, false);
  assert.equal(readFileSync(join(f.worktree, "new.md"), "utf8"), "hello\n");
  // Windows has no file modes: a new file takes the access list of its folder.
  if (!IS_WINDOWS) assert.equal(statSync(join(f.worktree, "new.md")).mode & 0o777, 0o644);
  await assert.rejects(f.save(f.roots.workspace, "new.md", "again\n", null), code("E_REVISION_CONFLICT", (e) => e.details.disk_revision === rev("hello\n")));
  await assert.rejects(f.save(f.roots.workspace, "new.md", "x", `sha256:${"0".repeat(64)}`), code("E_REVISION_CONFLICT", (e) => e.details.disk_revision === rev("hello\n")));
  await assert.rejects(f.save(f.roots.workspace, "never.md", "x", rev("hello\n")), code("E_REVISION_CONFLICT", (e) => e.details.disk_revision === null));
  const updated = await f.save(f.roots.workspace, "new.md", "hello world\n", created.disk_revision);
  assert.equal(updated.disk_revision, rev("hello world\n"));
  await assert.rejects(f.save(f.roots.workspace, "nodir/x.md", "x", null), code("E_NOT_FOUND"));
  await assert.rejects(f.save(f.roots.workspace, "", "x", null), /minLength/);
  assert.deepEqual(readdirSync(f.worktree).filter((n) => n.endsWith(".tmp")), []);
});

test("M17 file.save keeps the BOM, CRLF and LF endings, and the file mode", T, async (t) => {
  const f = await filesFixture(t);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  writeFileSync(join(f.worktree, "bom.md"), Buffer.concat([bom, Buffer.from("a\r\nb\r\n")]));
  writeFileSync(join(f.worktree, "lf.sh"), "#!/bin/sh\necho hi\n");
  chmodSync(join(f.worktree, "lf.sh"), 0o755);
  const read = await f.call("file.read", { root: f.roots.workspace, path: "bom.md" });
  assert.equal(read.text, "a\r\nb\r\n");
  // The editor sends LF; the file keeps CRLF and its BOM.
  await f.save(f.roots.workspace, "bom.md", "a\nb\nc\n", read.disk_revision);
  assert.deepEqual(readFileSync(join(f.worktree, "bom.md")), Buffer.concat([bom, Buffer.from("a\r\nb\r\nc\r\n")]));
  const sh = await f.call("file.read", { root: f.roots.workspace, path: "lf.sh" });
  const saved = await f.save(f.roots.workspace, "lf.sh", "#!/bin/sh\r\necho bye\r\n", sh.disk_revision);
  assert.equal(readFileSync(join(f.worktree, "lf.sh"), "utf8"), "#!/bin/sh\necho bye\n");
  assert.equal(saved.disk_revision, rev("#!/bin/sh\necho bye\n"));
  if (!IS_WINDOWS) assert.equal(statSync(join(f.worktree, "lf.sh")).mode & 0o777, 0o755);
});

test("M17 file.save replays by command_id, refuses a reused id with another body, and refuses read-only roots and encodings", T, async (t) => {
  const f = await filesFixture(t);
  const id = uuidv7();
  const first = await f.save(f.roots.task, "evidence-note.md", "note\n", null, id);
  writeFileSync(join(f.support, "tasks", f.key, "evidence-note.md"), "edited elsewhere\n");
  const replay = await f.save(f.roots.task, "evidence-note.md", "note\n", null, id);
  assert.deepEqual(replay, { ...first, receipt: { ...first.receipt, replayed: true } });
  assert.equal(readFileSync(join(f.support, "tasks", f.key, "evidence-note.md"), "utf8"), "edited elsewhere\n");
  await assert.rejects(f.save(f.roots.task, "evidence-note.md", "other\n", null, id), code("E_IDEMPOTENCY_CONFLICT"));
  // On Windows the access list of the support folder keeps the file private.
  if (!IS_WINDOWS) assert.equal(statSync(join(f.support, "tasks", f.key, "evidence-note.md")).mode & 0o777, 0o600);
  writeFileSync(join(f.repo, "README.md"), "repo\n");
  await assert.rejects(f.save(f.roots.repository, "README.md", "x", rev("repo\n")), code("E_READ_ONLY", (e) => e.details.root_kind === "repository"));
  assert.equal(readFileSync(join(f.repo, "README.md"), "utf8"), "repo\n");
  writeFileSync(join(f.worktree, "latin1.txt"), Buffer.from([0xe9]));
  await assert.rejects(f.save(f.roots.workspace, "latin1.txt", "é", rev(Buffer.from([0xe9]))), code("E_READ_ONLY", (e) => e.details.reason === "encoding"));
  await assert.rejects(f.handlers.get("file.save").handler({ role: "desktop", readonly: true, binding: null }, { command_id: uuidv7(), root: f.roots.workspace, path: "x.md", text: "", expected_disk_revision: null }), code("E_PROTOCOL_MAJOR"));
  const receipts = await f.store.all("SELECT command_type, client_role FROM command_receipts WHERE command_id = ?", id);
  assert.deepEqual(receipts, [{ command_type: "file.save", client_role: "desktop" }]);
});

test("M17 file.save: an external write between the check and the rename answers E_REVISION_CONFLICT and leaves it intact", T, async (t) => {
  let race = null;
  const f = await filesFixture(t, { serviceOptions: { beforeRename: async (path) => race?.(path) } });
  writeFileSync(join(f.worktree, "doc.md"), "v1\n");
  race = (path) => writeFileSync(path, "external\n");
  await assert.rejects(f.save(f.roots.workspace, "doc.md", "mine\n", rev("v1\n")), code("E_REVISION_CONFLICT", (e) => e.details.disk_revision === rev("external\n")));
  assert.equal(readFileSync(join(f.worktree, "doc.md"), "utf8"), "external\n");
  race = (path) => writeFileSync(path, "created first\n");
  await assert.rejects(f.save(f.roots.workspace, "fresh.md", "mine\n", null), code("E_REVISION_CONFLICT", (e) => e.details.disk_revision === rev("created first\n")));
  assert.equal(readFileSync(join(f.worktree, "fresh.md"), "utf8"), "created first\n");
  assert.deepEqual(readdirSync(f.worktree).filter((n) => n.endsWith(".tmp")), []);
});

test("M17 file.save: two concurrent saves with one expected revision commit one and conflict the other", T, async (t) => {
  const f = await filesFixture(t);
  writeFileSync(join(f.worktree, "c.md"), "base\n");
  const results = await Promise.allSettled([f.save(f.roots.workspace, "c.md", "left\n", rev("base\n")), f.save(f.roots.workspace, "c.md", "right\n", rev("base\n"))]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  const winner = results.find((r) => r.status === "fulfilled").value;
  assert.equal(rev(readFileSync(join(f.worktree, "c.md"))), winner.disk_revision);
  assert.equal(results.find((r) => r.status === "rejected").reason.error.code, "E_REVISION_CONFLICT");
});
