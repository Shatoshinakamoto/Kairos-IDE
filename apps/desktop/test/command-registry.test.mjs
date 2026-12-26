// KAI-091 lane 10: the Kairos keyboard contract and command registry (M14 focus rules,
// decision B). Pure modules under node: reserved shortcuts, routing (an unmatched or
// disabled key falls through to the focused element), the Cmd+W lease rule, fuzzy ranking,
// and palette navigation.
import "./all-features.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { RESERVED_SHORTCUTS, detectPlatform, formatShortcut, matches } from "../dist/renderer/commands/keyboard.js";
import { CommandRegistry } from "../dist/renderer/commands/registry.js";
import { appCommands, appRegistry, canClosePanel, IDLE_CONTEXT } from "../dist/renderer/commands/app-commands.js";
import { fuzzyMatch } from "../dist/renderer/commands/fuzzy.js";
import { agentLabel, containsWords, firstEnabled, highlightRuns, moveSelection, paletteItems, rankItems } from "../dist/renderer/commands/palette-model.js";
import { modalOpen, terminalFocus } from "../dist/renderer/commands/focus.js";
import { paletteKey } from "../dist/renderer/commands/Palette.js";
import { composing, SWALLOWED_WHEN_DISABLED } from "../dist/renderer/commands/keyboard.js";

const key = (k, mods = {}) => ({ key: k, code: /^[0-9]$/.test(k) ? `Digit${k}` : `Key${k.toUpperCase()}`, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });
const cmd = (k, mods = {}) => key(k, { metaKey: true, ...mods });

function recorder() {
  const calls = [];
  const actions = Object.fromEntries(["togglePalette", "setMode", "newTask", "toggleRail", "closePanel", "resetLayout", "toggleInspector"].map((name) => [name, (...args) => calls.push([name, ...args])]));
  return { calls, actions };
}
const ctx = (over = {}) => ({ ...IDLE_CONTEXT, hasProject: true, activePanelId: "document:task:t1:plan.md", ...over });

test("the reserved set is exactly the nine documented shortcuts", () => {
  assert.deepEqual(Object.fromEntries(Object.entries(RESERVED_SHORTCUTS).map(([id, s]) => [id, formatShortcut(s, "mac")])), {
    "palette.toggle": "⌘K", "mode.supervise": "⌘1", "mode.review": "⌘2", "mode.prototype": "⌘3", "task.new": "⇧⌘N", "rail.toggle": "⌘B", "panel.close": "⌘W", "process.open": "⇧⌘D",
    "settings.open": "⌘,", // KAI-127
  });
  assert.equal(formatShortcut(RESERVED_SHORTCUTS["task.new"], "other"), "Ctrl+Shift+N");
  // Every app command with a shortcut binds its reserved one; nothing else has a shortcut.
  const bound = appCommands(recorder().actions).filter((c) => c.shortcut !== undefined).map((c) => c.id).sort();
  assert.deepEqual(bound, Object.keys(RESERVED_SHORTCUTS).sort());
});

test("matching needs the platform's primary modifier, the exact shift state, and no alt", () => {
  const k = RESERVED_SHORTCUTS["palette.toggle"];
  assert.equal(matches(cmd("k"), k, "mac"), true);
  assert.equal(matches(cmd("K"), k, "mac"), true, "caps lock or a capital key still matches");
  assert.equal(matches(key("k", { ctrlKey: true }), k, "mac"), false, "Ctrl+K on macOS belongs to the terminal (kill line)");
  assert.equal(matches(key("k", { ctrlKey: true }), k, "other"), true);
  assert.equal(matches(cmd("k", { shiftKey: true }), k, "mac"), false);
  assert.equal(matches(cmd("k", { altKey: true }), k, "mac"), false);
  assert.equal(matches(cmd("k", { ctrlKey: true }), k, "mac"), false);
  assert.equal(matches(cmd("k", { isComposing: true }), k, "mac"), false, "IME composition is never a shortcut");
  assert.equal(matches(cmd("k", { keyCode: 229 }), k, "mac"), false, "WKWebView's composing keyCode 229 is never a shortcut");
  assert.equal(composing({ isComposing: false, keyCode: 229 }), true);
  assert.equal(composing({ isComposing: false, keyCode: 13 }), false);
  assert.equal(matches(key("k"), k, "mac"), false);
  assert.equal(matches(cmd("N", { shiftKey: true }), RESERVED_SHORTCUTS["task.new"], "mac"), true);
  assert.equal(matches({ ...cmd("!"), code: "Digit1", shiftKey: false }, RESERVED_SHORTCUTS["mode.supervise"], "mac"), true, "digits match by code");
  assert.equal(detectPlatform({ platform: "MacIntel" }), "mac");
  assert.equal(detectPlatform({ platform: "Linux x86_64", userAgent: "X11" }), "other");
});

test("the registry refuses duplicate ids and any shortcut outside the reserved set", () => {
  const registry = new CommandRegistry();
  registry.register({ id: "palette.toggle", title: "Palette", shortcut: { key: "k" }, run() {} });
  assert.throws(() => registry.register({ id: "palette.toggle", title: "Again", run() {} }), /already registered/);
  assert.throws(() => registry.register({ id: "my.command", title: "Grab Cmd+E", shortcut: { key: "e" }, run() {} }), /reserved set/);
  assert.throws(() => registry.register({ id: "rail.toggle", title: "Wrong key", shortcut: { key: "r" }, run() {} }), /reserved set/);
  const off = registry.register({ id: "plain", title: "No shortcut", run() {} });
  assert.equal(registry.list().length, 2); off(); assert.equal(registry.get("plain"), undefined);
});

test("a focused terminal receives every key outside the reserved set: forKey answers null for them", () => {
  const { actions } = recorder();
  const registry = appRegistry(actions);
  const typing = ctx({ terminalFocused: true, terminalHasLease: true });
  const passthrough = [key("a"), key("c", { ctrlKey: true }), key("d", { ctrlKey: true }), key("w", { ctrlKey: true }), key("b", { ctrlKey: true }), key("k", { ctrlKey: true }),
    key("Enter"), key("Tab"), key("ArrowUp"), key("Escape"), cmd("c"), cmd("v"), cmd("a"), cmd("z"), cmd("4"), cmd("k", { altKey: true }), cmd("1", { shiftKey: true }), key("1", { altKey: true }), key("F5")];
  for (const input of passthrough) assert.equal(registry.forKey(input, typing, "mac"), null, JSON.stringify(input));
  // The reserved ones still reach the app from a terminal, except Cmd+W while it holds input.
  for (const [k, id, mods] of [["k", "palette.toggle"], ["1", "mode.supervise"], ["2", "mode.review"], ["3", "mode.prototype"], ["b", "rail.toggle"], ["n", "task.new", { shiftKey: true }]]) {
    assert.equal(registry.forKey(cmd(k, mods), typing, "mac")?.id, id, k);
  }
  assert.equal(registry.forKey(cmd("w"), typing, "mac"), null, "Cmd+W stays with a terminal that holds the lease");
});

test("Cmd+W closes the active panel only when focus is not in a lease-holding terminal", () => {
  const { calls, actions } = recorder();
  const registry = appRegistry(actions);
  const run = (c) => { const spec = registry.forKey(cmd("w"), c, "mac"); if (spec !== null) spec.run(c); return spec?.id ?? null; };
  assert.equal(run(ctx()), "panel.close", "a document panel");
  assert.equal(run(ctx({ terminalFocused: true, terminalHasLease: false, activePanelId: "agent:a1" })), "panel.close", "a terminal another client holds");
  assert.equal(run(ctx({ terminalFocused: true, terminalHasLease: true, activePanelId: "agent:a1" })), null);
  assert.equal(run(ctx({ activePanelId: null })), null, "nothing to close");
  assert.equal(run(ctx({ modalOpen: true })), null);
  assert.deepEqual(calls, [["closePanel", "document:task:t1:plan.md"], ["closePanel", "agent:a1"]]);
  assert.equal(canClosePanel(ctx({ terminalFocused: false, terminalHasLease: true })), true, "a lease without focus does not block");
});

test("app shortcuts wait while a modal sheet is open; while the palette is open only Cmd+K closes it", () => {
  const { calls, actions } = recorder();
  const registry = appRegistry(actions);
  for (const input of [cmd("k"), cmd("1"), cmd("b"), cmd("n", { shiftKey: true })]) assert.equal(registry.forKey(input, ctx({ modalOpen: true }), "mac"), null);
  const open = ctx({ paletteOpen: true });
  assert.equal(registry.forKey(cmd("k"), open, "mac")?.id, "palette.toggle");
  for (const input of [cmd("1"), cmd("b"), cmd("w"), cmd("n", { shiftKey: true })]) assert.equal(registry.forKey(input, open, "mac"), null);
  assert.equal(registry.forKey(cmd("n", { shiftKey: true }), ctx({ hasProject: false }), "mac"), null, "New Task needs a project");
  for (const k of ["1", "2", "3"]) registry.forKey(cmd(k), ctx(), "mac").run(ctx());
  assert.deepEqual(calls, [["setMode", "supervise"], ["setMode", "review"], ["setMode", "prototype"]]);
  assert.equal(registry.run("layout.reset", ctx()), true);
  assert.equal(registry.run("task.new", ctx({ hasProject: false })), false, "run refuses a disabled command");
});

test("the lease reading: only a terminal view with no notice holds input; ended, gap, error and lease notices do not", () => {
  const el = (wrap) => ({ closest: (s) => (s === ".terminal-wrap" ? wrap : null), querySelector: () => null });
  const wrap = (text) => ({ closest: () => null, querySelector: (s) => (s === ".notice" && text !== null ? { textContent: text } : null) });
  assert.deepEqual(terminalFocus(el(wrap(null))), { terminalFocused: true, terminalHasLease: true });
  // Review fix: an ended session, a stream gap, or an error used to count as holding input.
  for (const text of ["Input held by another client", "Input taken by another client Take over", "Keystrokes dropped: this view does not hold input.",
    "The session ended (exit 0)", "Output gap: replay restarted", "E_HOST_LOST: no PTY host is reachable Retry"]) {
    assert.deepEqual(terminalFocus(el(wrap(text))), { terminalFocused: true, terminalHasLease: false }, text);
  }
  assert.deepEqual(terminalFocus(el(null)), { terminalFocused: false, terminalHasLease: false });
  assert.deepEqual(terminalFocus(null), { terminalFocused: false, terminalHasLease: false });
  assert.equal(modalOpen({ querySelector: (s) => (s.includes("aria-modal") ? {} : null) }), true);
  assert.equal(modalOpen({ querySelector: () => null }), false);
});

test("fuzzy matching: in-order subsequences, word starts and runs rank first, misses are null", () => {
  assert.deepEqual(fuzzyMatch("", "Anything"), { score: 0, indices: [] });
  assert.equal(fuzzyMatch("xyz", "Review mode"), null);
  assert.equal(fuzzyMatch("mr", "Review mode"), null, "order matters");
  assert.deepEqual(fuzzyMatch("rm", "Review mode").indices, [0, 7]);
  assert.ok(fuzzyMatch("rev", "Review mode").score > fuzzyMatch("rev", "Prototype: reveal").score, "a prefix beats a later word");
  assert.deepEqual(fuzzyMatch("tqr", "Toggle queue rail").indices, [0, 7, 13], "initials land on word starts");
  assert.ok(fuzzyMatch("close", "Close panel").score > fuzzyMatch("close", "Unclosed").score);
  assert.deepEqual(fuzzyMatch("new task", "New task").indices, [0, 1, 2, 4, 5, 6, 7]);
  // Review fix: the word-start preference alone skipped past the only later occurrence.
  assert.deepEqual(fuzzyMatch("rbom", "Rebase onto main branch")?.indices, [0, 2, 7, 12]);
  assert.deepEqual(fuzzyMatch("abc", "axbc b")?.indices, [0, 2, 3]);
  for (const [q, t] of [["rbom", "Rebase onto main branch"], ["abc", "axbc b"], ["ace", "abcde"], ["oo", "foo bar o"], ["ab", "a b ab"]]) {
    const plain = (() => { let at = 0; for (const ch of q) { at = t.toLowerCase().indexOf(ch, at); if (at === -1) return false; at += 1; } return true; })();
    assert.equal(fuzzyMatch(q, t) !== null, plain, `${q} in ${t}: a subsequence always matches`);
  }
  assert.deepEqual(highlightRuns("Review", [0, 1]), [{ text: "Re", hit: true }, { text: "view", hit: false }]);
});

const TASKS = [
  { task_id: "t1", key: "KAI-091", title: "IDE MVP", status: "in-progress", agents: [
    { agent_id: "0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194", task_id: "t1", provider: "codex", provider_session_id: null, runtime: null, title: "Review diff", description: "Builds the Review mode diff." },
    { agent_id: "0193a6f0-bbbb-7d2a-9b3c-4d5e6f708195", task_id: "t1", provider: "claude", provider_session_id: null, runtime: null, title: null, description: null },
  ] },
  { task_id: "t2", key: "KAI-092", title: "Notifications", status: "backlog", agents: [] },
];

function sources(log) {
  return {
    commands: [
      { id: "mode.review", title: "Review mode", group: "Layout", shortcut: "⌘2", enabled: true, run: () => log.push("mode") },
      { id: "task.new", title: "New task", group: "Task", enabled: false, run: () => log.push("new") },
    ],
    tasks: TASKS,
    panels: [{ id: "welcome", title: "Welcome", kind: "welcome" }, { id: "agent:x", title: "Review diff", kind: "agent" }, { id: "document:task:t1:plan.md", title: "Plan", kind: "document" }],
    activePanelId: "document:task:t1:plan.md",
    openPlan: (task) => log.push(`plan:${task.task_id}`),
    openAgent: (id) => log.push(`agent:${id}`),
    focusPanel: (id) => log.push(`panel:${id}`),
  };
}

test("palette items: commands, open panels (not the active one or Welcome), agents by title, tasks open their plan", () => {
  const log = [];
  const items = paletteItems(sources(log));
  assert.deepEqual(items.map((i) => i.id), [
    "command:mode.review", "command:task.new", "panel:agent:x",
    "agent:0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194", "agent:0193a6f0-bbbb-7d2a-9b3c-4d5e6f708195", "task:t1", "task:t2",
  ]);
  const byId = Object.fromEntries(items.map((i) => [i.id, i]));
  assert.equal(byId["agent:0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194"].title, "Review diff");
  assert.equal(byId["agent:0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194"].detail, "Builds the Review mode diff.");
  assert.equal(byId["agent:0193a6f0-bbbb-7d2a-9b3c-4d5e6f708195"].title, "0193a6f0", "an unnamed agent shows its short ID");
  assert.equal(byId["agent:0193a6f0-bbbb-7d2a-9b3c-4d5e6f708195"].detail, "claude on KAI-091");
  assert.equal(byId["task:t1"].detail, "KAI-091: open plan");
  for (const id of ["command:mode.review", "panel:agent:x", "agent:0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194", "task:t2"]) byId[id].run();
  assert.deepEqual(log, ["mode", "panel:agent:x", "agent:0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194", "plan:t2"]);
  assert.equal(agentLabel({ agent_id: "abcdef0123", title: "  " }), "abcdef01");
});

test("ranking: title matches first, hidden keywords still find agents by ID and tasks by key, disabled rows sort last", () => {
  const items = paletteItems(sources([]));
  const empty = rankItems(items, "").map((i) => i.id);
  // Review nit: a disabled row sinks within its own group, so the Commands header never repeats.
  assert.deepEqual(empty.slice(0, 2), ["command:mode.review", "command:task.new"]);
  assert.equal(empty.at(-1), "task:t2");
  assert.equal(rankItems(items, "review")[0].id, "command:mode.review");
  assert.ok(rankItems(items, "review").some((i) => i.id === "agent:0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194"));
  assert.equal(rankItems(items, "bbbb")[0].id, "agent:0193a6f0-bbbb-7d2a-9b3c-4d5e6f708195", "an agent's full ID is searchable");
  assert.equal(rankItems(items, "KAI-092")[0].id, "task:t2");
  assert.equal(rankItems(items, "notif")[0].id, "task:t2");
  assert.deepEqual(rankItems(items, "zzzz"), []);
  assert.equal(rankItems(items, "", 3).length, 3);
});

test("hidden keywords and details match word by word, so a long description is not fuzzy noise", () => {
  const items = paletteItems(sources([]));
  // "Builds the Review mode diff." holds p..l..a..n as a subsequence, but not the word "plan".
  assert.equal(rankItems(items, "plan").some((i) => i.id === "agent:0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194"), false);
  assert.ok(rankItems(items, "plan").some((i) => i.id === "task:t1"), "tasks keep their 'plan' keyword");
  assert.equal(rankItems(items, "mode diff")[0].id, "agent:0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194", "description words still find the agent");
  assert.equal(containsWords("Builds the Review mode diff.", "  "), false);
});

test("palette keys: arrows and Ctrl+N/P move, Enter runs, Escape closes, Tab stays; IME keys are left to the composition", () => {
  const k = (key, extra = {}) => paletteKey({ key, ctrlKey: false, metaKey: false, ...extra });
  assert.deepEqual([k("ArrowDown"), k("n", { ctrlKey: true }), k("ArrowUp"), k("p", { ctrlKey: true }), k("Enter"), k("Escape"), k("Tab"), k("a"), k("n", { ctrlKey: true, metaKey: true })],
    ["down", "down", "up", "up", "run", "close", "trap", null, null]);
  // Review fix: WKWebView's committing Enter arrives with keyCode 229 and isComposing false.
  assert.equal(k("Enter", { keyCode: 229, isComposing: false }), null);
  assert.equal(k("Enter", { isComposing: true }), null);
  assert.equal(k("ArrowDown", { keyCode: 229 }), null);
  assert.equal(k("Escape", { keyCode: 229 }), null);
  assert.equal(k("Enter", { keyCode: 13, isComposing: false }), "run");
  assert.deepEqual([...SWALLOWED_WHEN_DISABLED], ["panel.close"]);
});

test("keyboard navigation wraps and skips disabled rows", () => {
  const rows = [{ enabled: false }, { enabled: true }, { enabled: false }, { enabled: true }];
  assert.equal(firstEnabled(rows), 1);
  assert.equal(moveSelection(rows, 1, 1), 3);
  assert.equal(moveSelection(rows, 3, 1), 1, "wraps forward");
  assert.equal(moveSelection(rows, 1, -1), 3, "wraps backward");
  assert.equal(moveSelection([{ enabled: false }], 0, 1), -1);
  assert.equal(moveSelection([], 0, 1), -1);
});
