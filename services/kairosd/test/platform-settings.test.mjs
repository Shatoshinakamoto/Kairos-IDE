// KWB-18: the two settings this fork starts differently. Agents a restart ended are not continued until
// the user switches that on, on every system. A finished task's worktrees are not cleaned up without
// asking on Windows, where the folder cannot go to the Trash. A value the user set always wins.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CleanupRuntime } from "../dist/cleanup/runtime.js";
import { automaticCleanup, readCoreSettings, SETTING_DEFAULTS, settingProblem, updateCoreSettings } from "../dist/core-agents/settings.js";

const RESUME = "sessions.resume_after_restart";
const CLEANUP = "cleanup.automatic";

function support(t, settings) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-platform-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (settings !== undefined) writeFileSync(join(dir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
  return dir;
}

test("agents a restart ended wait for the user, unless the user chose otherwise", (t) => {
  assert.equal(SETTING_DEFAULTS[RESUME], false);
  assert.equal(readCoreSettings(support(t))[RESUME], false, "a new installation");
  assert.equal(readCoreSettings(support(t, { "capture.enabled": true }))[RESUME], false, "settings from before that never named it");
  assert.equal(readCoreSettings(support(t, { [RESUME]: true }))[RESUME], true, "switched on by the user: kept");
  assert.equal(readCoreSettings(support(t, { [RESUME]: false }))[RESUME], false);
  assert.equal(readCoreSettings(support(t, { [RESUME]: "true" }))[RESUME], false, "not a switch value: the default");
  assert.equal(readCoreSettings(support(t, "{ broken"))[RESUME], false, "an unreadable file starts no agent");
  // Changing something else does not write a value for it, and switching it on is stored.
  const dir = support(t);
  updateCoreSettings(dir, { "capture.enabled": true });
  assert.equal(RESUME in JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), false);
  assert.equal(updateCoreSettings(dir, { [RESUME]: true })[RESUME], true);
  assert.equal(readCoreSettings(dir)[RESUME], true);
});

test("the automatic worktree clean-up is on, but off on Windows until the user switches it on", (t) => {
  const none = support(t);
  assert.equal(automaticCleanup(none, "darwin"), true);
  assert.equal(automaticCleanup(none, "linux"), true);
  assert.equal(automaticCleanup(none, "win32"), false);
  for (const platform of ["darwin", "linux", "win32"]) {
    assert.equal(automaticCleanup(support(t, { [CLEANUP]: true }), platform), true, `${platform}: switched on`);
    assert.equal(automaticCleanup(support(t, { [CLEANUP]: false }), platform), false, `${platform}: switched off`);
    assert.equal(automaticCleanup(support(t, "{ broken"), platform), false, `${platform}: an unreadable file deletes nothing`);
    assert.equal(automaticCleanup(support(t, { [CLEANUP]: "yes" }), platform), platform !== "win32", `${platform}: not a switch value: the default`);
  }
  assert.equal(SETTING_DEFAULTS[CLEANUP], process.platform !== "win32", "settings.get shows the same default");
  assert.equal(settingProblem(CLEANUP, true), null);
  assert.match(settingProblem(CLEANUP, "yes"), /true or false/);
});

/** A clean-up runtime over fakes that note what they were asked; no task has a worktree. */
function runtime(automatic) {
  const asked = [];
  const cleanup = new CleanupRuntime({
    storage: {
      command: async () => { throw new Error("nothing to run"); },
      apply: async () => { throw new Error("nothing to store"); },
      query: async (name) => {
        asked.push(name);
        if (name === "cleanup.scope") return { task: { id: "t-1" }, repository: null, items: [] };
        if (name === "cleanup.finished_tasks") return { tasks: [], repositories: [], paths: [] };
        return name === "cleanup.closed_tasks" ? [{ task_id: "t-1" }] : [];
      },
    },
    git: { requireSupported: async () => {} }, mutex: {}, installId: "t", newId: () => "plan-1", trace: () => {}, recordingsDir: "/nowhere",
    ...(automatic === undefined ? {} : { automatic }),
  });
  return { cleanup, asked };
}
const uuid = () => "0193a3c4-0000-7000-8000-000000000001";

test("switched off, a finished task and the daily sweep leave every worktree alone", async () => {
  let on = false;
  const { cleanup, asked } = runtime(() => on);
  assert.deepEqual(await cleanup.cleanupTask("t-1", "desktop", uuid, /./), { plan_id: null, items: [], retired: [] });
  assert.deepEqual(asked, ["recordings.closed_sessions"], "only the recordings of the closed task are shortened, as before");
  assert.deepEqual(await cleanup.sweep({ uuid, pattern: /./ }), { swept: 0, strays: 0, purged: 0 });
  assert.ok(!asked.includes("cleanup.scope") && !asked.includes("cleanup.finished_tasks"), asked.join(", "));
  // A person who opens the clean-up and confirms it still gets one.
  assert.equal((await cleanup.preview({ task_id: "t-1" })).plan_id, "plan-1");
  assert.ok(asked.includes("cleanup.scope"));
  // The setting is read each time, so a change needs no restart.
  on = true;
  asked.length = 0;
  await cleanup.cleanupTask("t-1", "desktop", uuid, /./);
  assert.ok(asked.includes("cleanup.scope") && asked.includes("cleanup.finished_tasks"));
});

test("without the setting's port the clean-up runs as in the original", async () => {
  const { cleanup, asked } = runtime(undefined);
  await cleanup.sweep({ uuid, pattern: /./ });
  assert.ok(asked.includes("cleanup.scope") && asked.includes("cleanup.finished_tasks"));
});
