// M20 section 7 rules 1 to 4 and 7 (KAI-042, outline 1.9):
//   M20-C14 formatStatus renders rules 1 to 4 for 60 of 60 fixture views, and a source scan finds
//           0 other status formatters in apps/, the CLI, or any other package.
//   M20-C5  (formatter part) 100% of renders show source and age; a status past expiry renders
//           stale in 20 of 20 trials. The CLI's run is outline 1.10's; the app's is 1.9a's.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  PROCESS_DETACHED_CHANNEL,
  RUNTIME_STATES,
  applyProcessTrigger,
  assertStatusView,
  formatAge,
  formatHostStatus,
  joinDisplayParts,
  formatStateAge,
  formatStatus,
  formatStatusParts,
  makeObservation,
  recordObservation,
  startTracker,
  statusAt,
} from "@kairos/domain";

const NOW = Date.parse("2026-11-18T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const S = 1000;
const MIN = 60 * S;
const H = 60 * MIN;

/** A valid StatusView confirmed `age` ms before NOW. */
function view(over = {}, age = 3 * MIN) {
  const v = {
    state: "waiting_approval",
    activity: "known",
    source: "hook",
    channel: "codex:hook:PermissionRequest",
    since: iso(NOW - age - S),
    confirmed_at: iso(NOW - age),
    stale: false,
    provider_state: null,
    corroboration: "not_required",
    ended: null,
    exit_code: null,
    completion: null,
    // KAI-105: a waiting_input view carries its wait reason; Idle unless a case says otherwise.
    wait_reason: (over.state ?? "waiting_approval") === "waiting_input" ? "turn_end" : null,
    ...over,
  };
  assertStatusView(v);
  return v;
}

const DETAIL = (n) => ({ claimed_outcome: "all tests pass", validation_artifacts: Array.from({ length: n }, (_, i) => ({ path: `evidence/out-${i + 1}.txt` })) });
const PROCESS_STATES = { created: "process", starting: "process", sleeping: "process", cancelled: "process" };
/** KAI-105: the waiting states' words; every other state renders as itself. */
const WORDS = { waiting_input: "idle", waiting_approval: "needs approval" };
const word = (state) => WORDS[state] ?? state;

// Each case: [name, view, want, detail?]. The wants are written out from M20 section 7's text.
const CASES = [
  // Section 7 rule 1's own examples.
  ["rule 1 example", view(), "needs approval · hook · 3 min"],
  ["rule 1 unverified example", view({ state: "waiting_input", corroboration: "unverified", channel: "codex:hook:Stop" }, 4 * MIN), "idle · hook · unverified · 4 min"],
  // Every runtime state, fresh (10).
  ...RUNTIME_STATES.map((state) => {
    const source = PROCESS_STATES[state] ?? "hook";
    const activity = state === "running" ? "unknown" : "known";
    const text = state === "running" ? "running, activity unknown" : word(state);
    return [`state ${state}`, view({ state, source, activity }, 12 * S), `${text} · ${source} · 12 s`];
  }),
  // Rule 3 and the heuristic annotations on running (4).
  ["running, activity unknown", view({ state: "running", activity: "unknown", source: "process", channel: "host:running" }, 5 * S), "running, activity unknown · process · 5 s"],
  ["running from a hook", view({ state: "running", activity: "known", channel: "codex:hook:PreToolUse" }, 30 * S), "running · hook · 30 s"],
  ["running, output recent", view({ state: "running", activity: "output_recent", source: "process", channel: "host:running" }, 2 * MIN), "running, output recent · process · 2 min"],
  ["running, quiet", view({ state: "running", activity: "quiet", source: "process", channel: "host:running" }, 9 * MIN), "running, quiet · process · 9 min"],
  // Rule 2: stale renders as stale, for every state (10).
  ...RUNTIME_STATES.map((state) => {
    const text = state === "running" ? "running, activity unknown" : word(state);
    return [`stale ${state}`, view({ state, stale: true, activity: state === "running" ? "unknown" : "known", source: "transcript", channel: "codex:rollout" }, 20 * MIN), `${text} · transcript · stale · 20 min`];
  }),
  // Rules 1 and 2 together: the unverified marker comes first (3).
  ...["waiting_input", "waiting_approval", "blocked"].map((state) => [`unverified and stale ${state}`, view({ state, corroboration: "unverified", stale: true }, 3 * H), `${word(state)} · hook · unverified · stale · 3 h`]),
  // Corroboration states other than unverified add no marker (4).
  ["pending corroboration", view({ state: "waiting_input", corroboration: "pending" }, 40 * S), "idle · hook · 40 s"],
  ["corroborated", view({ state: "waiting_input", corroboration: "corroborated", wait_reason: "question" }, 40 * S), "question · hook · 40 s"],
  ["unverified blocked", view({ state: "blocked", corroboration: "unverified" }, 6 * MIN), "blocked · hook · unverified · 6 min"],
  ["unverified failed", view({ state: "failed", corroboration: "unverified" }, 6 * MIN), "failed · hook · unverified · 6 min"],
  // Rule 4: an unverified completion is "claimed, not verified", with no attention styling (5).
  ...["running", "waiting_input", "waiting_approval", "blocked"].map((state) => {
    const text = state === "running" ? "running" : word(state);
    return [`unverified completion on ${state}`, view({ state, completion: { completion_id: "c-1", verified: false } }, 1 * MIN), `${text} · hook · 1 min · claimed, not verified`];
  }),
  ["unverified completion with its claim", view({ state: "running", completion: { completion_id: "c-1", verified: false } }, 1 * MIN), "running · hook · 1 min · claimed, not verified: all tests pass", DETAIL(1)],
  // Rule 4: a verified completion shows claimed_outcome beside its validation artifacts (4).
  ["completed, 1 artifact", view({ state: "completed", channel: "ksp:agent.report", completion: { completion_id: "c-2", verified: true } }, 2 * MIN), "completed · hook · 2 min · all tests pass · evidence: evidence/out-1.txt", DETAIL(1)],
  ["completed, 3 artifacts", view({ state: "completed", channel: "ksp:agent.report", completion: { completion_id: "c-2", verified: true } }, 2 * MIN), "completed · hook · 2 min · all tests pass · evidence: evidence/out-1.txt, evidence/out-2.txt, evidence/out-3.txt", DETAIL(3)],
  ["completed, 5 artifacts", view({ state: "completed", channel: "ksp:agent.report", completion: { completion_id: "c-2", verified: true } }, 2 * MIN), "completed · hook · 2 min · all tests pass · evidence: evidence/out-1.txt, evidence/out-2.txt, evidence/out-3.txt +2 more", DETAIL(5)],
  ["completed without its detail", view({ state: "completed", channel: "ksp:agent.report", completion: { completion_id: "c-2", verified: true } }, 2 * MIN), "completed · hook · 2 min · completion verified"],
  // Age boundaries (8).
  ["age 0 s", view({}, 0), "needs approval · hook · 0 s"],
  ["age 59 s", view({}, 59 * S + 999), "needs approval · hook · 59 s"],
  ["age 1 min", view({}, MIN), "needs approval · hook · 1 min"],
  ["age 59 min", view({}, 59 * MIN + 59 * S), "needs approval · hook · 59 min"],
  ["age 1 h", view({}, H), "needs approval · hook · 1 h"],
  ["age 47 h", view({}, 47 * H + 59 * MIN), "needs approval · hook · 47 h"],
  ["age 2 d", view({}, 48 * H), "needs approval · hook · 2 d"],
  ["clock skew renders 0 s", view({}, -5 * S), "needs approval · hook · 0 s"],
  // Each source (4).
  ...["hook", "transcript", "process", "heuristic"].map((source) => [`source ${source}`, view({ state: "waiting_input", source }, 7 * MIN), `idle · ${source} · 7 min`]),
  // A failure the agent reported, and ended runtimes, render state, source, and age like any other (6).
  ["failed, reported by the agent", view({ state: "failed", channel: "ksp:agent.report" }, 3 * MIN), "failed · hook · 3 min"],
  ["sleeping after exit", view({ state: "sleeping", source: "process", channel: "pty:exit", ended: "exited", exit_code: 0 }, 15 * MIN), "sleeping · process · 15 min"],
  ["failed by signal", view({ state: "failed", source: "process", channel: "pty:exit", ended: "killed" }, 15 * MIN), "failed · process · 15 min"],
  ["cancelled", view({ state: "cancelled", source: "process", channel: "pty:exit", ended: "terminated" }, 15 * MIN), "cancelled · process · 15 min"],
  ["sleeping, runtime lost", view({ state: "sleeping", source: "process", channel: "host:lost", ended: "runtime_lost" }, 15 * MIN), "sleeping · process · 15 min"],
  ["sleeping, epoch mismatch", view({ state: "sleeping", source: "process", channel: "host:epoch", ended: "epoch_mismatch" }, 15 * MIN), "sleeping · process · 15 min"],
];

test("M20-C14: formatStatus renders rules 1 to 4 correctly for 60 of 60 fixture views", () => {
  assert.equal(CASES.length, 60);
  let ok = 0;
  for (const [name, v, want, detail] of CASES) {
    assert.equal(formatStatus(v, NOW, detail), want, name);
    const parts = formatStatusParts(v, NOW, detail);
    assert.equal(parts.attention_styling, v.completion === null || v.completion.verified, name);
    ok += 1;
  }
  console.log(`# M20-C14 formatter: ${ok}/${CASES.length}`);
});

test("KAI-105: waiting_input renders idle or question by its wait reason; an older view without one reads idle", () => {
  assert.equal(formatStatus(view({ state: "waiting_input", wait_reason: "turn_end" }), NOW), "idle · hook · 3 min");
  assert.equal(formatStatus(view({ state: "waiting_input", wait_reason: "question" }), NOW), "question · hook · 3 min");
  assert.equal(formatStatus(view({ state: "waiting_approval" }), NOW), "needs approval · hook · 3 min");
  // No surface shows the raw state (2026-12-03): a view from an older daemon, with no reason, reads idle.
  const older = { ...view({ state: "waiting_input" }) };
  delete older.wait_reason;
  assert.equal(formatStatus(older, NOW), "idle · hook · 3 min");
  assert.equal(formatStatus({ ...view({ state: "waiting_input" }), wait_reason: null }, NOW), "idle · hook · 3 min");
});

test("M20-C5 (formatter): 100% of renders show source and age", () => {
  for (const [name, v, , detail] of CASES) {
    const line = formatStatus(v, NOW, detail);
    const [, source, ...rest] = line.split(" · ");
    assert.equal(source, v.source, name);
    assert.ok(rest.some((part) => part === formatAge(NOW - Date.parse(v.confirmed_at))), `${name}: age shown`);
  }
});

test("M20-C5 (formatter): a status past expiry renders stale in 20 of 20 trials, through the 1.6 status engine", () => {
  let stale = 0;
  for (let trial = 0; trial < 20; trial += 1) {
    let t = startTracker("01930000-0000-7000-8000-000000000001", 1, 0);
    t = applyProcessTrigger(t, { kind: "spawn_sent" }, 0, { channel: "pty:spawn" }).tracker;
    t = applyProcessTrigger(t, { kind: "host_running" }, 1, { channel: "host:running" }).tracker;
    const hook = makeObservation({ session_id: t.session_id, runtime_epoch: 1, source: "hook", channel: "codex:hook:PreToolUse", observed_at: 500, state: "running" });
    t = recordObservation(t, hook, 500).tracker;
    // The host link leaves `attached`: the process source's grace starts (M8 section 8.2).
    const detached = makeObservation({ session_id: t.session_id, runtime_epoch: 1, source: "process", channel: PROCESS_DETACHED_CHANNEL, observed_at: 1000, state: "running" });
    t = recordObservation(t, detached, 1000).tracker;
    const now = 130 * S + trial * MIN;
    const { view: v } = statusAt(t, now);
    assertStatusView(v);
    assert.equal(v.stale, true, `trial ${trial}`);
    assert.match(formatStatus(v, now), / · stale · /);
    stale += 1;
  }
  console.log(`# M20-C5 stale renders: ${stale}/20`);
  assert.equal(stale, 20);
});

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const FORMATTER = "packages/domain/src/format-status.ts";
/** Text only a status formatter writes: rule 3's phrase, rule 4's label, or a "state · source" join. */
const SIGNS = [/activity unknown/, /claimed, not verified/, /["'`]\s*·\s*["'`]/, /\$\{[^}]+\}\s*·\s*\$\{/];

/** Comments may quote the rules; only code can format. Block comments, then line comments not inside a URL. */
const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

function sources(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "dist-renderer" || name === "test" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|tsx|js|mjs|jsx)$/.test(name)) out.push(path);
  }
  return out;
}

test("M20-C14 (scan): 0 status formatters outside packages/domain/src/format-status.ts in apps/, the CLI, or any package or service", () => {
  const files = ["apps", "packages", "services"].flatMap((d) => sources(join(ROOT, d)));
  assert.ok(files.length > 50, `${files.length} source files scanned`);
  const hits = [];
  for (const file of files) {
    const rel = relative(ROOT, file).replaceAll("\\", "/");
    if (rel === FORMATTER) continue;
    const text = withoutComments(readFileSync(file, "utf8"));
    for (const sign of SIGNS) if (sign.test(text)) hits.push(`${rel}: ${sign}`);
  }
  console.log(`# M20-C14 scan: files=${files.length} other_formatters=${hits.length}`);
  assert.deepEqual(hits, []);
  // The scan is not vacuous: the formatter itself matches it.
  assert.ok(SIGNS.some((sign) => sign.test(withoutComments(readFileSync(join(ROOT, FORMATTER), "utf8")))));
});


test("coarse host formatting preserves explicit source, unknown age and exact exit facts without resolved-status inference", () => {
  const cases = [
    [{ state: "running", source: "kairosd", age: "unknown" }, "running · kairosd · age unknown"],
    [{ state: "orphaned", source: "kairosd", age: "unknown", exit: null }, "orphaned · kairosd · age unknown"],
    [{ state: "exited", source: "kairosd", age: "unknown", exit: { reason: "exited", exit_code: 0, signal: null } }, "exited · kairosd · age unknown · exited, exit 0"],
    [{ state: "exited", source: "kairosd", age: "unknown", exit: { reason: "exited", exit_code: 2 } }, "exited · kairosd · age unknown · exited, exit 2"],
    [{ state: "failed", source: "kairosd", age: "unknown", exit: { reason: "killed", exit_code: 2, signal: "SIGKILL" } }, "failed · kairosd · age unknown · killed, signal SIGKILL"],
    [{ state: "exited", source: "kairosd", age: "unknown", exit: {} }, "exited · kairosd · age unknown · exit code unknown"],
    [{ state: "exited", source: "kairosd", age: "unknown", exit: { reason: "", exit_code: 0, signal: "" } }, "exited · kairosd · age unknown · exit 0"],
    [{ state: "cancelled", source: "kairosd", age: "unknown", exit: { reason: "terminated", exit_code: null } }, "cancelled · kairosd · age unknown · terminated, exit code unknown"],
    [{ state: "created", source: "fixture host report", age: "unknown" }, "created · fixture host report · age unknown"],
  ];
  for (const [input, expected] of cases) assert.equal(formatHostStatus(input), expected);
});

test("generic display-part joining preserves empty fields without interpreting status", () => {
  assert.equal(joinDisplayParts([]), "");
  assert.equal(joinDisplayParts(["left", "right"]), "left · right");
  assert.equal(joinDisplayParts(["", "right"]), " · right");
  assert.equal(joinDisplayParts(["left", ""]), "left · ");
});

test("KAI-231: formatStateAge is the state and how long ago it changed, never its source; stale still says so", () => {
  const changed = { since: iso(NOW - 9 * MIN), confirmed_at: iso(NOW - S) };
  assert.equal(formatStateAge(view(changed), NOW), "needs approval · 9 min", "the state's age, not the last confirmation's");
  assert.equal(formatStateAge(view({ ...changed, state: "running", activity: "quiet" }), NOW), "running · 9 min");
  assert.equal(formatStateAge(view({ ...changed, state: "waiting_input", corroboration: "unverified" }), NOW), "idle · 9 min");
  assert.equal(formatStateAge(view({ ...changed, state: "running", stale: true }), NOW), "running, stale · 9 min");
  for (const [, v] of CASES) assert.doesNotMatch(formatStateAge(v, NOW), / · (hook|process|transcript|heuristic)\b/);
});
