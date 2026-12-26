// Outline 4.1: the transcript-side usage scan (M10 section 13.1), on synthetic fixtures under
// fixtures/transcripts. Every fixture line that holds text holds CANARY; no scan output may.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  TRANSCRIPT_MAX_LINE,
  TranscriptLineParser,
  dayKeyFormatter,
  parseTranscriptLines,
  reconcileTranscriptUsage,
  scanClaudeTranscripts,
  scanCodexSessions,
} from "@kairos/analytics";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const FIXTURES = fileURLToPath(new URL("./fixtures/transcripts/", import.meta.url));
const CLAUDE_ROOT = join(FIXTURES, "claude", "projects");
const CODEX_ROOTS = [join(FIXTURES, "codex", "sessions"), join(FIXTURES, "codex", "archived_sessions")];
const CLAUDE_ID = "0b0e2c58-6c1e-4f7e-9a51-2f5f6b1d7a01";
const CODEX_ID = "019ad0c4-1f2e-7a3b-8c4d-5e6f7a8b9c0d";
const ARCHIVED_ID = "019a3b2c-0d1e-7f20-8a31-b4c5d6e7f809";
const CLAUDE_MAIN = join(CLAUDE_ROOT, "-fixture-project", `${CLAUDE_ID}.jsonl`);
const CANARY = "KAIROS-CANARY-7f3a9c";
const NY = "America/New_York";

const temps = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-transcripts-"));
  temps.push(dir);
  return dir;
};
after(() => {
  for (const dir of temps) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // already gone
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const lines = (path) => readFileSync(path, "utf8").split("\n").filter((l) => l !== "");

test("fixtures carry the canary, so the privacy test below is not vacuous", () => {
  assert.ok(readFileSync(CLAUDE_MAIN, "utf8").includes(CANARY));
  assert.ok(readFileSync(join(CODEX_ROOTS[0], "2026", "11", "30", `rollout-2026-11-30T23-50-00-${CODEX_ID}.jsonl`), "utf8").includes(CANARY));
});

test("Claude: a message repeated across content blocks counts once; <synthetic> and malformed lines are not turns", () => {
  const usage = parseTranscriptLines("claude", lines(CLAUDE_MAIN), { timeZone: "UTC", keepTurns: true });
  assert.equal(usage.turns, 3);
  assert.deepEqual(usage.turn_list.map((t) => t.context_tokens), [20010, 20305, 20402]);
  assert.equal(usage.first_context_tokens, 20010);
  assert.equal(usage.peak_context_tokens, 20402);
  // The tool input's nested "usage" key (input_tokens 999999) is never read.
  assert.deepEqual(usage.totals, { uncached_input: 17, cache_read: 40300, cache_write: 20400, output: 210 });
  assert.deepEqual(usage.models, ["claude-opus-4-5", "claude-sonnet-4-5"]);
  assert.equal(usage.context_window, null);
});

test("Claude scan: main transcript plus subagent files, local-day buckets across midnight", async () => {
  const scan = await scanClaudeTranscripts({ root: CLAUDE_ROOT, timeZone: NY });
  assert.equal(scan.files_read, 2, "the main and subagent transcripts; notes.jsonl is not a session");
  assert.equal(scan.files_skipped, 0);
  assert.equal(scan.lines_skipped, 0);
  assert.ok(scan.bytes_read > 0);
  assert.equal(scan.sessions.length, 1);
  const [s] = scan.sessions;
  assert.deepEqual(
    { ...s, days: undefined },
    {
      provider: "claude",
      provider_session_id: CLAUDE_ID,
      files: 2,
      turns: 3,
      subagent_turns: 1,
      model: "claude-opus-4-5",
      models: ["claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5"],
      first_context_tokens: 20010,
      peak_context_tokens: 20402,
      context_window: 200000,
      context_window_source: "inferred",
      first_ts: Date.parse("2026-11-30T04:30:00.000Z"),
      last_ts: Date.parse("2026-12-01T15:00:00.000Z"),
      totals: { uncached_input: 20, cache_read: 40300, cache_write: 21400, output: 240 },
      days: undefined,
    },
  );
  // 04:30Z is 23:30 on 2026-11-29 in New York (EST, UTC-5); 05:00Z and 05:30Z are after midnight.
  assert.deepEqual(s.days, {
    "2026-11-29": { turns: 1, uncached_input: 10, cache_read: 0, cache_write: 20000, output: 50 },
    "2026-11-30": { turns: 2, uncached_input: 8, cache_read: 20000, cache_write: 1300, output: 150 },
    "2026-12-01": { turns: 1, uncached_input: 2, cache_read: 20300, cache_write: 100, output: 40 },
  });
  const utc = await scanClaudeTranscripts({ root: CLAUDE_ROOT, timeZone: "UTC" });
  assert.deepEqual(Object.keys(utc.sessions[0].days), ["2026-11-30", "2026-12-01"]);
  assert.equal(utc.sessions[0].days["2026-11-30"].turns, 3);
});

test("Codex: a repeated token_count total is one turn; cached input is split out of input", async () => {
  const scan = await scanCodexSessions({ root: CODEX_ROOTS, timeZone: NY });
  assert.equal(scan.files_read, 2);
  assert.deepEqual(scan.sessions.map((s) => s.provider_session_id), [ARCHIVED_ID, CODEX_ID]);
  const s = scan.sessions[1];
  assert.equal(s.turns, 2);
  assert.equal(s.model, "gpt-5.1-codex");
  assert.equal(s.first_context_tokens, 12000);
  assert.equal(s.peak_context_tokens, 12500);
  assert.equal(s.context_window, 258400);
  assert.equal(s.context_window_source, "reported");
  assert.deepEqual(s.totals, { uncached_input: 13500, cache_read: 11000, cache_write: 0, output: 350 });
  // 04:50Z is 23:50 on 2026-11-30 in New York; 05:10Z is 00:10 on 2026-12-01.
  assert.deepEqual(s.days, {
    "2026-11-30": { turns: 1, uncached_input: 12000, cache_read: 0, cache_write: 0, output: 200 },
    "2026-12-01": { turns: 1, uncached_input: 1500, cache_read: 11000, cache_write: 0, output: 150 },
  });
});

test("the line parser refuses unknown providers and day keys honor the zone", () => {
  assert.throws(() => new TranscriptLineParser("kimi"), TypeError);
  const day = dayKeyFormatter("Asia/Tokyo");
  assert.equal(day(Date.parse("2026-11-30T15:00:00.000Z")), "2026-12-01");
  assert.equal(day(null), "unknown");
  assert.throws(() => dayKeyFormatter("Not/AZone"), RangeError);
});

test("filters: provider session IDs (any case) and files modified since", async () => {
  const only = await scanCodexSessions({ root: CODEX_ROOTS, sessionIds: [CODEX_ID.toUpperCase()] });
  assert.deepEqual(only.sessions.map((s) => s.provider_session_id), [CODEX_ID]);
  assert.equal(only.files_read, 1);
  const root = temp();
  cpSync(CODEX_ROOTS[1], root, { recursive: true });
  const file = join(root, `rollout-2026-11-01T10-00-00-${ARCHIVED_ID}.jsonl`);
  const old = new Date("2026-01-01T00:00:00.000Z");
  utimesSync(file, old, old);
  assert.equal((await scanCodexSessions({ root, since: Date.parse("2026-06-01T00:00:00.000Z") })).sessions.length, 0);
  assert.equal((await scanCodexSessions({ root, since: Date.parse("2025-06-01T00:00:00.000Z") })).sessions.length, 1);
  // A Claude session counts as changed when any of its files changed.
  const claude = temp();
  cpSync(CLAUDE_ROOT, claude, { recursive: true });
  const main = join(claude, "-fixture-project", `${CLAUDE_ID}.jsonl`);
  utimesSync(main, old, old);
  utimesSync(join(claude, "-fixture-project", "notes.jsonl"), old, old);
  const recent = await scanClaudeTranscripts({ root: claude, since: Date.parse("2026-06-01T00:00:00.000Z") });
  assert.equal(recent.sessions.length, 1, "the subagent file is new, so the session is read whole");
  assert.equal(recent.files_read, 2);
});

test("a missing root is empty, not an error", async () => {
  const scan = await scanClaudeTranscripts({ root: join(temp(), "absent") });
  assert.deepEqual(scan, { sessions: [], files_read: 0, files_skipped: 0, bytes_read: 0, lines_skipped: 0 });
});

/**
 * Takes the right to read a file, or to list a folder, away from everyone, or gives it back. Mac and Linux do it with the
 * mode. Windows has no modes: there an entry in the access list refuses exactly this right (RD) to the group "Everyone",
 * named by its number S-1-1-0, because the name depends on the language of Windows.
 */
function setReadable(path, readable, mode = 0o700) {
  if (!IS_WINDOWS) return chmodSync(path, readable ? mode : 0o000);
  const icacls = join(process.env.SystemRoot, "System32", "icacls.exe");
  execFileSync(icacls, readable ? [path, "/remove:d", "*S-1-1-0"] : [path, "/deny", "*S-1-1-0:(RD)"], { stdio: "ignore" });
}

test("unreadable files are skipped and counted", { skip: process.getuid?.() === 0 ? "root reads mode-000 files" : false }, async () => {
  const root = temp();
  cpSync(join(FIXTURES, "claude"), root, { recursive: true });
  const sub = join(root, "projects", "-fixture-project", CLAUDE_ID, "subagents", "agent-a1.jsonl");
  setReadable(sub, false);
  const scan = await scanClaudeTranscripts({ root: join(root, "projects") });
  assert.equal(scan.files_skipped, 1);
  assert.equal(scan.files_read, 1);
  assert.equal(scan.sessions[0].files, 1, "the session keeps its readable main transcript");
  assert.equal(scan.sessions[0].subagent_turns, 0);
  const main = join(root, "projects", "-fixture-project", `${CLAUDE_ID}.jsonl`);
  setReadable(main, false);
  const none = await scanClaudeTranscripts({ root: join(root, "projects") });
  assert.equal(none.sessions.length, 0, "a session whose main transcript is unreadable is dropped");
  assert.equal(none.files_skipped, 1);
  const codex = temp();
  cpSync(CODEX_ROOTS[0], codex, { recursive: true });
  setReadable(join(codex, "2026", "11"), false);
  const dir = await scanCodexSessions({ root: codex });
  setReadable(join(codex, "2026", "11"), true);
  assert.equal(dir.sessions.length, 0);
  assert.equal(dir.files_skipped, 1, "an unreadable directory counts once");
});

test("lines over MAX_LINE are skipped and counted; lines across read chunks still parse", async () => {
  const root = temp();
  const folder = join(root, "-p");
  mkdirSync(folder);
  const turn = (i, pad = "") =>
    JSON.stringify({ type: "assistant", timestamp: "2026-11-30T12:00:00.000Z", message: { id: `msg_${i}`, model: "claude-opus-4-5", content: [{ type: "text", text: pad }], usage: { input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 4 } } });
  const body = [turn("big", "x".repeat(TRANSCRIPT_MAX_LINE + 1))];
  // About 2 MiB of ordinary turns, so many lines straddle the 256 KiB read chunks.
  for (let i = 0; i < 6000; i += 1) body.push(turn(i, "y".repeat(300)));
  // A huge line with no usage at all, beyond the byte cap, also counts.
  body.push("z".repeat(3 * TRANSCRIPT_MAX_LINE + 10));
  body.push(turn("last"));
  writeFileSync(join(folder, `${CLAUDE_ID}.jsonl`), body.join("\n"));
  const scan = await scanClaudeTranscripts({ root });
  assert.equal(scan.lines_skipped, 2);
  const [s] = scan.sessions;
  assert.equal(s.turns, 6001);
  assert.deepEqual(s.totals, { uncached_input: 6001, cache_read: 12002, cache_write: 18003, output: 24004 });
  assert.equal(scan.bytes_read, Buffer.byteLength(body.join("\n")));
});

test("abort: an aborted signal rejects before and during a scan", async () => {
  const done = new AbortController();
  done.abort();
  await assert.rejects(scanClaudeTranscripts({ root: CLAUDE_ROOT, signal: done.signal }), { name: "AbortError" });
  const root = temp();
  const src = readFileSync(join(CODEX_ROOTS[0], "2026", "11", "30", `rollout-2026-11-30T23-50-00-${CODEX_ID}.jsonl`));
  for (let i = 0; i < 200; i += 1) writeFileSync(join(root, `rollout-2026-11-30T23-50-00-019ad0c4-1f2e-7a3b-8c4d-${String(i).padStart(12, "0")}.jsonl`), src);
  const ac = new AbortController();
  const pending = scanCodexSessions({ root, signal: ac.signal });
  setImmediate(() => ac.abort());
  await assert.rejects(pending, { name: "AbortError" });
  // Unaborted, the same root reads every file: the abort, not the data, stopped the scan.
  assert.equal((await scanCodexSessions({ root })).sessions.length, 200);
});

test("M10 section 5 rule 3: no transcript text leaves the scan (canary)", async () => {
  const outputs = [
    await scanClaudeTranscripts({ root: CLAUDE_ROOT, keepTurns: true }),
    await scanCodexSessions({ root: CODEX_ROOTS, keepTurns: true }),
    parseTranscriptLines("claude", lines(CLAUDE_MAIN), { keepTurns: true }),
  ];
  const sessions = [...outputs[0].sessions, ...outputs[1].sessions];
  outputs.push(reconcileTranscriptUsage(sessions, []));
  const json = JSON.stringify(outputs);
  assert.ok(json.length > 1000);
  assert.ok(!json.includes(CANARY), "a seeded canary from transcript text appears in scan output");
  for (const fragment of ["refactor", "reading the parser", "API Error", "instructions", "echo"]) assert.ok(!json.includes(fragment), fragment);
});

const session = (provider, id, totals, extra = {}) => ({
  provider,
  provider_session_id: id,
  files: 1,
  turns: 1,
  subagent_turns: 0,
  model: null,
  models: [],
  first_context_tokens: 0,
  peak_context_tokens: 0,
  context_window: null,
  context_window_source: null,
  first_ts: Date.parse("2026-11-30T12:00:00.000Z"),
  last_ts: Date.parse("2026-11-30T13:00:00.000Z"),
  totals,
  days: {},
  ...extra,
});
const events = (provider, id, input, cached, output, reported = 1) => ({
  provider,
  provider_session_id: id,
  events: reported + 2,
  reported_events: reported,
  input_tokens: input,
  cached_input_tokens: cached,
  output_tokens: output,
  first_ts: 0,
  last_ts: 0,
});

test("reconcile: per-provider accounting, tolerance, and the four mismatch kinds", () => {
  const ids = Array.from({ length: 7 }, (_, i) => `00000000-0000-4000-8000-00000000000${i}`);
  const t = { uncached_input: 100, cache_read: 800, cache_write: 100, output: 50 };
  const r = reconcileTranscriptUsage(
    [
      session("claude", ids[0], t), // Claude: input excludes cache, so 100 + (800 + 100) = 1000
      session("codex", ids[1], { ...t, cache_write: 0 }), // Codex: input includes cached: 900
      session("claude", ids[2], t), // differs by 5% on input
      session("claude", ids[3], t), // only chars/4 estimates on the event side
      session("claude", ids[4], t), // no events
      session("claude", ids[6], t, { first_ts: 0, last_ts: 1 }), // outside the window: not expected
    ],
    [
      events("claude", ids[0], 100, 900, 50),
      events("codex", ids[1].toUpperCase(), 900, 800, 50),
      events("claude", ids[2], 150, 900, 50),
      events("claude", ids[3], null, null, null, 0),
      events("codex", ids[5], 10, 0, 1), // no transcript
      events("kimi", "k-1", 10, 0, 1), // provider the scan does not read
    ],
    { from: Date.parse("2026-11-01T00:00:00.000Z") },
  );
  assert.equal(r.compared, 3);
  assert.equal(r.matched, 2);
  assert.deepEqual(
    r.issues.map((i) => [i.kind, i.provider_session_id]),
    [
      ["totals_differ", ids[2]],
      ["estimates_only", ids[3]],
      ["transcript_only", ids[4]],
      ["event_only", ids[5]],
    ],
  );
  assert.deepEqual(r.issues[0].transcript, { input: 1000, output: 50 });
  assert.deepEqual(r.issues[0].event, { input: 1050, output: 50 });
  assert.equal(r.data_quality.length, 6);
  assert.match(r.data_quality[0], /^1 transcript sessions have no usage events \(claude 1; e\.g\. 0{8}-/);
  assert.match(r.data_quality[3], /^1 of 3 sessions differ from their transcripts by more than 1% /);
  assert.match(r.data_quality[4], /^1 sessions in usage events are for providers whose transcripts are not scanned$/);
  // Within a 10% tolerance the 5% difference matches.
  assert.equal(reconcileTranscriptUsage([session("claude", ids[2], t)], [events("claude", ids[2], 150, 900, 50)], { tolerance: 0.1 }).matched, 1);
  assert.deepEqual(reconcileTranscriptUsage([], []).data_quality, []);
});
