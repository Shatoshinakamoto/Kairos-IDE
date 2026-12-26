// KAI-173 re-review of 85dc985d (findings T1 and T2): the Codex reader through its public surface
// only (codexSource, UsageLimitsMonitor, CODEX_MAX_FILES_READ), so these regressions run unchanged
// against 85dc985d (where they fail) and against the fix (where they pass). Synthetic, credential-free
// rollouts in temporary folders, as in the reviewer's reproduction.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_MAX_FILES_READ, UsageLimitsMonitor, codexSource } from "../dist/usage-limits.js";

const line = (timestamp, percent, extra = {}) => JSON.stringify({ timestamp, payload: { rate_limits: { limit_id: "codex", primary: { used_percent: percent, window_minutes: 10080, resets_at: 1797296400 }, ...extra } } }) + "\n";
const filler = JSON.stringify({ payload: { type: "message", text: "x".repeat(600_000) } }) + "\n";

function codexHome(t) {
  const home = mkdtempSync(join(tmpdir(), "kai173-scan-"));
  t.after(() => removeFolder(home));
  const dir = join(home, "sessions", "2026", "12", "08");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "auth.json"), "{}");
  return { home, dir };
}

// T1: a later rate_limits entry with no usable reading must not stop the search for the valid one
// behind a long message (the reviewer's reproduction: null; also another limit id and an unknown window).
for (const [name, tailEntry] of [
  ["rate_limits: null", JSON.stringify({ timestamp: "2026-12-08T02:00:00Z", payload: { rate_limits: null } })],
  ["an unsupported limit id", JSON.stringify({ timestamp: "2026-12-08T02:00:00Z", payload: { rate_limits: { limit_id: "codex_other", primary: { used_percent: 99, window_minutes: 10080 } } } })],
  ["a window that is neither 5-hour nor weekly", JSON.stringify({ timestamp: "2026-12-08T02:00:00Z", payload: { rate_limits: { limit_id: "codex", primary: { used_percent: 99, window_minutes: 60 } } } })],
]) {
  test(`T1: after a 600,000-character message, ${name} in the tail still finds the 80 % reading`, async (t) => {
    const { home, dir } = codexHome(t);
    writeFileSync(join(dir, "rollout-long.jsonl"), line("2026-12-08T01:00:00Z", 80) + filler + tailEntry + "\n");
    const r = await codexSource({ codexHome: home }).read();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.windows[0].used_percent, 80);
    assert.equal(r.observed_at, "2026-12-08T01:00:00.000Z");
  });
}

// T2: 50 late-modified files hold an old 15 % reading; file 51 holds a newer 80 % reading with an
// earlier (valid) mtime. The read bound stops before it, so 15 % must not be answered as current.
test("T2: a read bound that stops before the newest reading is proven answers stale with a note, not fresh", async (t) => {
  const { home, dir } = codexHome(t);
  for (let i = 0; i < CODEX_MAX_FILES_READ; i++) {
    const path = join(dir, `rollout-${String(i).padStart(3, "0")}.jsonl`);
    writeFileSync(path, line("2026-12-08T01:00:00Z", 15));
    const mtime = (Date.parse("2026-12-08T06:00:00Z") + i * 1000) / 1000;
    utimesSync(path, mtime, mtime);
  }
  const latest = join(dir, "rollout-latest-observation.jsonl");
  writeFileSync(latest, line("2026-12-08T05:49:00Z", 80));
  const stamp = Date.parse("2026-12-08T05:50:00Z") / 1000;
  utimesSync(latest, stamp, stamp);
  const [r] = await new UsageLimitsMonitor([codexSource({ codexHome: home })], () => Date.parse("2026-12-08T06:01:00Z")).limits();
  assert.ok(r.windows[0].used_percent === 80 || r.stale === true, `15 % from an incomplete scan answered as current: ${JSON.stringify(r)}`);
  assert.equal(r.stale, true);
  assert.equal(typeof r.note, "string");
  assert.doesNotMatch(r.note, /[/\\]/, "the note names no path");
});

test("T2 control: within the bound the newest reading is found and answered current", async (t) => {
  const { home, dir } = codexHome(t);
  for (let i = 0; i < 3; i++) {
    const path = join(dir, `rollout-${i}.jsonl`);
    writeFileSync(path, line("2026-12-08T01:00:00Z", 15));
    const mtime = (Date.parse("2026-12-08T06:00:00Z") + i * 1000) / 1000;
    utimesSync(path, mtime, mtime);
  }
  const latest = join(dir, "rollout-latest.jsonl");
  writeFileSync(latest, line("2026-12-08T05:49:00Z", 80));
  utimesSync(latest, Date.parse("2026-12-08T05:50:00Z") / 1000, Date.parse("2026-12-08T05:50:00Z") / 1000);
  const [r] = await new UsageLimitsMonitor([codexSource({ codexHome: home })], () => Date.parse("2026-12-08T06:01:00Z")).limits();
  assert.deepEqual([r.windows[0].used_percent, r.stale, r.note], [80, false, null]);
});

// U1 (re-review of 104ea5c8): a folder or file that cannot be listed or stat'ed for a reason other
// than its absence may hide a newer reading, so the older readable one is not proven current.
// Real permission bits on a temporary tree (skipped when running as root, which ignores them). Each
// test restores the mode in `finally`, before the tree's removal hook runs.
import { execFileSync } from "node:child_process";
import { chmodSync, readdirSync, statSync } from "node:fs";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";

/**
 * Takes this account's right to list a folder, or gives it back. Windows has no file modes: there an entry in the
 * folder's access list denies it to everybody, named by its number S-1-1-0, because the name depends on the language.
 */
function setListable(path, listable) {
  if (!IS_WINDOWS) return chmodSync(path, listable ? 0o700 : 0o000);
  execFileSync(join(process.env.SystemRoot, "System32", "icacls.exe"), listable ? [path, "/remove:d", "*S-1-1-0"] : [path, "/deny", "*S-1-1-0:(RD)"], { stdio: "ignore" });
}

function u1Tree(t) {
  const { home, dir: known } = codexHome(t);
  const hidden = join(home, "sessions", "2026", "12", "07");
  mkdirSync(hidden, { recursive: true });
  writeFileSync(join(known, "rollout-a.jsonl"), line("2026-12-08T01:00:00Z", 15));
  writeFileSync(join(known, "rollout-b.jsonl"), line("2026-12-08T02:00:00Z", 20));
  writeFileSync(join(hidden, "rollout-resumed.jsonl"), line("2026-12-08T05:49:00Z", 80));
  return { home, hidden };
}
const U1_NOW = Date.parse("2026-12-08T06:01:00Z");
const root = process.getuid?.() === 0;

test("U1: an unreadable date folder (readdir EACCES) leaves the older 20 % stale with a fixed note", { skip: root && "root ignores mode bits" }, async (t) => {
  const { home, hidden } = u1Tree(t);
  setListable(hidden, false);
  let r;
  try {
    assert.throws(() => readdirSync(hidden), { code: IS_WINDOWS ? "EPERM" : "EACCES" });
    [r] = await new UsageLimitsMonitor([codexSource({ codexHome: home })], () => U1_NOW).limits();
  } finally {
    setListable(hidden, true);
  }
  assert.equal(r.windows[0].used_percent, 20);
  assert.equal(r.stale, true, `an unlistable folder was treated as empty: ${JSON.stringify(r)}`);
  assert.equal(typeof r.note, "string");
  assert.doesNotMatch(r.note, /[/\\]|EACCES|EPERM|permission/i, "the note names no path or error");
});

test("U1: a file whose modification time cannot be read (stat EACCES) leaves the older 20 % stale with a fixed note", { skip: (root && "root ignores mode bits") || (IS_WINDOWS && "Windows tells a file's time to everyone who may list its folder") }, async (t) => {
  const { home, hidden } = u1Tree(t);
  chmodSync(hidden, 0o444); // listable, but its entries cannot be stat'ed
  let r;
  try {
    assert.deepEqual(readdirSync(hidden), ["rollout-resumed.jsonl"]);
    assert.throws(() => statSync(join(hidden, "rollout-resumed.jsonl")), { code: "EACCES" });
    [r] = await new UsageLimitsMonitor([codexSource({ codexHome: home })], () => U1_NOW).limits();
  } finally {
    chmodSync(hidden, 0o700);
  }
  assert.equal(r.windows[0].used_percent, 20);
  assert.equal(r.stale, true, `a file without metadata was dropped silently: ${JSON.stringify(r)}`);
  assert.doesNotMatch(r.note, /[/\\]|EACCES|permission/i);
});

test("U1: an unreadable sessions folder is not 'Codex has not run yet'", { skip: root && "root ignores mode bits" }, async (t) => {
  const { home } = codexHome(t);
  const sessions = join(home, "sessions");
  setListable(sessions, false);
  let r;
  try {
    r = await codexSource({ codexHome: home }).read();
  } finally {
    setListable(sessions, true);
  }
  assert.equal(r.ok, false);
  assert.notEqual(r.note, "Codex has not run yet");
  assert.doesNotMatch(r.note, /[/\\]|EACCES|EPERM|permission/i);
});

test("U1 control: absent paths hide nothing: a stray file where a date folder belongs and no sessions folder keep the reading current", async (t) => {
  const { home } = u1Tree(t);
  writeFileSync(join(home, "sessions", "2026", "12", "06"), "not a folder"); // readdir → ENOTDIR
  const [r] = await new UsageLimitsMonitor([codexSource({ codexHome: home })], () => U1_NOW).limits();
  assert.deepEqual([r.windows[0].used_percent, r.stale, r.note], [80, false, null]);
  const empty = mkdtempSync(join(tmpdir(), "kai173-none-"));
  t.after(() => removeFolder(empty));
  writeFileSync(join(empty, "auth.json"), "{}");
  assert.deepEqual(await codexSource({ codexHome: empty }).read(), { ok: false, note: "Codex has not run yet" });
});
