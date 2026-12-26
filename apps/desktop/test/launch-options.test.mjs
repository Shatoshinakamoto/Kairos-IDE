// What Launch sends as provider_options (M16 section 5; M4 section 6.3): the
// generic adapter needs a non-empty argv and codex an absolute binary, exactly
// as the CLI's providerCreateBody builds them. Nothing invalid is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LOCAL_HOST, setRemoteHost } from "@kairos/domain/host";
import { launchOptions, rememberedField, splitCommand, LAUNCH_DEFAULTS } from "../dist/renderer/launch-options.js";
import { LaunchButton } from "../dist/renderer/Sidebar.js";
import { FakeBridge, taskView } from "./fake-bridge.mjs";

test("splitCommand splits on whitespace, groups double quotes, honors backslash, and runs no shell", (t) => {
  // The rules of a Mac or Linux host; Windows has its own below.
  setRemoteHost("darwin"); t.after(() => setRemoteHost(LOCAL_HOST));
  assert.deepEqual(splitCommand("/bin/zsh -f"), ["/bin/zsh", "-f"]);
  assert.deepEqual(splitCommand("  /bin/sh   -c  \"echo hi there\"  "), ["/bin/sh", "-c", "echo hi there"]);
  assert.deepEqual(splitCommand("printf a\\ b $HOME *"), ["printf", "a b", "$HOME", "*"]);
  assert.deepEqual(splitCommand('say ""'), ["say", ""]);
  assert.deepEqual(splitCommand(""), []);
  assert.equal(splitCommand('echo "open'), null);
});

test("generic sends { argv } and refuses an empty or unbalanced command without sending", () => {
  assert.deepEqual(launchOptions("generic", "/bin/zsh -f"), { ok: true, options: { argv: ["/bin/zsh", "-f"] } });
  assert.deepEqual(launchOptions("generic", LAUNCH_DEFAULTS.generic), { ok: true, options: { argv: ["/bin/zsh", "-l"] } });
  assert.equal(launchOptions("generic", "   ").ok, false);
  assert.equal(launchOptions("generic", 'sh -c "x').ok, false);
  assert.equal(launchOptions("generic", '"" -x').ok, false, "an empty program name is refused");
});

test("codex: blank means the installed CLI (kairosd resolves it, KAI-099); a typed binary must be absolute", (t) => {
  setRemoteHost("darwin"); t.after(() => setRemoteHost(LOCAL_HOST));
  assert.equal(LAUNCH_DEFAULTS.codex, "", "no hard-coded codex path");
  assert.deepEqual(launchOptions("codex", " /some/where/codex "), { ok: true, options: { binary: "/some/where/codex", argv: [] } });
  assert.deepEqual(launchOptions("codex", ""), { ok: true, options: { argv: [] } }, "no binary sent: kairosd finds the installed codex");
  assert.equal(launchOptions("codex", "codex").ok, false, "a command name could be a shell function wrapper");
  assert.equal(launchOptions("codex", "bin/codex").ok, false);
});

test("KWB-08: with the services on Windows a typed command keeps its backslashes and a program is named with its drive", () => {
  setRemoteHost("win32");
  try {
    assert.deepEqual(splitCommand('C:\\Tools\\run.exe "C:\\My Files\\a b.txt" -x'), ["C:\\Tools\\run.exe", "C:\\My Files\\a b.txt", "-x"]);
    // A folder in quotes ends with a backslash, which is typed twice there, as Windows' own rule has it.
    assert.deepEqual(splitCommand('tool "C:\\My Dir\\\\"'), ["tool", "C:\\My Dir\\"]);
    assert.deepEqual(splitCommand('tool "C:\\My Dir\\\\" "D:\\b c\\\\" -x'), ["tool", "C:\\My Dir\\", "D:\\b c\\", "-x"]);
    assert.deepEqual(splitCommand('say \\"hi\\"'), ["say", '"hi"'], "a quote can still be typed");
    assert.deepEqual(splitCommand("\\\\server\\share\\run.exe"), ["\\\\server\\share\\run.exe"]);
    for (const path of ["C:\\Tools\\codex.exe", "c:/Tools/codex.exe", "\\\\server\\share\\codex.exe"]) assert.deepEqual(launchOptions("codex", path), { ok: true, options: { binary: path, argv: [] } }, path);
    for (const path of ["codex", "codex.exe", "/tools/codex", "\\tools\\codex.exe", "C:codex.exe", "bin\\codex.exe"]) assert.equal(launchOptions("codex", path).ok, false, path);
  } finally { setRemoteHost(LOCAL_HOST); }
  // Elsewhere nothing changed.
  setRemoteHost("darwin");
  try { assert.equal(launchOptions("codex", "C:\\Tools\\codex.exe").ok, false); assert.deepEqual(splitCommand("a\\ b"), ["a b"]); } finally { setRemoteHost(LOCAL_HOST); }
});

test("Launch shows no binary or command field (KAI-099): model and effort are dropdowns", () => {
  const html = renderToStaticMarkup(createElement(LaunchButton, { bridge: new FakeBridge(), task: taskView({ task_id: "t1" }), onLaunched: () => {} }));
  assert.doesNotMatch(html, /binary \(absolute path\)|Command \(generic adapter\)/);
  assert.match(html, /<select aria-label="Model"/);
  assert.match(html, /<option value="gpt-6.1-sol">GPT-6.1 Sol<\/option>/);
  assert.match(html, /<select aria-label="Effort"/);
});

// KAI-099: the sheets' launch plans for Codex, Claude, Kimi, and Shell. No binary or command is sent.
test("profilePlan: dropdown model and effort ride each CLI's flags; the prompt rides start_args only", async () => {
  const { profilePlan, titleFromPrompt, placementNote, effortChoices, validChoices, MODEL_CHOICES } = await import("../dist/renderer/launch-options.js");
  const on = (over = {}) => ({ model: "", effort: "", includePrompt: true, ...over });
  assert.deepEqual(profilePlan("codex", on({ model: "gpt-6.1-sol", effort: "ultra" }), " Fix the login "), { ok: true, provider: "codex", options: { argv: ["-m", "gpt-6.1-sol", "-c", 'model_reasoning_effort="ultra"'], start_args: ["Fix the login"] } });
  // KAI-184: a blank (old remembered) model or effort launches on the profile's concrete start, never the CLI default.
  const CODEX_START = ["-m", "gpt-6.1-terra", "-c", 'model_reasoning_effort="medium"'];
  const CLAUDE_START = ["--model", "claude-opus-5-5", "--effort", "medium"];
  assert.deepEqual(profilePlan("codex", on({ includePrompt: false }), "Fix"), { ok: true, provider: "codex", options: { argv: CODEX_START } });
  assert.deepEqual(profilePlan("codex", on(), "-rf it").options.start_args, ["--", "-rf it"]);
  assert.deepEqual(profilePlan("codex", on({ model: "gpt-6-luna", effort: "ultra" }), "").options.argv, ["-m", "gpt-6-luna", "-c", 'model_reasoning_effort="medium"'], "luna offers no ultra, so the effort falls to the start effort");
  assert.deepEqual(profilePlan("claude", on({ model: "claude-opus-5-5", effort: "max" }), "Fix the login"), { ok: true, provider: "claude", options: { argv: ["--model", "claude-opus-5-5", "--effort", "max"], start_args: ["Fix the login"] } });
  assert.deepEqual(profilePlan("claude", on(), ""), { ok: true, provider: "claude", options: { argv: CLAUDE_START } });
  assert.deepEqual(profilePlan("kimi", on({ model: "kimi-code/k3.1-pro", effort: "high" }), " Fix it "), { ok: true, provider: "kimi", options: { argv: ["-m", "kimi-code/k3.1-pro"], effort: "high" }, firstPrompt: "Fix it" }, "kimi effort is an environment variable; the prompt is pasted, never a flag or start_args");
  const KIMI_START = { argv: ["-m", "kimi-code/k3.1-pro"], effort: "high" };
  assert.deepEqual(profilePlan("kimi", on({ includePrompt: false }), "Fix it"), { ok: true, provider: "kimi", options: KIMI_START }, "the prompt toggle off sends no prompt to Kimi");
  assert.deepEqual(profilePlan("kimi", on(), "   "), { ok: true, provider: "kimi", options: KIMI_START });
  // KWB-18: Shell depends on the computer the services run on; every other plan is the same everywhere.
  setRemoteHost("darwin");
  assert.deepEqual(profilePlan("shell", on({ model: "x" }), "Fix it"), { ok: true, provider: "generic", options: { argv: ["/bin/zsh", "-l"] } });
  assert.deepEqual(validChoices("codex", { model: "gpt-0-unlisted", effort: "high" }), { model: "gpt-6.1-terra", effort: "high", includePrompt: true, permissions: "" }, "a model Codex no longer lists becomes the start model");
  // Agent permissions: a picked mode rides provider_options.permissions; "" (Settings default) sends nothing; Shell has none.
  assert.deepEqual(profilePlan("claude", on({ permissions: "bypass" }), "Fix it").options, { argv: CLAUDE_START, permissions: "bypass", start_args: ["Fix it"] });
  assert.deepEqual(profilePlan("codex", on({ permissions: "auto", includePrompt: false }), "Fix it").options, { argv: CODEX_START, permissions: "auto" });
  assert.deepEqual(profilePlan("kimi", on({ permissions: "ask" }), "Fix it").options, { ...KIMI_START, permissions: "ask" });
  assert.deepEqual(profilePlan("kimi", on({ permissions: "" }), "Fix it").options, KIMI_START);
  assert.deepEqual(profilePlan("shell", on({ permissions: "bypass" }), "").options, { argv: ["/bin/zsh", "-l"] });
  setRemoteHost("win32");
  assert.deepEqual(profilePlan("shell", on(), "").options, { argv: ["powershell.exe", "-NoLogo"] }, "a bare name: kairosd finds it on the search path, and /bin/zsh would be a folder on the drive");
  assert.equal(rememberedField("generic"), "powershell.exe -NoLogo", "Relaunch of a shell nobody typed a command for");
  setRemoteHost(LOCAL_HOST);
  assert.equal(validChoices("codex", { permissions: "yolo" }).permissions, "", "an unknown mode is dropped");
  assert.deepEqual(effortChoices("codex", "gpt-6-luna"), ["low", "medium", "high", "xhigh", "max"], "no blank CLI-default effort");
  assert.deepEqual(effortChoices("kimi", ""), ["low", "high", "max"]);
  assert.deepEqual(effortChoices("shell", ""), []);
  assert.deepEqual(MODEL_CHOICES.codex.map((m) => m.model), ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"], "codex-cli 0.177.4's listed models");
  assert.deepEqual(profilePlan("codex", on({ model: "gpt-6.3-astra", effort: "high", includePrompt: false }), "").options.argv, ["-m", "gpt-6.3-astra", "-c", 'model_reasoning_effort="high"'], "KAI-242: GPT-6.3 Astra launches as picked");
  assert.equal(titleFromPrompt("\n  Add the   desktop New task \nwith routing"), "Add the desktop New task");
  assert.equal(placementNote({ task_key: "KAI-100", task_title: "T", task_created: true }), "Created KAI-100 · T");
  assert.equal(placementNote({ task_key: "KAI-012", task_title: "L", task_created: false }), "Added to KAI-012 · L");
});

test("KAI-184: every agent launch names a listed model, whatever the form or remembered state holds", async () => {
  const { profilePlan, LAUNCH_START, MODEL_CHOICES, effortChoices } = await import("../dist/renderer/launch-options.js");
  for (const profile of ["codex", "claude", "kimi", "copilot"]) {
    const start = LAUNCH_START[profile];
    assert.ok(MODEL_CHOICES[profile].some((c) => c.model === start.model), `${profile}'s start model is listed`);
    const offered = effortChoices(profile, start.model);
    assert.ok(offered.length === 0 ? start.effort !== "" : offered.includes(start.effort), `${profile}'s start effort fits its model`);
    for (const blank of [{}, { model: "", effort: "" }, { model: "retired-model" }]) {
      const argv = profilePlan(profile, { includePrompt: false, ...blank }, "").options.argv;
      const flag = argv.findIndex((a) => a === "--model" || a === "-m");
      assert.ok(flag >= 0 && argv[flag + 1] === start.model, `${profile} ${JSON.stringify(blank)}: ${JSON.stringify(argv)}`);
    }
  }
});

test("a launch's permission mode is never remembered: the next launch starts at the Settings default", async () => {
  const { rememberChoices, rememberedChoices } = await import("../dist/renderer/launch-options.js");
  const store = new Map();
  const saved = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  try {
    rememberChoices("claude", { model: "claude-opus-5-5", effort: "max", includePrompt: true, permissions: "bypass" });
    assert.ok(![...store.values()].some((v) => v.includes("bypass")), "the stored choices hold no permission mode");
    assert.deepEqual(rememberedChoices("claude"), { model: "claude-opus-5-5", effort: "max", includePrompt: true, permissions: "" });
  } finally {
    globalThis.localStorage = saved;
  }
});

test("Settings › Agent permissions and the launch Permissions dropdown render with each provider's default", async () => {
  // KAI-127: the Permissions card moved to Settings › Agent Configs with Focus Queue's title.
  const { AgentLaunchFields } = await import("../dist/renderer/queue/Sheets.js");
  const { AgentPermissionSettings } = await import("../dist/renderer/settings/agents-permissions.js");
  const html = renderToStaticMarkup(createElement(AgentPermissionSettings, { settings: { "permissions.codex": "auto", "permissions.kimi": "bypass" }, disabled: false, change: () => {} }));
  assert.match(html, /<h3>Permissions<\/h3>/);
  for (const label of ["Claude", "Codex", "Kimi"]) assert.match(html, new RegExp(`aria-label="${label} permissions"`));
  assert.match(html, /aria-label="Codex permissions"[^>]*>(?:(?!<\/select>).)*<option value="auto" selected="">Never ask \(sandboxed\)<\/option>/s);
  assert.match(html, /aria-label="Claude permissions"[^>]*>(?:(?!<\/select>).)*<option value="ask" selected="">Manual<\/option>/s, "a missing key reads as Always ask");
  const choices = { profile: "kimi", choices: { model: "", effort: "", includePrompt: true, permissions: "" }, choose() {}, setChoices() {}, plan() {}, remember() {} };
  const fields = renderToStaticMarkup(createElement(AgentLaunchFields, { choices, permissionDefaults: { claude: "ask", codex: "ask", kimi: "bypass" } }));
  assert.match(fields, /<select aria-label="Permissions"/);
  assert.match(fields, /<option value="" selected="">Default \(Never Ask\)<\/option>/);
  assert.match(fields, /<small class="fq-hint"[^>]*>Kairos sandboxing: not available yet</);
  const shell = renderToStaticMarkup(createElement(AgentLaunchFields, { choices: { ...choices, profile: "shell" } }));
  assert.doesNotMatch(shell, /aria-label="Permissions"/, "Shell has no permission modes");
});


test("Settings and launch sheets offer each provider's own choices and terminology", async () => {
  const { validChoices } = await import("../dist/renderer/launch-options.js");
  const { AgentPermissionSettings } = await import("../dist/renderer/settings/agents-permissions.js");
  const { AgentLaunchFields } = await import("../dist/renderer/queue/Sheets.js");
  const settings = renderToStaticMarkup(createElement(AgentPermissionSettings, { settings: {}, disabled: false, change() {} }));
  const select = (html, label) => html.match(new RegExp(`<select aria-label="${label}"[^>]*>(.*?)</select>`, "s"))[1];
  const claude = select(settings, "Claude permissions");
  assert.doesNotMatch(claude, /YOLO/);
  for (const mode of ["acceptEdits", "plan", "dontAsk"]) assert.ok(claude.includes(`value="${mode}"`));
  const kimi = select(settings, "Kimi permissions");
  assert.match(kimi, /Ask When Needed/); assert.match(kimi, /Never Ask/);
  assert.doesNotMatch(kimi, /Dangerously skip permissions|acceptEdits|dontAsk/);
  const codex = select(settings, "Codex permissions");
  assert.match(codex, /Full access/);
  assert.doesNotMatch(codex, /YOLO|Dangerously skip permissions/);
  assert.match(kimi, /CLI default \(usually Always Ask\)/, "a no-flag launch must not promise to override Kimi's own configured mode");
  assert.doesNotMatch(codex, /Always ask|acceptEdits|dontAsk/);
  for (const profile of ["claude", "codex", "kimi"]) {
    const choices = { profile, choices: { model: "", effort: "", includePrompt: true, permissions: "" }, choose() {}, setChoices() {}, plan() {}, remember() {} };
    const fields = renderToStaticMarkup(createElement(AgentLaunchFields, { choices, permissionDefaults: { claude: "auto", codex: "auto", kimi: "auto" } }));
    const options = select(fields, "Permissions");
    assert.equal((options.match(/<option/g) ?? []).length, profile === "claude" ? 7 : 4);
    if (profile === "claude") assert.doesNotMatch(options, /YOLO/);
  }
  assert.equal(validChoices("kimi", { permissions: "acceptEdits" }).permissions, "");
  assert.equal(validChoices("codex", { permissions: "dontAsk" }).permissions, "");
});
