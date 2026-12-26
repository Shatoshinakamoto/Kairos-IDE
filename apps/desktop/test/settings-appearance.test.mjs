// KAI-127 lane 2: Settings › Appearance. The per-device store (parse, defaults, apply, save), the
// token blocks each choice switches on, and the tab's render.
import "./all-features.mjs";
import { LOCAL_HOST } from "@kairos/domain/host";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ACCENT_KEY, ACCENT_LABELS, ACCENT_STYLES, AppearanceStore, DEFAULT_APPEARANCE_PREFS, OPAQUE_KEY, THEME_KEY,
  appearanceAttributes, applyAppearancePrefs, parseAccent, parseOpaque, parseTheme, readAppearancePrefs,
} from "../dist/renderer/theme/appearance-prefs.js";
import { APPEARANCE_KEY as WALKTHROUGH_KEY, storedAppearance } from "../dist/renderer/walkthrough/steps.js";
import { AppearanceTab } from "../dist/renderer/settings/sections/AppearanceTab.js";
import { MemoryStore } from "./workbench-fakes.mjs";
import { APPEARANCE_KEY, FONT_CHOICES, THEME_CHOICES, normalizeAppearance } from "../dist/renderer/terminal-appearance.js";
import { TerminalSettings } from "../dist/renderer/queue/TerminalSettings.js";

class FakeRoot {
  constructor() { this.attrs = new Map(); }
  setAttribute(name, value) { this.attrs.set(name, value); }
  removeAttribute(name) { this.attrs.delete(name); }
}

test("defaults: System, Vibrant, translucent; anything malformed reads as the default", () => {
  assert.deepEqual(DEFAULT_APPEARANCE_PREFS, { theme: "system", accent: "vibrant", opaque: false });
  assert.deepEqual(readAppearancePrefs(null), DEFAULT_APPEARANCE_PREFS);
  assert.deepEqual(readAppearancePrefs(new MemoryStore()), DEFAULT_APPEARANCE_PREFS);
  for (const bad of [null, undefined, "", "Dark", "auto", "{}"]) {
    assert.equal(parseTheme(bad), "system");
    assert.equal(parseAccent(bad), "vibrant");
    assert.equal(parseOpaque(bad), false);
  }
  assert.equal(parseOpaque("true"), false);
  assert.equal(parseOpaque("on"), true);
  const throwing = { getItem() { throw new Error("denied"); } };
  assert.deepEqual(readAppearancePrefs(throwing), DEFAULT_APPEARANCE_PREFS);
});

test("Focus Queue's four accent styles, in its order and with its names", () => {
  assert.deepEqual([...ACCENT_STYLES], ["muted", "pastel", "monochrome", "vibrant"]);
  assert.deepEqual(ACCENT_STYLES.map((s) => ACCENT_LABELS[s]), ["Muted", "Pastel", "No Color", "Vibrant"]);
  for (const style of ACCENT_STYLES) assert.equal(parseAccent(style), style);
});

test("the theme shares the walkthrough's key, so both pickers read one value", () => {
  assert.equal(THEME_KEY, WALKTHROUGH_KEY);
  const storage = new MemoryStore({ [WALKTHROUGH_KEY]: "light" });
  assert.equal(readAppearancePrefs(storage).theme, "light");
  const store = new AppearanceStore(storage, new FakeRoot());
  store.update({ theme: "dark" });
  assert.equal(storedAppearance(storage), "dark");
});

test("apply: defaults leave <html> bare; each choice sets its attribute", () => {
  assert.deepEqual(appearanceAttributes(DEFAULT_APPEARANCE_PREFS), { "data-theme": null, "data-accent": null, "data-opaque": null });
  const root = new FakeRoot();
  root.setAttribute("data-theme", "dark");
  root.setAttribute("data-accent", "muted");
  applyAppearancePrefs(DEFAULT_APPEARANCE_PREFS, root);
  assert.equal(root.attrs.size, 0);
  applyAppearancePrefs({ theme: "light", accent: "monochrome", opaque: true }, root);
  assert.deepEqual(Object.fromEntries(root.attrs), { "data-theme": "light", "data-accent": "monochrome", "data-opaque": "on" });
  applyAppearancePrefs(DEFAULT_APPEARANCE_PREFS, null); // No document: nothing happens, nothing throws.
});

test("the store saves, applies, and notifies once per real change", () => {
  const storage = new MemoryStore();
  const root = new FakeRoot();
  const store = new AppearanceStore(storage, root);
  let calls = 0;
  const off = store.subscribe(() => { calls += 1; });
  store.update({ accent: "pastel" });
  store.update({ accent: "pastel" });
  assert.equal(calls, 1);
  assert.equal(storage.getItem(ACCENT_KEY), "pastel");
  assert.equal(root.attrs.get("data-accent"), "pastel");
  store.update({ opaque: true, theme: "dark" });
  assert.equal(storage.getItem(OPAQUE_KEY), "on");
  assert.equal(root.attrs.get("data-theme"), "dark");
  // Back to the defaults: the keys go and the attributes go.
  store.update({ accent: "vibrant", opaque: false, theme: "system" });
  assert.equal(storage.getItem(ACCENT_KEY), null);
  assert.equal(storage.getItem(OPAQUE_KEY), null);
  assert.equal(root.attrs.size, 0);
  assert.equal(calls, 3);
  off();
  store.update({ accent: "muted" });
  assert.equal(calls, 3);
});

test("a storage error never throws; the choice still applies for this run", () => {
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); }, removeItem() { throw new Error("denied"); } };
  const root = new FakeRoot();
  const store = new AppearanceStore(broken, root);
  store.update({ theme: "light", accent: "muted" });
  assert.deepEqual(store.current, { theme: "light", accent: "muted", opaque: false });
  assert.equal(root.attrs.get("data-theme"), "light");
});

test("refresh picks up a change another window or the walkthrough wrote", () => {
  const storage = new MemoryStore();
  const root = new FakeRoot();
  const store = new AppearanceStore(storage, root);
  let calls = 0;
  store.subscribe(() => { calls += 1; });
  store.refresh();
  assert.equal(calls, 0);
  storage.setItem(THEME_KEY, "dark");
  storage.setItem(ACCENT_KEY, "monochrome");
  store.refresh();
  assert.equal(calls, 1);
  assert.deepEqual(store.current, { theme: "dark", accent: "monochrome", opaque: false });
  assert.equal(root.attrs.get("data-accent"), "monochrome");
});

const tokensCss = () => readFileSync(new URL("../src/renderer/theme/tokens.css", import.meta.url), "utf8");
/** Every rule whose selector names data-accent, as [selector, body]. */
function accentRules(css) {
  return [...css.matchAll(/([^{}]*data-accent[^{}]*)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2]]);
}

test("tokens.css has a block for every non-default accent in dark, OS light, and forced light, and an opaque chrome", () => {
  const css = tokensCss();
  const roles = ["--fq-agent-working", "--fq-agent-needs-you", "--fq-agent-review", "--fq-agent-error", "--fq-priority-critical", "--fq-priority-high",
    "--fq-priority-medium", "--fq-status-in-progress", "--fq-status-resolved", "--fq-sync-live", "--fq-sync-down", "--fq-progress-done", "--fq-progress-active"];
  const blockOf = (selector) => {
    const start = css.indexOf(`${selector} {`);
    assert.ok(start >= 0, `missing ${selector}`);
    return css.slice(start, css.indexOf("}", start));
  };
  for (const style of ["muted", "pastel"]) {
    for (const selector of [`:root[data-accent="${style}"]`, `:root[data-accent="${style}"]:not([data-theme="dark"])`, `:root[data-accent="${style}"][data-theme="light"]`]) {
      const block = blockOf(selector);
      for (const role of roles) assert.ok(block.includes(`${role}:`), `${selector} sets ${role}`);
    }
  }
  const mono = blockOf(`:root[data-accent="monochrome"]`);
  for (const role of roles) assert.ok(mono.includes(`${role}: var(--fq-text-muted)`), `No Color greys ${role}`);
  assert.match(blockOf(`:root[data-opaque="on"]`), /--fq-chrome: #[0-9a-f]{6};/);
  assert.match(blockOf(`:root[data-opaque="on"][data-theme="light"]`), /--fq-chrome: #[0-9a-f]{6};/);
  // Vibrant is the base palette: no block may name it.
  assert.ok(!css.includes(`data-accent="vibrant"`));
});

test("accent styles never touch the app-wide semantic colors (errors, diffs, destructive buttons)", () => {
  const rules = accentRules(tokensCss());
  assert.equal(rules.length, 7, "muted and pastel in three themes, plus No Color");
  for (const [selector, body] of rules) {
    for (const name of ["--fq-success", "--fq-warning", "--fq-danger", "--fq-success-soft", "--fq-warning-soft", "--fq-danger-soft", "--fq-accent"]) {
      assert.ok(!new RegExp(`${name}\\s*:`).test(body), `${selector} sets ${name}`);
    }
  }
});

test("Vibrant looks as before: the sync and progress tokens alias the semantic colors in the base palette", () => {
  const css = tokensCss();
  const base = css.slice(css.indexOf(":root {"), css.indexOf("}", css.indexOf(":root {")));
  for (const [token, semantic] of [["--fq-sync-live", "success"], ["--fq-sync-degraded", "warning"], ["--fq-sync-down", "danger"], ["--fq-progress-done", "success"], ["--fq-progress-active", "warning"]]) {
    assert.ok(base.includes(`${token}: var(--fq-${semantic});`), token);
  }
});

test("the tab renders Focus Queue's appearance card, then the Terminal card", () => {
  const html = renderToStaticMarkup(createElement(AppearanceTab, { ctx: {} }));
  for (const text of ["Appearance", "#141816", "Light", "Dark", "System", "Muted", "Pastel", "No Color", "Vibrant", "Advanced", "Opaque backgrounds", "Terminal", "Restore default look", "Click to move the cursor"]) {
    assert.ok(html.includes(text), text);
  }
  assert.ok(html.indexOf("Opaque backgrounds") < html.indexOf("Terminal preview"), "Appearance card comes first");
  assert.ok(!html.includes("Screen location"));
  // System is the default choice.
  assert.match(html, new RegExp(String.raw`<button type="button" role="radio" aria-checked="true" class="on" title="Follow ${LOCAL_HOST === "windows" ? "Windows" : "macOS"}[^"]*">System</button>`));
});

test("terminal preview renders saved fonts, size, and line height; the menu includes every common palette", () => {
  const original = globalThis.localStorage;
  const store = new MemoryStore();
  globalThis.localStorage = store;
  try {
    for (const fontFamily of [...FONT_CHOICES.map((font) => font.value), "serif"]) {
      store.setItem(APPEARANCE_KEY, JSON.stringify(normalizeAppearance({ fontFamily, fontSize: 19, lineHeight: 1.35, theme: "nord" })));
      const html = renderToStaticMarkup(createElement(TerminalSettings));
      // Compare the preview's font with a standalone React style serialization (which escapes quoted names).
      const style = renderToStaticMarkup(createElement("div", { style: { fontFamily, fontSize: 19, lineHeight: 1.35 } }));
      const typography = /style="([^"]+)"/.exec(style)[1];
      assert.ok(html.includes(typography), fontFamily);
      for (const theme of THEME_CHOICES) assert.ok(html.includes(`<option value="${theme.id}"`), theme.label);
      assert.ok(html.includes('value="nord" selected=""'), "saved theme stays selected");
      assert.equal(html.includes('aria-label="Custom terminal font family"'), fontFamily === "serif");
    }
  } finally {
    if (original === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = original;
  }
});

test("the walkthrough's theme picker reads the one appearance store, so Settings and the tour never disagree", async () => {
  const { appearancePrefs } = await import("../dist/renderer/theme/appearance-prefs.js");
  const { Walkthrough } = await import("../dist/renderer/walkthrough/Walkthrough.js");
  const { FakeBridge } = await import("./fake-bridge.mjs");
  const render = () => renderToStaticMarkup(createElement(Walkthrough, {
    bridge: new FakeBridge(), state: { phase: "ready", projects: [], tasks: [], subscriptionActive: true }, storage: new MemoryStore(), onFinish() {},
  }));
  const chosen = (html) => /<div class="tour-segmented"[^>]*>(.*?)<\/div>/.exec(html)[1].match(/aria-checked="true" class="on">(\w+)</)[1];
  const before = appearancePrefs.current.theme;
  try {
    appearancePrefs.update({ theme: "dark" });
    assert.equal(chosen(render()), "Dark");
    appearancePrefs.update({ theme: "light", accent: "muted" });
    assert.equal(chosen(render()), "Light");
  } finally {
    appearancePrefs.update({ theme: before, accent: "vibrant" });
  }
});
