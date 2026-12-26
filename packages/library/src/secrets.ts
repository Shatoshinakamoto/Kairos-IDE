// M7 credential and scrollback gates (docs/modules/m7-library.md section 6). Credentials and
// terminal scrollback never enter the library, so no export can carry them (master plan B3).
// The scanner reports rule IDs and line numbers only, never the matched text, so a refusal
// cannot leak the secret it found into a receipt, a log, or a trace.
import { realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

export type SecretRule = { id: string; pattern: RegExp };
export type SecretFinding = { rule: string; line: number };

/** Values that only name a secret: `<token>`, `${TOKEN}`, `***`, `xxxx`, `your-key-here`. */
const PLACEHOLDER = /^(?:<[^>]*>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\*+|x{4,}|X{4,}|\.{3,}|(?:your|my|example|dummy|changeme|placeholder)[-_a-z]*|null|none|undefined|true|false|redacted|\[REDACTED[^\]]*\])$/i;

// Every pattern is linear (no nested quantifiers), so a 64 MiB file scans in one pass per rule.
export const SECRET_RULES: readonly SecretRule[] = Object.freeze([
  { id: "private_key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { id: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { id: "anthropic_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: "openai_key", pattern: /\bsk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g },
  { id: "slack_token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { id: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { id: "stripe_key", pattern: /\b[rs]k_live_[0-9A-Za-z]{20,}/g },
  { id: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { id: "url_credentials", pattern: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@"'<>]{1,256}:[^\s/@"'<>]{1,256}@/gi },
  { id: "kairos_token", pattern: /\bKAIROS_[A-Z_]*TOKEN\s*[=:]\s*["']?[^\s"'$<{]{8,}/g },
]);

/**
 * `password = hunter2hunter2`, `"client_secret": "..."`: a secret-named key with an 8+ character
 * value that is not a placeholder. Checked separately so the placeholder test can see the value.
 */
const ASSIGNMENT = /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key)["']?\s*[:=]\s*["']?([^\s"',;]{8,})/gi;

const MAX_FINDINGS = 20;

function lineAt(text: string, index: number, cache: { index: number; line: number }): number {
  // Findings arrive mostly in order per rule; count forward from the last position when we can.
  let start = 0;
  let line = 1;
  if (index >= cache.index) {
    start = cache.index;
    line = cache.line;
  }
  for (let i = text.indexOf("\n", start); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line += 1;
  cache.index = index;
  cache.line = line;
  return line;
}

/** Text view of bytes for scanning: latin1 keeps every byte one code unit, so binaries scan too. */
export function scanView(bytes: Uint8Array | string): string {
  return typeof bytes === "string" ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
}

/** Every secret-shaped run in the content, as rule IDs and line numbers (at most 20). */
export function scanSecrets(content: Uint8Array | string): SecretFinding[] {
  const text = scanView(content);
  const findings: SecretFinding[] = [];
  for (const rule of SECRET_RULES) {
    const cache = { index: 0, line: 1 };
    rule.pattern.lastIndex = 0;
    for (let m = rule.pattern.exec(text); m !== null; m = rule.pattern.exec(text)) {
      findings.push({ rule: rule.id, line: lineAt(text, m.index, cache) });
      if (findings.length >= MAX_FINDINGS) return sorted(findings);
    }
  }
  const cache = { index: 0, line: 1 };
  ASSIGNMENT.lastIndex = 0;
  for (let m = ASSIGNMENT.exec(text); m !== null; m = ASSIGNMENT.exec(text)) {
    if (PLACEHOLDER.test(m[1]!)) continue;
    findings.push({ rule: "secret_assignment", line: lineAt(text, m.index, cache) });
    if (findings.length >= MAX_FINDINGS) break;
  }
  return sorted(findings);
}

function sorted(findings: SecretFinding[]): SecretFinding[] {
  return findings.sort((a, b) => a.line - b.line || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
}

/** Replaces each hit with `[REDACTED:<rule>]` (M7 section 6.3). Text content only. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const rule of SECRET_RULES) out = out.replace(rule.pattern, `[REDACTED:${rule.id}]`);
  return out.replace(ASSIGNMENT, (whole: string, value: string) => (PLACEHOLDER.test(value) ? whole : whole.slice(0, whole.length - value.length) + "[REDACTED:secret_assignment]"));
}

/** NUL in the first 8,000 bytes, the files API's binary rule (M17). */
export function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8_000).includes(0);
}

const CREDENTIAL_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".config/gcloud"]);
const CREDENTIAL_BASENAME = /^(?:\.env(?:\..+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(?:\..+)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?|.+\.(?:pem|key|p12|pfx|keychain|keychain-db|kdbx))$/i;

/** Windows keeps some of them elsewhere: Google's sign-in in the roaming profile, and its own stored passwords, their keys and its vault. */
const WINDOWS_CREDENTIAL_DIRS = /\\(?:roaming\\gcloud|microsoft\\(?:credentials|protect|vault))(?=\\|$)/;

export type SourceRefusal = { reason: "credential_path" | "support_internal"; detail: string };

/** On Windows "SSH~1" can be a second, short name of ".ssh". Gives the long names of a path that holds one; a file that is not there keeps its name. */
function longNames(path: string): string {
  if (!/~\d/.test(path)) return path;
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * M7 section 6.2: a commit's `path` source must not be a credential file or one of Kairos's
 * own stores. Only `<support>/tasks/` and `<support>/projects/` may be read inside the support
 * directory; terminal state, snapshots, runtime tokens, kairos.db, and logs live elsewhere in it.
 */
export function refusedSource(path: string, support: string, platform: NodeJS.Platform = process.platform): SourceRefusal | null {
  const windows = platform === "win32";
  const { basename, isAbsolute, relative, resolve, sep } = windows ? win32 : posix;
  if (!isAbsolute(path)) return { reason: "credential_path", detail: "path must be absolute" };
  if (windows) {
    // SECURITY: Windows opens one file under many names: with "/" or "\", in any case, by its short name, and as
    // "\\?\C:\..." or "name::$DATA". So the checks below look at one form only, and refuse what has none (CWE-41, CWE-178).
    if (/^[\\/]{2}[.?][\\/]/.test(path)) return { reason: "credential_path", detail: "path must start with a drive letter or a share" };
    path = longNames(resolve(path));
    support = longNames(resolve(support));
    if (path.indexOf(":", 2) !== -1) return { reason: "credential_path", detail: "path names a stream of a file" };
  }
  const inSupport = relative(support, path);
  if (inSupport === "" || (!inSupport.startsWith("..") && !isAbsolute(inSupport))) {
    const top = inSupport.split(sep)[0]!;
    const folder = windows ? top.toLowerCase() : top;
    if (folder !== "tasks" && folder !== "projects") return { reason: "support_internal", detail: `inside the Kairos support directory (${top || "."})` };
  }
  const segments = (windows ? path.toLowerCase() : path).split(sep);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (CREDENTIAL_DIRS.has(seg) || (seg === ".config" && segments[i + 1] === "gcloud")) return { reason: "credential_path", detail: `inside ${seg}` };
  }
  const stored = windows ? WINDOWS_CREDENTIAL_DIRS.exec(path.toLowerCase()) : null;
  if (stored !== null) return { reason: "credential_path", detail: `inside ${stored[0].slice(1)}` };
  const base = basename(path);
  if (CREDENTIAL_BASENAME.test(base)) return { reason: "credential_path", detail: `credential-shaped file name ${base}` };
  return null;
}
