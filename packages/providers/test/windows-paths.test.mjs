// Folders are compared by the rules of the system they are on (KWB-08). Every launch adapter refuses a Kairos
// folder that the agent could write, and several status readers look for their agent's session by its working
// folder. Both used to compare text with "/", which never matches a Windows path: the refusal did nothing
// there, and a session was not found when the agent spelled its folder differently.
//
// Inputs: made-up paths, and two session files in a temp folder of its own; no agent program runs. Outputs: assertions only.
// SECURITY: the launch checks are CWE-22 (a folder outside the worktree must stay outside, in every spelling).
// Added in this fork on 2026-12-26 (KWB-08).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { antigravityAdapter, copilotAdapter, DEFAULT_TMP_ROOTS, geminiAdapter, isRefusal, kimiWirePath, loadManifest, locateKimiWire, locateRollout, samePath, within } from "@kairos/providers";
import { cursorAdapter, CURSOR_REVIEWED_BUILD, isCursorAgentBinary } from "../dist/cursor.js";
import { grokAdapter } from "../dist/grok.js";
import { opencodeAdapter } from "../dist/opencode.js";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

test("within() knows both kinds of paths: Windows ignores case and takes both slashes, Mac and Linux do neither", () => {
  for (const child of ["C:\\work\\agent", "C:\\work\\agent\\rt", "c:\\WORK\\Agent\\rt", "C:/work/agent/rt", "C:\\work\\x\\..\\agent\\rt"]) assert.equal(within(child, "C:\\work\\agent", "win32"), true, child);
  for (const child of ["C:\\work", "C:\\work\\agent2", "D:\\work\\agent\\rt", "C:\\work\\agent\\..\\other"]) assert.equal(within(child, "C:\\work\\agent", "win32"), false, child);
  assert.equal(within("C:\\anything", "C:\\", "win32"), true, "a drive holds its folders");
  for (const child of ["/work/agent", "/work/agent/rt"]) assert.equal(within(child, "/work/agent", "linux"), true, child);
  for (const child of ["/work/Agent/rt", "/work/agent2", "/work", "/work/agent\\rt"]) assert.equal(within(child, "/work/agent", "linux"), false, child);
});

test("samePath() joins the spellings Windows allows, and changes nothing on Mac and Linux", () => {
  const folder = "C:\\Users\\Me\\Repo";
  for (const same of [folder, "c:\\users\\me\\repo", "C:/Users/Me/Repo", "C:\\Users\\Me\\Repo\\", "\\\\?\\C:\\Users\\Me\\Repo"]) assert.equal(samePath(same, folder, "win32"), true, same);
  for (const other of ["C:\\Users\\Me", "C:\\Users\\Me\\Repo2", "D:\\Users\\Me\\Repo", "\\\\server\\Users\\Me\\Repo"]) assert.equal(samePath(other, folder, "win32"), false, other);
  assert.equal(samePath("\\\\?\\UNC\\server\\share\\repo", "\\\\server\\share\\Repo", "win32"), true);
  assert.equal(samePath("/work/agent", "/work/agent", "linux"), true);
  for (const other of ["/work/Agent", "/work/agent/", "/work/x/../agent"]) assert.equal(samePath(other, "/work/agent", "linux"), false, other);
});

const entry = (provider, version) => loadManifest().find((e) => e.provider === provider && (version === undefined || e.version_range.includes(version)));
const text = "Synthetic engineering contract";
const base = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1, cwd: "C:\\Work\\Agent" };
const good = "C:\\Users\\Me\\AppData\\Local\\Kairos\\runtimes\\r1";
const ADAPTERS = [
  ["antigravity", antigravityAdapter, entry("antigravity"), "1.5.30"],
  ["copilot", copilotAdapter, entry("copilot"), "1.0.121"],
  ["gemini", geminiAdapter, entry("gemini"), "0.73.0"],
  ["grok", grokAdapter, entry("grok"), "1.0.116"],
  ["opencode", opencodeAdapter, entry("opencode"), "2.6.6"],
];

test("SECURITY: on Windows no adapter takes a Kairos folder that lies in the agent's worktree, in any spelling", { skip: !IS_WINDOWS && "paths with a drive letter are absolute only on Windows" }, () => {
  for (const [name, adapter, manifest, version] of ADAPTERS) {
    const launch = (runtime_dir) => adapter.launchSpec({ ...base, binary: `C:\\Tools\\${name}.exe`, runtime_version: version, runtime_dir, context: { text, path: `${runtime_dir}\\kairos-context.md` } }, manifest);
    assert.equal(isRefusal(launch(good)), false, `${name}: ${JSON.stringify(launch(good)).slice(0, 200)}`);
    for (const bad of ["C:\\Work\\Agent", "C:\\Work\\Agent\\rt", "c:\\work\\agent\\rt", "C:/Work/Agent/rt"]) assert.equal(launch(bad).code, "E_INVALID_ARGUMENT", `${name} ${bad}`);
  }
});

test("Windows: Cursor's program is known with its extension, and the other programs of that name are still refused", { skip: !IS_WINDOWS && "programs have an extension only on Windows" }, async () => {
  for (const yes of ["C:\\Tools\\cursor-agent.exe", "C:\\Tools\\cursor-agent.cmd", "C:\\Tools\\Cursor-Agent.EXE", "C:\\Tools\\cursor-agent"]) assert.equal(isCursorAgentBinary(yes), true, yes);
  for (const no of ["C:\\Tools\\cursor.exe", "C:\\Tools\\agent.exe", "C:\\Tools\\cursor-agent.bat", "C:\\Tools\\cursor-agent.exe.txt", "cursor-agent.exe"]) assert.equal(isCursorAgentBinary(no), false, no);
  const probe = await cursorAdapter.probe({ os: "macos", binary: "C:\\Tools\\cursor-agent.cmd", run: async () => ({ code: 0, stdout: `${CURSOR_REVIEWED_BUILD}\r\n`, stderr: "", timedOut: false }) });
  assert.equal(probe.matched, true);
});

test("Windows: the temp folder counts as agent-writable by its long name too", { skip: !IS_WINDOWS && "short 8.3 names exist only on Windows" }, () => {
  assert.ok(DEFAULT_TMP_ROOTS.includes(tmpdir()) && DEFAULT_TMP_ROOTS.includes(realpathSync.native(tmpdir())), DEFAULT_TMP_ROOTS.join());
});

test("Windows: Codex's and Kimi's session files are found when they spell this agent's folder in another way", { skip: !IS_WINDOWS && "only Windows has several spellings of one folder" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "kairos-spelling-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "Work", "Agent"); mkdirSync(cwd, { recursive: true });
  const now = Date.now(); const day = new Date(now); const two = (n) => String(n).padStart(2, "0");

  const thread = "0193a0c1-1111-7aaa-8bbb-0123456789ab";
  const dayDir = join(root, "codex", "sessions", String(day.getFullYear()), two(day.getMonth() + 1), two(day.getDate())); mkdirSync(dayDir, { recursive: true });
  const rollout = join(dayDir, `rollout-2026-12-26T00-00-00-${thread}.jsonl`);
  const codex = (named) => { writeFileSync(rollout, `${JSON.stringify({ timestamp: day.toISOString(), type: "session_meta", payload: { id: thread, cwd: named } })}\n`); return locateRollout({ codexHome: join(root, "codex"), cwd, spawnedAt: now - 1_000, now: now + 1_000, entry: entry("codex") }); };

  const session = "session_00000000-0000-4000-8000-000000000001";
  const kimiHome = join(root, "kimi"); const dir = join(kimiHome, "sessions", "wd", session); const wire = kimiWirePath(dir);
  mkdirSync(join(wire, ".."), { recursive: true }); writeFileSync(wire, `${JSON.stringify({ type: "metadata", created_at: now })}\n`);
  const kimi = (named, sessionDir = dir) => { writeFileSync(join(kimiHome, "session_index.jsonl"), `${JSON.stringify({ sessionId: session, sessionDir, workDir: named })}\n`); return locateKimiWire({ cwd, provider_home: kimiHome, spawned_at: now - 1_000, provider_session_id: null }); };

  for (const named of [cwd, cwd.toLowerCase(), cwd.replaceAll("\\", "/"), `\\\\?\\${cwd}`]) {
    assert.deepEqual(codex(named), { ok: true, path: rollout, thread_id: thread }, named);
    assert.equal(kimi(named).ok, true, named);
  }
  assert.equal(codex(join(root, "Work", "Agent2")).ok, false);
  assert.equal(kimi(join(root, "Work")).ok, false);
  assert.equal(kimi(cwd, join(root, "elsewhere", session)).ok, false, "a session folder outside Kimi's own is never taken");
});
