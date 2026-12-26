// KAI-156 lane F: `kairos project update <project_id> --prefix <ABC> [--rekey]` over the real
// authenticated protocol (strict sends) and real storage: one journaled, receipted project.update;
// `kairos retry` replays it; old keys keep working through findTask (task status, task.resolve);
// refusals and usage errors.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { uuidv7 } from "@kairos/storage";
import { setupEndpoint } from "../../../services/kairosd/test/setup-helpers.mjs";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

async function command(support, args) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err, json: () => JSON.parse(out) };
}

async function seeded(t) {
  const f = await setupEndpoint(t);
  const ecc = (await f.store.run("project.setup", { project_id: uuidv7(), name: "ECC", task_prefix: "ECC" })).project_id;
  const tasks = [];
  for (let i = 1; i <= 6; i += 1) {
    const made = await command(f.support, ["task", "create", "--project", ecc, "--title", `Task ${i}`, "--json"]);
    assert.equal(made.code, EXIT.ok, made.err);
    tasks.push(made.json().response.body);
  }
  assert.equal(tasks[5].key, "ECC-006");
  return { ...f, ecc, tasks };
}

test("project update --prefix --rekey: receipt, journal, renamed keys, folder link, old keys still work", { timeout: 90_000 }, async (t) => {
  const f = await seeded(t);
  mkdirSync(join(f.support, "tasks", "ECC-005", "outputs"), { recursive: true });
  const done = await command(f.support, ["project", "update", f.ecc, "--prefix", "ecx", "--rekey", "--json"]);
  assert.equal(done.code, EXIT.ok, done.err);
  const result = done.json();
  assert.equal(result.receipt.type, "project.update");
  assert.equal(result.journaled, true);
  const body = result.response.body;
  assert.deepEqual([body.task_prefix, body.previous_prefix, body.next_key, body.rekeyed.length], ["ECX", "ECC", "ECX-007", 6]);
  assert.equal(body.folders.find((m) => m.from === "ECC-005").outcome, "moved");
  // Windows without developer mode can only make a junction, which names the whole path: there, where it leads counts.
  if (IS_WINDOWS) assert.equal(realpathSync(join(f.support, "tasks", "ECC-005")), realpathSync(join(f.support, "tasks", "ECX-005")));
  else assert.equal(readlinkSync(join(f.support, "tasks", "ECC-005")), "ECX-005");
  assert.ok(lstatSync(join(f.support, "tasks", "ECX-005", "outputs")).isDirectory());

  // kairos retry replays the journaled command: same receipt, folders already done.
  const again = await command(f.support, ["retry", result.receipt.command_id, "--json"]);
  assert.equal(again.code, EXIT.ok, again.err);
  assert.equal(again.json().receipt.replayed, true);
  assert.equal(again.json().response.body.folders.find((m) => m.from === "ECC-005").outcome, "already");

  // An old key through findTask: task status ECC-005 changes ECX-005.
  const status = await command(f.support, ["task", "status", "ecc-005", "in-progress"]);
  assert.equal(status.code, EXIT.ok, status.err);
  assert.match(status.out, /^  key         ECX-005$/m);
  assert.match(status.out, /^  status      in-progress$/m);
  const missing = await command(f.support, ["task", "status", "ECC-099", "in-progress"]);
  assert.notEqual(missing.code, EXIT.ok);
  assert.match(missing.err, /no task with key "ECC-099"/);

  // New tasks continue the numbering under the new prefix.
  const next = await command(f.support, ["task", "create", "--project", f.ecc, "--title", "Seventh", "--json"]);
  assert.equal(next.json().response.body.key, "ECX-007");

  // Text output names the change; a repeat is a no-op.
  const text = await command(f.support, ["project", "update", f.ecc, "--prefix", "ECX", "--rekey"]);
  assert.equal(text.code, EXIT.ok, text.err);
  assert.match(text.out, /prefix      ECX \(unchanged\)/);
  assert.match(text.out, /rekeyed     0/);
  for (const client of f.clients) assert.deepEqual(client.violations, []);
});

test("project update refuses another project's prefix; bad flags are usage errors that send nothing", { timeout: 90_000 }, async (t) => {
  const f = await seeded(t);
  await f.store.run("project.setup", { project_id: uuidv7(), name: "Kairos", task_prefix: "KAI" });
  const taken = await command(f.support, ["project", "update", f.ecc, "--prefix", "KAI"]);
  assert.equal(taken.code, EXIT.refused, taken.err);
  assert.match(taken.err, /already in use/);
  for (const argv of [["project", "update", f.ecc, "--prefix", "E1"], ["project", "update", f.ecc], ["project", "update", "--prefix", "ECX"]]) {
    const bad = await command(f.support, argv);
    assert.equal(bad.code, EXIT.usage, `${argv.join(" ")}: ${bad.err}`);
  }
  const [row] = await f.store.all("SELECT task_prefix FROM projects WHERE id = ?", f.ecc);
  assert.equal(row.task_prefix, "ECC");
});
