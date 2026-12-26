// Shared launch sanity: real Settings persistence, provider binding/probe, managed Git worktree,
// launch pipeline and resolved spawn argv. --help validates the installed CLI's parser without
// starting a model turn or changing the user's provider configuration.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PROVIDER_PERMISSION_MODES, PERMISSION_LABELS } from "@kairos/domain/agent-permissions";
import { claudeBinding } from "../dist/launch/claude.js";
import { codexBinding } from "../dist/launch/codex.js";
import { kimiBinding } from "../dist/launch/kimi.js";
import { permissionDefault, readCoreSettings, updateCoreSettings } from "../dist/core-agents/settings.js";
import { removeFolder } from "../../../conformance/lib/system.mjs";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

const run = promisify(execFile);
const VERSION = { claude: "2.1.337 (Claude Code)", codex: "codex-cli 0.165.0", kimi: "2.9.0" };
const EXPECTED = {
  claude: { ask: ["--permission-mode", "manual"], auto: ["--permission-mode", "auto"], bypass: ["--dangerously-skip-permissions"], acceptEdits: ["--permission-mode", "acceptEdits"], plan: ["--permission-mode", "plan"], dontAsk: ["--permission-mode", "dontAsk"] },
  codex: { ask: ["-s", "workspace-write", "-a", "on-request"], auto: ["-s", "workspace-write", "-a", "never"], bypass: ["-s", "danger-full-access", "-a", "never"] },
  kimi: { ask: [], auto: ["--yolo"], bypass: ["--auto"] },
};

export async function providerPermissionsSanity(provider, { live = false } = {}) {
  const files = scratch(`kairos-permission-sanity-${provider}-`);
  const store = await openLaunchStore();
  let codexHome = null;
  try {
    const seeded = await seedRepo(store, makeRepo(files.dir));
    const host = fakeHost();
    const binary = join(files.dir, provider);
    if (!live) {
      writeFileSync(binary, `#!/bin/sh\nprintf '%s\n' '${VERSION[provider]}'\n`);
      chmodSync(binary, 0o700);
    }
    if (!live && provider === "codex") {
      // Its own CODEX_HOME, so the test needs no installed Codex. Not in a temp folder, where the agent could write.
      const root = join(homedir(), "Library", "Caches", "kairos");
      mkdirSync(root, { recursive: true });
      codexHome = mkdtempSync(join(root, "cp-"));
    }
    const options = { supportDir: store.dir, socketPath: join(store.dir, "run", "ksp.sock"), env: process.env };
    const binding = { claude: claudeBinding, codex: codexBinding, kimi: kimiBinding }[provider](options);
    const { pipeline } = makePipeline(store, { host, providers: { [provider]: binding }, baseEnv: process.env,
      permissionDefault: (p) => permissionDefault(readCoreSettings(store.dir), p) });
    const results = [];
    for (const mode of PROVIDER_PERMISSION_MODES[provider]) {
      updateCoreSettings(store.dir, { [`permissions.${provider}`]: mode });
      const result = await pipeline.create(createBody(seeded, { provider, provider_options: { ...(live ? {} : { binary }), ...(codexHome === null ? {} : { codex_home: codexHome }), argv: ["--help"] } }), "desktop");
      assert.ok(result.session_id, `${provider}/${mode}: pipeline must return a session`);
      assert.equal(host.spawns.length, results.length + 1, `${provider}/${mode}: pipeline must spawn exactly once`);
      const [session] = await store.all("SELECT state FROM sessions WHERE id = ?", result.session_id);
      assert.equal(session.state, "running");
      const spawn = host.spawns.at(-1);
      assert.ok(spawn.cwd.includes(".worktrees"), "the pipeline allocates the managed worktree");
      const expected = EXPECTED[provider][mode];
      for (let i = 0; i < expected.length; i += 1) {
        const flag = expected[i];
        assert.ok(spawn.argv.includes(flag), `${provider}/${mode}: missing ${flag}`);
        if (flag.startsWith("-") && expected[i + 1] && !expected[i + 1].startsWith("-")) {
          assert.equal(spawn.argv[spawn.argv.indexOf(flag) + 1], expected[++i]);
        }
      }
      if (provider === "kimi") {
        assert.equal(spawn.argv.includes("--yolo"), mode === "auto");
        assert.equal(spawn.argv.includes("--auto"), mode === "bypass");
      }
      if (live) {
        const parsed = await run(spawn.argv[0], spawn.argv.slice(1), { cwd: spawn.cwd, env: spawn.env, timeout: 30_000, maxBuffer: 1_048_576 });
        assert.match(parsed.stdout, /[Uu]sage:/, `${provider}/${mode}: installed CLI must accept the resolved flags`);
      }
      results.push({ mode, label: PERMISSION_LABELS[provider][mode], flags: expected, parser: live ? "passed" : "not run (fixture)" });
    }
    return { provider, cases: results, settings_to_spawn: "passed" };
  } finally {
    await store.close();
    files.cleanup();
    if (codexHome !== null) removeFolder(codexHome);
  }
}
