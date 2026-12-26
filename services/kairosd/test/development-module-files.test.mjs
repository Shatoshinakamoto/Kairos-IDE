// KAI-110 lane 1: the discovery parts of Focus Queue's DevelopmentModuleFilesTests.swift (the
// parsing parts are in packages/domain/test/development-module-files.test.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discoverModuleFiles, primaryModuleFolder, resolveModuleFile } from "../dist/development/module-files.js";
import { leavesFolder } from "../dist/development/tools/files.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "kd-modfiles-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, "repo");
  const projectDir = join(root, "support", "projects", "demo");
  mkdirSync(repository, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  const write = (text, relative, base) => {
    const path = join(base, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  return { root, repository, projectDir, write, discover: () => discoverModuleFiles(projectDir, repository) };
}

test("moduleFilesFromRepository: module files in the repository's docs/modules show with no registration", async (t) => {
  const f = fixture(t);
  f.write("# M10: Analytics and token usage\n\n**Status:** Phase 0 contract, draft.\n\n## 1. Purpose\n**Status:** not this one.\n", "docs/modules/m10-analytics.md", f.repository);
  f.write("# M2: PTY host (`pty`)\n\n**One line:** Owns native terminals.\n", "docs/modules/m2-pty-host.md", f.repository);
  f.write("# Amendment proposals\n", "docs/modules/amendments.md", f.repository);
  f.write("", "docs/modules/.gitkeep", f.repository);
  const files = await f.discover();
  assert.deepEqual(files.map((x) => x.file), ["m2-pty-host.md", "m10-analytics.md", "amendments.md"]);
  assert.deepEqual(files.map((x) => x.module_id ?? null), ["m2", "m10", null]);
  assert.ok(files.every((x) => x.location === "repository"));
  assert.equal(files[0].title, "PTY host (`pty`)");
  assert.equal(files[0].one_line, "Owns native terminals.");
  assert.equal(files[1].status, "Phase 0 contract, draft.");
  assert.equal(files[2].title, "Amendment proposals");
});

test("repositoryCopyWins: the repository copy wins over the project folder's copy of the same file", async (t) => {
  const f = fixture(t);
  f.write("# M1: Repository copy\n", "docs/modules/m1-core.md", f.repository);
  f.write("# M1: Project copy\n", "modules/m1-core.md", f.projectDir);
  f.write("# M3: Project only\n", "modules/m3-store.md", f.projectDir);
  const files = await f.discover();
  assert.deepEqual(files.map((x) => x.file), ["m1-core.md", "m3-store.md"]);
  assert.equal(files[0].title, "Repository copy");
  assert.ok(files[0].location === "repository" && files[0].has_other_copy);
  assert.ok(files[1].location === "project" && !files[1].has_other_copy);
  assert.equal(await primaryModuleFolder(f.projectDir, f.repository), join(f.repository, "docs/modules"));
});

test("projectFolderOnly: a project with no repository uses its own modules folder, and empty folders yield nothing", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.discover(), []);
  assert.equal(await primaryModuleFolder(f.projectDir, ""), join(f.projectDir, "modules"));
  f.write("# M4: Store\n", "modules/m4-store.md", f.projectDir);
  const files = await discoverModuleFiles(f.projectDir, "");
  assert.deepEqual(files.map((x) => x.file), ["m4-store.md"]);
  assert.equal(files[0].location, "project");
});

test("symbolicLinksAreSkipped: symbolic links in a module folder never show", async (t) => {
  const f = fixture(t);
  f.write("# Secret\n", "outside.md", f.root);
  mkdirSync(join(f.projectDir, "modules"), { recursive: true });
  symlinkSync(join(f.root, "outside.md"), join(f.projectDir, "modules/m9-link.md"));
  assert.deepEqual(await f.discover(), []);
});

test("moduleIDParsing (discovery): a file without an m<N> name takes its ID from an M<n>: heading", async (t) => {
  const f = fixture(t);
  f.write("# M5: Scheduler\n", "modules/scheduler.md", f.projectDir);
  assert.equal((await f.discover())[0].module_id, "m5");
});

test("registeredModuleFileResolves: a registered module's file resolves to the repository copy, then the project folder", async (t) => {
  const f = fixture(t);
  const resolve = (file) => resolveModuleFile(file, f.projectDir, f.repository);
  assert.equal(await resolve("modules/m1-core.md"), null);
  f.write("# M1: Project\n", "modules/m1-core.md", f.projectDir);
  assert.equal(await resolve("modules/m1-core.md"), join(f.projectDir, "modules/m1-core.md"));
  f.write("# M1: Repository\n", "docs/modules/m1-core.md", f.repository);
  assert.equal(await resolve("modules/m1-core.md"), join(f.repository, "docs/modules/m1-core.md"));
  assert.equal(await resolve("../m1-core.md"), null);
  assert.equal(await resolve("/etc/hosts"), null);
  assert.equal(await resolve(null), null);
  // KWB-08: Windows also takes "\\" between folders. Nothing of that name exists on other systems.
  f.write("# M1: Outside\n", "outside.md", dirname(f.projectDir));
  assert.equal(await resolve("..\\outside.md"), null);
  assert.equal(await resolve("modules\\..\\..\\outside.md"), null);
});

test("a name from the development record that leaves its folder is refused in both ways of writing it", () => {
  for (const name of ["../x", "modules/../../x", "/etc/hosts", ".."]) for (const platform of ["linux", "darwin", "win32"]) assert.equal(leavesFolder(name, platform), true, `${name} ${platform}`);
  for (const name of ["..\\x", "modules\\..\\..\\x", "C:\\Users\\x", "\\\\server\\share\\x", "\\x"]) assert.equal(leavesFolder(name, "win32"), true, name);
  for (const name of ["plan.md", "modules/m1.md", "..plan.md", "a..b/c.md"]) for (const platform of ["linux", "win32"]) assert.equal(leavesFolder(name, platform), false, `${name} ${platform}`);
  assert.equal(leavesFolder("odd\\..\\name.md", "linux"), false, "on other systems that is one file name");
});

test("trackModuleFile (discovery): tracked files report the module that tracks them", async (t) => {
  const f = fixture(t);
  f.write("# M6: Context storage\n", "docs/modules/m6-context.md", f.repository);
  f.write("# M2: PTY host\n", "docs/modules/m2-pty.md", f.repository);
  const modules = [{ id: "m6", name: "Context storage", file: "modules/m6-context.md", criteriaAccepted: false, implemented: false, qaAccepted: false }];
  const files = await discoverModuleFiles(f.projectDir, f.repository, modules);
  assert.deepEqual(files.map((x) => [x.file, x.tracked_as ?? null]), [["m2-pty.md", null], ["m6-context.md", "m6"]]);
});
