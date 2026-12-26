// KAI-122 lane D: Review and Prototype follow an agent pick, as Supervise does. Picking a different
// agent (rail, agent row, palette, notification: all WorkbenchIntents.openAgent; or "Review
// changes") swaps the mode's panels for that agent's in place, closes the other worktree's files,
// and keeps lane B's file-focus sizing for the next file. The agent already shown changes nothing.
// The snapshot's shownAgentId (the toolbar badge) always names the agent the Changes list shows.
import "./all-features.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SELECTED_AGENT_KEY, WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE, boundElsewhere, retargetsTo, shownAgent, showsAgentSlot, templateSlot } from "../dist/renderer/workbench/modes.js";
import { panelSpec } from "../dist/renderer/workbench/panels.js";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

function setup(opts = {}) {
  const storage = new MemoryStore();
  const tasks = new Map(Object.entries(opts.tasks ?? { a1: "t1", a2: "t2", a3: "t1" }));
  const controller = new WorkbenchController({
    windowId: "main", storage, timers: new FakeTimers(), initialAgentId: "initialAgentId" in opts ? opts.initialAgentId : "a1",
    taskForAgent: (id) => tasks.get(id) ?? null,
    ...(opts.resolveTask !== undefined ? { resolveTask: opts.resolveTask } : {}),
  });
  const surface = new FakeSurface({ groups: true });
  const fits = [];
  surface.fitBeside = (...args) => fits.push(args);
  // The badge invariant: at every snapshot the controller publishes, shownAgentId is the agent of
  // the Changes list (Review) or workspace tree (Prototype) on the surface at that moment.
  const mismatches = [];
  controller.subscribe((snap) => {
    if (snap.mode === "supervise") return;
    const panels = surface.panels();
    if (!panels.some((p) => showsAgentSlot(templateSlot(p.params, snap.mode)))) return;
    const want = shownAgent(panels, snap.mode);
    if (snap.shownAgentId !== want) mismatches.push(`${snap.shownAgentId} vs ${want} over ${surface.ids().join(",")}`);
  });
  return { controller, surface, storage, fits, mismatches };
}

const ops = (surface, from) => surface.ops.slice(from).filter((op) => op[0] !== "focus");
const groupOf = (surface, id) => surface.list.find((p) => p.id === id)?.group;

async function reviewWithFiles() {
  const env = setup();
  const { controller, surface } = env;
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.openDiff("a1", "src/a.ts");
  controller.openEvidence("t1");
  controller.openDocument({ kind: "task", task_id: "t1" }, "plan.md");
  controller.openDocument({ kind: "project", project_id: "p1" }, "prd.md");
  controller.openEditor({ kind: "workspace", agent_id: "a1" }, "src/b.ts");
  await settle();
  return env;
}

test("Review retargets in place: list, evidence and terminal swap groups; the old worktree's files close; project files stay", async () => {
  const { controller, surface, storage, mismatches } = await reviewWithFiles();
  assert.equal(controller.current.shownAgentId, "a1");
  const groups = { list: groupOf(surface, "changes:a1"), evidence: groupOf(surface, "evidence:t1"), terminal: groupOf(surface, "agent:a1") };
  // KAI-122 lane E: Changes, Worktree and Evidence are one tab group; the terminal has its own.
  assert.equal(groups.evidence, groups.list);
  assert.equal(groupOf(surface, "files:workspace:a1"), groups.list);
  assert.notEqual(groups.terminal, groups.list);
  const from = surface.ops.length;
  controller.openAgent("a2");
  await settle();
  assert.deepEqual(surface.ids().sort(), ["agent:a2", "changes:a2", "document:project:p1:prd.md", "evidence:t2", "files:workspace:a2"]);
  assert.equal(groupOf(surface, "changes:a2"), groups.list, "the list keeps its column");
  assert.equal(groupOf(surface, "files:workspace:a2"), groups.list);
  assert.equal(groupOf(surface, "evidence:t2"), groups.evidence);
  assert.equal(groupOf(surface, "agent:a2"), groups.terminal);
  assert.deepEqual(surface.groupsOf().find((g) => g.includes("changes:a2")), ["changes:a2", "files:workspace:a2", "evidence:t2"], "the tabs keep their order");
  const focuses = surface.ops.slice(from).filter((op) => op[0] === "focus").map((op) => op[1]);
  assert.deepEqual(focuses.slice(-2), ["changes:a2", "agent:a2"], "Changes fronts the tab group, then the terminal takes focus");
  assert.ok(!surface.ops.slice(from).some((op) => op[0] === "clear"), "no layout reset");
  assert.equal(controller.current.mode, "review");
  assert.equal(controller.current.focusAgentId, "a2");
  assert.equal(controller.current.shownAgentId, "a2");
  assert.equal(controller.current.selectedAgentId, "a2");
  assert.equal(surface.activePanelId(), "agent:a2");
  assert.equal(storage.getItem(SELECTED_AGENT_KEY), "a2");
  assert.deepEqual(mismatches, []);
});

test("picking the agent Review already shows changes no layout", async () => {
  const { controller, surface, fits, mismatches } = await reviewWithFiles();
  const before = surface.ids();
  const from = surface.ops.length;
  const fitCount = fits.length;
  controller.openAgent("a1");
  await settle();
  assert.deepEqual(surface.ids(), before);
  assert.deepEqual(ops(surface, from), [], "only a focus: nothing added, closed, or cleared");
  assert.equal(fits.length, fitCount, "no refit");
  assert.equal(surface.activePanelId(), "agent:a1");
  controller.openChanges("a1");
  await settle();
  assert.deepEqual(surface.ids(), before);
  assert.deepEqual(ops(surface, from), []);
  assert.equal(controller.current.shownAgentId, "a1");
  assert.deepEqual(mismatches, []);
});

test("another agent of the same task keeps the evidence list and swaps the rest", async () => {
  const { controller, surface } = await reviewWithFiles();
  controller.openAgent("a3");
  await settle();
  assert.deepEqual(surface.ids().sort(), ["agent:a3", "changes:a3", "document:project:p1:prd.md", "document:task:t1:plan.md", "evidence:t1", "files:workspace:a3"]);
  assert.deepEqual(surface.groupsOf().find((g) => g.includes("changes:a3")), ["changes:a3", "files:workspace:a3", "evidence:t1"], "the swapped tabs keep their places around the kept Evidence tab");
  assert.equal(controller.current.shownAgentId, "a3");
});

test("after a retarget the next file opens beside the new list at the lane B sizes", async () => {
  const { controller, surface, fits } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.openDiff("a1", "src/a.ts");
  controller.openDocument({ kind: "task", task_id: "t1" }, "plan.md");
  await settle();
  controller.openAgent("a2");
  await settle();
  const fitCount = fits.length;
  controller.openDiff("a2", "src/c.ts");
  await settle();
  assert.deepEqual(fits.slice(fitCount), [["changes:a2", "diff:a2:src/c.ts", CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]]);
  assert.notEqual(groupOf(surface, "diff:a2:src/c.ts"), groupOf(surface, "changes:a2"));
  assert.equal(CHANGES_LIST_WIDTH, 240);
  assert.equal(FILE_COLUMN_SHARE, 0.65);
  // A project-wide file left open keeps its column (and its sizes): the next file joins it as a tab.
  const kept = await reviewWithFiles();
  kept.controller.openAgent("a2");
  await settle();
  kept.controller.openDiff("a2", "src/c.ts");
  await settle();
  assert.equal(groupOf(kept.surface, "diff:a2:src/c.ts"), groupOf(kept.surface, "document:project:p1:prd.md"));
});

test("Review's placeholder (no agent yet) fills for the picked agent", async () => {
  const { controller, surface, mismatches } = setup({ initialAgentId: null });
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.ids(), ["placeholder:diff"]);
  assert.equal(controller.current.shownAgentId, null);
  controller.openAgent("a2");
  await settle();
  assert.deepEqual(surface.ids(), ["changes:a2", "files:workspace:a2", "evidence:t2", "agent:a2"]);
  assert.deepEqual(surface.groupsOf(), [["changes:a2", "files:workspace:a2", "evidence:t2"], ["agent:a2"]]);
  assert.equal(controller.current.shownAgentId, "a2");
  assert.deepEqual(mismatches, []);
});

test("Review changes for another agent is a pick: from Review it retargets, from Supervise it builds Review for that agent", async () => {
  const review = await reviewWithFiles();
  review.controller.openChanges("a2");
  await settle();
  assert.ok(review.surface.ids().includes("changes:a2") && !review.surface.ids().includes("changes:a1"));
  assert.equal(review.controller.current.shownAgentId, "a2");

  const sup = setup();
  sup.controller.attach(sup.surface);
  await settle();
  assert.equal(sup.controller.current.mode, "supervise");
  sup.controller.openChanges("a2");
  await settle();
  assert.equal(sup.controller.current.mode, "review");
  assert.deepEqual(sup.surface.ids(), ["changes:a2", "files:workspace:a2", "evidence:t2", "agent:a2"]);
  assert.equal(sup.controller.current.shownAgentId, "a2");
});

test("Prototype retargets the workspace tree; the canvas stays and the canvas's own terminal column follows the task", async () => {
  const { controller, surface, mismatches } = setup();
  controller.attach(surface);
  controller.setMode("prototype");
  await settle();
  controller.openEditor({ kind: "workspace", agent_id: "a1" }, "mockup.html");
  await settle();
  assert.equal(controller.current.shownAgentId, "a1");
  controller.openAgent("a2");
  await settle();
  assert.deepEqual(surface.ids().sort(), ["files:workspace:a2", "placeholder:preview"]);
  assert.equal(controller.current.shownAgentId, "a2");
  assert.deepEqual(mismatches, []);
  // Prototype's bare canvas (no agent yet) fills for the pick, tree compact at the left edge.
  const bare = setup({ initialAgentId: null });
  bare.controller.attach(bare.surface);
  bare.controller.setMode("prototype");
  await settle();
  assert.deepEqual(bare.surface.ids(), ["placeholder:preview"]);
  bare.controller.openAgent("a1");
  await settle();
  assert.deepEqual(bare.surface.ids().sort(), ["files:workspace:a1", "placeholder:preview"]);
  assert.deepEqual(bare.fits.at(-1), ["files:workspace:a1", "placeholder:preview", CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]);
});

test("a picked agent whose task the list does not know gets its evidence once the task resolves", async () => {
  let resolve;
  const pending = new Promise((r) => { resolve = r; });
  const { controller, surface } = setup({ tasks: { a1: "t1" }, resolveTask: (id) => (id === "a9" ? pending : Promise.resolve(null)) });
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.openAgent("a9");
  await settle();
  assert.deepEqual(surface.ids().sort(), ["agent:a9", "changes:a9", "files:workspace:a9"], "t1's evidence closed; a9's task is not known yet");
  resolve("t9");
  await settle();
  assert.ok(surface.ids().includes("evidence:t9"));
  assert.equal(groupOf(surface, "evidence:t9"), groupOf(surface, "changes:a9"), "the late Evidence tab joins the tab group");
});

test("pure rules: when a pick retargets, which slot a panel fills, which panels belong elsewhere", () => {
  const p = (spec) => ({ id: spec.id, kind: spec.params.kind, params: spec.params });
  const review = [p(panelSpec({ kind: "changes", agentId: "a1" })), p(panelSpec({ kind: "evidence", taskId: "t1" })), p(panelSpec({ kind: "agent", agentId: "a1" }))];
  assert.equal(retargetsTo(review, "review", "a1"), false);
  assert.equal(retargetsTo(review, "review", "a2"), true);
  assert.equal(retargetsTo(review, "supervise", "a2"), false);
  assert.equal(retargetsTo([p(panelSpec({ kind: "placeholder", slot: "diff" }))], "review", "a2"), true);
  assert.equal(retargetsTo([p(panelSpec({ kind: "placeholder", slot: "preview" }))], "prototype", "a2"), true);
  // A layout the user built without a hierarchy keeps its panels: the pick opens a terminal.
  assert.equal(retargetsTo([p(panelSpec({ kind: "document", root: { kind: "task", task_id: "t1" }, path: "plan.md" })), p(panelSpec({ kind: "agent", agentId: "a1" }))], "review", "a2"), false);
  assert.equal(shownAgent(review, "review"), "a1");
  // KAI-122 lane E: Review's Worktree tab is a slot of its own and names the agent while Changes is closed.
  const worktree = p(panelSpec({ kind: "files", root: { kind: "workspace", agent_id: "a1" } }));
  assert.equal(templateSlot(worktree.params, "review"), "worktree");
  assert.equal(shownAgent([worktree, review[1]], "review"), "a1");
  assert.equal(retargetsTo([worktree, review[1]], "review", "a2"), true);
  assert.equal(retargetsTo([worktree, review[1]], "review", "a1"), false);
  assert.equal(shownAgent(review, "prototype"), null);
  assert.equal(templateSlot({ kind: "files", root: { kind: "project", project_id: "p1" } }, "prototype"), null);
  assert.equal(templateSlot({ kind: "files", root: { kind: "workspace", agent_id: "a1" } }, "prototype"), "hierarchy");
  assert.equal(boundElsewhere({ kind: "diff", agentId: "a1", path: "x", oldPath: null }, "a2", "t2"), true);
  assert.equal(boundElsewhere({ kind: "document", root: { kind: "task", task_id: "t2" }, path: "plan.md" }, "a2", "t2"), false);
  assert.equal(boundElsewhere({ kind: "library", taskId: "t1" }, "a2", "t2"), true);
  assert.equal(boundElsewhere({ kind: "document", root: { kind: "repository", project_id: "p1" }, path: "README.md" }, "a2", "t2"), false);
  assert.equal(boundElsewhere({ kind: "guideline", name: "x" }, "a2", "t2"), false);
});
