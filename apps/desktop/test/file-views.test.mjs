// KAI-122 lane H (criterion 10): the file-view registry, routing of viewable files to the
// document panel, the paged byte read and its cache, the old-service note, the sandboxed HTML
// frame, and the PDF zoom math. Rendering itself is checked in the demo harness
// (task evidence/lane-h/lane-h-scenarios.mjs); here the pure parts and static markup.
import "./all-features.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chooseView, extensionOf, fileKindFor, isViewerPath, registerFileKind } from "../dist/renderer/viewers/view-registry.js";
import { FILE_KINDS, HTML_KIND, IMAGE_KIND, MARKDOWN_KIND, PDF_KIND } from "../dist/renderer/viewers/file-kinds.js";
import { documentParams, parseParams } from "../dist/renderer/workbench/panels.js";
import { BYTES_PAGE, decodeBase64, readWholeBytes } from "../dist/renderer/api/files.js";
import { BYTES_CACHE_ENTRIES, bytesCacheSize, bytesStateOf, clearBytesCache, dataUrl, formatSize, loadBytes } from "../dist/renderer/viewers/file-bytes.js";
import { isMissingService, ServiceNote } from "../dist/renderer/viewers/service-note.js";
import { HTML_FRAME_CSP, HtmlFrame, HtmlView, sandboxedDocument } from "../dist/renderer/viewers/HtmlView.js";
import { BytesStatus } from "../dist/renderer/viewers/ImageView.js";
import { fitScale, PDF_CSS_UNITS, stepZoom } from "../dist/renderer/viewers/PdfView.js";
import { DocumentPanel, documentKind } from "../dist/renderer/viewers/DocumentPanel.js";
import { SourceView } from "../dist/renderer/viewers/SourceView.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { BridgeContext } from "../dist/renderer/bridge.js";
import { FakeBridge } from "./fake-bridge.mjs";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

const TASK = { kind: "task", task_id: "t1" };
const WS = { kind: "workspace", agent_id: "a1" };

test("registry: built-in kinds claim their extensions, case-insensitively, with their views in switch order", () => {
  assert.deepEqual(FILE_KINDS.map((k) => k.id), ["markdown", "html", "image", "pdf", "latex"]);
  const views = (p) => fileKindFor(p)?.views.map((v) => v.label);
  assert.deepEqual(views("plan.md"), ["Rendered", "Source"]);
  assert.deepEqual(views("site/index.HTML"), ["Rendered", "Source"]);
  assert.deepEqual(views("a/page.htm"), ["Rendered", "Source"]);
  for (const p of ["s.png", "s.JPG", "s.jpeg", "s.gif", "s.webp", "icon.svg"]) assert.deepEqual(views(p), ["Image", "Info"], p);
  assert.deepEqual(views("report.pdf"), ["PDF", "Info"]);
  for (const p of ["main.ts", "Makefile", ".png", "dir.png/file", "archive.zip"]) assert.equal(fileKindFor(p), null, p);
  assert.equal(isViewerPath("x.pdf"), true);
  assert.equal(isViewerPath("x.txt"), false);
  assert.equal(extensionOf("a.b/c.Tar.GZ"), "gz");
  assert.equal(extensionOf(".bashrc"), "");
});

test("registry: the chosen view falls back to the kind's default; a later kind takes an extension over (lane I's seam)", () => {
  assert.equal(chooseView(IMAGE_KIND, "info").id, "info");
  assert.equal(chooseView(IMAGE_KIND, "source").id, "image", "a view the kind lacks falls back");
  assert.equal(chooseView(PDF_KIND, null).id, "pdf");
  const Stub = () => null;
  const latex = { id: "latex", label: "LaTeX", extensions: ["tex"], views: [{ id: "pdf", label: "PDF", Component: Stub }, { id: "source", label: "Source", Component: Stub }, { id: "log", label: "Log", Component: Stub }], defaultView: "pdf" };
  registerFileKind(latex);
  assert.equal(fileKindFor("paper/main.tex"), latex);
  assert.deepEqual(documentParams(TASK, "paper/main.tex"), { kind: "document", root: TASK, path: "paper/main.tex" });
  assert.throws(() => registerFileKind({ id: "empty", label: "Empty", extensions: ["zz"], views: [] }), /no views/);
  assert.equal(fileKindFor("x.zz"), null);
});

test("routing: viewable files open the document panel; workspace HTML mockups keep the editor (KAI-137); code opens the editor", () => {
  for (const p of ["evidence/shot.png", "evidence/report.pdf", "evidence/diagram.svg", "plan.md", "evidence/report.html"]) {
    assert.deepEqual(documentParams(TASK, p), { kind: "document", root: TASK, path: p }, p);
  }
  assert.deepEqual(documentParams(WS, "docs/shot.png"), { kind: "document", root: WS, path: "docs/shot.png" });
  assert.deepEqual(documentParams(WS, "mockup.html"), { kind: "editor", root: WS, path: "mockup.html" });
  assert.deepEqual(documentParams(TASK, "src/main.ts"), { kind: "editor", root: TASK, path: "src/main.ts" });
  // Restored layouts: a document panel for any viewable path parses; one for code does not.
  assert.notEqual(parseParams("document", { root: TASK, path: "evidence/shot.png" }), null);
  assert.notEqual(parseParams("document", { root: TASK, path: "a.pdf" }), null);
  assert.equal(parseParams("document", { root: TASK, path: "main.ts" }), null);
});

function controllerSetup() {
  const tasks = new Map([["a1", "t1"]]);
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), timers: new FakeTimers(), writeDelayMs: 500, taskForAgent: (id) => tasks.get(id) ?? null, initialAgentId: "a1" });
  const surface = new FakeSurface();
  return { controller, surface };
}

test("controller: task-folder HTML stays in Review's file column; from Prototype it switches to Review; workspace mockups still go to Prototype", async () => {
  const { controller, surface } = controllerSetup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.openDocument(TASK, "evidence/report.html");
  await settle();
  assert.equal(controller.current.mode, "review");
  assert.ok(surface.ids().includes("document:task:t1:evidence/report.html"), JSON.stringify(surface.ids()));
  controller.openDocument(TASK, "evidence/shot.png");
  await settle();
  assert.equal(controller.current.mode, "review");
  assert.ok(surface.ids().includes("document:task:t1:evidence/shot.png"));
  controller.setMode("prototype");
  await settle();
  controller.openDocument(TASK, "evidence/report.pdf");
  await settle();
  assert.equal(controller.current.mode, "review", "a PDF belongs to Review");
  controller.openDocument(WS, "mockup.html");
  await settle();
  assert.equal(controller.current.mode, "prototype", "an agent's mockup still opens with its canvas");
  controller.dispose();
});

/** A fake file.read_bytes over `bytes`, paging as kairosd does. `revisions` can change between calls. */
function bytesBridge(bytes, { media = "image/png", revisions = () => "sha256:aa", tooLarge = false } = {}) {
  const bridge = new FakeBridge();
  bridge.on("file.read_bytes", (body) => {
    const offset = body.offset ?? 0;
    const length = Math.min(body.length ?? BYTES_PAGE, BYTES_PAGE);
    const current = typeof bytes === "function" ? bytes() : bytes;
    if (tooLarge) return { path: body.path, size: 30_000_000, offset: 0, length: 0, data_base64: "", media_type: media, disk_revision: null, mtime_ms: 1, eof: true, too_large: true };
    const page = current.subarray(Math.min(offset, current.length), Math.min(current.length, offset + length));
    return { path: body.path, size: current.length, offset: Math.min(offset, current.length), length: page.length, data_base64: Buffer.from(page).toString("base64"), media_type: media, disk_revision: revisions(), mtime_ms: 1, eof: offset + page.length >= current.length, too_large: false };
  });
  return bridge;
}
const sample = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 13 + 5) & 0xff);

test("readWholeBytes: pages a file into one array, sends at most one page per call, and stops at eof", async () => {
  const bytes = sample(BYTES_PAGE * 2 + 321);
  const bridge = bytesBridge(bytes);
  const file = await readWholeBytes(bridge, TASK, "evidence/shot.png");
  assert.deepEqual([file.size, file.media_type, file.too_large, file.disk_revision], [bytes.length, "image/png", false, "sha256:aa"]);
  assert.ok(Buffer.from(file.data).equals(Buffer.from(bytes)));
  const calls = bridge.callsOf("file.read_bytes");
  assert.deepEqual(calls.map((c) => c.body.offset ?? 0), [0, BYTES_PAGE, BYTES_PAGE * 2]);
  assert.ok(calls.every((c) => (c.body.length ?? BYTES_PAGE) <= BYTES_PAGE));
  const empty = await readWholeBytes(bytesBridge(new Uint8Array(0)), TASK, "e.png");
  assert.equal(empty.data.length, 0);
});

test("readWholeBytes: a revision change mid-read restarts; one that never settles fails; too_large reads nothing", async () => {
  let n = 0;
  const changing = bytesBridge(sample(BYTES_PAGE + 10), { revisions: () => (n++ === 1 ? "sha256:bb" : "sha256:cc") });
  const file = await readWholeBytes(changing, TASK, "x.png");
  assert.equal(file.disk_revision, "sha256:cc");
  assert.equal(changing.callsOf("file.read_bytes").length, 4, "page 1, a changed page 2, then a clean pass");
  let m = 0;
  const restless = bytesBridge(sample(BYTES_PAGE + 10), { revisions: () => `sha256:${m++}` });
  await assert.rejects(readWholeBytes(restless, TASK, "x.png"), (e) => e.code === "E_REVISION_CONFLICT");
  const big = bytesBridge(sample(10), { tooLarge: true, media: "application/pdf" });
  const answer = await readWholeBytes(big, TASK, "huge.pdf");
  assert.deepEqual([answer.too_large, answer.data, answer.size], [true, null, 30_000_000]);
  assert.equal(big.callsOf("file.read_bytes").length, 1);
  const capped = await readWholeBytes(bytesBridge(sample(5000)), TASK, "x.png", { maxBytes: 1000 });
  assert.equal(capped.too_large, true, "a caller's lower cap also answers too_large");
});

test("decodeBase64 and dataUrl round-trip bytes; formatSize is short", () => {
  const bytes = sample(70_000);
  assert.ok(Buffer.from(decodeBase64(Buffer.from(bytes).toString("base64"))).equals(Buffer.from(bytes)));
  const url = dataUrl("image/png", bytes);
  assert.ok(url.startsWith("data:image/png;base64,"));
  assert.ok(Buffer.from(url.slice(22), "base64").equals(Buffer.from(bytes)));
  assert.deepEqual([formatSize(512), formatSize(2048), formatSize(3 * 1024 * 1024)], ["512 B", "2.0 KB", "3.0 MB"]);
});

test("loadBytes: one read per revision, a new revision reads again, failures are not cached, the cache is bounded", async () => {
  clearBytesCache();
  const bridge = bytesBridge(sample(1000));
  const a = await loadBytes(bridge, TASK, "a.png", "sha256:aa");
  const again = await loadBytes(bridge, TASK, "a.png", "sha256:aa");
  assert.equal(a, again);
  assert.equal(bridge.callsOf("file.read_bytes").length, 1);
  await loadBytes(bridge, TASK, "a.png", "sha256:new");
  assert.equal(bridge.callsOf("file.read_bytes").length, 2);
  const failing = new FakeBridge();
  failing.on("file.read_bytes", () => Object.assign(new Error("boom"), { code: "E_IO" }));
  await assert.rejects(loadBytes(failing, TASK, "b.png", "r"));
  await settle();
  await assert.rejects(loadBytes(failing, TASK, "b.png", "r"));
  assert.equal(failing.callsOf("file.read_bytes").length, 2, "a failed read is retried, not cached");
  for (let i = 0; i < BYTES_CACHE_ENTRIES + 4; i += 1) await loadBytes(bridge, TASK, `f${i}.png`, "r");
  assert.ok(bytesCacheSize() <= BYTES_CACHE_ENTRIES, `cache holds ${bytesCacheSize()}`);
  clearBytesCache();
});

test("an older kairosd (E_UNKNOWN_TYPE) or an older relay (E_IPC_DENIED) reads as a missing service, with a quiet note", () => {
  assert.equal(isMissingService({ code: "E_UNKNOWN_TYPE", message: "unknown request type file.read_bytes" }), true);
  assert.equal(isMissingService({ code: "E_IPC_DENIED", message: "file.read_bytes is not on the desktop allowlist" }), true);
  assert.equal(isMissingService(new Error("E_UNKNOWN_TYPE: unknown request type")), true);
  assert.equal(isMissingService({ code: "E_NOT_FOUND", message: "gone" }), false);
  assert.deepEqual(bytesStateOf({ code: "E_UNKNOWN_TYPE", message: "x" }), { phase: "unsupported" });
  assert.deepEqual(bytesStateOf({ code: "E_IO", message: "disk" }), { phase: "error", message: "disk" });
  const note = renderToStaticMarkup(createElement(ServiceNote, { what: "This image" }));
  assert.match(note, /This image needs the updated Kairos service/);
  const status = (state) => renderToStaticMarkup(createElement(BytesStatus, { state, path: "a.png", what: "This image" }));
  assert.match(status({ phase: "unsupported" }), /needs the updated Kairos service/);
  assert.match(status({ phase: "too_large", size: 30 * 1024 * 1024 }), /too large to preview \(30\.0 MB\)/);
  assert.match(status({ phase: "error", message: "E_IO: disk" }), /Could not read a\.png.*E_IO: disk/);
  assert.match(status({ phase: "loading" }), /Loading a\.png/);
});

test("HTML renders in an iframe with an empty sandbox and its own CSP; no scripts, forms, popups or same-origin", () => {
  const doc = sandboxedDocument("<h1>Hi</h1><script>alert(1)</script>");
  assert.ok(doc.startsWith(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${HTML_FRAME_CSP}">`));
  assert.match(HTML_FRAME_CSP, /^default-src 'none';/);
  assert.doesNotMatch(HTML_FRAME_CSP, /script-src|https?:/);
  const frame = renderToStaticMarkup(createElement(HtmlFrame, { html: "<p>x</p>", title: "r.html" }));
  assert.match(frame, /<iframe class="viewer-html-frame" title="r.html" sandbox="" referrerPolicy="no-referrer" srcDoc=|<iframe class="viewer-html-frame" title="r.html" sandbox="" referrerpolicy="no-referrer" srcdoc=/i);
  assert.doesNotMatch(frame, /allow-/);
  const read = { path: "r.html", tier: "full", encoding: "utf-8", eol: "lf", text: "<p>hello</p>", bytes: 12, disk_revision: "sha256:1", truncated: false, long_lines: false };
  const view = renderToStaticMarkup(createElement(HtmlView, { bridge: new FakeBridge(), root: TASK, path: "r.html", read, visible: true }));
  assert.match(view, /Sandboxed: scripts, forms, and network loads are off/);
  assert.match(view, /&lt;p&gt;hello&lt;\/p&gt;/, "the page goes in srcdoc, escaped");
  const source = renderToStaticMarkup(createElement(SourceView, { bridge: new FakeBridge(), root: TASK, path: "r.html", read, visible: true }));
  assert.match(source, /<pre class="viewer-doc-source">&lt;p&gt;hello&lt;\/p&gt;<\/pre>/);
  const binary = renderToStaticMarkup(createElement(HtmlView, { bridge: new FakeBridge(), root: TASK, path: "r.html", read: { ...read, tier: "binary", text: null }, visible: true }));
  assert.match(binary, /cannot render as HTML/);
});

test("PDF zoom: fit-width scale from the pane and the widest page; zoom steps up and down and clamp", () => {
  const scale = fitScale(936, 612);
  assert.ok(Math.abs(612 * PDF_CSS_UNITS * scale - (936 - 32)) < 1e-6);
  assert.equal(fitScale(0, 612), 1);
  assert.equal(fitScale(800, 0), 1);
  assert.equal(stepZoom(1, 1), 1.25);
  assert.equal(stepZoom(1.11, 1), 1.25);
  assert.equal(stepZoom(1.11, -1), 1);
  assert.equal(stepZoom(3, 1), 3);
  assert.equal(stepZoom(0.5, -1), 0.5);
});

test("the document panel's header lists the kind's views; an unregistered restored path reads as Markdown", () => {
  const render = (path) => renderToStaticMarkup(createElement(BridgeContext.Provider, { value: new FakeBridge() }, createElement(DocumentPanel, { root: TASK, path, visible: false })));
  const buttons = (html) => [...html.matchAll(/<button type="button" aria-pressed="(true|false)">([^<]+)<\/button>/g)].map((m) => `${m[2]}${m[1] === "true" ? "*" : ""}`);
  assert.deepEqual(buttons(render("evidence/shot.png")), ["Image*", "Info"]);
  assert.deepEqual(buttons(render("evidence/report.pdf")), ["PDF*", "Info"]);
  assert.deepEqual(buttons(render("evidence/report.html")), ["Rendered*", "Source"]);
  assert.deepEqual(buttons(render("plan.md")), ["Rendered*", "Source"]);
  assert.match(render("evidence/shot.png"), /data-kind="image" data-view="image"/);
  assert.match(render("evidence/shot.png"), /aria-label="Image view"/);
  assert.equal(documentKind("notes.unknownext"), MARKDOWN_KIND);
  assert.equal(documentKind("x.HTM"), HTML_KIND);
});

test("evidence thumbnails: only small raster images, two reads at a time, cached, and off after an old service answers", async () => {
  const { wantsThumb, limiter, thumbSource, thumbCacheSize, THUMB_MAX_BYTES } = await import("../dist/renderer/viewers/evidence-thumbs.js");
  assert.equal(wantsThumb("evidence/a.png", 1000), true);
  assert.equal(wantsThumb("evidence/a.JPG", 1000), true);
  assert.equal(wantsThumb("evidence/a.svg", 1000), false, "SVG keeps its icon");
  assert.equal(wantsThumb("evidence/a.png", THUMB_MAX_BYTES + 1), false);
  assert.equal(wantsThumb("evidence/a.png", null), false);
  assert.equal(wantsThumb("evidence/a.pdf", 1000), false);
  // The limiter never runs more than its limit.
  const run = limiter(2);
  let live = 0, peak = 0;
  await Promise.all(Array.from({ length: 7 }, () => run(async () => { live += 1; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live -= 1; })));
  assert.equal(peak, 2);
  // A source shrinks through the injected function and caches by path, size and mtime.
  const bridge = bytesBridge(sample(3000));
  const shrunk = [];
  const source = thumbSource(bridge, TASK, { shrinkImage: async (url) => { shrunk.push(url.slice(0, 22)); return "data:image/png;base64,THUMB"; } });
  assert.equal(await source("evidence/a.png", 3000, 7), "data:image/png;base64,THUMB");
  assert.equal(await source("evidence/a.png", 3000, 7), "data:image/png;base64,THUMB");
  assert.equal(bridge.callsOf("file.read_bytes").length, 1, "the second ask is a cache hit");
  assert.deepEqual(shrunk, ["data:image/png;base64,"]);
  assert.equal(await source("evidence/big.png", THUMB_MAX_BYTES + 1, 7), null);
  assert.ok(thumbCacheSize() >= 1);
  // An older kairosd: the first answer turns the source off, so 40 rows cost one refused call.
  const old = new FakeBridge();
  const off = thumbSource(old, TASK, { shrinkImage: async () => "x" });
  assert.equal(await off("evidence/b.png", 10, 1), null);
  assert.equal(await off("evidence/c.png", 10, 1), null);
  assert.equal(old.callsOf("file.read_bytes").length, 1);
});
