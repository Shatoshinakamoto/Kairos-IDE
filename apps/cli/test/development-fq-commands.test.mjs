// KAI-110 lane 5: `kairos development fq-projects` and `kairos development import-fq` over the real
// authenticated protocol against a real kairosd reading a fixture Focus Queue support folder
// (KAIROS_FQ_SUPPORT): the list, the rehearsal gate, a rehearsal, the live import, `show` matching
// Focus Queue's process, a receipted replay through `kairos retry`, and usage errors.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { parseDevelopmentProcess, parseFocusQueueProcess } from "@kairos/domain/development";
import { startReady, tempSupport } from "../../../services/kairosd/test/helpers.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";

const FIXTURE = new URL("../../../services/kairosd/test/fixtures/fq-support/", import.meta.url);

async function command(support, args) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err, json: () => JSON.parse(out) };
}

test("kairos development fq-projects and import-fq stage a Focus Queue process through development.import_fq", { timeout: 120_000 }, async (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-cli-fq-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fq = join(dir, "fq");
  cpSync(FIXTURE, fq, { recursive: true });
  const repo = makeRepo(dir, "alpha-repo");
  const inJson = (path) => JSON.stringify(path).slice(1, -1); // a Windows path has backslashes
  writeFileSync(join(fq, "config.json"), readFileSync(join(fq, "config.json"), "utf8").replaceAll("@REPO@", inJson(repo.primary)).replaceAll("@FQ@", inJson(fq)));
  const previous = process.env.KAIROS_FQ_SUPPORT;
  process.env.KAIROS_FQ_SUPPORT = fq;
  t.after(() => { if (previous === undefined) delete process.env.KAIROS_FQ_SUPPORT; else process.env.KAIROS_FQ_SUPPORT = previous; });
  const support = tempSupport(t);
  await startReady(t, support);

  const list = await command(support, ["development", "fq-projects"]);
  assert.equal(list.code, EXIT.ok, list.err);
  assert.equal(list.out, `alpha  Alpha (ALP)  Planning  7 links  2 modules  ${repo.primary}\n`);
  assert.deepEqual((await command(support, ["development", "fq-projects", "--json"])).json().projects.map((p) => p.fq_project_id), ["alpha"]);

  // A live run without a rehearsal is refused before anything is written.
  const refused = await command(support, ["development", "import-fq", "alpha"]);
  assert.equal(refused.code, EXIT.refused, refused.out + refused.err);
  assert.match(refused.err, /Rehearse this import first: kairos development import-fq alpha --rehearse/);

  const rehearsal = await command(support, ["development", "import-fq", "alpha", "--rehearse"]);
  assert.equal(rehearsal.code, EXIT.ok, rehearsal.err);
  assert.match(rehearsal.out, /^development\.import_fq done$/m);
  assert.match(rehearsal.out, /^  mode        rehearsal \(copies; live state untouched\)$/m);
  assert.match(rehearsal.out, /^  report      .*[\\/]fq-import[\\/]rehearsal-alpha-\d{8}T\d{6}Z\.md$/m);

  const live = await command(support, ["development", "import-fq", "alpha", "--json"]);
  assert.equal(live.code, EXIT.ok, live.err);
  const body = live.json().response.body;
  assert.equal(body.rehearsal, false);
  assert.equal(body.imported.tasks_created, 7);
  assert.equal(body.imported.links, 5);
  const commandId = live.json().command_id;

  // `show` prints the staged process: Focus Queue's, dates converted, minus the quarantined records.
  const shown = await command(support, ["development", body.project_id, "show"]);
  assert.equal(shown.code, EXIT.ok, shown.err);
  const expected = parseFocusQueueProcess(readFileSync(join(fq, "projects", "alpha", "development.json"), "utf8"));
  delete expected.steps.bogus;
  delete expected.links["ALP-006"];
  delete expected.links["ALP-099"];
  expected.dependencies["ALP-003"] = ["ALP-001"];
  assert.deepEqual(parseDevelopmentProcess(shown.out), expected);

  // kairos retry answers from the receipt.
  const retried = await command(support, ["retry", commandId]);
  assert.equal(retried.code, EXIT.ok, retried.err);
  assert.match(retried.out, /^  tasks       7 created, 0 updated, 0 unchanged$/m);

  // Usage errors send nothing.
  for (const args of [["import-fq"], ["import-fq", "alpha", "--rehearse", "--skip-rehearsal", "x"], ["import-fq", "alpha", "--skip-rehearsal", " "], ["fq-projects", "extra"]]) {
    const bad = await command(support, ["development", ...args]);
    assert.equal(bad.code, EXIT.usage, `${args.join(" ")}: ${bad.err}`);
  }
});
