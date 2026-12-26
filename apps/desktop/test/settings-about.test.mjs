// Settings, General, About (KWB-05): the licence notices of AGPL-3.0 sections 0 and 5d, the link to the exact
// source, the credit, the warnings about what Kairos does not protect, and how the links are opened.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PRODUCT, REPOSITORY, UPSTREAM } from "@kairos/domain/fork-identity";
import { AboutFork, aboutTexts, aboutWarnings, openOutside } from "../dist/renderer/settings/sections/AboutFork.js";
import { GeneralTab } from "../dist/renderer/settings/sections/GeneralTab.js";
import { ListModel } from "../dist/renderer/load.js";
import { IDENTITY } from "../../../scripts/fork-identity.mjs";

const COMMIT = "0123456789ab";
const shell = { openExternal: async () => {} };
const about = (props) => renderToStaticMarkup(createElement(AboutFork, { bridge: { shell }, version: `0.1.0-dev.7+${COMMIT}`, os: "windows", ...props }));

test("the licence notices are complete on every system", () => {
  for (const os of ["windows", "macos", "linux", "other"]) {
    const text = aboutTexts(os).join("\n");
    assert.ok(text.includes("An unofficial, modified fork of Kairos. Not affiliated with haelyra."));
    assert.ok(text.includes(IDENTITY.copyright.split(".")[0]), "the copyright line of the installers");
    assert.match(text, /AGPL-3\.0-only/);
    assert.match(text, /You may use, change and pass on this program under that licence/);
    assert.match(text, /There is no warranty/);
    assert.match(text, /full text of the licence is the file LICENSE in the source code/);
    // Only the Windows installer brings a licenses folder, so only there may the page point to one.
    assert.equal(text.includes('the folder "licenses"'), os === "windows", os);
  }
  assert.match(readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8"), /GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/, "the file the page names");
});

test("the sandbox warning is always there, the one about the pipe only for a Windows computer", () => {
  for (const os of ["windows", "macos", "linux", "other"]) {
    const [sandbox, pipe, ...more] = aboutWarnings(os);
    assert.match(sandbox, /adds no sandbox\. Agents run with your rights/);
    assert.equal(more.length, 0);
    if (os === "windows") assert.match(pipe, /Other accounts on the PC.*open the pipe.*only a secret token protects it/);
    else assert.equal(pipe, undefined);
  }
  const html = about({});
  for (const text of [...aboutTexts("windows").slice(0, 2), ...aboutWarnings("windows")]) assert.ok(html.includes(text), text);
});

test("the link goes to the exact source of this version, or says that it is unknown", () => {
  const exact = about({});
  assert.ok(exact.includes(`${REPOSITORY}/tree/${COMMIT}</code>`) && exact.includes("Source code of this version"), exact);
  for (const version of [`0.1.0-dev.7+${COMMIT}.dirty`, "0.0.0, development build", `0.1.0+${COMMIT}/../../../other`]) {
    const html = about({ version });
    assert.ok(html.includes(`${REPOSITORY}</code>`) && !html.includes("/tree/"), html);
    assert.match(html, /exact source is unknown/);
    assert.ok(!html.includes("Source code of this version"));
  }
  assert.ok(exact.includes(`${UPSTREAM}</code>`) && exact.includes("The original Kairos"));
});

test("in the app the links are buttons, in a browser links without a handle on this page", () => {
  const app = about({});
  assert.ok(!app.includes("<a ") && app.split("Open in the browser</button>").length === 3, app);
  const page = about({ bridge: {} });
  assert.ok(!page.includes("<button"), page);
  for (const url of [`${REPOSITORY}/tree/${COMMIT}`, UPSTREAM]) assert.ok(page.includes(`<a href="${url}" target="_blank" rel="noopener noreferrer"`), page);
});

test("a refused link is copied, and the person is told", async () => {
  const asked = [], copied = [];
  const copy = (ok) => async (text) => { copied.push(text); return ok; };
  assert.equal(await openOutside({ openExternal: async (url) => { asked.push(url); } }, REPOSITORY, copy(true)), null);
  assert.deepEqual([asked, copied], [[REPOSITORY], []], "nothing is copied when the browser opened");
  const refuses = { openExternal: async () => { throw Object.assign(new Error("not an allowed target"), { code: "E_IPC_DENIED" }); } };
  assert.match(await openOutside(refuses, REPOSITORY, copy(true)), /did not open\. The address is copied/);
  assert.deepEqual(copied, [REPOSITORY]);
  assert.match(await openOutside(refuses, REPOSITORY, copy(false)), /did not open\. Select the address/);
  assert.match(await openOutside(refuses, REPOSITORY, async () => { throw new Error("no clipboard"); }), /Select the address/);
});

test("General shows it, on the desktop and on the phone page", () => {
  const bridge = { daemon: { status: () => new Promise(() => {}) }, ksp: { call: () => new Promise(() => {}) } };
  for (const mobile of [false, true]) {
    const ctx = { bridge, model: new ListModel(bridge), intents: {}, settings: null, malformed: false, disabled: true, change() {}, openAnalytics() {}, close() {}, mobile };
    const html = renderToStaticMarkup(createElement(GeneralTab, { ctx }));
    const card = html.slice(html.indexOf(`aria-label="About ${PRODUCT}"`));
    for (const text of ["Not affiliated with haelyra.", "AGPL-3.0-only", REPOSITORY, UPSTREAM, "adds no sandbox"]) assert.ok(card.includes(text), `${mobile} ${text}`);
  }
});
