// The M7 library through a real kairosd (docs/modules/m7-library.md section 11: M7-C1, C2, C5,
// C7): commit, dedup, supersede, the secret and source gates, links, verified reads, export and
// validate, receipts and replay, the hook role limited to its own task's project, and project and
// module scope (migration 0018): resources belong to a project, and a task's view draws from it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { defaultDevelopmentProcess, encodeDevelopmentProcess } from "@kairos/domain/development";
import { ksp } from "@kairos/ksp";
import { LIBRARY_QUERIES } from "@kairos/library";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { createLibraryService } from "../dist/library/service.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const opts = { timeout: 120_000 };
// Secret-shaped values are assembled at run time so this file holds no scannable literal.
const GH = "gh" + "p_" + "Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8";

async function withLibrary(t, body, { tasks = 2 } = {}) {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks });
  const tokens = new Map();
  const daemon = await startDaemon({
    runtimeTokens: { runtimeToken: (hash) => tokens.get(hash) ?? null },
    support,
    supportOverridden: true,
    version: "test",
    strictKsp: true,
    testNoContextWatch: true,
  });
  const clients = [];
  try {
    const token = client.readToken(support);
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        const ready = await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 });
        ready.client.close();
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
    }
    const connect = async (role, auth = token, strict = true) => {
      const c = await ksp.KspClient.connect(socketPath(support), { strict });
      clients.push(c);
      const reply = await c.hello({ token: auth, role, capabilities: [] });
      assert.equal(reply.ok, true, JSON.stringify(reply.error ?? null));
      return c;
    };
    const hook = async (taskIndex, kind = "report") => {
      const name = `report-token-${taskIndex}-${kind}`;
      const agent = seed.agents[taskIndex];
      tokens.set(sha(name), { kind, task_id: agent.task_id, agent_id: agent.agent_id, session_id: seed.sessions?.[taskIndex] ?? uuidv7(), runtime_epoch: 1 });
      return connect("hook", name);
    };
    await body({ support, seed, connect, hook });
  } finally {
    for (const c of clients) c.close();
    daemon.stop();
    await daemon.stopped;
  }
}

const blobFiles = (support) => (existsSync(join(support, "artifacts", "sha256")) ? readdirSync(join(support, "artifacts", "sha256"), { recursive: true }).filter((p) => /[0-9a-f]{64}$/.test(p)) : []);

test("commit stores the blob by hash, receipts it, replays it, and dedups and supersedes by name", opts, async (t) => {
  await withLibrary(t, async ({ support, seed, connect }) => {
    const c = await connect("cli");
    const taskId = seed.tasks[0].task_id;
    const commandId = uuidv7();
    const body = { command_id: commandId, task_id: taskId, kind: "evidence", relative_path: "runs/test-output.txt", text: "ok 1 - store\n" };
    const first = await c.request("library.commit", body);
    assert.equal(first.ok, true, JSON.stringify(first.error ?? null));
    const artifact = first.body.artifact;
    assert.equal(artifact.hash, sha(Buffer.from("ok 1 - store\n")));
    assert.equal(artifact.size, 13);
    assert.equal(artifact.media_type, "text/plain");
    assert.equal(artifact.retention_class, "task");
    assert.equal(artifact.redaction, "clean");
    assert.equal(artifact.producer_kind, "user");
    assert.equal(artifact.head, true);
    assert.equal(first.body.deduplicated, false);
    assert.equal(first.body.receipt.replayed, false);
    assert.equal(first.body.receipt.type, "library.commit");
    assert.equal(readFileSync(join(support, "artifacts", "sha256", artifact.hash.slice(0, 2), artifact.hash), "utf8"), "ok 1 - store\n");

    // M7-C5: the same command_id replays; a different body under it is refused.
    const replay = await c.request("library.commit", body);
    assert.equal(replay.body.receipt.replayed, true);
    assert.equal(replay.body.artifact.id, artifact.id);
    const reused = await c.request("library.commit", { ...body, text: "something else\n" });
    assert.equal(reused.error.code, "E_IDEMPOTENCY_CONFLICT");

    // M7-C2: equal bytes at the same name are the same row; at another name, another row and the same blob.
    const again = await c.request("library.commit", { ...body, command_id: uuidv7() });
    assert.equal(again.body.deduplicated, true);
    assert.equal(again.body.artifact.id, artifact.id);
    const copy = await c.request("library.commit", { ...body, command_id: uuidv7(), relative_path: "runs/copy.txt" });
    assert.equal(copy.body.deduplicated, false);
    assert.notEqual(copy.body.artifact.id, artifact.id);
    assert.equal(copy.body.artifact.hash, artifact.hash);
    assert.equal(blobFiles(support).length, 1);

    // A new version supersedes the head.
    const v2 = await c.request("library.commit", { ...body, command_id: uuidv7(), text: "ok 1 - store\nok 2 - dedup\n" });
    assert.equal(v2.body.artifact.supersedes, artifact.id);
    const heads = await c.request("library.list", { task_id: taskId });
    assert.deepEqual(heads.body.artifacts.map((a) => a.relative_path).sort(), ["runs/copy.txt", "runs/test-output.txt"]);
    assert.equal(heads.body.task.key, seed.tasks[0].key);
    const history = await c.request("library.list", { task_id: taskId, include_history: true });
    assert.equal(history.body.artifacts.length, 3);
    assert.equal(history.body.artifacts.find((a) => a.id === artifact.id).head, false);
    const other = await c.request("library.list", { task_id: seed.tasks[1].task_id });
    assert.deepEqual(other.body.artifacts, []);
  });
});

test("document, content_base64, path sources, retention defaults, and get in chunks with verification", opts, async (t) => {
  await withLibrary(t, async ({ support, seed, connect }) => {
    const c = await connect("desktop");
    const taskId = seed.tasks[0].task_id;
    const folder = join(support, "tasks", seed.tasks[0].key);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "architecture.md"), "# Architecture\n\nOne writer.\n");
    const doc = await c.request("library.document", { command_id: uuidv7(), task_id: taskId, relative_path: "docs/architecture.md", path: join(folder, "architecture.md"), doc_role: "architecture" });
    assert.equal(doc.ok, true, JSON.stringify(doc.error ?? null));
    assert.equal(doc.body.artifact.kind, "document");
    assert.equal(doc.body.artifact.doc_role, "architecture");
    assert.equal(doc.body.artifact.retention_class, "pinned");
    assert.equal(doc.body.artifact.media_type, "text/markdown");

    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), Buffer.alloc(200 * 1024, 7)]);
    writeFileSync(join(folder, "shot.png"), png);
    const big = await c.request("library.commit", { command_id: uuidv7(), task_id: taskId, kind: "evidence", relative_path: "shots/home.png", path: join(folder, "shot.png"), retention_class: "cache", label: "Home screen" });
    assert.equal(big.body.artifact.retention_class, "cache");
    assert.equal(big.body.artifact.media_type, "image/png");
    const small = await c.request("library.commit", { command_id: uuidv7(), task_id: taskId, kind: "prototype", relative_path: "mockups/a.html", content_base64: Buffer.from("<p>a</p>").toString("base64") });
    assert.equal(small.body.artifact.size, 8);

    // Chunked reads reassemble the file.
    const chunks = [];
    for (let offset = 0, more = true; more; ) {
      const part = await c.request("library.get", { artifact_id: big.body.artifact.id, content: true, offset });
      assert.equal(part.body.verification, "ok");
      const bytes = Buffer.from(part.body.content_base64, "base64");
      chunks.push(bytes);
      offset += bytes.byteLength;
      more = part.body.content_truncated;
    }
    assert.deepEqual(Buffer.concat(chunks), png);

    // A tampered blob reads as a mismatch and returns no content; a missing one as missing.
    const hash = small.body.artifact.hash;
    writeFileSync(join(support, "artifacts", "sha256", hash.slice(0, 2), hash), "<p>b</p>");
    const tampered = await c.request("library.get", { artifact_id: small.body.artifact.id, content: true });
    assert.equal(tampered.body.verification, "mismatch");
    assert.equal(tampered.body.content_base64, undefined);
    const verified = await c.request("library.list", { task_id: taskId, verify: true });
    assert.equal(verified.body.artifacts.find((a) => a.id === small.body.artifact.id).verification, "mismatch");
    assert.equal(verified.body.artifacts.find((a) => a.id === doc.body.artifact.id).verification, "ok");
    const unknown = await c.request("library.get", { artifact_id: uuidv7() });
    assert.equal(unknown.error.code, "E_NOT_FOUND");
  });
});

test("secrets and Kairos-internal or credential sources are refused before any blob is written", opts, async (t) => {
  await withLibrary(t, async ({ support, seed, connect }) => {
    const c = await connect("cli");
    const lax = await connect("cli", undefined, false);
    const taskId = seed.tasks[0].task_id;
    const commit = (extra, client = c) => client.request("library.commit", { command_id: uuidv7(), task_id: taskId, kind: "evidence", relative_path: "x.txt", ...extra });

    const secret = await commit({ text: `export GITHUB_TOKEN=${GH}\n` });
    assert.equal(secret.error.code, "E_SECRET_DETECTED");
    assert.ok(secret.error.details.findings.some((f) => f.rule === "github_token"));
    assert.ok(!JSON.stringify(secret.error).includes(GH), "a refusal never carries the secret");
    assert.equal(blobFiles(support).length, 0);

    const redacted = await commit({ text: `token ${GH}\nkeep\n`, redact: true });
    assert.equal(redacted.body.artifact.redaction, "redacted");
    const stored = readFileSync(join(support, "artifacts", "sha256", redacted.body.artifact.hash.slice(0, 2), redacted.body.artifact.hash), "utf8");
    assert.equal(stored, "token [REDACTED:github_token]\nkeep\n");

    const binary = await commit({ content_base64: Buffer.concat([Buffer.from([0, 1, 0]), Buffer.from(GH)]).toString("base64"), redact: true });
    assert.equal(binary.error.code, "E_SECRET_DETECTED");
    const label = await commit({ text: "fine", label: `see ${GH}` });
    assert.equal(label.error.code, "E_SECRET_DETECTED");

    const internal = await commit({ path: join(support, "run", "ksp.token") });
    assert.equal(internal.error.code, "E_SOURCE_REFUSED");
    assert.equal(internal.error.details.reason, "support_internal");
    const outside = join(support, "..", `outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, ".env"), "A=1\n");
    const env = await commit({ path: join(outside, ".env") });
    assert.equal(env.error.code, "E_SOURCE_REFUSED");
    assert.equal(env.error.details.reason, "credential_path");
    writeFileSync(join(outside, "real.txt"), "real\n");
    symlinkSync(join(outside, "real.txt"), join(outside, "link.txt"));
    assert.equal((await commit({ path: join(outside, "link.txt") })).error.code, "E_PATH_SYMLINK");
    assert.equal((await commit({ path: join(outside, "missing.txt") })).error.code, "E_NOT_FOUND");
    assert.equal((await commit({ text: "a", path: join(outside, "real.txt") })).error.code, "E_INVALID_ARGUMENT");
    assert.equal((await commit({ relative_path: "a/../b.txt", text: "a" })).error.code, "E_INVALID_ARGUMENT");
    // Over the inline cap: by characters at the schema, by UTF-8 bytes at kairosd.
    assert.equal((await commit({ text: "x".repeat(170 * 1024) }, lax)).error.code, "E_SCHEMA");
    assert.equal((await commit({ text: "\u00e9".repeat(100 * 1024) }, lax)).error.code, "E_INVALID_ARGUMENT");
    assert.equal((await commit({ task_id: uuidv7(), text: "a" })).error.code, "E_NOT_FOUND");
    assert.equal((await commit({ kind: "scrollback", text: "a" }, lax)).error.code, "E_SCHEMA");
    assert.equal(blobFiles(support).length, 1, "only the redacted commit wrote a blob");
  });
});

test("links keep recorded order, refuse credentials in URLs, and unlink keeps the row", opts, async (t) => {
  await withLibrary(t, async ({ seed, connect }) => {
    const c = await connect("cli");
    const taskId = seed.tasks[0].task_id;
    const link = (extra) => c.request("library.link", { command_id: uuidv7(), task_id: taskId, target_kind: "url", label: "x", ...extra });
    const pr = await link({ target: "https://github.com/org/repo/pull/7", label: "PR 7", link_type: "pull_request" });
    assert.equal(pr.body.link.position, 1);
    const doc = await link({ target: "/Users/me/design/spec.md", target_kind: "file", label: "Spec" });
    assert.equal(doc.body.link.position, 2);
    assert.equal(doc.body.link.link_type, "reference");
    assert.equal((await link({ target: `https://x.example/?token=abc&k=${GH}` })).error.code, "E_SECRET_DETECTED");
    assert.equal((await link({ target: "https://deploy:hunter2hunter2@example.com/" })).error.code, "E_SECRET_DETECTED");
    assert.equal((await link({ target: "javascript:alert(1)" })).error.code, "E_INVALID_ARGUMENT");
    assert.equal((await link({ target: "relative/path", target_kind: "file" })).error.code, "E_INVALID_ARGUMENT");
    const commandId = uuidv7();
    const removed = await c.request("library.unlink", { command_id: commandId, link_id: pr.body.link.id });
    assert.notEqual(removed.body.link.removed_at, null);
    assert.equal((await c.request("library.unlink", { command_id: commandId, link_id: pr.body.link.id })).body.receipt.replayed, true);
    const list = await c.request("library.list", { task_id: taskId });
    assert.deepEqual(list.body.links.map((l) => l.label), ["Spec"]);
    const all = await c.request("library.list", { task_id: taskId, include_removed_links: true });
    assert.deepEqual(all.body.links.map((l) => l.position), [1, 2]);
    assert.equal((await c.request("library.unlink", { command_id: uuidv7(), link_id: uuidv7() })).error.code, "E_NOT_FOUND");
  });
});

test("export writes a bundle that validates clean, replays by command_id, and validate flags tampering", opts, async (t) => {
  await withLibrary(t, async ({ support, seed, connect }) => {
    const c = await connect("cli");
    const task = seed.tasks[0];
    mkdirSync(join(support, "tasks", task.key, "evidence"), { recursive: true });
    writeFileSync(join(support, "tasks", task.key, "plan.md"), "# Plan\n");
    writeFileSync(join(support, "tasks", task.key, "evidence", "run.txt"), "pass\n");
    await c.request("library.commit", { command_id: uuidv7(), task_id: task.task_id, kind: "report", relative_path: "reports/daily.md", text: "# Daily\n" });
    await c.request("library.link", { command_id: uuidv7(), task_id: task.task_id, target_kind: "url", target: "https://example.com", label: "Site" });
    const dest = join(support, "..", `exports-${Date.now()}`);
    const commandId = uuidv7();
    const exported = await c.request("library.export", { command_id: commandId, task_id: task.task_id, destination: dest });
    assert.equal(exported.ok, true, JSON.stringify(exported.error ?? null));
    assert.equal(exported.body.validation.ok, true, JSON.stringify(exported.body.validation.errors));
    assert.match(exported.body.bundle.path, new RegExp(`${task.key}-library-`));
    const manifest = readFileSync(join(exported.body.bundle.path, "manifest.json"));
    assert.equal(exported.body.bundle.manifest_sha256, sha(manifest));
    const replay = await c.request("library.export", { command_id: commandId, task_id: task.task_id, destination: dest });
    assert.equal(replay.body.receipt.replayed, true);
    assert.equal(replay.body.bundle.path, exported.body.bundle.path);
    assert.equal(readdirSync(dest).length, 1, "a replay writes nothing");

    const clean = await c.request("library.validate", { path: exported.body.bundle.path });
    assert.equal(clean.body.ok, true);
    writeFileSync(join(exported.body.bundle.path, "task", "plan.md"), "# Plam\n");
    const dirty = await c.request("library.validate", { path: exported.body.bundle.path });
    assert.equal(dirty.body.ok, false);
    assert.equal(dirty.body.errors[0].code, "hash_mismatch");

    const byDefault = await c.request("library.export", { command_id: uuidv7(), task_id: task.task_id });
    assert.ok(byDefault.body.bundle.path.startsWith(join(support, "exports")));
  });
});

test("the hook role with a report token reaches only its own task, as the producing agent", opts, async (t) => {
  await withLibrary(t, async ({ seed, hook }) => {
    const h = await hook(0);
    const own = await h.request("library.commit", { command_id: uuidv7(), kind: "prototype", relative_path: "mockups/login.html", text: "<p>login</p>" });
    assert.equal(own.ok, true, JSON.stringify(own.error ?? null));
    assert.equal(own.body.artifact.origin_task_id, seed.tasks[0].task_id);
    assert.equal(own.body.artifact.project_id, seed.tasks[0].project_id);
    assert.equal(own.body.artifact.module_id, null);
    assert.equal(own.body.artifact.producer_kind, "agent");
    assert.equal(own.body.artifact.producer_id, seed.agents[0].agent_id);
    const listed = await h.request("library.list", {});
    assert.equal(listed.body.artifacts.length, 1);
    const elsewhere = await h.request("library.commit", { command_id: uuidv7(), task_id: seed.tasks[1].task_id, kind: "evidence", relative_path: "a.txt", text: "a" });
    assert.equal(elsewhere.error.code, "E_ROLE_FORBIDDEN");
    assert.equal((await h.request("library.list", { task_id: seed.tasks[1].task_id })).error.code, "E_ROLE_FORBIDDEN");
    // Its own project's library is open to it; another project's is not, for reads or writes.
    const project = await h.request("library.list", { project_id: seed.tasks[0].project_id });
    assert.equal(project.ok, true, JSON.stringify(project.error ?? null));
    assert.equal(project.body.task, null);
    assert.equal(project.body.artifacts.length, 1);
    assert.equal((await h.request("library.list", { project_id: seed.tasks[1].project_id })).error.code, "E_ROLE_FORBIDDEN");
    assert.equal((await h.request("library.commit", { command_id: uuidv7(), project_id: seed.tasks[1].project_id, kind: "evidence", relative_path: "a.txt", text: "a" })).error.code, "E_ROLE_FORBIDDEN");
    // Rows without a report-token grant are refused on a hook connection.
    assert.equal((await h.request("library.export", { command_id: uuidv7() })).error.code, "E_ROLE_FORBIDDEN");
    const hookKind = await hook(0, "hook");
    assert.equal((await hookKind.request("library.list", {})).error.code, "E_RUNTIME_TOKEN");
  });
});

/** A development process for `projectId`: modules m7 (with a design file) and m19, and task links. */
function writeDevelopment(support, projectId, links) {
  const process = defaultDevelopmentProcess();
  process.modules = [
    { id: "m7", name: "Agent resource library", file: "modules/m7-library.md", criteriaAccepted: false, implemented: false, qaAccepted: false },
    { id: "m19", name: "Rapid UI prototype editor", file: "modules/m19-canvas.md", criteriaAccepted: false, implemented: false, qaAccepted: false },
  ];
  for (const [key, moduleID] of Object.entries(links)) process.links[key] = { phase: "implementation", step: null, moduleID, source: "human", updatedAt: new Date().toISOString() };
  const dir = join(support, "projects", projectId);
  mkdirSync(join(dir, "modules"), { recursive: true });
  writeFileSync(join(dir, "development.json"), encodeDevelopmentProcess(process));
  writeFileSync(join(dir, "modules", "m7-library.md"), "# M7: Agent resource library\n");
}

test("resources belong to the project; a task's view draws project-wide, its module's, its design file, and its own commits", opts, async (t) => {
  await withLibrary(t, async ({ support, seed, connect }) => {
    // seedIdentityStore spreads tasks over three projects: tasks 0 and 3 share project 0.
    const [a, , , b] = seed.tasks;
    assert.equal(a.project_id, b.project_id);
    const P = a.project_id;
    writeDevelopment(support, P, { [a.key]: "m7", [b.key]: "m19" });
    const c = await connect("cli");
    const commit = async (body) => {
      const reply = await c.request("library.commit", { command_id: uuidv7(), kind: "evidence", ...body });
      assert.equal(reply.ok, true, JSON.stringify(reply.error ?? null));
      return reply.body.artifact;
    };

    const arch = (await c.request("library.document", { command_id: uuidv7(), project_id: P, relative_path: "docs/architecture.md", text: "# Architecture\n", doc_role: "architecture" })).body.artifact;
    assert.deepEqual([arch.project_id, arch.module_id, arch.origin_task_id], [P, null, null]);
    const run = await commit({ task_id: a.task_id, relative_path: "runs/a.txt", text: "ok\n" });
    assert.deepEqual([run.project_id, run.module_id, run.origin_task_id], [P, "m7", a.task_id], "a task's commit goes to its linked module by default");
    const mock = await commit({ task_id: b.task_id, kind: "prototype", relative_path: "mockups/home.html", text: "<p>home</p>" });
    assert.equal(mock.module_id, "m19");
    const shared = await commit({ task_id: b.task_id, module_id: null, relative_path: "notes/shared.md", text: "# Shared\n" });
    assert.deepEqual([shared.module_id, shared.origin_task_id], [null, b.task_id], "module_id null forces project-wide");
    const upper = await commit({ project_id: P, module_id: "M7", relative_path: "refs/api.md", text: "# API\n" });
    assert.equal(upper.module_id, "m7");
    // The same name in another scope is its own resource, not a new version.
    const sameName = await commit({ project_id: P, relative_path: "runs/a.txt", text: "project-wide\n" });
    assert.equal(sameName.supersedes, null);
    assert.equal(sameName.module_id, null);

    assert.equal((await c.request("library.commit", { command_id: uuidv7(), project_id: P, module_id: "m99", kind: "other", relative_path: "x", text: "x" })).error.code, "E_NOT_FOUND");
    assert.equal((await c.request("library.commit", { command_id: uuidv7(), task_id: a.task_id, project_id: seed.tasks[1].project_id, kind: "other", relative_path: "x", text: "x" })).error.code, "E_INVALID_ARGUMENT");
    assert.equal((await c.request("library.commit", { command_id: uuidv7(), kind: "other", relative_path: "x", text: "x" })).error.code, "E_INVALID_ARGUMENT");
    assert.equal((await c.request("library.link", { command_id: uuidv7(), task_id: b.task_id, target_kind: "url", target: "https://example.com/figma", label: "Figma" })).body.link.module_id, "m19");
    const prLink = await c.request("library.link", { command_id: uuidv7(), project_id: P, target_kind: "url", target: "https://example.com/repo", label: "Repo" });
    assert.equal(prLink.body.link.module_id, null);

    const names = (reply) => reply.body.artifacts.map((x) => `${x.module_id ?? "-"}:${x.relative_path}`).sort();
    const view = await c.request("library.list", { task_id: a.task_id });
    assert.equal(view.ok, true, JSON.stringify(view.error ?? null));
    assert.deepEqual(view.body.project, { project_id: P, name: view.body.project.name });
    assert.equal(view.body.task.key, a.key);
    assert.deepEqual(view.body.modules, ["m7"]);
    assert.equal(view.body.design_docs.length, 1);
    assert.equal(view.body.design_docs[0].module_id, "m7");
    assert.ok(view.body.design_docs[0].path.endsWith(join("projects", P, "modules", "m7-library.md")));
    assert.deepEqual([view.body.design_docs[0].location, view.body.design_docs[0].relative_path], ["project", "modules/m7-library.md"], "the seed's repository has no docs/modules, so the project folder's copy is used");
    assert.deepEqual(names(view), ["-:docs/architecture.md", "-:notes/shared.md", "-:runs/a.txt", "m7:refs/api.md", "m7:runs/a.txt"]);
    assert.deepEqual(view.body.links.map((l) => l.label), ["Repo"]);
    // Task b's view: its module m19, the project-wide resources, and nothing of m7.
    assert.deepEqual(names(await c.request("library.list", { task_id: b.task_id })), ["-:docs/architecture.md", "-:notes/shared.md", "-:runs/a.txt", "m19:mockups/home.html"]);

    const whole = await c.request("library.list", { project_id: P });
    assert.equal(whole.body.task, null);
    assert.equal(whole.body.artifacts.length, 6);
    assert.deepEqual(whole.body.design_docs.map((d) => d.module_id), ["m7"], "m19 has no design file on disk");
    assert.deepEqual(names(await c.request("library.list", { project_id: P, module_id: null })), ["-:docs/architecture.md", "-:notes/shared.md", "-:runs/a.txt"]);
    const m19 = await c.request("library.list", { project_id: P, module_id: "m19" });
    assert.deepEqual(names(m19), ["m19:mockups/home.html"]);
    assert.equal(m19.body.module_id, "m19");
    assert.deepEqual(m19.body.links.map((l) => l.label), ["Figma"]);

    // A task's bundle carries its module's design file; a module bundle carries that module alone.
    const dest = join(support, "..", `scope-exports-${Date.now()}`);
    const taskBundle = await c.request("library.export", { command_id: uuidv7(), task_id: a.task_id, destination: dest });
    assert.equal(taskBundle.body.validation.ok, true, JSON.stringify(taskBundle.body.validation.errors));
    assert.equal(taskBundle.body.validation.scope, "task");
    const manifest = JSON.parse(readFileSync(join(taskBundle.body.bundle.path, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.modules, ["m7"]);
    assert.ok(manifest.files.some((f) => f.path === "design/m7/m7-library.md" && f.role === "design_doc"));
    const moduleBundle = await c.request("library.export", { command_id: uuidv7(), project_id: P, module_id: "m19", destination: dest });
    assert.equal(moduleBundle.body.validation.ok, true, JSON.stringify(moduleBundle.body.validation.errors));
    assert.match(moduleBundle.body.bundle.path, /-m19-library-/);
    const moduleManifest = JSON.parse(readFileSync(join(moduleBundle.body.bundle.path, "manifest.json"), "utf8"));
    assert.deepEqual(moduleManifest.files.filter((f) => f.role === "artifact").map((f) => f.path.split("/").pop()), ["home.html"]);
    assert.ok(!moduleManifest.files.some((f) => f.role === "task_file" || f.role === "design_doc"));
    const projectBundle = await c.request("library.export", { command_id: uuidv7(), project_id: P, destination: dest });
    assert.equal(projectBundle.body.validation.ok, true, JSON.stringify(projectBundle.body.validation.errors));
    assert.equal(projectBundle.body.validation.task_id, null);
  }, { tasks: 4 });
});

test("KWB-08: a module's design file is found in its repository, and its path below it has \"/\" on every system", async (t) => {
  const support = join(tempSupport(t), "support"); // The service alone, without kairosd: only its paths matter here.
  const repository = join(support, "..", "repository");
  const P = uuidv7();
  writeDevelopment(support, P, {});
  mkdirSync(join(repository, "docs", "modules"), { recursive: true });
  writeFileSync(join(repository, "docs", "modules", "m19-canvas.md"), "# M19: Canvas\n");
  const process = JSON.parse(readFileSync(join(support, "projects", P, "development.json"), "utf8"));
  const list = async (repository_path) => {
    const storage = { query: async (name) => (name === LIBRARY_QUERIES.project ? { project_id: P, name: "P", repository_path } : []) };
    const service = createLibraryService({
      support, storage, codes: {}, appVersion: "test", newId: uuidv7,
      development: { projectDir: (id) => join(support, "projects", id), load: async () => process },
    });
    return (await service.list({ project_id: P }, { role: "desktop", binding: null })).design_docs.map((d) => [d.module_id, d.location, d.relative_path]);
  };
  const expected = [["m7", "project", "modules/m7-library.md"], ["m19", "repository", "docs/modules/m19-canvas.md"]];
  assert.deepEqual(await list(repository), expected);
  // Git writes "/" on Windows too, and a folder may end with one.
  assert.deepEqual(await list(`${repository.replaceAll("\\", "/")}/`), expected);
});
