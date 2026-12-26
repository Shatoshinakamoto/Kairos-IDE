// KAI-190: New Task's Device box and collapsed Title and summary block. kairosd's launch.devices
// body parses into rows; only an online, launchable device is selectable; the default is the
// remembered device when it is selectable, else this Mac; the box sits right under the Agent box;
// and title and summary start collapsed with a preview.
import "./all-features.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  DEVICE_KEY, LaunchDeviceField, THIS_MAC, defaultDevice, lastSeenText, parseLaunchDevices, rememberDevice, rememberedDevice, selectable,
} from "../dist/renderer/queue/LaunchDevices.js";
import { ListModel } from "../dist/renderer/load.js";
import { NewTaskSheet, TaskFieldsBlock } from "../dist/renderer/queue/Sheets.js";
import { FakeBridge } from "./fake-bridge.mjs";

const BODY = {
  tailscale: { state: "running", note: null },
  devices: [
    { device_id: "n1", name: "MacBook", dns_name: "mb.ts.net", os: "macOS", online: true, self: true, last_seen: null, launchable: true, reason: null },
    { device_id: "n2", name: "Mac mini", dns_name: "mini.ts.net", os: "macOS", online: true, self: false, last_seen: null, launchable: false, reason: "Kairos cannot launch on another device yet" },
    { device_id: "n3", name: "tower", dns_name: null, os: "linux", online: false, self: false, last_seen: "2026-12-08T12:00:00.000Z", launchable: false, reason: "Offline" },
    { device_id: "n4", name: "mini-2", dns_name: null, os: "macOS", online: true, self: false, last_seen: null, launchable: true, reason: null },
  ],
  observed_at: "2026-12-11T12:00:00.000Z",
};

test("parseLaunchDevices reads rows and keeps this Mac in the list", () => {
  const parsed = parseLaunchDevices(BODY);
  assert.deepEqual(parsed.devices.map((d) => [d.deviceId, d.self, selectable(d)]), [["n1", true, true], ["n2", false, false], ["n3", false, false], ["n4", false, true]]);
  assert.equal(parsed.tailscale.state, "running");
  assert.equal(parseLaunchDevices({}), null);
  const noSelf = parseLaunchDevices({ tailscale: { state: "weird" }, devices: [{ device_id: "x", name: "x", online: true }] });
  assert.equal(noSelf.devices[0], THIS_MAC, "this Mac is added when kairosd left it out");
  assert.equal(noSelf.tailscale.state, "unavailable");
});

test("defaultDevice: the remembered device when selectable, else this Mac", () => {
  const { devices } = parseLaunchDevices(BODY);
  assert.equal(defaultDevice(devices, "n4").deviceId, "n4");
  assert.equal(defaultDevice(devices, "n2").deviceId, "n1", "online but not launchable");
  assert.equal(defaultDevice(devices, "n3").deviceId, "n1", "offline");
  assert.equal(defaultDevice(devices, "gone").deviceId, "n1");
  assert.equal(defaultDevice(devices, null).deviceId, "n1");
});

test("rememberDevice round-trips through localStorage and survives its absence", () => {
  const saved = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  try {
    assert.equal(rememberedDevice(), null);
    rememberDevice("n4");
    assert.equal(store.get(DEVICE_KEY), "n4");
    assert.equal(rememberedDevice(), "n4");
    globalThis.localStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } };
    assert.equal(rememberedDevice(), null);
    rememberDevice("n1");
  } finally {
    globalThis.localStorage = saved;
  }
});

test("lastSeenText", () => {
  const now = Date.parse("2026-12-11T12:00:00Z");
  assert.equal(lastSeenText(null, now), null);
  assert.equal(lastSeenText("2026-12-11T11:59:50Z", now), "just now");
  assert.equal(lastSeenText("2026-12-11T11:15:00Z", now), "45 min ago");
  assert.equal(lastSeenText("2026-12-11T07:00:00Z", now), "5 h ago");
  assert.equal(lastSeenText("2026-12-10T12:00:00Z", now), "yesterday");
  assert.equal(lastSeenText("2026-12-08T12:00:00Z", now), "3 days ago");
});

test("the Device box: status line, one radio per desktop, unselectable rows disabled with a reason", () => {
  const parsed = parseLaunchDevices(BODY);
  const devices = { state: { phase: "ready", ...parsed }, selected: parsed.devices[0], select() {}, refresh() {} };
  const html = renderToStaticMarkup(createElement(LaunchDeviceField, { devices }));
  assert.match(html, /<span class="fq-device-title">Device<\/span>/);
  assert.match(html, /tone-live.*Tailscale connected/);
  assert.equal((html.match(/role="radio"/g) ?? []).length, 4);
  assert.match(html, /aria-checked="true" class="fq-device on" title="Launch on MacBook"/);
  assert.match(html, /disabled="" class="fq-device unavailable" title="Kairos cannot launch on another device yet"/);
  assert.match(html, /Mac mini.*<span>Mac<\/span><span>Online<\/span>.*Kairos cannot launch on another device yet/);
  assert.match(html, /tower.*<span>Linux<\/span><span>Offline<\/span><span>seen [^<]+ ago<\/span>/);
  assert.doesNotMatch(html, /title="Launch on tower"/);
  const hidden = { ...devices, state: { phase: "hidden", devices: [THIS_MAC], tailscale: null } };
  assert.equal(renderToStaticMarkup(createElement(LaunchDeviceField, { devices: hidden })), "");
  const failed = { ...devices, state: { phase: "failed", devices: [THIS_MAC], tailscale: null, note: "Update Kairos to list other devices" }, selected: THIS_MAC };
  assert.match(renderToStaticMarkup(createElement(LaunchDeviceField, { devices: failed })), /tone-down.*Update Kairos to list other devices/);
});

test("Title and summary start collapsed with a preview", () => {
  const blank = renderToStaticMarkup(createElement(TaskFieldsBlock, { title: "", summary: "", onTitle() {}, onSummary() {} }));
  assert.match(blank, /^<details class="fq-task-fields">/, "not open");
  assert.match(blank, /Named from the prompt/);
  assert.match(blank, /Title \(optional\)/);
  const typed = renderToStaticMarkup(createElement(TaskFieldsBlock, { title: "Ship it", summary: "  two\n lines ", onTitle() {}, onSummary() {} }));
  assert.match(typed, /fq-task-fields-preview muted"><span>Ship it<\/span><span>two lines<\/span></);
  assert.match(typed, /aria-label="Title and summary: Ship it, two lines"/);
  const summaryOnly = renderToStaticMarkup(createElement(TaskFieldsBlock, { title: "", summary: "why", onTitle() {}, onSummary() {} }));
  assert.match(summaryOnly, /<span>Title from the prompt<\/span><span>why<\/span>/);
});

test("New Task: the collapsed block follows the prompt, and the Device box follows the Agent box", () => {
  const bridge = new FakeBridge();
  const html = renderToStaticMarkup(createElement(NewTaskSheet, { bridge, model: new ListModel(bridge), projectId: "p1", projectName: "Kairos", onClose() {} }));
  const order = ['aria-label="Task prompt"', 'class="fq-task-fields"', 'aria-label="Priority"', 'aria-label="Provider"', 'class="fq-launch-fields fq-device-box"', 'aria-label="Start"'].map((m) => html.indexOf(m));
  assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "prompt, title block, priority, agent, device, start");
  const phone = renderToStaticMarkup(createElement(NewTaskSheet, { bridge, model: new ListModel(bridge), projectId: "p1", projectName: "Kairos", onClose() {}, devices: false }));
  assert.doesNotMatch(phone, /fq-device-box/);
});
