// `kairos library ...` (KAI-115; docs/modules/m7-library.md section 8, M7-C5) against a real
// kairosd: commit, document, list, show, link, unlink, export, validate, receipts and retry, the
// agent-shell path (KAIROS_REPORT_TOKEN), inline text kept out of the CLI journal, and project
// scope (--project, --module, --project-wide; resources belong to projects since migration 0018).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, LIBRARY_USAGE, artifactLine, run, USAGE } from "@kairos/cli";
import { parseArgs } from "../dist/args.js";
import { documentBody } from "../dist/library.js";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { client, socketPath, tempSupport } from "../../../services/kairosd/test/helpers.mjs";
import { seedIdentityStore } from "../../../services/kairosd/test/identity-store.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const opts = { timeout: 120_000 };
const GH = "gh" + "p_" + "M1n2B3v4C5x6Z7l8K9j0H1g2F3d4S5a6P7o8";

async function withKairosd(t, body) {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks: 2 });
  const tokens = new Map();
  const daemon = await startDaemon({ runtimeTokens: { runtimeToken: (hash) => tokens.get(hash) ?? null }, support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true });
  try {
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
    const kairos = async (args, env = {}) => {
      let out = "";
      let err = "";
      const code = await run([...args, "--support", support], { io: { out: (s) => (out += s), err: (s) => (err += s) }, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, sleep: () => Promise.resolve() });
      return { code, out, err, json: () => JSON.parse(out) };
    };
    const reportEnv = (index) => {
      const name = `cli-report-${index}`;
      const agent = seed.agents[index];
      tokens.set(sha(name), { kind: "report", task_id: agent.task_id, agent_id: agent.agent_id, session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f7081ff", runtime_epoch: 1 });
      return { KAIROS_REPORT_TOKEN: name };
    };
    await body({ support, seed, kairos, reportEnv });
  } finally {
    daemon.stop();
    await daemon.stopped;
  }
}

test("usage lists the library verbs", () => {
  assert.ok(USAGE.includes(LIBRARY_USAGE));
  for (const verb of ["commit", "document", "list", "show", "link", "unlink", "export", "validate"]) assert.match(LIBRARY_USAGE, new RegExp(`kairos library ${verb}\\b`));
  // A document is named after its file, without the folders, in the system's own spelling of a path.
  const document = (args, cwd) => documentBody(parseArgs(args, { value: ["name", "role"], boolean: ["redact"] }), cwd, {});
  assert.deepEqual([document([join("docs", "plan.md")], tmpdir()).relative_path, document([join("docs", "plan.md")], tmpdir()).path], ["plan.md", join(tmpdir(), "docs", "plan.md")]);
  assert.equal(document([join(tmpdir(), "plan.md"), "--name", "design/plan.md"], "/").relative_path, "design/plan.md");
  assert.match(artifactLine({ relative_path: "a.txt", kind: "evidence", size: 2048, hash: "ab".repeat(32), retention_class: "task", id: "x", head: true, verification: "mismatch" }), /2\.0 KB {2}abababababab {2}task {3}x {2}!! MISMATCH$/);
});

test("commit, document, list, show, link, unlink, export and validate through the CLI", opts, async (t) => {
  await withKairosd(t, async ({ support, seed, kairos }) => {
    const key = seed.tasks[0].key;
    const work = join(support, "..", `cli-work-${Date.now()}`);
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "design.md"), "# Design\n");
    writeFileSync(join(work, "out.txt"), "ok 1\n");

    const committed = await kairos(["library", "commit", "runs/out.txt", "--file", join(work, "out.txt"), "--task", key, "--label", "Test run"]);
    assert.equal(committed.code, EXIT.ok, committed.err);
    assert.match(committed.out, /^library\.commit done$/m);
    assert.match(committed.out, new RegExp(`^  sha256      ${sha("ok 1\n")}$`, "m"));
    assert.match(committed.out, /^  committed /m);
    const again = await kairos(["library", "commit", "runs/out.txt", "--file", join(work, "out.txt"), "--task", key, "--json"]);
    assert.equal(again.json().response.body.deduplicated, true);

    const doc = await kairos(["library", "document", join(work, "design.md"), "--role", "architecture", "--task", seed.tasks[0].task_id]);
    assert.equal(doc.code, EXIT.ok, doc.err);
    assert.match(doc.out, /kind        document \(architecture\)/);

    const text = await kairos(["library", "commit", "notes/today.md", "--text", "# Today\n", "--task", key, "--kind", "report", "--json"]);
    assert.equal(text.code, EXIT.ok, text.err);
    const textId = text.json().command_id;

    const link = await kairos(["library", "link", "https://example.com/pr/9", "--label", "PR 9", "--type", "pull_request", "--task", key, "--json"]);
    assert.equal(link.code, EXIT.ok, link.err);
    const linkId = link.json().response.body.link.id;

    const list = await kairos(["library", "list", "--task", key, "--verify"]);
    assert.equal(list.code, EXIT.ok, list.err);
    assert.match(list.out, new RegExp(`^library ${key}: `, "m"));
    assert.match(list.out, /^artifacts   3$/m);
    assert.match(list.out, /runs\/out\.txt/);
    assert.match(list.out, /^ +1\. \[project\] PR 9 <https:\/\/example\.com\/pr\/9> pull_request/m);
    assert.match(list.out, new RegExp(`^draws on    project-wide, and what ${key} committed$`, "m"));
    const artifactId = (await kairos(["library", "list", "--task", key, "--json"])).json().artifacts.find((a) => a.relative_path === "runs/out.txt").id;
    const show = await kairos(["library", "show", artifactId]);
    assert.match(show.out, /^verified    ok$/m);
    assert.match(show.out, /^label       Test run$/m);
    assert.match(committed.out, /^  scope       project-wide in project /m);
    assert.match(committed.out, new RegExp(`^  from task   ${seed.tasks[0].task_id}$`, "m"));
    assert.equal((await kairos(["library", "show", artifactId, "--content"])).out, "ok 1\n");

    const unlink = await kairos(["library", "unlink", linkId]);
    assert.equal(unlink.code, EXIT.ok, unlink.err);
    assert.match(unlink.out, /\(removed\)/);

    const dest = join(work, "exports");
    const exported = await kairos(["library", "export", "--task", key, "--dest", dest]);
    assert.equal(exported.code, EXIT.ok, exported.err);
    assert.match(exported.out, /^  validation  clean$/m);
    const bundle = join(dest, readdirSync(dest)[0]);
    const valid = await kairos(["library", "validate", bundle]);
    assert.equal(valid.code, EXIT.ok, valid.err);
    assert.match(valid.out, /^bundle      clean$/m);
    writeFileSync(join(bundle, "records", "links.json"), "[]\n");
    const invalid = await kairos(["library", "validate", bundle]);
    assert.equal(invalid.code, EXIT.failed);
    assert.match(invalid.out, /^bundle      INVALID$/m);

    // Inline text is journaled as its hash; retry asks for it again and replays the receipt.
    const journal = readdirSync(join(support, "cli", "commands"), { recursive: true }).map((f) => join(support, "cli", "commands", f)).filter((f) => f.endsWith(".json")).map((f) => readFileSync(f, "utf8")).join("\n");
    assert.ok(!journal.includes("# Today"), "the journal keeps no inline text");
    const retry = await kairos(["retry", textId, "--text", "# Today\n"]);
    assert.equal(retry.code, EXIT.ok, retry.err);
    assert.match(retry.out, /replayed    yes/);
    const wrong = await kairos(["retry", textId, "--text", "# Yesterday\n"]);
    assert.equal(wrong.code, EXIT.refused);
  });
});

// Apart from the test above, whose --file, --dest and validate need Windows folders in the protocol (KWB-20).
test("link: an absolute path is a file link, also with the drive letter of Windows; anything else is a URL", opts, async (t) => {
  await withKairosd(t, async ({ support, seed, kairos }) => {
    const target = join(support, "..", "design.md");
    for (const [given, kind] of [[target, "file"], ["https://example.com/pr/9", "url"]]) {
      const linked = await kairos(["library", "link", given, "--label", kind, "--task", seed.tasks[0].key, "--json"]);
      assert.equal(linked.code, EXIT.ok, linked.err);
      assert.deepEqual([linked.json().response.body.link.target_kind, linked.json().response.body.link.target], [kind, given]);
    }
    const relative = await kairos(["library", "link", "design.md", "--label", "x", "--task", seed.tasks[0].key]);
    assert.equal(relative.code, EXIT.refused, relative.err);
    assert.match(relative.err, /target is not a URL/);
  });
});

test("refusals: a secret never sends twice or reaches the journal; usage errors send nothing", opts, async (t) => {
  await withKairosd(t, async ({ support, seed, kairos }) => {
    const key = seed.tasks[0].key;
    const secret = await kairos(["library", "commit", "env.txt", "--text", `TOKEN=${GH}`, "--task", key]);
    assert.equal(secret.code, EXIT.refused, secret.err);
    assert.match(secret.err, /E_SECRET_DETECTED/);
    assert.ok(!secret.err.includes(GH));
    const journal = readdirSync(join(support, "cli", "commands"), { recursive: true }).map((f) => join(support, "cli", "commands", f)).filter((f) => f.endsWith(".json")).map((f) => readFileSync(f, "utf8")).join("\n");
    assert.ok(!journal.includes(GH), "the CLI journal never holds the refused secret");
    for (const args of [
      ["library", "commit", "a.txt", "--task", key],
      ["library", "commit", "a.txt", "--text", "a", "--file", "/tmp/a", "--task", key],
      ["library", "commit", "a.txt", "--text", "a"],
      ["library", "commit", "a.txt", "--text", "a", "--kind", "scrollback", "--task", key],
      ["library", "link", "https://x", "--task", key],
      ["library", "frobnicate"],
      ["library", "commit", "a.txt", "--text", "a", "--task", key, "--module", "m7", "--project-wide"],
      ["library", "list"],
      ["library", "show"],
    ]) {
      const result = await kairos(args);
      assert.equal(result.code, EXIT.usage, `${args.join(" ")}: ${result.err}`);
    }
    assert.equal((await kairos(["library", "list", "--task", "NOPE-1"])).code, EXIT.usage);
  });
});

test("in an agent's tool shell the report token commits to the agent's own task", opts, async (t) => {
  await withKairosd(t, async ({ seed, kairos, reportEnv }) => {
    const env = reportEnv(1);
    const committed = await kairos(["library", "commit", "mockups/home.html", "--text", "<p>home</p>", "--kind", "prototype", "--json"], env);
    assert.equal(committed.code, EXIT.ok, committed.err);
    const artifact = committed.json().response.body.artifact;
    assert.equal(artifact.origin_task_id, seed.tasks[1].task_id);
    assert.equal(artifact.project_id, seed.tasks[1].project_id);
    assert.equal(artifact.producer_kind, "agent");
    const list = await kairos(["library", "list", "--json"], env);
    assert.equal(list.json().artifacts.length, 1);
    const other = await kairos(["library", "commit", "x.txt", "--text", "x", "--task", seed.tasks[0].task_id], env);
    assert.equal(other.code, EXIT.refused);
    assert.match(other.err, /E_ROLE_FORBIDDEN/);
  });
});

test("--project names the owner by id or name; --module and --project-wide pick the scope; list --project shows the whole project", opts, async (t) => {
  await withKairosd(t, async ({ support, seed, kairos }) => {
    const task = seed.tasks[0];
    const projects = (await kairos(["project", "list", "--json"])).json();
    const rows = projects.rows ?? projects.projects ?? projects;
    const project = rows.find((p) => p.project_id === task.project_id);
    const wide = await kairos(["library", "commit", "docs/overview.md", "--text", "# Overview\n", "--project", project.name, "--kind", "document", "--json"]);
    assert.equal(wide.code, EXIT.ok, wide.err);
    const art = wide.json().response.body.artifact;
    assert.deepEqual([art.project_id, art.module_id, art.origin_task_id], [task.project_id, null, null]);
    const mod = await kairos(["library", "commit", "runs/m3.txt", "--text", "ok\n", "--task", task.key, "--module", "m3", "--json"]);
    assert.equal(mod.code, EXIT.ok, mod.err);
    assert.deepEqual([mod.json().response.body.artifact.module_id, mod.json().response.body.artifact.origin_task_id], ["m3", task.task_id]);
    const forced = await kairos(["library", "link", "https://example.com/spec", "--label", "Spec", "--task", task.key, "--project-wide", "--json"]);
    assert.equal(forced.json().response.body.link.module_id, null);

    const listed = await kairos(["library", "list", "--project", task.project_id]);
    assert.equal(listed.code, EXIT.ok, listed.err);
    assert.match(listed.out, new RegExp(`^library ${project.name}$`, "m"));
    assert.match(listed.out, /^artifacts   2$/m);
    assert.match(listed.out, /^  m3 +runs\/m3\.txt /m);
    assert.match(listed.out, /^  project +docs\/overview\.md /m);
    const onlyWide = await kairos(["library", "list", "--project", task.project_id, "--project-wide"]);
    assert.match(onlyWide.out, /\(project-wide only\)/);
    assert.match(onlyWide.out, /^artifacts   1$/m);
    const exported = await kairos(["library", "export", "--project", task.project_id, "--module", "m3", "--dest", join(support, "..", `m3-${Date.now()}`)]);
    assert.equal(exported.code, EXIT.ok, exported.err);
    assert.match(exported.out, /-m3-library-/);
    assert.equal((await kairos(["library", "list", "--project", "No such project"])).code, EXIT.usage);
  });
});
