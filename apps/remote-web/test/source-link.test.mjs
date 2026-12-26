// The link to the source of a build, and the small print of the phone's web page (KWB-05): the exact commit
// when the version names one, an honest sentence when it does not, and nothing else ever in the address.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PRODUCT, REPOSITORY } from "@kairos/domain/fork-identity";
import { PAGE_VERSION, sourceLink } from "../dist-node/source-link.js";
import { PairScreen } from "../dist-node/ui/PairScreen.js";
import { SettingsScreen } from "../dist-node/ui/Screens.js";
import { SourceNote } from "../dist-node/ui/SourceNote.js";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

test("a version with its commit links to exactly that source", () => {
  for (const [version, commit] of [
    [`0.1.0-dev.7+${COMMIT.slice(0, 12)}`, COMMIT.slice(0, 12)],
    [`0.2.0+${COMMIT}`, COMMIT],
    [`0.2.0-rc.1.dev.5+${COMMIT.slice(0, 12)}`, COMMIT.slice(0, 12)],
    [`0.0.0+${COMMIT.slice(0, 12)}`, COMMIT.slice(0, 12)],
  ]) {
    const link = sourceLink(version);
    assert.equal(link.kind, "exact", version);
    assert.equal(link.url, `${REPOSITORY}/tree/${commit}`);
  }
});

test("a changed source and a version without a commit link to the repository and say so", () => {
  const changed = sourceLink(`0.1.0-dev.7+${COMMIT.slice(0, 12)}.dirty`);
  assert.deepEqual([changed.kind, changed.url], ["changed", REPOSITORY]);
  assert.match(changed.note, /changes that are not published.*exact source is unknown/);
  assert.equal(sourceLink(`0.1.0-dev.7+${COMMIT.slice(0, 12)}.dirty.0123abcd`).kind, "changed", "with the hash of one build");
  for (const version of ["0.1.0-dev.7", "0.2.0", "0.0.0, development build", "", null, undefined, 7, {}]) {
    const link = sourceLink(version);
    assert.deepEqual([link.kind, link.url], ["unknown", REPOSITORY], String(version));
    assert.match(link.note, /does not say.*exact source is unknown/);
  }
});

test("nothing but a commit ever gets into the address", () => {
  const short = COMMIT.slice(0, 12);
  for (const version of [
    "0.1.0+0123456789a", "0.1.0+0123456789abc", `0.1.0+${COMMIT}0`, "0.1.0+0123456789AB", // wrong length, upper case
    "0.1.0+../../../evil", `0.1.0+${short}/../../../other/repository`, `0.1.0+${short}?tab=x`, `0.1.0+${short}#x`, `0.1.0+${short}@evil.example`,
    `0.1.0+${short}\n`, `\n0.1.0+${short}`, `0.1.0+${short}\n.dirty`, `0.1.0+${short}.dirty.dirty`, `0.1.0+${short}.dirty.0123abc`, `0.1.0+${short}.0123abcd`, `0.1.0+${short} `, `v0.1.0+${short}`,
    "javascript:alert(1)", `javascript:0.1.0+${short}`, `0.1.0+"><script>alert(1)</script>`, `0.1.0-${"a.".repeat(100_000)}+${short}`,
  ]) {
    const link = sourceLink(version);
    assert.notEqual(link.kind, "exact", JSON.stringify(version).slice(0, 80));
    assert.equal(link.url, REPOSITORY);
  }
  assert.match(REPOSITORY, /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9-]+$/);
});

test("the small print says what this is, its licence, and where the source is", () => {
  const html = renderToStaticMarkup(createElement(SourceNote, { version: `0.1.0-dev.7+${COMMIT.slice(0, 12)}` }));
  assert.ok(html.includes(`${PRODUCT} 0.1.0-dev.7+${COMMIT.slice(0, 12)}: an unofficial, modified fork of Kairos. Not affiliated with haelyra. Licence: AGPL-3.0-only, with no warranty.`), html);
  assert.ok(html.includes(`<a href="${REPOSITORY}/tree/${COMMIT.slice(0, 12)}" target="_blank" rel="noopener noreferrer">Source code</a></p>`), html);
  const unknown = renderToStaticMarkup(createElement(SourceNote, { version: null }));
  assert.ok(unknown.includes(`${PRODUCT}: an unofficial`) && unknown.includes(`<a href="${REPOSITORY}" `) && unknown.includes("exact source is unknown"), unknown);
  const hostile = renderToStaticMarkup(createElement(SourceNote, { version: `"><img src=x onerror=alert(1)>` }));
  assert.ok(!hostile.includes("<img") && hostile.includes(`<a href="${REPOSITORY}" `), hostile);
});

test("the pair screen, This device and the task list show it", () => {
  assert.equal(PAGE_VERSION, null, "node has no build variables");
  const pair = renderToStaticMarkup(createElement(PairScreen, { initialCode: null, defaultLabel: "iPhone", alreadyPaired: false, pair: async () => ({}), onPaired() {} }));
  const device = renderToStaticMarkup(createElement(SettingsScreen, { whoami: null, label: "iPhone", pairedAt: "2026-12-01T00:00:00.000Z", origin: "https://pc.example.ts.net:8443", onBack() {}, onForget: async () => {} }));
  for (const html of [pair, device]) assert.ok(html.includes("source-note") && html.includes(`href="${REPOSITORY}"`), html);
  // The task list needs a running gateway to render; the text of the screen has to do here.
  const app = readFileSync(new URL("../src/ui/App.tsx", import.meta.url), "utf8");
  assert.match(app, /className="screen home-screen">[\s\S]*<HomeView[\s\S]*?\/>\s*<SourceNote \/>\s*<\/main>/);
});
