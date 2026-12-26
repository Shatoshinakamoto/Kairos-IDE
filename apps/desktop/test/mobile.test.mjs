// Mobile parity and mobile shell checks (KAI-097). The parity test is the
// guard that keeps the phone layout from drifting: a new desktop view file
// under src/renderer fails here until it has a row in mobile/parity.ts (or is
// listed as shared), and every row must point at files that exist.
import "./all-features.mjs";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../dist/renderer/App.js";
import { chooseLayout } from "../dist/renderer/layout.js";
import { ListModel } from "../dist/renderer/load.js";
import { MOBILE_PARITY, SHARED_VIEW_FILES } from "../dist/renderer/mobile/parity.js";
import { MobileShell, MOBILE_TABS } from "../dist/renderer/mobile/MobileShell.js";
import { demoBridge } from "../dist/renderer/mobile/demo-bridge.js";
import { demoDrafts } from "../dist/renderer/mobile/demo-data.js";
import { PlansScreen } from "../dist/renderer/mobile/PlansScreen.js";
import { sizeClass } from "../dist/renderer/mobile/FilesScreen.js";
import { FakeBridge, PROJECT, agentView, statusView, taskView } from "./fake-bridge.mjs";

const RENDERER = new URL("../src/renderer/", import.meta.url);
const MOBILE = new URL("mobile/", RENDERER);

test("every desktop view file has a mobile counterpart or is listed as shared", () => {
  const views = readdirSync(RENDERER).filter((f) => f.endsWith(".tsx"));
  const mapped = new Set(MOBILE_PARITY.flatMap((row) => row.desktop));
  const missing = views.filter((f) => !mapped.has(f) && !SHARED_VIEW_FILES.includes(f));
  assert.deepEqual(missing, [], `add these to mobile/parity.ts with a mobile screen: ${missing.join(", ")}`);
});

test("every parity row points at files that exist", () => {
  for (const row of MOBILE_PARITY) {
    assert.ok(existsSync(new URL(row.mobile, MOBILE)), `${row.module}: mobile/${row.mobile} is missing`);
    for (const file of row.desktop) assert.ok(existsSync(new URL(file, RENDERER)), `${row.module}: ${file} is missing`);
    assert.ok(MOBILE_TABS.some((t) => t.tab === row.tab), `${row.module}: tab ${row.tab} is not in the shell`);
    // A row is draft exactly when its desktop viewer is unbuilt.
    assert.equal(row.status === "draft", row.desktop.length === 0, `${row.module}: status ${row.status} disagrees with desktop files`);
  }
  for (const file of SHARED_VIEW_FILES) assert.ok(existsSync(new URL(file, RENDERER)), `shared ${file} is missing`);
});

test("the parity map covers every frontend viewer module of the master plan", () => {
  for (const module of ["M15", "M16", "M17", "M18", "M19", "M20", "review"]) {
    assert.ok(MOBILE_PARITY.some((row) => row.module === module), `${module} has no mobile row`);
  }
});

test("each desktop view file names its mobile counterpart in its header", () => {
  for (const row of MOBILE_PARITY) {
    for (const file of row.desktop) {
      const head = readFileSync(new URL(file, RENDERER), "utf8").split("\n").slice(0, 6).join("\n");
      assert.match(head, /Mobile counterpart/, `${file} must say which mobile screen to update`);
    }
  }
});

test("chooseLayout: ?layout wins; narrow touch screens get mobile; otherwise desktop", () => {
  const win = (search, matches) => ({ location: { search }, matchMedia: () => ({ matches }) });
  assert.equal(chooseLayout(win("?layout=mobile", false)), "mobile");
  assert.equal(chooseLayout(win("?layout=desktop", true)), "desktop");
  assert.equal(chooseLayout(win("", true)), "mobile");
  assert.equal(chooseLayout(win("", false)), "desktop");
  assert.equal(chooseLayout(undefined), "desktop");
});

async function loadedModel(bridge) {
  const model = new ListModel(bridge);
  await model.load();
  return model;
}

test("the mobile shell renders the live task list with source and age and a tab per viewer", async () => {
  const bridge = new FakeBridge();
  const tasks = [taskView({ agents: [agentView({ status: statusView({ state: "waiting_approval" }), attention: [{ attention_id: "x", kind: "approval", summary: "ok?", resolved_at: null }] })] })];
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: tasks.map((t) => ({ ...t, agents: undefined })), next_cursor: null }));
  bridge.on("task.get", async (body) => ({ task: tasks.find((t) => t.task_id === body.task_id) }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  const model = await loadedModel(bridge);
  const html = renderToStaticMarkup(createElement(MobileShell, { bridge, model, selectedAgentId: null, onOpenAgent: () => {}, onCloseAgent: () => {}, drafts: demoDrafts(), demo: false, initialTab: "tasks" }));
  assert.match(html, /Task one/);
  assert.match(html, /needs approval · \d+ [a-z]+</);
  // KAI-114: the desktop rail's TaskCard and AgentRow, so the status reads as on the desktop.
  // KAI-127: the Tasks tab badge takes the most urgent record's color.
  assert.doesNotMatch(html, /fq-attention/, "KAI-231: the row shows its state and age, with no count");
  assert.match(html, /<span class="m-badge tone-needs-you">1<\/span>/);
  assert.match(html, /aria-label="Mark t1 complete"/);
  for (const { label } of MOBILE_TABS) assert.match(html, new RegExp(`<span>${label}</span>`));
  assert.doesNotMatch(html, /Demo data/);
});

test("draft screens say they show demo data; live screens do not", async () => {
  const bridge = demoBridge();
  const model = await loadedModel(bridge);
  for (const row of MOBILE_PARITY) {
    const html = renderToStaticMarkup(createElement(MobileShell, { bridge, model, selectedAgentId: null, onOpenAgent: () => {}, onCloseAgent: () => {}, drafts: demoDrafts(), demo: true, initialTab: row.tab }));
    // KAI-186: a tab can hold a live viewer and a draft one (Review: changes, then the draft file
    // browser), so the banner shows exactly when some row on that tab is a draft.
    const draftOnTab = MOBILE_PARITY.some((r) => r.tab === row.tab && r.status === "draft");
    assert.equal(/Draft ·/.test(html), draftOnTab, `${row.tab}: draft banner presence must match its rows' status`);
    if (row.status === "draft") assert.ok(html.replace(/<!-- -->/g, "").includes(`Draft · ${row.module} ${row.viewer}`), `${row.module}: its own banner`);
  }
});

test("the demo bridge answers reads and refuses every command and terminal attach", async () => {
  const bridge = demoBridge();
  const model = await loadedModel(bridge);
  assert.equal(model.current.phase, "ready");
  assert.ok(model.current.tasks.length >= 3);
  await assert.rejects(bridge.ksp.call("session.create", {}), (e) => e.code === "E_DEMO");
  await assert.rejects(bridge.ksp.call("attention.set", {}), (e) => e.code === "E_DEMO");
  await assert.rejects(bridge.ksp.openTerminal({ session_id: "s", runtime_epoch: 1 }), (e) => e.code === "E_DEMO");
});

test("App picks the mobile shell from its layout prop", async () => {
  const html = renderToStaticMarkup(createElement(App, { bridge: demoBridge(), layout: "mobile" }));
  assert.match(html, /class="app mobile"/);
});

test("prototype previews render in an empty sandbox (no scripts, opaque origin)", async () => {
  const bridge = demoBridge();
  const model = await loadedModel(bridge);
  const html = renderToStaticMarkup(createElement(MobileShell, { bridge, model, selectedAgentId: null, onOpenAgent: () => {}, onCloseAgent: () => {}, drafts: demoDrafts(), demo: true, initialTab: "prototype" }));
  assert.match(html, /<iframe[^>]*sandbox=""/);
});

test("plans render Markdown through the desktop viewer without HTML injection", () => {
  // Plans render through the desktop Markdown viewer (KAI-111).
  const md = renderToStaticMarkup(createElement(PlansScreen, { plans: [{ title: "P", path: "plan.md", markdown: "# T\n- [x] a **b**\n<script>x</script>" }], evidence: [] }));
  assert.match(md, /class="viewer-md-body"/);
  assert.match(md, /<h1[^>]*>T<\/h1>/);
  assert.match(md, /<strong>b<\/strong>/);
  assert.match(md, /&lt;script&gt;/);
  assert.equal(sizeClass(1024), "full editor on desktop");
  assert.equal(sizeClass(20 * 1024 * 1024), "read-only windowed viewer");
});
