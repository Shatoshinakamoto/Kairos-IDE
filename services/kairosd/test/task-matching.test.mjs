// KAI-152: task matching before placement creates a task, over real storage workers and a real
// temp Git repository, with a scripted model. Covers Off, a join, a refusal under the rule, a model
// failure, an edited strategy file, the seeded files, and the ledger (which never holds the prompt).
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { defaultStrategyFile, legacyStrategyFile, MATCH_STRATEGIES, strategyById } from "@kairos/domain/task-matching";
import { createPlacementService } from "../dist/placement/index.js";
import { COOLDOWN_MS, ProviderCooldowns } from "../dist/core-agents/fallback.js";
import { createTaskMatcher, MATCH_LEDGER } from "../dist/placement/matcher.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";
import { MACHINE, openIdentityStore } from "./identity-helpers.mjs";
import { GIT_PATH, makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

let store;
let tmp;
let support;
let service;
let repo;
let project;
const calls = [];
let cooldownClock = 0;
let reply = () => ({ matches: [] });

const setStrategy = (strategy, more = {}) => writeFileSync(join(support, "settings.json"), JSON.stringify({ "placement.strategy": strategy, ...more }), { mode: 0o600 });
const resolve = async (prompt, extra = {}) => (await service.resolve({ command_id: uuidv7(Date.now()), cwd: repo, prompt, task: null, provider_session_id: null, create: true, ...extra }, "cli")).record;
const taskCount = async () => (await store.all("SELECT count(*) AS n FROM tasks"))[0].n;
const ledger = () => readFileSync(join(support, MATCH_LEDGER), "utf8").trim().split("\n").map((line) => JSON.parse(line));

before(async () => {
  tmp = scratch("kairos-matching-");
  support = join(tmp.dir, "support");
  mkdirSync(support, { mode: 0o700 });
  store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  const matcher = createTaskMatcher({ support, env: process.env, cooldowns: new ProviderCooldowns(() => cooldownClock), call: async (request) => { calls.push(request); return reply(request, calls.length); } });
  await matcher.seed();
  service = createPlacementService(store.storage, { support, gitPath: GIT_PATH, env: process.env, matcher });
  repo = makeRepo(tmp.dir, "shop").primary;
  project = (await store.run("project.create", { name: "Shop" })).project_id;
  const real = realpathSync(repo);
  await store.run("project.add_repository", { project_id: project, repository: { machine_id: MACHINE, common_dir: join(real, ".git"), primary_path: real } });
});

after(async () => {
  await store?.close();
  tmp?.cleanup();
});

test("kairosd writes each strategy's default file, owner-only, and keeps an edited one", async () => {
  for (const strategy of MATCH_STRATEGIES) {
    const file = join(support, "user", "task-matching", `${strategy.id}.md`);
    if (strategy.id === "off") { assert.equal(existsSync(file), false); continue; }
    assert.equal(readFileSync(file, "utf8"), defaultStrategyFile(strategy));
    if (!IS_WINDOWS) assert.equal(lstatSync(file).mode & 0o777, 0o600); // Windows has no file modes: the folder in the user's profile keeps other accounts out.
  }
  const file = join(support, "user", "task-matching", "strict.md");
  writeFileSync(file, "edited");
  await createTaskMatcher({ support, env: process.env }).seed();
  assert.equal(readFileSync(file, "utf8"), "edited", "a second seed never overwrites");
  writeFileSync(file, legacyStrategyFile(strategyById("strict")));
  await createTaskMatcher({ support, env: process.env }).seed();
  assert.equal(readFileSync(file, "utf8"), defaultStrategyFile(strategyById("strict")), "an unedited older default is brought up to date");
});

test("Off: no model call, and the prompt creates a task as before", async () => {
  setStrategy("off");
  const first = await resolve("Build the checkout page with a cart summary");
  assert.equal(`${first.status}/${first.reason}`, "placed/created-task");
  assert.equal(first.task_key, "SHO-001");
  const second = await resolve("Add coupon codes to the checkout page");
  assert.equal(second.reason, "created-task");
  assert.equal(calls.length, 0);
  assert.equal(existsSync(join(support, MATCH_LEDGER)), false);
});

test("Group by feature: two of three answers naming a task as feature join it, with no new task", async () => {
  setStrategy("feature");
  calls.length = 0;
  reply = (_request, n) => ({ matches: n === 2 ? [] : [{ task_id: "sho-001", relation: "feature", confidence: 0.7 }, { task_id: "SHO-999", relation: "same", confidence: 1 }] });
  const count = await taskCount();
  const r = await resolve("Checkout page: show shipping estimates");
  assert.equal(`${r.status}/${r.reason}`, "placed/matched-task");
  assert.equal(r.task_key, "SHO-001");
  assert.equal(r.task_created, false);
  assert.equal(await taskCount(), count);
  assert.equal(calls.length, 3);
  const message = calls[0].message;
  assert.ok(message.startsWith(strategyById("feature").instructions));
  assert.match(message, /Open tasks \(ID \| status \| title — summary\):\nSHO-00[12] \| backlog \|/);
  assert.match(message, /Objective:\n<<<\nCheckout page: show shipping estimates\n>>>$/);
  assert.deepEqual(calls[0].schema.required, ["matches"]);
  const entry = ledger().at(-1);
  assert.equal(entry.strategy, "feature");
  assert.equal(entry.chosen, "SHO-001");
  assert.deepEqual(entry.tallies[0], { key: "SHO-001", votes: 2, same: 0, confidence: 0.7 });
  assert.equal(entry.answers[0].votes.length, 1, "an unlisted task is dropped");
  assert.doesNotMatch(readFileSync(join(support, MATCH_LEDGER), "utf8"), /shipping/, "the ledger never holds the prompt");
  if (!IS_WINDOWS) assert.equal(lstatSync(join(support, MATCH_LEDGER)).mode & 0o777, 0o600); // Windows has no file modes: the folder in the user's profile keeps other accounts out.
});

test("Balanced joins only `same`; a feature vote creates a task", async () => {
  setStrategy("balanced");
  calls.length = 0;
  reply = () => ({ matches: [{ task_id: "SHO-001", relation: "feature", confidence: 0.9 }] });
  const r = await resolve("Checkout page: gift wrapping option");
  assert.equal(r.reason, "created-task");
  assert.equal(ledger().at(-1).chosen, null);
  reply = () => ({ matches: [{ task_id: "SHO-002", relation: "same", confidence: 0.8 }] });
  const joined = await resolve("Coupon codes: also accept percentage discounts");
  assert.equal(`${joined.reason}/${joined.task_key}`, "matched-task/SHO-002");
});

test("One pick joins at the slider's confidence; a failed call means a new task", async () => {
  setStrategy("strict", { "placement.match_confidence": 0.85, "models.provider_order": ["claude"] });
  calls.length = 0;
  reply = () => ({ task_id: "SHO-001", confidence: 0.8, reason: "same page" });
  assert.equal((await resolve("Checkout page: tidy the layout")).reason, "created-task");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].schema.required, ["task_id", "confidence", "reason"]);
  reply = () => ({ task_id: "SHO-001", confidence: 0.9, reason: "same page" });
  assert.equal((await resolve("Checkout page: fix the total rounding")).reason, "matched-task");
  reply = () => { throw new Error("claude exited 1"); };
  const failed = await resolve("Checkout page: something else");
  assert.equal(failed.reason, "created-task");
  assert.match(ledger().at(-1).answers[0].error, /claude exited 1/);
  cooldownClock += COOLDOWN_MS; // Claude has rested for the tests below
});

test("an edited file's front matter and prompt are what runs; a bad value keeps the default", async () => {
  setStrategy("feature");
  calls.length = 0;
  writeFileSync(join(support, "user", "task-matching", "feature.md"), "---\nsamples: 1\nmin_votes: 1\nmin_confidence: 0.2\n---\nMy own matching prompt.\n");
  reply = () => ({ matches: [{ task_id: "SHO-001", relation: "same", confidence: 0.65 }] });
  const r = await resolve("Checkout page: dark mode");
  assert.equal(r.reason, "matched-task");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].message.startsWith("My own matching prompt.\n"));
  const entry = ledger().at(-1);
  assert.equal(entry.edited, true);
  assert.deepEqual(entry.rule, { samples: 1, joinOn: ["same", "feature"], minVotes: 1, minConfidence: 0.6 });
  assert.deepEqual(entry.file_problems, ["min_confidence: set by the slider in Settings"]);
  writeFileSync(join(support, "user", "task-matching", "feature.md"), defaultStrategyFile(strategyById("feature")));
});

test("a task key, an explicit task, or create false never asks the model", async () => {
  setStrategy("feature");
  calls.length = 0;
  assert.equal((await resolve("Continue SHO-001 please")).reason, "prompt-ticket");
  assert.equal((await resolve("", { task: "SHO-002" })).reason, "explicit-task");
  assert.equal((await resolve("Plan the returns flow", { create: false })).reason, "no-task");
  assert.equal(calls.length, 0);
});

const pick = (confidence, task_id = "SHO-001") => ({ task_id, confidence, reason: "same page" });

test("with no settings, one Haiku call picks and 0.6 joins", async () => {
  writeFileSync(join(support, "settings.json"), "{}", { mode: 0o600 });
  calls.length = 0;
  reply = () => pick(0.6);
  const r = await resolve("Checkout page: show the tax line");
  assert.equal(`${r.reason}/${r.task_key}`, "matched-task/SHO-001");
  assert.deepEqual(r.match, { task_id: r.task_id, task_key: "SHO-001", title: r.task_title, confidence: 0.6, join: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].settings, { provider: "claude", model: "haiku", effort: "low" });
});

test("matching starts at the top of the provider order, whatever names the tasks", async () => {
  setStrategy("strict", { "placement.provider": "codex" });
  calls.length = 0;
  reply = () => pick(0.9);
  assert.equal((await resolve("Checkout page: fix the tax line")).reason, "matched-task");
  assert.equal(calls[0].settings.provider, "claude");
});

test("asking first creates nothing: it names a sure match, a likely one, or none", async () => {
  setStrategy("strict");
  calls.length = 0;
  const count = await taskCount();
  const ask = (prompt) => resolve(prompt, { create: false, match: true });
  reply = () => pick(0.8);
  const sure = await ask("Checkout page: bigger pay button");
  assert.deepEqual([sure.reason, sure.task_id, sure.match.task_key, sure.match.join], ["no-task", null, "SHO-001", true]);
  reply = () => pick(0.45);
  const likely = await ask("Checkout page: maybe a wish list");
  assert.deepEqual([likely.match.task_key, likely.match.confidence, likely.match.join], ["SHO-001", 0.45, false]);
  assert.equal(ledger().at(-1).suggested, "SHO-001");
  reply = () => pick(0, null);
  assert.equal((await ask("Write the privacy policy")).match, undefined);
  assert.equal(await taskCount(), count);
  // The user kept a new task: no second model call.
  calls.length = 0;
  assert.equal((await resolve("Checkout page: maybe a wish list", { match: false })).reason, "created-task");
  assert.equal(calls.length, 0);
});

test("when Claude cannot answer, Codex is asked, and what it is sure of is only offered", async () => {
  setStrategy("strict");
  const asked = [];
  const matcher = createTaskMatcher({ support, env: process.env, call: async (request) => {
    asked.push(request.settings.provider);
    if (request.settings.provider === "claude") throw new Error("claude exited 1: usage limit");
    return reply();
  } });
  const scope = { project_id: project, project_name: "Shop", tasks: [{ task_id: "t1", key: "SHO-001", title: "Checkout", summary: null, status: "backlog", updated_at: 1 }] };
  reply = () => pick(0.9);
  assert.deepEqual(await matcher.match("p1", "Checkout page", scope), { task_id: "t1", task_key: "SHO-001", title: "Checkout", confidence: 0.9, join: false });
  assert.equal(ledger().at(-1).answers[0].model, "codex/gpt-6-luna");
  reply = () => pick(0.7);
  assert.equal(await matcher.match("p2", "Checkout page", scope), null, "Codex must be surer before it is worth asking");
  assert.deepEqual(asked, ["claude", "codex", "codex"], "Claude rests after refusing");
});
