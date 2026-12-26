// KAI-094 strategy section 6.1: the adapter's fixed error codes. Raw Tailscale CLI text never
// becomes an error message, because it can carry auth URLs and tailnet names; callers map a code
// to user copy, and `details` holds only redacted output.

export type RemoteCode =
  | "E_TAILSCALE_MISSING"
  | "E_TAILSCALE_STOPPED"
  | "E_TAILSCALE_LOGGED_OUT"
  | "E_HTTPS_OFF"
  | "E_PORT_IN_USE"
  | "E_FUNNEL_ON"
  | "E_SERVE_TIMEOUT"
  | "E_SERVE_FAILED";

export class RemoteError extends Error {
  readonly code: RemoteCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: RemoteCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "RemoteError";
    this.code = code;
    this.details = details;
  }
}

export type NodeErrorKind = "unreachable" | "config" | "refused";
/** Why something on a cluster node did not happen; `message` is a sentence for the user. */
export class NodeError extends Error {
  readonly kind: NodeErrorKind;
  constructor(kind: NodeErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

export const isRemoteError = (value: unknown): value is RemoteError => value instanceof RemoteError;

/** At most this much CLI output survives into `details`, after redaction. */
export const OUTPUT_KEEP_CHARS = 2048;

/**
 * Strips credentials from Tailscale CLI text before it can reach a log, an error, or a fixture:
 * auth keys (`tskey-…`), the one-time path of login URLs (`/a/<code>`), URL user info, secret-shaped
 * query parameters, and private keys. Public node keys and hostnames are not secrets and stay.
 */
export function redact(text: string): string {
  return text
    .replace(/tskey-[A-Za-z0-9-]+/g, "tskey-[redacted]")
    .replace(/(https?:\/\/[^\s/"'<>]*tailscale\.com(?::\d+)?\/a\/)[^\s"'<>]+/gi, "$1[redacted]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@"'<>]+@/gi, "$1[redacted]@")
    .replace(/([?&#](?:key|token|secret|auth|authkey|code|password|ticket)=)[^&\s"'<>#]+/gi, "$1[redacted]")
    .replace(/\b(privkey|nlpriv|nodekey-priv):[0-9a-f]+/gi, "$1:[redacted]");
}

/** Redacted and bounded CLI output, for `details` only. */
export function keepOutput(text: string): string {
  const redacted = redact(text).trim();
  return redacted.length <= OUTPUT_KEEP_CHARS ? redacted : `${redacted.slice(-OUTPUT_KEEP_CHARS)}`;
}
