// The fork's own name (KWB-02): every copy agrees with scripts/fork-identity.mjs, a bad name is refused
// before it is written anywhere, and nothing that runs still carries the original author's identifier.
//
// Inputs: the tracked files of this checkout. Outputs: none; it writes to no file.
// SECURITY: with the original's identifier or folder this program could open the original's data, stop its
// tasks or answer on its pipes (CWE-668), so a leftover is a failure and not a detail of style.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { IDENTITY, SERVICE_LABELS, SYSTEMD_UNITS } from "../fork-identity.mjs";
import { problems, sync, TARGETS } from "../sync-identity.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

test("every copy of the fork's name agrees with fork-identity.mjs", () => {
  assert.deepEqual(problems(), []);
  assert.deepEqual(sync(), [], "run: node scripts/sync-identity.mjs --write");
  assert.ok(TARGETS.length > 5);
});

test("a name that is unsafe, or still the original's, is refused", () => {
  const bad = {
    product: ["", "Kairos", "KAIROS", 'K" evil', "K\nX", " Kairos Fork", "Kairos & calc", "x".repeat(41)],
    binary: ["Kairos", "Kairos Fork", "a.exe", "../x", "-x"],
    identifier: ["io.github.haelyra.kairos", "io.github.haelyra.kairos-fork", "Io.Github.X", "kairos", "a..b", "a b.c", "a.b\\c"],
    supportFolder: ["Kairos", "kairos", "..", "a/b", "a\\b", "C:", "kairos-fork"],
    unixFolder: ["kairos", "KairosFork", "../x", ".kairos"],
    pipePrefix: ["kairos", "a\\b", "Kairos-Fork", ""],
    publisher: ["", "a\"b", "a$b"],
    repository: ["http://github.com/a/b", "https://github.com.evil/a/b", "https://github.com/a/b/issues", "javascript:1"],
    upstreamCommit: ["70c2dd9b", "HEAD", "--all"],
    tagPrefix: ["v", "-v", "fork v"],
  };
  for (const [name, values] of Object.entries(bad)) {
    for (const value of [...values, undefined, 1]) assert.notDeepEqual(problems({ ...IDENTITY, [name]: value }), [], `${name} = ${JSON.stringify(value)}`);
  }
  assert.notDeepEqual(problems({ ...IDENTITY, extra: "x" }), [], "a value without a rule");
});

test("the services' names come from the identifier and the folder name", () => {
  assert.deepEqual(SERVICE_LABELS, { coordinator: `${IDENTITY.identifier}.kairosd`, host: `${IDENTITY.identifier}.kairos-pty` });
  for (const unit of Object.values(SYSTEMD_UNITS)) assert.match(unit, new RegExp(`^${IDENTITY.unixFolder}-`));
});

test("no file that runs still has the original author's identifier", () => {
  // Joined here, so that this file does not find itself.
  const original = ["io.github", "haelyra"].join(".");
  const files = execFileSync("git", ["-C", ROOT, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  // The documents describe the original as well. plan.md is the original's own history.
  const skip = (path) => path.startsWith("docs/") || path.endsWith(".md") || /\.(png|ico|icns|woff2?|ttf|wasm|zip|gz)$/.test(path);
  const found = [];
  for (const path of files) {
    if (skip(path)) continue;
    let text;
    try { text = readFileSync(join(ROOT, path), "utf8"); } catch (error) { if (["ENOENT", "EISDIR"].includes(error.code)) continue; throw error; }
    if (text.includes(original)) found.push(path);
  }
  // This one test checks that the refusal above works for the exact name.
  assert.deepEqual(found.filter((path) => path !== "scripts/test/fork-identity.test.mjs"), []);
});
