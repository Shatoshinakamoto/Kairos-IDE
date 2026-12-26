// KAI-159 lane 4 (D1): Settings › General › Mac restarts on the desktop, and the same
// switch on the phone, both through kairosd's sessions.resume_after_restart.
import "./all-features.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RESUME_AFTER_RESTART_DEFAULT, resumeAfterRestart } from "../dist/renderer/api/core-agents.js";
import { GeneralTab, RestartCard } from "../dist/renderer/settings/sections/GeneralTab.js";
import { ListModel } from "../dist/renderer/load.js";
import { RestartSection, SettingsScreen, restartNote } from "../dist/renderer/mobile/SettingsScreen.js";
import { capital, remoteHost } from "@kairos/domain/host";

function fakeCtx(overrides = {}) {
  const bridge = { daemon: { status: () => new Promise(() => {}) }, ksp: { call: () => new Promise(() => {}) } };
  return {
    bridge, model: new ListModel(bridge),
    intents: { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {}, openDevelopment() {} },
    settings: null, malformed: false, disabled: false,
    change() {}, openAnalytics() {}, close() {},
    ...overrides,
  };
}

// KWB-18: the original's default is on; in this fork no agent continues by itself until the user switches it on.
test("Resume after restart defaults to off, including on a kairosd that does not report it; a chosen value is kept", () => {
  assert.equal(RESUME_AFTER_RESTART_DEFAULT, false);
  assert.equal(resumeAfterRestart(null), false);
  assert.equal(resumeAfterRestart({}), false);
  assert.equal(resumeAfterRestart({ "sessions.resume_after_restart": true }), true);
  assert.equal(resumeAfterRestart({ "sessions.resume_after_restart": false }), false);
  assert.equal(resumeAfterRestart({ "sessions.resume_after_restart": "yes" }), false, "a malformed value reads as the default");
});

test("General shows the Mac restarts card after Supervise, switched off by default (KWB-18)", () => {
  const html = renderToStaticMarkup(createElement(GeneralTab, { ctx: fakeCtx() }));
  const supervise = html.indexOf('aria-label="Supervise"');
  const restarts = html.indexOf(`aria-label="${capital(remoteHost())} restarts"`);
  assert.ok(supervise >= 0 && restarts > supervise, `${capital(remoteHost())} restarts follows Supervise`);
  assert.ok(restarts < html.indexOf('aria-label="Notifications"'));
  assert.match(html, /<input type="checkbox" role="switch" aria-label="Resume agents after a restart"\/>/);
  assert.match(html, /interrupts each agent, ends its CLI, and closes its terminal/);
});

test("the desktop switch reflects kairosd and writes only its own key", () => {
  const on = renderToStaticMarkup(createElement(RestartCard, { ctx: fakeCtx({ settings: { "sessions.resume_after_restart": true } }) }));
  assert.match(on, /aria-label="Resume agents after a restart" checked=""\/>/, "checked when kairosd says on");
  const off = renderToStaticMarkup(createElement(RestartCard, { ctx: fakeCtx({ settings: { "sessions.resume_after_restart": false } }) }));
  assert.match(off, /aria-label="Resume agents after a restart"\/>/, "unchecked when kairosd says off");
  const loading = renderToStaticMarkup(createElement(RestartCard, { ctx: fakeCtx({ disabled: true }) }));
  assert.match(loading, /aria-label="Resume agents after a restart" disabled=""\/>/);
  // The card's onChange sends one patch through ctx.change (settings.update).
  const changes = [];
  const element = RestartCard({ ctx: fakeCtx({ change: (patch) => changes.push(patch) }) });
  const toggle = element.props.children;
  toggle.props.onChange(false);
  assert.deepEqual(changes, [{ "sessions.resume_after_restart": false }]);
});

test("the phone shows the switch with the Mac's value, and says why when it cannot change it", () => {
  const on = renderToStaticMarkup(createElement(RestartSection, { bridge: null, initial: { state: "ready", on: true, saving: false, error: null } }));
  assert.match(on, new RegExp(String.raw`>${capital(remoteHost())} restarts<`));
  assert.match(on, /aria-selected="true" class="on">On</);
  const off = renderToStaticMarkup(createElement(RestartSection, { bridge: null, initial: { state: "ready", on: false, saving: false, error: null } }));
  assert.match(off, /aria-selected="true" class="on">Off</);
  assert.match(off, /m-set-readonly/, "no bridge: read-only");
  const unavailable = renderToStaticMarkup(createElement(RestartSection, { bridge: null, initial: { state: "unavailable", message: "E_ACCESS_LEVEL" } }));
  assert.match(unavailable, new RegExp(String.raw`did not share this setting \(E_ACCESS_LEVEL\)\. Change it there, under Settings › General › ${capital(remoteHost())} restarts\.`));
  assert.equal(restartNote({ state: "ready", on: true, saving: false, error: "E_SETTINGS_MALFORMED" }, null), "Not saved: E_SETTINGS_MALFORMED");
  assert.equal(restartNote({ state: "ready", on: true, saving: false, error: null }, null), null);
});

test("the phone loads and saves the setting through settings.get and settings.update", async () => {
  const calls = [];
  let stored = { "sessions.resume_after_restart": true };
  const bridge = {
    daemon: { status: () => new Promise(() => {}) },
    ksp: {
      call: async (type, body) => {
        calls.push([type, body]);
        if (type === "settings.update") stored = { ...stored, ...body.changes };
        return { settings: stored, malformed: false };
      },
    },
  };
  // Server rendering runs no effects, so this drives the same calls the section makes.
  const { loadCoreSettings, saveCoreSettings } = await import("../dist/renderer/api/core-agents.js");
  assert.equal(resumeAfterRestart((await loadCoreSettings(bridge)).settings), true);
  const view = await saveCoreSettings(bridge, { "sessions.resume_after_restart": false });
  assert.equal(resumeAfterRestart(view.settings), false);
  assert.deepEqual(calls.map(([type]) => type), ["settings.get", "settings.update"]);
  assert.deepEqual(calls[1][1].changes, { "sessions.resume_after_restart": false });
  const html = renderToStaticMarkup(createElement(SettingsScreen, { connection: null, bridge }));
  assert.match(html, new RegExp(String.raw`${capital(remoteHost())} restarts[\s\S]*Loading…`));
});
