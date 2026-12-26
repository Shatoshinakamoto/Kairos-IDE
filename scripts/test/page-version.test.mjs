// The version that the phone page and the web page are built with (KWB-05).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pageVersion, sourceState } from "../page-version.mjs";

/** A small checkout with one commit, which goes away after the test. */
function checkout(t) {
  const repo = mkdtempSync(join(tmpdir(), "kairos-page-version-"));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
  // No user or system Git settings: they could sign the commit or change the file's line ends.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const put = (path, text) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  git("init", ".");
  put("apps/a.ts", "one\n");
  put(".gitignore", "dist/\n");
  git("add", ".");
  git("commit", "-m", "c");
  return { repo, put, commit: git("rev-parse", "HEAD") };
}

test("the checkout's version and commit, marked when the source differs from it", (t) => {
  const { repo, put, commit } = checkout(t);
  const version = () => pageVersion({ repo, env: {} });
  const clean = `0.1.0-dev.1+${commit.slice(0, 12)}`;
  assert.equal(version(), clean);
  put("notes.txt", "a note beside the source\n");
  put("apps/dist/page.js", "a built file, which Git ignores\n");
  mkdirSync(join(repo, "packages/empty"), { recursive: true });
  assert.equal(version(), clean, "files that no build reads do not count");
  put("packages/new/index.ts", "a new source file that nobody has committed\n");
  assert.equal(version(), `${clean}.dirty`, "the commit alone does not have this file, so it is not the exact source");
  assert.deepEqual(sourceState(repo), { commit, changed: true });
  rmSync(join(repo, "packages"), { recursive: true });
  assert.equal(version(), clean);
  put("apps/a.ts", "two, and longer\n");
  assert.equal(version(), `${clean}.dirty`);
});

test("a source without its own Git history gets no commit, also inside another repository", (t) => {
  const { repo, put } = checkout(t);
  put("downloads/kairos/package.json", "{}");
  assert.equal(sourceState(join(repo, "downloads/kairos")), null, "the commit of the repository around it says nothing about it");
  assert.equal(pageVersion({ repo: join(repo, "downloads/kairos"), env: {} }), "");
});

test("a packaging script's version is used, and anything else in its place stops the build", (t) => {
  const none = mkdtempSync(join(tmpdir(), "kairos-page-version-"));
  t.after(() => rmSync(none, { recursive: true, force: true }));
  const given = (value) => pageVersion({ repo: none, env: { VITE_KAIROS_APP_VERSION: value } });
  assert.equal(given(" 0.1.0-dev.7+0123456789ab "), "0.1.0-dev.7+0123456789ab");
  assert.equal(given("0.1.0-dev.7+0123456789ab.dirty"), "0.1.0-dev.7+0123456789ab.dirty");
  for (const wrong of ["1.0", "v1.0.0", `1.0.0"+alert(1)+"`, "1.0.0+a\nb", "</script>"]) assert.throws(() => given(wrong), /not a version/, wrong);
  // No Git history and no variable: not known, and no guess.
  if (process.env.GIT_DIR === undefined) assert.equal(pageVersion({ repo: join(none, "missing"), env: {} }), "");
});

test("a given version cannot name another commit, or hide that the source was changed", (t) => {
  const { repo, put, commit } = checkout(t);
  const given = (value) => pageVersion({ repo, env: { VITE_KAIROS_APP_VERSION: value } });
  const short = `1.2.3+${commit.slice(0, 12)}`, full = `1.2.3+${commit}`;
  for (const value of [short, full, `${short}.dirty`, "1.2.3"]) assert.equal(given(value), value);
  // Left over in a terminal from a build of another commit.
  for (const other of ["0".repeat(12), "f".repeat(40)]) assert.throws(() => given(`1.2.3+${other}`), /another commit/);
  put("apps/a.ts", "two, and longer\n");
  assert.equal(given(short), `${short}.dirty`);
  for (const said of [`${short}.dirty`, `${short}.dirty.0123abcd`]) assert.equal(given(said), said);
});

test("both pages are built with it, quoted", () => {
  for (const file of ["../../apps/remote-web/vite.config.ts", "../../apps/desktop/vite.mobile.config.ts"]) {
    assert.ok(readFileSync(new URL(file, import.meta.url), "utf8").includes(`define: { "import.meta.env.VITE_KAIROS_APP_VERSION": JSON.stringify(pageVersion()) }`), file);
  }
});
