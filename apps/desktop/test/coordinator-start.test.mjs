// KWB-13: the window while kairosd starts. No state is a dead end: it goes on by itself or offers Retry.
import assert from "node:assert/strict";
import { test } from "node:test";
import { click, installFakeDom } from "./fake-dom.mjs";
import { FakeBridge } from "./fake-bridge.mjs";
import { FakeTimers, settle } from "./workbench-fakes.mjs";

const document = installFakeDom();
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { DaemonGate } = await import("../dist/renderer/App.js");
const { ASK_AGAIN_MS, CoordinatorStart, LATE_AFTER_MS, NOTE_AFTER_MS } = await import("../dist/renderer/coordinator-start.js");

/** A daemon whose every call waits for the test's answer. */
function fakeDaemon() {
  const calls = [];
  const call = (name) => () => new Promise((resolve, reject) => calls.push({ name, answer: async (state, remediation = null) => { resolve({ state, remediation }); await settle(); }, fail: async (error) => { reject(error); await settle(); } }));
  return { calls, status: call("status"), ensureStarted: call("ensureStarted") };
}

function opened(local = true) {
  const daemon = fakeDaemon();
  const timers = new FakeTimers();
  const views = [];
  let ready = 0;
  const start = new CoordinatorStart(daemon, { local, timers, onView: (view) => views.push(view), onReady: () => { ready += 1; } });
  start.open();
  return { start, timers, calls: daemon.calls, view: () => views.at(-1), views, ready: () => ready };
}

test("a quick start shows one line and goes on", async () => {
  const s = opened();
  assert.deepEqual(s.view(), { state: "starting", note: null, late: false });
  await s.calls[0].answer("ready");
  assert.deepEqual(s.view(), { state: "ready" });
  assert.equal(s.ready(), 1);
  assert.equal(s.timers.pending, 0, "nothing runs on");
});

test("a start that hangs explains itself, then offers Retry, and its late answer still counts", async () => {
  const s = opened();
  s.timers.advance(NOTE_AFTER_MS);
  assert.match(s.view().note, /first start after an installation/);
  assert.equal(s.view().late, false);
  s.timers.advance(LATE_AFTER_MS - NOTE_AFTER_MS);
  assert.equal(s.view().late, true);
  s.start.retry();
  assert.deepEqual(s.view(), { state: "starting", note: null, late: false });
  assert.deepEqual(s.calls.map((call) => call.name), ["status", "ensureStarted"]);
  // The first attempt's bad news is old news. Its good news is not.
  await s.calls[0].answer("failed", "too late");
  assert.equal(s.view().state, "starting");
  s.timers.advance(LATE_AFTER_MS);
  assert.equal(s.view().late, true, "the second attempt has its own limit");
  await s.calls[1].answer("ready");
  assert.equal(s.ready(), 1);

  const other = opened();
  other.timers.advance(LATE_AFTER_MS);
  other.start.retry();
  await other.calls[0].answer("ready");
  await other.calls[1].answer("ready");
  assert.equal(other.ready(), 1, "ready once, whichever attempt says so");
});

test("starting and recovering are asked again until something else comes, with Retry from the limit on", async () => {
  for (const state of ["starting", "recovering"]) {
    const s = opened();
    await s.calls[0].answer(state, "still busy");
    assert.equal(s.view().state, "starting");
    s.timers.advance(ASK_AGAIN_MS);
    assert.deepEqual(s.calls.map((call) => call.name), ["status", "ensureStarted"]);
    await s.calls[1].answer(state);
    s.timers.advance(LATE_AFTER_MS);
    assert.equal(s.view().late, true);
    assert.equal(s.calls.length, 3, "one question at a time");
    await s.calls[2].answer("ready");
    assert.equal(s.ready(), 1);
  }
});

test("absent, failed and a call that throws all say why at once", async () => {
  for (const [end, reason] of [
    [(call) => call.answer("absent"), "kairosd is not running."],
    [(call) => call.answer("absent", ""), "kairosd is not running."],
    [(call) => call.answer("failed", "The disk is full."), "The disk is full."],
    [(call) => call.fail(new Error("the shell is gone")), "the shell is gone"],
    [(call) => call.fail("a plain text"), "a plain text"],
  ]) {
    const s = opened();
    await end(s.calls[0]);
    assert.deepEqual(s.view(), { state: "unavailable", reason });
    assert.equal(s.timers.pending, 0, "no timer covers the reason later");
    s.start.retry();
    assert.equal(s.view().state, "starting");
    await s.calls[1].answer("ready");
    assert.equal(s.ready(), 1);
  }
});

test("a phone hears nothing about an installation, and a closed window hears nothing at all", async () => {
  const phone = opened(false);
  phone.timers.advance(NOTE_AFTER_MS);
  assert.equal(phone.view().note, "Still waiting for an answer.");

  const closed = opened();
  const { length } = closed.views;
  closed.start.dispose();
  await closed.calls[0].answer("ready");
  closed.start.retry();
  closed.timers.advance(LATE_AFTER_MS);
  assert.deepEqual([closed.views.length, closed.ready(), closed.calls.length, closed.timers.pending], [length, 0, 1, 0]);
});

test("the gate shows the reason as text and starts again on Retry", async (t) => {
  const bridge = new FakeBridge();
  const reason = `<img src=x onerror=alert(1)> The log is C:\\Users\\someone\\logs\\desktop.log.`;
  bridge.daemonStatus = { state: "absent", remediation: reason };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  t.after(() => { root.unmount(); document.body.removeChild(container); });
  let ready = 0;
  root.render(createElement(DaemonGate, { bridge, onReady: () => { ready += 1; } }));
  const until = async (what, read) => {
    for (let i = 0; i < 400; i += 1) { const value = read(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 5)); }
    assert.fail(`never: ${what}`);
  };
  const button = await until("Retry", () => container.all((n) => n.nodeName === "BUTTON")[0]);
  assert.match(container.textContent, /^Coordinator unavailable/);
  assert.ok(container.textContent.includes(reason));
  assert.equal(container.all((n) => n.nodeName === "IMG").length, 0);
  assert.equal(button.textContent, "Retry");
  bridge.daemonStatus = { state: "ready", remediation: null };
  click(container, button);
  await until("ready", () => ready === 1);
  await until("the gate is empty", () => container.textContent === "");
});

test("the texts are plain: no dash, no arrow, no word about source code", async () => {
  const s = opened();
  s.timers.advance(LATE_AFTER_MS);
  for (const note of s.views.map((view) => view.note).filter(Boolean)) assert.doesNotMatch(note, /[\u2013\u2014\u2190-\u21ff]|clone|pnpm|checkout/i);
});
