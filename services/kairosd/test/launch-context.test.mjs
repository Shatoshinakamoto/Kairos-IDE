// File-to-selector seam only. No daemon, storage worker, Git process or provider is started here.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { plantLink } from "../../../conformance/lib/links.mjs";
import { createLaunchContextSource } from "../dist/launch/context.js";

const identity = { task_id: "0193a0c0-0000-7000-8000-0000000000aa", task_key: "KAI-123", agent_id: "agent-test", project_id: "project-test" };

function fixture(t) {
  const support = mkdtempSync(join(realpathSync(tmpdir()), "kairos-launch-context-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  for (const dir of ["user", "projects/project-test", "tasks/KAI-123"]) mkdirSync(join(support, dir), { recursive: true });
  return { support };
}

test("launch context reads current disk facts from all scopes using the task key, excludes authored notes", async (t) => {
  const files = fixture(t);
  const paths = ["user/data.md", "projects/project-test/data.md", "tasks/KAI-123/data.md"];
  paths.forEach((path, i) => writeFileSync(join(files.support, path), `# authored heading\r\n- scope ${i} fact 🐈\r\nauthored notes\r\n`));
  const source = createLaunchContextSource(files);
  const selected = await source(identity);
  for (let i = 0; i < 3; i += 1) assert.ok(selected.text.includes(`- scope ${i} fact 🐈`));
  assert.match(selected.text, /### Task KAI-123/);
  assert.ok(!selected.text.includes("authored"));
  assert.ok(selected.estimated_tokens <= 799);
  assert.equal(selected.characters, [...selected.text].length);
  writeFileSync(join(files.support, paths[2]), "- edited after startup\n");
  assert.match((await source(identity)).text, /edited after startup/);
  assert.equal(readFileSync(join(files.support, paths[0]), "utf8").startsWith("# authored heading"), true);
});

test("missing scope files give empty context; configured cap is passed to the reviewed selector", async (t) => {
  const files = fixture(t);
  assert.equal((await createLaunchContextSource(files)(identity)).text, "");
  writeFileSync(join(files.support, "tasks/KAI-123/data.md"), Array.from({ length: 80 }, (_, i) => `- fact ${i}: ${"x".repeat(40)}`).join("\n"));
  const selected = await createLaunchContextSource(files, { x_tokens: 101, h_tokens: 100 })(identity);
  assert.ok(selected.estimated_tokens <= 100);
  assert.match(selected.text, /more facts not shown/);
});

test("unsafe scope paths are rejected for the pipeline's empty-block fallback", async (t) => {
  const files = fixture(t);
  const outside = join(files.support, "outside.md");
  writeFileSync(outside, "- outside fact must never enter context\n");
  plantLink(t, outside, join(files.support, "user/data.md"));
  await assert.rejects(createLaunchContextSource(files)(identity));
  await assert.rejects(createLaunchContextSource(files)({ ...identity, task_key: "../outside" }));
});
