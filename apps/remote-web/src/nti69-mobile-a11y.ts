// NXH-CON-09: Accessible, phone-friendly remote companion view-model helpers.
// Strictly standalone inside kairos-ide (AGPL-3.0-only). Zero imports from
// other repositories, zero raw HTML output (CWE-79), zero inline script hooks.

export const APPROVAL_NTI69_SCHEMA = "nexus.approval_nti69.v1";
export const WAIT_STATE_SCHEMA = "nexus.wait_state.v1";
export const UNTRUSTED_MODEL_SUMMARY_LABEL = "untrusted_model_summary";
export const MOBILE_WIDTH_PX = 390;
export const DESKTOP_WIDTH_PX = 1280;
export const MOBILE_BREAKPOINT_PX = 768;
export const MIN_TAP_TARGET_PX = 44;
export const MAX_WAIT_TIMER_SECS = 900;
export const MAX_PARALLEL_WAIT_TIMERS = 32;
export const WCAG_AA_NORMAL_RATIO = 4.5;
export const WCAG_AA_LARGE_RATIO = 3.0;

export type RgbColor = {
  r: number;
  g: number;
  b: number;
};

export type PaletteContrastCheck = {
  token: string;
  foreground: string;
  background: string;
  ratio: number;
  largeText: boolean;
  passesAa: boolean;
};

export type PaletteContrastReport = {
  allPass: boolean;
  checks: readonly PaletteContrastCheck[];
};

export type TabStop = {
  id: string;
  role: "region" | "button" | "disclosure" | "link" | "status";
  ariaLabel: string;
  tabIndex: number;
  section: "raw_action" | "decision" | "summary" | "wait_dag" | "navigation";
};

export type TabOrderResult = {
  ok: boolean;
  violations: readonly string[];
};

export type ApprovalInput = {
  raw_action: string;
  model_summary: string;
  raw_action_first: boolean;
  action_sha256: string;
  expected_action_sha256?: string | null;
  nonce: string;
  expires_at_epoch_s: number;
  now_epoch_s: number;
};

export type ApprovalSectionVm = {
  order: number;
  heading: string;
  text: string;
  untrusted: boolean;
};

export type Nti69ApprovalViewModel = {
  schema: typeof APPROVAL_NTI69_SCHEMA;
  renderMode: "plain_text_only";
  rawActionFirst: true;
  primaryRawAction: string;
  untrustedModelSummaryLabel: typeof UNTRUSTED_MODEL_SUMMARY_LABEL;
  untrustedModelSummary: string;
  actionSha256: string;
  nonce: string;
  expiresAtEpochS: number;
  sections: readonly ApprovalSectionVm[];
  approveAriaLabel: string;
  rejectAriaLabel: string;
  containsMarkupLikeText: boolean;
};

export type WaitTimerInput = {
  timer_id: string;
  duration_secs: number;
  remaining_secs: number;
  wake_on: readonly string[];
  active: boolean;
};

export type WaitSubtaskInput = {
  subtask_id: string;
  kind: string;
  depends_on: readonly string[];
  blocked_by_timers: readonly string[];
  priority: number;
  interrupts_foreground: boolean;
  completed: boolean;
};

export type WaitDagInput = {
  schema: string;
  session_id: string;
  timers: readonly WaitTimerInput[];
  subtasks: readonly WaitSubtaskInput[];
};

export type WaitDagViewModel = {
  schema: typeof WAIT_STATE_SCHEMA;
  sessionId: string;
  activeTimerCount: number;
  maxParallelTimers: typeof MAX_PARALLEL_WAIT_TIMERS;
  maxTimerSecs: typeof MAX_WAIT_TIMER_SECS;
  timerBudgetLabel: string;
  selectedSubtaskId: string | null;
  skippedInterrupting: number;
  renderMode: "plain_text_only";
};

export type ResponsiveLayoutVm = {
  mode: "mobile" | "desktop";
  viewportWidthPx: number;
  maxContentWidthPx: number;
  columns: 1 | 2;
  minTapTargetPx: number;
  stickyPrimaryActions: boolean;
  rawActionFirst: true;
  renderMode: "plain_text_only";
  keyboardShortcuts: readonly { key: string; label: string }[];
  tabOrder: readonly TabStop[];
  approval: Nti69ApprovalViewModel | null;
  waitDag: WaitDagViewModel | null;
};

export class A11yContractError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "A11yContractError";
    this.code = code;
  }
}

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const MARKUP_HINT_RE = /<\/?[a-zA-Z][^>]*>/;

/** Constant-time equality over equal-length lowercase hex strings (CWE-208). */
function constantTimeEqualHex(a: string, b: string): boolean {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

/** Parses `#rgb` or `#rrggbb` strictly into sRGB channels `0..255`. */
export function parseHexColor(hex: string): RgbColor {
  const trimmed = hex.trim();
  if (!HEX_COLOR_RE.test(trimmed)) {
    throw new A11yContractError("invalid_hex_color", `Expected #rgb or #rrggbb color, got ${trimmed}`);
  }
  const body = trimmed.slice(1);
  if (body.length === 3) {
    const c0 = body.charAt(0);
    const c1 = body.charAt(1);
    const c2 = body.charAt(2);
    return {
      r: parseInt(c0 + c0, 16),
      g: parseInt(c1 + c1, 16),
      b: parseInt(c2 + c2, 16),
    };
  }
  return {
    r: parseInt(body.slice(0, 2), 16),
    g: parseInt(body.slice(2, 4), 16),
    b: parseInt(body.slice(4, 6), 16),
  };
}

function linearizeChannel(channel: number): number {
  const srgb = channel / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.1 relative luminance in `[0, 1]`. */
export function relativeLuminance(hex: string): number {
  const { r, g, b } = parseHexColor(hex);
  return 0.2126 * linearizeChannel(r) + 0.7152 * linearizeChannel(g) + 0.0722 * linearizeChannel(b);
}

/** WCAG 2.1 contrast ratio in `[1, 21]`. */
export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex);
  const l2 = relativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/** Returns true when foreground/background meet WCAG 2.1 AA (`>= 4.5:1` normal, `>= 3.0:1` large). */
export function meetsWcagAa(foregroundHex: string, backgroundHex: string, largeText = false): boolean {
  const threshold = largeText ? WCAG_AA_LARGE_RATIO : WCAG_AA_NORMAL_RATIO;
  return contrastRatio(foregroundHex, backgroundHex) >= threshold;
}

/** Audits a list of semantic color pairs against WCAG 2.1 AA. */
export function checkPaletteContrast(
  pairs: readonly { token: string; foreground: string; background: string; largeText?: boolean }[],
): PaletteContrastReport {
  const checks: PaletteContrastCheck[] = pairs.map((pair) => {
    const largeText = pair.largeText === true;
    const ratio = contrastRatio(pair.foreground, pair.background);
    const threshold = largeText ? WCAG_AA_LARGE_RATIO : WCAG_AA_NORMAL_RATIO;
    return {
      token: pair.token,
      foreground: pair.foreground,
      background: pair.background,
      ratio: Number(ratio.toFixed(2)),
      largeText,
      passesAa: ratio >= threshold,
    };
  });
  return {
    allPass: checks.every((c) => c.passesAa),
    checks,
  };
}

/** Builds a keyboard-first, zero-trap tab order placing raw action strictly before model summary. */
export function buildTabOrder(hasApproval: boolean, hasWaitDag: boolean): TabStop[] {
  const stops: TabStop[] = [];
  if (hasApproval) {
    stops.push(
      {
        id: "nti69-raw-action",
        role: "region",
        ariaLabel: "Authoritative raw command to execute",
        tabIndex: 0,
        section: "raw_action",
      },
      {
        id: "nti69-approve",
        role: "button",
        ariaLabel: "Approve exact raw command",
        tabIndex: 0,
        section: "decision",
      },
      {
        id: "nti69-reject",
        role: "button",
        ariaLabel: "Reject raw command",
        tabIndex: 0,
        section: "decision",
      },
      {
        id: "nti69-model-summary",
        role: "disclosure",
        ariaLabel: "Untrusted model summary (disclosure)",
        tabIndex: 0,
        section: "summary",
      },
    );
  }
  if (hasWaitDag) {
    stops.push({
      id: "waitdag-status",
      role: "status",
      ariaLabel: "WaitDAG active timer budget and next subtask",
      tabIndex: 0,
      section: "wait_dag",
    });
  }
  stops.push({
    id: "remote-nav-back",
    role: "button",
    ariaLabel: "Back to home",
    tabIndex: 0,
    section: "navigation",
  });
  return stops;
}

/** Validates tab stops against positive-tabIndex traps, duplicates, missing labels, and NTI-69 ordering. */
export function validateTabOrder(stops: readonly TabStop[]): TabOrderResult {
  const violations: string[] = [];
  const seen = new Set<string>();
  let rawActionIdx = -1;
  let summaryIdx = -1;

  stops.forEach((stop, idx) => {
    if (seen.has(stop.id)) {
      violations.push(`duplicate_tab_stop:${stop.id}`);
    }
    seen.add(stop.id);
    if (stop.tabIndex > 0) {
      violations.push(`positive_tabindex_trap:${stop.id}`);
    }
    if (stop.tabIndex !== 0 && stop.tabIndex !== -1) {
      violations.push(`invalid_tabindex:${stop.id}`);
    }
    if (stop.ariaLabel.trim().length === 0) {
      violations.push(`missing_aria_label:${stop.id}`);
    }
    if (stop.section === "raw_action" && rawActionIdx === -1) rawActionIdx = idx;
    if (stop.section === "summary" && summaryIdx === -1) summaryIdx = idx;
  });

  if (summaryIdx !== -1 && (rawActionIdx === -1 || rawActionIdx > summaryIdx)) {
    violations.push("summary_precedes_raw_action");
  }

  return { ok: violations.length === 0, violations };
}

/**
 * Validates and constructs a plain-text-only NTI-69 approval view-model.
 * Preserves raw commands verbatim as text nodes so markup characters cannot
 * be disguised or executed (CWE-79).
 */
export function buildNti69ApprovalViewModel(input: ApprovalInput): Nti69ApprovalViewModel {
  if (input.raw_action_first !== true) {
    throw new A11yContractError("raw_action_must_be_displayed_first", "Raw action must be rendered before summary.");
  }
  if (input.raw_action.trim().length === 0) {
    throw new A11yContractError("raw_action_empty", "Raw action must not be empty.");
  }
  if (input.nonce.trim().length === 0) {
    throw new A11yContractError("nonce_required", "Approval nonce is required.");
  }
  if (!Number.isFinite(input.expires_at_epoch_s) || !Number.isFinite(input.now_epoch_s)) {
    throw new A11yContractError("invalid_timestamp", "Approval timestamps must be finite.");
  }
  if (input.expires_at_epoch_s <= input.now_epoch_s) {
    throw new A11yContractError("approval_expired", "Approval card has expired.");
  }
  if (!HEX_64_RE.test(input.action_sha256)) {
    throw new A11yContractError("invalid_action_digest", "Action SHA-256 digest must be 64 hex chars.");
  }
  if (input.expected_action_sha256 != null) {
    if (!HEX_64_RE.test(input.expected_action_sha256)) {
      throw new A11yContractError("invalid_action_digest", "Expected SHA-256 digest must be 64 hex chars.");
    }
    if (!constantTimeEqualHex(input.action_sha256, input.expected_action_sha256)) {
      throw new A11yContractError("action_digest_mismatch", "Approval SHA-256 digest mismatch.");
    }
  }

  const normalizedDigest = input.action_sha256.toLowerCase();
  const containsMarkupLikeText =
    MARKUP_HINT_RE.test(input.raw_action) || MARKUP_HINT_RE.test(input.model_summary);

  return {
    schema: APPROVAL_NTI69_SCHEMA,
    renderMode: "plain_text_only",
    rawActionFirst: true,
    primaryRawAction: input.raw_action,
    untrustedModelSummaryLabel: UNTRUSTED_MODEL_SUMMARY_LABEL,
    untrustedModelSummary: input.model_summary,
    actionSha256: normalizedDigest,
    nonce: input.nonce,
    expiresAtEpochS: input.expires_at_epoch_s,
    sections: [
      {
        order: 0,
        heading: "Raw Command (Authoritative)",
        text: input.raw_action,
        untrusted: false,
      },
      {
        order: 1,
        heading: `Untrusted Model Summary (${UNTRUSTED_MODEL_SUMMARY_LABEL})`,
        text: input.model_summary,
        untrusted: true,
      },
      {
        order: 2,
        heading: "SHA-256 Digest",
        text: normalizedDigest,
        untrusted: false,
      },
    ],
    approveAriaLabel: `Approve exact raw command with digest ${normalizedDigest.slice(0, 12)}`,
    rejectAriaLabel: `Reject command with nonce ${input.nonce}`,
    containsMarkupLikeText,
  };
}

/** Validates `nexus.wait_state.v1` and produces a non-interrupting CCR-1 summary view-model. */
export function buildWaitDagViewModel(state: WaitDagInput): WaitDagViewModel {
  if (state.schema !== WAIT_STATE_SCHEMA) {
    throw new A11yContractError("invalid_wait_schema", `Expected ${WAIT_STATE_SCHEMA}`);
  }
  let activeCount = 0;
  const activeTimers = new Set<string>();
  for (const timer of state.timers) {
    if (!Number.isInteger(timer.duration_secs) || timer.duration_secs <= 0) {
      throw new A11yContractError("duration_must_be_positive", "Timer duration must be a positive integer.");
    }
    if (timer.duration_secs > MAX_WAIT_TIMER_SECS) {
      throw new A11yContractError("duration_exceeds_max_900s", "Timer duration exceeds 900s cap.");
    }
    if (!Number.isInteger(timer.remaining_secs) || timer.remaining_secs < 0 || timer.remaining_secs > timer.duration_secs) {
      throw new A11yContractError("invalid_remaining_secs", "Timer remaining_secs out of bounds.");
    }
    if (timer.active) {
      activeCount += 1;
      activeTimers.add(timer.timer_id);
    }
  }
  if (activeCount > MAX_PARALLEL_WAIT_TIMERS) {
    throw new A11yContractError("parallel_timer_limit_exceeded_32", "Active parallel timers exceed 32 cap.");
  }

  const completed = new Set(state.subtasks.filter((s) => s.completed).map((s) => s.subtask_id));
  let skippedInterrupting = 0;
  let best: WaitSubtaskInput | null = null;
  for (const sub of state.subtasks) {
    if (sub.completed) continue;
    if (sub.depends_on.some((dep) => !completed.has(dep))) continue;
    if (sub.blocked_by_timers.some((tid) => activeTimers.has(tid))) continue;
    if (sub.interrupts_foreground) {
      skippedInterrupting += 1;
      continue;
    }
    if (
      best === null ||
      sub.priority > best.priority ||
      (sub.priority === best.priority && sub.subtask_id < best.subtask_id)
    ) {
      best = sub;
    }
  }

  return {
    schema: WAIT_STATE_SCHEMA,
    sessionId: state.session_id,
    activeTimerCount: activeCount,
    maxParallelTimers: MAX_PARALLEL_WAIT_TIMERS,
    maxTimerSecs: MAX_WAIT_TIMER_SECS,
    timerBudgetLabel: `${activeCount} / ${MAX_PARALLEL_WAIT_TIMERS} wait timers (max ${MAX_WAIT_TIMER_SECS}s each)`,
    selectedSubtaskId: best === null ? null : best.subtask_id,
    skippedInterrupting,
    renderMode: "plain_text_only",
  };
}

/** Builds a responsive `390px` mobile or `1280px` desktop view-model with guaranteed `>= 44px` tap targets. */
export function buildResponsiveLayout(
  viewportWidthPx: number,
  approval: Nti69ApprovalViewModel | null,
  waitDag: WaitDagViewModel | null,
): ResponsiveLayoutVm {
  if (!Number.isFinite(viewportWidthPx) || viewportWidthPx <= 0) {
    throw new A11yContractError("invalid_viewport_width", "Viewport width must be a positive finite number.");
  }
  const isMobile = viewportWidthPx < MOBILE_BREAKPOINT_PX;
  return {
    mode: isMobile ? "mobile" : "desktop",
    viewportWidthPx,
    maxContentWidthPx: isMobile ? MOBILE_WIDTH_PX : DESKTOP_WIDTH_PX,
    columns: isMobile ? 1 : 2,
    minTapTargetPx: MIN_TAP_TARGET_PX,
    stickyPrimaryActions: isMobile,
    rawActionFirst: true,
    renderMode: "plain_text_only",
    keyboardShortcuts: isMobile
      ? [{ key: "Escape", label: "Reject" }]
      : [
          { key: "Enter", label: "Approve exact raw command" },
          { key: "Escape", label: "Reject" },
          { key: "Tab", label: "Next control" },
        ],
    tabOrder: buildTabOrder(approval !== null, waitDag !== null),
    approval,
    waitDag,
  };
}
