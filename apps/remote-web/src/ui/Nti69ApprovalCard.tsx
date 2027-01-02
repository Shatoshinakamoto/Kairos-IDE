// NXH-CON-09: Plain-text-only NTI-69 raw-action-first approval card component
// and optional WaitDAG status chip for the Kairos remote-web companion.
// Strictly standalone inside kairos-ide (AGPL-3.0-only). Zero imports from
// other repositories, zero dangerouslySetInnerHTML (CWE-79), zero inline styles
// (CSP default-src 'self').
import {
  A11yContractError,
  buildNti69ApprovalViewModel,
  buildResponsiveLayout,
  buildWaitDagViewModel,
  type ApprovalInput,
  type Nti69ApprovalViewModel,
  type WaitDagInput,
  type WaitDagViewModel,
  WAIT_STATE_SCHEMA,
} from "../nti69-mobile-a11y.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Extracts a raw NTI-69 approval payload from an attention record when present.
 * Returns null if no `approval_nti69` field exists; returns the untrusted input
 * object when present so `buildNti69ApprovalViewModel` validates it fail-closed.
 */
export function extractNti69ApprovalInput(
  record: Record<string, unknown> | null | undefined,
  nowEpochS: number,
): ApprovalInput | null {
  if (!isRecord(record) || record["kind"] !== "waiting_approval") return null;
  const raw = record["approval_nti69"];
  if (!isRecord(raw)) return null;
  return {
    raw_action: typeof raw["raw_action"] === "string" ? raw["raw_action"] : "",
    model_summary: typeof raw["model_summary"] === "string" ? raw["model_summary"] : "",
    raw_action_first: raw["raw_action_first"] === true,
    action_sha256: typeof raw["action_sha256"] === "string" ? raw["action_sha256"] : "",
    expected_action_sha256:
      raw["expected_action_sha256"] === undefined || raw["expected_action_sha256"] === null
        ? null
        : typeof raw["expected_action_sha256"] === "string"
          ? raw["expected_action_sha256"]
          : "",
    nonce: typeof raw["nonce"] === "string" ? raw["nonce"] : "",
    expires_at_epoch_s: typeof raw["expires_at_epoch_s"] === "number" ? raw["expires_at_epoch_s"] : NaN,
    now_epoch_s: nowEpochS,
  };
}

/** Extracts an optional `nexus.wait_state.v1` payload when attached to an attention record. */
export function extractWaitDagInput(record: Record<string, unknown> | null | undefined): WaitDagInput | null {
  if (!isRecord(record)) return null;
  const raw = record["wait_state"];
  if (!isRecord(raw) || raw["schema"] !== WAIT_STATE_SCHEMA) return null;
  if (typeof raw["session_id"] !== "string" || !Array.isArray(raw["timers"]) || !Array.isArray(raw["subtasks"])) {
    return null;
  }
  return raw as unknown as WaitDagInput;
}

export function Nti69ApprovalView(props: {
  approval: Nti69ApprovalViewModel;
  waitDag?: WaitDagViewModel | null;
  viewportWidthPx?: number;
  onApprove?: (nonce: string, actionSha256: string) => void;
  onReject?: (nonce: string, actionSha256: string) => void;
}) {
  const { approval, waitDag = null, onApprove, onReject } = props;
  const layout = buildResponsiveLayout(props.viewportWidthPx ?? 390, approval, waitDag);
  const rawSection = approval.sections[0];
  const summarySection = approval.sections[1];
  const digestSection = approval.sections[2];

  const handleKeyDown = (event: { key: string; preventDefault: () => void }) => {
    if (event.key === "Escape" && onReject) {
      event.preventDefault();
      onReject(approval.nonce, approval.actionSha256);
    }
  };

  return (
    <section
      className={`nti69-card nti69-mode-${layout.mode}`}
      aria-label="NTI-69 raw-action-first approval review"
      onKeyDown={handleKeyDown}
    >
      {rawSection !== undefined ? (
        <div
          id="nti69-raw-action"
          role="region"
          aria-label="Authoritative raw command to execute"
          tabIndex={0}
          data-section-order={rawSection.order}
          className="nti69-section nti69-raw-section"
        >
          <span className="nti69-heading">{rawSection.heading}</span>
          <pre className="nti69-raw mono">{rawSection.text}</pre>
          {approval.containsMarkupLikeText ? (
            <p className="fine note nti69-markup-note" role="note">
              Contains markup-like characters; displayed verbatim as plain text.
            </p>
          ) : null}
        </div>
      ) : null}

      {onApprove || onReject ? (
        <div className="actions nti69-actions">
          {onApprove ? (
            <button
              id="nti69-approve"
              type="button"
              className="primary nti69-action-btn"
              aria-label={approval.approveAriaLabel}
              {...(rawSection !== undefined ? { "aria-describedby": "nti69-raw-action" } : {})}
              onClick={() => onApprove(approval.nonce, approval.actionSha256)}
            >
              Approve exact raw command
            </button>
          ) : null}
          {onReject ? (
            <button
              id="nti69-reject"
              type="button"
              className="danger-button nti69-action-btn"
              aria-label={approval.rejectAriaLabel}
              {...(rawSection !== undefined ? { "aria-describedby": "nti69-raw-action" } : {})}
              onClick={() => onReject(approval.nonce, approval.actionSha256)}
            >
              Reject
            </button>
          ) : null}
        </div>
      ) : null}

      {summarySection !== undefined ? (
        <details
          id="nti69-model-summary"
          data-section-order={summarySection.order}
          className="nti69-section nti69-summary-disclosure"
        >
          <summary tabIndex={0} aria-label="Untrusted model summary (disclosure)">
            {summarySection.heading}
          </summary>
          <p className="nti69-summary-text">{summarySection.text}</p>
        </details>
      ) : null}

      {digestSection !== undefined ? (
        <dl className="nti69-meta" data-section-order={digestSection.order}>
          <dt>{digestSection.heading}</dt>
          <dd className="mono">{digestSection.text}</dd>
          <dt>Nonce</dt>
          <dd className="mono">{approval.nonce}</dd>
          <dt>Expires (epoch s)</dt>
          <dd className="mono">{approval.expiresAtEpochS}</dd>
        </dl>
      ) : null}

      {waitDag !== null ? (
        <div
          id="waitdag-status"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          aria-label="WaitDAG active timer budget and next subtask"
          tabIndex={0}
          className="nti69-waitdag fine dim"
        >
          <span>{waitDag.timerBudgetLabel}</span>
          {waitDag.selectedSubtaskId !== null ? <span>{` · Next: ${waitDag.selectedSubtaskId}`}</span> : null}
          {waitDag.skippedInterrupting > 0 ? <span>{` · Deferred interrupting: ${waitDag.skippedInterrupting}`}</span> : null}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Validating wrapper that builds the NTI-69 view-model from an attention record.
 * Fails closed with a plain-text alert if the approval payload breaks any NTI-69
 * invariant (never displays an untrusted model summary when validation fails).
 */
export function Nti69ApprovalCard(props: {
  record: Record<string, unknown>;
  nowEpochS: number;
  viewportWidthPx?: number;
  onApprove?: (nonce: string, actionSha256: string) => void;
  onReject?: (nonce: string, actionSha256: string) => void;
}) {
  const input = extractNti69ApprovalInput(props.record, props.nowEpochS);
  if (input === null) return null;

  let approval: Nti69ApprovalViewModel;
  try {
    approval = buildNti69ApprovalViewModel(input);
  } catch (err) {
    const code = err instanceof A11yContractError ? err.code : "invalid_approval_payload";
    return (
      <p className="error nti69-alert" role="alert">
        {`Approval card rejected (${code}). Do not approve without verifying the raw command on your host.`}
      </p>
    );
  }

  let waitDag: WaitDagViewModel | null = null;
  const rawWait = extractWaitDagInput(props.record);
  if (rawWait !== null) {
    try {
      waitDag = buildWaitDagViewModel(rawWait);
    } catch {
      waitDag = null;
    }
  }

  return (
    <Nti69ApprovalView
      approval={approval}
      waitDag={waitDag}
      {...(props.viewportWidthPx !== undefined ? { viewportWidthPx: props.viewportWidthPx } : {})}
      {...(props.onApprove !== undefined ? { onApprove: props.onApprove } : {})}
      {...(props.onReject !== undefined ? { onReject: props.onReject } : {})}
    />
  );
}
