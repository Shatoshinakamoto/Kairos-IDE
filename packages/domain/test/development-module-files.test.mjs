// KAI-110 lane 1: the parsing parts of Focus Queue's DevelopmentModuleFilesTests.swift. Folder
// discovery (repository wins, symlinks skipped, resolve) is ported in
// services/kairosd/test/development-module-files.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DevelopmentInputError,
  compareModuleFiles,
  defaultDevelopmentProcess,
  moduleFileDisplayTitle,
  moduleFileFields,
  moduleFileName,
  moduleForFile,
  moduleIdFromFileName,
  parseModuleHeader,
  splitModuleHeading,
  trackModuleFile,
} from "../dist/development/index.js";

const fileFor = (fileName, text) => ({ fileName, ...moduleFileFields(fileName, text) });

test("moduleFilesFromRepository (parsing): heading, one line and status come from the header; modules sort by number", () => {
  const analytics = fileFor("m10-analytics.md", "# M10: Analytics and token usage\n\n**Status:** Phase 0 contract, draft.\n\n## 1. Purpose\n**Status:** not this one.\n");
  const pty = fileFor("m2-pty-host.md", "# M2: PTY host (`pty`)\n\n**One line:** Owns native terminals.\n");
  const amendments = fileFor("amendments.md", "# Amendment proposals\n");
  const files = [analytics, amendments, pty].sort(compareModuleFiles);
  assert.deepEqual(files.map((f) => f.fileName), ["m2-pty-host.md", "m10-analytics.md", "amendments.md"]);
  assert.deepEqual(files.map((f) => f.moduleID), ["m2", "m10", null]);
  assert.equal(files[0].title, "PTY host (`pty`)");
  assert.equal(moduleFileDisplayTitle(files[0].moduleID, files[0].title), "M2 · PTY host (`pty`)");
  assert.equal(files[0].oneLine, "Owns native terminals.");
  assert.equal(files[1].status, "Phase 0 contract, draft.");
  assert.equal(moduleFileDisplayTitle(files[2].moduleID, files[2].title), "Amendment proposals");
});

test("moduleIDParsing: module IDs come from the file name, else from an M<n>: heading", () => {
  assert.equal(moduleIdFromFileName("m6-context-scoped-data.md"), "m6");
  assert.equal(moduleIdFromFileName("M13_desktop.md"), "m13");
  assert.equal(moduleIdFromFileName("m007-x.md"), "m7");
  assert.equal(moduleIdFromFileName("modules.md"), null);
  assert.equal(moduleIdFromFileName("m6-diagram.png"), null);
  assert.deepEqual(splitModuleHeading("M6: Context"), ["Context", "m6"]);
  assert.deepEqual(splitModuleHeading("Migration plan"), ["Migration plan", null]);
  assert.equal(fileFor("scheduler.md", "# M5: Scheduler\n").moduleID, "m5");
  assert.deepEqual(parseModuleHeader("**Status.** draft\n# M1— Core\n"), { title: "Core", moduleID: "m1", oneLine: "", status: "draft" });
  assert.deepEqual(splitModuleHeading("M1 — Core"), ["M1 — Core", null], "the separator must follow the digits");
  assert.equal(fileFor("notes.txt", null).title, "notes");
});

test("trackModuleFile: tracking keeps the file's ID, records modules/<file>, and is idempotent", () => {
  const files = [fileFor("m6-context.md", "# M6: Context storage\n"), fileFor("m2-pty.md", "# M2: PTY host\n"), fileFor("review-log.md", "# Review log\n")];
  const p = defaultDevelopmentProcess();
  trackModuleFile(p, files[1]);
  trackModuleFile(p, files[0]);
  assert.deepEqual(p.modules.map((m) => m.id), ["m2", "m6"]);
  assert.deepEqual(p.modules.map((m) => m.name), ["PTY host", "Context storage"]);
  assert.deepEqual(p.modules.map((m) => m.file), ["modules/m2-pty.md", "modules/m6-context.md"]);
  const before = structuredClone(p);
  trackModuleFile(p, files[1]);
  assert.deepEqual(p, before);
  assert.equal(moduleForFile(files[1], p.modules)?.id, "m2");
  // KWB-08: a file that a person on Windows recorded by hand is the same file, not a second, untracked one.
  assert.equal(moduleForFile(files[1], [{ id: "m9", name: "Written on Windows", file: `docs\\modules\\${files[1].fileName}` }])?.id, "m9");
  assert.throws(() => trackModuleFile(p, files[2]), (e) => e instanceof DevelopmentInputError
    && e.message === "Only module design files (m<N>-<slug>.md) can be tracked; review-log.md is a shared file.");
});

test("trackModuleFileAvoidsIDCollision: tracking picks a free ID when the file's ID is taken by another module", () => {
  const p = defaultDevelopmentProcess();
  p.modules = [{ id: "m1", name: "Older", file: "modules/m1-older.md", criteriaAccepted: false, implemented: false, qaAccepted: false }];
  trackModuleFile(p, fileFor("m1-newer.md", "# M1: Newer\n"));
  assert.deepEqual(p.modules.map((m) => m.id), ["m1", "m2"]);
  assert.equal(p.modules.at(-1).file, "modules/m1-newer.md");
});

test("moduleFile: the default design file is modules/<id>-<slug>.md", () => {
  assert.equal(moduleFileName("M3", "Transport and protocol (KSP v1)"), "modules/m3-transport-and-protocol-ksp-v1.md");
  assert.equal(moduleFileName("m4", "!!!"), "modules/m4-module.md");
});
