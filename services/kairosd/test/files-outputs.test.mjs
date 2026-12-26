// `file.outputs.list`, `file.outputs.read` and `file.outputs.open` (KAI-156 lane D): a task's
// outputs/ folder as a root of its own. Listing (any depth, newest first, empty and missing states,
// skipped names), confinement (no .., no symlink out of outputs/ even into the same task folder, no
// symlinked outputs/), reveal and open through a recorded opener with receipts, then the rows
// through a real kairosd on the desktop role.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { isOpenable, listOutputs, OUTPUTS_DEPTH } from "../dist/files-api/index.js";
import { code, filesFixture } from "./files-helpers.mjs";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";

const T = { timeout: 60_000 };

/** A fixture whose opener records its argument lists instead of running /usr/bin/open. */
async function outputsFixture(t, { failOpen = false } = {}) {
  const opened = [];
  const f = await filesFixture(t, {
    serviceOptions: {
      openPath: async (args) => {
        if (failOpen) throw new Error("open exited 1");
        opened.push(args);
      },
    },
  });
  const task = join(f.support, "tasks", f.key);
  const outputs = join(task, "outputs");
  /** Writes `rel` under outputs/ with mtime `seconds` (epoch seconds). */
  const put = (rel, text, seconds) => {
    const path = join(outputs, ...rel.split("/"));
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
    if (seconds !== undefined) utimesSync(path, seconds, seconds);
    return path;
  };
  return { ...f, task, outputs, put, opened, taskId: f.ids.task };
}

test("file.outputs.list: a missing folder is exists false, an empty one exists true, neither is an error", T, async (t) => {
  const f = await outputsFixture(t);
  assert.deepEqual(await f.call("file.outputs.list", { task_id: f.taskId }), { exists: false, entries: [], truncated: false });
  mkdirSync(f.outputs);
  assert.deepEqual(await f.call("file.outputs.list", { task_id: f.taskId }), { exists: true, entries: [], truncated: false });
  // Folders alone are not entries.
  mkdirSync(join(f.outputs, "runs", "empty"), { recursive: true });
  assert.deepEqual((await f.call("file.outputs.list", { task_id: f.taskId })).entries, []);
  await assert.rejects(f.call("file.outputs.list", { task_id: uuidv7() }), code("E_NOT_FOUND"));
  // A known task whose own folder is not made yet: the same empty state.
  rmSync(f.task, { recursive: true });
  assert.deepEqual(await f.call("file.outputs.list", { task_id: f.taskId }), { exists: false, entries: [], truncated: false });
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "REPORT.md" }), code("E_NOT_FOUND", (e) => e.details?.reason === "outputs_missing"));
});

test("file.outputs.list: files at every depth, newest first, path breaking ties; dot names, symlinks and .git skipped", T, async (t) => {
  const f = await outputsFixture(t);
  f.put("REPORT.md", "# Report\n", 1_765_000_300);
  f.put("LEDGER.md", "ledger", 1_765_000_100);
  f.put("runs/2026-12-07/summary.md", "deep", 1_765_000_400);
  f.put("runs/2026-12-07/data.csv", "a,b\n1,2\n", 1_765_000_200);
  f.put("runs/b.txt", "tie b", 1_765_000_000);
  f.put("runs/a.txt", "tie a", 1_765_000_000);
  // Skipped: hidden files and folders, .git, symlinks to files and to folders.
  f.put(".DS_Store", "x", 1_765_000_900);
  f.put(".cache/hidden.md", "x", 1_765_000_900);
  f.put("runs/.partial.md", "x", 1_765_000_900);
  mkdirSync(join(f.outputs, ".git"));
  writeFileSync(join(f.outputs, ".git", "HEAD"), "ref");
  symlinkSync(join(f.task, "plan.md"), join(f.outputs, "plan-link.md"));
  symlinkSync(join(f.outputs, "runs"), join(f.outputs, "runs-link"), "junction");
  const listed = await f.call("file.outputs.list", { task_id: f.taskId });
  assert.equal(listed.exists, true);
  assert.equal(listed.truncated, false);
  assert.deepEqual(listed.entries.map((e) => e.path), [
    "runs/2026-12-07/summary.md", "REPORT.md", "runs/2026-12-07/data.csv", "LEDGER.md", "runs/a.txt", "runs/b.txt",
  ]);
  const report = listed.entries.find((e) => e.path === "REPORT.md");
  assert.deepEqual(report, { path: "REPORT.md", name: "REPORT.md", size: 9, mtime_ms: 1_765_000_300_000 });
  assert.equal(listed.entries[0].name, "summary.md", "name is the last segment");
});

test("file.outputs.list: folders deeper than OUTPUTS_DEPTH are not entered; the entry cap truncates", T, async (t) => {
  const f = await outputsFixture(t);
  const deep = Array.from({ length: OUTPUTS_DEPTH }, (_, i) => `d${i}`).join("/");
  f.put(`${deep.split("/").slice(0, OUTPUTS_DEPTH - 1).join("/")}/in.md`, "x", 1_765_000_000);
  f.put(`${deep}/out.md`, "x", 1_765_000_000);
  const listed = await f.call("file.outputs.list", { task_id: f.taskId });
  assert.deepEqual(listed.entries.map((e) => e.name), ["in.md"], "a file 32 folders down is past the depth");
  for (let i = 0; i < 5; i += 1) f.put(`n${i}.md`, "x", 1_765_000_000 + i);
  const capped = await listOutputs(realpathSync(f.outputs), { maxEntries: 3, maxBytes: 1_000_000 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.entries.length, 3);
  const bytes = await listOutputs(realpathSync(f.outputs), { maxEntries: 100, maxBytes: 300 });
  assert.equal(bytes.truncated, true);
  assert.ok(bytes.entries.length >= 1 && bytes.entries.length < 6, String(bytes.entries.length));
});

test("file.outputs.read: path relative to outputs/, file.read's response; confined to outputs/", T, async (t) => {
  const f = await outputsFixture(t);
  writeFileSync(join(f.task, "plan.md"), "# Plan, outside outputs\n");
  writeFileSync(join(f.task, "data.md"), "secret-ish\n");
  f.put("REPORT.md", "# Report\n\nAll green.\n");
  f.put("runs/notes.md", "notes\n");
  const read = await f.call("file.outputs.read", { task_id: f.taskId, path: "REPORT.md" });
  assert.equal(read.path, "REPORT.md");
  assert.equal(read.text, "# Report\n\nAll green.\n");
  assert.equal(read.truncated, false);
  assert.equal((await f.call("file.outputs.read", { task_id: f.taskId, path: "runs/./notes.md" })).path, "runs/notes.md");
  const windowed = await f.call("file.outputs.read", { task_id: f.taskId, path: "REPORT.md", offset: 2, length: 6 });
  assert.equal(windowed.text, "Report");
  // .. and absolute paths: refused by name, before any file is touched.
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "../plan.md" }), code("E_PATH_TRAVERSAL"));
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "runs/../../data.md" }), code("E_PATH_TRAVERSAL"));
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: join(f.task, "plan.md") }), code("E_PATH_TRAVERSAL"));
  // A symlink out of outputs/ is refused even when it stays inside the task folder (file.read on the task root would allow it).
  symlinkSync(join(f.task, "plan.md"), join(f.outputs, "plan-link.md"));
  symlinkSync(f.task, join(f.outputs, "task-link"), "junction");
  symlinkSync("/etc/hosts", join(f.outputs, "hosts.md"));
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "plan-link.md" }), code("E_PATH_SYMLINK"));
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "task-link/data.md" }), code("E_PATH_SYMLINK"));
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "hosts.md" }), code("E_PATH_SYMLINK"));
  // A symlink that stays inside outputs/ reads.
  symlinkSync(join(f.outputs, "REPORT.md"), join(f.outputs, "latest.md"));
  assert.equal((await f.call("file.outputs.read", { task_id: f.taskId, path: "latest.md" })).text, "# Report\n\nAll green.\n");
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "missing.md" }), code("E_NOT_FOUND"));
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "runs" }), code("E_INVALID_ARGUMENT"));
  // The task's own root still reads plan.md: the confinement is the outputs rows', not a change to file.read.
  assert.equal((await f.call("file.read", { root: f.roots.task, path: "plan.md" })).text, "# Plan, outside outputs\n");
});

test("file.outputs.*: outputs/ that is a symlink or a file is refused, never followed", T, async (t) => {
  const f = await outputsFixture(t);
  const elsewhere = join(f.base, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "REPORT.md"), "not the task's");
  symlinkSync(elsewhere, f.outputs, "junction");
  await assert.rejects(f.call("file.outputs.list", { task_id: f.taskId }), code("E_PATH_SYMLINK"));
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "REPORT.md" }), code("E_PATH_SYMLINK"));
  await assert.rejects(f.call("file.outputs.open", { command_id: uuidv7(), task_id: f.taskId, path: "REPORT.md", action: "reveal" }), code("E_PATH_SYMLINK"));
  assert.deepEqual(f.opened, []);
  rmSync(f.outputs);
  writeFileSync(f.outputs, "a file named outputs");
  await assert.rejects(f.call("file.outputs.list", { task_id: f.taskId }), code("E_INVALID_ARGUMENT"));
  rmSync(f.outputs);
  await assert.rejects(f.call("file.outputs.read", { task_id: f.taskId, path: "REPORT.md" }), code("E_NOT_FOUND", (e) => e.details?.reason === "outputs_missing"));
});

test("file.outputs.open: reveal a file or the folder, open documents only, receipted so a retry does not open twice", T, async (t) => {
  const f = await outputsFixture(t);
  const report = realpathSync(f.put("REPORT.md", "# Report\n"));
  const csv = realpathSync(f.put("runs/data.csv", "a\n"));
  f.put("run.command", "#!/bin/sh\necho hi\n");
  f.put("tool.sh", "echo hi\n");
  f.put("noext", "x");
  const open = (path, action, id = uuidv7()) => f.call("file.outputs.open", { command_id: id, task_id: f.taskId, path, action });
  const revealed = await open("REPORT.md", "reveal");
  assert.equal(revealed.path, "REPORT.md");
  assert.equal(revealed.action, "reveal");
  assert.equal(revealed.receipt.type, "file.outputs.open");
  assert.equal(revealed.receipt.replayed, false);
  assert.deepEqual(f.opened.at(-1), ["-R", report]);
  await open("", "reveal");
  assert.deepEqual(f.opened.at(-1), ["-R", realpathSync(f.outputs)], "the empty path reveals outputs/ itself");
  await open("runs", "reveal");
  assert.deepEqual(f.opened.at(-1), ["-R", realpathSync(join(f.outputs, "runs"))]);
  await open("runs/data.csv", "open");
  assert.deepEqual(f.opened.at(-1), [csv], "open passes only the absolute path, never an option");
  // A retry with the same command_id replays its receipt and runs nothing.
  const id = uuidv7();
  await open("REPORT.md", "open", id);
  const count = f.opened.length;
  const again = await open("REPORT.md", "open", id);
  assert.equal(again.receipt.replayed, true);
  assert.equal(f.opened.length, count);
  await assert.rejects(open("REPORT.md", "reveal", id), code("E_IDEMPOTENCY_CONFLICT"));
  // Executables and unknown types never open; they still reveal.
  for (const path of ["run.command", "tool.sh", "noext"]) {
    await assert.rejects(open(path, "open"), code("E_INVALID_ARGUMENT", (e) => e.details?.reason === "not_openable"), path);
  }
  // A Markdown-named symlink to an executable inside outputs/ does not open either: open would follow it.
  symlinkSync(join(f.outputs, "run.command"), join(f.outputs, "notes.md"));
  await assert.rejects(open("notes.md", "open"), code("E_INVALID_ARGUMENT", (e) => e.details?.reason === "not_openable"));
  assert.equal(f.opened.length, count, "nothing was opened");
  await open("run.command", "reveal");
  assert.deepEqual(f.opened.at(-1), ["-R", realpathSync(join(f.outputs, "run.command"))]);
  // Folders do not open, the root needs reveal, and confinement holds as for reads.
  await assert.rejects(open("runs", "open"), code("E_INVALID_ARGUMENT"));
  await assert.rejects(open("", "open"), code("E_INVALID_ARGUMENT"));
  await assert.rejects(open("../plan.md", "reveal"), code("E_PATH_TRAVERSAL"));
  writeFileSync(join(f.task, "plan.md"), "# Plan\n");
  symlinkSync(join(f.task, "plan.md"), join(f.outputs, "plan.md"));
  await assert.rejects(open("plan.md", "reveal"), code("E_PATH_SYMLINK"));
  await assert.rejects(open("missing.md", "reveal"), code("E_NOT_FOUND"));
});

test("file.outputs.open: an opener failure is E_IO and commits no receipt; a missing folder is E_NOT_FOUND", T, async (t) => {
  const f = await outputsFixture(t, { failOpen: true });
  await assert.rejects(f.call("file.outputs.open", { command_id: uuidv7(), task_id: f.taskId, path: "", action: "reveal" }), code("E_NOT_FOUND", (e) => e.details?.reason === "outputs_missing"));
  f.put("REPORT.md", "x");
  const id = uuidv7();
  await assert.rejects(f.call("file.outputs.open", { command_id: id, task_id: f.taskId, path: "REPORT.md", action: "reveal" }), code("E_IO"));
  assert.equal(await f.store.storage.query("files.receipt", { command_id: id }), null, "no receipt for a failed open");
});

test("isOpenable: documents and media by the last segment's extension, case-insensitive; executables and unknowns not", () => {
  for (const name of ["REPORT.md", "a.MD", "x.csv", "deck.pptx", "shot.PNG", "clip.mov", "doc.pdf", "notes.txt", "data.json"]) assert.equal(isOpenable(name), true, name);
  for (const name of ["run.command", "app.app", "x.sh", "x.terminal", "x.workflow", "link.webloc", "x.html", "x.svg", "noext", ".md", "x.md.command"]) assert.equal(isOpenable(name), false, name);
});

test("kairosd serves file.outputs.* on the desktop role with strict schemas", T, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const project = await c.request("project.create", { command_id: uuidv7(), name: "Outputs wire" });
  assert.equal(project.ok, true, JSON.stringify(project));
  const task = await c.request("task.create", { command_id: uuidv7(), project_id: project.body.project_id, title: "Outputs wire" });
  assert.equal(task.ok, true, JSON.stringify(task));
  const taskId = task.body.task_id;
  const missing = await c.request("file.outputs.list", { task_id: taskId });
  assert.equal(missing.ok, true, JSON.stringify(missing));
  assert.equal(missing.body.exists, false);
  const outputs = join(support, "tasks", task.body.key, "outputs");
  mkdirSync(join(outputs, "runs"), { recursive: true });
  writeFileSync(join(outputs, "REPORT.md"), "# Wire\n");
  writeFileSync(join(outputs, "runs", "ledger.csv"), "a\n");
  const listed = await c.request("file.outputs.list", { task_id: taskId });
  assert.deepEqual(listed.body.entries.map((e) => e.path).sort(), ["REPORT.md", "runs/ledger.csv"]);
  const read = await c.request("file.outputs.read", { task_id: taskId, path: "REPORT.md" });
  assert.equal(read.body.text, "# Wire\n");
  assert.equal((await c.request("file.outputs.read", { task_id: taskId, path: "../plan.md" })).error.code, "E_PATH_TRAVERSAL");
  // open is refused before any effect when the type is not openable (no /usr/bin/open runs in this test).
  const refused = await c.request("file.outputs.open", { command_id: uuidv7(), task_id: taskId, path: "runs", action: "open" });
  assert.equal(refused.error.code, "E_INVALID_ARGUMENT");
  assert.deepEqual(c.violations, []);
});
