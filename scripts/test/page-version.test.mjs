// The version that the phone page and the web page are built with (KWB-05).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pageVersion } from "../page-version.mjs";

test("the checkout's version and commit, marked when a tracked file differs", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "kairos-page-version-"));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 5 }));
  // No user or system Git settings: they could sign the commit or change the file's line ends.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", ".");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-m", "c");
  const clean = `0.1.0-dev.1+${git("rev-parse", "HEAD").slice(0, 12)}`;
  assert.equal(pageVersion({ repo, env: {} }), clean);
  writeFileSync(join(repo, "new.txt"), "not tracked\n");
  assert.equal(pageVersion({ repo, env: {} }), clean, "a new file is not part of the commit's source; the services' manifest has the same rule");
  writeFileSync(join(repo, "a.txt"), "two, and longer\n");
  assert.equal(pageVersion({ repo, env: {} }), `${clean}.dirty`);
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

test("both pages are built with it, quoted", () => {
  for (const file of ["../../apps/remote-web/vite.config.ts", "../../apps/desktop/vite.mobile.config.ts"]) {
    assert.ok(readFileSync(new URL(file, import.meta.url), "utf8").includes(`define: { "import.meta.env.VITE_KAIROS_APP_VERSION": JSON.stringify(pageVersion()) }`), file);
  }
});
