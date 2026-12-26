// KAI-110 lane 2: role-scoped agent contracts, ported from Focus Queue's AgentContract.swift and
// AgentContractGeneratorPrompt.swift (FOC-117). `agent-contract.md` (engineering agents) and
// `orchestration.md` (agents that plan, assign, review, and close tasks) live beside the project
// plan. Only text the owner signed off reaches agents.
//
// Pure: file reads and existence checks come in as arguments; kairosd owns every write.
import { kairosCliLines } from "./agent-rules.js";
import { CONTRACT_GENERATOR_TEMPLATE } from "./guideline-files.js";
import type { AgentContractRole, AgentContractSignoff, DevelopmentProcess } from "./model.js";
import { sha256Hex } from "./sha256.js";

export type AgentContractState = "missing" | "unsigned" | "pending" | "live";

export interface ContractRoleInfo {
  fileName: string;
  draftFileName: string;
  title: string;
  other: AgentContractRole;
  /** Limits from the bundled generator prompt; lint reports them as warnings. */
  essentialsRuleLimit: number;
  essentialsCharacterLimit: number;
}

export const CONTRACT_ROLE_INFO: Readonly<Record<AgentContractRole, ContractRoleInfo>> = Object.freeze({
  engineering: { fileName: "agent-contract.md", draftFileName: "agent-contract.draft.md", title: "Engineering", other: "orchestrator", essentialsRuleLimit: 5, essentialsCharacterLimit: 1_000 },
  orchestrator: { fileName: "orchestration.md", draftFileName: "orchestration.draft.md", title: "Orchestrator", other: "engineering", essentialsRuleLimit: 8, essentialsCharacterLimit: 1_600 },
});
export const RECOMMENDED_RULE_LIMIT = 7;
/** Each role's inlined Essentials stop here, with a pointer to the file. */
export const CONTRACT_INJECTION_LIMIT = 1_500;
export const CONTRACT_REVIEW_FILE = "contract-review.md";
export const CONTRACT_STEP_ID = "contract";
export const CONTRACT_ROLES_ORDER: readonly AgentContractRole[] = ["engineering", "orchestrator"];

/** Launch roles: anything but orchestrator is engineering. */
export function contractRoleForLaunch(launchRole: string | null | undefined): AgentContractRole {
  return launchRole?.trim().toLowerCase() === "orchestrator" ? "orchestrator" : "engineering";
}

/** The role whose live file or draft is `fileName`, or null. */
export function contractRoleForFile(fileName: string): AgentContractRole | null {
  return CONTRACT_ROLES_ORDER.find((r) => CONTRACT_ROLE_INFO[r].fileName === fileName || CONTRACT_ROLE_INFO[r].draftFileName === fileName) ?? null;
}

/** The orchestrator's own generator limit is higher, so Essentials that pass lint are inlined whole. */
export function contractInjectionLimit(role: AgentContractRole): number {
  return Math.max(CONTRACT_INJECTION_LIMIT, CONTRACT_ROLE_INFO[role].essentialsCharacterLimit);
}

export const contractDigest = (text: string): string => sha256Hex(text);

export function makeSignoff(text: string, signedAt: string = new Date().toISOString(), signedBy = "human"): AgentContractSignoff {
  return { sha256: contractDigest(text), signedAt, signedBy, text };
}

/** missing / unsigned / live / pending from the file text and the sign-off. */
export function contractState(text: string | null, signoff: AgentContractSignoff | undefined): AgentContractState {
  if (text === null) return signoff === undefined ? "missing" : "pending";
  if (signoff === undefined) return "unsigned";
  return contractDigest(text) === signoff.sha256 ? "live" : "pending";
}

/** Swift `components(separatedBy: .newlines)`: every newline character splits. */
const lines = (text: string): string[] => text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/);
const trimWS = (s: string): string => s.replace(/^[\s]+|[\s]+$/g, "");

function headingOf(line: string): string | null {
  if (!line.startsWith("## ")) return null;
  return line.slice(3).replace(/^[ \t]+|[ \t]+$/g, "").toLowerCase();
}

/** The body of the first `## <name>…` section, trimmed, or null. */
export function contractSection(name: string, text: string): string | null {
  const all = lines(text);
  const start = all.findIndex((line) => headingOf(line)?.startsWith(name) === true);
  if (start < 0) return null;
  let end = all.length;
  for (let i = start + 1; i < all.length; i++) if (all[i]!.startsWith("# ") || all[i]!.startsWith("## ")) { end = i; break; }
  return trimWS(all.slice(start + 1, end).join("\n"));
}

// ---- The Kairos CLI section (KAI-255) ----

/**
 * Both contract files end with the role's `kairos` CLI usage. Kairos writes it, not the generator's
 * model, and marks it with a digest of what it wrote. While the lines still match the mark, launches
 * use the running build's own lines, so an old contract never teaches old commands. Once the owner
 * edits the lines and signs, agents get the owner's version instead.
 */
export const CONTRACT_CLI_HEADING = "Kairos CLI";
/** An edited section is inlined up to here, with a pointer to the file. The built-in lines are about 3,000. */
export const CONTRACT_CLI_LIMIT = 6_000;
const CLI_MARK = /<!--\s*kairos:cli\s+([0-9a-f]{64})\b[\s\S]*?-->/;

/** Bullet style and spacing do not count as an edit: a Markdown editor may rewrite both on save. */
const cliDigest = (body: string): string => sha256Hex(body.replace(/^[ \t]*[-*+][ \t]+/gm, "- ").replace(/\s+/g, " ").trim());
const builtInCli = (role: AgentContractRole): string => kairosCliLines(role).map((line) => `- ${line}`).join("\n");

function cliRange(all: readonly string[]): [start: number, end: number] | null {
  const start = all.findIndex((line) => headingOf(line) === CONTRACT_CLI_HEADING.toLowerCase());
  if (start < 0) return null;
  const next = all.findIndex((line, i) => i > start && (line.startsWith("# ") || line.startsWith("## ")));
  return [start, next < 0 ? all.length : next];
}

/** The contract without its Kairos CLI section. */
export function withoutCliSection(text: string): string {
  const all = lines(text);
  const range = cliRange(all);
  if (range === null) return text;
  const kept = [all.slice(0, range[0]).join("\n").trimEnd(), all.slice(range[1]).join("\n").trim()].filter((part) => part !== "").join("\n\n");
  return kept === "" ? "" : `${kept}\n`;
}

/** `edited` is null while the section is absent, empty, or as Kairos wrote it. */
function readCliSection(text: string): { edited: string | null; mark: string | null } {
  const section = contractSection(CONTRACT_CLI_HEADING.toLowerCase(), text) ?? "";
  const mark = CLI_MARK.exec(section)?.[1] ?? null;
  const body = trimWS(section.replace(CLI_MARK, ""));
  return { mark, edited: body === "" || cliDigest(body) === mark ? null : body };
}

/** `text` ending with the role's Kairos CLI section: the owner's edited one from `previous`, else this build's. */
export function withCliSection(text: string, role: AgentContractRole, previous: string | null = null): string {
  const before = previous === null ? { edited: null, mark: null } : readCliSection(previous);
  const builtIn = builtInCli(role);
  const body = before.edited ?? builtIn;
  const mark = before.edited === null ? cliDigest(builtIn) : before.mark;
  const note = mark === null ? "" : `<!-- kairos:cli ${mark} Kairos keeps these lines current. Edit them and sign to give agents your version. -->\n\n`;
  return `${withoutCliSection(text).trimEnd()}\n\n## ${CONTRACT_CLI_HEADING}\n\n${note}${body}\n`;
}

/** The `## Essentials` section, or the whole body after the title when the file has no sections. */
export function contractEssentials(source: string): string {
  const text = withoutCliSection(source);
  const section = contractSection("essentials", text);
  if (section !== null) return section;
  const all = lines(text);
  const first = all.findIndex((line) => line.replace(/^[ \t]+|[ \t]+$/g, "") !== "");
  const body = first >= 0 && all[first]!.startsWith("# ") ? all.slice(first + 1) : all;
  return trimWS(body.join("\n"));
}

const isRule = (line: string): boolean => line.startsWith("- ") || line.startsWith("* ");
const rulesIn = (section: string): string[] => lines(section).filter(isRule);

/** The start of a Windows path that names its drive (`C:`) or network share, or "". A path of Mac or Linux starts with "/". */
const windowsRoot = (path: string): string => /^(?:[A-Za-z]:(?=[\\/]|$)|\\\\[^\\/]+[\\/]+[^\\/]+)/.exec(path)?.[0] ?? "";
const isAbsolutePath = (path: string): boolean => path.startsWith("/") || windowsRoot(path) !== "";

/**
 * Lexical POSIX normalization (URL.standardizedFileURL for an absolute path). A Windows path keeps its
 * drive or share and gets "/", which Windows accepts and Markdown never reads as an escape.
 */
export function normalizePosix(path: string): string {
  const root = windowsRoot(path);
  const rest = root === "" ? path : path.slice(root.length).replaceAll("\\", "/");
  const out: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  return `${root.replaceAll("\\", "/")}/${out.join("/")}`;
}

const decode = (s: string): string => {
  try { return decodeURIComponent(s); } catch { return s; }
};

/** Relative links name files beside the contract; inlined into a brief they become absolute. */
export function absolutizeContractLinks(text: string, directory: string): string {
  return text.replace(/\]\(([^)\s]+)\)/g, (whole, target: string) => {
    if (isAbsolutePath(target) || target.startsWith("#") || target.includes("://") || target.startsWith("mailto:")) return whole;
    return `](${normalizePosix(`${directory}/${decode(target)}`)})`;
  });
}

/** Whole rules up to `limit`, then a pointer to the file: a signed rule is never cut mid-sentence. */
export function capContract(text: string, limit: number, path: string): string {
  if (Array.from(text).length <= limit) return text;
  const blocks: string[] = [];
  for (const line of lines(text)) {
    if (isRule(line) || blocks.length === 0) blocks.push(line); else blocks[blocks.length - 1] += `\n${line}`;
  }
  const kept: string[] = [];
  let length = 0;
  for (const block of blocks) {
    const added = (kept.length === 0 ? 0 : 1) + Array.from(block).length;
    if (length + added > limit) break;
    kept.push(block);
    length += added;
  }
  const body = kept.length === 0 ? Array.from(text).slice(0, limit).join("") : kept.join("\n");
  return `${trimWS(body)}\n… (truncated; read ${path} for the rest)`;
}

export interface ContractInjection {
  role: AgentContractRole;
  lines: string[];
  /** Characters of contract text inlined, for prompt-usage analytics. */
  inlinedCharacters: number;
  /** KAI-255: the owner's signed edit of the Kairos CLI section, which replaces the launch's CLI lines; null for Kairos's own. */
  cli: string | null;
}

/**
 * The signed Essentials for `role`, capped, plus one path line for the other role's signed
 * contract. Null when neither contract is signed off. `liveText` is the role file's current
 * text (null when it is missing), to tell a live contract from one with unsigned changes.
 */
export function contractInjection(role: AgentContractRole, directory: string, process: DevelopmentProcess,
  liveText: string | null): ContractInjection | null {
  const info = CONTRACT_ROLE_INFO[role];
  const out: string[] = [];
  let characters = 0;
  const path = `${directory}/${info.fileName}`;
  const signoff = process.contracts[role];
  const edited = signoff === undefined ? null : readCliSection(signoff.text).edited;
  const cli = edited === null ? null : capContract(absolutizeContractLinks(edited, directory), CONTRACT_CLI_LIMIT, path);
  if (signoff !== undefined) {
    const essentials = absolutizeContractLinks(contractEssentials(signoff.text), directory);
    if (essentials !== "") {
      const current = liveText !== null && contractDigest(liveText) === signoff.sha256;
      const recommended = contractSection("recommended", signoff.text) !== null;
      const source = current
        ? (recommended ? `Essentials; Recommended practices in ${path}` : path)
        : `signed version; ${path} has unsigned changes, follow this text`;
      const body = capContract(essentials, contractInjectionLimit(role), path);
      out.push(`${info.title} contract (${source}):`, body);
      characters = Array.from(body).length;
    }
  }
  const other = CONTRACT_ROLE_INFO[info.other];
  if (process.contracts[info.other] !== undefined) out.push(`${other.title} contract: ${directory}/${other.fileName}`);
  return out.length === 0 && cli === null ? null : { role, lines: out, inlinedCharacters: characters + (cli === null ? 0 : Array.from(cli).length), cli };
}

// ---- Lint ----

export interface ContractLintIssue {
  line: number | null;
  message: string;
}
export const lintText = (issue: ContractLintIssue): string => (issue.line === null ? issue.message : `Line ${issue.line}: ${issue.message}`);

const STATE_TERMS: readonly { expression: RegExp; label: string }[] = [
  { expression: /\bphase\s+(\d+\+?|n(\s*[-−]\s*1)?)(?![\w])/i, label: "names a phase" },
  { expression: /\b[A-Z][A-Z0-9]{1,6}-\d{1,5}\b/, label: "names a task ID" },
  { expression: /\b\d{4}-\d{2}-\d{2}\b/, label: "names a date" },
  { expression: /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}\b/, label: "names a date" },
  // A sentence may end right after the version, so only `.digit` continues it.
  { expression: /(?<![\w.])v?\d+\.\d+(\.\d+)*(?!\w|\.\d)/, label: "names a version" },
  { expression: /§\s*\d|\bsection\s+\d/i, label: "names a section number" },
  { expression: /\b(macOS|iOS|iPadOS|watchOS|visionOS|Windows|Linux|Android|Ubuntu)\b/, label: "names a platform" },
];
const EMPHASIS = /\b(MUST|CRITICAL|IMPORTANT|NEVER|ALWAYS|SHALL|REQUIRED|WARNING)\b|!{2,}/;
const LINK = /\[[^\]]*\]\(([^)\s]+)\)/g;
/** Backtick pairs, matched left to right so a link label's closing tick never opens a span. */
const CODE_SPAN = /`([^`\n]+)`/g;

/** Markdown down to the words a reader sees: no bullets, emphasis, or link targets. */
function plainText(line: string): string {
  return line.slice(2).replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").split("**").join("").split("`").join("");
}

function sentences(text: string): string[] {
  return text.replace(/(?<=[.!?])\s+(?=\S)/g, "\u0000").split("\u0000").map((s) => s.replace(/^[ \t]+|[ \t]+$/g, "")).filter((s) => s !== "");
}

/**
 * Deterministic checks from the generator's self-check. Lint warns and never blocks.
 * `exists` answers whether an absolute path exists (kairosd passes a filesystem check).
 */
export function lintContract(text: string, role: AgentContractRole, directory: string, exists: (path: string) => boolean): ContractLintIssue[] {
  const info = CONTRACT_ROLE_INFO[role];
  const issues: ContractLintIssue[] = [];
  const all = lines(text);
  // The Kairos CLI section is command reference, so the rules' checks skip it.
  const cli = cliRange(all);
  const inCli = (index: number): boolean => cli !== null && index >= cli[0] && index < cli[1];
  const names = all.filter((_, index) => !inCli(index)).map(headingOf).filter((h): h is string => h !== null);
  if (!(names.length === 2 && names[0]!.startsWith("essentials") && names[1]!.startsWith("recommended"))) {
    issues.push({ line: null, message: names.length === 0
      ? "No sections; expected Essentials, then Recommended."
      : `Sections are ${names.map((n) => `“${n}”`).join(", ")}; expected Essentials, then Recommended.` });
  }
  const essentials = contractSection("essentials", text) ?? (names.length === 0 ? contractEssentials(text) : "");
  const essentialRules = rulesIn(essentials);
  if (essentialRules.length > info.essentialsRuleLimit) {
    issues.push({ line: null, message: `Essentials has ${essentialRules.length} rules; the limit is ${info.essentialsRuleLimit}.` });
  }
  const essentialsLength = Array.from(essentials).length;
  if (essentialsLength > info.essentialsCharacterLimit) {
    issues.push({ line: null, message: `Essentials is ${essentialsLength} characters; the limit is ${info.essentialsCharacterLimit}.` });
  }
  const recommended = contractSection("recommended", text);
  if (recommended !== null && rulesIn(recommended).length > RECOMMENDED_RULE_LIMIT) {
    issues.push({ line: null, message: `Recommended has ${rulesIn(recommended).length} rules; the limit is ${RECOMMENDED_RULE_LIMIT}.` });
  }
  const section = readCliSection(text);
  if (cli !== null && section.edited !== null && section.mark !== null && section.mark !== cliDigest(builtInCli(role))) {
    issues.push({ line: cli[0] + 1, message: "Kairos's own CLI lines changed since you edited this section. Compare it with Settings › Harness Configs › Kairos launch instructions." });
  }
  all.forEach((line, index) => {
    if (!isRule(line) || inCli(index)) return;
    const number = index + 1;
    const plain = plainText(line);
    for (const sentence of sentences(plain)) {
      const words = sentence.split(/\s+/).filter((w) => w !== "").length;
      if (words > 25) issues.push({ line: number, message: `A sentence has ${words} words; keep each at 25 or fewer.` });
    }
    for (const term of STATE_TERMS) {
      const match = term.expression.exec(plain);
      if (match) issues.push({ line: number, message: `${term.label} (“${match[0]}”).` });
    }
    for (const match of line.matchAll(CODE_SPAN)) {
      const span = match[1]!;
      const start = match.index!;
      const end = start + match[0].length;
      // A link label and a file name in code style are references, not commands.
      const isLinkLabel = start > 0 && line[start - 1] === "[" && line.slice(end).startsWith("](");
      if (isLinkLabel || /\.[A-Za-z]{1,5}$/.test(span)) continue;
      issues.push({ line: number, message: `names a command (“${span}”).` });
    }
    const emphasis = EMPHASIS.exec(line);
    if (emphasis) issues.push({ line: number, message: `uses emphasis (“${emphasis[0]}”).` });
  });
  all.forEach((line, index) => {
    for (const match of line.matchAll(LINK)) {
      const target = match[1]!;
      if (target.includes("://") || target.startsWith("mailto:") || target.startsWith("#")) continue;
      const path = decode(target.split("#")[0] ?? target);
      // SECURITY: a model or an agent wrote this text. To look up \\server\share, Windows contacts that server and may
      // sign in to it, and the service waits meanwhile (CWE-522, CWE-400).
      if (/^[\\/]{2}/.test(path)) {
        issues.push({ line: index + 1, message: `link target is on a network share and was not looked up: ${target}.` });
        continue;
      }
      const absolute = isAbsolutePath(path) ? path : normalizePosix(`${directory}/${path}`);
      if (!exists(absolute)) issues.push({ line: index + 1, message: `link target does not exist: ${target}.` });
    }
  });
  return issues;
}

// ---- Generator ----

export interface ContractGeneratorInputs {
  project: string;
  owner: string;
  authorityDocs: string[];
  alreadyInjected: string;
  enforced: string;
  existing: string;
}

export interface ContractGeneratorOutput {
  engineering: string;
  orchestrator: string;
  reviewNotes: string;
}

export class ContractGeneratorError extends Error {}

function block(text: string): string {
  const trimmed = trimWS(text);
  return trimmed === "" ? "(empty)" : `\n<<<\n${trimmed}\n>>>\n`;
}

/** The bundled generator prompt with every input filled. */
export function contractGeneratorPrompt(inputs: ContractGeneratorInputs): string {
  const fill = (text: string, key: string, value: string) => text.split(key).join(value);
  let out = CONTRACT_GENERATOR_TEMPLATE;
  out = fill(out, "{{PROJECT}}", inputs.project);
  out = fill(out, "{{OWNER}}", inputs.owner);
  out = fill(out, "{{AUTHORITY_DOCS}}", inputs.authorityDocs.length === 0 ? "(none found)" : `\n${inputs.authorityDocs.map((d) => `- ${d}`).join("\n")}\n`);
  out = fill(out, "{{ALREADY_INJECTED}}", block(inputs.alreadyInjected));
  out = fill(out, "{{ENFORCED}}", block(inputs.enforced));
  out = fill(out, "{{EXISTING}}", block(inputs.existing));
  return out;
}

/** Splits the reply on its `=== … ===` markers. Code fences around a block are dropped. */
export function parseContractGeneratorReply(reply: string): ContractGeneratorOutput {
  const blocks = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of lines(reply)) {
    const trimmed = line.replace(/^[ \t]+|[ \t]+$/g, "");
    if (trimmed.startsWith("===") && trimmed.endsWith("===") && Array.from(trimmed).length > 6) {
      const name = trimmed.replace(/^[= ]+|[= ]+$/g, "").toLowerCase();
      if (name === "") { if (current !== null) blocks.get(current)!.push(line); continue; }
      current = name;
      blocks.set(name, []);
      continue;
    }
    if (current !== null) blocks.get(current)!.push(line);
  }
  const text = (name: string): string => {
    const body = [...(blocks.get(name) ?? [])];
    const skip = (l: string) => { const t = l.replace(/^[ \t]+|[ \t]+$/g, ""); return t === "" || t.startsWith("```"); };
    while (body.length > 0 && skip(body[0]!)) body.shift();
    while (body.length > 0 && skip(body[body.length - 1]!)) body.pop();
    return body.join("\n");
  };
  const engineering = text(CONTRACT_ROLE_INFO.engineering.fileName);
  const orchestrator = text(CONTRACT_ROLE_INFO.orchestrator.fileName);
  if (engineering === "") throw new ContractGeneratorError("The generator reply could not be split into contracts: no agent-contract.md block");
  if (orchestrator === "") throw new ContractGeneratorError("The generator reply could not be split into contracts: no orchestration.md block");
  return { engineering: `${engineering}\n`, orchestrator: `${orchestrator}\n`, reviewNotes: text("review notes") };
}

/** `contract-review.md`: the deterministic lint per written file, then the generator's notes. */
export function contractReview(files: readonly string[], lint: Partial<Record<AgentContractRole, ContractLintIssue[]>>,
  notes: string, model: string, generated: string): string {
  const out = ["# Agent contract review", "",
    `Generated ${generated} by ${model}. Lint warns and never blocks. Open each draft, edit it if needed, then sign it off in the document viewer; nothing reaches agents before that.`,
    "", "## Lint", ""];
  CONTRACT_ROLES_ORDER.forEach((role, i) => {
    const file = files[i];
    if (file === undefined) return;
    const name = file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
    out.push(`### [${name}](${name})`);
    const issues = lint[role] ?? [];
    if (issues.length === 0) out.push("- No issues."); else for (const issue of issues) out.push(`- ${lintText(issue)}`);
    out.push("");
  });
  out.push("## Generator review notes", "", notes === "" ? "None returned." : notes, "");
  return out.join("\n");
}

/** Markdown files a document links to (AgentContractGenerator.linkedDocuments targets, unresolved). */
export function linkedMarkdownTargets(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/\]\(([^)\s#]+\.md)(#[^)]*)?\)/g)) {
    const target = decode(match[1]!);
    if (!target.includes("://")) out.push(target);
  }
  return out;
}

/** A `git config` value from config text (AgentContractGenerator.gitValue). */
export function gitConfigValue(config: string, key: string, section: string): string | null {
  let inSection = false;
  for (const raw of lines(config)) {
    const line = raw.replace(/^[ \t]+|[ \t]+$/g, "");
    if (line.startsWith("[")) { inSection = line.toLowerCase() === `[${section}]`; continue; }
    const equals = line.indexOf("=");
    if (!inSection || equals < 0) continue;
    if (line.slice(0, equals).replace(/^[ \t]+|[ \t]+$/g, "").toLowerCase() === key) {
      const value = line.slice(equals + 1).replace(/^[ \t"]+|[ \t"]+$/g, "");
      return value === "" ? null : value;
    }
  }
  return null;
}
