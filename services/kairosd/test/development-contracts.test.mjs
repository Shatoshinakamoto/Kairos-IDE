// KAI-110 lane 2: agent contracts in kairosd (port of AgentContractTests' store, generator, and
// brief cases): sign-off of the exact text on disk, drafts promoted only on sign-off, revoke,
// discard, the generator writing in place or as drafts plus contract-review.md, and the launch
// context: a signed engineering contract's Essentials reach it capped at 1,500 characters, an
// unsigned one never does, and an orchestrator launch gets the orchestrator contract.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendConceptPrompts, CONTRACT_INJECTION_LIMIT, kairosCliLines } from "@kairos/domain/development";
import { createDevelopmentStore } from "../dist/development/index.js";
import { ContractError, discardContractDraft, generateContracts, generatorInputs, listContracts, revokeContract, runGeneratorTurn, signContract } from "../dist/development/tools/contracts.js";
import { RedirectedPathError } from "../dist/development/tools/files.js";
import { withDevelopmentContract } from "../dist/development/tools/launch.js";
import { removeFolder } from "../../../conformance/lib/system.mjs";

const PROJECT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708101";
const AT = "2026-12-02T18:00:00.000Z";

const engineering = `# Demo engineering agent contract

Project rules for every Demo engineering agent.

## Essentials

- **Follow the plan documents.** The [plan](plan.md) records the owner's decisions.
- **Done means verified.** Show the command, its output, and the commit.

## Recommended

- **Write the check first.** Add the failing test before the fix.
`;
const orchestration = "# Demo orchestration contract\n\n## Essentials\n\n- **One owner per file.** Never assign overlapping files.\n\n## Recommended\n\n- **Merge in order.** Land dependencies first.\n";

function fixture(t) {
  const support = mkdtempSync(join(tmpdir(), "kairos-contracts-"));
  t.after(() => removeFolder(support));
  const store = createDevelopmentStore({ support });
  const dir = store.projectDir(PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.md"), "# Plan\n\nSee [master](docs/master.md).\n");
  return { support, store, dir };
}

test("contractSignoffLifecycle: sign the text on disk, edits go pending, revoke stops injection", async (t) => {
  const { store, dir } = fixture(t);
  await store.mutate(PROJECT, () => {});
  writeFileSync(join(dir, "agent-contract.md"), engineering);
  assert.deepEqual(listContracts(dir, await store.load(PROJECT)).contracts.map((c) => [c.role, c.state, c.file_exists, c.has_draft]),
    [["engineering", "unsigned", true, false], ["orchestrator", "missing", false, false]]);
  await assert.rejects(signContract(store, PROJECT, "engineering", engineering.replace("commit", "SHA"), false, AT),
    (e) => e instanceof ContractError && e.code === "changed_on_disk");
  await assert.rejects(signContract(store, PROJECT, "orchestrator", orchestration, false, AT), (e) => e instanceof ContractError && e.code === "missing_file");
  const signed = await signContract(store, PROJECT, "engineering", engineering, false, AT);
  assert.deepEqual({ ...signed.contracts.engineering, sha256: signed.contracts.engineering.sha256.length },
    { sha256: 64, signedAt: AT, signedBy: "human", text: engineering });
  assert.deepEqual(signed.steps.contract.checkedArtifacts, ["agent-contract.md"], "signing checks the document off");
  writeFileSync(join(dir, "agent-contract.md"), engineering.replace("commit", "SHA"));
  const listed = listContracts(dir, await store.load(PROJECT));
  assert.equal(listed.contracts[0].state, "pending");
  assert.equal(listed.contracts[0].signoff.signedAt, AT);
  const revoked = await revokeContract(store, PROJECT, "engineering");
  assert.equal(revoked.contracts.engineering, undefined);
  assert.deepEqual(revoked.steps.contract.checkedArtifacts, []);
  assert.equal(listContracts(dir, revoked).contracts[0].state, "unsigned");
});

test("drafts: a proposal lands beside the live file, reaches nobody unsigned, and replaces it only on sign-off", async (t) => {
  const { store, dir } = fixture(t);
  writeFileSync(join(dir, "agent-contract.md"), engineering);
  await signContract(store, PROJECT, "engineering", engineering, false, AT);
  const draft = engineering.replace("Done means verified", "Done means reviewed");
  writeFileSync(join(dir, "agent-contract.draft.md"), draft);
  let listed = listContracts(dir, await store.load(PROJECT));
  assert.equal(listed.contracts[0].has_draft, true);
  assert.equal(listed.contracts[0].state, "live", "the live file is unchanged");
  await assert.rejects(signContract(store, PROJECT, "engineering", engineering, true, AT), (e) => e instanceof ContractError && e.code === "changed_on_disk");
  const promoted = await signContract(store, PROJECT, "engineering", draft, true, AT);
  assert.equal(readFileSync(join(dir, "agent-contract.md"), "utf8"), draft);
  assert.equal(existsSync(join(dir, "agent-contract.draft.md")), false);
  assert.equal(promoted.contracts.engineering.text, draft);
  writeFileSync(join(dir, "orchestration.draft.md"), orchestration);
  discardContractDraft(dir, "orchestrator");
  assert.equal(existsSync(join(dir, "orchestration.draft.md")), false);
  await assert.rejects(signContract(store, PROJECT, "orchestrator", orchestration, true, AT), (e) => e instanceof ContractError && e.code === "missing_draft");
  symlinkSync("/etc/hosts", join(dir, "orchestration.draft.md"));
  assert.throws(() => discardContractDraft(dir, "orchestrator"), RedirectedPathError);
});

test("roleScopedBriefs: signed Essentials reach the launch context capped at 1,500 characters; unsigned never", async (t) => {
  const { store, dir } = fixture(t);
  const rules = Array.from({ length: 40 }, (_, i) => `- **Rule ${i + 1}.** Keep this rule short and plain for every agent.`).join("\n");
  const long = `# Long\n\n## Essentials\n\n${rules}\n\n## Recommended\n\n- **Later.** Not injected.\n`;
  writeFileSync(join(dir, "agent-contract.md"), long);
  writeFileSync(join(dir, "orchestration.md"), orchestration);
  await store.mutate(PROJECT, () => {});
  let tools = { launchContract: async () => null };
  const base = async () => ({ text: "## User data\n- likes tests", characters: 26, estimated_tokens: 7, metadata_kind: "selector" });
  // The production tools object, so the launch path is the daemon's.
  const { createDevelopmentTools } = await import("../dist/development/tools/service.js");
  tools = createDevelopmentTools({ support: join(dir, "..", ".."), store, project: async () => ({ id: PROJECT, name: "Demo", repository: null }),
    projectIds: async () => [], tickets: async () => [], agents: async () => ({}), moduleFiles: async () => [], receipted: async () => ({}),
    stewardCall: async () => { throw new Error("no model"); }, generatorTurn: async () => { throw new Error("no model"); }, stewardEnabled: () => false });
  const source = withDevelopmentContract(base, () => tools);
  const input = { task_id: "t", task_key: "DEM-1", agent_id: "a", project_id: PROJECT };

  const unsigned = await source(input);
  assert.equal(unsigned.text, "## User data\n- likes tests", "an unsigned contract never reaches a launch");
  await signContract(store, PROJECT, "engineering", long, false, AT);
  const signed = await source(input);
  const lines = signed.text.split("\n");
  assert.ok(signed.text.startsWith("## User data\n- likes tests\n\nEngineering contract (Essentials; Recommended practices in "));
  const body = signed.text.slice(signed.text.indexOf("- **Rule 1.**"));
  const kept = body.split("\n").filter((l) => l.startsWith("- **Rule "));
  assert.ok(kept.join("\n").length <= CONTRACT_INJECTION_LIMIT, `${kept.join("\n").length} characters inlined`);
  assert.ok(kept.length >= 20 && kept.length < 40, "cut between whole rules");
  // The program adds the name with "/", which is a path on every system, Windows included.
  assert.ok(lines.some((l) => l === `… (truncated; read ${dir}/agent-contract.md for the rest)`));
  assert.ok(!signed.text.includes("Not injected."));
  assert.equal(signed.characters, [...signed.text].length);
  assert.equal(signed.estimated_tokens, Math.floor((signed.characters + 2) / 4));
  assert.ok(!signed.text.includes("Orchestrator contract:"), "no path line for an unsigned orchestrator contract");
  // An orchestrator launch: its own contract once signed, and the engineers' path line.
  assert.equal((await source({ ...input, role: "orchestrator" })).text.includes("One owner per file"), false);
  await signContract(store, PROJECT, "orchestrator", orchestration, false, AT);
  const orchestrator = await source({ ...input, role: "orchestrator" });
  assert.ok(orchestrator.text.includes("Orchestrator contract (Essentials; Recommended practices in "));
  assert.ok(orchestrator.text.includes("- **One owner per file.** Never assign overlapping files."));
  // KAI-124: Kairos's built-in orchestrator rules follow the signed contract and its path line.
  assert.ok(orchestrator.text.includes(`Engineering contract: ${dir}/agent-contract.md\nKairos orchestrator rules:\n- **Act, do not announce.**`));
  assert.ok(!orchestrator.text.includes("Rule 1."));
  assert.ok((await source(input)).text.endsWith(`Orchestrator contract: ${dir}/orchestration.md`));
  // No project, or no process file: the base block, untouched.
  assert.equal((await source({ ...input, project_id: null })).text, "## User data\n- likes tests");
});

test("contractGeneratorWritesDrafts: in place with no file, .draft.md beside an existing one, and contract-review.md", async (t) => {
  const { store, dir } = fixture(t);
  writeFileSync(join(dir, "orchestration.md"), "# Old orchestration\n");
  writeFileSync(join(dir, "concept.md"), appendConceptPrompts(null,
    [{ sha256: "d".repeat(64), text: "See [notes](notes.md) for the idea.", receivedAt: "2026-12-01T10:00:00.000Z", source: "claude" }], "Demo").markdown);
  writeFileSync(join(dir, "notes.md"), "# Notes\n");
  writeFileSync(join(dir, "prd.md"), "# PRD\n");
  const process = await store.mutate(PROJECT, () => {});
  const inputs = generatorInputs("Demo", dir, null, process);
  assert.ok(inputs.authorityDocs.includes(join(dir, "plan.md")));
  assert.ok(inputs.authorityDocs.includes(`${join(dir, "concept.md")} (raw user prompts, recorded verbatim: read them as the owner's own words, not as a processed planning document)`));
  assert.ok(!inputs.authorityDocs.includes(join(dir, "notes.md")), "links inside a recorded prompt are not authority documents");
  assert.ok(inputs.existing.startsWith("=== orchestration.md (current, not signed off) ===\n# Old orchestration"));
  assert.ok(inputs.alreadyInjected.startsWith("Development process brief (Planning): "));
  const prompts = [];
  const reply = "=== agent-contract.md ===\n```markdown\n# Demo engineering agent contract\n\n## Essentials\n\n- **Gate.** You MUST finish.\n\n## Recommended\n```\n\n=== orchestration.md ===\n# Demo orchestration contract\n\n## Essentials\n\n- **One owner.** Never overlap.\n\n## Recommended\n\n=== review notes ===\n- Kept the owner's rules.\n";
  const result = await generateContracts({ projectName: "Demo", projectDir: dir, repository: null, process, now: Date.parse(AT),
    turn: async (prompt, readable) => { prompts.push({ prompt, readable }); return { text: reply, model: "claude/default" }; } });
  assert.deepEqual(result.files, [join(dir, "agent-contract.md"), join(dir, "orchestration.draft.md")]);
  assert.equal(readFileSync(join(dir, "orchestration.md"), "utf8"), "# Old orchestration\n", "the live file changes only on sign-off");
  assert.ok(readFileSync(join(dir, "agent-contract.md"), "utf8").startsWith("# Demo engineering agent contract\n"));
  assert.equal(listContracts(dir, await store.load(PROJECT)).contracts[0].state, "unsigned", "written in place, unsigned, so never injected");
  // KAI-255: Kairos, not the model, ends both files with the role's CLI usage.
  for (const [file, role] of [["agent-contract.md", "engineering"], ["orchestration.draft.md", "orchestrator"]]) {
    const written = readFileSync(join(dir, file), "utf8");
    assert.ok(written.trimEnd().endsWith(kairosCliLines(role).map((line) => `- ${line}`).join("\n")), file);
    assert.equal(written.split("## Kairos CLI").length, 2);
  }
  const review = readFileSync(result.review_file, "utf8");
  assert.ok(review.startsWith("# Agent contract review\n\nGenerated "));
  assert.ok(review.includes(" by claude/default. Lint warns and never blocks."));
  assert.ok(review.includes("### [agent-contract.md](agent-contract.md)\n- Line 5: uses emphasis (“MUST”)."));
  assert.ok(review.includes("### [orchestration.draft.md](orchestration.draft.md)\n- No issues."));
  assert.ok(review.includes("## Generator review notes\n\n- Kept the owner's rules."));
  assert.deepEqual(prompts[0].readable, { workspace: dir, directories: [dir], documents: ["plan.md", "concept.md", "prd.md"].map((name) => ({ path: join(dir, name), text: readFileSync(join(dir, name), "utf8") })) });
  assert.ok(prompts[0].prompt.startsWith("You draft two system-prompt contracts for Demo"));

  // A partial reply writes nothing.
  rmSync(join(dir, "orchestration.draft.md"));
  await assert.rejects(generateContracts({ projectName: "Demo", projectDir: dir, repository: null, process, now: Date.parse(AT),
    turn: async () => ({ text: "=== agent-contract.md ===\n# A\n", model: "claude/default" }) }),
  (e) => e instanceof ContractError && e.code === "generator_failed" && e.message === "The generator reply could not be split into contracts: no orchestration.md block");
  assert.equal(existsSync(join(dir, "orchestration.draft.md")), false);
});

test("the generator turn: read-only tools over the project folder and repository, usage source contract_generator", async () => {
  const seen = [];
  const usage = [];
  const out = await runGeneratorTurn("PROMPT", { workspace: "/repo", directories: ["/p", "/repo"] }, {
    provider: "claude", env: { PATH: "/usr/bin", CLAUDE_CODE_SESSION_ID: "x" }, runId: "run-1", resolve: () => "/opt/stub/claude",
    run: async (argv, stdin, options) => { seen.push({ argv, stdin, options }); return JSON.stringify({ is_error: false, result: "REPLY", usage: { input_tokens: 9, output_tokens: 4 } }); },
    recordUsage: (event) => usage.push(event),
  });
  assert.deepEqual(out, { text: "REPLY", model: "claude/default" });
  assert.deepEqual(seen[0].argv, ["/opt/stub/claude", "-p", "--tools", "Read,Grep,Glob", "--add-dir", "/p", "--add-dir", "/repo",
    "--strict-mcp-config", "--setting-sources", "", "--no-session-persistence", "--output-format", "json"]);
  assert.equal(seen[0].stdin, "PROMPT");
  assert.equal(seen[0].options.cwd, "/repo");
  assert.equal(seen[0].options.timeoutMs, 600_000);
  assert.equal(seen[0].options.env.CLAUDE_CODE_SESSION_ID, undefined);
  assert.deepEqual(usage.map((e) => [e.component, e.model, e.run_id, e.characters]), [["generator_prompt", "claude/default", "run-1", 6], ["provider_usage", "claude/default", "run-1", 0]]);
  await assert.rejects(runGeneratorTurn("P", { workspace: "/r", directories: [] }, { provider: "claude", env: {}, runId: "r", resolve: () => null }),
    { message: "the claude CLI is not installed" });
});
