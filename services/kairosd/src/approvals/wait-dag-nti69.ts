// Standalone WaitDAG (nexus.wait_state.v1) and NTI-69 raw-action-first approval preview helper.
//
// Security controls:
// - Strict bounds: timer duration 1..=900 s, max 32 active parallel timers (CWE-400 / CCR-5).
// - Non-interrupting CCR-1 branch selection: subtasks with interrupts_foreground=true are skipped.
// - NTI-69 approval preview binds the raw action text first, labels model summaries as untrusted,
//   checks exact SHA-256 digest (constant-time compare), nonce presence, and expiry (CWE-345/CWE-362).
import { createHash, timingSafeEqual } from "node:crypto";

export const WAIT_STATE_SCHEMA = "nexus.wait_state.v1" as const;
export const APPROVAL_NTI69_SCHEMA = "nexus.approval_nti69.v1" as const;
export const MAX_TIMER_SECS = 900;
export const MAX_PARALLEL_TIMERS = 32;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface WaitTimer {
  timer_id: string;
  duration_secs: number;
  remaining_secs: number;
  wake_on: string[];
  active: boolean;
}

export interface WaitSubtask {
  subtask_id: string;
  kind: string;
  depends_on: string[];
  blocked_by_timers: string[];
  priority: number;
  interrupts_foreground: boolean;
  completed: boolean;
}

export interface WaitDagState {
  schema?: string;
  session_id: string;
  timers: WaitTimer[];
  subtasks: WaitSubtask[];
}

export interface WaitDagSelection {
  selected_subtask_id: string | null;
  skipped_interrupting: number;
}

export type WaitDagErrorCode =
  | "invalid_schema"
  | "duration_must_be_positive"
  | "duration_exceeds_max_900s"
  | "invalid_remaining_secs"
  | "parallel_timer_limit_exceeded_32";

export type WaitDagResult<T> = { ok: true; value: T } | { ok: false; error: WaitDagErrorCode };

export function validateTimer(timer: WaitTimer): WaitDagResult<WaitTimer> {
  if (!Number.isInteger(timer.duration_secs) || timer.duration_secs <= 0) {
    return { ok: false, error: "duration_must_be_positive" };
  }
  if (timer.duration_secs > MAX_TIMER_SECS) {
    return { ok: false, error: "duration_exceeds_max_900s" };
  }
  if (!Number.isInteger(timer.remaining_secs) || timer.remaining_secs < 0 || timer.remaining_secs > timer.duration_secs) {
    return { ok: false, error: "invalid_remaining_secs" };
  }
  return { ok: true, value: timer };
}

export function validateWaitDagState(state: WaitDagState): WaitDagResult<WaitDagState> {
  if (state.schema !== undefined && state.schema !== WAIT_STATE_SCHEMA) {
    return { ok: false, error: "invalid_schema" };
  }
  let activeCount = 0;
  for (const timer of state.timers) {
    const checked = validateTimer(timer);
    if (!checked.ok) return checked;
    if (timer.active) activeCount += 1;
  }
  if (activeCount > MAX_PARALLEL_TIMERS) {
    return { ok: false, error: "parallel_timer_limit_exceeded_32" };
  }
  return { ok: true, value: state };
}

/** Wakes any active timers subscribed to `event` and returns an updated WaitDagState copy. */
export function applyWakeEvent(state: WaitDagState, event: string): WaitDagState {
  return {
    ...state,
    timers: state.timers.map((timer) =>
      timer.active && timer.wake_on.includes(event) ? { ...timer, active: false, remaining_secs: 0 } : timer,
    ),
  };
}

/**
 * CCR-1 non-interrupting branch selection: picks the highest-priority ready subtask
 * whose dependencies are complete, whose blocking timers are inactive, and that does
 * not interrupt the foreground window.
 */
export function selectNextSubtask(state: WaitDagState): WaitDagResult<WaitDagSelection> {
  const valid = validateWaitDagState(state);
  if (!valid.ok) return valid;

  const activeTimers = new Set(state.timers.filter((t) => t.active).map((t) => t.timer_id));
  const completedSubtasks = new Set(state.subtasks.filter((s) => s.completed).map((s) => s.subtask_id));

  let skippedInterrupting = 0;
  let best: WaitSubtask | null = null;
  for (const sub of state.subtasks) {
    if (sub.completed) continue;
    if (sub.depends_on.some((id) => !completedSubtasks.has(id))) continue;
    if (sub.blocked_by_timers.some((id) => activeTimers.has(id))) continue;
    if (sub.interrupts_foreground) {
      skippedInterrupting += 1;
      continue;
    }
    if (best === null || sub.priority > best.priority || (sub.priority === best.priority && sub.subtask_id < best.subtask_id)) {
      best = sub;
    }
  }
  return {
    ok: true,
    value: {
      selected_subtask_id: best === null ? null : best.subtask_id,
      skipped_interrupting: skippedInterrupting,
    },
  };
}

export interface ApprovalPreviewInput {
  raw_action: string;
  model_summary: string;
  raw_action_first: boolean;
  action_sha256: string;
  expected_action_sha256?: string;
  nonce: string;
  expires_at_epoch_s: number;
  now_epoch_s: number;
}

export interface ApprovalPreviewCard {
  schema: typeof APPROVAL_NTI69_SCHEMA;
  raw_action_first: true;
  primary_display_raw_action: string;
  untrusted_model_summary_label: "untrusted_model_summary";
  untrusted_model_summary: string;
  action_sha256: string;
  nonce: string;
  expires_at_epoch_s: number;
}

export type ApprovalPreviewError =
  | "raw_action_empty"
  | "raw_action_must_be_displayed_first"
  | "nonce_required"
  | "approval_expired"
  | "invalid_action_digest"
  | "action_digest_mismatch";

export type ApprovalPreviewResult =
  | { ok: true; card: ApprovalPreviewCard }
  | { ok: false; error: ApprovalPreviewError };

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function digestEquals(a: string, b: string): boolean {
  if (!SHA256_HEX.test(a) || !SHA256_HEX.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

/**
 * Validates and builds an NTI-69 raw-action-first approval preview card.
 * Always places the raw action ahead of any untrusted model summary and checks digest + expiry.
 */
export function buildNti69ApprovalPreview(input: ApprovalPreviewInput): ApprovalPreviewResult {
  if (!input.raw_action_first) {
    return { ok: false, error: "raw_action_must_be_displayed_first" };
  }
  if (input.raw_action.trim().length === 0) {
    return { ok: false, error: "raw_action_empty" };
  }
  if (input.nonce.trim().length === 0) {
    return { ok: false, error: "nonce_required" };
  }
  if (!Number.isFinite(input.expires_at_epoch_s) || !Number.isFinite(input.now_epoch_s) || input.expires_at_epoch_s <= input.now_epoch_s) {
    return { ok: false, error: "approval_expired" };
  }
  const actual = input.action_sha256.toLowerCase();
  if (!SHA256_HEX.test(actual)) {
    return { ok: false, error: "invalid_action_digest" };
  }
  if (input.expected_action_sha256 !== undefined) {
    const expected = input.expected_action_sha256.toLowerCase();
    if (!SHA256_HEX.test(expected)) return { ok: false, error: "invalid_action_digest" };
    if (!digestEquals(actual, expected)) return { ok: false, error: "action_digest_mismatch" };
  }
  return {
    ok: true,
    card: {
      schema: APPROVAL_NTI69_SCHEMA,
      raw_action_first: true,
      primary_display_raw_action: input.raw_action,
      untrusted_model_summary_label: "untrusted_model_summary",
      untrusted_model_summary: input.model_summary,
      action_sha256: actual,
      nonce: input.nonce,
      expires_at_epoch_s: input.expires_at_epoch_s,
    },
  };
}
