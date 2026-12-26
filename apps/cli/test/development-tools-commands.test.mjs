// KAI-110 lane 2: `kairos development <project_id> sync|map` and `kairos contract show|propose|generate`
// against an in-process kairosd. No provider CLI ever runs: the steward is off in this support
// folder (sync is refused, exit 3), and the generator's turn is a stub through testDevelopmentModel.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { EXIT, run, USAGE } from "@kairos/cli";
import { startDaemon } from "@kairos/kairosd";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { client, socketPath } from "../../../services/kairosd/test/helpers.mjs";
import { ownSupport } from "../../../services/kairosd/test/remote-helpers.mjs";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const opts = { timeout: 60_000 };
/** Windows takes "\" and "/" in a path, and Kairos may print either; a link in Markdown is always better with "/". */
const slashes = (text) => (IS_WINDOWS ? text.replaceAll("\\", "/") : text);
const CONTRACT = "# Demo engineering agent contract\n\n## Essentials\n\n- **Done means verified.** Show the [plan](plan.md) command and its output.\n\n## Recommended\n\n- **Small commits.** One change each.\n";

const GENERATED = "=== agent-contract.md ===\n# Generated engineering contract\n\n## Essentials\n\n- **Test first.** Add the failing test.\n\n## Recommended\n\n=== orchestration.md ===\n# Generated orchestration contract\n\n## Essentials\n\n- **One owner.** Never overlap.\n\n## Recommended\n";

async function boot(t) {
  const support = ownSupport();
  mkdirSync(support, { recursive: true });
  writeFileSync(join(support, "settings.json"), JSON.stringify({ "placement.enabled": false, "development.steward": false }));
  const turns = [];
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true,
    testDevelopmentModel: {
      resolve: (provider) => `/opt/stub/${provider}`,
      run: async (argv, stdin) => {
        turns.push({ argv, stdin });
        return JSON.stringify({ is_error: false, result: GENERATED, usage: { input_tokens: 10, output_tokens: 5 } });
      },
    } });
  t.after(async () => {
    daemon.stop();
    await daemon.stopped;
    rmSync(dirname(support), { recursive: true, force: true });
  });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  return { support, c, turns };
}

async function cli(d, args) {
  let out = "";
  let err = "";
  const code = await run([...args, "--support", d.support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err };
}

test("kairos development and contract: usage lists every command", () => {
  for (const line of ["kairos development <project_id> sync", "kairos development <project_id> map", "kairos contract show", "kairos contract propose", "kairos contract generate"]) {
    assert.ok(USAGE.includes(line), line);
  }
});

test("kairos development map and sync, contract propose, show, and generate", opts, async (t) => {
  const d = await boot(t);
  const created = await cli(d, ["project", "create", "--name", "Demo", "--json"]);
  assert.equal(created.code, EXIT.ok, created.err);
  const projectId = JSON.parse(created.out).response.body.project_id;
  const projectDir = join(d.support, "projects", projectId);

  // No enabled process: map is refused before any effect, and show names the project.
  const refused = await cli(d, ["development", projectId, "map"]);
  assert.equal(refused.code, EXIT.refused, refused.err);
  assert.match(refused.err, /Demo has no enabled development process, so it has no project map\./);
  const noProcess = await cli(d, ["contract", "show", projectId, "engineering"]);
  assert.equal(noProcess.code, EXIT.refused);
  assert.equal(noProcess.err, "Demo has no development process. Enable it in the Project tab first.\n");

  const enabled = await d.c.request("development.mutate", { command_id: uuidv7(), project_id: projectId, op: { kind: "set_enabled", enabled: true } });
  assert.equal(enabled.ok, true, JSON.stringify(enabled));
  writeFileSync(join(projectDir, "devplan.md"), "# Plan\n\n## Phase 1 — Build\n\n- [ ] **1.1. Core.**\n  Deps: none. Gate: works.\n");
  const map = await cli(d, ["development", projectId, "map"]);
  assert.equal(map.code, EXIT.ok, map.err);
  assert.match(map.out, /^development\.map done$/m);
  assert.ok(map.out.includes(`written     ${join(projectDir, "project-map.html")}`), map.out);
  assert.match(map.out, /tasks 0, ghosts 1, documents \d+, edges 0/);
  assert.ok(readFileSync(join(projectDir, "project-map.html"), "utf8").startsWith("<!doctype html>"));

  const sync = await cli(d, ["development", projectId, "sync"]);
  assert.equal(sync.code, EXIT.refused, sync.err);
  assert.match(sync.err, /The development steward is off in Settings\./);

  // propose: the draft lands beside the (missing) live file and is linted; a second propose overwrites it.
  const proposal = join(dirname(d.support), "proposal.md");
  writeFileSync(proposal, CONTRACT.replace("Show the", "You MUST show the"));
  const proposed = await cli(d, ["contract", "propose", projectId, "engineer", proposal]);
  assert.equal(proposed.code, EXIT.ok, proposed.err);
  assert.ok(proposed.out.startsWith(`draft       ${join(projectDir, "agent-contract.draft.md")}\nrole        engineering\n`), proposed.out);
  assert.match(proposed.out, /lint {8}Line \d+: uses emphasis \(“MUST”\)\./);
  writeFileSync(proposal, CONTRACT);
  const again = await cli(d, ["contract", "propose", projectId, "engineering", proposal, "--json"]);
  assert.equal(again.code, EXIT.ok, again.err);
  assert.deepEqual(JSON.parse(again.out).lint, []);
  assert.equal(readFileSync(join(projectDir, "agent-contract.draft.md"), "utf8"), CONTRACT);
  writeFileSync(proposal, "  \n");
  assert.equal((await cli(d, ["contract", "propose", projectId, "engineering", proposal])).code, EXIT.refused);

  // show: nothing signed yet; after the owner signs the draft, the injection agents receive.
  const unsigned = await cli(d, ["contract", "show", projectId, "engineering"]);
  assert.equal(unsigned.code, EXIT.refused);
  assert.equal(unsigned.err, "Demo has no signed engineering contract (agent-contract.md is missing). The owner signs it off in the Project tab.\n");
  const signed = await d.c.request("development.contract_sign", { command_id: uuidv7(), project_id: projectId, role: "engineering", text: CONTRACT, from_draft: true });
  assert.equal(signed.ok, true, JSON.stringify(signed));
  const shown = await cli(d, ["contract", "show", projectId, "engineering"]);
  assert.equal(shown.code, EXIT.ok, shown.err);
  assert.equal(slashes(shown.out), slashes(`Engineering contract (Essentials; Recommended practices in ${projectDir}/agent-contract.md):\n- **Done means verified.** Show the [plan](${projectDir}/plan.md) command and its output.\n`));
  assert.equal((await cli(d, ["contract", "show", projectId, "reviewer"])).code, EXIT.usage);

  // generate: one read-only turn; an existing file gets a draft, a missing one is written in place.
  const generated = await cli(d, ["contract", "generate", projectId]);
  assert.equal(generated.code, EXIT.ok, generated.err);
  assert.match(generated.out, /^development\.contract_generate done$/m);
  assert.ok(slashes(generated.out).includes(slashes(`wrote       ${projectDir}/agent-contract.draft.md`)), generated.out);
  assert.ok(slashes(generated.out).includes(slashes(`wrote       ${projectDir}/orchestration.md`)), generated.out);
  assert.ok(slashes(generated.out).includes(slashes(`review      ${projectDir}/contract-review.md`)), generated.out);
  assert.equal(d.turns.length, 1);
  assert.deepEqual(d.turns[0].argv.slice(0, 4), ["/opt/stub/claude", "-p", "--tools", "Read,Grep,Glob"]);
  assert.equal(readFileSync(join(projectDir, "agent-contract.md"), "utf8"), CONTRACT, "the signed live file is untouched");
});
