// KAI-154: QChat's two modes. The Orchestrator's prompt carries the orchestrator rules, the action
// commands, and the NEEDS-YOU format; the App assistant's carries the app guide and settings and no
// orchestrator rules. Escalation lines parse out of a reply; attention records map to watch reasons;
// a running turn's stdout becomes live lines for both providers; and the per-agent notice is held
// only while the Orchestrator watches with Quiet on.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  escalationNotice, orchestratorHolds, orchestratorHoldSettings, parseEscalations, qchatAgentsOverview, qchatDocsCatalog, qchatLiveHeadline,
  qchatLiveLines, qchatLookingAt, lineReferences, mergeLookingAt, qchatModelDefaults, qchatSettingsCatalog, qchatTurnPrompt, qchatWatchEvent, QCHAT_ORCHESTRATOR_COLOR_DEFAULT, QCHAT_ORCHESTRATOR_PERMISSION_DEFAULT, isQChatColor,
  planChecklistDone, qchatOrchestratorsOverview, qchatOutsideTasks, QCHAT_WATCH, usageLimitHint, watchNote, watchReason, watchScreen, watchSettled, watchSettledText,
} from "../dist/qchat.js";
import { KAIROS_ORCHESTRATOR_RULES } from "../dist/development/index.js";
import { channelsForClass, NOTIFY_CLASSES, readNotifySettings, RECORD_NOTIFY_CLASSES } from "../dist/notifications.js";

const tab = { kind: "tab", selected: { project_id: "p1", name: "Kairos", task_keys: ["KAI-7"] }, projects: [{ project_id: "p1", name: "Kairos", workspace: "/repo" }], contract: "Signed orchestrator contract." };
const base = { supportDir: "/S", snapshot: "", recap: "", message: "status?" };

test("the Orchestrator's prompt has the orchestrator rules, its commands, and the NEEDS-YOU format; the App assistant's has none", () => {
  const orchestrator = qchatTurnPrompt({ ...base, provider: "claude", mode: "orchestrator", scope: tab, blocks: ["Agents block"] });
  assert.match(orchestrator, /^You are the Claude Orchestrator for Kairos\./);
  assert.ok(orchestrator.includes(KAIROS_ORCHESTRATOR_RULES));
  assert.ok(orchestrator.includes("Signed orchestrator contract."));
  assert.ok(orchestrator.includes("Agents block"));
  for (const command of ["kairos agent message", "kairos session resume", "kairos session create --task <KEY> --provider claude|codex", "kairos task status <KEY> qa"]) {
    assert.ok(orchestrator.includes(command), command);
  }
  assert.match(orchestrator, /NEEDS-YOU: <TASK-KEY> \| <agent_id or -> \| <question\|decision\|failure\|design\|approval\|other> \| /);
  assert.match(orchestrator, /--binary is not needed/);

  const assistant = qchatTurnPrompt({ ...base, provider: "codex", mode: "assistant", scope: tab, blocks: ["Settings block"] });
  assert.match(assistant, /^You are the Codex App assistant for Kairos\./);
  assert.ok(!assistant.includes(KAIROS_ORCHESTRATOR_RULES));
  assert.ok(!assistant.includes("Signed orchestrator contract."), "the App assistant never gets a contract");
  assert.ok(!assistant.includes("NEEDS-YOU"));
  assert.match(assistant, /kairos settings set <key> <value>/);
  assert.ok(assistant.includes("Settings block"));

  const watch = qchatTurnPrompt({ ...base, provider: "claude", mode: "orchestrator", scope: tab, message: "1. KAI-7 ...", watch: true });
  assert.ok(watch.includes("Watch event (written by Kairos, not by the user):\n1. KAI-7 ..."));
  assert.ok(!watch.includes("User request:\n1. KAI-7"));
});

test("KAI-227: a project's Orchestrator hears of its own project only; All's covers every Orchestrator and can message them", () => {
  const scope = { kind: "project", project_id: "p1", name: "Kairos", workspace: "/repo", task_keys: ["KAI-7"], contract: "Signed orchestrator contract." };
  const project = qchatTurnPrompt({ ...base, provider: "claude", mode: "orchestrator", scope });
  assert.match(project, /You are the Kairos Orchestrator\. You cover the Kairos project only/);
  assert.match(project, /Never read, message, approve, or change another project's tasks or agents/);
  assert.match(project, /Your project: Kairos \(p1\), workspace \/repo\. Its task keys: KAI-7\.\nSigned orchestrator contract\./);
  assert.match(project, /use `--project p1` instead/);
  assert.doesNotMatch(project, /kairos orchestrator message|Projects, all readable/);
  const asked = qchatTurnPrompt({ ...base, provider: "claude", mode: "orchestrator", scope, fromAll: true });
  assert.match(asked, /Request from the All Orchestrator \(not typed by the user; your reply goes back to it\):\nstatus\?/);
  assert.doesNotMatch(asked, /\nUser request:\n/);

  const all = qchatTurnPrompt({ ...base, provider: "claude", mode: "orchestrator", scope: { ...tab, selected: null, contract: null } });
  assert.match(all, /You are the All Orchestrator\. Every project has its own Orchestrator/);
  assert.match(all, /`kairos orchestrator message <project> "<complete request>"`/);
  const task = qchatTurnPrompt({ ...base, provider: "claude", mode: "orchestrator", scope: { kind: "task", task_key: "KAI-7", task_id: "t7", task_dir: "/S/tasks/KAI-7", project_name: "Kairos", contract: null } });
  assert.doesNotMatch(task, /All Orchestrator/);

  const row = { project_id: "p1", name: "Kairos", task_prefix: "KAI", open_tasks: 2, responding: false, last_activity_at: "2026-12-15T10:00:00.000Z", last_reply: `Two agents run.\n${"x".repeat(500)}`, needs_you: ["KAI-7: Pick the database."] };
  const overview = qchatOrchestratorsOverview([row, { ...row, project_id: "p2", name: "ECC", task_prefix: null, open_tasks: 1, responding: true, last_reply: null, needs_you: [] }]);
  assert.match(overview, /- Kairos \[KAI\] \(p1\) · 2 open tasks · idle since 2026-12-15T10:00:00\.000Z\n  last reply: Two agents run\. x{300,400}…\n  needs the user: KAI-7: Pick the database\.\n- ECC \(p2\) · 1 open task · working now\n$/);
  assert.equal(qchatOutsideTasks([]), "");
  assert.match(qchatOutsideTasks([{ key: "ECX-029", project_name: "ECC" }]), /outside your project .*: ECX-029 \(ECC\)\./);
});

test("each mode has its own model defaults and the color setting takes #rrggbb only", () => {
  assert.deepEqual(qchatModelDefaults("orchestrator", "claude"), { model: "claude-opus-5-5", effort: "medium" });
  assert.deepEqual(qchatModelDefaults("assistant", "claude"), { model: "claude-sonnet-5", effort: "low" });
  // KAI-184: every provider names a model, never its CLI's own default.
  assert.deepEqual(qchatModelDefaults("orchestrator", "codex"), { model: "gpt-6.1-terra", effort: "medium" });
  assert.deepEqual(qchatModelDefaults("assistant", "codex"), { model: "gpt-6-luna", effort: "low" });
  for (const mode of ["assistant", "orchestrator"]) assert.equal(qchatModelDefaults(mode, "copilot").model, "auto");
  assert.equal(QCHAT_ORCHESTRATOR_COLOR_DEFAULT, "#bf5af2");
  assert.ok(isQChatColor("#A1b2C3"));
  for (const bad of ["#abc", "purple", "#12345g", null, 5]) assert.ok(!isQChatColor(bad), String(bad));
});

test("NEEDS-YOU lines leave the reply and become escalations; a malformed one keeps its text as other", () => {
  const reply = [
    "Handled two agents.",
    "NEEDS-YOU: KAI-12 | 0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194 | decision | Pick the storage engine: the plan and the contract disagree.",
    "- **NEEDS-YOU:** kai-3 | - | approval | Merge needs your GitHub approval.",
    "NEEDS-YOU: the second agent also failed",
    "Done.",
  ].join("\n");
  const { text, escalations } = parseEscalations(reply);
  assert.equal(text, "Handled two agents.\nDone.");
  assert.deepEqual(escalations, [
    { task_key: "KAI-12", agent_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194", reason: "decision", text: "Pick the storage engine: the plan and the contract disagree." },
    { task_key: "KAI-3", agent_id: null, reason: "approval", text: "Merge needs your GitHub approval." },
    { task_key: null, agent_id: null, reason: "other", text: "the second agent also failed" },
  ]);
  const many = parseEscalations(Array.from({ length: 14 }, (_, i) => `NEEDS-YOU: KAI-${i + 1} | - | question | q${i}`).join("\n"));
  assert.equal(many.escalations.length, 10);
  assert.equal(many.text, "");
  const notice = escalationNotice(escalations[0], "Storage");
  assert.equal(notice.title, "Orchestrator needs you · KAI-12 Storage");
  assert.match(notice.body, /^Decision: Pick the storage engine/);
});

test("attention records map to watch reasons; permission dialogs and completions stay the user's", () => {
  assert.equal(watchReason({ kind: "waiting_input", reason: "question" }), "question");
  assert.equal(watchReason({ kind: "waiting_input", reason: "turn_end" }), "turn_ended");
  assert.equal(watchReason({ kind: "blocked", channel: "hook:claude:StopFailure" }), "provider_error");
  assert.equal(watchReason({ kind: "blocked", channel: null }), "blocked");
  assert.equal(watchReason({ kind: "failed" }), "failed");
  assert.equal(watchReason({ kind: "runtime_fault" }), "failed");
  assert.equal(watchReason({ kind: "requested" }), "requested");
  assert.equal(watchReason({ kind: "waiting_approval" }), null);
  assert.equal(watchReason({ kind: "completed" }), null);
  assert.ok(usageLimitHint("Claude usage limit reached. Your limit resets at 5pm."));
  assert.ok(usageLimitHint("429 rate-limit, try again in 20 minutes"));
  assert.ok(!usageLimitHint("Tests failed: 3 of 40"));
});

test("a per-agent notice is held only while the Orchestrator watches with Quiet on", () => {
  const record = { kind: "waiting_input", reason: "question" };
  // The Orchestrator is off on Windows (KWB-18), so the system is named here; platform-features.test.mjs has Windows.
  const holdSettings = (raw) => orchestratorHoldSettings(raw, "darwin");
  assert.deepEqual(holdSettings(undefined), { watch: false, quiet: true });
  assert.equal(orchestratorHolds(record, holdSettings({})), false);
  assert.equal(orchestratorHolds(record, holdSettings({ "qchat.orchestrator.watch": true })), true);
  assert.equal(orchestratorHolds(record, holdSettings({ "qchat.orchestrator.watch": true, "qchat.orchestrator.quiet": false })), false);
  assert.equal(orchestratorHolds({ kind: "waiting_approval" }, { watch: true, quiet: true }), false);
  assert.equal(orchestratorHolds({ kind: "completed" }, { watch: true, quiet: true }), false);
});

test("ECX-030: both orchestrator prompts answer permission prompts with one command, never by terminal", () => {
  const user = qchatTurnPrompt({ ...base, provider: "claude", mode: "orchestrator", scope: tab });
  const watch = qchatTurnPrompt({ ...base, provider: "claude", mode: "orchestrator", scope: tab, message: "1. KAI-7 ...", watch: true });
  for (const prompt of [user, watch]) {
    assert.match(prompt, /`kairos agent approve --task <KEY>`/);
    assert.match(prompt, /`kairos agent approvals`/);
    assert.match(prompt, /never attach to a session, script a terminal, or read screens/);
    assert.match(prompt, /run `kairos agent approve` once for the agents they mean, first/);
    assert.match(prompt, /--risky/);
  }
  assert.ok(!qchatTurnPrompt({ ...base, provider: "claude", mode: "assistant", scope: tab }).includes("kairos agent approve"));
});

test("the orchestrator notification class is on This Mac by default and is not an attention-record class", () => {
  assert.ok(NOTIFY_CLASSES.includes("orchestrator"));
  assert.ok(!RECORD_NOTIFY_CLASSES.includes("orchestrator"));
  const settings = readNotifySettings({});
  assert.deepEqual(channelsForClass("orchestrator", settings), ["os"]);
  assert.deepEqual(channelsForClass("orchestrator", readNotifySettings({ "notify.enabled": false })), []);
});

test("Claude stream-json and Codex JSONL become live lines, newest last, with a headline", () => {
  const claude = [
    JSON.stringify({ type: "system", subtype: "init" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "Check the agent first." }, { type: "tool_use", name: "Bash", input: { command: "kairos session list --task KAI-7 --json" } }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "line 1\nline 2" }] } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/S/tasks/KAI-7/plan.md" } }] } }),
    "{\"type\":\"assistant\",\"mess", // A partial line still being written.
  ].join("\n");
  const lines = qchatLiveLines("claude", claude);
  assert.deepEqual(lines, [
    { kind: "thinking", text: "Check the agent first." },
    { kind: "command", text: "$ kairos session list --task KAI-7 --json" },
    { kind: "output", text: "line 1" },
    { kind: "output", text: "line 2" },
    { kind: "tool", text: "Read /S/tasks/KAI-7/plan.md" },
  ]);
  assert.equal(qchatLiveHeadline(lines), "Reading /S/tasks/KAI-7/plan.md");
  assert.equal(qchatLiveHeadline(lines.slice(0, 4)), "Running kairos session list --task KAI-7 --json");

  const codex = [
    JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "kairos agent message a-1 \"go on\"" } }),
    JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: Array.from({ length: 9 }, (_, i) => `row ${i}`).join("\n"), exit_code: 1 } }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Answered KAI-7." } }),
  ].join("\n");
  const codexLines = qchatLiveLines("codex", codex);
  assert.equal(codexLines[0].text, "$ kairos agent message a-1 \"go on\"");
  assert.deepEqual(codexLines[1], { kind: "output", text: "… 3 more lines" });
  assert.equal(codexLines.filter((l) => l.kind === "output").length, 7);
  assert.deepEqual(codexLines.at(-2), { kind: "error", text: "exit 1" });
  assert.deepEqual(codexLines.at(-1), { kind: "text", text: "Answered KAI-7." });
});

test("KAI-165: the look of a turn is the newest command or tool line that names an agent, a session, or a task", () => {
  const agent = "0193A6F0-7C1E-7D2A-9B3C-4D5E6F708194";
  const session = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708200";
  assert.equal(QCHAT_ORCHESTRATOR_PERMISSION_DEFAULT, "bypass");
  assert.deepEqual(lineReferences({ kind: "command", text: `$ kairos agent message ${agent} "KAI-7: go on, see KAI-9"` }), { ids: [agent.toLowerCase()], keys: ["KAI-7", "KAI-9"] });
  assert.deepEqual(lineReferences({ kind: "tool", text: "Read /S/tasks/KAI-12/plan.md" }), { ids: [], keys: ["KAI-12"] });
  assert.equal(lineReferences({ kind: "command", text: "$ kairos task list --json" }), null, "no reference");
  assert.equal(lineReferences({ kind: "command", text: "$ echo --max-1 x-1 a-b" }), null, "lowercase words and flags are not task keys");
  assert.equal(lineReferences({ kind: "output", text: "KAI-7 is open" }), null, "output and text never count: only what the turn does");
  assert.equal(lineReferences({ kind: "text", text: `Checking ${agent}` }), null);
  const lines = [
    { kind: "command", text: "$ kairos session list --task KAI-7 --json" },
    { kind: "output", text: "[]" },
    { kind: "command", text: `$ kairos session resume ${session}` },
    { kind: "thinking", text: "Now KAI-9." },
    { kind: "command", text: "$ kairos task list" },
  ];
  assert.deepEqual(qchatLookingAt(lines), { ids: [session], keys: [] }, "the newest line that names something wins; later lines that name nothing keep it");
  assert.deepEqual(qchatLookingAt(lines.slice(0, 2)), { ids: [], keys: ["KAI-7"] });
  assert.equal(qchatLookingAt([{ kind: "thinking", text: "hm" }]), null);
  const analyzing = [{ task_key: "KAI-7", agent_id: agent }, { task_key: "KAI-7", agent_id: agent }];
  assert.deepEqual(qchatLookingAt([], analyzing), { ids: [agent.toLowerCase()], keys: ["KAI-7"] }, "a watch turn starts with its agents");
  assert.deepEqual(qchatLookingAt(lines, analyzing), { ids: [session], keys: [] }, "until its commands name something");
  assert.deepEqual(mergeLookingAt([null, { ids: [agent], keys: [] }, { ids: [agent], keys: ["KAI-9"] }]), { ids: [agent], keys: ["KAI-9"] });
  assert.equal(mergeLookingAt([null, null]), null);
});

test("the watch event and note name each stopped agent, its reason, its history, and its screen", () => {
  const item = {
    attention_id: "att-1", reason: "provider_error", kind: "blocked", summary: "Claude usage limit reached", raised_at: "2026-12-06T12:00:00.000Z",
    agent_id: "a-1", agent_title: "Builder", provider: "claude", model: "claude-opus-5-5", stage: "waiting_input", activity: "editing", session_id: "s-1",
    task_key: "KAI-7", task_id: "t-7", task_title: "Seven", task_status: "in-progress", project_name: "Kairos", interventions: 2,
    screen: "You've hit your limit · resets 5pm", task_dir: "/S/tasks/KAI-7", others: [{ agent_id: "a-2", provider: "codex", stage: "idle", title: null, live: false }],
  };
  const note = watchNote([item]);
  assert.equal(note, "1 agent stopped:\n- KAI-7 · Claude agent \"Builder\" stopped on a provider error (usage limit)");
  const event = qchatWatchEvent([item]);
  for (const part of ["KAI-7 \"Seven\"", "agent a-1 \"Builder\"", "the text names a usage or rate limit", "earlier orchestrator interventions on this agent", ": 2", "a-2 codex idle", "You've hit your limit"]) {
    assert.ok(event.includes(part), part);
  }
});

test("the context blocks: supervised agents, settings with values, and documentation links, each bounded", () => {
  const overview = qchatAgentsOverview([{ key: "KAI-7", task_id: "t-7", title: "Seven", status: "in-progress", priority: "high", revision: 1, plan_path: null,
    agents: [{ agent_id: "a-1", title: "Builder", provider: "claude", status: "waiting_input", description: null, summary: "editing", resolved: false }] }]);
  assert.match(overview, /KAI-7/);
  assert.match(overview, /a-1/);
  const settings = qchatSettingsCatalog({ "qchat.orchestrator.watch": true, "notify.enabled": false });
  assert.match(settings, /qchat\.orchestrator\.watch.*true/);
  assert.match(settings, /notify\.enabled.*false/);
  const docs = qchatDocsCatalog(Array.from({ length: 80 }, (_, i) => ({ title: `doc ${i}.md`, path: `/repo/docs/doc-${i}.md`, scope: "Kairos: repository repo" })));
  assert.match(docs, /\/repo\/docs\/doc-0\.md/);
  assert.ok(!docs.includes("/repo/docs/doc-79.md"), "at most QCHAT_DOC_LIMIT links");
  assert.equal(qchatDocsCatalog([]), "");
});

test("a turn end already ready for review settles without a watch turn; a turn end gets a shorter screen", () => {
  assert.equal(planChecklistDone("# Plan\n- [x] build\n  - [X] test\n1. [x] merge\n"), true);
  assert.equal(planChecklistDone("- [x] build\n- [ ] install\n"), false);
  assert.equal(planChecklistDone("# Plan with no checklist\n- build\n"), false, "no checkbox: not done");
  assert.equal(planChecklistDone(null), false);
  const done = "- [x] all of it\n";
  assert.equal(watchSettled({ reason: "turn_ended", task_status: "qa" }, null), "qa");
  assert.equal(watchSettled({ reason: "turn_ended", task_status: "in-progress" }, done), "plan_done");
  assert.equal(watchSettled({ reason: "turn_ended", task_status: "in-progress" }, "- [ ] next\n"), null);
  for (const reason of ["question", "provider_error", "blocked", "failed", "requested"]) {
    assert.equal(watchSettled({ reason, task_status: "qa" }, done), null, `${reason} always goes to the orchestrator`);
  }
  assert.equal(watchSettledText({ agent_title: "Builder", provider: "claude" }, "qa"), 'Claude agent "Builder" ended its turn and its task is in QA: ready for your review.');
  assert.match(watchSettledText({ agent_title: null, provider: "codex" }, "plan_done"), /^Codex agent ended its turn and every step of its task plan is checked/);

  const screen = Array.from({ length: 60 }, (_, i) => `row ${i}`).join("\n");
  assert.equal(watchScreen(screen, "turn_ended").split("\n").length, QCHAT_WATCH.endedScreenRows);
  assert.equal(watchScreen(screen, "question").split("\n").length, QCHAT_WATCH.screenRows);
  assert.ok(watchScreen(screen, "turn_ended").endsWith("row 59"));
  assert.equal(watchScreen("x".repeat(5_000), "turn_ended").length, QCHAT_WATCH.endedScreenChars);
  assert.equal(watchScreen(null, "turn_ended"), null);
});
