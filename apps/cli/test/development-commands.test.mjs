// KAI-110 lane 1: `kairos development <project_id> ...` (Focus Queue's development command) over
// the real authenticated protocol against a real kairosd: show, enable, phase, step, link, unlink,
// depends (cycle refusal), modules, the guideline gate on artifact and module add, retry replay,
// and usage errors that never send a request.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { startReady, tempSupport } from "../../../services/kairosd/test/helpers.mjs";

async function command(support, args) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err, json: () => JSON.parse(out) };
}

test("kairos development drives the process through development.get and development.mutate", { timeout: 90_000 }, async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const ok = async (args) => {
    const result = await command(support, args);
    assert.equal(result.code, EXIT.ok, `${args.join(" ")}: ${result.err}`);
    return result;
  };
  const project = (await ok(["project", "create", "--name", "CLI process", "--json"])).json().response.body.project_id;
  for (const key of ["CLI-1", "CLI-2"]) await ok(["task", "create", "--project", project, "--title", key, "--key", key]);
  const dev = (...words) => command(support, ["development", project, ...words]);

  // Focus Queue's command failure before any process exists.
  const none = await dev("show");
  assert.equal(none.code, EXIT.refused);
  assert.equal(none.err, "CLI process has no development process. Enable it in the Project tab or Settings.\n");

  const enabled = await dev("enable");
  assert.equal(enabled.code, EXIT.ok, enabled.err);
  assert.match(enabled.out, /^development\.mutate done$/m);
  assert.match(enabled.out, /^  enabled     yes$/m);
  assert.match(enabled.out, /^  phase       Planning$/m);
  assert.match(enabled.out, /^  step        Concept declaration: pending$/m);

  const shown = await dev("show");
  assert.equal(shown.code, EXIT.ok, shown.err);
  const process = JSON.parse(shown.out);
  assert.equal(process.enabled, true);
  assert.equal(process.currentPhase, "planning");
  assert.ok(shown.out.endsWith("}\n"));

  const accepted = await dev("step", "concept", "accepted", "--json");
  assert.equal(accepted.code, EXIT.ok, accepted.err);
  const result = accepted.json();
  assert.equal(result.receipt.type, "development.mutate");
  assert.equal(result.response.body.process.steps.concept.status, "accepted");
  const replay = await command(support, ["retry", result.command_id]);
  assert.equal(replay.code, EXIT.ok, replay.err);
  assert.match(replay.out, /replayed    yes/);
  assert.match(replay.out, /^  step        Research & system design: pending$/m);

  assert.equal((await dev("phase", "phase0")).code, EXIT.ok);
  const linked = await dev("link", "cli-1", "scaffolding", "--json");
  assert.equal(linked.code, EXIT.ok, linked.err);
  assert.deepEqual(Object.keys(linked.json().response.body.process.links), ["CLI-1"]);
  const outside = await dev("link", "CLI-2", "none", "--json");
  assert.equal(outside.json().response.body.process.links["CLI-2"].step, null);
  const missing = await dev("link", "CLI-9", "scaffolding");
  assert.equal(missing.code, EXIT.refused);
  assert.match(missing.err, /CLI-9 is not a task in CLI process\./);
  assert.equal((await dev("unlink", "CLI-2")).code, EXIT.ok);

  assert.equal((await dev("depends", "CLI-2", "CLI-1")).code, EXIT.ok);
  const cycle = await dev("depends", "CLI-1", "CLI-2");
  assert.equal(cycle.code, EXIT.refused);
  assert.match(cycle.err, /E_REFUSED/);
  assert.match(cycle.err, /Dependencies would form a cycle: CLI-1 → CLI-2 → CLI-1\./);
  const cleared = await dev("depends", "CLI-2", "--json");
  assert.deepEqual(cleared.json().response.body.process.dependencies, {});

  // The guideline gate (Focus Queue's text) on artifact and module add, then both work with guidelines on.
  const gated = await dev("module", "add", "Search");
  assert.equal(gated.code, EXIT.refused);
  assert.equal(gated.err, `Planning guidelines are off for CLI process. Turn them on with \`kairos development ${project} guidelines on\` or in Settings (experimental).\n`);
  const guided = await dev("guidelines", "on");
  assert.equal(guided.code, EXIT.ok, guided.err);
  const added = await dev("module", "add", "Search", "--json");
  assert.deepEqual(added.json().response.body.process.modules.map((m) => [m.id, m.name, m.file]), [["m1", "Search", "modules/m1-search.md"]]);
  const renamed = await dev("artifact", "technical-design.md", "technical-design-master-plan.md", "--json");
  assert.equal(renamed.json().response.body.process.artifactNames["technical-design.md"], "technical-design-master-plan.md");
  const reset = await dev("artifact", "technical-design.md", "default", "--json");
  assert.equal(reset.json().response.body.process.artifactNames?.["technical-design.md"], undefined);
  const sequential = await dev("modules", "sequential", "--json");
  assert.equal(sequential.json().response.body.process.moduleReviewOrder, "sequential");

  // modules: Focus Queue's folder listing.
  const folder = join(support, "projects", project, "modules");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "m1-search.md"), "# M1: Search\n");
  const listing = JSON.parse((await ok(["development", project, "modules"])).out);
  assert.equal(listing.folder, folder);
  assert.deepEqual(listing.files.map((f) => [f.file, f.location, f.moduleID, f.title, f.trackedAs]), [["m1-search.md", "project", "m1", "Search", "m1"]]);

  assert.equal((await dev("disable")).code, EXIT.ok);
  assert.equal(JSON.parse((await dev("show")).out).enabled, false);
});

test("kairos development usage errors never send a request", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const id = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194";
  for (const args of [
    ["development"],
    ["development", id],
    ["development", id, "explode"],
    ["development", id, "show", "extra"],
    ["development", id, "step", "concept", "finished"],
    ["development", id, "phase", "beta"],
    ["development", id, "guidelines", "maybe"],
    ["development", id, "modules", "random"],
    ["development", id, "module", "remove", "Search"],
    ["development", id, "link", "KAI-1"],
    ["development", id, "depends"],
  ]) {
    const result = await command(support, args);
    assert.equal(result.code, EXIT.usage, `${args.join(" ")}: ${result.err}`);
  }
});
