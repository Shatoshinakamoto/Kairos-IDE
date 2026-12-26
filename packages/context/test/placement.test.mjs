import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  characters,
  checkFactText,
  containsLine,
  createProjectStage,
  createWriteStage,
  estimateTokens,
  placeExplicit,
  runPipeline,
  scanSecrets,
  sentenceCount,
  SECRET_RULES,
} from "@kairos/context";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

let root;
const base = { id: "test-placer", version: "1", model_id: null, stages: {} };

function context(dir) {
  return {
    root: dir,
    projects: [
      { id: "orchid", active: true },
      { id: "basalt", active: true },
      { id: "legacy", active: false },
    ],
    openTasks: [
      { task_id: "ORC-001", project_id: "orchid" },
      { task_id: "BAS-002", project_id: "basalt" },
      { task_id: "DUP-003", project_id: "orchid" },
      { task_id: "DUP-003", project_id: "basalt" },
      { task_id: "OLD-004", project_id: "legacy" },
    ],
    budgets: { user: 2000, project: 3000, task: 2000 },
    now: () => "2026-11-10T00:00:00.000Z",
  };
}

async function freshRoot() {
  const dir = await mkdtemp(join(root, "r-"));
  return dir;
}

before(async () => {
  root = await mkdtemp(join(tmpdir(), "kairos-context-test-"));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("estimateTokens matches every M10 section 3 vector", () => {
  const vectors = [
    [0, 0],
    [1, 0],
    [2, 1],
    [5, 1],
    [6, 2],
    [3197, 799],
    [3198, 800],
    [3200, 800],
  ];
  for (const [chars, tokens] of vectors) assert.equal(estimateTokens(chars), tokens, `chars ${chars}`);
});

test("characters counts code points, not UTF-16 units", () => {
  assert.equal(characters("abc"), 3);
  assert.equal(characters("😀"), 1);
  assert.equal(characters("é"), 1);
});

test("sentence count follows Focus Queue's rule", () => {
  assert.equal(sentenceCount("One sentence."), 1);
  assert.equal(sentenceCount("Use v1.2 for builds."), 1);
  assert.equal(sentenceCount("One. Two!"), 2);
  assert.equal(sentenceCount("One. Two? Three."), 3);
});

test("checkFactText rejects in rule order", () => {
  assert.equal(checkFactText("   ").code, "R_EMPTY");
  assert.equal(checkFactText("x".repeat(201)).code, "R_TOO_LONG");
  assert.equal(checkFactText("x".repeat(200)).ok, true);
  for (const brk of ["\n", "\r", "\u000B", "\u000C", "\u0085", "\u2028", "\u2029"]) {
    assert.equal(checkFactText(`a${brk}b`).code, "R_MULTILINE", JSON.stringify(brk));
  }
  assert.equal(checkFactText("A. B. C.").code, "R_TOO_MANY_SENTENCES");
  assert.equal(checkFactText("  Use pnpm 11.  ").fact, "Use pnpm 11.");
});

test("secret scanner catches each rule and passes prose about secrets", () => {
  const samples = {
    "aws-access-key": "key AKIA" + "KAIROSCANARY0001",
    "github-token": "ghp_" + "KAIROSCANARY".padEnd(36, "a"),
    "github-pat": "github_pat_" + "KAIROSCANARY".padEnd(40, "b"),
    "anthropic-key": "sk-ant-" + "KAIROSCANARY".padEnd(24, "c"),
    "openai-key": "sk-proj-" + "KAIROSCANARY".padEnd(36, "d"),
    "slack-token": "xoxb-" + "KAIROSCANARY12",
    "stripe-key": "sk_live_" + "KAIROSCANARY".padEnd(20, "e"),
    "google-api-key": "AIza" + "KAIROSCANARY".padEnd(35, "f"),
    "private-key": "-----BEGIN RSA " + "PRIVATE KEY-----",
    jwt: "eyJ" + "KAIROSCANARY." + "eyJ" + "KAIROSCANARY." + "KAIROSCANARY",
    "url-credentials": "postgres://admin:" + "KAIROSCANARY@db.example.com",
    "assigned-secret": "api_key=" + "KAIROSCANARY99",
  };
  assert.deepEqual(Object.keys(samples).sort(), SECRET_RULES.map((r) => r.id).sort());
  for (const [id, sample] of Object.entries(samples)) {
    assert.ok(scanSecrets(sample).includes(id), `${id} should match ${sample}`);
  }
  for (const clean of ["Never commit .env files.", "Rotate the API key every 90 days.", "The password policy needs 12 characters."]) {
    assert.deepEqual(scanSecrets(clean), [], clean);
  }
});

test("containsLine ignores one trailing CR", () => {
  assert.equal(containsLine("# Notes\r\n- fact\r\n", "- fact\n"), true);
  assert.equal(containsLine("- fact two\n", "- fact\n"), false);
});

test("explicit placement writes one 0600 line under the root", async () => {
  const dir = await freshRoot();
  const receipt = await placeExplicit(base, { command_id: "c1", scope: "project", target_id: "orchid", text: "Orchid builds with pnpm." }, context(dir));
  assert.equal(receipt.outcome, "placed");
  assert.equal(receipt.path, join("projects", "orchid", "data.md"));
  const file = join(dir, receipt.path);
  assert.equal(await readFile(file, "utf8"), "- Orchid builds with pnpm.\n");
  // Windows has no file modes. There the folder in the user's profile keeps other accounts out.
  if (!IS_WINDOWS) assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(receipt.receipt_id, "test-placer:c1");
});

test("validate rejects unknown scopes and targets loudly", async () => {
  const ctx = context(await freshRoot());
  const cases = [
    [{ scope: "team", target_id: "orchid" }, "R_UNKNOWN_SCOPE"],
    [{ scope: "project", target_id: "nope" }, "R_UNKNOWN_TARGET"],
    [{ scope: "project", target_id: "legacy" }, "R_UNKNOWN_TARGET"],
    [{ scope: "task", target_id: "DUP-003" }, "R_UNKNOWN_TARGET"],
    [{ scope: "task", target_id: "OLD-004" }, "R_UNKNOWN_TARGET"],
    [{ scope: "task", target_id: "../../etc" }, "R_UNKNOWN_TARGET"],
    [{ scope: "user", target_id: "someone" }, "R_UNKNOWN_TARGET"],
  ];
  for (const [req, code] of cases) {
    const receipt = await placeExplicit(base, { command_id: "c", text: "A fact.", ...req }, ctx);
    assert.equal(receipt.code, code, JSON.stringify(req));
    assert.equal(receipt.stage, "validate");
    assert.equal(receipt.outcome, "rejected");
  }
  assert.deepEqual(await readdir(ctx.root), []);
});

test("task targets resolve case-insensitively to an uppercase folder", async () => {
  const ctx = context(await freshRoot());
  const receipt = await placeExplicit(base, { command_id: "c", scope: "task", target_id: "orc-001", text: "Fact." }, ctx);
  assert.equal(receipt.outcome, "placed");
  assert.equal(receipt.path, join("tasks", "ORC-001", "data.md"));
});

test("duplicates, including CRLF lines, add nothing", async () => {
  const ctx = context(await freshRoot());
  await mkdir(join(ctx.root, "user"));
  const original = "# Authored\r\n- Use they/them.\r\n";
  await writeFile(join(ctx.root, "user", "data.md"), original);
  const receipt = await placeExplicit(base, { command_id: "c", scope: "user", target_id: "user", text: "Use they/them." }, ctx);
  assert.equal(receipt.outcome, "duplicate");
  assert.equal(receipt.code, "R_DUPLICATE");
  assert.equal(receipt.added, false);
  assert.equal(await readFile(join(ctx.root, "user", "data.md"), "utf8"), original);
});

test("budget rejects a write past the scope budget, and accepts one that exactly fits", async () => {
  const ctx = context(await freshRoot());
  await mkdir(join(ctx.root, "user"));
  const fact = "Fits exactly.";
  const line = `- ${fact}\n`;
  await writeFile(join(ctx.root, "user", "data.md"), "x".repeat(2000 - line.length - 1) + "\n");
  const ok = await placeExplicit(base, { command_id: "a", scope: "user", target_id: "user", text: fact }, ctx);
  assert.equal(ok.outcome, "placed");
  assert.equal(ok.file_bytes, 2000);
  const over = await placeExplicit(base, { command_id: "b", scope: "user", target_id: "user", text: "One byte too many." }, ctx);
  assert.equal(over.code, "R_BUDGET_EXCEEDED");
  assert.equal(over.stage, "budget");
});

test("write rejects symlinked files and directories, and leaves their targets alone", async () => {
  const ctx = context(await freshRoot());
  const outside = await mkdtemp(join(root, "outside-"));
  await writeFile(join(outside, "victim.md"), "untouched\n");
  await mkdir(join(ctx.root, "projects", "orchid"), { recursive: true });
  await symlink(join(outside, "victim.md"), join(ctx.root, "projects", "orchid", "data.md"));
  const fileLink = await placeExplicit(base, { command_id: "a", scope: "project", target_id: "orchid", text: "Fact." }, ctx);
  assert.equal(fileLink.code, "R_PATH_SYMLINK");
  assert.equal(fileLink.outcome, "failed");
  await mkdir(join(ctx.root, "tasks"));
  await symlink(outside, join(ctx.root, "tasks", "ORC-001"));
  const dirLink = await placeExplicit(base, { command_id: "b", scope: "task", target_id: "ORC-001", text: "Fact." }, ctx);
  assert.equal(dirLink.code, "R_PATH_SYMLINK");
  assert.equal(await readFile(join(outside, "victim.md"), "utf8"), "untouched\n");
  assert.deepEqual((await readdir(outside)).sort(), ["victim.md"]);
});

test("write rejects traversal even when a faulty validate lets it through", async () => {
  const ctx = context(await freshRoot());
  const evil = {
    ...base,
    stages: {
      validate: async (c) => ({ ok: true, value: { item_id: "", scope: "task", target_id: "X", fact: c.fact, line: `- ${c.fact}\n`, path: "../escape.md" } }),
    },
  };
  const receipt = await placeExplicit(evil, { command_id: "a", scope: "task", target_id: "X", text: "Fact." }, ctx);
  assert.equal(receipt.code, "R_PATH_TRAVERSAL");
});

test("write rejects a target that is not a regular file", async () => {
  const ctx = context(await freshRoot());
  await mkdir(join(ctx.root, "projects", "orchid", "data.md"), { recursive: true });
  const receipt = await placeExplicit(base, { command_id: "a", scope: "project", target_id: "orchid", text: "Fact." }, ctx);
  assert.equal(receipt.code, "R_NOT_REGULAR_FILE");
});

test("100 concurrent places to one file store each fact once and lose none", async () => {
  const ctx = context(await freshRoot());
  await mkdir(join(ctx.root, "projects", "basalt"), { recursive: true });
  await writeFile(join(ctx.root, "projects", "basalt", "data.md"), "# Authored heading\n");
  const facts = Array.from({ length: 100 }, (_, i) => `Fact ${String(i).padStart(3, "0")}.`);
  // Every fact twice, so dedup under the lock is exercised too.
  const requests = [...facts, ...facts].map((text, i) => placeExplicit(base, { command_id: `c${i}`, scope: "project", target_id: "basalt", text }, ctx));
  const receipts = await Promise.all(requests);
  assert.equal(receipts.filter((r) => r.outcome === "placed").length, 100);
  assert.equal(receipts.filter((r) => r.outcome === "duplicate").length, 100);
  const lines = (await readFile(join(ctx.root, "projects", "basalt", "data.md"), "utf8")).split("\n").filter(Boolean);
  assert.equal(lines[0], "# Authored heading");
  assert.deepEqual(lines.slice(1).sort(), facts.map((f) => `- ${f}`).sort());
});

test("an external edit before the hash re-read is never overwritten", async () => {
  const ctx = context(await freshRoot());
  const file = join(ctx.root, "projects", "orchid", "data.md");
  await mkdir(join(ctx.root, "projects", "orchid"), { recursive: true });
  await writeFile(file, "- Existing.\n");
  const write = createWriteStage({
    beforeHashRecheck: async (path, attempt) => {
      if (attempt === 1) await writeFile(path, "- Existing.\n- Edited by hand.\n");
    },
  });
  const receipt = await placeExplicit({ ...base, stages: { write } }, { command_id: "a", scope: "project", target_id: "orchid", text: "New." }, ctx);
  assert.equal(receipt.outcome, "placed");
  assert.equal(await readFile(file, "utf8"), "- Existing.\n- Edited by hand.\n- New.\n");
  assert.deepEqual((await readdir(join(ctx.root, "projects", "orchid"))).sort(), ["data.md"]);
});

test("persistent external edits end in R_CONCURRENT_EDIT with the file unchanged by Kairos", async () => {
  const ctx = context(await freshRoot());
  const file = join(ctx.root, "projects", "orchid", "data.md");
  await mkdir(join(ctx.root, "projects", "orchid"), { recursive: true });
  await writeFile(file, "- Existing.\n");
  const write = createWriteStage({ beforeHashRecheck: async (path, attempt) => writeFile(path, `- Edit ${attempt}.\n`) });
  const receipt = await placeExplicit({ ...base, stages: { write } }, { command_id: "a", scope: "project", target_id: "orchid", text: "New." }, ctx);
  assert.equal(receipt.code, "R_CONCURRENT_EDIT");
  assert.equal(await readFile(file, "utf8"), "- Edit 3.\n");
  assert.deepEqual((await readdir(join(ctx.root, "projects", "orchid"))).sort(), ["data.md"]);
});

test("runPipeline gives one receipt for a classify rejection, a throw, and an omitted classify", async () => {
  const ctx = context(await freshRoot());
  const item = { item_id: "i1", source: "agent_event", origin: "agent", text: "Build passed.", context: { task_id: "ORC-001", project_id: "orchid", agent_id: null } };
  const rejecting = { ...base, stages: { classify: async () => ({ ok: true, value: { decision: "reject", code: "R_TRANSIENT", reason: "status" } }) } };
  assert.deepEqual(
    [await runPipeline(rejecting, item, ctx)].map((r) => [r.stage, r.outcome, r.code]),
    [["classify", "rejected", "R_TRANSIENT"]],
  );
  const throwing = { ...base, stages: { classify: async () => { throw new Error("boom"); } } };
  assert.equal((await runPipeline(throwing, item, ctx)).code, "R_IO");
  assert.equal((await runPipeline(base, item, ctx)).code, "R_NOT_DURABLE");
});

test("project targets are exact project IDs, including UUIDv7s that start with a digit", async () => {
  const dir = await freshRoot();
  const uuid = "019ab3c2-7c1e-7d2a-9b3c-4d5e6f708191";
  const ctx = { ...context(dir), projects: [...context(dir).projects, { id: uuid, active: true }] };
  const placed = await placeExplicit(base, { command_id: "u1", scope: "project", target_id: uuid, text: "UUID projects can hold facts." }, ctx);
  assert.equal(placed.outcome, "placed");
  assert.equal(placed.path, join("projects", uuid, "data.md"));
  for (const target_id of ["019ab3c2-0000-7000-8000-000000000000", "..", ".", "../user", "a/b"]) {
    const r = await placeExplicit(base, { command_id: `x-${target_id}`, scope: "project", target_id, text: "Must not land." }, ctx);
    assert.equal(r.code, "R_UNKNOWN_TARGET", target_id);
  }
});

test("a task target matches case-insensitively and writes to the task's own folder name", async () => {
  const dir = await freshRoot();
  const ctx = { ...context(dir), openTasks: [...context(dir).openTasks, { task_id: "Setup-7", project_id: "orchid" }] };
  const placed = await placeExplicit(base, { command_id: "t1", scope: "task", target_id: "SETUP-7", text: "Mixed-case keys keep their folder." }, ctx);
  assert.equal(placed.outcome, "placed");
  assert.equal(placed.target_id, "Setup-7");
  assert.equal(placed.path, join("tasks", "Setup-7", "data.md"));
  // Upper-case IDs, the M6 and harness form, are unchanged.
  const upper = await placeExplicit(base, { command_id: "t2", scope: "task", target_id: "orc-001", text: "Upper-case IDs are unchanged." }, ctx);
  assert.equal(upper.path, join("tasks", "ORC-001", "data.md"));
});

test("the project stage records one usage projection and refreshes the index after each write, never on a rejection", async () => {
  const dir = await freshRoot();
  const usage = [];
  const refreshed = [];
  const placer = { ...base, stages: { project: createProjectStage({ recordUsage: (p) => usage.push(p), refreshIndex: async (path) => { refreshed.push(path); } }) } };
  const ok = await placeExplicit(placer, { command_id: "p1", scope: "user", target_id: "user", text: "Projected fact." }, context(dir));
  assert.equal(ok.outcome, "placed");
  await placeExplicit(placer, { command_id: "p2", scope: "user", target_id: "user", text: "Projected fact." }, context(dir));
  await placeExplicit(placer, { command_id: "p3", scope: "galaxy", target_id: "user", text: "Rejected fact." }, context(dir));
  assert.equal(usage.length, 1);
  assert.deepEqual({ ...usage[0], sha256_after: typeof usage[0].sha256_after }, {
    scope: "user", target_id: "user", fact: "Projected fact.", characters: 15, added: true, receipt_code: "R_PLACED", path: join("user", "data.md"), sha256_after: "string",
  });
  assert.deepEqual(refreshed, [join("user", "data.md")]);
  // A failing refresh is logged on the receipt; the placement stands.
  const failing = { ...base, stages: { project: createProjectStage({ recordUsage: () => {}, refreshIndex: async () => { throw new Error("index down"); } }) } };
  const stands = await placeExplicit(failing, { command_id: "p4", scope: "user", target_id: "user", text: "Still placed." }, context(dir));
  assert.equal(stands.outcome, "placed");
  assert.match(stands.reason, /project stage failed: index down/);
  assert.ok((await readFile(join(dir, "user", "data.md"), "utf8")).includes("- Still placed.\n"));
});
