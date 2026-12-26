// The Codex launch path (outline 1.7; KAI-036's handoff, launch side): the hook client install
// (M3), the codex binding's probe and M11 inputs, a Codex launch through P1, and M2 hook health.
// A test's <support> is under the macOS temp root, so M3 always keeps hooks off here; the enabled
// path lives in packages/providers' codex tests and the supervised live runs.
import { providerBinary } from "../dist/launch/resolve-binary.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CODEX_HOOK_CLIENT_SHA256, CODEX_HOOK_CLIENT_SOURCE, inspectHookClient, statusPolicyFor } from "@kairos/providers";
import { taskSlug, worktreePath } from "@kairos/git";
import { uuidv7 } from "@kairos/storage";
import { ContextFiles, MemoryFileIndex } from "@kairos/context";
import { fileURLToPath } from "node:url";
import { codexBinding, installHookClient } from "../dist/launch/codex.js";
import { HookHealthTracker, LaunchRuntime } from "../dist/launch/runtime.js";
import { createLaunchContextSource } from "../dist/launch/context.js";
import { createBody, fakeHost, makePipeline, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { directCommand } from "../dist/windows-command.js";
import { fakeCli, fakeProgram } from "./fake-program.mjs";

const EXCLUDE_TMP = ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"];
const E1_STDERR = fileURLToPath(new URL("../../../packages/providers/test/fixtures/codex-e1-dotted-state.stderr", import.meta.url));

let store;
const cleanups = [];
before(async () => {
  store = await openLaunchStore();
});
after(async () => {
  await store.close();
  for (const c of cleanups) c();
});

/** A fake codex binary: `--version` answers 0.165.0 (the shipped manifest's range); anything else idles. */
const fakeCodex = (dir) => fakeCli(join(dir, "codex"), "codex-cli 0.165.0");

function codexOptions(f, bin, extra = {}) {
  const home = join(f.dir, "codex-home");
  mkdirSync(home, { recursive: true });
  return { binary: bin, codex_home: home, argv: EXCLUDE_TMP, ...extra };
}

async function fixture() {
  const s = scratch("kairos-launch-codex-");
  cleanups.push(s.cleanup);
  const repo = makeRepo(s.dir);
  const seeded = await seedRepo(store, repo);
  const [task] = await store.all("SELECT key FROM tasks WHERE id = ?", seeded.task_id);
  return { repo, seeded, key: task.key, dir: s.dir };
}

const binding = (supportDir) => codexBinding({ supportDir, socketPath: join(supportDir, "run", "ksp.sock"), env: process.env });

test("M3: installHookClient writes the packaged client byte for byte, owner-only, versioned by its hash", async () => {
  const s = scratch("kairos-hook-install-");
  cleanups.push(s.cleanup);
  const script = installHookClient(s.dir);
  assert.equal(script, join(s.dir, "hooks", "codex", CODEX_HOOK_CLIENT_SHA256.slice(0, 16), "codex-hook-client.mjs"));
  assert.deepEqual(readFileSync(script), readFileSync(CODEX_HOOK_CLIENT_SOURCE));
  // Windows has no modes: there the folder is in the user's profile, which other accounts cannot change.
  if (!IS_WINDOWS) assert.equal(statSync(script).mode & 0o777, 0o600);
  if (!IS_WINDOWS) for (const dir of ["hooks", "hooks/codex", `hooks/codex/${CODEX_HOOK_CLIENT_SHA256.slice(0, 16)}`]) {
    assert.equal(statSync(join(s.dir, dir)).mode & 0o777, 0o700, dir);
  }
  assert.equal(installHookClient(s.dir), script, "a second install is the same versioned path");
  const facts = inspectHookClient({ node: realpathSync(process.execPath), script, socket: join(s.dir, "run", "ksp.sock") });
  assert.equal(facts.script.sha256, CODEX_HOOK_CLIENT_SHA256);
});

test("a Codex launch probes, passes M11's inputs, and spawns once; hooks off with the reason recorded (M3, M11, M13)", async () => {
  const f = await fixture();
  const bin = fakeCodex(f.dir);
  const host = fakeHost();
  const { pipeline } = makePipeline(store, { host, providers: { codex: binding(store.dir) } });
  const options = codexOptions(f, bin);
  const res = await pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: options }));

  assert.equal(host.spawns.length, 1);
  const spawn = host.spawns[0];
  assert.equal(spawn.argv[0], bin);
  assert.ok(spawn.argv.includes("-C") && spawn.argv.includes(spawn.cwd), "the worktree flag");
  assert.ok(EXCLUDE_TMP.every((flag) => spawn.argv.includes(flag)), "both temp-root exclusions");
  assert.equal(spawn.env.CODEX_HOME, realpathSync(options.codex_home), "this launch's CODEX_HOME, not the daemon's");
  assert.match(spawn.env.KAIROS_REPORT_TOKEN, /^[0-9a-f]{64}$/);
  assert.ok(!("KAIROS_HOOK_TOKEN" in spawn.env), "hooks off: no hook token leaves the process");

  const [row] = await store.all("SELECT state FROM sessions WHERE id = ?", res.session_id);
  assert.equal(row.state, "running");
  const [op] = await store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.spawn' AND resource_id = ?", res.session_id);
  const stored = JSON.parse(op.recovery_payload).launch;
  assert.equal(stored.runtime.provider, "codex");
  assert.equal(stored.runtime.version, "0.165.0", "M13: the probe's version on the session record");
  assert.equal(stored.runtime.hooks, "off", "a test support dir is under the temp root, so M3 keeps hooks off");
  assert.ok(stored.runtime.hook_problems.some((p) => p.includes("temp root")), JSON.stringify(stored.runtime.hook_problems));
  assert.ok(!JSON.stringify(stored).includes(spawn.env.KAIROS_REPORT_TOKEN), "no plaintext token in the stored launch");
});

test("M11: a CODEX_HOME inside the agent's worktree refuses the launch, which fails visibly", async () => {
  const f = await fixture();
  const bin = fakeCodex(f.dir);
  const host = fakeHost();
  const agentId = uuidv7();
  let first = true;
  const { pipeline } = makePipeline(store, { host, providers: { codex: binding(store.dir) }, newId: () => (first ? ((first = false), agentId) : uuidv7()) });
  const worktree = worktreePath(f.repo.primary, taskSlug(f.key, f.seeded.task_id), agentId);
  let failure;
  await pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: codexOptions(f, bin, { codex_home: worktree }) })).catch((e) => (failure = e.error));
  assert.equal(failure.code, "E_SPAWN_FAILED", "an adapter refusal is a receipted launch failure");
  assert.equal(failure.details.cause, "E_LAUNCH_UNSUPPORTED");
  assert.equal(host.spawns.length, 0);
  const [row] = await store.all("SELECT state, remediation FROM sessions WHERE id = ?", failure.details.session_id);
  assert.equal(row.state, "failed");
  assert.ok(row.remediation.length > 0);
});

test("nonempty context sanity: the launched provider consumes selected facts from its resolved config", async () => {
  const f = await fixture();
  // A real child process implements the pinned provider's config ingestion contract, without a model or network.
  const bin = fakeProgram(join(f.dir, "context-codex"), `import { readFileSync } from 'node:fs';\nif (process.argv.includes('--version')) { console.log('codex-cli 0.165.0'); process.exit(0); }\nconst value = process.argv.find(arg => arg.startsWith('developer_instructions='));\nconst consumed = JSON.parse(value.slice('developer_instructions='.length));\nif (readFileSync(process.env.KAIROS_CONTEXT_FILE, 'utf8') !== consumed) process.exit(71);\nprocess.stdout.write(consumed);`);
  const files = new ContextFiles({ support: store.dir, index: new MemoryFileIndex() });
  await files.ensure({ projects: [{ projectId: f.seeded.project_id }], tasks: [{ taskId: f.key, projectId: f.seeded.project_id }] });
  writeFileSync(join(store.dir, "user/data.md"), '- User scoped fact.\n');
  writeFileSync(join(store.dir, "projects", f.seeded.project_id, "data.md"), '- Project scoped fact.\n');
  writeFileSync(join(store.dir, "tasks", f.key, "data.md"), 'Authored notes stay on disk.\n- Deliver selected "facts" 🐈 to the provider.\n');
  const source = createLaunchContextSource(files);
  const text = (await source({ task_id: f.seeded.task_id, task_key: f.key, project_id: f.seeded.project_id, agent_id: "unused" })).text;
  assert.ok(text.includes('Deliver selected "facts" 🐈'));
  assert.ok(!text.includes("Authored notes"));
  let consumed;
  let registered = false;
  const lifecycle = {
    launch(_key, entry) {
      registered = true;
      assert.equal(statusPolicyFor(entry).sources.hook.enabled, false, "temp-root launch has hooks off despite the verified provider version");
    },
    launchOutput: () => null,
    end() {},
  };
  const host = fakeHost({ answer: (spawn) => {
    assert.equal(registered, true, "sink registration precedes the child process");
    const [program, ...args] = directCommand(spawn.argv); // As the terminal host starts it on Windows.
    consumed = execFileSync(program, args, { cwd: spawn.cwd, env: spawn.env, encoding: "utf8" });
    return { ok: true, body: { state: "running" } };
  } });
  const { pipeline } = makePipeline(store, { host, lifecycle, providers: { codex: binding(store.dir) }, context: source });
  const result = await pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: codexOptions(f, bin) }));
  assert.equal(consumed, text, "child consumed the exact nonempty selected block");
  assert.equal(host.spawns.length, 1);
  assert.ok(!host.spawns[0].env.KAIROS_HOOK_TOKEN);
  const [op] = await store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.spawn' AND resource_id = ?", result.session_id);
  assert.ok(JSON.parse(op.recovery_payload).launch.files.includes("kairos-context.md"));
});

test("sink owns launch health; adoption restores recorded version and unavailable warning without probing", async () => {
  const f = await fixture();
  const bin = fakeCodex(f.dir);
  const host = fakeHost();
  const calls = [];
  let health = null;
  const lifecycle = {
    launch(key, entry, restored) { calls.push({ key, entry, restored }); health = restored ?? { health: "pending", reason: null }; },
    launchOutput() { health = { health: "unavailable", reason: "fixture warning" }; return health; },
    health: () => health,
    end(key) { calls.push({ ended: key }); health = null; },
  };
  const options = { storage: store.storage, installId: "install-test", runtimesDir: join(store.dir, "runtimes"), supportDir: store.dir, socketPath: join(store.dir, "run", "ksp.sock"), host: async () => host.port, publish() {}, trace() {}, newId: uuidv7, providers: { codex: binding(store.dir) }, lifecycle };
  const runtime = new LaunchRuntime(options);
  const result = await runtime.pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: codexOptions(f, bin) }));
  const domainRow = await store.query("session.get", { session_id: result.session_id, host_live: true });
  assert.equal(domainRow.epoch, result.runtime_epoch, "launch module preserves the domain query shape used by the sink");
  assert.equal(domainRow.ksp_state, "running");
  assert.equal(calls[0].entry.version_range, ">=0.165.0 <0.166.0");
  assert.equal(statusPolicyFor(calls[0].entry).sources.hook.enabled, false);
  assert.equal(runtime.hooks.get(result), null, "no separate tracker when the sink is injected");
  runtime.launchOutput(result, Buffer.from("fixture warning"));
  await runtime.settled();
  const adopted = new LaunchRuntime({ ...options, providers: { codex: { prepare() { assert.fail("adoption never probes"); } } } });
  const rows = await adopted.load();
  const restored = calls.findLast((call) => call.key?.session_id === result.session_id);
  assert.equal(restored.restored.health, "unavailable");
  assert.equal(restored.entry.version_range, ">=0.165.0 <0.166.0");
  assert.equal(statusPolicyFor(restored.entry).sources.hook.enabled, false);
  assert.equal(host.spawns.length, 1, "adoption never spawns");
  const row = rows.find((r) => r.session_id === result.session_id);
  adopted.observe([{ ...row, state: "exited", exit: { code: 0 } }]);
  await adopted.settled();
  assert.equal(calls.at(-1).ended.session_id, result.session_id);
});

test("KAI-240: a Codex that was never started gets its own folder, so it can ask the user to sign in", async (t) => {
  const s = scratch("kairos-codex-first-");
  t.after(s.cleanup);
  const home = join(s.dir, "home");
  mkdirSync(home);
  // As codex-cli 0.177.4 does: it stops when CODEX_HOME names a missing folder.
  const binary = fakeProgram(join(s.dir, "codex"), `if (!require("node:fs").existsSync(process.env.CODEX_HOME)) { console.error("CODEX_HOME points to a path that does not exist"); process.exit(1); }\nconsole.log("codex-cli 0.165.0");`);
  const codex = codexBinding({ supportDir: store.dir, socketPath: join(store.dir, "run", "ksp.sock"), env: { HOME: home, PATH: "/usr/bin:/bin" } });
  const prepare = (options) => codex.prepare({ session_id: uuidv7(), runtime_epoch: 1, cwd: s.dir, options: { binary, ...options } });
  const prepared = await prepare({});
  assert.equal(prepared.version, "0.165.0");
  assert.equal(prepared.env.CODEX_HOME.literal, realpathSync(join(home, ".codex")));
  if (!IS_WINDOWS) assert.equal(statSync(join(home, ".codex")).mode & 0o777, 0o700);
  await assert.rejects(prepare({ codex_home: join(s.dir, "typo") }), /ENOENT/, "a folder the user named is never made up");
  assert.equal(existsSync(join(s.dir, "typo")), false);
});

test("KAI-099: a Codex launch without provider_options.binary and no installed codex is E_INVALID_ARGUMENT with remediation", async () => {
  const f = await fixture();
  const host = fakeHost();
  const absent = codexBinding({ supportDir: store.dir, socketPath: join(store.dir, "run", "ksp.sock"), env: process.env, resolveBinary: (given) => providerBinary("codex", given, { HOME: "/nonexistent", PATH: "" }, () => null, []) });
  const { pipeline } = makePipeline(store, { host, providers: { codex: absent } });
  let failure;
  await pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: {} })).catch((e) => (failure = e.error));
  assert.equal(failure.code, "E_SPAWN_FAILED");
  assert.equal(failure.details.cause, "E_INVALID_ARGUMENT");
  assert.match(failure.details.remediation, /launch options/);
  assert.equal(host.spawns.length, 0);
});

test("M2: hook health is pending, the dotted-state warning makes it unavailable, and it ends with the generation", () => {
  const traces = [];
  const tracker = new HookHealthTracker((event, fields) => traces.push({ event, ...fields }));
  const key = { session_id: "01a1f5b2-c013-768e-b0ba-f7a46c27e643", runtime_epoch: 1 };
  assert.equal(tracker.get(key), null, "no hooks, no health");
  tracker.observe(key, Buffer.from("anything")); // unknown runtime: ignored
  tracker.begin(key);
  assert.deepEqual(tracker.get(key), { health: "pending", reason: null });
  tracker.observe(key, Buffer.from("codex-cli 0.165.0 starting\n"));
  assert.equal(tracker.get(key).health, "pending", "benign output changes nothing");
  tracker.observe(key, readFileSync(E1_STDERR));
  const down = tracker.get(key);
  assert.equal(down.health, "unavailable");
  assert.match(down.reason, /hooks/);
  assert.deepEqual(traces.map((t) => [t.event, t.health]), [["launch.hook_health", "unavailable"]]);
  tracker.observe(key, readFileSync(E1_STDERR));
  assert.equal(traces.length, 1, "unavailable is terminal; no second transition");
  tracker.end(key);
  assert.equal(tracker.get(key), null);
});

/** A fake codex that answers `--version` with the given version and records nothing else. */
const codexAt = (dir, version) => fakeCli(join(dir, `codex-${version}`), `codex-cli ${version}`);

test("KAI-156 lane H: an unreviewed Codex still launches and answers which options will not apply", async () => {
  const f = await fixture();
  const host = fakeHost();
  const { pipeline } = makePipeline(store, { host, providers: { codex: binding(store.dir) } });
  const options = codexOptions(f, codexAt(f.dir, "0.178.0"), { permissions: "bypass", idle_exit_minutes: 1 });
  const body = createBody(f.seeded, { provider: "codex", provider_options: options });
  const res = await pipeline.create(body);
  assert.equal(host.spawns.length, 1, "the launch is not refused");
  assert.ok(!host.spawns[0].argv.includes("-a"), "generic behavior: no permission flags");
  assert.equal(res.warnings.length, 2);
  assert.match(res.warnings[0], /^--permissions bypass will not apply: Kairos has not reviewed Codex 0\.178\.0/);
  assert.match(res.warnings[1], /^--exit-when-idle 1 will not apply/);
  const [op] = await store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.spawn' AND resource_id = ?", res.session_id);
  const { notices } = JSON.parse(op.recovery_payload).launch;
  for (const warning of res.warnings) assert.ok(notices.includes(warning), warning);
  assert.deepEqual(await pipeline.optionWarnings("codex", options), res.warnings, "schedule.add asks the same rule");
  assert.deepEqual(await pipeline.optionWarnings("codex", codexOptions(f, options.binary)), [], "nothing asked, nothing warned");
  assert.deepEqual(await pipeline.optionWarnings("nope", options), []);

  const plain = await pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: codexOptions(f, options.binary) }));
  assert.equal("warnings" in plain, false, "no field when there is nothing to say");
});

test("KAI-156 lane H: reviewed Codex 0.165 and 0.177 get the permission flags and no permission warning", async () => {
  const f = await fixture();
  for (const version of ["0.165.0", "0.177.4"]) {
    const host = fakeHost();
    const { pipeline } = makePipeline(store, { host, providers: { codex: binding(store.dir) }, permissionDefault: () => "auto" });
    const bin = codexAt(f.dir, version);
    const bypass = await pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: codexOptions(f, bin, { permissions: "bypass" }) }));
    const settings = await pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: codexOptions(f, bin) }));
    const pick = ({ argv }) => [argv[argv.indexOf("-s") + 1], argv[argv.indexOf("-a") + 1]];
    assert.deepEqual(host.spawns.map(pick), [["danger-full-access", "never"], ["workspace-write", "never"]], version);
    assert.equal("warnings" in bypass || "warnings" in settings, false, version);
    // The test support dir is under the temp root, so M3 keeps this launch's hooks off: an idle exit cannot work, and says so.
    const idle = await pipeline.create(createBody(f.seeded, { provider: "codex", provider_options: codexOptions(f, bin, { idle_exit_minutes: 0 }) }));
    assert.match(idle.warnings.join("\n"), /^--exit-when-done will not apply: Kairos's hooks are off for this Codex launch/, version);
  }
});
