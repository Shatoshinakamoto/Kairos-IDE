// KWB-18: what this fork switches off on Windows is not offered in the window. Each test draws a view
// for services on a Mac (everything there, as before) and for services on Windows (hidden, or the
// table's sentence). The system is the one kairosd's hello names, not the one the test or a browser
// runs on. kairosd refuses the same features itself; that is services/kairosd/test/platform-gate*.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LOCAL_HOST, setRemoteHost } from "@kairos/domain/host";
import { NOTIFY_DEFAULTS } from "@kairos/domain/notifications";
import { offReason } from "@kairos/domain/platform-features";
import { BridgeContext } from "../dist/renderer/bridge.js";
import { listCanvases } from "../dist/renderer/canvas/model.js";
import { appRegistry, IDLE_CONTEXT } from "../dist/renderer/commands/app-commands.js";
import { DevicesTab } from "../dist/renderer/devices-sync/DevicesTab.js";
import { SyncStore } from "../dist/renderer/devices-sync/store.js";
import { editorViewsFor } from "../dist/renderer/files/EditorPanel.js";
import { launchProfiles, rememberProfile, rememberedProfile } from "../dist/renderer/launch-options.js";
import { ListModel } from "../dist/renderer/load.js";
import { RestartSection } from "../dist/renderer/mobile/SettingsScreen.js";
import { LaunchDeviceField, THIS_MAC } from "../dist/renderer/queue/LaunchDevices.js";
import { NotificationSettings } from "../dist/renderer/queue/NotificationSettings.js";
import { RemotePanel } from "../dist/renderer/remote/RemotePanel.js";
import { RemotePill } from "../dist/renderer/remote/RemotePill.js";
import { RemoteStore } from "../dist/renderer/remote/store.js";
import { AgentPermissionSettings } from "../dist/renderer/settings/agents-permissions.js";
import { QChatOrchestratorSection } from "../dist/renderer/settings/harness-qchat.js";
import { RestartCard, WorktreeCleanupCard } from "../dist/renderer/settings/sections/GeneralTab.js";
import { StylePicker } from "../dist/renderer/settings/sections/StylePicker.js";
import { chooseView, fileKindFor, shownViews, viewsOff } from "../dist/renderer/viewers/view-registry.js";
import "../dist/renderer/viewers/file-kinds.js";
import { accountProviders, shouldPoll } from "../dist/renderer/walkthrough/accounts.js";
import { STEP_SPECS } from "../dist/renderer/walkthrough/steps.js";
import { modeTemplate, prototypeKeepsFile } from "../dist/renderer/workbench/modes.js";
import { ModeSwitcher } from "../dist/renderer/workbench/Workbench.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { layoutStorageKey, serializeLayout } from "../dist/renderer/workbench/layout.js";
import { panelSpec } from "../dist/renderer/workbench/panels.js";
import { PANEL_COMPONENTS } from "../dist/renderer/workbench/PanelViews.js";
import { dockviewPayload, FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

afterEach(() => setRemoteHost(LOCAL_HOST));

const draw = (component, props) => renderToStaticMarkup(createElement(component, props));
/** The same call for services on a Mac, then on Windows. */
const both = (view) => { setRemoteHost("darwin"); const mac = view(); setRemoteHost("win32"); return [mac, view()]; };
/** A sentence of the table as React writes it into HTML. */
const why = (feature) => offReason(feature, "win32").replace(/'/g, "&#x27;");
/** A bridge that notes each request and refuses it, as kairosd does for a switched-off feature. */
function refusing() {
  const calls = [];
  return { calls, daemon: { status: () => new Promise(() => {}) }, ksp: { onEvent: () => () => {}, call: async (type) => { calls.push(type); throw Object.assign(new Error("refused"), { code: "E_REFUSED" }); } } };
}
const context = (over = {}) => {
  const bridge = refusing();
  return { bridge, model: new ListModel(bridge), intents: {}, settings: null, malformed: false, disabled: false, change() {}, openAnalytics() {}, close() {}, ...over };
};

test("Prototype mode, its command and its mockup files are offered only where the canvas works", () => {
  const [mac, windows] = both(() => draw(ModeSwitcher, { mode: "review", onMode() {}, onReset() {}, badges: { prototype: 2 } }));
  assert.match(mac, />Prototype</);
  assert.doesNotMatch(windows, /Prototype|waiting on you/);
  assert.match(windows, />Supervise</);
  const actions = new Proxy({}, { get: () => () => {} });
  const command = appRegistry(actions).get("mode.prototype");
  assert.deepEqual(both(() => command.enabled(IDLE_CONTEXT)), [true, false]);
  assert.deepEqual(both(() => prototypeKeepsFile("mockups/a.html")), [true, false], "an HTML file opens in Review");
  const [tour, tourWindows] = both(() => STEP_SPECS.workModes.message);
  assert.match(tour, /Prototype shows/);
  assert.doesNotMatch(tourWindows, /Prototype/);
});

test("the window opens Review when a saved layout or a shortcut asks for Prototype", async () => {
  const preview = panelSpec({ kind: "placeholder", slot: "preview" });
  const start = async (host) => {
    setRemoteHost(host);
    const storage = new MemoryStore({ [layoutStorageKey("main")]: serializeLayout("main", "prototype", dockviewPayload([preview])) });
    const controller = new WorkbenchController({ windowId: "main", storage, timers: new FakeTimers(), writeDelayMs: 500, taskForAgent: () => null, onLog() {} });
    const surface = new FakeSurface();
    controller.attach(surface);
    await settle();
    return { controller, surface };
  };
  assert.equal((await start("darwin")).controller.current.mode, "prototype");
  const { controller, surface } = await start("win32");
  assert.equal(controller.current.mode, "review");
  assert.equal(surface.ids().includes(preview.id), false);
  controller.setMode("supervise");
  controller.setMode("prototype");
  assert.equal(controller.current.mode, "review");
});

test("the project view has no Vault tab, and a saved Vault panel says why without asking kairosd", () => {
  const tabs = () => modeTemplate("review", { agentId: null, taskId: null, projectId: "p1" }).map((p) => p.spec.params.kind);
  assert.deepEqual(both(tabs), [["branch", "files", "docs", "vault"], ["branch", "files", "docs"]]);
  setRemoteHost("win32");
  const bridge = refusing();
  for (const [kind, params] of [["vault", { kind: "vault", projectId: "p1" }], ["vaultview", { kind: "vaultview", projectId: "p1" }]]) {
    const html = renderToStaticMarkup(createElement(BridgeContext.Provider, { value: bridge }, createElement(PANEL_COMPONENTS[kind], { params, visible: true })));
    assert.ok(html.includes(why("vault")), html);
  }
  assert.deepEqual(bridge.calls, []);
});

test("LaTeX files open as text, with the reason; HTML files keep the still view only; the other kinds keep every view", () => {
  const views = (path) => shownViews(fileKindFor(path)).map((v) => v.id);
  assert.deepEqual(both(() => views("paper.tex")), [["pdf", "source", "log"], ["source"]]);
  for (const path of ["plan.md", "a.pdf", "a.png", "a.html"]) { const [mac, windows] = both(() => views(path)); assert.deepEqual(windows, mac); assert.equal(viewsOff(fileKindFor(path)), null); }
  assert.deepEqual(both(() => chooseView(fileKindFor("paper.tex"), "pdf").id), ["pdf", "source"], "a remembered view that is off gives way");
  assert.deepEqual(both(() => viewsOff(fileKindFor("paper.tex"))), [null, offReason("latex", "win32")]);
  // The running page and Design need preview://localhost, blank on Windows; the sandboxed still view does not.
  assert.deepEqual(both(() => editorViewsFor("a.html", true).map((v) => v.id)), [["preview", "design", "source"], ["source", "preview"]]);
  assert.deepEqual(both(() => editorViewsFor("a.html", true).find((v) => v.id === "preview").title), ["Show the page running (⌘E switches to editing)", offReason("html_preview", "win32")]);
  assert.deepEqual(both(() => editorViewsFor("a.md").length), [3, 3]);
});

test("OpenRouter is no choice for a new agent, a sign-in or a permission, also when it was the last one used", () => {
  const saved = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  try {
    rememberProfile("openrouter");
    assert.deepEqual(both(() => launchProfiles().includes("openrouter")), [true, false]);
    assert.deepEqual(both(() => rememberedProfile()), ["openrouter", "codex"]);
    assert.deepEqual(both(() => accountProviders().includes("openrouter")), [true, false]);
    const none = Object.fromEntries(["codex", "claude", "kimi", "copilot", "antigravity", "opencode"].map((p) => [p, { kind: "not-installed" }]));
    setRemoteHost("win32");
    assert.equal(shouldPoll(none, new Set()), false, "a row that is not shown does not keep the check running");
    const [mac, windows] = both(() => draw(AgentPermissionSettings, { settings: {}, disabled: false, change() {} }));
    assert.match(mac, /OpenRouter permissions/);
    assert.doesNotMatch(windows, /OpenRouter/);
    assert.match(windows, /Claude permissions/);
  } finally {
    globalThis.localStorage = saved;
  }
});

test("remote access, sync and other computers ask kairosd nothing and show the reason", async () => {
  setRemoteHost("win32");
  const bridge = refusing();
  const remote = new RemoteStore(bridge);
  const sync = new SyncStore(bridge);
  await Promise.all([remote.refresh(), sync.refresh()]);
  assert.deepEqual(await listCanvases(bridge), []);
  assert.deepEqual(bridge.calls, []);
  assert.equal(draw(RemotePill, { store: remote, onOpen() {} }), "", "no pill in the rail");
  assert.ok(draw(RemotePanel, { store: remote, projects: [] }).includes(why("remote_access")));
  const page = draw(DevicesTab, { ctx: context({ sync }) });
  for (const feature of ["sync", "remote_access", "nodes"]) assert.ok(page.includes(why(feature)), feature);
  assert.doesNotMatch(page, /role="switch"/);
  const devices = { state: { phase: "ready", devices: [THIS_MAC], tailscale: { state: "unavailable", note: null } }, selected: THIS_MAC, select() {}, refresh() {} };
  const [mac, windows] = both(() => draw(LaunchDeviceField, { devices }));
  assert.match(mac, /aria-label="Device"/);
  assert.equal(windows, "");
  // On a Mac the same stores ask, as before.
  setRemoteHost("darwin");
  await Promise.all([remote.refresh(), sync.refresh()]);
  assert.ok(bridge.calls.includes("remote.status") && bridge.calls.includes("sync.status"));
});

test("iMessage and the email login have no field; a login that is stored can still be cleared", () => {
  const view = (settings) => () => draw(NotificationSettings, { settings: { ...NOTIFY_DEFAULTS, ...settings }, disabled: false, change() {} });
  const [mac, windows] = both(view({}));
  for (const text of [/iMessage/, /aria-label="Login"/, /Keychain/, /Orchestrator needs you/]) { assert.match(mac, text); assert.doesNotMatch(windows, text); }
  assert.ok(windows.includes(why("email_password")));
  assert.match(windows, /aria-label="SMTP server"/, "a server without a login still works");
  setRemoteHost("win32");
  assert.match(view({ "notify.email.user": "me" })(), /aria-label="Login"/);
});

test("the Orchestrator's settings, the glass style and the restart text give way to the table's sentence", () => {
  const [orchestrator, noOrchestrator] = both(() => draw(QChatOrchestratorSection, { ctx: context() }));
  assert.match(orchestrator, /aria-label="Watch agents"/);
  assert.ok(noOrchestrator.includes(why("orchestrator_chat")));
  assert.doesNotMatch(noOrchestrator, /Watch agents|Orchestrator permissions/);
  // The panel's side belongs to this window, so another device's settings never show it (KWB-08).
  assert.match(noOrchestrator, /aria-label="QChat position"/);
  for (const other of both(() => draw(QChatOrchestratorSection, { ctx: context({ otherDevice: "Mini" }) }))) assert.doesNotMatch(other, /QChat position/);
  const [glass, noGlass] = both(() => draw(StylePicker, {}));
  assert.match(glass, />Liquid Glass<\/span>/);
  assert.doesNotMatch(noGlass, />Liquid Glass<\/span>/);
  assert.ok(noGlass.includes(why("liquid_glass")));
  const [restart, restartWindows] = both(() => draw(RestartCard, { ctx: context() }));
  assert.match(restart, /interrupts each agent, ends its CLI, and closes its terminal/);
  assert.ok(restartWindows.includes(why("restart_hold")));
  assert.doesNotMatch(restartWindows, /interrupts each agent/);
  const [phone, phoneWindows] = both(() => draw(RestartSection, { bridge: null, initial: { state: "ready", on: false, saving: false, error: null } }));
  assert.match(phone, /closes every agent safely/);
  assert.ok(phoneWindows.includes(why("restart_hold")));
});

test("the worktree clean-up switch shows only where the folder is not moved to the Trash, off, and names what is lost", () => {
  const changes = [];
  const [mac, windows] = both(() => draw(WorktreeCleanupCard, { ctx: context({ settings: { "cleanup.automatic": false } }) }));
  assert.equal(mac, "");
  assert.match(windows, /aria-label="Remove finished worktrees without asking"\/>/, "off");
  assert.match(windows, /\.env, are lost/);
  setRemoteHost("win32");
  assert.match(draw(WorktreeCleanupCard, { ctx: context({ settings: { "cleanup.automatic": true } }) }), /without asking" checked=""/);
  WorktreeCleanupCard({ ctx: context({ change: (patch) => changes.push(patch) }) }).props.children.props.onChange(true);
  assert.deepEqual(changes, [{ "cleanup.automatic": true }]);
});
