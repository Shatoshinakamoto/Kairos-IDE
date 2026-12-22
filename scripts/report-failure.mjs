#!/usr/bin/env node
// KAI-240: turns a failed install step or agent sign-in into a GitHub issue.
//
// In this fork it only saves the report to a file (KWB-03). The original files it as a public issue on
// its author's repository. A fork's failures do not belong there, so FILING is off: no program is
// started for a report, nothing is sent, and no option, saved choice or variable turns it on. The rest
// of this comment describes what happens when a build has it on.
//
// The issue is public and comes from the user's own GitHub account, so it is filed only with
// their consent: a saved choice (`--mode auto`, or the walkthrough's checkbox), `--yes`, or an
// answer at the prompt after the whole text is shown. Without consent or a GitHub sign-in the
// report is saved to a file and nothing leaves the computer.
//
// The text is redacted first: tokens, emails, IP addresses, the account and computer names, and
// home folders. The same failure is filed once: a fingerprint is looked up in this computer's
// own record, then in the repository's open issues.
//
// It imports only node: modules and the fork's name, and runs on Node 16 or later, because the failed step may be the
// one that installs the pinned Node. It never throws, and never changes the caller's exit code.
//
// Usage: node scripts/report-failure.mjs --stage <slug> [--exit-code N] [--log <file>] [--yes] [--dry-run]
//        node scripts/report-failure.mjs --mode auto|ask|off
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, release, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDENTITY } from "./fork-identity.mjs";

/** KWB-03: whether reports may be filed at all. Only a change of this line turns it on. */
export const FILING = false;
const slug = (url) => new URL(url).pathname.replace(/^\/|\/$|\.git$/g, "");
/** Where a build with FILING on would file: the fork's own repository. */
export const REPOSITORY = slug(IDENTITY.repository);

/**
 * The repository to file in.
 * SECURITY: the original author's account is refused by name, whatever KAIROS_REPORT_REPOSITORY says,
 * so no setting can send this fork's reports to somebody who does not maintain it (CWE-441, CWE-201).
 * @param {NodeJS.ProcessEnv} env
 * @returns {string} "owner/name"
 */
export function targetRepository(env = process.env) {
  const wanted = env.KAIROS_REPORT_REPOSITORY || REPOSITORY;
  if (!/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/.test(wanted)) throw new Error("KAIROS_REPORT_REPOSITORY must be owner/name");
  if (wanted.split("/")[0].toLowerCase() === slug(IDENTITY.upstream).split("/")[0].toLowerCase()) throw new Error("this fork does not file reports with the original author");
  return wanted;
}
export const USAGE = "Usage: node report-failure.mjs --stage <slug> [--exit-code N] [--log <file>] [--yes] [--dry-run]\n       node report-failure.mjs --mode auto|ask|off\n";
/** auto: file without asking. ask: show the text and ask (the default). off: only save the report. */
export const MODES = ["auto", "ask", "off"];
const STAGE = /^(?:install|sign-in)-[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const LOG_LINES = 60;
const LOG_CHARS = 6_000;
const GH_TIMEOUT_MS = 30_000;

/** The sign-in programs whose version helps; a stage names one of these or no version is read. */
const SIGN_IN_PROGRAM = { claude: "claude", codex: "codex", kimi: "kimi", copilot: "copilot", gemini: "gemini", antigravity: "agy", github: "gh" };

// --- Redaction ---------------------------------------------------------------

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Who this computer belongs to, as far as text could reveal it. */
export function identity() {
  let user = "";
  try { user = userInfo().username; } catch { /* no passwd entry, such as a container's bare uid */ }
  return { home: homedir(), user, host: hostname() };
}

/** Removes secrets and personal details. Anything long and random-looking goes too, named or not. */
export function redact(text, who = identity()) {
  let out = String(text)
    // Terminal color and cursor codes, then other control characters except newline and tab.
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/-----BEGIN [A-Z ]+-----[\s\S]*?(?:-----END [A-Z ]+-----|$)/g, "<redacted key>")
    // URL credentials and query strings carry tokens and sign-in codes.
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1")
    .replace(/\b(https?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, "$1?<redacted>")
    .replace(/\b(authorization|proxy-authorization|cookie|set-cookie)\b(["']?\s*[:=]\s*).*/gi, "$1$2<redacted>")
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 <redacted>")
    .replace(/([A-Za-z0-9_-]*(?:token|secret|passw(?:or)?d|api[_-]?key|credential|private[_-]?key)[A-Za-z0-9_-]*)(["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, "$1$2<redacted>")
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|xox[a-z]-|sk-|sk_|pk_|rk_|AKIA|ASIA|AIza|ya29\.|npm_)[A-Za-z0-9._-]{8,}/g, "<redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)*/g, "<redacted>")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, "<email>")
    // GitHub's one-time device code.
    .replace(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/g, "<code>")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>")
    .replace(/(?<![\w:])(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}(?![\w:])/gi, "<ip>");
  if (who.home && who.home.length > 1 && who.home !== "/root") out = out.replace(new RegExp(escapeRegExp(who.home), "gi"), "~");
  // Any other account's home folder, in macOS, Linux, Windows and JSON-escaped forms.
  out = out
    .replace(/(\/(?:Users|home)\/)(?!Shared\b)[^/\s"':]+/g, "$1<user>")
    .replace(/([A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/))[^\\/\s"':]+/gi, "$1<user>");
  for (const [name, tag] of [[who.host, "<host>"], [who.host?.split(".")[0], "<host>"], [who.user, "<user>"]]) {
    // Names such as "root" or "runner" identify nobody; a two-letter one would shred ordinary words.
    if (!name || name.length < 3 || ["root", "runner", "user", "localhost", "ubuntu"].includes(name.toLowerCase())) continue;
    out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, "gi"), tag);
  }
  return out
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "<id>")
    // A long hex run, or a long run mixing cases and digits; long lowercase names with dashes stay.
    .replace(/[A-Za-z0-9+_-]{32,}={0,2}/g, (run) => (/^[0-9a-f]+$/i.test(run) || (/\d/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run)) ? "<redacted>" : run));
}

/** The end of a log, where the error is. */
export function tail(text, lines = LOG_LINES, chars = LOG_CHARS) {
  const kept = text.replace(/\s+$/, "").split("\n").slice(-lines).join("\n");
  return kept.length <= chars ? kept : `…${kept.slice(kept.length - chars)}`;
}

// --- The report --------------------------------------------------------------

/** The last line that reads like an error, with numbers and folders flattened so two computers agree. */
export function errorLine(log) {
  const lines = log.split("\n").map((line) => line.trim()).filter(Boolean);
  const match = [...lines].reverse().find((line) => /\b(?:error|failed|failure|fatal|cannot|not found|denied|refused|panicked|E[A-Z]{3,})\b/i.test(line));
  return (match ?? lines[lines.length - 1] ?? "")
    .replace(/(?:~|[A-Za-z]:|\.{1,2})?(?:[\\/][^\\/\s"':,)]+)+/g, (path) => path.split(/[\\/]/).pop())
    .replace(/\d+/g, "#").slice(0, 300);
}

export function fingerprint({ stage, exitCode, platform, log }) {
  return createHash("sha256").update(JSON.stringify([stage, exitCode ?? null, platform, errorLine(log)])).digest("hex").slice(0, 16);
}

export function buildReport({ stage, exitCode, log = "", details, who }) {
  const clean = tail(redact(log, who));
  const id = fingerprint({ stage, exitCode, platform: `${details.platform}-${details.arch}`, log: clean });
  const what = stage.startsWith("sign-in-") ? `Sign-in to ${stage.slice("sign-in-".length)}` : `Install step ${stage.slice("install-".length)}`;
  const code = exitCode === undefined || exitCode === null ? "" : ` (exit ${exitCode})`;
  // A fence longer than any run of backticks in the log, so the log cannot end its own block.
  const fence = "`".repeat(Math.max(3, ...(clean.match(/`+/g) ?? []).map((run) => run.length + 1)));
  const rows = Object.entries(details.versions).map(([name, value]) => `| ${name} | ${redact(value, who).replaceAll("|", "\\|")} |`);
  const body = [
    `${what} failed${code}.`,
    "",
    "| | |",
    "|---|---|",
    `| Stage | ${stage} |`,
    `| System | ${details.system} ${details.arch} |`,
    ...rows,
    "",
    ...(clean === "" ? ["No log was attached."] : ["End of the log:", "", fence, clean, fence]),
    "",
    "Filed by Kairos's failure reporter with the account owner's consent. Tokens, emails, names, addresses and home folders are removed from the text above.",
    "",
    `kairos-failure: ${id}`,
    "",
  ].join("\n");
  return { id, title: `${what} failed on ${details.system} ${details.arch}${code}`, body };
}

const firstLine = (text) => text.trim().split("\n")[0]?.slice(0, 120) ?? "";

function versionOf(program, args, env) {
  // Windows package managers install .cmd shims, which only a shell starts. Both words are fixed.
  const run = spawnSync(program, args, { encoding: "utf8", timeout: 5_000, env, stdio: ["ignore", "pipe", "ignore"], shell: process.platform === "win32", windowsHide: true });
  return run.error || run.status !== 0 ? "not found" : firstLine(run.stdout ?? "");
}

function systemName() {
  if (process.platform === "darwin") {
    const version = spawnSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 5_000 });
    return `macOS ${version.status === 0 ? version.stdout.trim() : release()}`;
  }
  if (process.platform === "win32") return `Windows ${release()}`;
  try { return /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(readFileSync("/etc/os-release", "utf8"))?.[1] ?? `Linux ${release()}`; } catch { return `Linux ${release()}`; }
}

/** What to say about this computer: the system and the versions that bear on the stage. */
export function collectDetails(stage, env = process.env) {
  const versions = { Kairos: kairosVersion(env), Node: process.version };
  if (stage.startsWith("install-")) {
    for (const [name, program, args] of [["pnpm", "pnpm", ["--version"]], ["Rust", "rustc", ["--version"]], ["Git", "git", ["--version"]]]) versions[name] = versionOf(program, args, env);
  } else {
    const program = SIGN_IN_PROGRAM[stage.slice("sign-in-".length)];
    if (program) versions[program] = versionOf(program, ["--version"], env);
  }
  return { platform: process.platform, arch: process.arch, system: systemName(), versions };
}

/** The commit this copy came from: the checkout's, or the installed runtime's manifest. */
function kairosVersion(env) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
    if (/^[a-f0-9]{40}$/.test(manifest.source_commit ?? "")) return manifest.source_commit.slice(0, 12);
  } catch { /* a checkout has no manifest */ }
  const run = spawnSync("git", ["-C", root, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8", timeout: 5_000, env });
  return run.status === 0 ? run.stdout.trim() : "unknown";
}

// --- Where reports and the saved choice live ----------------------------------

/** Mirrors defaultSupport in services/kairosd/src/paths.ts. */
export function reportsDir(env = process.env, platform = process.platform, home = homedir()) {
  const support = env.KAIROS_SUPPORT
    || (platform === "darwin" ? join(home, "Library", "Application Support", IDENTITY.supportFolder)
      : platform === "win32" ? join(env.LOCALAPPDATA || join(home, "AppData", "Local"), IDENTITY.supportFolder)
        : join(env.XDG_DATA_HOME || join(home, ".local", "share"), IDENTITY.unixFolder));
  return join(support, "reports");
}

function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const partial = `${file}.${process.pid}.tmp`;
  writeFileSync(partial, text, { mode: 0o600 });
  renameSync(partial, file);
}

export function readMode(dir, env = process.env) {
  if (MODES.includes(env.KAIROS_FAILURE_REPORTS)) return env.KAIROS_FAILURE_REPORTS;
  try { const mode = readFileSync(join(dir, "mode"), "utf8").trim(); return MODES.includes(mode) ? mode : "ask"; } catch { return "ask"; }
}

export function saveMode(dir, mode) {
  if (!MODES.includes(mode)) throw new Error(`--mode must be one of ${MODES.join(", ")}`);
  writePrivate(join(dir, "mode"), `${mode}\n`);
}

// --- GitHub ------------------------------------------------------------------

function isExecutable(file) {
  try { if (!statSync(file).isFile()) return false; accessSync(file, constants.X_OK); return true; } catch { return false; }
}

export function findGh(env = process.env, platform = process.platform) {
  if (env.KAIROS_GH) return isAbsolute(env.KAIROS_GH) && isExecutable(env.KAIROS_GH) ? env.KAIROS_GH : null;
  const name = platform === "win32" ? "gh.exe" : "gh";
  const usual = platform === "win32" ? [join(env.ProgramFiles || "C:\\Program Files", "GitHub CLI")] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/home/linuxbrew/.linuxbrew/bin"];
  for (const dir of [...(env.PATH ?? env.Path ?? "").split(delimiter), ...usual]) if (isAbsolute(dir) && isExecutable(join(dir, name))) return join(dir, name);
  return null;
}

export function githubFor(gh, repository, env = process.env) {
  const run = (args, input) => spawnSync(gh, args, {
    input: input ?? "", encoding: "utf8", timeout: GH_TIMEOUT_MS, windowsHide: true,
    env: { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat", NO_COLOR: "1" },
  });
  return {
    /** A live check: an expired sign-in answers 401 here, though gh still holds its token. */
    signedIn: () => run(["api", "user", "--hostname", "github.com", "--silent"]).status === 0,
    find(id) {
      const found = run(["issue", "list", "--repo", repository, "--state", "open", "--search", `"kairos-failure: ${id}" in:body`, "--limit", "1", "--json", "url"]);
      try { return found.status === 0 ? JSON.parse(found.stdout)[0]?.url ?? null : null; } catch { return null; }
    },
    create({ title, body }) {
      const made = run(["issue", "create", "--repo", repository, "--title", title, "--body-file", "-"], body);
      const url = /https:\/\/github\.com\/\S+\/issues\/\d+/.exec(made.stdout ?? "")?.[0];
      return made.status === 0 && url ? { url } : { error: firstLine(redact(made.stderr || made.error?.message || "gh answered no issue URL")) };
    },
  };
}

function askOnTerminal(question) {
  return new Promise((done) => {
    const lines = createInterface({ input: process.stdin, output: process.stderr });
    let answer = "";
    lines.question(question, (text) => { answer = text.trim().toLowerCase(); lines.close(); });
    lines.on("close", () => done(answer));
  });
}

// --- The whole flow ----------------------------------------------------------

/**
 * Outcomes: "created" and "exists" carry the issue's `url`. "declined", "saved" (no consent could
 * be asked for, or reports are off), "not-signed-in", "no-gh" and "failed" leave only `file`.
 */
export async function reportFailure(options) {
  try { return await flow(options); } catch (error) { return { outcome: "failed", url: null, file: null, error: firstLine(redact(error?.message ?? error)) }; }
}

async function flow({ stage, exitCode, log, logText, yes = false, dryRun = false, env = process.env, out = process.stderr, github, interactive = process.stdin.isTTY === true && process.stderr.isTTY === true, ask = askOnTerminal, details, who = identity(), filing = FILING }) {
  if (!STAGE.test(stage ?? "")) throw new Error(`Unknown stage ${JSON.stringify(stage)}`);
  const say = (text) => out.write(`${text}\n`);
  let text = logText ?? "";
  if (log) { try { text = readFileSync(log, "utf8"); } catch (error) { text = `The log could not be read: ${error.code ?? "error"}`; } }
  const report = buildReport({ stage, exitCode, log: text, details: details ?? collectDetails(stage, env), who });
  const dir = reportsDir(env);
  const file = join(dir, `${report.id}.md`);
  const result = (outcome, extra = {}) => ({ outcome, url: null, file, id: report.id, ...extra });
  if (dryRun) { say(`Title: ${report.title}\n\n${report.body}`); return result("dry-run", { file: null, title: report.title, body: report.body }); }
  writePrivate(file, `# ${report.title}\n\n${report.body}`);
  const saved = `The report is saved at ${file}`;
  // SECURITY: this comes before anything that reads a saved choice, a flag or GitHub's own program (KWB-03).
  if (!filing) { say(`${saved}. This fork sends no reports. Please do not report it to the original Kairos either: it is not their program. Read the file before you pass it on.`); return result("saved"); }
  const repository = targetRepository(env);
  const mode = readMode(dir, env);
  const filed = join(dir, `${report.id}.url`);
  try { const url = readFileSync(filed, "utf8").trim(); say(`Already reported: ${url}`); return result("exists", { url }); } catch { /* not filed from here */ }
  if (mode === "off" && !yes) { say(`${saved}. Failure reports are off, so nothing was sent.`); return result("saved"); }
  let client = github;
  if (!client) {
    const gh = findGh(env);
    if (gh === null) { say(`${saved}. To file it as an issue, install the GitHub CLI (https://cli.github.com), run gh auth login, then try again.`); return result("no-gh"); }
    client = githubFor(gh, repository, env);
  }
  if (!client.signedIn()) { say(`${saved}. To file it as an issue, sign in with gh auth login, then try again.`); return result("not-signed-in"); }
  if (!yes && mode !== "auto") {
    if (!interactive) { say(`${saved}. Nothing was sent. To send reports without being asked: node ${fileURLToPath(import.meta.url)} --mode auto`); return result("saved"); }
    say(`\nKairos can file this as a public issue on github.com/${repository}, from your GitHub account:\n\n${report.title}\n\n${report.body}`);
    const answer = await ask("File this issue? [y]es, [n]o, [a]lways, ne[v]er: ");
    if (answer === "a" || answer === "always") saveMode(dir, "auto");
    else if (answer === "v" || answer === "never") saveMode(dir, "off");
    if (!["y", "yes", "a", "always"].includes(answer)) { say(`Nothing was sent. ${saved}`); return result("declined"); }
  }
  const known = client.find(report.id);
  if (known) { writePrivate(filed, `${known}\n`); say(`This failure is already reported: ${known}`); return result("exists", { url: known }); }
  const made = client.create(report);
  if (!made.url) { say(`GitHub did not accept the issue: ${made.error}. ${saved}`); return result("failed", { error: made.error }); }
  writePrivate(filed, `${made.url}\n`);
  say(`Filed ${made.url}`);
  return result("created", { url: made.url });
}

export function parseArgs(argv) {
  const options = { yes: false, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help") options.help = true;
    else if (flag === "--yes") options.yes = true;
    else if (flag === "--dry-run") options.dryRun = true;
    else if (["--stage", "--exit-code", "--log", "--mode"].includes(flag) && argv[i + 1] !== undefined) {
      const value = argv[++i];
      if (flag === "--stage") options.stage = value;
      else if (flag === "--log") options.log = resolve(value);
      else if (flag === "--mode") options.mode = value;
      else if (/^-?\d{1,10}$/.test(value)) options.exitCode = Number(value);
      else throw new Error("--exit-code needs a number");
    } else throw new Error(`Unknown or incomplete option ${flag}`);
  }
  if (options.mode !== undefined && !MODES.includes(options.mode)) throw new Error(`--mode must be one of ${MODES.join(", ")}`);
  if (!options.help && options.mode === undefined && !STAGE.test(options.stage ?? "")) throw new Error("--stage must be install-<step> or sign-in-<provider>");
  return options;
}

/** True when run as a program, also through a symlinked folder such as macOS's /tmp. */
function isMain() {
  try { return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}

if (isMain()) {
  let options;
  try { options = parseArgs(process.argv.slice(2)); } catch (error) { process.stderr.write(`report-failure: ${error.message}\n${USAGE}`); process.exit(2); }
  if (options.help) process.stdout.write(USAGE);
  else if (options.mode !== undefined) {
    try { saveMode(reportsDir(), options.mode); process.stdout.write(`Failure reports: ${options.mode}\n`); } catch (error) { process.stderr.write(`report-failure: ${error.message}\n`); process.exitCode = 1; }
  } else {
    const result = await reportFailure(options);
    if (result.outcome === "failed" && result.file === null) process.stderr.write(`report-failure: ${result.error}\n`);
  }
}
