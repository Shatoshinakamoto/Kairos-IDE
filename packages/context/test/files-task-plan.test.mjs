// KAI-104: a new task's plan.md fill. ensureLayout seeds tasks/<KEY>/plan.md at task creation, so
// fillTaskPlan must replace that unedited seed (whatever title it carried), keep any edited plan
// byte for byte, and create the file when nothing holds the path. Temp directories only.
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { checkPath, ensureLayout, fillTaskPlan, isSeededTaskPlan, LayoutError } from "@kairos/context";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const PLAN = "# KAI-7: Nightly import\n\n- **What:** A nightly import.\n- **Why:** Reports need it.\n- **How:** Add stages.\n";
const input = (title) => ({ projects: [{ projectId: "alpha" }], tasks: [{ taskId: "KAI-7", projectId: "alpha", ...(title === undefined ? {} : { title }) }] });

let base;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "kairos-task-plan-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

let n = 0;
async function seeded(title) {
  const support = join(base, `s${n++}`);
  await mkdir(support, { mode: 0o700 });
  const result = await ensureLayout(support, input(title));
  assert.ok(result.created.includes("tasks/KAI-7/plan.md"), "the M6 seed exists first");
  return { support, path: join(support, "tasks", "KAI-7", "plan.md") };
}

test("the unedited M6 seed is replaced, whatever title the seed used", async () => {
  for (const title of ["fix the thing in the importer please", undefined, "Nightly import"]) {
    const { support, path } = await seeded(title);
    assert.equal(isSeededTaskPlan("KAI-7", await readFile(path, "utf8")), true);
    assert.equal(await fillTaskPlan(support, "KAI-7", PLAN), "replaced_seed");
    assert.equal(await readFile(path, "utf8"), PLAN);
    // Windows has no file modes. There the folder in the user's profile keeps other accounts out.
    if (!IS_WINDOWS) assert.equal((await lstat(path)).mode & 0o777, 0o600);
    assert.deepEqual((await readdir(join(support, "tasks", "KAI-7"))).filter((f) => f.endsWith(".tmp")), [], "no temp file is left");
  }
});

test("an edited plan is kept byte for byte", async () => {
  const edits = [
    (seed) => seed.replace("- **What:** ", "- **What:** Mine."),
    (seed) => `${seed}\n- Started the import.\n`,
    (seed) => seed.replace("## Progress\n", "## Progress"),
    (seed) => seed.replace("# KAI-7: ", "# KAI-8: "),
    () => "# mine\n",
    () => "",
  ];
  for (const edit of edits) {
    const { support, path } = await seeded("raw prompt title");
    const edited = edit(await readFile(path, "utf8"));
    await writeFile(path, edited);
    assert.equal(isSeededTaskPlan("KAI-7", edited), false, JSON.stringify(edited));
    assert.equal(await fillTaskPlan(support, "KAI-7", PLAN), "kept");
    assert.equal(await readFile(path, "utf8"), edited);
  }
});

test("an absent plan is created owner-only; a second fill keeps it", async () => {
  const support = join(base, "absent");
  assert.equal(await fillTaskPlan(support, "KAI-7", PLAN), "created");
  const path = join(support, "tasks", "KAI-7", "plan.md");
  assert.equal(await readFile(path, "utf8"), PLAN);
  if (!IS_WINDOWS) assert.equal((await lstat(path)).mode & 0o777, 0o600);
  assert.equal(await fillTaskPlan(support, "KAI-7", "# other\n"), "kept");
  assert.equal(await readFile(path, "utf8"), PLAN);
});

test("concurrent fills of one seeded plan write it once and keep the result", async () => {
  const { support, path } = await seeded("raw");
  const texts = [PLAN, "# second\n"];
  const outcomes = await Promise.all(texts.map((text) => fillTaskPlan(support, "KAI-7", text)));
  // Either call may reach the mutex first; exactly one replaces the seed and the other keeps its result.
  assert.deepEqual([...outcomes].sort(), ["kept", "replaced_seed"]);
  assert.equal(await readFile(path, "utf8"), texts[outcomes.indexOf("replaced_seed")]);
});

test("a symlinked plan.md is refused and its target is untouched; a bad task id is refused", async () => {
  const { support, path } = await seeded("raw");
  const outside = join(base, "outside.md");
  await writeFile(outside, "# KAI-7: x\n\n- **What:** \n- **Why:** \n- **How:** \n\n## Success criteria\n\n## Progress\n");
  await rm(path);
  await symlink(outside, path);
  await assert.rejects(fillTaskPlan(support, "KAI-7", PLAN), (error) => error instanceof LayoutError && error.code === "E_UNSAFE_PATH");
  assert.match(await readFile(outside, "utf8"), /^# KAI-7: x/);
  await assert.rejects(fillTaskPlan(support, "../x", PLAN), (error) => error instanceof LayoutError && error.code === "E_BAD_ID");
});

test("writers that create the same new task directory at once all pass the path check (no EEXIST)", async () => {
  const support = join(base, "race");
  await mkdir(support, { mode: 0o700 });
  const checks = await Promise.all(Array.from({ length: 8 }, (_, i) => checkPath(support, `tasks/KAI-7/${i % 2 === 0 ? "plan.md" : "prompts.md"}`)));
  assert.deepEqual(checks.map((c) => c.ok), Array(8).fill(true));
  const second = join(base, "race-fill");
  await mkdir(second, { mode: 0o700 });
  const [outcome] = await Promise.all([fillTaskPlan(second, "KAI-7", PLAN), checkPath(second, "tasks/KAI-7/prompts.md"), checkPath(second, "tasks/KAI-7/data.md")]);
  assert.equal(outcome, "created");
  assert.equal(await readFile(join(second, "tasks", "KAI-7", "plan.md"), "utf8"), PLAN);
});
