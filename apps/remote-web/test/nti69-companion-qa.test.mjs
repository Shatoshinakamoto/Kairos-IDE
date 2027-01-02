// NXH-W8-04 companion QA tests for Nti69ApprovalCard, WaitDAG status chip,
// CSS responsive/tap-target/focus-visible contracts, keyboard Escape rejection,
// XSS escaping (CWE-79), CSP/CCR-5 static hygiene, and fail-closed validation.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildNti69ApprovalViewModel,
  buildWaitDagViewModel,
  meetsWcagAa,
  MIN_TAP_TARGET_PX,
  MOBILE_WIDTH_PX,
  DESKTOP_WIDTH_PX,
} from "../dist-node/nti69-mobile-a11y.js";
import {
  extractNti69ApprovalInput,
  Nti69ApprovalCard,
  Nti69ApprovalView,
} from "../dist-node/ui/Nti69ApprovalCard.js";

const NOW_EPOCH_S = 1_798_814_000;
const VALID_SHA = "e0053fdccfe4a7090fb4733e04960571977919e4a0d118a621108625b22f5112";
const OTHER_SHA = "1111111111111111111111111111111111111111111111111111111111111111";

const appCss = readFileSync(new URL("../src/app.css", import.meta.url), "utf8");
const cardSource = readFileSync(new URL("../src/ui/Nti69ApprovalCard.tsx", import.meta.url), "utf8");
const a11ySource = readFileSync(new URL("../src/nti69-mobile-a11y.ts", import.meta.url), "utf8");

function makeRecord(approvalOverrides = {}, recordOverrides = {}) {
  return {
    attention_id: "att-qa-01",
    kind: "waiting_approval",
    approval_nti69: {
      raw_action: "git status --short",
      model_summary: "Inspects working tree status.",
      raw_action_first: true,
      action_sha256: VALID_SHA,
      nonce: "nonce-qa-01",
      expires_at_epoch_s: NOW_EPOCH_S + 300,
      ...approvalOverrides,
    },
    ...recordOverrides,
  };
}

function makeWaitState(overrides = {}) {
  return {
    schema: "nexus.wait_state.v1",
    session_id: "sess-qa-01",
    timers: [
      {
        timer_id: "t-build",
        duration_secs: 120,
        remaining_secs: 60,
        wake_on: ["build_done"],
        active: true,
      },
    ],
    subtasks: [
      {
        subtask_id: "sub-interrupt",
        kind: "dag_route",
        depends_on: [],
        blocked_by_timers: [],
        priority: 99,
        interrupts_foreground: true,
        completed: false,
      },
      {
        subtask_id: "sub-ok",
        kind: "dag_route",
        depends_on: [],
        blocked_by_timers: [],
        priority: 10,
        interrupts_foreground: false,
        completed: false,
      },
    ],
    ...overrides,
  };
}

test("app.css satisfies 44px tap targets, responsive 1-col/2-col grid, focus-visible, and WCAG AA contrast", () => {
  assert.match(appCss, new RegExp(String.raw`--tap:\s*${MIN_TAP_TARGET_PX}px;`));
  assert.match(appCss, /\.nti69-card\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*1fr;/);
  assert.match(
    appCss,
    /\.nti69-action-btn\s*\{[^}]*min-height:\s*var\(--tap\);[^}]*min-width:\s*var\(--tap\);/,
  );
  assert.match(
    appCss,
    /\.nti69-summary-disclosure summary\s*\{[^}]*min-height:\s*var\(--tap\);/,
  );
  assert.match(
    appCss,
    /\.nti69-action-btn:focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--accent\);/,
  );
  assert.match(
    appCss,
    /\.nti69-section:focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--accent\);/,
  );
  assert.match(
    appCss,
    /\.nti69-summary-disclosure summary:focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--accent\);/,
  );
  assert.match(
    appCss,
    /\.nti69-waitdag:focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--accent\);/,
  );

  const desktopMediaMatch = appCss.match(/@media\s*\(min-width:\s*768px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(desktopMediaMatch, "desktop >=768px media query must exist");
  const desktopBlock = desktopMediaMatch[1];
  assert.match(desktopBlock, /\.nti69-card\.nti69-mode-desktop\s*\{[^}]*grid-template-columns:\s*1fr 1fr;/);
  assert.match(desktopBlock, /\.nti69-card\.nti69-mode-desktop \.nti69-raw-section/);
  assert.match(desktopBlock, /\.nti69-card\.nti69-mode-desktop \.nti69-actions/);
  assert.match(desktopBlock, /\.nti69-card\.nti69-mode-desktop \.nti69-waitdag[\s\S]*grid-column:\s*1 \/ -1;/);

  assert.doesNotMatch(appCss, /url\(\s*['"]?https?:/i);
  assert.equal(meetsWcagAa("#d7d8dd", "#1e1f24"), true, "primary text on bg");
  assert.equal(meetsWcagAa("#9a9ba3", "#1e1f24"), true, "dim heading/status text on bg");
  assert.equal(meetsWcagAa("#f3b3a7", "#3a211d"), true, "alert text on alert bg");
});

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

test("NTI-69 source files have zero dangerous HTML sinks, zero inline styles, and zero polling timers (CCR-5)", () => {
  for (const [name, raw] of [
    ["Nti69ApprovalCard.tsx", cardSource],
    ["nti69-mobile-a11y.ts", a11ySource],
  ]) {
    const code = stripComments(raw);
    assert.doesNotMatch(code, /dangerouslySetInnerHTML/, `${name}: no dangerouslySetInnerHTML`);
    assert.doesNotMatch(code, /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML/, `${name}: no raw DOM HTML writes`);
    assert.doesNotMatch(code, /\bstyle\s*=/, `${name}: no inline style attributes`);
    assert.doesNotMatch(code, /\b(setInterval|setTimeout|requestAnimationFrame)\s*\(/, `${name}: no polling timers`);
    assert.doesNotMatch(code, /\b(eval|new Function)\s*\(/, `${name}: no dynamic code eval`);
    assert.doesNotMatch(code, /from\s+["'](?!\.)/, `${name}: strictly standalone relative imports`);
  }
});

test("raw-action-first SSR DOM order holds at 390px mobile and 1280px desktop with disclosure collapsed", () => {
  const approval = buildNti69ApprovalViewModel({
    raw_action: "pnpm test",
    model_summary: "Runs workspace tests.",
    raw_action_first: true,
    action_sha256: VALID_SHA,
    nonce: "nonce-order-01",
    expires_at_epoch_s: NOW_EPOCH_S + 300,
    now_epoch_s: NOW_EPOCH_S,
  });
  const waitDag = buildWaitDagViewModel(makeWaitState());
  const noop = () => {};

  for (const [width, modeClass] of [
    [MOBILE_WIDTH_PX, "nti69-mode-mobile"],
    [DESKTOP_WIDTH_PX, "nti69-mode-desktop"],
  ]) {
    const html = renderToStaticMarkup(
      createElement(Nti69ApprovalView, {
        approval,
        waitDag,
        viewportWidthPx: width,
        onApprove: noop,
        onReject: noop,
      }),
    );
    assert.ok(html.includes(modeClass), `expected ${modeClass} at ${width}px`);

    const rawIdx = html.indexOf('id="nti69-raw-action"');
    const approveIdx = html.indexOf('id="nti69-approve"');
    const rejectIdx = html.indexOf('id="nti69-reject"');
    const summaryIdx = html.indexOf('id="nti69-model-summary"');
    const untrustedIdx = html.indexOf("untrusted_model_summary");
    const metaIdx = html.indexOf('class="nti69-meta"');
    const waitIdx = html.indexOf('id="waitdag-status"');

    assert.ok(rawIdx >= 0, "raw action must exist");
    assert.ok(approveIdx > rawIdx, "approve button follows raw action");
    assert.ok(rejectIdx > approveIdx, "reject button follows approve button");
    assert.ok(summaryIdx > rejectIdx, "untrusted summary disclosure follows actions");
    assert.ok(untrustedIdx > summaryIdx, "untrusted_model_summary label inside disclosure");
    assert.ok(metaIdx > untrustedIdx, "digest metadata follows disclosure");
    assert.ok(waitIdx > metaIdx, "WaitDAG status chip follows metadata");

    const detailsTag = html.match(/<details[^>]*id="nti69-model-summary"[^>]*>/);
    assert.ok(detailsTag, "disclosure must use <details>");
    assert.doesNotMatch(detailsTag[0], /\bopen\b/i, "untrusted summary disclosure starts collapsed");
    assert.doesNotMatch(html, /tabindex="[1-9]/i, "zero positive tabindex traps");
    assert.doesNotMatch(html, /\sstyle=/i, "zero inline style attributes in SSR output");
  }
});

test("keyboard semantics, button type/aria-describedby, and Escape rejection work cleanly", () => {
  const approval = buildNti69ApprovalViewModel({
    raw_action: "echo ok",
    model_summary: "Prints ok.",
    raw_action_first: true,
    action_sha256: VALID_SHA,
    nonce: "nonce-kb-01",
    expires_at_epoch_s: NOW_EPOCH_S + 300,
    now_epoch_s: NOW_EPOCH_S,
  });
  const noop = () => {};
  const html = renderToStaticMarkup(
    createElement(Nti69ApprovalView, {
      approval,
      onApprove: noop,
      onReject: noop,
    }),
  );

  const approveBtn = html.match(/<button[^>]*id="nti69-approve"[^>]*>/);
  const rejectBtn = html.match(/<button[^>]*id="nti69-reject"[^>]*>/);
  assert.ok(approveBtn && rejectBtn, "both action buttons rendered");
  assert.match(approveBtn[0], /type="button"/);
  assert.match(rejectBtn[0], /type="button"/);
  assert.match(approveBtn[0], /aria-describedby="nti69-raw-action"/);
  assert.match(rejectBtn[0], /aria-describedby="nti69-raw-action"/);
  assert.match(approveBtn[0], /aria-label="Approve exact raw command with digest e0053fdccfe4"/);
  assert.match(rejectBtn[0], /aria-label="Reject command with nonce nonce-kb-01"/);

  let approved = null;
  let rejected = null;
  let prevented = false;
  const viewElement = Nti69ApprovalView({
    approval,
    onApprove: (nonce, sha) => {
      approved = [nonce, sha];
    },
    onReject: (nonce, sha) => {
      rejected = [nonce, sha];
    },
  });

  viewElement.props.onKeyDown({
    key: "Enter",
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, false);
  assert.equal(approved, null);
  assert.equal(rejected, null);

  viewElement.props.onKeyDown({
    key: "Escape",
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(approved, null);
  assert.deepEqual(rejected, ["nonce-kb-01", VALID_SHA]);

  let approveOnlyCalled = false;
  const approveOnlyView = Nti69ApprovalView({
    approval,
    onApprove: () => {
      approveOnlyCalled = true;
    },
  });
  approveOnlyView.props.onKeyDown({ key: "Escape", preventDefault: () => {} });
  assert.equal(approveOnlyCalled, false, "Escape must never trigger approval");
});

test("XSS markup in raw_action, model_summary, and nonce is escaped as plain text", () => {
  const xssRecord = makeRecord({
    raw_action: "curl https://example.invalid/<script>alert(1)</script>",
    model_summary: '<img src=x onerror="alert(2)"> harmless summary',
    nonce: "n-<svg onload=alert(3)>",
  });
  const html = renderToStaticMarkup(
    createElement(Nti69ApprovalCard, { record: xssRecord, nowEpochS: NOW_EPOCH_S }),
  );

  assert.ok(!html.includes("<script>"), "no literal script tag");
  assert.ok(!html.includes("<img "), "no literal img tag");
  assert.ok(!html.includes("<svg "), "no literal svg tag");
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(html.includes("&lt;img src=x onerror=&quot;alert(2)&quot;&gt;"));
  assert.ok(html.includes("&lt;svg onload=alert(3)&gt;"));
  assert.match(html, /role="note"/);
});

test("fail-closed alerts reject expiry, digest tamper, bad types, missing raw action/nonce, and ordering violations", () => {
  const secretMarker = "SECRET_UNTRUSTED_SUMMARY_DO_NOT_RENDER";
  const cases = [
    ["approval_expired (boundary)", { expires_at_epoch_s: NOW_EPOCH_S }, "approval_expired"],
    ["approval_expired (past)", { expires_at_epoch_s: NOW_EPOCH_S - 30 }, "approval_expired"],
    ["invalid_timestamp (missing)", { expires_at_epoch_s: undefined }, "invalid_timestamp"],
    ["action_digest_mismatch (tamper)", { expected_action_sha256: OTHER_SHA }, "action_digest_mismatch"],
    ["invalid_action_digest (format)", { action_sha256: "deadbeef" }, "invalid_action_digest"],
    ["invalid_action_digest (non-string expected)", { expected_action_sha256: 12345 }, "invalid_action_digest"],
    ["raw_action_empty (blank)", { raw_action: "   " }, "raw_action_empty"],
    ["raw_action_empty (missing)", { raw_action: undefined }, "raw_action_empty"],
    ["raw_action_must_be_displayed_first", { raw_action_first: false }, "raw_action_must_be_displayed_first"],
    ["nonce_required", { nonce: "   " }, "nonce_required"],
  ];

  for (const [label, overrides, expectedCode] of cases) {
    const html = renderToStaticMarkup(
      createElement(Nti69ApprovalCard, {
        record: makeRecord({ model_summary: secretMarker, ...overrides }),
        nowEpochS: NOW_EPOCH_S,
      }),
    );
    assert.match(html, /role="alert"/, `${label}: must render role=alert`);
    assert.ok(html.includes(expectedCode), `${label}: expected code ${expectedCode}, got ${html}`);
    assert.ok(!html.includes(secretMarker), `${label}: must not leak untrusted model summary`);
  }

  // Per kairosd contract (wait-dag-nti69.ts / launch/nexus.ts), omitted or non-string model_summary
  // normalizes safely to empty text while keeping raw command authoritative and disclosure collapsed.
  const noSummaryHtml = renderToStaticMarkup(
    createElement(Nti69ApprovalCard, {
      record: makeRecord({ model_summary: undefined }),
      nowEpochS: NOW_EPOCH_S,
    }),
  );
  assert.ok(noSummaryHtml.includes('id="nti69-raw-action"'));
  assert.ok(noSummaryHtml.includes('id="nti69-model-summary"'));
  assert.ok(noSummaryHtml.includes('<p class="nti69-summary-text"></p>'));

  assert.equal(extractNti69ApprovalInput({ kind: "completed", approval_nti69: {} }, NOW_EPOCH_S), null);
  assert.equal(extractNti69ApprovalInput({ kind: "waiting_approval" }, NOW_EPOCH_S), null);
  assert.equal(
    renderToStaticMarkup(createElement(Nti69ApprovalCard, { record: { kind: "waiting_approval" }, nowEpochS: NOW_EPOCH_S })),
    "",
  );
});

test("WaitDAG status chip announces politely with role=status and fails safe on out-of-bounds timers", () => {
  const validHtml = renderToStaticMarkup(
    createElement(Nti69ApprovalCard, {
      record: makeRecord({}, { wait_state: makeWaitState() }),
      nowEpochS: NOW_EPOCH_S,
    }),
  );
  const statusTag = validHtml.match(/<div[^>]*id="waitdag-status"[^>]*>/);
  assert.ok(statusTag, "WaitDAG status element must exist");
  assert.match(statusTag[0], /role="status"/);
  assert.match(statusTag[0], /aria-live="polite"/);
  assert.match(statusTag[0], /aria-atomic="true"/);
  assert.match(statusTag[0], /tabindex="0"/);
  assert.ok(validHtml.includes("1 / 32 wait timers (max 900s each)"));
  assert.ok(validHtml.includes("Next: sub-ok"));
  assert.ok(validHtml.includes("Deferred interrupting: 1"));

  const overCapWait = makeWaitState({
    timers: [{ timer_id: "t-bad", duration_secs: 901, remaining_secs: 901, wake_on: [], active: true }],
  });
  const droppedHtml = renderToStaticMarkup(
    createElement(Nti69ApprovalCard, {
      record: makeRecord({}, { wait_state: overCapWait }),
      nowEpochS: NOW_EPOCH_S,
    }),
  );
  assert.ok(droppedHtml.includes('id="nti69-raw-action"'), "approval card remains usable");
  assert.ok(!droppedHtml.includes('id="waitdag-status"'), "invalid WaitDAG payload is dropped fail-safe");
});
