#!/usr/bin/env node
// Runs every test file on its own, never stops at a failure, and writes a list that two runs can be
// compared with (KWB-08). `pnpm run test` stops at the first red package, which is no use on a system
// where nobody has run the tests before: this script answers "which files fail here, and how".
//
// Usage: node scripts/run-test-files.mjs --out <folder> [--jobs <n>] [--timeout <seconds>]
//                                        [--list <file>] [--compare <results.json>]
//   --out       a folder for the results and for the tests' own home folder. It must be new or empty
//   --jobs      files at the same time, 1 to 32 (default: half of the processors, at least 1)
//   --timeout   seconds for one file, 10 to 3600 (default 300)
//   --list      run only the files named here, one per line, for example the red ones of the last run
//   --compare   results.json of an earlier run: says what is new, what is gone and what stayed
// Exit: 0 every file passed, 1 at least one failed, 2 wrong usage.
//
// Inputs: the test files of this checkout, already built. Outputs: <out>/results.json, <out>/summary.txt.
// Trust boundary: the tests are this repository's own code and run with your rights.
// SECURITY: they get a home folder, a temp folder and settings folders of their own inside <out>, and a
// PATH with only Node, Git and the system's own programs. So a test cannot read your sign-ins, start a
// real agent, or leave files in your profile (CWE-668, NIST SC-39 in spirit; it is not a sandbox). Your
// environment is not passed on, so no secret in it can end up in the results (CWE-526, CWE-532).
// Dependencies: node: modules only.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { delimiter, dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const USAGE = "usage: run-test-files.mjs --out <folder> [--jobs <n>] [--timeout <seconds>] [--list <file>] [--compare <results.json>]";
/** The end of a red file's output that is kept. Enough for the failures, small enough to send. */
const KEEP = 60_000;

/**
 * Every test file, as `<workspace>/test/...` with "/" on every system. Tests under "live" need a real
 * agent or a real account, so they are never part of this.
 * @param {string} root the checkout
 */
export function testFiles(root) {
  const groups = ["apps", "services", "packages"].flatMap((group) => readdirSync(join(root, group)).map((name) => `${group}/${name}`));
  const files = [];
  const walk = (at) => {
    for (const entry of readdirSync(join(root, at), { withFileTypes: true })) {
      const path = `${at}/${entry.name}`;
      if (entry.isDirectory()) { if (!["node_modules", "live", "dist"].includes(entry.name)) walk(path); } else if (entry.name.endsWith(".test.mjs")) files.push(path);
    }
  };
  for (const workspace of ["conformance", "benchmarks", "scripts", ...groups]) if (existsSync(join(root, workspace, "test"))) walk(`${workspace}/test`);
  return files.sort();
}

/** The folder a test file expects to be started in: its own workspace. */
export const workspaceOf = (file) => file.slice(0, file.indexOf("/test/"));

/**
 * The tests' own environment. Nothing of yours is passed on, except what Windows needs to start programs.
 * @param {string} home a folder for this run
 * @param {{ platform?: string, base?: Record<string, string | undefined>, git?: string | null, node?: string }} [options]
 */
export function testEnvironment(home, { platform = process.platform, base = process.env, git = null, node = process.execPath } = {}) {
  if (platform === "win32") {
    const root = base.SystemRoot ?? "C:\\Windows", system = win32.join(root, "System32");
    const path = [win32.dirname(node), ...(git ? [win32.dirname(git)] : []), system, root, win32.join(system, "WindowsPowerShell", "v1.0")];
    const kept = Object.fromEntries(["SystemDrive", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"].filter((name) => base[name]).map((name) => [name, base[name]]));
    return {
      ...kept, SystemRoot: root, windir: root, ComSpec: win32.join(system, "cmd.exe"), PATHEXT: ".COM;.EXE;.BAT;.CMD",
      PATH: path.join(";"), USERPROFILE: home, HOME: home,
      LOCALAPPDATA: win32.join(home, "AppData", "Local"), APPDATA: win32.join(home, "AppData", "Roaming"),
      TEMP: win32.join(home, "Temp"), TMP: win32.join(home, "Temp"),
    };
  }
  return { HOME: home, TMPDIR: join(home, "tmp"), LANG: "C.UTF-8", PATH: [dirname(node), ...(git ? [dirname(git)] : []), "/usr/bin", "/bin"].join(delimiter) };
}

/** Counts and names from one file's TAP output. */
export function readTap(text) {
  const count = (name) => Number(new RegExp(`^# ${name} (\\d+)`, "m").exec(text)?.[1] ?? 0);
  return { pass: count("pass"), fail: count("fail"), skipped: count("skipped"), failed: [...new Set([...text.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((match) => match[1].trim()))] };
}

/** What changed between two runs: files that are red only now, green only now, red in both, and red files with new failures. */
export function compare(before, now) {
  const red = (results, file) => results[file] !== undefined && results[file].code !== 0;
  const files = Object.keys(now).sort();
  return {
    newlyRed: files.filter((file) => red(now, file) && !red(before, file)),
    newlyGreen: files.filter((file) => !red(now, file) && red(before, file)),
    stillRed: files.filter((file) => red(now, file) && red(before, file)),
    moreFailures: files.filter((file) => red(now, file) && red(before, file) && now[file].failed.some((name) => !before[file].failed.includes(name))),
  };
}

/** Ends a test file with everything it started. Windows has no process groups that a signal reaches, so ask taskkill for the tree. */
function endTree(child) {
  if (process.platform === "win32") spawnSync(win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else try { process.kill(-child.pid, "SIGKILL"); } catch { /* it ended meanwhile */ }
}

/** Runs one file. Resolves always: `code` is Node's exit code, or "timeout". */
function runFile(file, { env, timeout, home }) {
  return new Promise((done) => {
    const started = Date.now();
    const relative = file.slice(workspaceOf(file).length + 1);
    // No shell: the file name is an argument, whatever it holds (CWE-78).
    const child = spawn(process.execPath, ["--test", "--test-reporter=tap", relative], { cwd: join(ROOT, workspaceOf(file)), env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    let text = "", late = false;
    const take = (data) => { text = (text + data).slice(-4 * 1024 * 1024); };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    const timer = setTimeout(() => { late = true; endTree(child); }, timeout * 1000);
    const end = (code) => {
      clearTimeout(timer);
      const result = { code: late ? "timeout" : code ?? "ended by a signal", seconds: Math.round((Date.now() - started) / 100) / 10, ...readTap(text) };
      // SECURITY: the results are meant to be sent on, so the run's own folder and the checkout lose their full names (CWE-200).
      if (result.code !== 0) result.output = text.slice(-KEEP).replaceAll(home, "<home>").replaceAll(ROOT, "<repo>/");
      done(result);
    };
    child.on("error", (error) => { text += `\n${error.message}\n`; end("not started"); });
    child.on("close", end);
  });
}

/** Command-line options, checked. Throws with the usage. */
export function parse(argv, processors = availableParallelism()) {
  const options = { jobs: Math.max(1, Math.floor(processors / 2)), timeout: 300 };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, ""), value = argv[i + 1];
    if (!argv[i].startsWith("--") || !["out", "jobs", "timeout", "list", "compare"].includes(name) || value === undefined) throw new Error(USAGE);
    options[name] = ["jobs", "timeout"].includes(name) ? Number(value) : resolve(value);
  }
  const between = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
  if (!options.out || !between(options.jobs, 1, 32) || !between(options.timeout, 10, 3600)) throw new Error(USAGE);
  return options;
}

async function main(argv) {
  let options;
  try { options = parse(argv); } catch (error) { console.error(error.message); return 2; }
  if (existsSync(options.out) && readdirSync(options.out).length) { console.error(`${options.out} is not empty`); return 2; }
  const all = testFiles(ROOT);
  const wanted = options.list ? new Set(readFileSync(options.list, "utf8").split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) : null;
  const unknown = wanted ? [...wanted].filter((file) => !all.includes(file)) : [];
  if (unknown.length) { console.error(`not a test file: ${unknown[0]}`); return 2; }
  const queue = wanted ? all.filter((file) => wanted.has(file)) : all;
  const home = join(options.out, "home");
  for (const part of ["AppData/Local", "AppData/Roaming", "Temp", "tmp"]) mkdirSync(join(home, part), { recursive: true });
  let git = null;
  try { git = execFileSync(process.platform === "win32" ? "where.exe" : "which", ["git"], { encoding: "utf8" }).split(/\r?\n/)[0].trim() || null; } catch { console.error("Git was not found; tests that need it will fail"); }
  const env = testEnvironment(home, { git });
  const results = {}, total = queue.length, started = Date.now();
  let done = 0;
  await Promise.all(Array.from({ length: Math.min(options.jobs, total) }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      results[file] = await runFile(file, { env, timeout: options.timeout, home });
      done += 1;
      if (results[file].code !== 0) console.log(`[${done}/${total}] RED ${file}: ${results[file].fail} failed (${results[file].code})`);
      else if (done % 50 === 0) console.log(`[${done}/${total}]`);
    }
  }));
  const sorted = Object.fromEntries(Object.keys(results).sort().map((file) => [file, results[file]]));
  const sum = (name) => Object.values(sorted).reduce((count, result) => count + result[name], 0);
  const red = Object.keys(sorted).filter((file) => sorted[file].code !== 0);
  const lines = [
    `${total} files, ${red.length} red. Tests: ${sum("pass")} passed, ${sum("fail")} failed, ${sum("skipped")} skipped. ${Math.round((Date.now() - started) / 1000)} s, ${process.platform} ${process.arch}, Node ${process.version}.`,
    ...red.map((file) => `RED ${file} (${sorted[file].code}): ${sorted[file].failed.slice(0, 8).join(" | ").slice(0, 400)}`),
  ];
  if (options.compare) for (const [name, files] of Object.entries(compare(JSON.parse(readFileSync(options.compare, "utf8")), sorted))) lines.push(`${name}: ${files.length}${files.length ? `\n  ${files.join("\n  ")}` : ""}`);
  writeFileSync(join(options.out, "results.json"), `${JSON.stringify(sorted, null, 1)}\n`);
  writeFileSync(join(options.out, "summary.txt"), `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
  return red.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
