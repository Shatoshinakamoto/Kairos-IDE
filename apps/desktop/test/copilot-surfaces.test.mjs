import "./all-features.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { LAUNCH_PROFILE_ORDER, profilePlan, placedLaunchBody, relaunchPlan, validChoices, launchOptions } from "../dist/renderer/launch-options.js";
import { accountState, accountRow, ACCOUNT_PROVIDERS, shouldPoll } from "../dist/renderer/walkthrough/accounts.js";
import { launchLabels } from "@kairos/domain/agent-fields";

const choices = { model: "", effort: "", includePrompt: true };
test("Copilot participates in New Task/New Agent; first prompt uses native interactive input only on creation", () => {
  assert.ok(LAUNCH_PROFILE_ORDER.includes("copilot"));
  const plan = profilePlan("copilot", choices, " -literal prompt ");
  // KAI-184: a blank model launches on Copilot's Auto router by name, never the CLI default.
  assert.deepEqual(plan, { ok: true, provider: "copilot", options: { argv: ["--model", "auto"], start_args: ["--interactive=-literal prompt"] } });
  const body = placedLaunchBody("command", "project", "-literal prompt", plan, { cols: 80, rows: 24 });
  assert.equal(body.provider, "copilot");
  assert.deepEqual(body.provider_options, plan.options);
  assert.deepEqual(body.placement, { project_id: "project", prompt: "-literal prompt" });
  assert.deepEqual(profilePlan("copilot", { ...choices, includePrompt: false }, "hello").options, { argv: ["--model", "auto"] });
  const relaunch = relaunchPlan({ provider: "copilot", taskId: "t", agentId: "a", runtime: null, field: "", flags: ["--model", "example"] });
  assert.deepEqual(relaunch.body("command", { cols: 80, rows: 24 }).provider_options, { argv: ["--model", "example"] });
  assert.equal(launchOptions("copilot", "copilot;bad").ok, false);
  assert.equal(validChoices("copilot", { model: "not-a-model", effort: "not-an-effort", permissions: "not-a-mode" }).permissions, "");
});

test("Copilot labels read native model/effort flags, ignore prompt and tolerate malformed input", () => {
  assert.deepEqual(launchLabels("copilot", { argv: ["--model=a", "--model", "b", "--reasoning-effort=high"], start_args: ["-i", "--model secret"] }), { cli: "copilot", model: "b", effort: "high" });
  assert.deepEqual(launchLabels("copilot", { argv: ["--model", "bad\nvalue", "--reasoning-effort", "x".repeat(81)] }), { cli: "copilot", model: null, effort: null });
  assert.deepEqual(launchLabels("copilot", null), { cli: "copilot", model: null, effort: null });
});

test("Copilot installed check never invents signed-in/entitlement status or exposes CLI output", () => {
  assert.ok(ACCOUNT_PROVIDERS.includes("copilot"));
  const raw = (exitCode, stdout = "", timedOut = false) => ({ exitCode, stdout, stderr: "", timedOut });
  assert.deepEqual(accountState("copilot", raw(0, "kairos-copilot-installed\n")), { kind: "unverified" });
  assert.deepEqual(accountState("copilot", raw(127)), { kind: "not-installed" });
  assert.equal(accountState("copilot", raw(1, "synthetic-private-output")).kind, "failed");
  assert.doesNotMatch(accountState("copilot", raw(1, "synthetic-private-output")).reason, /synthetic-private-output/);
  assert.equal(accountState("copilot", raw(null, "", true)).kind, "failed");
  const state = accountState("copilot", raw(0));
  assert.match(accountRow("copilot", state, false).detail, /unverified/i);
  assert.equal(accountRow("copilot", state, false).action, "sign-in");
  assert.equal(shouldPoll({ copilot: state, codex: { kind: "not-installed" }, claude: { kind: "not-installed" }, kimi: { kind: "not-installed" } }, new Set()), false);
});


test("Copilot menus and body use backend native Auto and permission modes; unknown effort is dropped", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AgentLaunchFields } = await import("../dist/renderer/queue/Sheets.js");
  const { AgentPermissionSettings } = await import("../dist/renderer/settings/agents-permissions.js");
  const { ProviderGlyph } = await import("../dist/renderer/queue/icons.js");
  const { agentLabelParts } = await import("../dist/renderer/queue/agent-labels.js");
  const picked = { ...choices, model: "auto", effort: "invented", permissions: "bypass" };
  assert.deepEqual(profilePlan("copilot", picked, " -synthetic "), { ok: true, provider: "copilot", options: { argv: ["--model", "auto"], permissions: "bypass", start_args: ["--interactive=-synthetic"] } });
  for (const permissions of ["ask", "bypass"]) assert.equal(profilePlan("copilot", { ...picked, permissions }, "hello").options.permissions, permissions);
  const launch = renderToStaticMarkup(createElement(AgentLaunchFields, { choices: { profile: "copilot", choices: validChoices("copilot", picked), choose() {}, setChoices() {} }, permissionDefaults: { copilot: "ask" } }));
  assert.match(launch, /<option value="auto" selected="">Auto<\/option>/);
  for (const text of ["CLI configured default", "Allow all"]) assert.ok(launch.includes(text));
  assert.doesNotMatch(launch, /aria-label="Effort"|Assisted approval/);
  assert.equal(validChoices("copilot", { permissions: "auto" }).permissions, "");
  assert.equal(profilePlan("copilot", { ...choices, permissions: "auto" }, "hello").options.permissions, undefined);
  assert.match(launch, /Start the agent with this prompt/);
  const settings = renderToStaticMarkup(createElement(AgentPermissionSettings, { settings: { "permissions.copilot": "bypass" }, disabled: false, change() {} }));
  assert.match(settings, /aria-label="Copilot permissions"/);
  const copilotPermissions = settings.match(/<select aria-label="Copilot permissions"[^>]*>(.*?)<\/select>/s)[1];
  assert.doesNotMatch(copilotPermissions, /value="auto"|Assisted approval/);
  assert.match(settings, /<option value="bypass" selected="">Allow all<\/option>/);
  assert.match(renderToStaticMarkup(createElement(ProviderGlyph, { provider: "copilot" })), /aria-label="Copilot"/);
  assert.deepEqual(agentLabelParts({ provider: "copilot", cli: "copilot", model: "auto", effort: null }), ["Copilot", "Auto"]);
});

test("Copilot settings, analytics and placed launch retain provider identity end to end", async () => {
  const { ksp } = await import("@kairos/ksp");
  const { readFileSync } = await import("node:fs");
  const { saveCoreSettings, permissionSetting } = await import("../dist/renderer/api/core-agents.js");
  const { placementFallback, extractionFallback } = await import("../dist/renderer/settings/harness-core-agents.js");
  const { providerTitle, providerSlot } = await import("../dist/renderer/settings/analytics/model.js");
  const fixture = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/fixtures/valid/session.create.request.4.json", import.meta.url), "utf8"));
  const plan = profilePlan("copilot", { ...choices, model: "auto", permissions: "ask" }, "Synthetic launch");
  const body = placedLaunchBody(fixture.body.command_id, fixture.body.task_id, "Synthetic launch", plan, { cols: 80, rows: 24 });
  assert.equal(new ksp.KspRegistry().validateBody("session.create", "request", body), null);
  assert.deepEqual(body.provider_options, { argv: ["--model", "auto"], permissions: "ask", start_args: ["-i", "Synthetic launch"] });
  const patch = { "placement.provider": "copilot", "qchat.provider": "copilot", "qchat.orchestrator.provider": "copilot", "permissions.copilot": "ask" };
  const calls = [];
  await saveCoreSettings({ ksp: { async call(type, body) { calls.push({ type, body }); return { settings: patch, malformed: false }; } } }, patch);
  assert.equal(calls[0].type, "settings.update");
  assert.deepEqual(calls[0].body.changes, patch);
  assert.equal(new ksp.KspRegistry().validateBody(calls[0].type, "request", calls[0].body), null);
  assert.deepEqual(placementFallback(patch), { provider: "copilot", model: "auto", effort: null });
  assert.deepEqual(extractionFallback(patch), { provider: "copilot", model: "auto", effort: null });
  assert.equal(permissionSetting({}, "copilot"), "ask");
  assert.equal(providerTitle("copilot"), "Copilot");
  assert.notEqual(providerSlot("copilot"), providerSlot("kimi"));
});

test("Copilot QChat states and both mode selections parse without changing older defaults", async () => {
  const { readFileSync } = await import("node:fs");
  const { parseQChatState } = await import("../dist/renderer/qchat/model.js");
  const { qchatModelChoices, qchatEffortChoices, COPILOT_QCHAT_CAPABILITIES } = await import("../dist/renderer/qchat/QChatPanel.js");
  const { CoreProviderPicker, CoreModelRows } = await import("../dist/renderer/settings/harness-core-models.js");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const fixture = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/fixtures/valid/qchat.get.response.3.json", import.meta.url), "utf8"));
  for (const mode of ["assistant", "orchestrator"]) {
    const state = parseQChatState({ ...fixture.body, mode, modes: { assistant: { provider: "copilot", model: "auto", effort: null }, orchestrator: { provider: "copilot", model: "auto", effort: null } } });
    assert.equal(state.provider, "copilot");
    assert.equal(state.conversation.turn_provider, "copilot");
    assert.equal(state.modes[mode].provider, "copilot");
    assert.equal(parseQChatState({ ...fixture.body, provider: "copilot-cloud" }), null);
  }
  assert.ok(qchatModelChoices("copilot", "saved-model").some(c => c.model === "saved-model"));
  assert.deepEqual(qchatEffortChoices("copilot", "auto"), []);
  assert.match(COPILOT_QCHAT_CAPABILITIES, /Kairos tools/);
  const picker = renderToStaticMarkup(createElement(CoreProviderPicker, { title: "Run extraction on", value: "copilot", disabled: false, onChange() {} }));
  assert.match(picker, /<option value="copilot" selected="">Copilot<\/option>/);
  const rows = renderToStaticMarkup(createElement(CoreModelRows, { purpose: "placement", provider: "copilot", model: null, effort: null, fallbackModel: "auto", fallbackEffort: null, disabled: false, onModel() {}, onEffort() {} }));
  assert.match(rows, /<option value="auto" selected="">Auto<\/option>/, "an unset model shows the concrete Auto it runs (KAI-184)");
  assert.doesNotMatch(rows, /Default ·|Provider default|<option value="">/);
  assert.doesNotMatch(rows, /<option value="high"/, "Auto has no effort menu");
});


test("Copilot native catalog drives model-specific efforts, flags and atomic core settings changes", async () => {
  const { MODEL_CHOICES, effortChoices, choiceFlags } = await import("../dist/renderer/launch-options.js");
  const { coreModelPatch } = await import("../dist/renderer/settings/harness-core-agents.js");
  assert.equal(MODEL_CHOICES.copilot.length, 30);
  assert.deepEqual(effortChoices("copilot", "kimi-k3"), ["low", "high", "max"]);
  assert.deepEqual(effortChoices("copilot", "claude-haiku-4.5"), []);
  assert.deepEqual(effortChoices("copilot", "auto"), []);
  assert.deepEqual(effortChoices("copilot", "unqualified"), []);
  assert.deepEqual(choiceFlags("copilot", { ...choices, model: "gpt-6-sol", effort: "none" }), ["--model", "gpt-6-sol", "--reasoning-effort", "none"]);
  assert.deepEqual(profilePlan("copilot", { ...choices, model: "gemini-4-carbon", effort: "high", permissions: "ask" }, "Synthetic prompt").options, { argv: ["--model", "gemini-4-carbon", "--reasoning-effort", "high"], permissions: "ask", start_args: ["-i", "Synthetic prompt"] });
  assert.equal(validChoices("copilot", { model: "gemini-4-carbon", effort: "max" }).effort, "medium", "an effort the model lacks falls to the start effort, never the CLI default");
  assert.deepEqual(coreModelPatch("placement", "copilot", "gemini-4-carbon", "max", "auto"), { "placement.model": "gemini-4-carbon", "placement.effort": "low" });
  assert.deepEqual(coreModelPatch("extraction", "copilot", "gemini-4-carbon", "high", "auto"), { "extraction.model": "gemini-4-carbon" });
  assert.deepEqual(coreModelPatch("placement", "copilot", null, "high", "auto"), { "placement.model": null, "placement.effort": null });
  assert.deepEqual(coreModelPatch("placement", "claude", "haiku", "max", "haiku"), { "placement.model": "haiku" });
});


test("QChat prompt-mode permissions stay separate from native interactive Copilot modes", async () => {
  const { orchestratorPermission, QChatOrchestratorSection } = await import("../dist/renderer/settings/harness-qchat.js");
  const { PROVIDER_PERMISSION_MODES } = await import("../dist/renderer/launch-options.js");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  assert.deepEqual(PROVIDER_PERMISSION_MODES.copilot, ["ask", "bypass"]);
  const settings = { "qchat.orchestrator.provider": "copilot", "qchat.orchestrator.permission": "auto" };
  assert.equal(orchestratorPermission(settings, "copilot"), "auto");
  assert.equal(orchestratorPermission({ "qchat.orchestrator.permission": "acceptEdits" }, "copilot"), "ask");
  const html = renderToStaticMarkup(createElement(QChatOrchestratorSection, { ctx: { settings, disabled: false, change() {} } }));
  assert.match(html, /aria-label="Orchestrator permissions"/);
  assert.match(html, /<option value="auto" selected="">Assisted approval \(prompt mode\)<\/option>/);
  assert.doesNotMatch(html, /cannot run actions|without actions|does not use native agent permission/);
});

test("extraction default effort follows the effective model, matching the core runner", async () => {
  const { extractionFallback } = await import("../dist/renderer/settings/harness-core-agents.js");
  const settings = { "placement.provider": "copilot", "placement.model": "gpt-6-sol", "placement.effort": "high", "extraction.model": "claude-haiku-4.5" };
  assert.deepEqual(extractionFallback(settings), { provider: "copilot", model: "gpt-6-sol", effort: null });
  assert.equal(extractionFallback({ ...settings, "extraction.model": "gpt-6-sol" }).effort, "high");
});
