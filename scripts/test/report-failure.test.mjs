// KAI-240: the failure reporter never sends without consent, never leaks, and never files twice.
// KWB-03: in this fork it sends nothing at all, and no setting can point it at the original author. The
// tests of the consent rules pass `filing: true`, which no command line option or variable can do.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeWindowsProgram } from "./fake-program.mjs";
import { buildReport, errorLine, FILING, findGh, parseArgs, readMode, redact, reportFailure, reportsDir, REPOSITORY, saveMode, tail, targetRepository } from "../report-failure.mjs";

const SCRIPT = fileURLToPath(new URL("../report-failure.mjs", import.meta.url));
const WHO = { home: "/Users/synthia", user: "synthia", host: "synthias-mac.local" };
const DETAILS = { platform: "linux", arch: "x64", system: "Ubuntu 24.04.3 LTS", versions: { Kairos: "0123456789ab", Node: "v24.24.0" } };
const ISSUE = `https://github.com/${REPOSITORY}/issues/7`;

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A GitHub that records what it is asked. */
function fakeGitHub({ signedIn = true, existing = null, made = { url: ISSUE } } = {}) {
  const calls = [];
  return { calls, signedIn: () => { calls.push("signedIn"); return signedIn; }, find: (id) => { calls.push(`find ${id}`); return existing; }, create: (report) => { calls.push("create"); calls.report = report; return made; } };
}

/** GitHub's program: writes each call to `calls` and the text of a new issue to `body`. A shell script, and on Windows its twin. */
function fakeGh(t, dir) {
  if (process.platform === "win32") return fakeWindowsProgram(t, dir, "gh", `const { appendFileSync, readFileSync, writeFileSync } = await import("node:fs");
  appendFileSync(${JSON.stringify(join(dir, "calls"))}, args.join(" ") + "\\n");
  const what = args.slice(0, 2).join(" ");
  if (what === "issue list") console.log("[]");
  if (what === "issue create") { writeFileSync(${JSON.stringify(join(dir, "body"))}, readFileSync(0)); console.log(${JSON.stringify(ISSUE)}); }
  process.exit(0);`);
  const gh = join(dir, "gh");
  writeFileSync(gh, `#!/bin/sh\necho "$@" >> "${dir}/calls"\ncase "$1 $2" in\n'api user') exit 0 ;;\n'issue list') echo '[]' ;;\n'issue create') cat > "${dir}/body"; echo "${ISSUE}" ;;\nesac\n`);
  chmodSync(gh, 0o755);
  return gh;
}

const quiet = () => { const lines = []; return { write: (text) => lines.push(text), text: () => lines.join("") }; };
const base = (support, extra = {}) => ({ stage: "install-build", exitCode: 1, logText: "step one\nerror: synthetic failure", env: { KAIROS_SUPPORT: support }, details: DETAILS, who: WHO, interactive: false, out: quiet(), filing: true, ...extra });

test("secrets and personal details are removed from a report", () => {
  const secrets = {
    "gho_abcdefghijklmnopqrstuvwxyz0123456789": "a GitHub token",
    "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz": "a fine-grained token",
    "sk-ant-api03-abcdefghijklmnop": "an API key",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl": "a JWT",
    "hunter2hunter2": "a password value",
    "s3cr3t": "a URL password",
    "someone.private@example.co.uk": "an email",
    "192.168.4.27": "an address",
    "fd7a:115c:a1e0:ab12:4843:cd96:6258:b240": "an IPv6 address",
    "AB12-CD34": "a device code",
    "synthia": "the account name",
    "synthias-mac": "the computer name",
    "otherperson": "another account's folder",
    "winuser": "a Windows account's folder",
    "0123456789abcdef0123456789abcdef01234567": "a long hex value",
    "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRg": "a long mixed value",
    "oauth-state-value": "a sign-in URL's query",
  };
  const log = `\u001b[31mred\u001b[0m token gho_abcdefghijklmnopqrstuvwxyz0123456789 github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz
key sk-ant-api03-abcdefghijklmnop and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl
NPM_TOKEN=hunter2hunter2 "password": "hunter2hunter2" Authorization: Bearer hunter2hunter2
git clone https://synthia:s3cr3t@example.com/repo.git as someone.private@example.co.uk from 192.168.4.27 fd7a:115c:a1e0:ab12:4843:cd96:6258:b240
enter AB12-CD34 at https://example.com/device?state=oauth-state-value
at /Users/synthia/src/kairos and /home/otherperson/x and C:\\Users\\winuser\\kairos and "C:\\\\Users\\\\winuser\\\\kairos" on synthias-mac.local
0123456789abcdef0123456789abcdef01234567 Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRg
-----BEGIN OPENSSH PRIVATE KEY-----
hunter2hunter2
-----END OPENSSH PRIVATE KEY-----`;
  const { title, body } = buildReport({ stage: "install-build", exitCode: 1, log, details: DETAILS, who: WHO });
  for (const [secret, what] of Object.entries(secrets)) assert.ok(!`${title}\n${body}`.includes(secret), `${what} stays out: ${secret}\n${body}`);
  // What makes a report useful survives.
  for (const kept of ["~/src/kairos", "https://example.com/repo.git", "Ubuntu 24.04.3 LTS", "red"]) assert.ok(body.includes(kept), `${kept}\n${body}`);
});

test("ordinary build output is left readable", () => {
  const line = "error[E0432]: unresolved import `std::os::unix::net` at services/kairos-pty/rust/src/host.rs:23:14 for aarch64-unknown-linux-gnu-with-a-long-name-2";
  assert.equal(redact(line, WHO), line);
  assert.equal(redact("Package webkit2gtk-4.1 was not found in the pkg-config search path", WHO), "Package webkit2gtk-4.1 was not found in the pkg-config search path");
  // A common or short account name would shred the text and identifies nobody.
  assert.equal(redact("running as root, hi there", { home: "/root", user: "root", host: "hi" }), "running as root, hi there");
});

test("a long log keeps its end, and cannot close its own code block", () => {
  const log = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
  assert.equal(tail(log).split("\n").length, 60);
  assert.ok(tail(log).endsWith("line 499"));
  assert.ok(tail("x".repeat(20_000)).length <= 6_001);
  const { body } = buildReport({ stage: "install-build", log: "```\n## not a heading\n````", details: DETAILS, who: WHO });
  assert.equal(body.split("\n").filter((line) => line === "`````").length, 2, body);
});

test("the same failure on two computers has one fingerprint; another failure has its own", () => {
  const report = (log, stage = "install-build") => buildReport({ stage, exitCode: 1, log, details: DETAILS, who: WHO }).id;
  assert.equal(report("error: cannot read /home/a/src/kairos/x.ts line 12"), report("other noise\nerror: cannot read ~/code/Kairos/x.ts line 99"));
  assert.notEqual(report("error: one"), report("error: two"));
  assert.notEqual(report("error: one"), report("error: one", "install-services"));
  assert.equal(errorLine("error: real cause\nnpm notice done"), "error: real cause");
});

test("without consent nothing is sent and the report is saved privately", async (t) => {
  const support = scratch(t);
  const github = fakeGitHub();
  const result = await reportFailure(base(support, { github }));
  assert.equal(result.outcome, "saved");
  assert.ok(!github.calls.includes("create"));
  assert.match(readFileSync(result.file, "utf8"), /synthetic failure/);
  if (process.platform !== "win32") assert.equal(statSync(result.file).mode & 0o777, 0o600);
});

test("the prompt shows the whole text first, and only yes or always files it", async (t) => {
  for (const [answer, outcome, mode] of [["", "declined", "ask"], ["n", "declined", "ask"], ["v", "declined", "off"], ["y", "created", "ask"], ["a", "created", "auto"]]) {
    const support = scratch(t);
    const github = fakeGitHub();
    const out = quiet();
    let shown = "";
    const result = await reportFailure(base(support, { github, out, interactive: true, ask: async () => { shown = out.text(); return answer; } }));
    assert.equal(result.outcome, outcome, answer);
    assert.equal(github.calls.includes("create"), outcome === "created", answer);
    assert.ok(shown.includes(`public issue on github.com/${REPOSITORY}, from your GitHub account`));
    assert.ok(shown.includes("synthetic failure"), "the text is on screen before the question");
    assert.equal(readMode(reportsDir({ KAIROS_SUPPORT: support }), {}), mode, answer);
  }
});

test("a saved auto choice files without asking, once", async (t) => {
  const support = scratch(t);
  saveMode(reportsDir({ KAIROS_SUPPORT: support }), "auto");
  const ask = async () => assert.fail("never asks");
  const first = fakeGitHub();
  assert.deepEqual(await reportFailure(base(support, { github: first, interactive: true, ask })).then((r) => [r.outcome, r.url]), ["created", ISSUE]);
  assert.match(first.calls.report.title, /^Install step build failed on Ubuntu 24\.04\.3 LTS x64 \(exit 1\)$/);
  // Again on this computer: answered from its own record, since GitHub's search lags.
  const second = fakeGitHub();
  assert.deepEqual(await reportFailure(base(support, { github: second })).then((r) => [r.outcome, r.url]), ["exists", ISSUE]);
  assert.deepEqual(second.calls, []);
  // Another computer finds the open issue by its fingerprint.
  const other = scratch(t);
  const third = fakeGitHub({ existing: ISSUE });
  assert.equal((await reportFailure(base(other, { github: third, yes: true }))).outcome, "exists");
  assert.ok(!third.calls.includes("create"));
});

test("off, a missing sign-in, and a refusal all keep the report and send nothing more", async (t) => {
  const off = scratch(t);
  saveMode(reportsDir({ KAIROS_SUPPORT: off }), "off");
  const unused = fakeGitHub();
  assert.equal((await reportFailure(base(off, { github: unused }))).outcome, "saved");
  assert.deepEqual(unused.calls, [], "off never even contacts GitHub");
  const out = fakeGitHub({ signedIn: false });
  assert.equal((await reportFailure(base(scratch(t), { github: out, yes: true }))).outcome, "not-signed-in");
  assert.deepEqual(out.calls, ["signedIn"]);
  const refused = await reportFailure(base(scratch(t), { github: fakeGitHub({ made: { error: "HTTP 410: Issues are disabled" } }), yes: true }));
  assert.equal(refused.outcome, "failed");
  assert.ok(existsSync(refused.file));
});

test("KWB-03: this fork files nothing, whatever is saved, asked for or set", async (t) => {
  assert.equal(FILING, false);
  const support = scratch(t);
  const gh = fakeGh(t, support);
  saveMode(reportsDir({ KAIROS_SUPPORT: support }), "auto");
  const env = { ...process.env, KAIROS_SUPPORT: support, KAIROS_GH: gh, PATH: `${support}${delimiter}${process.env.PATH}`, KAIROS_FAILURE_REPORTS: "auto", KAIROS_REPORT_REPOSITORY: "haelyra/Kairos-IDE" };
  const run = spawnSync(process.execPath, [SCRIPT, "--stage", "install-build", "--exit-code", "1", "--yes"], { env, encoding: "utf8", input: "yes\n" });
  assert.equal(run.status, 0);
  assert.match(run.stderr, /The report is saved at .*This fork sends no reports/s);
  assert.ok(!existsSync(join(support, "calls")), "GitHub's program is not even started");
  const github = fakeGitHub();
  const direct = await reportFailure(base(support, { github, yes: true, filing: undefined }));
  assert.deepEqual([direct.outcome, github.calls], ["saved", []]);
});

test("KWB-03: no setting points reports at the original author", async (t) => {
  assert.equal(targetRepository({}), REPOSITORY);
  assert.equal(targetRepository({ KAIROS_REPORT_REPOSITORY: "someone/else" }), "someone/else");
  assert.doesNotMatch(REPOSITORY, /haelyra/i);
  for (const wanted of ["haelyra/Kairos-IDE", "Haelyra/anything", "HAELYRA/kairos-ide"]) assert.throws(() => targetRepository({ KAIROS_REPORT_REPOSITORY: wanted }), /original author/, wanted);
  for (const wanted of ["https://github.com/haelyra/Kairos-IDE", "x/haelyra/Kairos-IDE", "--repo", "a/b c", "a/b\nhaelyra/x"]) assert.throws(() => targetRepository({ KAIROS_REPORT_REPOSITORY: wanted }), /owner\/name/, wanted);
  const github = fakeGitHub();
  const refused = await reportFailure(base(scratch(t), { github, yes: true, env: { KAIROS_SUPPORT: scratch(t), KAIROS_REPORT_REPOSITORY: "haelyra/Kairos-IDE" } }));
  assert.deepEqual([refused.outcome, github.calls], ["failed", []], "even a build with filing on refuses");
});

test("it never throws, whatever it is given", async (t) => {
  const support = scratch(t);
  assert.equal((await reportFailure({ stage: "rm -rf" })).outcome, "failed");
  assert.equal((await reportFailure(base(support, { log: join(support, "missing.log"), github: fakeGitHub() }))).outcome, "saved");
  writeFileSync(join(support, "file"), "");
  assert.equal((await reportFailure(base(join(support, "file"), { github: fakeGitHub() }))).outcome, "failed", "an unwritable support folder");
});

test("the command line takes only known stages and modes", () => {
  assert.deepEqual(parseArgs(["--stage", "sign-in-codex", "--exit-code", "3"]), { yes: false, dryRun: false, stage: "sign-in-codex", exitCode: 3 });
  for (const bad of [[], ["--stage", "other"], ["--stage", "install-"], ["--stage", "install-a b"], ["--mode", "loud"], ["--stage"], ["--nope"], ["--stage", "install-x", "--exit-code", "x"]]) assert.throws(() => parseArgs(bad), undefined, bad.join(" "));
});

test("end to end with a stand-in gh: no shell, no token in arguments, the body on stdin", async (t) => {
  const support = scratch(t);
  const gh = fakeGh(t, support);
  const log = join(support, "build.log");
  writeFileSync(log, "error: $(touch pwned) `id` \"quoted\"\n");
  const env = { ...process.env, KAIROS_SUPPORT: support, KAIROS_GH: gh, KAIROS_FAILURE_REPORTS: "" };
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, "--stage", "sign-in-codex", "--exit-code", "1", "--log", log, ...args], { env, encoding: "utf8", input: "" });
  const dry = run("--dry-run");
  assert.equal(dry.status, 0);
  assert.match(dry.stderr, /Sign-in to codex failed/);
  assert.ok(!existsSync(join(support, "calls")), "a dry run contacts nothing");
  const asked = run();
  assert.deepEqual([asked.status, existsSync(join(support, "body"))], [0, false], asked.stderr);
  const sent = quiet();
  const result = await reportFailure({ stage: "sign-in-codex", exitCode: 1, log, yes: true, env, out: sent, interactive: false, filing: true });
  assert.equal(result.outcome, "created", sent.text());
  assert.ok(sent.text().includes(`Filed ${ISSUE}`));
  assert.match(readFileSync(join(support, "body"), "utf8"), /error: \$\(touch pwned\) `id` "quoted"/);
  assert.match(readFileSync(join(support, "calls"), "utf8"), new RegExp(`issue create --repo ${REPOSITORY} --title Sign-in to codex failed on .* --body-file -`));
  assert.match(execFileSync(process.execPath, [SCRIPT, "--mode", "off"], { env, encoding: "utf8" }), /Failure reports: off/);
  assert.equal(findGh({ KAIROS_GH: "gh" }), null, "only an absolute path");
});
