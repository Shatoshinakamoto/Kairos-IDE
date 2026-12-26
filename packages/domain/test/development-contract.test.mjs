// KAI-110 lane 2: port of Focus Queue's Tests/FocusQueueCoreTests/AgentContractTests.swift (pure
// cases). Sign-off, drafts, revoke, the generator run, and launch injection with real files run
// in kairosd's development-contracts.test.mjs. Each test names its Swift counterpart.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  absolutizeContractLinks,
  CONTRACT_INJECTION_LIMIT,
  contractDigest,
  contractEssentials,
  contractGeneratorPrompt,
  contractInjection,
  contractInjectionLimit,
  contractReview,
  contractRoleForFile,
  contractRoleForLaunch,
  contractState,
  kairosCliLines,
  lintContract,
  lintText,
  makeSignoff,
  parseContractGeneratorReply,
  withCliSection,
  withoutCliSection,
} from "../dist/development/index.js";
import { defaultDevelopmentProcess as defaultProcess } from "../dist/development/index.js";

export const engineeringContract = `# Demo engineering agent contract

Project rules for every Demo engineering agent. Your task plan carries any phase- or task-specific rules.

## Essentials

- **Follow the plan documents.** The [plan](plan.md) records the owner's decisions; your task plan scopes your work.
- **Done means verified.** Show the command, its output, and the commit for each success criterion.

## Recommended

Follow these unless your task says otherwise.

- **Write the check first.** Add the failing test before the fix.`;

const fixture = () => {
  const directory = mkdtempSync(join(tmpdir(), "kairos-contract-"));
  writeFileSync(join(directory, "plan.md"), "# Plan\n");
  return directory;
};

test("contractRoleMapping: launch roles map to contracts; only orchestrator differs", () => {
  assert.equal(contractRoleForLaunch(null), "engineering");
  assert.equal(contractRoleForLaunch("coding"), "engineering");
  assert.equal(contractRoleForLaunch("research"), "engineering");
  assert.equal(contractRoleForLaunch(" Orchestrator "), "orchestrator");
  assert.equal(contractRoleForFile("orchestration.draft.md"), "orchestrator");
  assert.equal(contractRoleForFile("agent-contract.md"), "engineering");
  assert.equal(contractRoleForFile("prd.md"), null);
});

test("essentialsExtraction: the section alone, or the body when a file has no sections", () => {
  const essentials = contractEssentials(engineeringContract);
  assert.ok(essentials.startsWith("- **Follow the plan documents.**"));
  assert.ok(essentials.includes("Done means verified"));
  assert.ok(!essentials.includes("Write the check first"));
  assert.ok(!essentials.includes("Project rules for every"));
  assert.equal(contractEssentials("# Rules\n\n- **Keep secrets out.** Credentials never enter commits.\n"),
    "- **Keep secrets out.** Credentials never enter commits.");
  assert.equal(absolutizeContractLinks("See [plan](plan.md), [web](https://x.y), [abs](/a/b.md).", "/p/demo"),
    "See [plan](/p/demo/plan.md), [web](https://x.y), [abs](/a/b.md).");
});

test("links beside a contract in a Windows folder keep the drive or the share, with / between folders (KWB-08)", () => {
  assert.equal(absolutizeContractLinks("See [plan](plan.md), [up](../b/x%20y.md), [abs](D:\\a\\b.md).", "C:\\Users\\me\\demo"),
    "See [plan](C:/Users/me/demo/plan.md), [up](C:/Users/me/b/x y.md), [abs](D:\\a\\b.md).");
  assert.equal(absolutizeContractLinks("[plan](../../../../plan.md)", "\\\\server\\share\\demo"), "[plan](//server/share/plan.md)");
  assert.deepEqual(lintContract(engineeringContract, "engineering", "C:\\p", (path) => path === "C:/p/plan.md"), []);
  // SECURITY: looking up a network share makes Windows contact, and perhaps sign in to, a server the text names (CWE-522).
  for (const target of ["\\\\server\\share\\plan.md", "//server/share/plan.md", "%5C%5Cserver/plan.md"]) {
    const issues = lintContract(engineeringContract.replace("(plan.md)", `(${target})`), "engineering", "C:\\p", () => assert.fail("looked up"));
    assert.deepEqual(issues.map((issue) => issue.message), [`link target is on a network share and was not looked up: ${target}.`]);
  }
  assert.ok(contractReview(["C:\\p\\agent-contract.md"], {}, "", "m", "now").includes("### [agent-contract.md](agent-contract.md)\n"));
});

test("contractLint: structure, caps, long sentences, state terms, emphasis, and broken links", () => {
  const directory = fixture();
  try {
    assert.deepEqual(lintContract(engineeringContract, "engineering", directory, existsSync), []);
    const noisy = `# Demo engineering agent contract

## Essentials

- **Gate.** Finish Phase 0 work before KAI-012 lands on 2026-11-10 with version 0.3.5 on macOS.
- **Report.** Run \`attention\` when blocked; read [\`plan.md\`](plan.md) first and [gone](missing.md).
- **Tone.** You MUST stay on task.
- **Long.** This sentence keeps going with many words so that it runs well past the twenty five word limit the generator sets for every single rule here.
- **Five.** One.
- **Six.** Two.`;
    const issues = lintContract(noisy, "engineering", directory, existsSync).map(lintText);
    assert.ok(issues.some((t) => t.includes("expected Essentials, then Recommended")));
    assert.ok(issues.some((t) => t.includes("Essentials has 6 rules; the limit is 5")));
    for (const label of ["names a phase", "names a task ID", "names a date", "names a version", "names a platform",
      "names a command (“attention”)", "uses emphasis (“MUST”)", "link target does not exist: missing.md",
      "words; keep each at 25 or fewer"]) {
      assert.ok(issues.some((t) => t.includes(label)), `missing lint: ${label}`);
    }
    assert.ok(!issues.some((t) => t.includes("“plan.md”")), "a file name in code style is a reference");
    const label = "## Essentials\n\n- **Plans.** [`plan.md`](plan.md) records decisions; raise `attention` when blocked.\n\n## Recommended\n";
    assert.deepEqual(lintContract(label, "engineering", directory, existsSync).map((i) => i.message), ["names a command (“attention”)."]);
    const versionAtEnd = "## Essentials\n\n- **Pin.** Use Node 24.1.\n\n## Recommended\n";
    assert.ok(lintContract(versionAtEnd, "engineering", directory, existsSync).some((i) => i.message.includes("names a version (“24.1”)")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("contractSignoffLifecycle (pure part): states and injection follow the signed text only", () => {
  const directory = "/p/demo";
  const process = defaultProcess();
  assert.equal(contractState(null, undefined), "missing");
  assert.equal(contractState(engineeringContract, undefined), "unsigned");
  assert.equal(contractInjection("engineering", directory, process, engineeringContract), null, "unsigned text never reaches agents");
  process.contracts.engineering = makeSignoff(engineeringContract, "2026-12-02T00:00:00.000Z");
  assert.equal(process.contracts.engineering.signedBy, "human");
  assert.equal(contractState(engineeringContract, process.contracts.engineering), "live");
  const live = contractInjection("engineering", directory, process, engineeringContract);
  assert.equal(live.lines[0], "Engineering contract (Essentials; Recommended practices in /p/demo/agent-contract.md):");
  assert.ok(live.lines[1].includes("[plan](/p/demo/plan.md)"));
  assert.ok(!live.lines.join("").includes("Write the check first"));
  assert.equal(live.inlinedCharacters, live.lines[1].length);
  const edited = engineeringContract.replace("Done means verified", "Ship fast");
  assert.equal(contractState(edited, process.contracts.engineering), "pending");
  assert.equal(contractState(null, process.contracts.engineering), "pending");
  const pending = contractInjection("engineering", directory, process, edited);
  assert.ok(pending.lines[0].includes("has unsigned changes, follow this text"));
  assert.ok(pending.lines[1].includes("Done means verified") && !pending.lines[1].includes("Ship fast"));
  process.contracts.orchestrator = makeSignoff("# O\n\n## Essentials\n\n- **One owner.** Never overlap.\n");
  assert.equal(contractInjection("engineering", directory, process, engineeringContract).lines.at(-1), "Orchestrator contract: /p/demo/orchestration.md");
  delete process.contracts.orchestrator;
  const orchestrator = contractInjection("orchestrator", directory, process, null);
  assert.deepEqual(orchestrator.lines, ["Engineering contract: /p/demo/agent-contract.md"], "an orchestrator still learns where the engineers' rules live");
  assert.equal(orchestrator.inlinedCharacters, 0);
});

test("roleScopedBriefs (cap): each inlined contract stops at its cap between whole rules", () => {
  const rules = Array.from({ length: 40 }, (_, i) => `- **Rule ${i + 1}.** Keep this rule short and plain for every agent.`).join("\n");
  const long = `# Long\n\n## Essentials\n\n${rules}\n`;
  const process = { ...defaultProcess(), contracts: { engineering: makeSignoff(long) } };
  const capped = contractInjection("engineering", "/p/demo", process, long);
  const pointer = "… (truncated; read /p/demo/agent-contract.md for the rest)";
  assert.ok(capped.lines[1].endsWith(`\n${pointer}`));
  const kept = capped.lines[1].split("\n").slice(0, -1);
  assert.ok(kept.every((l) => l.startsWith("- **Rule ") && l.endsWith("every agent.")));
  assert.ok(kept.join("\n").length <= CONTRACT_INJECTION_LIMIT);
  assert.ok(kept.join("\n").length > CONTRACT_INJECTION_LIMIT - 70, "fills up to the cap");
  assert.equal(contractInjectionLimit("orchestrator"), 1_600);
  assert.equal(contractInjectionLimit("engineering"), 1_500);
});

test("contractGeneratorRejectsPartialReply: a reply without both contract blocks is rejected", () => {
  assert.throws(() => parseContractGeneratorReply("=== agent-contract.md ===\n# A\n"), /no orchestration\.md block/);
  assert.deepEqual(parseContractGeneratorReply("=== agent-contract.md ===\n# A\n\n=== orchestration.md ===\n# B\n"),
    { engineering: "# A\n", orchestrator: "# B\n", reviewNotes: "" });
  const fenced = parseContractGeneratorReply("Here.\n\n=== agent-contract.md ===\n```markdown\n# A\n```\n\n=== orchestration.md ===\n# B\n=== review notes ===\n- kept\n");
  assert.deepEqual(fenced, { engineering: "# A\n", orchestrator: "# B\n", reviewNotes: "- kept" });
});

test("contractGeneratorWritesDrafts (prompt and review): every input is filled", () => {
  const message = contractGeneratorPrompt({ project: "Demo", owner: "the maintainer", authorityDocs: ["/r/docs/master.md", "/p/prd.md"],
    alreadyInjected: "", enforced: "", existing: "=== orchestration.md (current, not signed off) ===\n# B" });
  assert.ok(!message.includes("{{"));
  assert.ok(message.startsWith("You draft two system-prompt contracts for Demo"));
  assert.ok(message.includes("\n- /r/docs/master.md\n- /p/prd.md\n"));
  assert.ok(message.includes("<<<\n=== orchestration.md (current, not signed off) ===\n# B\n>>>"));
  assert.ok(message.includes("(empty)"));
  const review = contractReview(["/p/agent-contract.md", "/p/orchestration.draft.md"],
    { engineering: [], orchestrator: [{ line: 3, message: "uses emphasis (“MUST”)." }] }, "- Keeps agents on the ratified design.", "claude/default", "2026-12-02 12:00");
  assert.ok(review.includes("## Lint") && review.includes("### [agent-contract.md](agent-contract.md)\n- No issues."));
  assert.ok(review.includes("### [orchestration.draft.md](orchestration.draft.md)\n- Line 3: uses emphasis (“MUST”)."));
  assert.ok(review.includes("Keeps agents on the ratified design"));
});

test("Kairos CLI section (KAI-255): as written it follows the build; edited and signed it replaces the CLI lines", () => {
  const directory = "/p/demo";
  const inject = (text, role = "engineering") => {
    const process = defaultProcess();
    process.contracts[role] = makeSignoff(text);
    return contractInjection(role, directory, process, text);
  };
  const written = withCliSection(engineeringContract, "engineering");
  assert.ok(written.startsWith(engineeringContract));
  for (const line of kairosCliLines("engineering")) assert.ok(written.includes(`\n- ${line}\n`), line.slice(0, 40));
  assert.deepEqual(lintContract(written, "engineering", directory, () => true), [], "commands in the section are not lint");
  assert.equal(withCliSection(written, "engineering", written), written, "adding it again changes nothing");
  assert.equal(withoutCliSection(written).trim(), engineeringContract.trim());
  assert.equal(inject(written).cli, null, "as written, launches keep the running build's lines");
  assert.deepEqual(inject(written).lines, inject(engineeringContract).lines, "and the section is not inlined twice");
  // A Markdown editor may rewrite bullets and wrap lines; that is not an owner's edit.
  assert.equal(inject(written.replace(/^- /gm, "* ").replaceAll("\n* ", "\n\n* ")).cli, null);
  // A section an older build wrote, untouched, still follows this build.
  const older = "- Old usage: `kairos old`.";
  const mark = contractDigest(older);
  assert.equal(inject(`# A\n\n## Essentials\n\n- **A.** B.\n\n## Kairos CLI\n\n<!-- kairos:cli ${mark} note -->\n\n${older}\n`).cli, null);

  const edited = `${written.trimEnd()}\n- Always pass \`--exit-when-idle 30\`; see [plan](plan.md).\n`;
  const own = inject(edited);
  assert.ok(own.cli.endsWith("- Always pass `--exit-when-idle 30`; see [plan](/p/demo/plan.md)."));
  assert.ok(!own.cli.includes("<!--") && !own.lines.join("\n").includes("--exit-when-idle 30"));
  assert.equal(own.inlinedCharacters, inject(written).inlinedCharacters + [...own.cli].length);
  assert.equal(contractInjection("engineering", directory, defaultProcess(), edited), null, "unsigned, it reaches nobody");
  const regenerated = withCliSection("# New\n\n## Essentials\n\n- **N.** N.\n\n## Kairos CLI\n\n- model text\n", "engineering", edited);
  assert.ok(regenerated.includes("--exit-when-idle 30") && !regenerated.includes("model text"), "a new draft keeps the owner's lines");
  const stale = `# A\n\n## Essentials\n\n- **A.** B.\n\n## Recommended\n\n## Kairos CLI\n\n<!-- kairos:cli ${mark} note -->\n\n- Mine.\n`;
  assert.match(lintContract(stale, "engineering", directory, () => true).map(lintText).join("\n"), /^Line 9: Kairos's own CLI lines changed/);

  assert.equal(inject("# A\n\n- **A.** B.\n\n## Kairos CLI\n\n- Mine.\n").cli, "- Mine.", "an owner's own section needs no mark");
  assert.equal(inject("# A\n\n- **A.** B.\n\n## Kairos CLI\n").cli, null, "an empty section falls back to Kairos's lines");
  assert.ok(!contractEssentials("# A\n\n- **A.** B.\n\n## Kairos CLI\n\n- Mine.\n").includes("Mine"));
  assert.ok(withCliSection("# O\n", "orchestrator").includes("- Supervising: `kairos session list --task <KEY>`"));
  assert.ok(!written.includes("Supervising:"));
  assert.ok(kairosCliLines("orchestrator").every((line) => Buffer.byteLength(line) <= 450), "each line stays within its byte budget");
});
