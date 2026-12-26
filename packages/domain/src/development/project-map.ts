// KAI-110 lane 2: the project dependency map, ported from Focus Queue's ProjectMap.swift
// (DevelopmentPlanOutline, ProjectMap, ProjectMapBuilder, PlanPhaseSections, and the pure part of
// ProjectMapGenerator.planningDocuments). Every task, plus ghost nodes for planned work no task
// covers yet, built deterministically from files on disk (no model).
// project-map-html.ts renders it; kairosd reads the files and writes project-map.html.
import { stepsIn } from "./catalog.js";
import { artifactsOf, fileNameForArtifact } from "./guideline-helpers.js";
import { linkedTaskIDs, phaseOfTask } from "./process.js";
import type { DevelopmentPhase, DevelopmentProcess } from "./model.js";

// ---- Development plan outline ----

export interface PlanSection {
  title: string;
  /** Cross-cutting tracks, out-of-scope lists, and other non-gating sections. */
  isTrack: boolean;
}

export interface PlanLeaf {
  id: string;
  title: string;
  sectionIndex: number;
  /** `[x]` in the plan: the owner checked the leaf off. */
  isChecked: boolean;
  /** The `Gate:` text, or null when the leaf states none. */
  gate: string | null;
  /** The raw `Deps:` text up to the first semicolon. */
  dependencyText: string;
  moduleText: string;
  /** Task IDs named in the `Task:` field. */
  taskField: string;
}

export interface PlanOutline {
  sections: PlanSection[];
  leaves: PlanLeaf[];
  /** Table rows and "<TASK> covers <leaves>" sentences, as raw text. */
  coverageText: { leafText: string; taskText: string }[];
}

/** The planning section ("A. Planning completion"): the map's Planning milestone. */
export const isPlanningSection = (s: PlanSection): boolean => !s.isTrack && /\bplanning\b/i.test(s.title);

const TRACK_HEADING = /cross-cutting|\btracks?\b|out of scope|non-gating|dependency (tree|spine)|triage|task set/i;
const LEAF_HEADER = /^\s{0,3}[-*]\s+(?:\[([ xX])\]\s+)?\*\*([A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)\.\s+(.+?)\*\*(.*)$/;
const FIELD_LABELS = ["Scope", "Modules", "Deps", "Docs", "Gate", "Task"];
export const TASK_ID_PATTERN = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const COVERS_PATTERN = /\b([A-Z][A-Z0-9]*-\d+)\s+covers\s+/g;
const TOKEN_PATTERN = /(?<![\w.§])[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*/g;
/** Swift `.whitespaces`: spaces and tabs, never newlines. */
const trimSpaces = (s: string): string => s.replace(/^[ \t]+|[ \t]+$/g, "");

/** The text after `Label:` up to the next known field label. */
export function planField(label: string, text: string): string | null {
  const start = text.indexOf(`${label}:`);
  if (start < 0) return null;
  let value = text.slice(start + label.length + 1);
  for (const other of FIELD_LABELS) {
    if (other === label) continue;
    const next = value.indexOf(` ${other}:`);
    if (next >= 0) value = value.slice(0, next);
  }
  const trimmed = trimSpaces(value);
  return trimmed === "" ? null : trimmed;
}

/** "ABC-3 covers A4 plus …, ABC-4 covers A5" → [("A4 plus …", "ABC-3"), ("A5", "ABC-4")]. */
export function coversSentences(line: string): { leafText: string; taskText: string }[] {
  const out: { leafText: string; taskText: string }[] = [];
  for (const match of line.matchAll(COVERS_PATTERN)) {
    let segment = line.slice(match.index! + match[0].length);
    const next = /\b[A-Z][A-Z0-9]*-\d+\b/.exec(segment);
    if (next) segment = segment.slice(0, next.index);
    const stop = /[.;](\s|$)/.exec(segment);
    if (stop) segment = segment.slice(0, stop.index);
    out.push({ leafText: segment, taskText: match[1]! });
  }
  return out;
}

export function parsePlanOutline(markdown: string): PlanOutline {
  const sections: PlanSection[] = [];
  const leaves: PlanLeaf[] = [];
  const coverage: { leafText: string; taskText: string }[] = [];
  let current: { leaf: PlanLeaf; body: string[] } | null = null;
  const finish = () => {
    if (current === null) return;
    const { leaf, body } = current;
    const text = [leaf.taskField, ...body].join(" ");
    leaf.gate = planField("Gate", text);
    // Only the list before the first semicolon counts, and "none …" means none.
    const depsField = planField("Deps", text);
    const deps = depsField === null ? "" : (depsField.split(";")[0] ?? "");
    leaf.dependencyText = deps.toLowerCase().startsWith("none") ? "" : deps;
    leaf.moduleText = planField("Modules", text) ?? "";
    leaf.taskField = planField("Task", text) ?? "";
    leaves.push(leaf);
    current = null;
  };
  for (const rawLine of markdown.split(/\r\n|\n|\r/)) {
    const line = trimSpaces(rawLine);
    if (line.startsWith("## ") || line === "##") {
      finish();
      const title = trimSpaces(line.slice(2));
      sections.push({ title, isTrack: TRACK_HEADING.test(title) });
      continue;
    }
    if (line.startsWith("#")) { finish(); continue; }
    const match = LEAF_HEADER.exec(rawLine);
    if (match) {
      finish();
      if (sections.length === 0) sections.push({ title: "Plan", isTrack: false });
      let title = trimSpaces(match[3]!);
      if (title.endsWith(".")) title = title.slice(0, -1);
      current = { leaf: { id: match[2]!, title, sectionIndex: sections.length - 1, isChecked: (match[1] ?? "").toLowerCase() === "x",
        gate: null, dependencyText: "", moduleText: "", taskField: match[4] ?? "" }, body: [] };
      continue;
    }
    if (line.startsWith("|")) {
      finish();
      const cells = line.split("|").map(trimSpaces).filter((c) => c !== "");
      if (cells.length >= 2) coverage.push({ leafText: cells[0]!, taskText: cells.slice(1).join(" ") });
      continue;
    }
    if (current !== null) {
      // Continuation lines are indented; a blank line or a new top-level bullet ends the leaf.
      if (line === "" || (!rawLine.startsWith(" ") && !rawLine.startsWith("\t"))) {
        finish();
      } else {
        (current as { body: string[] }).body.push(line);
        continue;
      }
    }
    coverage.push(...coversSentences(line));
  }
  finish();
  return { sections, leaves, coverageText: coverage };
}

/** Identifier-like tokens (`A1`, `0.1`, `1.9a`, `P.2`), skipping `§` section refs. */
export function planTokens(text: string): { token: string; start: number; end: number }[] {
  return [...text.matchAll(TOKEN_PATTERN)].map((m) => ({ token: m[0], start: m.index!, end: m.index! + m[0].length }));
}

/** Leaf IDs named in `text`, expanding `X–Y`, `X-Y`, and `X to Y` ranges in plan order. */
export function leafIDsIn(outline: PlanOutline, text: string): string[] {
  const order = outline.leaves.map((l) => l.id);
  const position = new Map<string, number>();
  order.forEach((id, i) => { if (!position.has(id)) position.set(id, i); });
  const result: string[] = [];
  let previous: { id: string; end: number } | null = null;
  for (const { token, start, end } of planTokens(text)) {
    const index = position.get(token);
    if (index === undefined) {
      if (token !== "to") previous = null;
      continue;
    }
    const from = previous === null ? undefined : position.get(previous.id);
    const between = previous === null ? "" : trimSpaces(text.slice(previous.end, start));
    if (previous !== null && from !== undefined && from < index && ["–", "—", "-", "to"].includes(between)) {
      result.push(...order.slice(from + 1, index + 1));
    } else {
      result.push(token);
    }
    previous = { id: token, end };
  }
  const seen = new Set<string>();
  return result.filter((id) => (seen.has(id) ? false : (seen.add(id), true)));
}

// ---- The map model ----

export type MapAgentState = "working" | "attention" | "blocked" | "interrupted" | "idle";
export const MAP_STATE_LABELS: Readonly<Record<MapAgentState, string>> = {
  working: "Working", attention: "Needs you", blocked: "Blocked", interrupted: "Interrupted", idle: "Idle",
};

/** Attention wins over status; null hides a finished agent (ProjectMap.State). */
export function mapAgentState(status: string, attention: string | null | undefined): MapAgentState | null {
  switch (attention) {
    case "approval": case "question": return "attention";
    case "interrupted": return "interrupted";
    case "failed": case "incomplete": case "quotaExhausted": return "blocked";
    default: break;
  }
  switch (status) {
    case "working": return "working";
    case "blocked": return "blocked";
    case "idle": case "queued": return "idle";
    default: return null;
  }
}

export interface MapAgent {
  title: string;
  provider: string;
  status: string;
  /** The attention label shown to people ("Needs approval"). */
  attention: string | null;
  summary: string;
  /** The attention case (`approval`, `interrupted`, …), for the state color. */
  attentionKind?: string | null;
}

export type MapNodeKind = "task" | "ghost" | "module" | "file";

export interface MapNode {
  id: string;
  kind: MapNodeKind;
  title: string;
  /** Task status for tasks; `missing` for ghosts. */
  status: string;
  lane: number;
  leaves: string[];
  gate: string | null;
  phase: string | null;
  agents: MapAgent[];
  reason: string | null;
  /** The tree parent when it is not a dependency: a document's folder card, or a module. */
  parent?: string | null;
  /** A document's link, relative to the map file or absolute. */
  path?: string | null;
  /** The task a copy stands for (a module's task shown under it). */
  ref?: string | null;
}

/** The task a card acts on, if any. */
export const mapNodeTaskID = (n: MapNode): string | null => (n.kind === "task" ? (n.ref ?? n.id) : null);

export interface MapDocument {
  id: string;
  title: string;
  /** `accepted`, `draft`, or `missing`. */
  status: string;
  path: string | null;
  parent?: string | null;
  reason?: string | null;
}

export interface MapEdge {
  from: string;
  to: string;
  /** `plan` (a Deps line) or `task` (a development.json dependency). */
  source: "plan" | "task";
}

export interface MapLane {
  title: string;
  isTrack: boolean;
  fullTitle?: string | null;
  /** `planning` or `modules` for those milestones. */
  role?: string | null;
  /** Where tasks without an in-milestone prerequisite hang. */
  defaultParent?: string | null;
}

export interface ProjectMap {
  projectID: string;
  projectName: string;
  planFile: string | null;
  currentPhase: string;
  /** Epoch milliseconds. */
  generatedAt: number;
  lanes: MapLane[];
  nodes: MapNode[];
  edges: MapEdge[];
  /** The milestone the project is in now; the map opens on it. */
  currentLane?: number | null;
}

/** A task as the map reads it. */
export interface MapTicket {
  id: string;
  title: string;
  status: string;
  isOpen: boolean;
}

export const DEVPLAN_DOCUMENT_ID = "doc:devplan.md";
export const PROJECT_MAP_FILE = "project-map.html";
/** Statuses that mean the task will never do the work; they do not cover a leaf. */
const ABANDONED = new Set(["cancelled", "canceled"]);

/** "Phase 0 — Feasibility" → "Feasibility"; a bare "Phase 2" becomes "Milestone 2". */
export function milestoneTitle(raw: string): string {
  let title = raw.split("`").join("");
  const numberedMatch = /^\s*phase\s+([0-9]+|[A-Za-z])\b/i.exec(title);
  const numbered = numberedMatch === null ? null : (numberedMatch[0].split(/\s+/).filter((w) => w !== "").pop() ?? "");
  title = title.replace(/^\s*(?:phase\s+(?:[0-9]+|[A-Za-z])\b|[A-Z0-9]{1,2}\.(?=\s))\s*[—–:.-]?\s*/i, "");
  title = title.replace(/\s*\([^)]*\)\s*$/, "");
  title = title.replace(/\s*\bphases?\b\s*/gi, " ").replace(/^[\s—–:\-.]+|[\s—–:\-.]+$/g, "");
  if (title === "") return numbered === null ? raw : `Milestone ${numbered}`;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

/** The part of a title that names its leaf: before the first colon (within 40 characters), or the first word. */
export function titleLabel(title: string): string {
  const colon = title.indexOf(":");
  if (colon >= 0 && Array.from(title.slice(0, colon)).length <= 40) return title.slice(0, colon);
  return title.split(" ").filter((w) => w !== "")[0] ?? "";
}

/** Maps process phases onto the plan's own sections (PlanPhaseSections). */
class PlanPhaseSections {
  private readonly outline: PlanOutline;
  private readonly isOpen: (leafID: string) => boolean;
  constructor(outline: PlanOutline, isOpen: (leafID: string) => boolean) { this.outline = outline; this.isOpen = isOpen; }

  titled(title: string): number | null {
    const match = /\bPhase\s+([0-9]+|[A-Z])\b/.exec(title);
    if (!match) return null;
    return this.named(match[0].split(/\s+/).pop() ?? "");
  }

  named(token: string): number | null {
    const index = this.outline.sections.findIndex((s) => {
      if (s.isTrack) return false;
      const m = /^Phase\s+([0-9]+|[A-Z])\b/.exec(s.title);
      return m !== null && m[0].split(/\s+/).pop() === token;
    });
    return index < 0 ? null : index;
  }

  get numbered(): { number: number; index: number }[] {
    return this.outline.sections.flatMap((s, index) => {
      if (s.isTrack) return [];
      const m = /^Phase\s+[0-9]+\b/.exec(s.title);
      const n = m === null ? NaN : Number.parseInt(m[0].split(/\s+/).pop() ?? "", 10);
      return Number.isNaN(n) ? [] : [{ number: n, index }];
    }).sort((a, b) => a.number - b.number);
  }

  forPhase(phase: DevelopmentPhase): number | null {
    const build = this.numbered.filter((e) => e.number >= 1);
    switch (phase) {
      case "planning": {
        const i = this.outline.sections.findIndex((s) => !s.isTrack && s.title.toLowerCase().includes("planning"));
        return i >= 0 ? i : this.named("0");
      }
      case "phase0": return this.named("0");
      case "implementation": {
        const open = build.find((e) => this.outline.leaves.some((l) => l.sectionIndex === e.index && this.isOpen(l.id)));
        return (open ?? build[0])?.index ?? null;
      }
      case "prerelease": return build.length >= 2 ? build[build.length - 2]!.index : (build[build.length - 1]?.index ?? null);
      case "release": return build[build.length - 1]?.index ?? null;
    }
  }
}

export interface MapBuildInput {
  projectID: string;
  projectName: string;
  process: DevelopmentProcess;
  tickets: readonly MapTicket[];
  outline: PlanOutline | null;
  planFile: string | null;
  agents: Readonly<Record<string, MapAgent[]>>;
  moduleIDs?: readonly string[];
  documents?: readonly MapDocument[];
  now?: number;
}

const tokensUpper = (text: string): string[] => planTokens(text).map((t) => t.token.toUpperCase());
/** A person on Windows records a file with "\" (see lastComponent in module-files.ts). */
const lastPathComponent = (p: string): string => p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1);
const PHASE_TITLE: Readonly<Record<DevelopmentPhase, string>> = {
  planning: "Planning", phase0: "Phase 0", implementation: "Modules", prerelease: "Phase N−1", release: "Phase N",
};

export function buildProjectMap(input: MapBuildInput): ProjectMap {
  const { process, tickets } = input;
  const outline: PlanOutline = input.outline ?? { sections: [], leaves: [], coverageText: [] };
  const documents = input.documents ?? [];
  const moduleIDs = input.moduleIDs ?? [];
  const planFile = input.planFile;
  const ticketIDs = new Set(tickets.map((t) => t.id.toUpperCase()));
  const taskIDsIn = (text: string): string[] => [...text.matchAll(TASK_ID_PATTERN)].map((m) => m[0].toUpperCase()).filter((id) => ticketIDs.has(id));
  const isPlanning = (section: number): boolean => outline.sections[section] !== undefined && isPlanningSection(outline.sections[section]!);

  // Leaf → tasks that claim it.
  const claims = new Map<string, string[]>();
  const claim = (leaf: string, task: string) => {
    const list = claims.get(leaf) ?? [];
    if (!list.includes(task)) { list.push(task); claims.set(leaf, list); }
  };
  for (const leaf of outline.leaves) for (const task of taskIDsIn(leaf.taskField)) claim(leaf.id, task);
  for (const { leafText, taskText } of outline.coverageText) {
    const tasks = taskIDsIn(taskText);
    if (tasks.length === 0) continue;
    for (const leaf of leafIDsIn(outline, leafText)) for (const task of tasks) claim(leaf, task);
  }
  for (const t of tickets) for (const leaf of leafIDsIn(outline, titleLabel(t.title))) claim(leaf, t.id.toUpperCase());

  const lanes: MapLane[] = outline.sections.map((s) => ({ title: s.title, isTrack: s.isTrack }));
  let nodes: MapNode[] = [];
  const nodeIndex = new Map<string, number>();
  const leafNodes = new Map<string, string[]>();
  const addLeafNode = (leaf: string, id: string) => leafNodes.set(leaf, [...(leafNodes.get(leaf) ?? []), id]);
  const leafOrder = new Map<string, number>();
  outline.leaves.forEach((l, i) => { if (!leafOrder.has(l.id)) leafOrder.set(l.id, i); });
  const byID = new Map<string, MapTicket>();
  for (const t of tickets) if (!byID.has(t.id.toUpperCase())) byID.set(t.id.toUpperCase(), t);
  const leafByID = (id: string): PlanLeaf | undefined => outline.leaves.find((l) => l.id === id);

  // Each task sits in the lane of the first leaf it claims, in plan order.
  const taskLeaves = new Map<string, string[]>();
  for (const [leaf, tasks] of claims) for (const task of tasks) taskLeaves.set(task, [...(taskLeaves.get(task) ?? []), leaf]);
  for (const [task, list] of taskLeaves) taskLeaves.set(task, [...list].sort((a, b) => (leafOrder.get(a) ?? 0) - (leafOrder.get(b) ?? 0)));

  let unlinkedLane: number | null = null;
  let planningLane: number | null = (() => { const i = outline.sections.findIndex(isPlanningSection); return i < 0 ? null : i; })();
  if (planningLane === null && documents.length > 0) {
    lanes.push({ title: "Planning", isTrack: false });
    planningLane = lanes.length - 1;
  }
  const phaseSection = new PlanPhaseSections(outline, (leafID) => {
    const leaf = leafByID(leafID);
    if (leaf === undefined || leaf.isChecked) return false;
    const covering = claims.get(leafID) ?? [];
    return covering.length === 0 || covering.some((id) => byID.get(id)?.isOpen ?? false);
  });
  for (const t of tickets) {
    const id = t.id.toUpperCase();
    const leaves = taskLeaves.get(id) ?? [];
    let lane: number;
    let reason: string | null = null;
    const placed = leaves.map(leafByID).filter((l): l is PlanLeaf => l !== undefined);
    const leaf = placed.find((l) => !isPlanning(l.sectionIndex)) ?? placed[0];
    const section = leaf !== undefined ? null
      : phaseSection.titled(t.title)
        ?? leafIDsIn(outline, t.title).map((x) => leafByID(x)?.sectionIndex).find((x): x is number => x !== undefined)
        ?? (() => {
          const phase = phaseOfTask(process, id);
          return phase === null ? null : phase === "planning" ? planningLane : phaseSection.forPhase(phase);
        })();
    if (leaf !== undefined) {
      lane = leaf.sectionIndex;
    } else if (section !== null && section !== undefined) {
      lane = section;
      reason = "Supports this milestone; it does not claim a plan leaf.";
    } else {
      // A link without a step is the process's own "outside the process" marker.
      const outside = process.links[id] !== undefined;
      const full = outside ? "Outside the development process" : "Not linked to a milestone";
      if (unlinkedLane === null) {
        lanes.push({ title: "Other work", isTrack: true, fullTitle: full });
        unlinkedLane = lanes.length - 1;
      } else if (lanes[unlinkedLane]!.fullTitle !== full) {
        lanes[unlinkedLane]!.fullTitle = "Outside the development process or not linked to a milestone";
      }
      lane = unlinkedLane;
      reason = outside ? "Marked outside the development process (a side question or chore)."
        : "No plan leaf, phase in its title, or process phase places it.";
    }
    nodeIndex.set(id, nodes.length);
    nodes.push({ id, kind: "task", title: t.title, status: t.status.toLowerCase(), lane, leaves,
      gate: leaves.map((l) => leafByID(l)?.gate ?? null).find((g): g is string => g !== null) ?? null,
      phase: null, agents: input.agents[id] ?? [], reason });
    for (const l of leaves) addLeafNode(l, id);
  }

  // Ghosts: planned leaves with an unmet gate and no live covering task.
  for (const leaf of outline.leaves) {
    const live = (leafNodes.get(leaf.id) ?? []).filter((x) => !ABANDONED.has(byID.get(x)?.status.toLowerCase() ?? ""));
    if (live.length > 0 || leaf.isChecked) continue;
    const section = outline.sections[leaf.sectionIndex];
    if (!(leaf.gate !== null || section?.isTrack === false)) continue;
    const id = `ghost:${leaf.id}`;
    nodeIndex.set(id, nodes.length);
    nodes.push({ id, kind: "ghost", title: `${leaf.id}. ${leaf.title}`, status: "missing", lane: leaf.sectionIndex,
      leaves: [leaf.id], gate: leaf.gate, phase: null, agents: [],
      reason: leafNodes.get(leaf.id) === undefined ? `Planned in ${planFile ?? "the development plan"} with no task yet.` : "Its only tasks were cancelled." });
    addLeafNode(leaf.id, id);
  }

  // Planning documents: one card per catalog file, notes and module designs under folders.
  if (planningLane !== null) {
    for (const d of documents) {
      nodeIndex.set(d.id, nodes.length);
      nodes.push({ id: d.id, kind: "file", title: d.title, status: d.status, lane: planningLane, leaves: [], gate: null,
        phase: null, agents: [], reason: d.reason ?? null, parent: d.parent ?? null, path: d.path });
    }
  }

  // The Modules milestone: one card per tracked module or module file.
  const mentioned = new Set(tokensUpper([...tickets.map((t) => t.title), ...outline.leaves.map((l) => `${l.moduleText} ${l.title}`)].join(" ")));
  let moduleLane: number | null = null;
  const moduleKeys: { node: string; key: string; linked: string[] }[] = [];
  const moduleNode = (id: string, kind: MapNodeKind, title: string, status: string, reason: string) => {
    if (moduleLane === null) {
      lanes.push({ title: "Modules", isTrack: false, fullTitle: "Modules", role: "modules" });
      moduleLane = lanes.length - 1;
    }
    nodeIndex.set(id, nodes.length);
    nodes.push({ id, kind, title, status, lane: moduleLane, leaves: [], gate: null, phase: null, agents: [], reason });
  };
  for (const module of process.modules) {
    const linked = linkedTaskIDs(process, { module: module.id }).map((id) => byID.get(id)).filter((t): t is MapTicket => t !== undefined);
    const lowered = module.name.toLowerCase();
    const named = mentioned.has(module.name.toUpperCase()) || mentioned.has(module.id.toUpperCase())
      || tickets.some((t) => t.title.toLowerCase().includes(lowered));
    const title = milestoneTitle(module.name);
    const real = module.qaAccepted || module.implemented || linked.length > 0 || named;
    moduleKeys.push({ node: real ? `module:${module.id}` : `ghost:module:${module.id}`, key: module.id.toUpperCase(), linked: linked.map((t) => t.id.toUpperCase()) });
    if (!real) {
      moduleNode(`ghost:module:${module.id}`, "ghost", title, "missing", "Tracked module with unaccepted criteria and no linked task.");
      continue;
    }
    const open = linked.some((t) => t.isOpen);
    const status = module.qaAccepted ? "resolved" : module.implemented ? "qa"
      : (open || module.selectedStatus === "inProgress") ? "in-progress" : "backlog";
    const count = linked.length;
    moduleNode(`module:${module.id}`, "module", title, status,
      count === 0 ? "Named in the plan; no task is linked yet." : `${count} linked task${count === 1 ? "" : "s"}.`);
  }
  for (const moduleID of moduleIDs) {
    // A module file a tracked module already stands for adds no card.
    const key = moduleID.toLowerCase();
    const covered = process.modules.some((m) => m.id.toLowerCase() === key || m.name.toUpperCase().startsWith(moduleID.toUpperCase())
      || (m.file !== undefined && lastPathComponent(m.file).toLowerCase().startsWith(`${key}-`)));
    if (covered || nodeIndex.has(`module:${key}`) || nodeIndex.has(`ghost:module:${key}`)) continue;
    const isMentioned = mentioned.has(moduleID.toUpperCase());
    moduleKeys.push({ node: isMentioned ? `module:${key}` : `ghost:module:${key}`, key: moduleID.toUpperCase(), linked: [] });
    if (isMentioned) moduleNode(`module:${key}`, "module", moduleID.toUpperCase(), "backlog", "Module design file, named in the plan or a task.");
    else moduleNode(`ghost:module:${key}`, "ghost", moduleID.toUpperCase(), "missing", "Module design file exists, but no task or plan leaf names it.");
  }

  // Under each module, the tasks that build it (copies; the task's own card stays put).
  if (moduleLane !== null) {
    const leafModules = new Map<string, Set<string>>();
    for (const leaf of outline.leaves) leafModules.set(leaf.id, new Set(tokensUpper(leaf.moduleText)));
    for (const { node: moduleNodeID, key, linked } of moduleKeys) {
      if (!nodeIndex.has(moduleNodeID)) continue;
      const related = [...linked];
      for (const t of tickets) {
        const id = t.id.toUpperCase();
        if (!related.includes(id) && (taskLeaves.get(id) ?? []).some((l) => leafModules.get(l)?.has(key) ?? false)) related.push(id);
      }
      for (const id of related) {
        const t = byID.get(id);
        if (t === undefined) continue;
        const copy = `${moduleNodeID}>${id}`;
        nodeIndex.set(copy, nodes.length);
        nodes.push({ id: copy, kind: "task", title: t.title, status: t.status.toLowerCase(), lane: moduleLane, leaves: taskLeaves.get(id) ?? [],
          gate: null, phase: null, agents: input.agents[id] ?? [], reason: "Builds this module.", parent: moduleNodeID, ref: id });
      }
      const at = nodeIndex.get(moduleNodeID)!;
      if (nodes[at]!.kind === "ghost" && related.length > 0) { nodes[at]!.kind = "module"; nodes[at]!.status = "backlog"; }
    }
  }

  // Edges: plan Deps through leaf → node, then explicit task dependencies.
  const edges: MapEdge[] = [];
  const seen = new Set<string>();
  const connect = (from: string, to: string, source: MapEdge["source"]) => {
    if (from === to || !nodeIndex.has(from) || !nodeIndex.has(to) || seen.has(`${from}\u0001${to}`)) return;
    seen.add(`${from}\u0001${to}`);
    edges.push({ from, to, source });
  };
  for (const leaf of outline.leaves) {
    const targets = leafNodes.get(leaf.id) ?? [];
    const prerequisites = [...leafIDsIn(outline, leaf.dependencyText).flatMap((l) => leafNodes.get(l) ?? []), ...taskIDsIn(leaf.dependencyText)];
    for (const target of targets) for (const p of prerequisites) connect(p, target, "plan");
  }
  for (const [task, prereqs] of Object.entries(process.dependencies).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (const p of prereqs) connect(p.toUpperCase(), task.toUpperCase(), "task");
  }

  // Milestones in process order: Planning, the plan's phases with Modules after Phase 0, then other work.
  const order = outline.sections.map((_, i) => i).filter((i) => i !== planningLane);
  if (moduleLane !== null) {
    const zero = phaseSection.named("0");
    const after = zero === null ? -1 : order.indexOf(zero);
    order.splice(after >= 0 ? after + 1 : 0, 0, moduleLane);
  }
  if (unlinkedLane !== null) order.push(unlinkedLane);
  if (planningLane !== null) {
    order.unshift(planningLane);
    lanes[planningLane]!.role = "planning";
    if (documents.some((d) => d.id === DEVPLAN_DOCUMENT_ID)) lanes[planningLane]!.defaultParent = DEVPLAN_DOCUMENT_ID;
  }
  const currentSection = process.currentPhase === "planning" ? planningLane : phaseSection.forPhase(process.currentPhase);
  const remap = new Map<number, number>();
  order.forEach((lane, i) => { if (!remap.has(lane)) remap.set(lane, i); });
  const orderedLanes = order.map((index) => {
    const lane = { ...lanes[index]! };
    if (index === planningLane) {
      lane.fullTitle = lane.title;
      lane.title = "Planning";
    } else if (index < outline.sections.length) {
      lane.fullTitle = lane.title;
      lane.title = milestoneTitle(lane.title);
    }
    return lane;
  });
  nodes = nodes.flatMap((n) => {
    const lane = remap.get(n.lane);
    return lane === undefined ? [] : [{ ...n, lane }];
  });

  // Plan order inside each lane; documents lead Planning; tasks outside the plan keep their order.
  const ticketOrder = new Map<string, number>();
  tickets.forEach((t, i) => { if (!ticketOrder.has(t.id.toUpperCase())) ticketOrder.set(t.id.toUpperCase(), i); });
  const BIG = Number.MAX_SAFE_INTEGER;
  const ranked = nodes.map((n, offset) => ({ n, key: [n.lane, n.kind === "file" ? 0 : 1,
    n.leaves[0] === undefined ? BIG : (leafOrder.get(n.leaves[0]) ?? BIG), ticketOrder.get(n.ref ?? n.id) ?? BIG, offset] }));
  ranked.sort((a, b) => {
    for (let i = 0; i < a.key.length; i++) if (a.key[i] !== b.key[i]) return a.key[i]! - b.key[i]!;
    return 0;
  });
  nodes = ranked.map((r) => r.n);

  return {
    projectID: input.projectID, projectName: input.projectName, planFile, currentPhase: PHASE_TITLE[process.currentPhase],
    generatedAt: input.now ?? Date.now(), lanes: orderedLanes, nodes, edges,
    currentLane: currentSection === null ? null : (remap.get(currentSection) ?? null),
  };
}

// ---- Planning documents (ProjectMapGenerator.planningDocuments, pure) ----

export const DOCUMENT_TITLES: Readonly<Record<string, string>> = {
  "concept.md": "Concept", "research.md": "Research", "design.md": "System design", "prd.md": "PRD",
  "technical-design.md": "Technical design", "devplan.md": "Development plan",
  "agent-contract.md": "Agent contract", "orchestration.md": "Orchestration",
};
/** Project files that are the queue's own records, not planning documents. */
export const RECORD_FILES: ReadonlySet<string> = new Set(["plan.md", "data.md", "evidence.md", "agent-log.md"]);

/** A module design file as the map needs it. */
export interface MapModuleFile {
  fileName: string;
  displayTitle: string;
  oneLine: string;
  /** Absolute file URL (`file:///…`). */
  url: string;
  moduleID: string | null;
}

/** URL path encoding (Foundation's .urlPathAllowed). */
export function hrefPath(relative: string): string {
  return relative.replace(/[^A-Za-z0-9\-._~!$&'()*+,;=:@/]/g, (c) => Array.from(new TextEncoder().encode(c), (b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""));
}

function humanized(name: string): string {
  const dot = name.lastIndexOf(".");
  const base = (dot > 0 ? name.slice(0, dot) : name).split("-").join(" ").split("_").join(" ");
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/**
 * The Planning milestone's cards. `exists(name)` answers for a project-folder file; `listing`
 * is the sorted Markdown-and-other names of the project folder and its `archive/` folder.
 */
export function planningDocuments(process: DevelopmentProcess, moduleFiles: readonly MapModuleFile[],
  exists: (name: string) => boolean, listing: { root: readonly string[]; archive: readonly string[] }): MapDocument[] {
  const documents: MapDocument[] = [];
  const catalogNames = new Set<string>();
  for (const step of stepsIn("planning")) {
    if (step.id === "modules") {
      const folder = "doc:modules";
      documents.push({ id: folder, title: "Module designs", status: moduleFiles.length === 0 ? "missing" : "draft", path: null,
        reason: moduleFiles.length === 0 ? "No module design files yet." : `${moduleFiles.length} module design file${moduleFiles.length === 1 ? "" : "s"}.` });
      for (const file of moduleFiles) {
        documents.push({ id: `doc:module:${file.fileName}`, title: file.displayTitle, status: "draft", path: file.url, parent: folder,
          reason: file.oneLine === "" ? null : file.oneLine });
      }
      continue;
    }
    const accepted = new Set(process.steps[step.id]?.checkedArtifacts ?? []);
    for (const artifact of artifactsOf(process, step)) {
      const name = fileNameForArtifact(process, artifact);
      catalogNames.add(name.toLowerCase());
      const present = exists(name);
      documents.push({ id: `doc:${artifact}`, title: DOCUMENT_TITLES[artifact] ?? humanized(name),
        status: !present ? "missing" : accepted.has(artifact) ? "accepted" : "draft",
        path: present ? hrefPath(name) : null, reason: present ? step.title : `${step.title}: not written yet.` });
    }
  }
  // Everything else written during planning reads as research.
  const notes: string[] = [];
  for (const [folder, names] of [["", listing.root], ["archive/", listing.archive]] as const) {
    for (const name of [...names].sort()) {
      const lowered = name.toLowerCase();
      if (lowered.endsWith(".md") && !RECORD_FILES.has(lowered) && !catalogNames.has(lowered)) notes.push(folder + name);
    }
  }
  for (const note of notes) {
    documents.push({ id: `doc:note:${note}`, title: humanized(lastPathComponent(note)), status: "draft", path: hrefPath(note),
      parent: "doc:research.md", reason: `Research or reference note: ${note}.` });
  }
  return documents;
}
