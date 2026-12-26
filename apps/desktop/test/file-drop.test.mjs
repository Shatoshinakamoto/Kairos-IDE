// KAI-174: files dragged onto the workbench from Finder. The Rust shell forwards the drag
// (src-tauri/src/drops.rs, tested in cargo) and serves reads of dropped paths only; these pin the
// renderer half: the router picks the innermost accepting zone under the pointer and highlights
// it, a terminal gets Terminal.app-style escaped paths and a prompt plain ones at the caret, a
// dropped file reads and saves through the shell in kairosd's file API shapes (so the viewers and
// the editor work unchanged), the bridge binds one channel, and dropped documents open where they
// were dropped, Review or Prototype.
import "./all-features.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { DropRouter, DROP_OVER_ATTR, FILE_DRAG_ATTR } from "../dist/renderer/file-drop/router.js";
import { insertAt, insertDrop, promptDropText, promptPath, shellEscapePath, terminalDropText } from "../dist/renderer/file-drop/text.js";
import { clearDroppedCache, droppedRevision, mediaTypeOf, readDroppedBytes, readDroppedText, statDropped, windowText } from "../dist/renderer/api/dropped-files.js";
import { readFile, readWholeBytes, readWholeFile, saveFile, statFiles, listFiles } from "../dist/renderer/api/files.js";
import { tauriDrops } from "../dist/renderer/bridge/tauri.js";
import { documentParams, isDroppedPath, parseParams, panelSpec } from "../dist/renderer/workbench/panels.js";
import { rootKey } from "../dist/renderer/workbench/intents.js";
import { openDroppedFiles, REVIEW_DROP_MAX } from "../dist/renderer/workbench/Workbench.js";
import { rootLabel } from "../dist/renderer/viewers/root-label.js";
import { DraftStore, MemoryStorage } from "../dist/renderer/files/drafts.js";
import { EditorSession } from "../dist/renderer/files/editor-session.js";
import { editorViewsFor } from "../dist/renderer/files/EditorPanel.js";
import { pageKey } from "../dist/renderer/files/PageView.js";
import { takeEditorViewRequest } from "../dist/renderer/files/view-requests.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

// ---- a fake DOM: elements with parents, attributes and boxes ----
function element(name, parent = null) {
  const attrs = new Map();
  return {
    name, parentElement: parent,
    setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k), hasAttribute: (k) => attrs.has(k),
    getBoundingClientRect: () => ({ left: 1, top: 2, width: 30, height: 40 }),
  };
}

function setup() {
  const root = element("html");
  const body = element("body", root);
  const wb = element("wb", body);
  const terminal = element("terminal", wb);
  const canvas = element("canvas", terminal);
  const sheet = element("sheet", body);
  const at = { "10,10": canvas, "50,50": wb, "90,90": sheet, "0,0": body };
  const hit = { elementFromPoint: (x, y) => at[`${x},${y}`] ?? null };
  const shown = [];
  const highlight = { show: (box, label) => shown.push({ box, label }), hide: () => shown.push(null) };
  return { root, body, wb, terminal, canvas, sheet, router: new DropRouter(hit, root, highlight), shown };
}

const FILES = [{ path: "/Users/me/Desktop/Screen Shot.png", name: "Screen Shot.png", kind: "file", size: 11 }];

test("the innermost accepting zone under the pointer takes the drop; a refusing zone passes it out", () => {
  const { router, wb, terminal, sheet, root } = setup();
  const got = [];
  router.register(wb, { label: "View in Review", onDrop: (files) => got.push(["review", files]) });
  let terminalAccepts = true;
  router.register(terminal, { label: "Paste path", accepts: () => terminalAccepts, onDrop: (files) => got.push(["terminal", files]) });
  router.register(sheet, { label: "Add to the prompt", onDrop: (files) => got.push(["sheet", files]) });
  assert.equal(router.zoneAt(10, 10).element, terminal, "the canvas inside the terminal hits the terminal zone");
  assert.equal(router.zoneAt(50, 50).element, wb);
  assert.equal(router.zoneAt(0, 0), null, "no zone: nothing takes it");
  router.handle({ kind: "drop", x: 10, y: 10, files: FILES });
  terminalAccepts = false;
  router.handle({ kind: "drop", x: 10, y: 10, files: FILES });
  router.handle({ kind: "drop", x: 90, y: 90, files: FILES });
  router.handle({ kind: "drop", x: 0, y: 0, files: FILES });
  router.handle({ kind: "drop", x: 90, y: 90, files: [] });
  assert.deepEqual(got.map(([where]) => where), ["terminal", "review", "sheet"]);
  assert.equal(got[0][1], FILES);
  assert.equal(root.hasAttribute(FILE_DRAG_ATTR), false);
});

test("hovering marks one zone at a time with its label and clears on leave, drop, or unregister", () => {
  const { router, wb, terminal, root, shown } = setup();
  router.register(wb, { label: "View in Review", onDrop() {} });
  const off = router.register(terminal, { label: "Paste path into the terminal", onDrop() {} });
  router.handle({ kind: "enter", x: 50, y: 50, count: 1 });
  assert.ok(root.hasAttribute(FILE_DRAG_ATTR), "the window knows a file drag is on");
  assert.ok(wb.hasAttribute(DROP_OVER_ATTR));
  assert.deepEqual(shown.at(-1), { box: { left: 1, top: 2, width: 30, height: 40 }, label: "View in Review" });
  router.handle({ kind: "over", x: 10, y: 10 });
  assert.ok(terminal.hasAttribute(DROP_OVER_ATTR) && !wb.hasAttribute(DROP_OVER_ATTR));
  assert.equal(shown.at(-1).label, "Paste path into the terminal");
  off();
  assert.ok(!terminal.hasAttribute(DROP_OVER_ATTR), "an unmounted zone stops showing");
  router.handle({ kind: "over", x: 0, y: 0 });
  assert.equal(shown.at(-1), null, "no zone under the pointer hides the highlight");
  router.handle({ kind: "over", x: 50, y: 50 });
  router.handle({ kind: "leave" });
  assert.ok(!wb.hasAttribute(DROP_OVER_ATTR) && !root.hasAttribute(FILE_DRAG_ATTR));
  assert.equal(shown.at(-1), null);
});

test("a terminal gets Terminal.app-style escaped paths and a trailing space", () => {
  assert.equal(shellEscapePath("/Users/me/Desktop/Screen Shot 2026-12-08 at 9.41.03 PM.png"), "/Users/me/Desktop/Screen\\ Shot\\ 2026-12-08\\ at\\ 9.41.03\\ PM.png");
  assert.equal(shellEscapePath("/tmp/a(1)&b'c\"d$e`f!g;h|i*j?k[l]{m}#n~o<p>q\\r"), "/tmp/a\\(1\\)\\&b\\'c\\\"d\\$e\\`f\\!g\\;h\\|i\\*j\\?k\\[l\\]\\{m\\}\\#n\\~o\\<p\\>q\\\\r");
  assert.equal(shellEscapePath("/Users/me/Résumé – final.pdf"), "/Users/me/Résumé\\ –\\ final.pdf", "non-ASCII stays as typed");
  assert.equal(shellEscapePath("/tmp/plain-file_1.2+x@y%z,w=v:u"), "/tmp/plain-file_1.2+x@y%z,w=v:u");
  assert.equal(shellEscapePath("/tmp/odd\nname's"), "$'/tmp/odd\\x0aname\\'s'", "control characters use $'…'");
  assert.equal(terminalDropText([{ path: "/a b" }, { path: "/c" }]), "/a\\ b /c ");
  assert.equal(terminalDropText([]), "");
});

test("a prompt gets plain paths, quoted only around whitespace, at the caret with spacing", () => {
  assert.equal(promptPath("/Users/me/shot.png"), "/Users/me/shot.png");
  assert.equal(promptPath("/Users/me/Screen Shot.png"), "\"/Users/me/Screen Shot.png\"");
  assert.equal(promptPath("/tmp/say \"hi\".txt"), "\"/tmp/say \\\"hi\\\".txt\"");
  assert.equal(promptDropText([{ path: "/a" }, { path: "/b c" }]), "/a \"/b c\"");
  assert.deepEqual(insertAt("", 0, 0, "/a"), { value: "/a ", caret: 3 });
  assert.deepEqual(insertAt("look at", 7, 7, "/a"), { value: "look at /a ", caret: 11 });
  assert.deepEqual(insertAt("look at  please", 8, 8, "/a"), { value: "look at /a please", caret: 10 });
  assert.deepEqual(insertAt("fix THIS now", 4, 8, "/a"), { value: "fix /a now", caret: 6 }, "replaces the selection");
  // Without focus a drop appends, whatever the stale selection says.
  assert.deepEqual(insertDrop({ value: "see", selectionStart: 0, selectionEnd: 0, focused: false }, "/a"), { value: "see /a ", caret: 7 });
  assert.deepEqual(insertDrop({ value: "see", selectionStart: 0, selectionEnd: 0, focused: true }, "/a"), { value: "/a see", caret: 3 });
});

// ---- a fake shell holding dropped files ----
function fakeDrops(files) {
  const reads = [];
  const stats = [];
  const host = {
    files,
    onDrag() { return () => {}; },
    async stat(path) {
      stats.push(path);
      const f = host.files[path];
      if (f === undefined) return { path, exists: false, kind: null, size: null, mtime_ms: null };
      if (f === "dir") return { path, exists: true, kind: "dir", size: null, mtime_ms: 5 };
      return { path, exists: true, kind: "file", size: f.bytes.length, mtime_ms: f.mtime ?? 1_700_000_000_123.4 };
    },
    async read(path, offset, length) {
      reads.push([path, offset, length]);
      const f = host.files[path];
      if (f === undefined || f === "dir") throw Object.assign(new Error("E_NOT_DROPPED: drop it again"), { code: "E_NOT_DROPPED" });
      f.onRead?.();
      return f.bytes.slice(offset, offset + Math.min(length, 4 * 1024 * 1024));
    },
    // As drops.rs `write`: only over the version the caller read, or (null) where no file is.
    async write(path, text, expected) {
      host.beforeWrite?.();
      const now = await host.stat(path);
      const holds = expected === null ? !now.exists : now.exists && now.size === expected.size && now.mtime_ms === expected.mtime_ms;
      if (!holds) throw Object.assign(new Error("changed on disk"), { code: "E_REVISION_CONFLICT" });
      writes.push([path, text]);
      host.files[path] = { bytes: new TextEncoder().encode(text), mtime: (now.mtime_ms ?? 1_700_000_000_000) + 1000 };
      return host.stat(path);
    },
  };
  const writes = [];
  return { host, reads, stats, writes };
}
const utf8 = (text) => new TextEncoder().encode(text);
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test("a dropped text file reads like file.read: tier, encoding, line endings, windows on character boundaries", async () => {
  clearDroppedCache();
  const { host, reads } = fakeDrops({
    "/d/notes.md": { bytes: utf8("# Notes\r\nline two\r\n") },
    "/d/bom.txt": { bytes: Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8("hé\nyo")]) },
    "/d/blob.bin": { bytes: Uint8Array.from([1, 0, 2]) },
    "/d/latin1.txt": { bytes: Uint8Array.from([0x63, 0x61, 0x66, 0xe9]) },
  });
  const notes = await readDroppedText(host, "/d/notes.md");
  assert.deepEqual({ ...notes }, {
    path: "/d/notes.md", bytes: 19, disk_revision: "dropped:19:1700000000123", mtime_ms: 1_700_000_000_123.4,
    tier: "full", encoding: "utf-8", eol: "crlf", long_lines: false, text: "# Notes\r\nline two\r\n", offset: 0, length: 19, truncated: false,
  });
  const bom = await readDroppedText(host, "/d/bom.txt");
  assert.equal(bom.encoding, "utf-8-bom");
  assert.equal(bom.text, "hé\nyo", "the BOM is in the window but not the text");
  assert.equal(bom.eol, "lf");
  // A window that would split é (2 bytes at file bytes 4..5) moves to a character boundary.
  const page = await readDroppedText(host, "/d/bom.txt", { offset: 0, length: 5 });
  assert.equal(page.text, "h", "end moves back before the cut character");
  assert.equal(page.truncated, true);
  const next = await readDroppedText(host, "/d/bom.txt", { offset: 5, length: 100 });
  assert.equal(next.offset, 6, "start moves forward past a continuation byte");
  assert.equal(next.text, "\nyo");
  const blob = await readDroppedText(host, "/d/blob.bin");
  assert.equal(blob.tier, "binary");
  assert.equal(blob.text, null);
  const latin = await readDroppedText(host, "/d/latin1.txt");
  assert.equal(latin.encoding, "other");
  assert.equal(latin.text, "caf�", "not UTF-8: lossy text, read-only in the editor");
  // The last three files read stay analyzed (notes.md, read first of four, was let go).
  const before = reads.length;
  await readDroppedText(host, "/d/bom.txt", { offset: 2, length: 3 });
  assert.equal(reads.length, before, "paging a file it already read reads nothing again");
  await readDroppedText(host, "/d/notes.md", { offset: 2, length: 3 });
  assert.equal(reads.length, before + 1, "an evicted file is read once more");
  await assert.rejects(readDroppedText(host, "/d/gone.md"), { code: "E_NOT_FOUND" });
  host.files["/d/folder"] = "dir";
  await assert.rejects(readDroppedText(host, "/d/folder"), { code: "E_INVALID_ARGUMENT" });
});

test("windowText keeps kairosd's alignment rules", () => {
  const bytes = utf8("aé€😀z");
  assert.deepEqual(windowText(bytes, 0, 0, 2, true, true), { text: "a", offset: 0, length: 1 });
  assert.deepEqual(windowText(bytes, 0, 2, 3, true, true), { text: "€", offset: 3, length: 3 });
  assert.deepEqual(windowText(bytes, 0, 6, 1, true, true), { text: "😀", offset: 6, length: 4 }, "a tiny window still makes progress");
  assert.deepEqual(windowText(bytes.subarray(0, 8), 0, 3, 100, true, false), { text: "€", offset: 3, length: 3 }, "a slice that cuts a character drops it");
});

test("a dropped image reads whole like file.read_bytes, sniffed, capped, and re-read when it changes", async () => {
  const { host, stats } = fakeDrops({ "/d/shot.png": { bytes: PNG }, "/d/fake.png": { bytes: utf8("not a png") } });
  const shot = await readDroppedBytes(host, "/d/shot.png");
  assert.equal(shot.media_type, "image/png");
  assert.deepEqual([...shot.data], [...PNG]);
  assert.equal(shot.too_large, false);
  assert.equal(shot.disk_revision, droppedRevision({ size: PNG.length, mtime_ms: 1_700_000_000_123.4 }));
  assert.equal((await readDroppedBytes(host, "/d/fake.png")).media_type, "application/octet-stream", "a renamed file never reaches an image decoder");
  const big = await readDroppedBytes(host, "/d/shot.png", { maxBytes: 4 });
  assert.equal(big.too_large, true);
  assert.equal(big.data, null);
  // Changed between the stat and the read: read again.
  let changes = 1;
  host.files["/d/shot.png"].onRead = () => { if (changes-- > 0) host.files["/d/shot.png"].mtime = 1_800_000_000_000; };
  stats.length = 0;
  const again = await readDroppedBytes(host, "/d/shot.png");
  assert.equal(again.disk_revision, "dropped:11:1800000000000");
  assert.equal(stats.length, 4, "two attempts, each with a stat before and after");
  assert.equal(mediaTypeOf("/x/a.SVG", new Uint8Array()), "image/svg+xml");
  assert.equal(mediaTypeOf("/x/doc.pdf", utf8("junk%PDF-1.7")), "application/pdf");
  assert.equal(mediaTypeOf("/x/readme", PNG), "application/octet-stream");
});

test("file API calls on the dropped root go to the shell, never to kairosd", async () => {
  clearDroppedCache();
  const { host } = fakeDrops({ "/Users/me/plan.md": { bytes: utf8("# Plan\n") }, "/Users/me/shot.png": { bytes: PNG } });
  const kspCalls = [];
  const bridge = { drops: host, ksp: { call: async (type) => { kspCalls.push(type); return {}; } } };
  const root = { kind: "dropped" };
  assert.equal((await readFile(bridge, root, "/Users/me/plan.md")).text, "# Plan\n");
  assert.equal((await readWholeFile(bridge, root, "/Users/me/plan.md")).text, "# Plan\n");
  assert.equal((await readWholeBytes(bridge, root, "/Users/me/shot.png")).media_type, "image/png");
  const [stat, gone] = await statFiles(bridge, root, ["/Users/me/plan.md", "/Users/me/gone.md"]);
  assert.deepEqual({ ...stat }, { path: "/Users/me/plan.md", exists: true, kind: "file", disk_revision: "dropped:7:1700000000123", size: 7, mtime_ms: 1_700_000_000_123.4 });
  assert.equal(gone.exists, false);
  assert.deepEqual(await listFiles(bridge, root), { entries: [], truncated: false });
  const saved = await saveFile(bridge, "c1", root, "/Users/me/plan.md", "# New\n", stat.disk_revision);
  assert.deepEqual(saved, { path: "/Users/me/plan.md", disk_revision: "dropped:6:1700000001123", bytes: 6 });
  assert.deepEqual(kspCalls, [], "kairosd never sees a dropped path");
  await assert.rejects(readFile({ ksp: bridge.ksp }, root, "/Users/me/plan.md"), { code: "E_UNSUPPORTED" });
  // Other roots still go to kairosd.
  await readFile(bridge, { kind: "task", task_id: "t1" }, "plan.md");
  assert.deepEqual(kspCalls, ["file.read"]);
});

test("the Tauri bridge binds file_drops once and returns dropped bytes as a Uint8Array", async () => {
  let channel = null;
  const invoked = [];
  const core = {
    channel: () => (channel = { onmessage: () => {} }),
    invoke: async (cmd, args) => {
      invoked.push({ cmd, args });
      if (cmd === "dropped_file_read") return Uint8Array.from([7, 8, 9]).buffer;
      if (cmd === "dropped_file_stat") throw { code: "E_NOT_DROPPED", message: "drop it again" };
      return undefined;
    },
  };
  const drops = tauriDrops(core);
  const seen = [];
  drops.onDrag((m) => seen.push(["a", m.kind]));
  const off = drops.onDrag((m) => seen.push(["b", m.kind]));
  channel.onmessage({ kind: "enter", x: 1, y: 2, count: 1 });
  off();
  channel.onmessage({ kind: "leave" });
  assert.deepEqual(seen, [["a", "enter"], ["b", "enter"], ["a", "leave"]]);
  assert.deepEqual(invoked.map((i) => i.cmd), ["file_drops"], "one binding for every listener");
  assert.equal(invoked[0].args.channel, channel);
  const bytes = await drops.read("/a.png", 3, 10);
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual([...bytes], [7, 8, 9]);
  assert.deepEqual(invoked[1], { cmd: "dropped_file_read", args: { path: "/a.png", offset: 3, length: 10 } });
  await assert.rejects(drops.stat("/a.png"), { code: "E_NOT_DROPPED" });
  await drops.write("/a.md", "text", { size: 4, mtime_ms: 1.5 });
  assert.deepEqual(invoked.at(-1), { cmd: "dropped_file_write", args: { path: "/a.md", text: "text", expected: { size: 4, mtime_ms: 1.5 } } });
});

test("a save to a dropped file keeps its BOM and CRLF, and never overwrites a version the editor did not read", async () => {
  clearDroppedCache();
  const path = "/Users/me/win.txt";
  const { host, writes } = fakeDrops({ [path]: { bytes: utf8("\ufeffone\r\ntwo\r\n") } });
  const bridge = { drops: host, ksp: { call: async () => assert.fail("kairosd is never asked") } };
  const root = { kind: "dropped" };
  const read = await readFile(bridge, root, path);
  const saved = await saveFile(bridge, "c1", root, path, "one\nthree\n", read.disk_revision);
  assert.deepEqual(writes, [[path, "\ufeffone\r\nthree\r\n"]]);
  // The version read first is gone: the conflict names the one on disk, and nothing is written.
  await assert.rejects(saveFile(bridge, "c2", root, path, "x", read.disk_revision), (e) => e.code === "E_REVISION_CONFLICT" && e.details.disk_revision === saved.disk_revision);
  // A writer that slips in between the check and the write is caught by the shell, and reported the same way.
  host.beforeWrite = () => { host.files[path] = { bytes: utf8("theirs"), mtime: 7 }; };
  await assert.rejects(saveFile(bridge, "c3", root, path, "x", saved.disk_revision), (e) => e.code === "E_REVISION_CONFLICT" && e.details.disk_revision === "dropped:6:7");
  host.beforeWrite = undefined;
  delete host.files[path];
  await assert.rejects(saveFile(bridge, "c4", root, path, "x", saved.disk_revision), (e) => e.details.disk_revision === null);
  await saveFile(bridge, "c5", root, path, "back", null);
  assert.deepEqual(writes.at(-1), [path, "back"], "a deleted file is written again at its own path");
  assert.equal(writes.length, 2);
});

test("a dropped file edits and saves in place; other writers' changes merge, and no copy is offered beside it", async () => {
  clearDroppedCache();
  const path = "/Users/me/Desktop/notes (draft).md";
  const { host, writes } = fakeDrops({ [path]: { bytes: utf8("one\ntwo\nthree\nfour\nfive\n") } });
  const bridge = { drops: host, ksp: { call: async () => assert.fail("kairosd is never asked") } };
  const session = new EditorSession(bridge, { kind: "dropped" }, path, { drafts: new DraftStore(new MemoryStorage()), setTimer: () => 0, clearTimer: () => {} });
  await session.open();
  assert.equal(session.snapshot().mode, "edit");
  assert.equal(session.snapshot().readOnlyReason, null);
  session.applyText("ONE\ntwo\nthree\nfour\nfive\n");
  assert.equal(session.snapshot().dirty, true);
  assert.equal(await session.save(), "saved");
  assert.equal(session.snapshot().dirty, false);
  assert.deepEqual(writes, [[path, "ONE\ntwo\nthree\nfour\nfive\n"]]);
  host.files[path] = { bytes: utf8("ONE\ntwo\nthree\nfour\nFIVE\n"), mtime: 9_000 };
  session.applyText("uno\ntwo\nthree\nfour\nfive\n");
  assert.equal(await session.save(), "merged");
  assert.equal(writes.at(-1)[1], "uno\ntwo\nthree\nfour\nFIVE\n");
  // An overlapping change is the user's choice, at this path only.
  host.files[path] = { bytes: utf8("theirs\n"), mtime: 10_000 };
  session.applyText("mine\n");
  assert.equal(await session.save(), "conflict");
  assert.equal(await session.saveCopy(), "blocked");
  assert.equal(await session.keepMine(), "saved");
  assert.equal(new TextDecoder().decode(host.files[path].bytes), "mine\n");
  // Deleted on disk: it can be written again where it was, with its absolute path intact.
  delete host.files[path];
  await session.poll();
  assert.equal(session.snapshot().banner.kind, "deleted");
  assert.equal(await session.saveAs("elsewhere.md"), "saved");
  assert.ok(host.files[path] !== undefined);
  assert.equal(host.files["elsewhere.md"], undefined);
});

test("a dropped text file over one control frame still edits; over 2 MB it opens read-only", async () => {
  clearDroppedCache();
  const line = `${"x".repeat(99)}\n`;
  const { host, writes } = fakeDrops({ "/a.css": { bytes: utf8(line.repeat(5_000)) }, "/b.css": { bytes: utf8(line.repeat(22_000)) } });
  const open = async (path) => {
    const session = new EditorSession({ drops: host }, { kind: "dropped" }, path, { drafts: new DraftStore(new MemoryStorage()), setTimer: () => 0, clearTimer: () => {} });
    await session.open();
    return session;
  };
  const a = await open("/a.css");
  assert.equal(a.snapshot().mode, "edit");
  a.applyText(line.repeat(5_001));
  assert.equal(await a.save(), "saved");
  assert.equal(writes[0][1].length, 500_100);
  const b = await open("/b.css");
  assert.equal(b.snapshot().mode, "readonly");
  assert.match(b.snapshot().readOnlyReason, /Larger than 2 MB/);
});

test("a dropped file opens in the mode it was dropped on, and Edit on a page asks for Design", async () => {
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), timers: new FakeTimers(), writeDelayMs: 500, taskForAgent: () => "t1", initialAgentId: "a1" });
  const surface = new FakeSurface();
  controller.attach(surface);
  const root = { kind: "dropped" };
  for (const mode of ["prototype", "review"]) {
    controller.setMode(mode);
    await settle();
    for (const path of ["/d/shot.png", "/d/notes.md", "/d/page.html", "/d/main.rs"]) {
      controller.openDocument(root, path);
      await settle();
      assert.equal(controller.current.mode, mode, `${path} stays in ${mode}`);
    }
    const ids = surface.ids().filter((id) => id.includes("dropped"));
    assert.deepEqual(ids, ["document:dropped:/d/shot.png", "document:dropped:/d/notes.md", `${mode === "prototype" ? "editor" : "document"}:dropped:/d/page.html`, "editor:dropped:/d/main.rs"]);
  }
  controller.openEditor(root, "/d/page.html");
  await settle();
  assert.equal(controller.current.mode, "review", "Edit stays too");
  assert.equal(takeEditorViewRequest(root, "/d/page.html"), "design");
  // A workspace mockup still goes to Prototype.
  controller.openEditor({ kind: "workspace", agent_id: "a1" }, "mockup.html");
  await settle();
  assert.equal(controller.current.mode, "prototype");
  controller.dispose();
});

test("a dropped page offers Preview first, then Design and Source, on its own canvas key", () => {
  assert.deepEqual(editorViewsFor("/d/page.html", true).map((v) => v.id), ["preview", "design", "source"]);
  assert.deepEqual(editorViewsFor("/d/notes.md", true).map((v) => v.id), ["reading", "live", "source"]);
  assert.match(pageKey("/d/page.html"), /^[0-9a-f]{12}$/, "what preview_canvas.rs valid_key takes");
  assert.equal(pageKey("/d/page.html"), pageKey("/d/page.html"));
  assert.notEqual(pageKey("/d/page.html"), pageKey("/d/page2.html"));
});

test("dropped documents open as panels on the dropped root, never as file trees", () => {
  const root = { kind: "dropped" };
  assert.equal(rootKey(root), "dropped");
  assert.equal(rootLabel(root), "Dropped");
  assert.ok(isDroppedPath("/Users/me/Screen Shot.png"));
  for (const bad of ["relative.png", "", "/a\u0000b", 7, null]) assert.equal(isDroppedPath(bad), false, String(bad));
  assert.deepEqual(documentParams(root, "/Users/me/shot.png"), { kind: "document", root, path: "/Users/me/shot.png" });
  assert.deepEqual(documentParams(root, "/Users/me/page.html"), { kind: "document", root, path: "/Users/me/page.html" }, "dropped HTML views, it is no workspace mockup");
  assert.deepEqual(documentParams(root, "/Users/me/main.rs"), { kind: "editor", root, path: "/Users/me/main.rs" });
  // A saved layout keeps a dropped panel (after a restart it asks for the drop again)...
  const spec = panelSpec({ kind: "document", root, path: "/Users/me/shot.png" });
  assert.deepEqual(parseParams("document", JSON.parse(JSON.stringify(spec.params))), spec.params);
  // ...but never a relative path on it, an absolute path on another root, or a dropped tree.
  assert.equal(parseParams("document", { root, path: "shot.png" }), null);
  assert.equal(parseParams("document", { root: { kind: "task", task_id: "t" }, path: "/etc/hosts.md" }), null);
  assert.equal(parseParams("files", { root }), null);
});

test("a drop on Review opens its files (the first eight) and notes what it could not", () => {
  const opened = [];
  const open = (path, title) => opened.push([path, title]);
  assert.equal(openDroppedFiles(FILES, open), null);
  assert.deepEqual(opened, [["/Users/me/Desktop/Screen Shot.png", "Screen Shot.png"]]);
  opened.length = 0;
  const many = Array.from({ length: REVIEW_DROP_MAX + 2 }, (_, i) => ({ path: `/f${i}.md`, name: `f${i}.md`, kind: "file", size: 1 }));
  const note = openDroppedFiles([{ path: "/dir", name: "dir", kind: "dir", size: null }, ...many], open);
  assert.equal(opened.length, REVIEW_DROP_MAX);
  assert.equal(note, `A folder or missing file cannot be viewed; drop files instead. Opened the first ${REVIEW_DROP_MAX} files; 2 more were not opened.`);
});

test("statDropped reports a folder without a revision", async () => {
  const { host } = fakeDrops({ "/d": "dir" });
  assert.deepEqual(await statDropped(host, "/d"), { path: "/d", exists: true, kind: "dir", disk_revision: null, size: null, mtime_ms: 5 });
});
