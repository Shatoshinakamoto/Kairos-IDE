#!/usr/bin/env node
// QA for scoped data, end to end, on a throwaway kairosd (KAI-088 lane 2).
//
// One command walks M6's explicit-placement path through the real binaries:
// a kairosd on a temporary support root, a project with a git repository, a
// task, a generic-provider launch (kairosd provisions its worktree and branch),
// facts placed through `kairos data place` for the user, project, and task
// scopes (one from inside the agent's own tool shell, with its report token),
// read back with `kairos context read`, the SQLite `context_files` and
// `usage_events` rows, and a second launch whose selected launch context holds
// every placed fact. It then stops everything and deletes the root.
//
// It never touches real Kairos or Focus Queue data: the root must be under a
// temp or scratchpad folder, and the script refuses the real support folder.
//
//   pnpm exec tsc -b services/kairosd apps/cli
//   pnpm exec node scripts/qa/scoped-data-e2e.mjs [--root <dir>] [--host-bin <kairos-pty>] [--keep] [--hold]
//
// --host-bin (or KAIROS_PTY_BIN) names a release kairos-pty; by default the
// canonical checkout's target/release/kairos-pty. --keep leaves the root for
// inspection (the host and kairosd are still stopped). --hold pauses after the
// second launch, with kairosd still running, and prints the commands for the
// manual Codex automatic-extraction steps; press Enter to finish and clean up.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { defaultSupportFor } from "../service-units.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The facts this run places, by scope. Each obeys M6 section 3: one line, at most 2 sentences and 200 characters. */
export const FACTS = {
  user: "QA user fact: prefers short status reports.",
  project: "QA project fact: the demo repository builds with no network.",
  task: "QA task fact: this task proves scoped data end to end.",
  agent: "QA agent fact: placed from inside agent one's tool shell.",
};

/**
 * Why `root` is unsafe for a throwaway kairosd, or null when it is safe. It must
 * sit under a temp or scratchpad folder and must not overlap the real Kairos
 * support folder or Focus Queue's Application Support folder.
 */
export function rootProblem(root, { home = homedir(), temp = tmpdir(), support = defaultSupportFor() } = {}) {
  const abs = resolve(root);
  // SECURITY: Windows takes C:\Users and c:\users for one folder, so the guard must as well (CWE-178).
  const same = (path) => (process.platform === "win32" ? path.toLowerCase() : path);
  const under = (path, parent) => same(path).startsWith(same(`${parent}${sep}`));
  const inside = (parent) => same(abs) === same(parent) || under(abs, parent) || under(parent, abs);
  const real = (p) => { try { return realpathSync(p); } catch { return resolve(p); } };
  for (const guarded of [join(home, "Library", "Application Support"), join(home, ".kairos"), join(home, ".local", "share", "kairos"), support]) {
    if (inside(guarded) || inside(real(guarded))) return `${abs} overlaps ${guarded}, where real user data lives`;
  }
  const temps = [temp, real(temp), "/tmp", "/private/tmp"];
  if (!temps.some((t) => under(abs, t)) && !abs.split(sep).includes("scratchpad")) return `${abs} is not under a temp folder (${temp}) or a scratchpad folder`;
  return null;
}

/** The FACTS values a launch context text does not hold. */
export function missingFacts(text, facts = Object.values(FACTS)) {
  return facts.filter((fact) => !text.split("\n").includes(`- ${fact}`));
}

function defaultHostBin() {
  const common = spawnSync("git", ["-C", REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).stdout.trim();
  return common ? join(dirname(common), "target", "release", "kairos-pty") : "";
}

async function main() {
  const { values } = parseArgs({ options: { root: { type: "string" }, "host-bin": { type: "string" }, keep: { type: "boolean", default: false }, hold: { type: "boolean", default: false } } });
  const node = process.execPath;
  const kairosdMain = join(REPO, "services", "kairosd", "dist", "main.js");
  const cliMain = join(REPO, "apps", "cli", "dist", "main.js");
  for (const built of [kairosdMain, cliMain]) {
    if (!existsSync(built)) throw new Error(`missing ${built}; run: pnpm exec tsc -b services/kairosd apps/cli`);
  }
  const hostBin = values["host-bin"] ?? process.env.KAIROS_PTY_BIN ?? defaultHostBin();
  if (!hostBin || !existsSync(hostBin)) throw new Error(`no kairos-pty at ${hostBin || "(unset)"}; pass --host-bin or set KAIROS_PTY_BIN`);

  const root = values.root ? resolve(values.root) : mkdtempSync(join(realpathSync(tmpdir()), "kairos-qa-"));
  const problem = rootProblem(root);
  if (problem) throw new Error(`refusing --root: ${problem}`);
  mkdirSync(root, { recursive: true });
  const support = join(root, "support");
  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push({ name, ok });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  };
  const heading = (text) => console.log(`\n== ${text}`);

  // Every CLI run is explicit about its support root; no inherited KAIROS_* variable reaches it.
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("KAIROS_")));
  const kairos = (args, { json = false, show = true } = {}) => {
    const argv = [...args.slice(0, args.indexOf("--") === -1 ? args.length : args.indexOf("--")), "--support", support, ...(json ? ["--json"] : []), ...(args.includes("--") ? args.slice(args.indexOf("--")) : [])];
    const r = spawnSync(node, [cliMain, ...argv], { encoding: "utf8", env: cleanEnv });
    if (show) {
      console.log(`$ kairos ${argv.map((a) => (/[\s"'$]/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
      if (r.stdout) process.stdout.write(json ? `${r.stdout.trim().slice(0, 600)}${r.stdout.trim().length > 600 ? " ..." : ""}\n` : r.stdout);
      if (r.stderr) process.stdout.write(r.stderr.split("\n").map((l) => (l ? `  stderr: ${l}` : l)).join("\n"));
      console.log(`  (exit ${r.status})`);
    }
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };

  console.log(`QA root (throwaway; deleted at the end${values.keep ? " unless --keep" : ""}): ${root}`);
  console.log(`support root: ${support}`);
  console.log(`kairos-pty: ${hostBin}`);

  let daemon = null;
  const sessions = [];
  try {
    heading("1. Start a throwaway kairosd on the temp support root");
    const stderrLog = join(root, "kairosd.stderr.log"); // only a failed start or a crash
    const daemonLog = join(support, "logs", "kairosd.log");
    const logFd = (await import("node:fs")).openSync(stderrLog, "a");
    daemon = spawn(node, [kairosdMain, "--support", support], { env: { ...cleanEnv, KAIROS_PTY_BIN: hostBin }, stdio: ["ignore", logFd, logFd] });
    const exited = new Promise((r) => daemon.once("exit", (code, signal) => r({ code, signal })));
    let ready = false;
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !ready; await sleep(250)) {
      if (daemon.exitCode !== null) break;
      ready = kairos(["project", "list"], { json: true, show: false }).code === 0;
    }
    check("kairosd answers on the temp root", ready, `pid ${daemon.pid}, log ${daemonLog}`);
    if (!ready) throw new Error(`kairosd did not become ready; see ${daemonLog} and ${stderrLog}`);

    heading("2. Create a project, a git repository, and a task");
    const project = kairos(["project", "create", "--name", "QA scoped data"], { json: true });
    const projectId = project.json().response.body.project_id;
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...cleanEnv, GIT_AUTHOR_NAME: "QA", GIT_AUTHOR_EMAIL: "qa@example.invalid", GIT_COMMITTER_NAME: "QA", GIT_COMMITTER_EMAIL: "qa@example.invalid" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# QA demo repository\n");
    git("add", "README.md");
    git("commit", "-q", "-m", "init");
    kairos(["project", "add-repository", projectId, "--path", repo]);
    const task = kairos(["task", "create", "--project", projectId, "--title", "Scoped data QA", "--key", "QA-1"], { json: true }).json().response.body;
    console.log(`project ${projectId}, task ${task.task_id} key ${task.key}`);
    check("project, repository, and task exist", Boolean(projectId && task.task_id && task.key === "QA-1"));

    heading("3. Ensure the scope files");
    check("data ensure succeeds", kairos(["data", "ensure"]).code === 0);

    heading("4. Launch agent one (generic provider); it places a task fact from its own tool shell");
    // Inside the agent, KAIROS_REPORT_TOKEN is set and --target is omitted: the CLI asks kairosd who the agent is.
    const agentOut = join(root, "agent1-place.txt");
    const agentScript = `"${node}" "${cliMain}" data place --support "${support}" --scope task --text "${FACTS.agent}" > "${agentOut}.tmp" 2>&1; echo "exit $?" >> "${agentOut}.tmp"; mv "${agentOut}.tmp" "${agentOut}"; exec sleep 600`;
    const first = kairos(["session", "create", "--task", task.task_id, "--provider", "generic", "--", "/bin/sh", "-c", agentScript], { json: true });
    const firstBody = first.json().response?.body;
    check("agent one launched", first.code === 0 && Boolean(firstBody?.session_id), firstBody ? `session ${firstBody.session_id} agent ${firstBody.agent_id}` : first.err);
    if (firstBody) sessions.push(firstBody.session_id);
    console.log("$ git worktree list (kairosd provisioned the agent's worktree and branch)");
    console.log(git("worktree", "list").stdout.trimEnd());
    const worktrees = git("worktree", "list", "--porcelain").stdout;
    check("a linked worktree on its own branch exists for agent one", (worktrees.match(/^worktree /gm) ?? []).length >= 2 && /branch refs\/heads\/(?!main\n)/.test(worktrees));
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !existsSync(agentOut); ) await sleep(200);
    const agentPlace = existsSync(agentOut) ? readFileSync(agentOut, "utf8") : "(agent one wrote nothing)";
    console.log("agent one's own output:");
    console.log(agentPlace.trimEnd().split("\n").map((l) => `  | ${l}`).join("\n"));
    check("agent one placed a task fact with the default target", /outcome {5}placed/.test(agentPlace) && /target {6}QA-1/.test(agentPlace) && /exit 0/.test(agentPlace));

    heading("5. Place user, project, and task facts from outside (explicit targets)");
    check("user fact placed", /outcome {5}placed/.test(kairos(["data", "place", "--scope", "user", "--text", FACTS.user]).out));
    check("project fact placed", /outcome {5}placed/.test(kairos(["data", "place", "--scope", "project", "--target", projectId, "--text", FACTS.project]).out));
    check("task fact placed", /outcome {5}placed/.test(kairos(["data", "place", "--scope", "task", "--target", "QA-1", "--text", FACTS.task]).out));
    const dup = kairos(["data", "place", "--scope", "user", "--text", FACTS.user]);
    check("a repeated fact is a duplicate receipt, added false, exit 0", dup.code === 0 && /outcome {5}duplicate/.test(dup.out) && /added {7}false/.test(dup.out));
    const bad = kairos(["data", "place", "--scope", "task", "--target", "QA-1", "--text", "One sentence. Two sentences. Three sentences."]);
    check("a three-sentence fact is rejected with a receipt, exit 1", bad.code === 1 && /outcome {5}rejected/.test(bad.out) && /R_TOO_MANY_SENTENCES/.test(bad.out));
    const stranger = kairos(["data", "place", "--scope", "task", "--target", "NOPE-9", "--text", "No such task."]);
    check("an unknown task target is rejected with a receipt, exit 1", stranger.code === 1 && /R_UNKNOWN_TARGET/.test(stranger.out));

    heading("6. Read every scope back");
    const userRead = kairos(["context", "read", "--scope", "user"]);
    const projectRead = kairos(["context", "read", "--scope", "project", "--target", projectId]);
    const taskRead = kairos(["context", "read", "--scope", "task", "--target", "QA-1"]);
    check("context read returns each placed fact", missingFacts(`${userRead.out}\n${projectRead.out}\n${taskRead.out}`).length === 0, `missing: ${JSON.stringify(missingFacts(`${userRead.out}\n${projectRead.out}\n${taskRead.out}`))}`);
    check("the files on disk hold the same lines", ["user/data.md", `projects/${projectId}/data.md`, "tasks/QA-1/data.md"].every((p) => existsSync(join(support, p))) && missingFacts(["user/data.md", `projects/${projectId}/data.md`, "tasks/QA-1/data.md"].map((p) => readFileSync(join(support, p), "utf8")).join("\n")).length === 0);

    heading("7. Launch agent two; its selected launch context carries every scope's facts");
    const contextOut = join(root, "agent2-context.txt");
    const second = kairos(["session", "create", "--task", task.task_id, "--provider", "generic", "--", "/bin/sh", "-c", `cat "$KAIROS_CONTEXT_FILE" > "${contextOut}.tmp" 2>&1; mv "${contextOut}.tmp" "${contextOut}"; exec sleep 600`], { json: true });
    const secondBody = second.json().response?.body;
    check("agent two launched", second.code === 0 && Boolean(secondBody?.session_id), secondBody ? `session ${secondBody.session_id} agent ${secondBody.agent_id}` : second.err);
    if (secondBody) sessions.push(secondBody.session_id);
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !existsSync(contextOut); ) await sleep(200);
    const launchContext = existsSync(contextOut) ? readFileSync(contextOut, "utf8") : "";
    const runtimeFiles = existsSync(join(support, "runtimes")) ? readdirSync(join(support, "runtimes")).map((d) => join(support, "runtimes", d, "kairos-context.md")).filter(existsSync) : [];
    console.log(`launch context files under the support root: ${runtimeFiles.map((p) => relative(support, p)).join(", ") || "none"}`);
    console.log("agent two read $KAIROS_CONTEXT_FILE:");
    console.log(launchContext.trimEnd().split("\n").map((l) => `  | ${l}`).join("\n"));
    const missing = missingFacts(launchContext);
    check("agent two's launch context holds the user, project, and task facts (and agent one's)", missing.length === 0, missing.length ? `missing ${JSON.stringify(missing)}` : "all 4 facts");
    check("the block has User, Project, and Task headings", /### User\n/.test(launchContext) && new RegExp(`### Project ${projectId}\\n`).test(launchContext) && /### Task QA-1\n/.test(launchContext));

    if (values.hold) {
      heading("Hold: kairosd is still running for the manual Codex steps (docs/usage-cli.md, Context)");
      const codex = spawnSync("/bin/sh", ["-c", "command -v codex"], { encoding: "utf8" }).stdout.trim() || "<absolute path to codex>";
      console.log([
        `export KAIROS_SUPPORT='${support}'`,
        `node '${cliMain}' session create --task ${task.task_id} --provider codex --binary '${codex}'`,
        `node '${cliMain}' session attach <session_id from the line above>`,
        `tail -f '${join(support, "logs", "kairosd.log")}' | grep -E 'context\\.(user_prompt_stored|capture_receipt)'`,
        `cat '${join(support, "tasks", "QA-1", "data.md")}'`,
        `settings: '${join(support, "settings.json")}' (read on every prompt)`,
      ].join("\n"));
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      await rl.question("\nPress Enter to stop everything and clean up... ");
      rl.close();
    }

    heading("8. Terminate both agents and stop kairosd");
    for (const id of sessions) kairos(["session", "terminate", id, "--grace-ms", "500"]);
    if (values.hold) {
      // Sessions launched by hand during the hold end too.
      const listed = kairos(["session", "list", "--all"], { json: true, show: false });
      for (const s of listed.code === 0 ? listed.json().sessions : []) {
        if (!sessions.includes(s.session_id) && ["created", "starting", "running"].includes(s.state)) kairos(["session", "terminate", s.session_id, "--grace-ms", "500"]);
      }
    }
    daemon.kill("SIGTERM");
    const stop = await Promise.race([exited, sleep(15_000).then(() => null)]);
    check("kairosd stopped on SIGTERM", stop !== null, stop ? `exit ${stop.code ?? stop.signal}` : "still running after 15 s");
    daemon = stop === null ? daemon : null;

    heading("9. SQLite rows (read-only, after kairosd released the database)");
    const db = join(support, "data", "kairos.db");
    // immutable=1: kairosd has stopped, so nothing writes the file while this reads it.
    const sql = (query, mode = "-column") => spawnSync("/usr/bin/sqlite3", ["-header", mode, `file:${db}?immutable=1`, query], { encoding: "utf8" });
    const files = sql("SELECT path, scope, substr(owner_id,1,13) AS owner, kind, class, state, bytes, substr(sha256,1,12) AS sha256 FROM context_files ORDER BY path;");
    console.log("context_files:");
    console.log(files.stdout || files.stderr);
    check("context_files indexes the three data.md files", ["user/data.md", `projects/${projectId}/data.md`, "tasks/QA-1/data.md"].every((p) => files.stdout.includes(p)));
    const usage = sql("SELECT datetime(ts/1000,'unixepoch') AS ts, source, component, scope, characters, estimated_input_tokens AS est_tokens, substr(component_detail_json,1,90) AS detail FROM usage_events ORDER BY ts, id;");
    console.log("usage_events:");
    console.log(usage.stdout || usage.stderr);
    const counts = sql("SELECT component, count(*) AS n, max(characters) AS max_chars FROM usage_events GROUP BY component;", "-json");
    const byComponent = Object.fromEntries((counts.status === 0 && counts.stdout.trim() ? JSON.parse(counts.stdout) : []).map((r) => [r.component, r]));
    check("usage_events: one scoped_context row per launch, the second with characters > 0", byComponent.scoped_context?.n === 2 && byComponent.scoped_context.max_chars > 0, JSON.stringify(byComponent.scoped_context ?? null));
    check("usage_events: scoped_placement rows for placements (M10 section 5 rule 5)", (byComponent.scoped_placement?.n ?? 0) >= 4, JSON.stringify(byComponent.scoped_placement ?? null));
  } finally {
    heading("10. Clean up");
    if (daemon) {
      daemon.kill("SIGKILL");
      console.log(`killed kairosd ${daemon.pid}`);
    }
    // kairosd starts a development host detached (KAIROS_PTY_BIN); stop only one whose argv names this root.
    const ps = spawnSync("/bin/ps", ["-axo", "pid=,args="], { encoding: "utf8" }).stdout.split("\n");
    for (const line of ps) {
      const [pid, ...args] = line.trim().split(/\s+/);
      if (pid && args.join(" ").includes(join(support, "run", "pty.sock"))) {
        try { process.kill(Number(pid), "SIGTERM"); console.log(`stopped kairos-pty ${pid}`); } catch { /* already gone */ }
      }
    }
    await sleep(500);
    if (values.keep) console.log(`kept ${root}`);
    else {
      rmSync(root, { recursive: true, force: true });
      console.log(`removed ${root}`);
    }
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed${failed.length ? `; failed: ${failed.map((c) => c.name).join("; ")}` : ""}`);
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code), (error) => {
    console.error(`scoped-data QA stopped: ${error.message}`);
    process.exit(1);
  });
}
