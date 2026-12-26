// KWB-18 through a real kairosd that believes it runs on Windows (DaemonOptions.platform): the refusals
// reach a client over the strict protocol, the hello names the system, QChat keeps only the App
// assistant, and nothing that is switched off starts by itself, even with settings and remote access a
// Mac left behind in the same data folder. Then the same folder where every part is on: everything answers again.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { offReason } from "@kairos/domain/platform-features";
import { ksp } from "@kairos/ksp";
import { startDaemon } from "../dist/daemon.js";
import { socketPath } from "./helpers.mjs";
import { cmd, fakeAdapter, ownSupport } from "./remote-helpers.mjs";

const said = (feature) => offReason(feature, "win32");
/** A system where every part is on: this one, or Linux when the test itself runs on Windows. */
const ALL_ON = process.platform === "win32" ? "linux" : process.platform;

/** A kairosd over `support` and one strict desktop and one strict CLI connection. */
async function boot(support, options = {}) {
  const lines = [];
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: (line) => lines.push(line),
    testReports: { timers: false, resultsRoot: null }, testSchedules: { timers: false }, testQChat: { timers: false, resolve: () => null }, remoteProbe: async () => null, ...options,
  });
  const token = readFileSync(join(support, "run", "ksp.token"), "utf8");
  const connections = [];
  const connect = async (role) => {
    const c = await ksp.KspClient.connect(socketPath(support), { strict: true, timeoutMs: 30_000 });
    const hello = await c.hello({ token, role, capabilities: [] });
    assert.equal(hello.ok, true, JSON.stringify(hello.error));
    connections.push(c);
    return { c, hello: hello.body, ok: async (type, body) => {
      const answer = await c.request(type, body);
      assert.equal(answer.ok, true, `${type}: ${JSON.stringify(answer.error)}`);
      return answer.body;
    }, refused: async (type, body, feature) => {
      const answer = await c.request(type, body);
      assert.equal(answer.ok, false, `${type} must be refused`);
      assert.equal(answer.error.code, "E_REFUSED", `${type}: ${JSON.stringify(answer.error)}`);
      assert.equal(answer.error.message, said(feature), type);
      assert.deepEqual(answer.error.details, { reason: "switched_off", feature, platform: "windows" });
    } };
  };
  return { daemon, lines, connect, events: () => lines.map((line) => JSON.parse(line)), stop: async () => { for (const c of connections) c.close(); daemon.stop(); await daemon.stopped; } };
}

test("a kairosd on Windows refuses what is switched off and starts none of it by itself", { timeout: 180_000 }, async (t) => {
  const support = ownSupport();
  t.after(() => rmSync(dirname(support), { recursive: true, force: true }));

  // The folder first runs where everything is on: remote access is turned on and stays saved as on.
  const before = fakeAdapter();
  const first = await boot(support, { platform: ALL_ON, remoteAdapter: before.adapter });
  let projectId;
  try {
    const desk = await first.connect("desktop");
    projectId = (await desk.ok("project.create", cmd({ name: "Wire" }))).project_id;
    assert.equal((await desk.ok("remote.configure", cmd({ enabled: true }))).enabled, true);
    assert.equal(before.s.sessions.length, 1, "remote access runs before the move");
    assert.equal((await desk.ok("qchat.get", {})).active_tab_id, "orchestrator");
    assert.ok(Array.isArray((await desk.ok("vault.list", { project_id: projectId })).entries));
  } finally { await first.stop(); }
  writeFileSync(join(support, "settings.json"), JSON.stringify({ "qchat.orchestrator.watch": true, "notify.imessage.to": "+15555550123" }));

  // The same folder on Windows.
  const after = fakeAdapter();
  let adapterAsked = 0;
  const win = await boot(support, { platform: "win32", remoteAdapter: async () => { adapterAsked += 1; return after.adapter(); } });
  try {
    const desk = await win.connect("desktop");
    const cli = await win.connect("cli");
    assert.equal(desk.hello.host_os, "windows", "clients learn which system the services run on");
    for (const c of [desk, cli]) {
      await c.refused("vault.list", { project_id: projectId }, "vault");
      await c.refused("canvas.list", {}, "canvas");
      await c.refused("remote.status", {}, "remote_access");
      await c.refused("sync.status", {}, "sync");
      await c.refused("peer.list", {}, "sync");
      await c.refused("node.status", { node: "build-2" }, "nodes");
      await c.refused("capacity.get", { node: "build-2" }, "nodes");
      await c.refused("qchat.send", cmd({ conversation: "tab:orchestrator", text: "Hello" }), "orchestrator_chat");
      await c.refused("qchat.send", cmd({ conversation: `project:${projectId}`, text: "Hello" }), "orchestrator_chat");
      await c.refused("qchat.get", { conversation: `project:${projectId}` }, "orchestrator_chat");
      await c.refused("qchat.tab.select", cmd({ tab_id: "orchestrator" }), "orchestrator_chat");
      await c.refused("settings.update", cmd({ changes: { "notify.imessage.to": "a@example.com" } }), "imessage");
    }
    await cli.refused("remote.configure", cmd({ enabled: true }), "remote_access");
    await cli.refused("schedule.add", cmd({ schedule: { action: "launch", task_id: projectId, title: "x", prompt: "x", provider: "openrouter", fire_at: new Date(Date.now() + 3_600_000).toISOString() } }), "openrouter");

    // QChat keeps the App assistant: its tab is active, the Orchestrator's is not listed, the saved watch is off.
    const chat = await desk.ok("qchat.get", {});
    assert.deepEqual(chat.tabs.map((tab) => tab.mode), ["assistant"]);
    assert.equal(chat.active_tab_id, "main");
    assert.equal(chat.mode, "assistant");
    assert.equal(chat.orchestrator.watch, false);
    // Other computers: only this one, with the reason, and Tailscale was never run.
    const devices = await desk.ok("launch.devices", { max_age_ms: 0 });
    assert.equal(devices.tailscale.note, said("sync"));
    assert.deepEqual(devices.devices.map((d) => d.self), [true]);
    // What the Mac left behind can be cleared.
    assert.equal((await desk.ok("settings.update", cmd({ changes: { "notify.imessage.to": null, "qchat.orchestrator.watch": false } }))).settings["notify.imessage.to"], null);
    assert.equal((await desk.ok("capacity.get", {})).live_agent_count, 0, "this computer's own load still shows");

    assert.equal(adapterAsked, 0, "remote access saved as on was not started");
    assert.equal(after.s.sessions.length, 0);
    const refusals = win.events().filter((e) => e.event === "feature.refused");
    assert.ok(refusals.some((e) => e.type === "vault.list" && e.feature === "vault"), "a refusal is in the log");
    assert.ok(!JSON.stringify(refusals).includes("a@example.com"), "without what the request carried");
  } finally { await win.stop(); }

  // Back where everything is on, nothing was lost.
  const back = await boot(support, { platform: ALL_ON, remoteAdapter: fakeAdapter().adapter });
  try {
    const desk = await back.connect("desktop");
    assert.deepEqual((await desk.ok("qchat.get", {})).tabs.map((tab) => tab.mode), ["orchestrator", "assistant"]);
    assert.ok(Array.isArray((await desk.ok("vault.list", { project_id: projectId })).entries));
    assert.equal(back.events().some((e) => e.event === "feature.refused"), false);
  } finally { await back.stop(); }
});
