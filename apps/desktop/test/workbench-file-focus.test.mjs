// KAI-122 lane B: file focus beside the mode's hierarchy. Review's Changes list and Prototype's
// workspace tree sit at the left edge; a file view opens in one file column beside them, and every
// time that column is (re)created the hierarchy narrows and the file takes most of the width.
// Evidence documents join that column, also after a restored layout left one in the evidence group.
import "./all-features.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { layoutStorageKey, serializeLayout } from "../dist/renderer/workbench/layout.js";
import { CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE, modeTemplate, placementFor, templateFocus } from "../dist/renderer/workbench/modes.js";
import { panelSpec } from "../dist/renderer/workbench/panels.js";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

const TASK = { kind: "task", task_id: "t1" };
const WORKSPACE = { kind: "workspace", agent_id: "a1" };
const PLAN = "document:task:t1:plan.md";

function setup(storage = new MemoryStore()) {
  const controller = new WorkbenchController({ windowId: "main", storage, taskForAgent: () => "t1", timers: new FakeTimers(), initialAgentId: "a1" });
  const surface = new FakeSurface({ groups: true });
  const fits = [];
  surface.fitBeside = (...args) => fits.push(args);
  return { controller, surface, fits, storage };
}

const lastAdd = (surface) => surface.ops.filter((op) => op[0] === "add").at(-1);
const groupOf = (surface, id) => surface.list.find((p) => p.id === id)?.group;

test("the file column gets about two thirds of the workbench and the list a compact width", () => {
  assert.ok(FILE_COLUMN_SHARE >= 0.65, `file share ${FILE_COLUMN_SHARE}`);
  assert.ok(CHANGES_LIST_WIDTH >= 200 && CHANGES_LIST_WIDTH <= 260, `list width ${CHANGES_LIST_WIDTH}`);
});

test("placement: only a group holding file views alone is the file column", () => {
  const base = [{ id: "changes:a1", kind: "changes", group: "g1" }, { id: "evidence:t1", kind: "evidence", group: "g2" }, { id: "agent:a1", kind: "agent", group: "g3" }];
  // An older layout left plan.md as a tab over the evidence list: it must not pull files there.
  const stale = [...base, { id: PLAN, kind: "document", group: "g2" }];
  assert.deepEqual(placementFor("document", stale, "evidence:t1", "review"), { referenceId: "changes:a1", direction: "right" });
  assert.deepEqual(placementFor("diff", stale, "changes:a1", "review"), { referenceId: "changes:a1", direction: "right" });
  // A clean column is joined, a diff in it preferred.
  const column = [...stale, { id: "document:x", kind: "document", group: "g4" }, { id: "diff:a1:y.ts", kind: "diff", group: "g4" }];
  assert.deepEqual(placementFor("editor", column, "evidence:t1", "review"), { referenceId: "diff:a1:y.ts", direction: "within" });
  // A file the user dragged onto the Changes list does not make the list a file column.
  assert.deepEqual(placementFor("document", [...base, { id: "document:y", kind: "document", group: "g1" }], "changes:a1", "review"), { referenceId: "changes:a1", direction: "right" });
});

test("placement: the hierarchy keeps the left edge", () => {
  const review = [{ id: "changes:a1", kind: "changes", group: "g1" }, { id: "evidence:t1", kind: "evidence", group: "g2" }];
  // A terminal with no group of its own goes to the right edge, not left of the list.
  assert.deepEqual(placementFor("agent", review, "changes:a1", "review"), { direction: "right" });
  // A second tree joins the list's group rather than taking the edge.
  assert.deepEqual(placementFor("files", review, "changes:a1", "review"), { referenceId: "changes:a1", direction: "within" });
  // Outside a hierarchy the old rules hold (Supervise: terminals left, trees at the left edge).
  assert.deepEqual(placementFor("agent", [{ id: "document:x", kind: "document" }], "document:x"), { referenceId: "document:x", direction: "left" });
});

test("Review: the file column is fitted every time it is created: first file, after closing every file, after a reset", async () => {
  const { controller, surface, fits } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.ids().slice(0, 1), ["changes:a1"], "the Changes list leads (left edge)");
  fits.length = 0;

  controller.openDiff("a1", "src/a.ts");
  assert.deepEqual(lastAdd(surface), ["add", "diff:a1:src/a.ts", { referenceId: "changes:a1", direction: "right" }]);
  assert.deepEqual(fits, [["changes:a1", "diff:a1:src/a.ts", CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]]);

  // An evidence document joins the column as a tab: same spacing, no refit.
  controller.openDocument(TASK, "plan.md");
  assert.equal(groupOf(surface, PLAN), groupOf(surface, "diff:a1:src/a.ts"));
  assert.notEqual(groupOf(surface, PLAN), groupOf(surface, "evidence:t1"));
  assert.equal(fits.length, 1);

  // The user closes every file; the next one recreates the column and fits it again.
  controller.closePanel("diff:a1:src/a.ts");
  controller.closePanel(PLAN);
  controller.openDocument(TASK, "data.md");
  assert.deepEqual(lastAdd(surface), ["add", "document:task:t1:data.md", { referenceId: "changes:a1", direction: "right" }]);
  assert.deepEqual(fits.at(-1), ["changes:a1", "document:task:t1:data.md", CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]);
  assert.equal(fits.length, 2);

  controller.resetLayout();
  await settle();
  controller.openEditor(TASK, "notes.txt");
  assert.deepEqual(fits.at(-1), ["changes:a1", "editor:task:t1:notes.txt", CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]);
  assert.equal(fits.length, 3);
  controller.dispose();
});

test("Review: after a restored layout with a document over the evidence list, an evidence document opens in a new, fitted column", async () => {
  const params = {
    changes: { kind: "changes", agentId: "a1" }, evidence: { kind: "evidence", taskId: "t1" }, agent: { kind: "agent", agentId: "a1" },
    data: { kind: "document", root: TASK, path: "data.md" },
  };
  const specs = { changes: panelSpec(params.changes), evidence: panelSpec(params.evidence), agent: panelSpec(params.agent), data: panelSpec(params.data) };
  const groups = { changes: "1", evidence: "2", agent: "3", data: "2" };
  const payload = {
    grid: { root: { type: "branch", data: [{ type: "leaf", data: { views: ["changes:a1"], id: "1", activeView: "changes:a1" } }] }, width: 800, height: 600, orientation: "HORIZONTAL" },
    panels: Object.fromEntries(Object.entries(specs).map(([k, s]) => [s.id, { id: s.id, contentComponent: s.params.kind, params: s.params, title: s.title, group: groups[k] }])),
    activeGroup: "1",
  };
  const storage = new MemoryStore({ [layoutStorageKey("main")]: serializeLayout("main", "review", payload) });
  const { controller, surface, fits } = setup(storage);
  controller.attach(surface);
  await settle();
  assert.equal(controller.current.mode, "review");
  assert.deepEqual(surface.ids(), ["changes:a1", "evidence:t1", "agent:a1", "document:task:t1:data.md"]);

  controller.openDocument(TASK, "plan.md");
  assert.deepEqual(lastAdd(surface), ["add", PLAN, { referenceId: "changes:a1", direction: "right" }], "not a tab over the evidence list");
  assert.deepEqual(fits, [["changes:a1", PLAN, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]]);
  controller.dispose();
});

test("Prototype: the workspace tree leads at the left edge, the canvas holds the center, files open there with the same spacing", async () => {
  const placements = modeTemplate("prototype", { agentId: "a1", taskId: "t1" });
  assert.deepEqual(placements.map((p) => [p.spec.id, p.position ?? null]), [
    ["files:workspace:a1", null],
    ["placeholder:preview", { referenceId: "files:workspace:a1", direction: "right" }],
  ]);
  assert.deepEqual(templateFocus("prototype", placements), { list: "files:workspace:a1", center: "placeholder:preview" });
  assert.equal(templateFocus("review", modeTemplate("review", { agentId: "a1", taskId: "t1" })), null);
  assert.equal(templateFocus("prototype", modeTemplate("prototype", { agentId: null, taskId: null })), null);

  const { controller, surface, fits } = setup();
  controller.attach(surface);
  controller.setMode("prototype");
  await settle();
  assert.deepEqual(fits, [["files:workspace:a1", "placeholder:preview", CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]], "the template sizes the tree beside the canvas");

  controller.openDocument(WORKSPACE, "index.html", "index.html");
  assert.deepEqual(lastAdd(surface), ["add", "editor:workspace:a1:index.html", { referenceId: "placeholder:preview", direction: "within" }]);
  assert.deepEqual(fits.at(-1), ["files:workspace:a1", "editor:workspace:a1:index.html", CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]);
  controller.openDocument(WORKSPACE, "admin.htm");
  assert.deepEqual(lastAdd(surface), ["add", "editor:workspace:a1:admin.htm", { referenceId: "editor:workspace:a1:index.html", direction: "within" }]);
  assert.equal(controller.current.mode, "prototype", "mockups stay in Prototype");
  assert.equal(fits.length, 2, "a second tab keeps the user's sizes");
  controller.dispose();
});

test("outside Prototype a files tree is not a hierarchy: documents keep the old placement", () => {
  const open = [{ id: "multiplexer", kind: "multiplexer", group: "g1" }, { id: "files:workspace:a1", kind: "files", group: "g2" }];
  assert.deepEqual(placementFor("document", open, "multiplexer", "supervise"), { referenceId: "multiplexer", direction: "right" });
});

// KAI-122 lane E (the maintainer, 2026-12-04): Review's left side is one tab group (Changes in front,
// Worktree, Evidence); the agent terminal is alone at the right edge, full height. Files opened from
// any tab open in the file column between the two, with the lane B sizes, and never split or cover
// the terminal.

test("Review: Changes, Worktree and Evidence are one tab group; the terminal is alone at the right edge", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.groupsOf(), [["changes:a1", "files:workspace:a1", "evidence:t1"], ["agent:a1"]]);
  assert.deepEqual(surface.list.find((p) => p.id === "agent:a1").position, { direction: "right" }, "the right edge of the workbench, so it spans its height");
  assert.equal(surface.list.find((p) => p.id === "files:workspace:a1").title, "Worktree");
  assert.equal(surface.activePanelId(), "changes:a1", "Changes is the front tab");
  controller.dispose();
});

test("Review: a diff, a worktree file and an evidence document all open in one file column between the tabs and the terminal", async () => {
  for (const first of ["diff", "worktree", "evidence"]) {
    const { controller, surface, fits } = setup();
    controller.attach(surface);
    controller.setMode("review");
    await settle();
    const open = {
      diff: () => { controller.openDiff("a1", "src/a.ts"); return "diff:a1:src/a.ts"; },
      worktree: () => { controller.openDocument(WORKSPACE, "src/main.ts", "main.ts"); return "editor:workspace:a1:src/main.ts"; },
      evidence: () => { controller.openDocument(TASK, "plan.md"); return PLAN; },
    };
    const id = open[first]();
    assert.deepEqual(lastAdd(surface), ["add", id, { referenceId: "changes:a1", direction: "right" }], `${first}: a new column right of the tab group`);
    assert.deepEqual(fits, [["changes:a1", id, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]], `${first}: the lane B sizes`);
    const rest = Object.entries(open).filter(([k]) => k !== first).map(([, f]) => f());
    for (const other of rest) assert.equal(groupOf(surface, other), groupOf(surface, id), `${first}: ${other} joins the same column`);
    assert.equal(fits.length, 1, "later tabs keep the sizes");
    assert.deepEqual(surface.groupsOf(), [["changes:a1", "files:workspace:a1", "evidence:t1"], ["agent:a1"], [id, ...rest]], "the terminal is never split or covered");
    controller.dispose();
  }
});

test("Review: other file trees, evidence lists and the library join the tab group; a closed Changes tab leaves the column beside the group", async () => {
  const { controller, surface, fits } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  const tabs = groupOf(surface, "changes:a1");
  controller.openFiles(TASK, "Task files");
  controller.openEvidence("t2");
  controller.openLibrary("t1");
  for (const id of ["files:task:t1", "evidence:t2", "library:t1"]) assert.equal(groupOf(surface, id), tabs, id);
  assert.notEqual(groupOf(surface, "agent:a1"), tabs);
  // With Changes closed, a file from the Worktree tab still opens beside the tab group.
  controller.closePanel("changes:a1");
  controller.openDocument(WORKSPACE, "src/main.ts");
  const add = lastAdd(surface);
  assert.equal(add[2].direction, "right");
  assert.equal(groupOf(surface, add[2].referenceId), tabs);
  assert.equal(fits.length, 1);
  assert.equal(groupOf(surface, fits[0][0]), tabs);
  controller.dispose();
});

test("Review without an agent: the placeholder and Evidence tabs, nothing on the right; documents open beside them", async () => {
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), taskForAgent: () => null, timers: new FakeTimers(), initialAgentId: null });
  const surface = new FakeSurface({ groups: true });
  const fits = [];
  surface.fitBeside = (...args) => fits.push(args);
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.groupsOf(), [["placeholder:diff"]]);
  controller.openEvidence("t1");
  assert.deepEqual(surface.groupsOf(), [["placeholder:diff", "evidence:t1"]], "Evidence is a tab beside the placeholder");
  controller.openDocument(TASK, "plan.md");
  assert.deepEqual(lastAdd(surface), ["add", PLAN, { referenceId: "placeholder:diff", direction: "right" }]);
  assert.deepEqual(fits, [["placeholder:diff", PLAN, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]]);
  assert.deepEqual(modeTemplate("review", { agentId: null, taskId: "t1" }).map((p) => p.spec.id), ["placeholder:diff", "evidence:t1"]);
  controller.dispose();
});

test("Review retarget: a closed Changes tab comes back in the tab group, a closed terminal at the right edge", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.openDiff("a1", "src/a.ts");
  controller.closePanel("changes:a1");
  controller.closePanel("agent:a1");
  await settle();
  controller.openAgent("a2");
  await settle();
  const tabs = groupOf(surface, "files:workspace:a2");
  assert.equal(groupOf(surface, "changes:a2"), tabs, "Changes rejoins the tab group");
  assert.equal(groupOf(surface, "evidence:t1"), tabs);
  assert.deepEqual(surface.list.find((p) => p.id === "agent:a2").position, { direction: "right" }, "the terminal returns to the right edge, never between the tabs and a file column");
  assert.equal(controller.current.shownAgentId, "a2");
  controller.dispose();
});

test("a Review layout saved before the tabbed template gives way to it once, quietly; a newer one restores", async () => {
  const old = JSON.parse(serializeLayout("main", "review", { grid: { root: { type: "branch", data: [{ type: "leaf", data: { views: ["changes:a1"], id: "1", activeView: "changes:a1" } }] }, width: 800, height: 600, orientation: "HORIZONTAL" }, panels: { "changes:a1": { id: "changes:a1", contentComponent: "changes", params: { kind: "changes", agentId: "a1" }, title: "Changes" } }, activeGroup: "1" }));
  assert.equal(old.review_tabs, true, "every layout this build saves carries the mark");
  delete old.review_tabs;
  const storage = new MemoryStore({ [layoutStorageKey("main")]: JSON.stringify(old) });
  const { controller, surface } = setup(storage);
  controller.attach(surface);
  await settle();
  assert.equal(controller.current.mode, "review");
  assert.deepEqual(surface.groupsOf(), [["changes:a1", "files:workspace:a1", "evidence:t1"], ["agent:a1"]]);
  assert.equal(controller.current.restoreNote, null, "a planned migration, no note");
  assert.ok(!surface.ops.some((op) => op[0] === "fromJSON"));
  controller.dispose();
  const again = setup(storage);
  again.controller.attach(again.surface);
  await settle();
  assert.ok(again.surface.ops.some((op) => op[0] === "fromJSON"), "the migrated layout restores as saved");
  again.controller.dispose();
});
