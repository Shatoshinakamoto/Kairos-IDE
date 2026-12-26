// M19 canvas panel (KAI-116, docs/modules/m19-canvas.md section 5): the panel's KSP calls are
// valid against the strict v1 schemas, Save and Finish uploads the editor's export in chunks that
// hash to what canvas.feedback names, the preview fits its viewport into the stage, the Tauri
// bridge reaches only the four preview_canvas_* commands, and the phone screen reads live data.
import "./all-features.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ksp } from "@kairos/ksp";
import { CanvasPanel, anchorInsert, awaitingCount, defaultAgent, fitPreview, listCanvases, providerOfAgentName, readCanvas, sendCanvas, watchCanvas } from "../dist/renderer/canvas/index.js";
import { tauriHost } from "../dist/renderer/bridge/tauri.js";
import { CALLABLE_TYPES } from "../dist/renderer/bridge/create.js";
import { BridgeContext } from "../dist/renderer/bridge.js";
import { PrototypeScreen } from "../dist/renderer/mobile/PrototypeScreen.js";

const registry = ksp.kspRegistry();
const TASK = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708191";
const KEY = "0123456789ab";
const NOW = "2026-12-02T12:00:00.000Z";

/** A bridge whose ksp.call checks every request body against the registry and answers from a tiny canvas. */
function canvasBridge(html) {
  const calls = [];
  const bytes = Buffer.from(html, "utf8");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const uploads = new Map();
  const session = (extra = {}) => ({ key: KEY, file: "/w/login.html", task_id: TASK, task_key: "PROTO-1", title: "Login", viewport: "mobile", status: "open", ended_by: null, created_at: NOW, updated_at: NOW, revision: 3, chat: [], pending: [], feedback_counter: 0, delivered_through: 0, agent_name: "Codex", activity: null, library: null, presence: "listening", ...extra });
  const answer = (type, body) => {
    switch (type) {
      case "canvas.list": return { sessions: [{ key: KEY, file: "/w/login.html", task_id: TASK, task_key: "PROTO-1", title: "Login", status: "open", pending: 0, presence: "listening", viewer: "visible", revision: 3, updated_at: NOW }] };
      case "canvas.get": return { session: session() };
      case "canvas.read": {
        const page = bytes.subarray(body.offset ?? 0, (body.offset ?? 0) + 147_456);
        return { data_base64: page.toString("base64"), offset: body.offset ?? 0, length: page.length, size: bytes.length, sha256: sha, mtime_ms: 1 };
      }
      case "canvas.watch": return { changed: false, session: session(), artifact: { sha256: sha, size: bytes.length, mtime_ms: 1 } };
      case "canvas.upload": {
        const chunks = uploads.get(body.upload_id) ?? [];
        chunks[body.index] = Buffer.from(body.data_base64, "base64");
        uploads.set(body.upload_id, chunks);
        return { received: chunks.filter(Boolean).length, count: body.count };
      }
      case "canvas.feedback": {
        const joined = Buffer.concat(uploads.get(body.upload?.upload_id) ?? []);
        return { session: session({ status: body.items.some((i) => i.kind === "finish") ? "ended" : "feedback", revision: 4, chat: [{ role: "user", kind: body.items[0].kind, text: "x", at: NOW }] }), items: [], receipt: { command_id: body.command_id, status: "applied", journal_seq: 1 }, joined };
      }
      default: throw new Error(`unexpected ${type}`);
    }
  };
  const bridge = {
    ksp: {
      call: async (type, body) => {
        assert.ok(CALLABLE_TYPES.has(type), `${type} is on the desktop allowlist`);
        const violation = registry.validateBody(type, "request", body);
        assert.equal(violation, null, `${type} request: ${JSON.stringify(violation)}`);
        const out = answer(type, body);
        calls.push({ type, body, out });
        return out;
      },
    },
  };
  return { bridge, calls, sha };
}

test("M19-C5: the panel's list, read, watch, upload, and feedback bodies match the strict schemas", async () => {
  const html = `<!doctype html><title>t</title>${"<p>é".repeat(80_000)}`;
  const { bridge, calls, sha } = canvasBridge(html);
  const [summary] = await listCanvases(bridge);
  assert.equal(summary.key, KEY);
  const page = await readCanvas(bridge, summary);
  assert.equal(page.html, html, "a mockup larger than one page is paged in whole");
  assert.equal(page.sha256, sha);
  assert.ok(calls.filter((c) => c.type === "canvas.read").length >= 3);
  const watched = await watchCanvas(bridge, summary, 3, sha);
  assert.equal(watched.artifactSha, sha);
  assert.equal(calls.at(-1).body.wait_ms, 8_000, "a watch parks under the bridge's 10 s request timeout");

  const edits = [{ kind: "text", selector: "h1", before: "a", after: "b" }];
  const exported = { html: html.replace("<title>t", "<title>u"), edits };
  const done = await sendCanvas(bridge, summary, { kind: "finish", text: " ship it ", exported, viewport: { preset: "mobile", width: 393, height: 852 } });
  assert.equal(done.status, "ended");
  const feedback = calls.find((c) => c.type === "canvas.feedback");
  const raw = Buffer.from(JSON.stringify(exported), "utf8");
  assert.deepEqual(feedback.body.upload.bytes, raw.length);
  assert.equal(feedback.body.upload.sha256, createHash("sha256").update(raw).digest("hex"));
  assert.ok(feedback.out.joined.equals(raw), "the chunks reassemble to the export");
  assert.deepEqual(feedback.body.items, [{ kind: "finish", text: "ship it", edits, viewport: { preset: "mobile", width: 393, height: 852 } }]);
  assert.ok(calls.filter((c) => c.type === "canvas.upload").every((c) => Buffer.from(c.body.data_base64, "base64").length <= 147_456));
});

test("M19-C6: a viewport larger than the stage is scaled to fit and centered; desktop fills the stage", () => {
  const stage = { x: 10, y: 20, width: 600, height: 400 };
  assert.deepEqual(fitPreview({ preset: "desktop", width: 1440, height: 900 }, stage), { ...stage, zoom: 1 });
  const phone = fitPreview({ preset: "mobile", width: 393, height: 852 }, stage);
  assert.equal(phone.height, 400);
  assert.ok(Math.abs(phone.zoom - 400 / 852) < 1e-9);
  assert.equal(phone.x, Math.round(10 + (600 - phone.width) / 2));
  const small = fitPreview({ preset: "custom", width: 200, height: 100 }, stage);
  assert.deepEqual(small, { x: 210, y: 170, width: 200, height: 100, zoom: 1 }, "never scaled up");
  assert.ok(fitPreview({ preset: "custom", width: 20_000, height: 20_000 }, { x: 0, y: 0, width: 1, height: 1 }).zoom >= 0.05);
});

test("the Tauri bridge's preview host calls only the four canvas commands and relays only object messages", async () => {
  const calls = [];
  const channels = [];
  const core = {
    channel: () => { const c = { onmessage: () => {} }; channels.push(c); return c; },
    invoke: async (cmd, args) => { calls.push({ cmd, args }); },
  };
  const host = tauriHost(core, { ChannelTransport: class {}, KspClientCore: class {} });
  const got = [];
  const bounds = { x: 1, y: 2, width: 3, height: 4, zoom: 1 };
  await host.preview.show(KEY, "<h1>x</h1>", bounds, (m) => got.push(m));
  await host.preview.place(bounds, false);
  await host.preview.send(KEY, { type: "uc:undo" });
  await host.preview.hide(KEY);
  assert.deepEqual(calls.map((c) => c.cmd), ["preview_canvas_show", "preview_canvas_bounds", "preview_canvas_send", "preview_canvas_hide"]);
  assert.deepEqual(Object.keys(calls[0].args).sort(), ["bounds", "channel", "html", "key"]);
  assert.equal(calls[0].args.channel, channels[0]);
  channels[0].onmessage({ type: "uc:edits", edits: [] });
  channels[0].onmessage(new ArrayBuffer(4));
  channels[0].onmessage([1, 2]);
  assert.deepEqual(got, [{ type: "uc:edits", edits: [] }]);
  for (const type of ["canvas.open", "canvas.ack", "canvas.reply", "canvas.typing"]) assert.equal(CALLABLE_TYPES.has(type), false, `${type} is the agent's side`);
});

test("without a preview surface the panel never puts agent HTML in the workbench outside an empty sandbox", () => {
  const { bridge } = canvasBridge("<h1>x</h1>");
  const html = renderToStaticMarkup(createElement(BridgeContext.Provider, { value: bridge }, createElement(CanvasPanel, { visible: true })));
  assert.match(html, /class="cv-panel"/);
  assert.doesNotMatch(html, /<h1>x<\/h1>/, "the mockup is never inlined into the workbench DOM");
  assert.doesNotMatch(html, /<iframe(?![^>]*sandbox="")/, "any frame is fully sandboxed");
});

test("the phone screen is live: it loads canvases through the bridge, with no draft banner", () => {
  const { bridge } = canvasBridge("<h1>x</h1>");
  const html = renderToStaticMarkup(createElement(PrototypeScreen, { sessions: [], actionsEnabled: true, bridge }));
  assert.match(html, /Loading canvases/);
  assert.doesNotMatch(html, /Draft ·/);
  const demo = renderToStaticMarkup(createElement(PrototypeScreen, { sessions: [{ key: "k", title: "Demo", path: "p", state: "awaiting", updatedAt: NOW, html: "<p>d</p>" }], actionsEnabled: false }));
  assert.match(demo, /<iframe[^>]*sandbox=""/);
  assert.match(demo, /Demo data: sending is off/);
});
test("awaitingCount counts only canvases whose agent is parked awaiting the user", () => {
  const s = (presence, status = "open") => ({ presence, status });
  assert.equal(awaitingCount([s("listening"), s("listening"), s("waiting"), s("thinking"), s("queued"), s("listening", "ended")]), 2);
  assert.equal(awaitingCount([]), 0);
});

test("anchorInsert types the picked element's label as the chat shows it", () => {
  assert.equal(anchorInsert({ selector: "#login", tag: "button", snippet: "Log in" }), "[Log in] ");
  assert.equal(anchorInsert({ selector: "div.hero > h1", tag: "h1", snippet: "" }), "[div.hero > h1] ");
  assert.equal(anchorInsert({ selector: "#x", tag: "div", snippet: " ".repeat(3) }), "[#x] ");
  assert.equal([...anchorInsert({ selector: "#x", tag: "div", snippet: "y".repeat(200) })].length, 83, "the label is clipped at 80 characters");
});

test("the agent column preselects the provider the canvas's agent_name names, else the task's lead agent", () => {
  assert.equal(providerOfAgentName("Claude Code"), "claude");
  assert.equal(providerOfAgentName("Codex"), "codex");
  assert.equal(providerOfAgentName(null), null);
  const agent = (id, provider, live) => ({ agent_id: id, provider, runtime: live ? { session_id: "s", runtime_epoch: 1 } : null, status: null });
  assert.equal(defaultAgent([agent("a1", "codex", true), agent("a2", "claude", false)], "Claude Code"), "a2", "the agent that created the session first");
  assert.equal(defaultAgent([agent("a1", "codex", true), agent("a2", "claude", false)], "Agent"), "a1", "no provider match: the lead agent");
  assert.equal(defaultAgent([], "Codex"), null);
});

test("KAI-144: selection inspector offers group transforms and Focus Queue style controls", async () => {
  const { SelectionInspector, colorHex } = await import("../dist/renderer/canvas/SelectionInspector.js");
  assert.equal(colorHex("rgb(18, 52, 86)"), "#123456");
  assert.equal(colorHex("rgba(255, 0, 16, 0.5)"), "#ff0010");
  assert.equal(colorHex("transparent"), "#000000");
  const selection = { selector: "#a", tag: "div", snippet: "A", count: 2, grouped: true, size: { width: 300, height: 80 }, styles: [{ property: "font-size", value: "24px" }, { property: "color", value: "rgb(18, 52, 86)" }] };
  const html = renderToStaticMarkup(createElement(SelectionInspector, { selection, command: () => {} }));
  for (const label of ["Selection inspector", "Width", "Height", "Scale %", "Rotate °", "Text color", "Background color", "Font size", "Font weight", "Text alignment"]) assert.ok(html.includes(label), label);
  assert.match(html, /2 components/);
  assert.match(html, />Group<\/button>/);
  assert.match(html, />Ungroup<\/button>/);
  assert.match(html, /value="#123456"/);
  assert.match(html, /aria-label="Font size"[^>]*value="24"/);
  const empty = renderToStaticMarkup(createElement(SelectionInspector, { selection: null, command: () => {} }));
  assert.match(empty, /fully enclosed/);
  assert.match(empty, /<fieldset disabled=""/);
});


test("KAI-144: a group anchor names every selected component", () => {
  assert.equal(anchorInsert({ selector: "#a", tag: "div", snippet: "A", members: [{ selector: "#a" }, { selector: "#b" }] }), "[2 components: #a, #b] ");
});
