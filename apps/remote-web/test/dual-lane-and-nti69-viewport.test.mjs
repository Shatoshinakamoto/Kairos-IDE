// Wave N10 verification tests for Dual-Lane picker (NXH-W9-01), Hardware / KV
// Advisor matrix (NXH-W9-02), opt-in MIT/Apache starter-pack catalog (NXH-W9-09),
// and NXH-W7-07 viewport/a11y contracts on Nti69ApprovalCard.
// Strictly standalone inside kairos-ide (AGPL-3.0-only). Zero external deps.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ADVISOR_WORKLOAD_CHOICES,
  AGNES_FACTUAL_AUDIT,
  ALLOWED_STARTER_PACK_SPDX,
  authorizeStarterPackAction,
  buildHardwareKvMatrix,
  checkFlm05AndFourBuckets,
  DUAL_LANE_OPTIONS,
  DualLaneAdvisorError,
  estimateLastKvPrefillSeconds,
  evaluateDualLaneSelection,
  evaluateHardwareKvAdvisor,
  getDualLaneAdvisorPickerModel,
  getHardwareKvRecommendation,
  isBloodVersionSafe,
  LASTKV_PREFILL_PENALTY_RANGE,
  MAX_SWARM_AGENTS,
  MEMORY_TIER_CHOICES,
  MIN_FREE_OS_RAM_BYTES,
  MIN_SAFE_BLOOD_VERSION,
  MIN_SWARM_AGENTS,
  parseSemverTriple,
  QWEN4_FACTUAL_AUDIT,
  STARTER_PACK_EXCLUSIONS,
  STARTER_PACK_TEMPLATES,
  validateStarterPackCatalog,
} from "../dist-node/dual-lane-advisor.js";
import {
  buildNti69ApprovalViewModel,
  buildResponsiveLayout,
  buildWaitDagViewModel,
  DESKTOP_WIDTH_PX,
  meetsWcagAa,
  MIN_TAP_TARGET_PX,
  MOBILE_WIDTH_PX,
  validateTabOrder,
} from "../dist-node/nti69-mobile-a11y.js";
import { Nti69ApprovalView } from "../dist-node/ui/Nti69ApprovalCard.js";

const NOW_EPOCH_S = 1_798_814_000;
const VALID_SHA = "e0053fdccfe4a7090fb4733e04960571977919e4a0d118a621108625b22f5112";

const advisorSource = readFileSync(new URL("../src/dual-lane-advisor.ts", import.meta.url), "utf8");
const appCss = readFileSync(new URL("../src/app.css", import.meta.url), "utf8");

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function makeValidProof(overrides = {}) {
  return {
    rawActionFirst: true,
    nonce: "nonce-w10-01",
    actionSha256: VALID_SHA,
    expiresAtEpochS: NOW_EPOCH_S + 300,
    nowEpochS: NOW_EPOCH_S,
    ...overrides,
  };
}

test("dual-lane-advisor.ts has zero external deps, HTML sinks, inline styles, eval, or polling timers (CCR-5)", () => {
  const code = stripComments(advisorSource);
  assert.doesNotMatch(code, /\bfrom\s+["'][^"']+["']/, "zero imports of any kind");
  assert.doesNotMatch(code, /\brequire\s*\(/, "zero CommonJS requires");
  assert.doesNotMatch(code, /dangerouslySetInnerHTML|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML/);
  assert.doesNotMatch(code, /\bstyle\s*=/);
  assert.doesNotMatch(code, /\b(setInterval|setTimeout|requestAnimationFrame)\s*\(/);
  assert.doesNotMatch(code, /\b(eval|new Function)\s*\(/);
  assert.doesNotMatch(code, /\b(fetch|XMLHttpRequest|WebSocket)\b/);
  assert.doesNotMatch(code, /child_process|node:fs|node:os|node:net/);
});

test("Dual-Lane picker defaults to fast_single_chat ON and gates opt-in 4..64 swarm behind Blood >= 0.0.30", () => {
  assert.equal(DUAL_LANE_OPTIONS.length, 2);
  const fastOption = DUAL_LANE_OPTIONS.find((o) => o.id === "fast_single_chat");
  const swarmOption = DUAL_LANE_OPTIONS.find((o) => o.id === "shared_prefix_multi_agent_swarm");
  assert.ok(fastOption && swarmOption);
  assert.equal(fastOption.default_enabled, true);
  assert.equal(fastOption.optIn, false);
  assert.equal(swarmOption.default_enabled, false);
  assert.equal(swarmOption.optIn, true);
  assert.equal(swarmOption.minAgents, MIN_SWARM_AGENTS);
  assert.equal(swarmOption.maxAgents, MAX_SWARM_AGENTS);
  assert.equal(swarmOption.requiresBloodVersionGte, MIN_SAFE_BLOOD_VERSION);
  for (const w of ["web_browsing", "web_crawling", "video_analysis", "transcript_pulling"]) {
    assert.ok(swarmOption.supportedWorkloads.includes(w), `swarm supports ${w}`);
  }

  const fastRes = evaluateDualLaneSelection({ lane: "fast_single_chat" });
  assert.equal(fastRes.default_enabled, true);
  assert.equal(fastRes.enabled, true);
  assert.equal(fastRes.agentCount, 1);
  assert.equal(fastRes.waveCount, 1);

  assert.throws(
    () => evaluateDualLaneSelection({ lane: "fast_single_chat", agentCount: 4 }),
    (err) => err instanceof DualLaneAdvisorError && err.code === "single_chat_agent_count_must_be_1",
  );

  // Semver gate checks.
  assert.deepEqual(parseSemverTriple("0.0.30"), [0, 0, 30]);
  assert.deepEqual(parseSemverTriple("v0.0.30"), [0, 0, 30]);
  assert.equal(parseSemverTriple("0.0.30-alpha.1"), null);
  assert.equal(isBloodVersionSafe("0.0.28"), false);
  assert.equal(isBloodVersionSafe("0.0.29"), false);
  assert.equal(isBloodVersionSafe("0.0.30"), true);
  assert.equal(isBloodVersionSafe("v0.1.0"), true);
  assert.equal(isBloodVersionSafe("invalid"), false);

  // Opt-in, agent range, prefix-first, auth proxy, and Blood >= 0.0.30 enforcement.
  assert.throws(
    () => evaluateDualLaneSelection({ lane: "shared_prefix_multi_agent_swarm", agentCount: 8, bloodVersion: "0.0.30" }),
    (err) => err instanceof DualLaneAdvisorError && err.code === "swarm_opt_in_required",
  );
  for (const badCount of [0, 3, 65, 8.5]) {
    assert.throws(
      () =>
        evaluateDualLaneSelection({
          lane: "shared_prefix_multi_agent_swarm",
          explicitOptIn: true,
          agentCount: badCount,
          bloodVersion: "0.0.30",
        }),
      (err) => err instanceof DualLaneAdvisorError && err.code === "swarm_agent_count_out_of_range",
    );
  }
  for (const badBlood of [undefined, null, "", "0.0.28", "0.0.29", "0.0.30-rc1"]) {
    assert.throws(
      () =>
        evaluateDualLaneSelection({
          lane: "shared_prefix_multi_agent_swarm",
          explicitOptIn: true,
          agentCount: 8,
          bloodVersion: badBlood,
        }),
      (err) => err instanceof DualLaneAdvisorError && err.code === "blood_version_gate_failed",
    );
  }
  assert.throws(
    () =>
      evaluateDualLaneSelection({
        lane: "shared_prefix_multi_agent_swarm",
        explicitOptIn: true,
        agentCount: 8,
        bloodVersion: "0.0.30",
        prefixFirst: false,
      }),
    (err) => err instanceof DualLaneAdvisorError && err.code === "shared_prefix_must_come_first",
  );
  assert.throws(
    () =>
      evaluateDualLaneSelection({
        lane: "shared_prefix_multi_agent_swarm",
        explicitOptIn: true,
        agentCount: 8,
        bloodVersion: "0.0.30",
        authProxyEnabled: false,
      }),
    (err) => err instanceof DualLaneAdvisorError && err.code === "auth_proxy_required",
  );

  // Valid 64-agent swarm -> 4 GGUF waves + Windows & mixed k-pool warnings.
  const swarm64 = evaluateDualLaneSelection({
    lane: "shared_prefix_multi_agent_swarm",
    explicitOptIn: true,
    agentCount: 64,
    workload: "transcript_pulling",
    bloodVersion: "0.0.30",
    mixedLoopKPools: true,
    hostOs: "windows",
  });
  assert.equal(swarm64.enabled, true);
  assert.equal(swarm64.default_enabled, false);
  assert.equal(swarm64.bloodGatePassed, true);
  assert.equal(swarm64.waveCount, 4);
  assert.equal(swarm64.batchWindowMs, 5);
  assert.ok(swarm64.warnings.some((w) => w.includes("4 waves")));
  assert.ok(swarm64.warnings.some((w) => w.includes("173 -> 67")));
  assert.ok(swarm64.warnings.some((w) => w.includes("WS2_32.dll")));

  // Native GQA backend doesn't require Blood, but still rejects explicitly unsafe Blood version.
  const nativeSwarm = evaluateDualLaneSelection({
    lane: "shared_prefix_multi_agent_swarm",
    explicitOptIn: true,
    agentCount: 16,
    backend: "shared_prefix_gqa_native",
  });
  assert.equal(nativeSwarm.bloodVersionRequired, null);
  assert.equal(nativeSwarm.waveCount, 1);
  assert.throws(
    () =>
      evaluateDualLaneSelection({
        lane: "shared_prefix_multi_agent_swarm",
        explicitOptIn: true,
        agentCount: 16,
        backend: "shared_prefix_gqa_native",
        bloodVersion: "0.0.28",
      }),
    (err) => err instanceof DualLaneAdvisorError && err.code === "blood_version_gate_failed",
  );
});

test("Hardware / KV Advisor builds full 5x7 matrix with FLM-05, non-QAT Q4_0 refusal, Gemma 4/Agnes/KVBits warnings, and LastKV (1.81, 2.50)", () => {
  assert.equal(MEMORY_TIER_CHOICES.length, 5);
  assert.equal(ADVISOR_WORKLOAD_CHOICES.length, 7);
  const matrix = buildHardwareKvMatrix();
  assert.equal(matrix.length, 35);
  for (const cell of matrix) {
    assert.equal(cell.renderMode, "plain_text_only");
    assert.equal(cell.minFreeOsRamBytes, MIN_FREE_OS_RAM_BYTES);
    assert.equal(cell.lastKvDefaultEnabled, false);
    assert.deepEqual(cell.lastKvPenaltyRange, { minMultiplier: 1.81, maxMultiplier: 2.5 });
    assert.ok(cell.strideKvNote.includes("+34%") && cell.strideKvNote.includes("+66%"));
    assert.ok(cell.warnings.some((w) => w.includes("0/10 needles")));
    assert.ok(cell.warnings.some((w) => w.includes("KVBits") && w.includes("MIT + No-Claude")));
    assert.ok(cell.warnings.some((w) => w.includes("Gemma 4") && w.includes("3x drift")));
  }

  // Verify 16 GB coding cell includes Agnes factual & CWE-94 caveats.
  const coding16 = getHardwareKvRecommendation("16gb", "agentic_coding");
  assert.ok(coding16.warnings.some((w) => w.includes("CWE-94")));
  assert.ok(
    coding16.warnings.some(
      (w) => w.includes(`${AGNES_FACTUAL_AUDIT.right}`) && w.includes(`${QWEN4_FACTUAL_AUDIT.abstained}`),
    ),
  );

  // Non-QAT Q4_0 refusal vs QAT-verified opt-in.
  assert.throws(
    () => evaluateHardwareKvAdvisor({ tier: "16gb", workload: "exact_quote_rag", requestedKvQuant: "q4_0" }),
    (err) => err instanceof DualLaneAdvisorError && err.code === "non_qat_q4_0_refused" && err.message.includes("0/10"),
  );
  const qatAllowed = evaluateHardwareKvAdvisor({
    tier: "24gb",
    workload: "agentic_coding",
    requestedKvQuant: "q4_0",
    qatVerified: true,
  });
  assert.equal(qatAllowed.safeToProceed, true);

  // Quarantined KVBits refusal.
  assert.throws(
    () => evaluateHardwareKvAdvisor({ tier: "24gb", workload: "long_context_1m", requestedKvQuant: "kvbits" }),
    (err) =>
      err instanceof DualLaneAdvisorError &&
      err.code === "kvbits_quarantined_non_osi" &&
      err.message.includes("95% -> 45%"),
  );

  // Agnes Python plugin CWE-94 refusal + GGUF warning mode.
  assert.throws(
    () =>
      evaluateHardwareKvAdvisor({
        tier: "24gb",
        workload: "agentic_coding",
        requestedModelFamily: "Agnes-3.1-Flash",
        usePythonModelPlugin: true,
      }),
    (err) => err instanceof DualLaneAdvisorError && err.code === "python_model_plugin_cwe94_refused",
  );
  const agnesOk = evaluateHardwareKvAdvisor({
    tier: "24gb",
    workload: "factual_qa_grounded",
    requestedModelFamily: "Agnes-3.1-Flash",
    contextTokens: 131_072,
  });
  assert.ok(agnesOk.activeWarnings.some((w) => w.includes("per_layer_token_embd.weight=CPU")));
  assert.ok(agnesOk.activeWarnings.some((w) => w.includes("fitting != remembering")));

  // Gemma 4 Q8_0 drift guard marks unsafe.
  const gemmaQ8 = evaluateHardwareKvAdvisor({
    tier: "24gb",
    workload: "exact_quote_rag",
    requestedModelFamily: "Gemma 4 26B",
    requestedKvQuant: "q8_0",
  });
  assert.equal(gemmaQ8.safeToProceed, false);
  assert.ok(gemmaQ8.activeWarnings.some((w) => w.includes("ACTIVE REFUSAL/GUARD")));

  // LastKV opt-in & (1.81, 2.50) penalty math.
  assert.deepEqual(LASTKV_PREFILL_PENALTY_RANGE, { minMultiplier: 1.81, maxMultiplier: 2.5 });
  assert.deepEqual(estimateLastKvPrefillSeconds(10), {
    minSeconds: 18.1,
    maxSeconds: 25,
    minMultiplier: 1.81,
    maxMultiplier: 2.5,
  });
  assert.throws(
    () => estimateLastKvPrefillSeconds(0),
    (err) => err instanceof DualLaneAdvisorError && err.code === "invalid_baseline_prefill_seconds",
  );
  assert.throws(
    () => evaluateHardwareKvAdvisor({ tier: "24gb", workload: "long_context_1m", enableLastKv: true }),
    (err) => err instanceof DualLaneAdvisorError && err.code === "lastkv_opt_in_required",
  );
  const lastKvConfirmed = evaluateHardwareKvAdvisor({
    tier: "24gb",
    workload: "long_context_1m",
    enableLastKv: true,
    lastKvOptInConfirmed: true,
  });
  assert.equal(lastKvConfirmed.lastKvEnabled, true);
  assert.ok(lastKvConfirmed.activeWarnings.some((w) => w.includes("1.81x-2.50x")));

  // FLM-05 1 GiB free OS RAM floor + 4-bucket accounting + helper break-even warning.
  const exactFloor = checkFlm05AndFourBuckets(
    {
      weightsBytes: 8 * 1024 ** 3,
      ssmLinearStateBytes: 512 * 1024 ** 2,
      activeHotDecodeKvBytes: 2 * 1024 ** 3,
      coldSsdBytes: 4 * 1024 ** 3,
      kvHelperOverheadBytes: 512 * 1024 ** 2,
      kvSavedBytes: 256 * 1024 ** 2,
    },
    16 * 1024 ** 3,
    15 * 1024 ** 3,
  );
  assert.equal(exactFloor.flm05Ok, true);
  assert.equal(exactFloor.freeOsRamAfterBytes, MIN_FREE_OS_RAM_BYTES);
  assert.equal(exactFloor.helperExceedsSavings, true);
  assert.ok(exactFloor.warnings.some((w) => w.includes("net VRAM loss")));

  assert.throws(
    () =>
      evaluateHardwareKvAdvisor({
        tier: "16gb",
        workload: "fast_chat",
        totalOsRamBytes: 16 * 1024 ** 3,
        projectedOsRamUsedBytes: 15 * 1024 ** 3 + 1,
      }),
    (err) => err instanceof DualLaneAdvisorError && err.code === "flm05_ram_floor_violated",
  );
  const nonEnforced = evaluateHardwareKvAdvisor({
    tier: "16gb",
    workload: "fast_chat",
    totalOsRamBytes: 16 * 1024 ** 3,
    projectedOsRamUsedBytes: 15 * 1024 ** 3 + 1,
    enforceFlm05: false,
  });
  assert.equal(nonEnforced.safeToProceed, false);
  assert.equal(nonEnforced.fourBuckets.flm05Ok, false);

  const picker = getDualLaneAdvisorPickerModel();
  assert.equal(picker.defaultLaneId, "fast_single_chat");
  assert.equal(picker.renderMode, "plain_text_only");
  assert.equal(picker.starterPacks.length, STARTER_PACK_TEMPLATES.length);
});

test("starter-pack catalog enforces MIT/Apache SPDX, provenance metadata, default_enabled: false, and NTI-69 gate", () => {
  assert.deepEqual(validateStarterPackCatalog(STARTER_PACK_TEMPLATES), { ok: true, violations: [] });
  assert.ok(STARTER_PACK_TEMPLATES.some((t) => t.spdxLicense === "MIT"));
  assert.ok(STARTER_PACK_TEMPLATES.some((t) => t.spdxLicense === "Apache-2.0"));
  for (const id of [
    "superpowers",
    "agent-skills",
    "diagram-design",
    "ui-ux-pro-max-skill",
    "humanizer",
    "i-have-adhd",
  ]) {
    assert.ok(STARTER_PACK_TEMPLATES.some((t) => t.id === id), `includes ${id}`);
  }
  for (const tpl of STARTER_PACK_TEMPLATES) {
    assert.equal(tpl.default_enabled, false);
    assert.equal(tpl.autoDownload, false);
    assert.equal(tpl.autoShellExec, false);
    assert.equal(tpl.requiresNti69Approval, true);
    assert.ok(ALLOWED_STARTER_PACK_SPDX.includes(tpl.spdxLicense));
    assert.match(tpl.sourceUrl, /^https:\/\/github\.com\//);
    assert.ok(tpl.provenanceBadge.includes(tpl.spdxLicense));
  }
  assert.ok(STARTER_PACK_EXCLUSIONS.some((e) => e.name.includes("KVBits")));
  assert.ok(STARTER_PACK_EXCLUSIONS.some((e) => e.name.includes("OpenMontage")));
  assert.ok(STARTER_PACK_EXCLUSIONS.some((e) => e.name.includes("doc-coauthoring")));

  // Validator rejects bad SPDX, enabled-by-default, auto-download, or auto-exec entries.
  const badCheck = validateStarterPackCatalog([
    {
      ...STARTER_PACK_TEMPLATES[0],
      id: "bad-pack",
      spdxLicense: "AGPL-3.0",
      default_enabled: true,
      autoDownload: true,
      autoShellExec: true,
      requiresNti69Approval: false,
      summary: "<script>bad</script>",
    },
  ]);
  assert.equal(badCheck.ok, false);
  assert.ok(badCheck.violations.includes("disallowed_spdx:bad-pack:AGPL-3.0"));
  assert.ok(badCheck.violations.includes("must_default_disabled:bad-pack"));
  assert.ok(badCheck.violations.includes("auto_download_forbidden:bad-pack"));
  assert.ok(badCheck.violations.includes("auto_shell_exec_forbidden:bad-pack"));
  assert.ok(badCheck.violations.includes("nti69_required:bad-pack"));
  assert.ok(badCheck.violations.includes("markup_disallowed:bad-pack"));

  // Preview needs no approval; activate/download/shell_exec fail closed without opt-in + NTI-69 proof.
  const preview = authorizeStarterPackAction({
    templateId: "superpowers",
    action: "preview",
    explicitOptIn: false,
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.nti69Verified, false);
  assert.equal(preview.autoDownload, false);
  assert.equal(preview.autoShellExec, false);

  for (const action of ["activate_template", "download", "shell_exec"]) {
    assert.throws(
      () => authorizeStarterPackAction({ templateId: "superpowers", action, explicitOptIn: false }),
      (err) => err instanceof DualLaneAdvisorError && err.code === "starter_pack_opt_in_required",
    );
    assert.throws(
      () => authorizeStarterPackAction({ templateId: "superpowers", action, explicitOptIn: true }),
      (err) => err instanceof DualLaneAdvisorError && err.code === "nti69_approval_required",
    );
    assert.throws(
      () =>
        authorizeStarterPackAction({
          templateId: "superpowers",
          action,
          explicitOptIn: true,
          nti69Approval: makeValidProof({ expiresAtEpochS: NOW_EPOCH_S }),
        }),
      (err) => err instanceof DualLaneAdvisorError && err.code === "approval_expired",
    );
    const ok = authorizeStarterPackAction({
      templateId: "caveman",
      action,
      explicitOptIn: true,
      nti69Approval: makeValidProof(),
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.spdxLicense, "Apache-2.0");
    assert.equal(ok.nti69Verified, true);
    assert.equal(ok.autoDownload, false);
    assert.equal(ok.autoShellExec, false);
  }
});

test("NXH-W7-07: Nti69ApprovalCard enforces raw-action-first DOM order, >= 44px tap targets, Escape reject, and 390px/1280px CSS contracts", () => {
  assert.match(appCss, new RegExp(String.raw`--tap:\s*${MIN_TAP_TARGET_PX}px;`));
  assert.ok(MIN_TAP_TARGET_PX >= 44);
  assert.match(appCss, /\.nti69-card\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*1fr;/);
  assert.match(
    appCss,
    /\.nti69-action-btn\s*\{[^}]*min-height:\s*var\(--tap\);[^}]*min-width:\s*var\(--tap\);/,
  );
  assert.match(appCss, /\.nti69-summary-disclosure summary\s*\{[^}]*min-height:\s*var\(--tap\);/);
  const desktopMedia = appCss.match(/@media\s*\(min-width:\s*768px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(desktopMedia, "768px desktop breakpoint exists");
  assert.match(desktopMedia[1], /\.nti69-card\.nti69-mode-desktop\s*\{[^}]*grid-template-columns:\s*1fr 1fr;/);
  assert.match(desktopMedia[1], /\.nti69-card\.nti69-mode-desktop \.nti69-raw-section/);
  assert.match(desktopMedia[1], /\.nti69-card\.nti69-mode-desktop \.nti69-actions/);
  assert.equal(meetsWcagAa("#d7d8dd", "#1e1f24"), true);
  assert.equal(meetsWcagAa("#9a9ba3", "#1e1f24"), true);
  assert.equal(meetsWcagAa("#f3b3a7", "#3a211d"), true);

  const approval = buildNti69ApprovalViewModel({
    raw_action: "pnpm test",
    model_summary: "Runs test suite.",
    raw_action_first: true,
    action_sha256: VALID_SHA,
    nonce: "nonce-w707-01",
    expires_at_epoch_s: NOW_EPOCH_S + 300,
    now_epoch_s: NOW_EPOCH_S,
  });
  const waitDag = buildWaitDagViewModel({
    schema: "nexus.wait_state.v1",
    session_id: "sess-w707",
    timers: [{ timer_id: "t-1", duration_secs: 60, remaining_secs: 30, wake_on: ["done"], active: true }],
    subtasks: [],
  });

  for (const [width, mode, columns, sticky] of [
    [MOBILE_WIDTH_PX, "mobile", 1, true],
    [DESKTOP_WIDTH_PX, "desktop", 2, false],
  ]) {
    const layout = buildResponsiveLayout(width, approval, waitDag);
    assert.equal(layout.mode, mode);
    assert.equal(layout.columns, columns);
    assert.equal(layout.minTapTargetPx, 44);
    assert.equal(layout.stickyPrimaryActions, sticky);
    assert.equal(layout.rawActionFirst, true);
    assert.deepEqual(validateTabOrder(layout.tabOrder), { ok: true, violations: [] });

    const html = renderToStaticMarkup(
      createElement(Nti69ApprovalView, {
        approval,
        waitDag,
        viewportWidthPx: width,
        onApprove: () => {},
        onReject: () => {},
      }),
    );
    assert.ok(html.includes(`nti69-mode-${mode}`));
    const rawIdx = html.indexOf('id="nti69-raw-action"');
    const approveIdx = html.indexOf('id="nti69-approve"');
    const rejectIdx = html.indexOf('id="nti69-reject"');
    const summaryIdx = html.indexOf('id="nti69-model-summary"');
    assert.ok(rawIdx >= 0 && rawIdx < approveIdx && approveIdx < rejectIdx && rejectIdx < summaryIdx);
    const detailsOpen = html.match(/<details[^>]*id="nti69-model-summary"[^>]*>/);
    assert.ok(detailsOpen && !/\bopen\b/i.test(detailsOpen[0]));
  }

  let rejected = null;
  let approved = null;
  let prevented = false;
  const view = Nti69ApprovalView({
    approval,
    viewportWidthPx: MOBILE_WIDTH_PX,
    onApprove: (n, s) => {
      approved = [n, s];
    },
    onReject: (n, s) => {
      rejected = [n, s];
    },
  });
  view.props.onKeyDown({
    key: "Escape",
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(approved, null);
  assert.deepEqual(rejected, ["nonce-w707-01", VALID_SHA]);
});
