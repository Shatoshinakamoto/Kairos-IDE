// NXH-CON-09 verification tests for Kairos standalone remote-web a11y,
// WCAG AA contrast, responsive 390px/1280px layout, NTI-69 raw-action-first
// approval rendering, and WaitDAG bounds. Pure plain-text view-model (CWE-79).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  A11yContractError,
  APPROVAL_NTI69_SCHEMA,
  buildNti69ApprovalViewModel,
  buildResponsiveLayout,
  buildTabOrder,
  buildWaitDagViewModel,
  checkPaletteContrast,
  contrastRatio,
  DESKTOP_WIDTH_PX,
  meetsWcagAa,
  MIN_TAP_TARGET_PX,
  MOBILE_WIDTH_PX,
  relativeLuminance,
  UNTRUSTED_MODEL_SUMMARY_LABEL,
  validateTabOrder,
  WAIT_STATE_SCHEMA,
} from "../src/nti69-mobile-a11y.ts";

const VALID_APPROVAL = {
  raw_action: "rm -rf ./tmp-build",
  model_summary: "Removes temporary build artifacts inside ./tmp-build.",
  raw_action_first: true,
  action_sha256: "e0053fdccfe4a7090fb4733e04960571977919e4a0d118a621108625b22f5112",
  nonce: "n-20270101-0001",
  expires_at_epoch_s: 1893456000,
  now_epoch_s: 1798814000,
};

const VALID_WAIT_DAG = {
  schema: WAIT_STATE_SCHEMA,
  session_id: "sess-alpha-01",
  timers: [
    {
      timer_id: "t-ci-build",
      duration_secs: 300,
      remaining_secs: 180,
      wake_on: ["ci_build_done"],
      active: true,
    },
    {
      timer_id: "t-mcp-scrape",
      duration_secs: 900,
      remaining_secs: 840,
      wake_on: ["scrape_ready", "user_abort"],
      active: true,
    },
  ],
  subtasks: [
    {
      subtask_id: "sub-blocked-merge",
      kind: "p2p_map_merge",
      depends_on: [],
      blocked_by_timers: ["t-ci-build"],
      priority: 100,
      interrupts_foreground: false,
      completed: false,
    },
    {
      subtask_id: "sub-fg-noisy",
      kind: "dag_route",
      depends_on: [],
      blocked_by_timers: [],
      priority: 99,
      interrupts_foreground: true,
      completed: false,
    },
    {
      subtask_id: "sub-ready-docs",
      kind: "dag_route",
      depends_on: [],
      blocked_by_timers: [],
      priority: 50,
      interrupts_foreground: false,
      completed: false,
    },
  ],
};

test("WCAG AA luminance and contrast ratio validator checks bounds and Kairos palette", () => {
  assert.equal(relativeLuminance("#000000"), 0);
  assert.equal(relativeLuminance("#ffffff"), 1);
  assert.equal(Number(contrastRatio("#000000", "#ffffff").toFixed(2)), 21);
  assert.equal(contrastRatio("#1e1f24", "#1e1f24"), 1);
  assert.equal(meetsWcagAa("#d7d8dd", "#1e1f24"), true);
  assert.equal(meetsWcagAa("#555555", "#444444"), false);
  assert.equal(meetsWcagAa("#767676", "#ffffff", false), true);
  assert.equal(meetsWcagAa("#808080", "#ffffff", true), true);

  // Tokens from apps/remote-web/src/app.css.
  const report = checkPaletteContrast([
    { token: "fg/bg", foreground: "#d7d8dd", background: "#1e1f24" },
    { token: "fg-dim/bg", foreground: "#9a9ba3", background: "#1e1f24" },
    { token: "warn/bg", foreground: "#d9a03f", background: "#1e1f24" },
    { token: "ok/bg", foreground: "#5fb37a", background: "#1e1f24" },
    { token: "accent/bg", foreground: "#4f8ef7", background: "#1e1f24" },
    { token: "banner-warn", foreground: "#f0d29a", background: "#3a2f1b" },
    { token: "banner-bad", foreground: "#f3b3a7", background: "#3a211d" },
  ]);
  assert.equal(report.allPass, true, JSON.stringify(report.checks));

  assert.throws(
    () => contrastRatio("not-a-color", "#000000"),
    (err) => err instanceof A11yContractError && err.code === "invalid_hex_color",
  );
});

test("keyboard-first tab order enforces zero traps, labels, and raw-action-first sequence", () => {
  const stops = buildTabOrder(true, true);
  assert.deepEqual(validateTabOrder(stops), { ok: true, violations: [] });
  assert.equal(stops[0].section, "raw_action");
  assert.ok(stops.findIndex((s) => s.section === "raw_action") < stops.findIndex((s) => s.section === "summary"));

  const badTrap = [
    { ...stops[0], tabIndex: 2 },
    { ...stops[3], ariaLabel: "   " },
  ];
  const checked = validateTabOrder(badTrap);
  assert.equal(checked.ok, false);
  assert.ok(checked.violations.includes("positive_tabindex_trap:nti69-raw-action"));
  assert.ok(checked.violations.includes("missing_aria_label:nti69-model-summary"));

  const reversed = [stops[3], stops[0]];
  assert.ok(validateTabOrder(reversed).violations.includes("summary_precedes_raw_action"));
});

test("NTI-69 approval view-model stays strictly plain text and rejects unsafe inputs", () => {
  const vm = buildNti69ApprovalViewModel(VALID_APPROVAL);
  assert.equal(vm.schema, APPROVAL_NTI69_SCHEMA);
  assert.equal(vm.renderMode, "plain_text_only");
  assert.equal(vm.rawActionFirst, true);
  assert.equal(vm.untrustedModelSummaryLabel, UNTRUSTED_MODEL_SUMMARY_LABEL);
  assert.equal(vm.sections[0].text, VALID_APPROVAL.raw_action);
  assert.equal(vm.sections[1].untrusted, true);
  assert.equal(vm.containsMarkupLikeText, false);

  const markupCase = buildNti69ApprovalViewModel({
    ...VALID_APPROVAL,
    raw_action: "echo <script>alert(1)</script>",
  });
  assert.equal(markupCase.renderMode, "plain_text_only");
  assert.equal(markupCase.containsMarkupLikeText, true);
  assert.equal(markupCase.primaryRawAction, "echo <script>alert(1)</script>");
  assert.equal("html" in markupCase, false);

  assert.throws(
    () => buildNti69ApprovalViewModel({ ...VALID_APPROVAL, raw_action_first: false }),
    (err) => err instanceof A11yContractError && err.code === "raw_action_must_be_displayed_first",
  );
  assert.throws(
    () => buildNti69ApprovalViewModel({ ...VALID_APPROVAL, expires_at_epoch_s: VALID_APPROVAL.now_epoch_s }),
    (err) => err instanceof A11yContractError && err.code === "approval_expired",
  );
  assert.throws(
    () =>
      buildNti69ApprovalViewModel({
        ...VALID_APPROVAL,
        expected_action_sha256: "0".repeat(64),
        action_sha256: "1".repeat(64),
      }),
    (err) => err instanceof A11yContractError && err.code === "action_digest_mismatch",
  );
});

test("WaitDAG and responsive 390px mobile / 1280px desktop layouts meet NXH-CON-09", () => {
  const approval = buildNti69ApprovalViewModel(VALID_APPROVAL);
  const waitDag = buildWaitDagViewModel(VALID_WAIT_DAG);
  assert.equal(waitDag.selectedSubtaskId, "sub-ready-docs");
  assert.equal(waitDag.skippedInterrupting, 1);
  assert.equal(waitDag.timerBudgetLabel, "2 / 32 wait timers (max 900s each)");

  const mobile = buildResponsiveLayout(MOBILE_WIDTH_PX, approval, waitDag);
  assert.equal(mobile.mode, "mobile");
  assert.equal(mobile.columns, 1);
  assert.equal(mobile.maxContentWidthPx, MOBILE_WIDTH_PX);
  assert.equal(mobile.minTapTargetPx, MIN_TAP_TARGET_PX);
  assert.equal(mobile.stickyPrimaryActions, true);
  assert.equal(mobile.rawActionFirst, true);
  assert.equal(mobile.renderMode, "plain_text_only");
  assert.equal(validateTabOrder(mobile.tabOrder).ok, true);

  const desktop = buildResponsiveLayout(DESKTOP_WIDTH_PX, approval, waitDag);
  assert.equal(desktop.mode, "desktop");
  assert.equal(desktop.columns, 2);
  assert.equal(desktop.maxContentWidthPx, DESKTOP_WIDTH_PX);
  assert.equal(desktop.minTapTargetPx, MIN_TAP_TARGET_PX);
  assert.equal(desktop.stickyPrimaryActions, false);
  assert.equal(desktop.keyboardShortcuts.length, 3);
  assert.equal(validateTabOrder(desktop.tabOrder).ok, true);

  const tooManyTimers = Array.from({ length: 33 }, (_, i) => ({
    timer_id: `t-${i}`,
    duration_secs: 60,
    remaining_secs: 60,
    wake_on: [],
    active: true,
  }));
  assert.throws(
    () => buildWaitDagViewModel({ ...VALID_WAIT_DAG, timers: tooManyTimers }),
    (err) => err instanceof A11yContractError && err.code === "parallel_timer_limit_exceeded_32",
  );
  assert.throws(
    () =>
      buildWaitDagViewModel({
        ...VALID_WAIT_DAG,
        timers: [{ timer_id: "t-bad", duration_secs: 901, remaining_secs: 901, wake_on: [], active: true }],
      }),
    (err) => err instanceof A11yContractError && err.code === "duration_exceeds_max_900s",
  );
  assert.throws(
    () => buildResponsiveLayout(0, approval, waitDag),
    (err) => err instanceof A11yContractError && err.code === "invalid_viewport_width",
  );
});
