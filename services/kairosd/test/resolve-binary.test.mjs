// KAI-099: kairosd finds the installed provider CLI when a launch names no binary.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LINUX_CLI_INSTALL } from "@kairos/domain/cli-install";
import { THIS_HOST } from "@kairos/domain/host";
import { providerPath } from "../dist/launch/copilot.js";
import { opencodePath } from "../dist/launch/opencode.js";
import { candidateDirs, installHint, providerBinary, resolveBinary, resolveGenericArgv } from "../dist/launch/resolve-binary.js";
import { IS_WINDOWS, removeFolder } from "../../../conformance/lib/system.mjs";

const tool = (dir, name) => { mkdirSync(dir, { recursive: true }); const p = join(dir, name); writeFileSync(p, "#!/bin/sh\n"); chmodSync(p, 0o755); return p; };
/** A program of this system by its bare name: Windows knows one by its ending, the others by the executable bit. */
const program = (dir, name) => tool(dir, IS_WINDOWS ? `${name}.exe` : name);
const noShell = () => null;
const HERE = `this ${THIS_HOST}`;

test("resolveBinary: ~/.local/bin, then ~/.kimi-code/bin for kimi, then PATH; never a non-executable", () => {
  const home = mkdtempSync(join(tmpdir(), "kres-"));
  try {
    const env = { HOME: home, PATH: join(home, "p") };
    assert.equal(resolveBinary("claude", env, noShell, []), null);
    const onPath = program(join(home, "p"), "claude");
    assert.equal(resolveBinary("claude", env, noShell, []), onPath);
    const local = program(join(home, ".local", "bin"), "claude");
    assert.equal(resolveBinary("claude", env, noShell, []), local, ".local/bin comes first");
    const kimi = program(join(home, ".kimi-code", "bin"), "kimi");
    assert.equal(resolveBinary("kimi", env, noShell, []), kimi);
    writeFileSync(join(home, "p", "codex"), "x");
    assert.equal(resolveBinary("codex", env, noShell, []), null, "a file without the executable bit, or on Windows without a program's ending, is skipped");
    const viaShell = program(join(home, "elsewhere"), "codex");
    assert.equal(resolveBinary("codex", env, () => viaShell, []), viaShell, "the login shell's command table is the fallback");
    assert.equal(resolveBinary("codex", env, () => "alias codex='codex --yolo'", []), null, "an alias never answers");
    assert.equal(resolveBinary("../x", env, noShell, []), null);
  } finally { removeFolder(home); }
});

test("providerBinary: an explicit absolute binary wins; a missing CLI refuses with an install hint", () => {
  const home = mkdtempSync(join(tmpdir(), "kres-"));
  try {
    const env = { HOME: home, PATH: "" };
    assert.equal(providerBinary("codex", "/abs/codex", env, noShell), "/abs/codex");
    assert.throws(() => providerBinary("codex", "codex", env, noShell), /absolute/);
    // /opt/homebrew/bin and /usr/local/bin are always searched, so a missing CLI needs a name no Mac has.
    assert.throws(() => providerBinary("kairos-absent-cli", undefined, env, noShell), new RegExp(`kairos-absent-cli is not installed on ${HERE}`));
    const codex = program(join(home, ".local", "bin"), "codex");
    assert.equal(providerBinary("codex", undefined, env, noShell, []), codex, "~/.local/bin wins over system folders");
    const kimi = join(home, ".local", "bin", IS_WINDOWS ? "kimi.exe" : "kimi");
    symlinkSync(codex, kimi);
    assert.equal(providerBinary("kimi", "", env, noShell), kimi, "a symlink to an executable resolves");
  } finally { removeFolder(home); }
});

test("a missing CLI's hint: Linux names the vendor's installer, Mac and Windows keep their texts (KAI-240)", () => {
  const sentence = {
    copilot: (how) => `Install GitHub Copilot CLI${how} and run copilot login once in a terminal, then launch again.`,
    codex: (how) => `Install the Codex CLI${how} and run codex login once in a terminal, then launch again.`,
    kimi: (how) => `Install Kimi Code${how} and run kimi login once in a terminal, then launch again.`,
    claude: (how) => `Install Claude Code${how} and run claude once in a terminal to sign in, then launch again.`,
    antigravity: (how) => `Install Antigravity CLI${how}, sign in to Antigravity from Kairos's walkthrough, then launch again.`,
  };
  assert.deepEqual(Object.keys(sentence).sort(), Object.keys(LINUX_CLI_INSTALL).sort());
  for (const [provider, text] of Object.entries(sentence)) {
    assert.equal(installHint(provider, "linux"), text(` (${LINUX_CLI_INSTALL[provider]})`));
    const own = provider !== "antigravity" ? { darwin: "", win32: "" } : { darwin: " (brew install --cask antigravity-cli)", win32: " for Windows" };
    for (const platform of ["darwin", "win32"]) assert.equal(installHint(provider, platform), text(own[platform]), `${provider} on ${platform}`);
  }
  for (const platform of ["darwin", "win32", "linux"]) assert.match(installHint("gemini", platform), /npm install -g @google\/gemini-cli/);
  assert.equal(installHint("kairos-absent-cli", "linux"), undefined, "a program Kairos does not know keeps the general hint");
});

test("resolveGenericArgv: a bare first word gets its absolute path; paths and the rest stay as typed", () => {
  const home = mkdtempSync(join(tmpdir(), "kres-"));
  try {
    const env = { HOME: home, PATH: "" };
    const claude = program(join(home, ".local", "bin"), "claude");
    assert.deepEqual(resolveGenericArgv(["claude", "--model", "opus", "fix it"], env, noShell), [claude, "--model", "opus", "fix it"]);
    assert.deepEqual(resolveGenericArgv(["/bin/zsh", "-l"], env, noShell), ["/bin/zsh", "-l"]);
    assert.throws(() => resolveGenericArgv(["nothere"], env, noShell, []), new RegExp(`nothere is not installed on ${HERE}`));
  } finally { removeFolder(home); }
});

test("Windows: name.exe, then npm's name.cmd, never the sh shim; Path and APPDATA in any case (KAI-240)", () => {
  const home = mkdtempSync(join(tmpdir(), "kres-win-"));
  try {
    const env = { USERPROFILE: home, Path: join(home, "p"), AppData: join(home, "roaming") };
    const find = (name) => resolveBinary(name, env, noShell, [], "win32");
    tool(join(home, "p"), "codex");
    assert.equal(find("codex"), null, "the file without an extension is for sh");
    const onPath = tool(join(home, "p"), "codex.cmd");
    assert.equal(find("codex"), onPath);
    assert.equal(find("codex.cmd"), onPath);
    const npm = tool(join(home, "roaming", "npm"), "codex.cmd");
    assert.equal(find("codex"), npm);
    const native = tool(join(home, "roaming", "npm"), "codex.exe");
    assert.equal(find("codex"), native);
    assert.equal(resolveBinary("codex", env, noShell, [], "linux"), null, "another system does not read Path");
  } finally { removeFolder(home); }
});

test("an agent's search path on Windows holds no Unix folder, which would be one on the current drive (KWB-28)", () => {
  const env = { HOME: "C:\\Users\\Ada", PATH: "C:\\Windows\\System32;D:\\Tools;relative;;C:\\Windows\\System32" };
  if (IS_WINDOWS) assert.deepEqual(candidateDirs("codex", { PATH: "\\tools;/usr/bin;D:\\Tools;\\\\server\\share\\bin" }, [], "win32"), ["D:\\Tools", "\\\\server\\share\\bin"], "nor one without its drive");
  const npm = "C:\\Users\\Ada\\AppData\\Roaming\\npm";
  assert.deepEqual(providerPath(`${npm}\\gemini.cmd`, env, "win32").split(";"), [npm, "C:\\Users\\Ada\\.local\\bin", "C:\\Windows\\System32", "D:\\Tools"]);
  assert.deepEqual(opencodePath(env, env.HOME, "win32").split(";"), ["C:\\Users\\Ada\\.local\\bin", "C:\\Users\\Ada\\.opencode\\bin", "C:\\Windows\\System32", "D:\\Tools"], "a drive letter's colon splits nothing");
  assert.equal(opencodePath({}, env.HOME, "win32"), "C:\\Users\\Ada\\.local\\bin;C:\\Users\\Ada\\.opencode\\bin");
});

test("an agent's search path on macOS and Linux stays as it was", () => {
  const env = { HOME: "/home/ada", PATH: "/usr/bin:/opt/tools:relative" };
  assert.equal(providerPath("/opt/cli/bin/gemini", env, "linux"), "/opt/cli/bin:/opt/homebrew/bin:/usr/local/bin:/home/ada/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/tools");
  assert.equal(opencodePath(env, "/home/ada", "darwin"), "/opt/homebrew/bin:/usr/local/bin:/home/ada/.local/bin:/home/ada/.opencode/bin:/usr/bin:/opt/tools:relative");
  assert.equal(opencodePath({}, "/home/ada", "linux"), "/opt/homebrew/bin:/usr/local/bin:/home/ada/.local/bin:/home/ada/.opencode/bin:/usr/bin:/bin");
});
