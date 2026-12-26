// M6-C13 (KAI-035 SC1): every task, project and user has its files, each Markdown or JSON that
// parses. The fixture is 2 projects, 3 tasks and 1 user, in a temp directory only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ensureLayout, expectedEntries, classifyPath, LayoutError } from "@kairos/context";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const INPUT = {
  projects: [{ projectId: "alpha" }, { projectId: "beta" }],
  tasks: [
    { taskId: "KAI-1", projectId: "alpha", title: "First task" },
    { taskId: "KAI-2", projectId: "alpha" },
    { taskId: "KAI-3", projectId: "beta", title: "Third task" },
  ],
};

let base;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "kairos-files-layout-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function fresh(name) {
  const dir = join(base, name);
  await mkdir(dir, { mode: 0o700 });
  return dir;
}

test("M6-C13: every task, project and user has its files; each parses", async () => {
  const support = await fresh("c13");
  const result = await ensureLayout(support, INPUT);
  const expected = expectedEntries(INPUT);
  // 1 user file + 2 projects x 4 files + 3 tasks x 4 files.
  assert.equal(expected.length, 1 + 2 * 4 + 3 * 4);
  assert.deepEqual([...result.created].sort(), expected.map((e) => e.path).sort());
  assert.deepEqual(result.existing, []);

  for (const item of expected) {
    const absolute = join(support, ...item.path.split("/"));
    const info = await lstat(absolute);
    assert.ok(info.isFile() && !info.isSymbolicLink(), `${item.path} is a regular file`);
    // Windows has no file modes. There the folder in the user's profile keeps other accounts out.
    if (!IS_WINDOWS) assert.equal(info.mode & 0o777, 0o600, `${item.path} is 0600`);
    const bytes = await readFile(absolute);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    assert.ok(!text.includes("\0"), `${item.path} has no NUL`);
    if (item.path.endsWith(".json")) {
      const parsed = JSON.parse(text);
      assert.equal(typeof parsed, "object", `${item.path} parses to an object`);
    } else if (item.kind !== "data") {
      assert.match(text, /^# \S/, `${item.path} opens with a Markdown heading`);
    } else {
      assert.equal(text, "", `${item.path} starts empty, like data.ensure`);
    }
  }
  for (const task of INPUT.tasks) {
    const info = await lstat(join(support, "tasks", task.taskId, "evidence"));
    assert.ok(info.isDirectory(), `${task.taskId} has evidence/`);
  }
  // Human-readable: the project and task layout is exactly the B2 tree, nothing else.
  assert.deepEqual((await readdir(join(support, "tasks", "KAI-1"))).sort(), ["agent-log.md", "context.json", "data.md", "evidence", "plan.md"]);
  assert.deepEqual((await readdir(join(support, "projects", "alpha"))).sort(), ["dashboard.json", "data.md", "plan.md", "prd.md"]);
  assert.deepEqual(await readdir(join(support, "user")), ["data.md"]);
});

test("a second ensure creates nothing and changes zero bytes, including a person's edits", async () => {
  const support = await fresh("idempotent");
  await ensureLayout(support, INPUT);
  const authored = join(support, "tasks", "KAI-1", "plan.md");
  const handwritten = "# KAI-1\n\nWritten by a person, no trailing newline";
  await writeFile(authored, handwritten);
  const emptied = join(support, "user", "data.md");
  await writeFile(emptied, "- a fact\n");
  const snapshot = new Map();
  for (const item of expectedEntries(INPUT)) {
    snapshot.set(item.path, sha(await readFile(join(support, ...item.path.split("/")))));
  }
  const again = await ensureLayout(support, INPUT);
  assert.deepEqual(again.created, []);
  assert.equal(again.existing.length, expectedEntries(INPUT).length);
  for (const [path, hash] of snapshot) {
    assert.equal(sha(await readFile(join(support, ...path.split("/")))), hash, `${path} unchanged`);
  }
  assert.equal(await readFile(authored, "utf8"), handwritten);
});

test("ensure fills in only what is missing", async () => {
  const support = await fresh("partial");
  await ensureLayout(support, INPUT);
  await rm(join(support, "tasks", "KAI-2", "agent-log.md"));
  const result = await ensureLayout(support, INPUT);
  assert.deepEqual(result.created, ["tasks/KAI-2/agent-log.md"]);
});

test("ensure never writes through a symlink at a file path", async () => {
  const support = await fresh("symlink");
  const outside = join(base, "outside.txt");
  await writeFile(outside, "outside original");
  await mkdir(join(support, "tasks", "KAI-1"), { recursive: true });
  await symlink(outside, join(support, "tasks", "KAI-1", "plan.md"));
  const result = await ensureLayout(support, INPUT);
  assert.ok(result.existing.includes("tasks/KAI-1/plan.md"));
  assert.equal(await readFile(outside, "utf8"), "outside original");
});

test("ensure rejects IDs that are not safe path segments before touching the disk", async () => {
  const support = await fresh("badid");
  for (const bad of ["../escape", "a/b", "", ".", "..", "x\0y", "-leading"]) {
    await assert.rejects(
      ensureLayout(support, { projects: [], tasks: [{ taskId: bad, projectId: "alpha" }] }),
      (error) => error instanceof LayoutError && error.code === "E_BAD_ID",
      `rejects ${JSON.stringify(bad)}`,
    );
  }
  assert.deepEqual(await readdir(support), []);
});

test("classifyPath maps B2 paths and ignores everything else", () => {
  assert.deepEqual(classifyPath("user/data.md"), { path: "user/data.md", scope: "user", ownerId: null, kind: "data", class: "authored" });
  assert.equal(classifyPath("tasks/KAI-1/context.json")?.class, "generated");
  assert.equal(classifyPath("projects/alpha/dashboard.json")?.class, "generated");
  assert.equal(classifyPath("tasks/KAI-1/evidence/a/b.md")?.kind, "evidence");
  assert.equal(classifyPath("tasks/KAI-1/maintenance.json"), null);
  assert.equal(classifyPath("tasks/KAI-1/../x/plan.md"), null);
  assert.equal(classifyPath("runtime/x"), null);
});
