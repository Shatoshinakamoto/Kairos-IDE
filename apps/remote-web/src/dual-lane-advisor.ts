// NXH-W9-01 / NXH-W9-02 / NXH-W9-09: Pure TypeScript Dual-Lane picker,
// Hardware / KV Advisor matrix, and opt-in MIT/Apache starter-pack workflow
// template catalog for the Kairos remote-web companion.
//
// Strictly standalone inside kairos-ide (AGPL-3.0-only).
// Zero external dependencies, zero raw HTML/inline styles (CSP default-src 'self',
// CWE-79), zero background polling timers (CCR-5), zero auto-downloads or shell
// execution without explicit NTI-69 approval (NTI-154), and zero KVBits code
// referenced or copied (non-OSI "MIT + No-Claude" hard quarantine).

export const DUAL_LANE_SCHEMA = "nexus.dual_lane_config.v1";
export const KV_ADVISOR_SCHEMA = "nexus.kv_advisor.v1";
export const STARTER_PACK_SCHEMA = "nexus.starter_pack_catalog.v1";

export const MIN_SWARM_AGENTS = 4;
export const MAX_SWARM_AGENTS = 64;
export const GGUF_SWARM_WAVE_CAP = 16;
export const SWARM_BATCH_WINDOW_MS = 5;
export const MIN_SAFE_BLOOD_VERSION = "0.0.30";

export const MIN_FREE_OS_RAM_GIB = 1;
export const MIN_FREE_OS_RAM_BYTES = 1_073_741_824;
export const RECALL_DEGRADATION_CTX_THRESHOLD = 128_000;

export const LASTKV_PREFILL_PENALTY_RANGE = Object.freeze({
  minMultiplier: 1.81,
  maxMultiplier: 2.5,
});

export const AGNES_FACTUAL_AUDIT = Object.freeze({
  right: 39,
  wrong: 44,
  abstained: 17,
});

export const QWEN4_FACTUAL_AUDIT = Object.freeze({
  right: 18,
  wrong: 16,
  abstained: 65,
});

export const ALLOWED_STARTER_PACK_SPDX = Object.freeze(["MIT", "Apache-2.0"] as const);

export type DualLaneId = "fast_single_chat" | "shared_prefix_multi_agent_swarm";
export type SwarmBackendId = "llama_blood" | "shared_prefix_gqa_native";
export type SwarmWorkloadId =
  | "web_browsing"
  | "web_crawling"
  | "video_analysis"
  | "transcript_pulling"
  | "parallel_research";

export type MemoryTierId = "lt_8gb" | "8gb" | "16gb" | "24gb" | "48gb_plus";
export type AdvisorWorkloadId =
  | "fast_chat"
  | "agentic_coding"
  | "exact_quote_rag"
  | "web_research_swarm"
  | "video_transcript_analysis"
  | "long_context_1m"
  | "factual_qa_grounded";

export type KvQuantMode = "fp16" | "bf16" | "q8_0" | "q4_0" | "q4_0_qat" | "lastkv" | "kvbits";
export type StarterPackSpdx = (typeof ALLOWED_STARTER_PACK_SPDX)[number];
export type StarterPackCategory = "coding" | "design" | "writing" | "research" | "token_efficiency";
export type StarterPackActionKind = "preview" | "activate_template" | "download" | "shell_exec";

export class DualLaneAdvisorError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "DualLaneAdvisorError";
    this.code = code;
  }
}

export type DualLaneOption = {
  readonly id: DualLaneId;
  readonly label: string;
  readonly description: string;
  readonly default_enabled: boolean;
  readonly optIn: boolean;
  readonly minAgents: number;
  readonly maxAgents: number;
  readonly ggufMaxAgentsPerWave: number | null;
  readonly batchWindowMs: number | null;
  readonly requiresBloodVersionGte: string | null;
  readonly supportedWorkloads: readonly string[];
  readonly renderMode: "plain_text_only";
};

export const DUAL_LANE_OPTIONS: readonly DualLaneOption[] = Object.freeze([
  Object.freeze({
    id: "fast_single_chat",
    label: "Fast Single-Chat (Default)",
    description:
      "Single-stream low-latency interactive chat and dense reasoning (e.g., B=1 turns and Qwen3-32B).",
    default_enabled: true,
    optIn: false,
    minAgents: 1,
    maxAgents: 1,
    ggufMaxAgentsPerWave: null,
    batchWindowMs: null,
    requiresBloodVersionGte: null,
    supportedWorkloads: Object.freeze([
      "fast_chat",
      "dense_reasoning_qwen3_32b",
      "tool_calling",
      "multimodal_vision",
    ]),
    renderMode: "plain_text_only",
  }),
  Object.freeze({
    id: "shared_prefix_multi_agent_swarm",
    label: "Shared-Prefix Multi-Agent Swarm (4-64 agents, opt-in)",
    description:
      "Lightweight 4-64 agent fan-out sharing one rubric/system prefix in VRAM for web browsing, crawling, video analysis, transcript pulling, and parallel research.",
    default_enabled: false,
    optIn: true,
    minAgents: MIN_SWARM_AGENTS,
    maxAgents: MAX_SWARM_AGENTS,
    ggufMaxAgentsPerWave: GGUF_SWARM_WAVE_CAP,
    batchWindowMs: SWARM_BATCH_WINDOW_MS,
    requiresBloodVersionGte: MIN_SAFE_BLOOD_VERSION,
    supportedWorkloads: Object.freeze([
      "web_browsing",
      "web_crawling",
      "video_analysis",
      "transcript_pulling",
      "parallel_research",
    ]),
    renderMode: "plain_text_only",
  }),
]);

export type DualLaneSelectionInput = {
  lane: DualLaneId;
  explicitOptIn?: boolean;
  agentCount?: number;
  workload?: SwarmWorkloadId | AdvisorWorkloadId;
  backend?: SwarmBackendId;
  bloodVersion?: string | null;
  prefixFirst?: boolean;
  authProxyEnabled?: boolean;
  mixedLoopKPools?: boolean;
  hostOs?: "windows" | "linux" | "macos";
};

export type DualLaneSelectionResult = {
  schema: typeof DUAL_LANE_SCHEMA;
  lane: DualLaneId;
  backend: SwarmBackendId | "single_stream_native";
  default_enabled: boolean;
  enabled: boolean;
  agentCount: number;
  waveCount: number;
  batchWindowMs: number | null;
  bloodVersionRequired: string | null;
  bloodGatePassed: boolean;
  prefixFirstRequired: boolean;
  authProxyRequired: boolean;
  warnings: readonly string[];
  renderMode: "plain_text_only";
};

export type FourBucketKvAccounting = {
  weightsBytes: number;
  ssmLinearStateBytes: number;
  activeHotDecodeKvBytes: number;
  coldSsdBytes: number;
  kvHelperOverheadBytes?: number;
  kvSavedBytes?: number;
};

export type FourBucketEvaluation = {
  weightsBytes: number;
  ssmLinearStateBytes: number;
  activeHotDecodeKvBytes: number;
  coldSsdBytes: number;
  kvHelperOverheadBytes: number;
  totalTrackedBytes: number;
  helperExceedsSavings: boolean;
  totalOsRamBytes: number | null;
  projectedOsRamUsedBytes: number | null;
  freeOsRamAfterBytes: number | null;
  minFreeOsRamBytes: typeof MIN_FREE_OS_RAM_BYTES;
  flm05Ok: boolean;
  warnings: readonly string[];
};

export type HardwareKvRecommendation = {
  schema: typeof KV_ADVISOR_SCHEMA;
  tier: MemoryTierId;
  tierLabel: string;
  workload: AdvisorWorkloadId;
  workloadLabel: string;
  recommendedLane: DualLaneId;
  recommendedStrategy: string;
  recommendedKvQuant: "fp16" | "bf16" | "q8_0" | "fp16_or_verified_q8_0";
  kvOffloadRule: string;
  modelUpgradeFirstAdvice: string;
  minFreeOsRamBytes: typeof MIN_FREE_OS_RAM_BYTES;
  lastKvOptInAllowed: boolean;
  lastKvDefaultEnabled: false;
  lastKvPenaltyRange: typeof LASTKV_PREFILL_PENALTY_RANGE;
  strideKvNote: string;
  warnings: readonly string[];
  renderMode: "plain_text_only";
};

export type HardwareKvAdvisorInput = {
  tier: MemoryTierId;
  workload: AdvisorWorkloadId;
  requestedModelFamily?: string;
  requestedKvQuant?: KvQuantMode;
  qatVerified?: boolean;
  usePythonModelPlugin?: boolean;
  enableLastKv?: boolean;
  lastKvOptInConfirmed?: boolean;
  contextTokens?: number;
  kvBuckets?: FourBucketKvAccounting;
  totalOsRamBytes?: number;
  projectedOsRamUsedBytes?: number;
  enforceFlm05?: boolean;
};

export type HardwareKvAdvisorEvaluation = HardwareKvRecommendation & {
  selectedKvQuant: KvQuantMode;
  lastKvEnabled: boolean;
  safeToProceed: boolean;
  fourBuckets: FourBucketEvaluation | null;
  activeWarnings: readonly string[];
};

export type PickerChoice<T extends string> = {
  readonly id: T;
  readonly label: string;
};

export const MEMORY_TIER_CHOICES: readonly PickerChoice<MemoryTierId>[] = Object.freeze([
  Object.freeze({ id: "lt_8gb", label: "< 8 GB VRAM / RAM" }),
  Object.freeze({ id: "8gb", label: "8 GB VRAM / RAM" }),
  Object.freeze({ id: "16gb", label: "16 GB VRAM / Unified" }),
  Object.freeze({ id: "24gb", label: "24 GB VRAM (3090/4090 class)" }),
  Object.freeze({ id: "48gb_plus", label: "48+ GB VRAM Server" }),
]);

export const ADVISOR_WORKLOAD_CHOICES: readonly PickerChoice<AdvisorWorkloadId>[] = Object.freeze([
  Object.freeze({ id: "fast_chat", label: "Fast Single-Chat & Tool Calls" }),
  Object.freeze({ id: "agentic_coding", label: "Agentic Coding (DeepSWE / Terminal)" }),
  Object.freeze({ id: "exact_quote_rag", label: "Exact-Quote Legal / Code RAG (100K+)" }),
  Object.freeze({ id: "web_research_swarm", label: "Web Browsing, Crawling & Research Swarm" }),
  Object.freeze({ id: "video_transcript_analysis", label: "Video Analysis & Transcript Pulling" }),
  Object.freeze({ id: "long_context_1m", label: "Extended Context Synthesis (100K-1M)" }),
  Object.freeze({ id: "factual_qa_grounded", label: "Factual QA & Low-Hallucination Grounding" }),
]);

export const KV_QUANT_CHOICES: readonly PickerChoice<KvQuantMode>[] = Object.freeze([
  Object.freeze({ id: "fp16", label: "FP16 KV (Full precision)" }),
  Object.freeze({ id: "bf16", label: "BF16 KV (Full precision)" }),
  Object.freeze({ id: "q8_0", label: "Q8_0 KV (Skip on Gemma 4)" }),
  Object.freeze({ id: "q4_0_qat", label: "Q4_0 KV (QAT-verified models only)" }),
  Object.freeze({ id: "q4_0", label: "Q4_0 KV (Non-QAT - blocked)" }),
  Object.freeze({ id: "lastkv", label: "LastKV (Opt-in, 1.81x-2.50x slower prefill)" }),
  Object.freeze({ id: "kvbits", label: "KVBits (Quarantined - blocked)" }),
]);

export type StarterPackTemplate = {
  readonly id: string;
  readonly title: string;
  readonly category: StarterPackCategory;
  readonly spdxLicense: StarterPackSpdx;
  readonly sourceRepo: string;
  readonly sourceUrl: string;
  readonly verifiedCommit: string | null;
  readonly provenanceStatus:
    | "on_disk_license_verified_clean_room_pattern"
    | "spdx_api_verified_clean_room_pattern";
  readonly provenanceBadge: string;
  readonly default_enabled: false;
  readonly autoDownload: false;
  readonly autoShellExec: false;
  readonly requiresNti69Approval: true;
  readonly shellExecPolicy: "nti69_required";
  readonly summary: string;
  readonly promptOutline: readonly string[];
  readonly renderMode: "plain_text_only";
};

export type StarterPackExclusion = {
  readonly name: string;
  readonly licenseOrStatus: string;
  readonly reason: string;
};

export const STARTER_PACK_EXCLUSIONS: readonly StarterPackExclusion[] = Object.freeze([
  Object.freeze({
    name: "KVBits (arXiv:2612.40502)",
    licenseOrStatus: "MIT + No-Claude (non-OSI, quarantined)",
    reason: "Hard license quarantine; never cloned, copied, or integrated. Verbatim quote drop 95% -> 45%.",
  }),
  Object.freeze({
    name: "OpenMontageInc/OpenMontage",
    licenseOrStatus: "AGPL-3.0 (external reference/CLI only)",
    reason: "Excluded from bundled permissive starter-pack templates; never auto-installed.",
  }),
  Object.freeze({
    name: "anthropics/skills/doc-coauthoring",
    licenseOrStatus: "Unlicensed (missing LICENSE.txt)",
    reason: "Excluded until explicit SPDX license text is published upstream.",
  }),
]);

export const STARTER_PACK_TEMPLATES: readonly StarterPackTemplate[] = Object.freeze([
  Object.freeze({
    id: "superpowers",
    title: "Structured Dev Workflow Checklists",
    category: "coding",
    spdxLicense: "MIT",
    sourceRepo: "obra/superpowers",
    sourceUrl: "https://github.com/obra/superpowers",
    verifiedCommit: null,
    provenanceStatus: "spdx_api_verified_clean_room_pattern",
    provenanceBadge: "MIT | Clean-room pattern | Opt-in",
    default_enabled: false,
    autoDownload: false,
    autoShellExec: false,
    requiresNti69Approval: true,
    shellExecPolicy: "nti69_required",
    summary: "Opt-in planning, scoped diff verification, and binary completion checklist prompts.",
    promptOutline: Object.freeze([
      "Clarify scope and non-goals before editing files.",
      "Prefer minimal reversible diffs paired with focused tests.",
      "Stop and request NTI-69 approval before any shell execution.",
    ]),
    renderMode: "plain_text_only",
  }),
  Object.freeze({
    id: "agent-skills",
    title: "Modular Agent Task Prompts",
    category: "coding",
    spdxLicense: "MIT",
    sourceRepo: "addyosmani/agent-skills",
    sourceUrl: "https://github.com/addyosmani/agent-skills",
    verifiedCommit: null,
    provenanceStatus: "spdx_api_verified_clean_room_pattern",
    provenanceBadge: "MIT | Clean-room pattern | Opt-in",
    default_enabled: false,
    autoDownload: false,
    autoShellExec: false,
    requiresNti69Approval: true,
    shellExecPolicy: "nti69_required",
    summary: "Opt-in engineering review, spec decomposition, and verification templates.",
    promptOutline: Object.freeze([
      "Split tasks into independent reviewable steps.",
      "Record explicit assumptions and empirical measurements.",
      "Require explicit opt-in and NTI-69 confirmation for external tools.",
    ]),
    renderMode: "plain_text_only",
  }),
  Object.freeze({
    id: "diagram-design",
    title: "Architecture Diagram Specification",
    category: "design",
    spdxLicense: "MIT",
    sourceRepo: "cathrynlavery/diagram-design",
    sourceUrl: "https://github.com/cathrynlavery/diagram-design",
    verifiedCommit: null,
    provenanceStatus: "spdx_api_verified_clean_room_pattern",
    provenanceBadge: "MIT | Clean-room pattern | Opt-in",
    default_enabled: false,
    autoDownload: false,
    autoShellExec: false,
    requiresNti69Approval: true,
    shellExecPolicy: "nti69_required",
    summary: "Opt-in plain-text diagram briefs keeping node labels unambiguous and accessible.",
    promptOutline: Object.freeze([
      "List actors, boundaries, and data flows in plain text first.",
      "Avoid decorative clutter; highlight trust and approval boundaries.",
    ]),
    renderMode: "plain_text_only",
  }),
  Object.freeze({
    id: "ui-ux-pro-max-skill",
    title: "Accessible UI Review Rubric",
    category: "design",
    spdxLicense: "MIT",
    sourceRepo: "nextlevelbuilder/ui-ux-pro-max-skill",
    sourceUrl: "https://github.com/nextlevelbuilder/ui-ux-pro-max-skill",
    verifiedCommit: null,
    provenanceStatus: "spdx_api_verified_clean_room_pattern",
    provenanceBadge: "MIT | Clean-room pattern | Opt-in",
    default_enabled: false,
    autoDownload: false,
    autoShellExec: false,
    requiresNti69Approval: true,
    shellExecPolicy: "nti69_required",
    summary: "Opt-in contrast, >= 44px tap-target, keyboard navigation, and mobile viewport checklist.",
    promptOutline: Object.freeze([
      "Check 390px mobile and 1280px desktop layout clarity.",
      "Verify WCAG AA contrast, focus-visible rings, and Escape behavior.",
      "Keep security-critical raw commands strictly ahead of summaries.",
    ]),
    renderMode: "plain_text_only",
  }),
  Object.freeze({
    id: "humanizer",
    title: "Plain-Language Copy Editor",
    category: "writing",
    spdxLicense: "MIT",
    sourceRepo: "blader/humanizer",
    sourceUrl: "https://github.com/blader/humanizer",
    verifiedCommit: null,
    provenanceStatus: "spdx_api_verified_clean_room_pattern",
    provenanceBadge: "MIT | Clean-room pattern | Opt-in",
    default_enabled: false,
    autoDownload: false,
    autoShellExec: false,
    requiresNti69Approval: true,
    shellExecPolicy: "nti69_required",
    summary: "Opt-in rewrite rubric favoring concrete, direct phrasing without marketing filler.",
    promptOutline: Object.freeze([
      "Cut vague adjectives and redundant lead-ins.",
      "Preserve exact technical terms, numbers, and source citations.",
    ]),
    renderMode: "plain_text_only",
  }),
  Object.freeze({
    id: "i-have-adhd",
    title: "Focused Action-First Briefing",
    category: "writing",
    spdxLicense: "MIT",
    sourceRepo: "ayghri/i-have-adhd",
    sourceUrl: "https://github.com/ayghri/i-have-adhd",
    verifiedCommit: null,
    provenanceStatus: "spdx_api_verified_clean_room_pattern",
    provenanceBadge: "MIT | Clean-room pattern | Opt-in",
    default_enabled: false,
    autoDownload: false,
    autoShellExec: false,
    requiresNti69Approval: true,
    shellExecPolicy: "nti69_required",
    summary: "Opt-in concise status formatting highlighting next single step and decision blockers.",
    promptOutline: Object.freeze([
      "Lead with the single next action and any approval blocker.",
      "Group related notes under short scannable bullets.",
    ]),
    renderMode: "plain_text_only",
  }),
  Object.freeze({
    id: "caveman",
    title: "Token-Minimal Prompt Draft Rubric",
    category: "token_efficiency",
    spdxLicense: "Apache-2.0",
    sourceRepo: "JuliusBrussee/caveman",
    sourceUrl: "https://github.com/JuliusBrussee/caveman",
    verifiedCommit: "95227c7c",
    provenanceStatus: "on_disk_license_verified_clean_room_pattern",
    provenanceBadge: "Apache-2.0 | On-disk verified (95227c7c) | Opt-in",
    default_enabled: false,
    autoDownload: false,
    autoShellExec: false,
    requiresNti69Approval: true,
    shellExecPolicy: "nti69_required",
    summary:
      "Opt-in terse prompt experiment rubric; must measure pass@1 and exact-anchor retention alongside token delta.",
    promptOutline: Object.freeze([
      "Strip boilerplate while keeping verbatim code/edit anchors intact.",
      "Record paired token delta and pass@1 accuracy before adopting.",
    ]),
    renderMode: "plain_text_only",
  }),
  Object.freeze({
    id: "graphify",
    title: "AST Code-Graph Exploration Brief",
    category: "research",
    spdxLicense: "Apache-2.0",
    sourceRepo: "Graphify-Labs/graphify",
    sourceUrl: "https://github.com/Graphify-Labs/graphify",
    verifiedCommit: "6f8b2d1d",
    provenanceStatus: "on_disk_license_verified_clean_room_pattern",
    provenanceBadge: "Apache-2.0 | On-disk verified (6f8b2d1d) | Opt-in",
    default_enabled: false,
    autoDownload: false,
    autoShellExec: false,
    requiresNti69Approval: true,
    shellExecPolicy: "nti69_required",
    summary:
      "Opt-in structural repository mapping prompt inspired by AST-graph traversal without importing vector DB bloat.",
    promptOutline: Object.freeze([
      "Trace module symbols and callers before loading full files.",
      "Respect FLM-05 >= 1 GiB free OS RAM and CCR-5 zero idle polling.",
    ]),
    renderMode: "plain_text_only",
  }),
]);

export type Nti69GateProof = {
  rawActionFirst: boolean;
  nonce: string;
  actionSha256: string;
  expiresAtEpochS: number;
  nowEpochS: number;
};

export type StarterPackActivationRequest = {
  templateId: string;
  action: StarterPackActionKind;
  explicitOptIn: boolean;
  nti69Approval?: Nti69GateProof | null;
};

export type StarterPackActivationResult = {
  ok: true;
  templateId: string;
  action: StarterPackActionKind;
  spdxLicense: StarterPackSpdx;
  sourceUrl: string;
  autoDownload: false;
  autoShellExec: false;
  nti69Verified: boolean;
  renderMode: "plain_text_only";
};

const SEMVER_TRIPLE_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const GITHUB_REPO_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const MARKUP_HINT_RE = /<\/?[a-zA-Z][^>]*>/;

const TIER_LABELS: Record<MemoryTierId, string> = {
  lt_8gb: "< 8 GB VRAM / RAM",
  "8gb": "8 GB VRAM / RAM",
  "16gb": "16 GB VRAM / Unified",
  "24gb": "24 GB VRAM (3090/4090 class)",
  "48gb_plus": "48+ GB VRAM Server",
};

const WORKLOAD_LABELS: Record<AdvisorWorkloadId, string> = {
  fast_chat: "Fast Single-Chat & Tool Calls",
  agentic_coding: "Agentic Coding (DeepSWE / Terminal)",
  exact_quote_rag: "Exact-Quote Legal / Code RAG (100K+)",
  web_research_swarm: "Web Browsing, Crawling & Research Swarm",
  video_transcript_analysis: "Video Analysis & Transcript Pulling",
  long_context_1m: "Extended Context Synthesis (100K-1M)",
  factual_qa_grounded: "Factual QA & Low-Hallucination Grounding",
};

const QUARANTINED_KVBITS_WARNING =
  "KVBits (arXiv:2612.40502) is quarantined (non-OSI MIT + No-Claude license; zero code cloned/referenced). It also degrades late-turn verbatim quotes 95% -> 45% and adds 0.4-0.8 GB helper overhead.";

const GEMMA4_Q8_DRIFT_WARNING =
  "Gemma 4 Q8_0 KV shows ~3x drift vs baseline (reported on Gemma 4 26B); skip Q8_0 KV on Gemma 4 and prefer FP16/BF16.";

const NON_QAT_Q4_WARNING =
  "Non-QAT Q4_0 KV dropped to 0/10 needles in testing and slowed Qwen 4 llama.cpp 3090 @ 131K from 99 -> 51 tok/s; refused unless QAT-verified.";

const AGNES_WARNINGS: readonly string[] = Object.freeze([
  "Agnes 3.1 Flash: use trusted GGUF only; refuse custom Python model plugin (CWE-94 arbitrary code risk).",
  "Agnes 3.1 Flash 100-Q factual audit scored 39 right / 44 wrong / 17 abstained vs Qwen 4 18 right / 16 wrong / 65 abstained; ground facts with search, RAG, or test execution.",
  "Agnes 3.1 Flash keeps an ~11.3 GB lookup table in system RAM (per_layer_token_embd.weight=CPU; --n-cpu-moe offload as needed while preserving FLM-05 >= 1 GiB free OS RAM).",
]);

const LASTKV_OPT_IN_WARNING =
  "LastKV (opt-in only, MIT reference) reduces BF16 KV 20 -> 2 KiB/tok (792 B/tok FP8-K+INT4-V) but incurs a 1.81x-2.50x prefill/TTFT slowdown (1x H100 B=1 128K: 3.14s -> 5.69s; home 3090/5090 64K: 2.3x-2.5x) and failed suite_d_kl on 1/15 agent_vision replay drift.";

const STRIDEKV_HONEST_NOTE =
  "StrideKV s=2 realistic gain is +34% to +66% vs ShadowKV (never assume headline 26x).";

const MODEL_UPGRADE_FIRST_ADVICE =
  "Upgrade model architecture (e.g., Qwen3-4B 14.7 GB KV @ 100K -> Qwen 4 35B ~2.0 GB or Glimmer 1.5 1.4 GB) before enabling lossy KV compression.";

/** Strictly parses `vX.Y.Z` or `X.Y.Z` with no pre-release suffix. */
export function parseSemverTriple(raw: string): readonly [number, number, number] | null {
  const match = SEMVER_TRIPLE_RE.exec(raw.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return [major, minor, patch];
}

/** Returns true strictly when `version >= 0.0.30` (past the 15 <= 0.0.28 GHSAs). */
export function isBloodVersionSafe(version: string): boolean {
  const parsed = parseSemverTriple(version);
  const minimum = parseSemverTriple(MIN_SAFE_BLOOD_VERSION);
  if (parsed === null || minimum === null) return false;
  if (parsed[0] !== minimum[0]) return parsed[0] > minimum[0];
  if (parsed[1] !== minimum[1]) return parsed[1] > minimum[1];
  return parsed[2] >= minimum[2];
}

/** Evaluates a Dual-Lane picker selection fail-closed (NXH-W9-01, CCR-3). */
export function evaluateDualLaneSelection(input: DualLaneSelectionInput): DualLaneSelectionResult {
  if (input.lane === "fast_single_chat") {
    const count = input.agentCount ?? 1;
    if (!Number.isInteger(count) || count !== 1) {
      throw new DualLaneAdvisorError(
        "single_chat_agent_count_must_be_1",
        "Fast Single-Chat lane accepts exactly 1 agent.",
      );
    }
    return {
      schema: DUAL_LANE_SCHEMA,
      lane: "fast_single_chat",
      backend: "single_stream_native",
      default_enabled: true,
      enabled: true,
      agentCount: 1,
      waveCount: 1,
      batchWindowMs: null,
      bloodVersionRequired: null,
      bloodGatePassed: true,
      prefixFirstRequired: false,
      authProxyRequired: false,
      warnings: Object.freeze([]),
      renderMode: "plain_text_only",
    };
  }

  if (input.lane !== "shared_prefix_multi_agent_swarm") {
    throw new DualLaneAdvisorError("invalid_dual_lane", `Unknown lane: ${String(input.lane)}`);
  }
  if (input.explicitOptIn !== true) {
    throw new DualLaneAdvisorError(
      "swarm_opt_in_required",
      "Shared-Prefix Multi-Agent Swarm is opt-in and must be explicitly enabled by the user.",
    );
  }
  const agentCount = input.agentCount ?? 0;
  if (!Number.isInteger(agentCount) || agentCount < MIN_SWARM_AGENTS || agentCount > MAX_SWARM_AGENTS) {
    throw new DualLaneAdvisorError(
      "swarm_agent_count_out_of_range",
      `Swarm agent count must be an integer in [${MIN_SWARM_AGENTS}, ${MAX_SWARM_AGENTS}].`,
    );
  }
  if (input.prefixFirst === false) {
    throw new DualLaneAdvisorError(
      "shared_prefix_must_come_first",
      "Shared rubric/system prefix must precede per-agent questions to preserve KV prefix reuse.",
    );
  }
  if (input.authProxyEnabled === false) {
    throw new DualLaneAdvisorError(
      "auth_proxy_required",
      "Swarm HTTP endpoint must sit behind an authenticated proxy (never accept any API key).",
    );
  }

  const backend: SwarmBackendId = input.backend ?? "llama_blood";
  const providedBlood = typeof input.bloodVersion === "string" ? input.bloodVersion : null;
  let bloodGatePassed = true;
  if (backend === "llama_blood") {
    bloodGatePassed = providedBlood !== null && isBloodVersionSafe(providedBlood);
    if (!bloodGatePassed) {
      throw new DualLaneAdvisorError(
        "blood_version_gate_failed",
        `llama.blood swarm lane requires patched Blood >= ${MIN_SAFE_BLOOD_VERSION} (15 GHSAs affect <= 0.0.28).`,
      );
    }
  } else if (providedBlood !== null && !isBloodVersionSafe(providedBlood)) {
    throw new DualLaneAdvisorError(
      "blood_version_gate_failed",
      `Provided Blood version ${providedBlood} is below safe minimum ${MIN_SAFE_BLOOD_VERSION}.`,
    );
  }

  const warnings: string[] = [];
  if (agentCount > GGUF_SWARM_WAVE_CAP) {
    warnings.push(
      `GGUF caps prefix-sharing at ${GGUF_SWARM_WAVE_CAP} agents/wave; ${agentCount} agents run in ${Math.ceil(agentCount / GGUF_SWARM_WAVE_CAP)} waves.`,
    );
  }
  if (input.mixedLoopKPools === true) {
    warnings.push(
      "Avoid mixing Dory 2.0 loop counts (e.g., k=1 and k=4) in one batch (throughput collapses 173 -> 67 tok/s).",
    );
  }
  if (input.hostOs === "windows") {
    warnings.push(
      "Windows llama.blood builds are experimental CUDA-only, refuse --kv-cache-dir disk persistence, omit Inkling 2, and import 4 WS2_32.dll socket cleanup symbols.",
    );
  }

  return {
    schema: DUAL_LANE_SCHEMA,
    lane: "shared_prefix_multi_agent_swarm",
    backend,
    default_enabled: false,
    enabled: true,
    agentCount,
    waveCount: Math.ceil(agentCount / GGUF_SWARM_WAVE_CAP),
    batchWindowMs: SWARM_BATCH_WINDOW_MS,
    bloodVersionRequired: backend === "llama_blood" ? MIN_SAFE_BLOOD_VERSION : null,
    bloodGatePassed,
    prefixFirstRequired: true,
    authProxyRequired: true,
    warnings: Object.freeze(warnings),
    renderMode: "plain_text_only",
  };
}

/** Computes honest `LastKV` prefill wait range (`1.81x` to `2.50x` baseline). */
export function estimateLastKvPrefillSeconds(baselineSeconds: number): {
  minSeconds: number;
  maxSeconds: number;
  minMultiplier: number;
  maxMultiplier: number;
} {
  if (!Number.isFinite(baselineSeconds) || baselineSeconds <= 0) {
    throw new DualLaneAdvisorError(
      "invalid_baseline_prefill_seconds",
      "Baseline prefill duration must be a positive finite number.",
    );
  }
  return {
    minSeconds: Number((baselineSeconds * LASTKV_PREFILL_PENALTY_RANGE.minMultiplier).toFixed(3)),
    maxSeconds: Number((baselineSeconds * LASTKV_PREFILL_PENALTY_RANGE.maxMultiplier).toFixed(3)),
    minMultiplier: LASTKV_PREFILL_PENALTY_RANGE.minMultiplier,
    maxMultiplier: LASTKV_PREFILL_PENALTY_RANGE.maxMultiplier,
  };
}

function assertNonNegativeFiniteBytes(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new DualLaneAdvisorError("invalid_byte_count", `${name} must be a non-negative finite byte count.`);
  }
}

/** Validates 4-bucket KV accounting (HKV#1) plus helper break-even and FLM-05 >= 1 GiB free OS RAM. */
export function checkFlm05AndFourBuckets(
  buckets: FourBucketKvAccounting,
  totalOsRamBytes?: number,
  projectedOsRamUsedBytes?: number,
): FourBucketEvaluation {
  assertNonNegativeFiniteBytes("weightsBytes", buckets.weightsBytes);
  assertNonNegativeFiniteBytes("ssmLinearStateBytes", buckets.ssmLinearStateBytes);
  assertNonNegativeFiniteBytes("activeHotDecodeKvBytes", buckets.activeHotDecodeKvBytes);
  assertNonNegativeFiniteBytes("coldSsdBytes", buckets.coldSsdBytes);
  const helperBytes = buckets.kvHelperOverheadBytes ?? 0;
  assertNonNegativeFiniteBytes("kvHelperOverheadBytes", helperBytes);
  if (buckets.kvSavedBytes !== undefined) {
    assertNonNegativeFiniteBytes("kvSavedBytes", buckets.kvSavedBytes);
  }

  const totalTrackedBytes =
    buckets.weightsBytes +
    buckets.ssmLinearStateBytes +
    buckets.activeHotDecodeKvBytes +
    buckets.coldSsdBytes +
    helperBytes;

  const warnings: string[] = [];
  const helperExceedsSavings =
    helperBytes > 0 && buckets.kvSavedBytes !== undefined && helperBytes >= buckets.kvSavedBytes;
  if (helperExceedsSavings) {
    warnings.push(
      "KV helper overhead equals or exceeds saved KV bytes (net VRAM loss below ~3,100 tokens or on Qwen 4 QAT 4-bit KV).",
    );
  }

  let freeOsRamAfterBytes: number | null = null;
  let flm05Ok = true;
  if (totalOsRamBytes !== undefined || projectedOsRamUsedBytes !== undefined) {
    if (totalOsRamBytes === undefined || projectedOsRamUsedBytes === undefined) {
      throw new DualLaneAdvisorError(
        "incomplete_ram_budget",
        "Both totalOsRamBytes and projectedOsRamUsedBytes must be provided together.",
      );
    }
    assertNonNegativeFiniteBytes("totalOsRamBytes", totalOsRamBytes);
    assertNonNegativeFiniteBytes("projectedOsRamUsedBytes", projectedOsRamUsedBytes);
    freeOsRamAfterBytes = totalOsRamBytes - projectedOsRamUsedBytes;
    if (freeOsRamAfterBytes < MIN_FREE_OS_RAM_BYTES) {
      flm05Ok = false;
      warnings.push(
        `FLM-05 violated: projected free OS RAM (${freeOsRamAfterBytes} B) falls below 1 GiB floor (${MIN_FREE_OS_RAM_BYTES} B).`,
      );
    }
  }

  return {
    weightsBytes: buckets.weightsBytes,
    ssmLinearStateBytes: buckets.ssmLinearStateBytes,
    activeHotDecodeKvBytes: buckets.activeHotDecodeKvBytes,
    coldSsdBytes: buckets.coldSsdBytes,
    kvHelperOverheadBytes: helperBytes,
    totalTrackedBytes,
    helperExceedsSavings,
    totalOsRamBytes: totalOsRamBytes ?? null,
    projectedOsRamUsedBytes: projectedOsRamUsedBytes ?? null,
    freeOsRamAfterBytes,
    minFreeOsRamBytes: MIN_FREE_OS_RAM_BYTES,
    flm05Ok,
    warnings: Object.freeze(warnings),
  };
}

/** Returns the baseline recommendation for any `(MemoryTierId x AdvisorWorkloadId)` pair (5 x 7 = 35 cells). */
export function getHardwareKvRecommendation(
  tier: MemoryTierId,
  workload: AdvisorWorkloadId,
): HardwareKvRecommendation {
  if (!(tier in TIER_LABELS)) {
    throw new DualLaneAdvisorError("invalid_memory_tier", `Unknown memory tier: ${String(tier)}`);
  }
  if (!(workload in WORKLOAD_LABELS)) {
    throw new DualLaneAdvisorError("invalid_workload", `Unknown workload: ${String(workload)}`);
  }

  const isSwarmWorkload = workload === "web_research_swarm" || workload === "video_transcript_analysis";
  const isExactQuote = workload === "exact_quote_rag";
  const isFactual = workload === "factual_qa_grounded";
  const isLong1M = workload === "long_context_1m";

  let recommendedLane: DualLaneId = isSwarmWorkload ? "shared_prefix_multi_agent_swarm" : "fast_single_chat";
  let recommendedStrategy = "";
  let recommendedKvQuant: HardwareKvRecommendation["recommendedKvQuant"] = "q8_0";
  let kvOffloadRule = "";
  let lastKvOptInAllowed = false;
  const warnings: string[] = [
    NON_QAT_Q4_WARNING,
    QUARANTINED_KVBITS_WARNING,
    GEMMA4_Q8_DRIFT_WARNING,
  ];

  if (tier === "lt_8gb") {
    recommendedLane = "fast_single_chat";
    recommendedStrategy = isSwarmWorkload
      ? "Sequential <= 3B Q4_K_M micro-batches (or 4-agent tiny swarm only if host RAM permits FLM-05 >= 1 GiB free)."
      : "<= 3B-4B Q4_K_M (load -> run -> unload, CCR-5); avoid large local models.";
    recommendedKvQuant = isExactQuote || isFactual ? "fp16" : "fp16_or_verified_q8_0";
    kvOffloadRule = "Cap context <= 8K-16K; enforce FLM-05 >= 1 GiB free OS RAM. Do not attach 0.4-0.8 GB KV helpers.";
    if (isSwarmWorkload) {
      warnings.push("Host tier < 8 GB cannot safely hold 8-16 parallel agents without risking OOM.");
    }
    if (isLong1M) {
      warnings.push("1M context is unsuitable on < 8 GB; chunk documents and summarize periodically.");
    }
  } else if (tier === "8gb") {
    recommendedLane = isSwarmWorkload ? "shared_prefix_multi_agent_swarm" : "fast_single_chat";
    recommendedStrategy = isSwarmWorkload
      ? "4-8x lightweight 3B Q4_K_M shared-prefix swarm (patched Blood >= 0.0.30 opt-in) with FLM-05 headroom."
      : "<= 4B Q4_K_M or small looped model (load -> run -> unload, CCR-5).";
    recommendedKvQuant = isExactQuote || isFactual ? "fp16" : "fp16_or_verified_q8_0";
    kvOffloadRule = "Keep ctx <= 16K-32K FP16/Q8_0 (skip Q8_0 on Gemma 4). Avoid 0.4-0.8 GB KV helper overhead.";
    if (isLong1M) {
      warnings.push("Prefer hybrid sparse-KV model + chunked RAG over lossy KV on 8 GB hosts.");
    }
  } else if (tier === "16gb") {
    recommendedStrategy = isSwarmWorkload
      ? "8-16x 3B-8B Q4_K_M shared-prefix swarm (single prefix in VRAM) + optional calibrated Qwen 4 synthesis pass."
      : isExactQuote || isFactual
        ? "Qwen 4 35B-A3B class (~2.0 GB KV @ 100K) with grounded search/RAG and abstention."
        : "Qwen 4 35B-A3B class or Agnes 3.1 Flash GGUF with --n-cpu-moe 30 and per_layer_token_embd.weight=CPU (~11.3 GB RAM).";
    recommendedKvQuant = isExactQuote || isFactual ? "fp16_or_verified_q8_0" : "q8_0";
    kvOffloadRule =
      "Check ollama ps GPU residency; keep >= 32 GB system RAM if pinning MoE lookup tables while holding FLM-05 >= 1 GiB free OS RAM.";
    if (workload === "agentic_coding" || isLong1M) {
      warnings.push(...AGNES_WARNINGS);
    }
    if (isLong1M) {
      warnings.push("Fitting != Remembering: 795K on 16 GB degraded recall depth; summarize periodically.");
    }
  } else if (tier === "24gb") {
    lastKvOptInAllowed = isLong1M;
    recommendedStrategy = isSwarmWorkload
      ? "8-16x 3B-8B Q4_K_M shared-prefix swarm (patched Blood >= 0.0.30 opt-in) for parallel page/transcript extraction."
      : workload === "agentic_coding"
        ? "Qwen 4 35B-A3B (low hallucination) or Agnes 3.1 Flash GGUF w/ --n-cpu-moe 10 (coding loops), or Glimmer 1.5 (1.4 GB KV @ 100K)."
        : "Qwen 4 35B-A3B (~2.0 GB KV @ 100K) or Glimmer 1.5 (1.4 GB KV @ 100K).";
    recommendedKvQuant = isExactQuote || isFactual ? "fp16_or_verified_q8_0" : "q8_0";
    kvOffloadRule = isLong1M
      ? "Prefer FP16/Q8_0 first; enable opt-in LastKV only when 100K -> 1M truly exceeds 24 GB VRAM."
      : "FP16/Q8_0 fits comfortably at 100K+ on hybrid architectures; no lossy helper needed.";
    if (workload === "agentic_coding") {
      warnings.push(...AGNES_WARNINGS);
    }
    if (isLong1M) {
      warnings.push(LASTKV_OPT_IN_WARNING);
    }
  } else {
    // 48gb_plus
    lastKvOptInAllowed = isLong1M;
    recommendedLane = isSwarmWorkload ? "shared_prefix_multi_agent_swarm" : "fast_single_chat";
    recommendedStrategy = isSwarmWorkload
      ? "16-64 agent shared-prefix GQA batching (homogeneous Dory 2.0 k-pools; patched Blood >= 0.0.30 opt-in)."
      : "Fast Single-Chat llama.cpp/native lane for dense Qwen3-32B; Qwen 4 35B-A3B or Glimmer 1.5 for 100K+ QA/coding.";
    recommendedKvQuant = isExactQuote || isFactual ? "bf16" : "q8_0";
    kvOffloadRule = isLong1M
      ? "Use StrideKV s=2 for batched long-ctx; LastKV remains opt-in only with 1.81x-2.50x prefill warning."
      : "Keep homogeneous Dory 2.0 k-pools (never mix k=1 and k=4: 173 -> 67 tok/s).";
    if (isLong1M) {
      warnings.push(LASTKV_OPT_IN_WARNING);
    }
    if (isSwarmWorkload) {
      warnings.push("GGUF prefix-sharing caps at 16 agents per wave (64 agents = 4 waves).");
    }
  }

  if (isExactQuote) {
    warnings.push(
      "Exact-quote RAG: disable lossy KV compression and re-read exact file/source spans from disk before patching.",
    );
  }
  if (isFactual) {
    warnings.push(
      `Calibration: Qwen 4 100-Q audit ${QWEN4_FACTUAL_AUDIT.right}/${QWEN4_FACTUAL_AUDIT.wrong}/${QWEN4_FACTUAL_AUDIT.abstained} (right/wrong/abstained) vs Agnes ${AGNES_FACTUAL_AUDIT.right}/${AGNES_FACTUAL_AUDIT.wrong}/${AGNES_FACTUAL_AUDIT.abstained}; always ground facts.`,
    );
  }

  return {
    schema: KV_ADVISOR_SCHEMA,
    tier,
    tierLabel: TIER_LABELS[tier],
    workload,
    workloadLabel: WORKLOAD_LABELS[workload],
    recommendedLane,
    recommendedStrategy,
    recommendedKvQuant,
    kvOffloadRule,
    modelUpgradeFirstAdvice: MODEL_UPGRADE_FIRST_ADVICE,
    minFreeOsRamBytes: MIN_FREE_OS_RAM_BYTES,
    lastKvOptInAllowed,
    lastKvDefaultEnabled: false,
    lastKvPenaltyRange: LASTKV_PREFILL_PENALTY_RANGE,
    strideKvNote: STRIDEKV_HONEST_NOTE,
    warnings: Object.freeze(warnings),
    renderMode: "plain_text_only",
  };
}

/** Returns all 35 (`5 x 7`) Hardware / KV Advisor recommendations cleanly. */
export function buildHardwareKvMatrix(): readonly HardwareKvRecommendation[] {
  const out: HardwareKvRecommendation[] = [];
  for (const tier of MEMORY_TIER_CHOICES) {
    for (const workload of ADVISOR_WORKLOAD_CHOICES) {
      out.push(getHardwareKvRecommendation(tier.id, workload.id));
    }
  }
  return Object.freeze(out);
}

/** Evaluates a concrete Hardware / KV Advisor request, enforcing hard refusal & warning gates. */
export function evaluateHardwareKvAdvisor(input: HardwareKvAdvisorInput): HardwareKvAdvisorEvaluation {
  const base = getHardwareKvRecommendation(input.tier, input.workload);
  const selectedKvQuant: KvQuantMode =
    input.requestedKvQuant ?? (base.recommendedKvQuant === "fp16_or_verified_q8_0" ? "fp16" : base.recommendedKvQuant);
  const activeWarnings: string[] = [...base.warnings];
  const modelName = (input.requestedModelFamily ?? "").toLowerCase();

  if (selectedKvQuant === "kvbits") {
    throw new DualLaneAdvisorError("kvbits_quarantined_non_osi", QUARANTINED_KVBITS_WARNING);
  }
  if (selectedKvQuant === "q4_0" && input.qatVerified !== true) {
    throw new DualLaneAdvisorError("non_qat_q4_0_refused", NON_QAT_Q4_WARNING);
  }
  if (input.usePythonModelPlugin === true) {
    throw new DualLaneAdvisorError(
      "python_model_plugin_cwe94_refused",
      "Refusing custom Python model loading plugin (CWE-94); use trusted verified GGUF weights instead.",
    );
  }

  const wantsLastKv = input.enableLastKv === true || selectedKvQuant === "lastkv";
  if (wantsLastKv && input.lastKvOptInConfirmed !== true) {
    throw new DualLaneAdvisorError("lastkv_opt_in_required", LASTKV_OPT_IN_WARNING);
  }
  if (wantsLastKv && !activeWarnings.includes(LASTKV_OPT_IN_WARNING)) {
    activeWarnings.push(LASTKV_OPT_IN_WARNING);
  }

  const isGemma4 = /\bgemma[\s_-]*4(?![0-9])/.test(modelName);
  const isAgnes = modelName.includes("agnes");
  let safeToProceed = true;

  if (isGemma4 && selectedKvQuant === "q8_0") {
    safeToProceed = false;
    activeWarnings.push("ACTIVE REFUSAL/GUARD: " + GEMMA4_Q8_DRIFT_WARNING);
  }
  if (isAgnes) {
    for (const w of AGNES_WARNINGS) {
      if (!activeWarnings.includes(w)) activeWarnings.push(w);
    }
  }
  if (input.contextTokens !== undefined) {
    if (!Number.isInteger(input.contextTokens) || input.contextTokens <= 0) {
      throw new DualLaneAdvisorError("invalid_context_tokens", "contextTokens must be a positive integer.");
    }
    if (input.contextTokens >= RECALL_DEGRADATION_CTX_THRESHOLD) {
      activeWarnings.push(
        `Context ${input.contextTokens} >= ${RECALL_DEGRADATION_CTX_THRESHOLD}: fitting != remembering; summarize periodically and re-read exact file spans from disk before editing.`,
      );
    }
  }

  let fourBuckets: FourBucketEvaluation | null = null;
  if (input.kvBuckets !== undefined) {
    fourBuckets = checkFlm05AndFourBuckets(
      input.kvBuckets,
      input.totalOsRamBytes,
      input.projectedOsRamUsedBytes,
    );
    activeWarnings.push(...fourBuckets.warnings);
    if (!fourBuckets.flm05Ok) {
      safeToProceed = false;
      if (input.enforceFlm05 !== false) {
        throw new DualLaneAdvisorError(
          "flm05_ram_floor_violated",
          `FLM-05 requires >= 1 GiB (${MIN_FREE_OS_RAM_BYTES} B) free OS RAM.`,
        );
      }
    }
  } else if (input.totalOsRamBytes !== undefined || input.projectedOsRamUsedBytes !== undefined) {
    fourBuckets = checkFlm05AndFourBuckets(
      {
        weightsBytes: 0,
        ssmLinearStateBytes: 0,
        activeHotDecodeKvBytes: 0,
        coldSsdBytes: 0,
      },
      input.totalOsRamBytes,
      input.projectedOsRamUsedBytes,
    );
    activeWarnings.push(...fourBuckets.warnings);
    if (!fourBuckets.flm05Ok) {
      safeToProceed = false;
      if (input.enforceFlm05 !== false) {
        throw new DualLaneAdvisorError(
          "flm05_ram_floor_violated",
          `FLM-05 requires >= 1 GiB (${MIN_FREE_OS_RAM_BYTES} B) free OS RAM.`,
        );
      }
    }
  }

  return {
    ...base,
    selectedKvQuant,
    lastKvEnabled: wantsLastKv,
    safeToProceed,
    fourBuckets,
    activeWarnings: Object.freeze(activeWarnings),
  };
}

/** Validates every template entry in a starter-pack catalog against SPDX, provenance, and opt-in rules. */
export function validateStarterPackCatalog(
  entries: readonly StarterPackTemplate[],
): { ok: boolean; violations: readonly string[] } {
  const violations: string[] = [];
  const seenIds = new Set<string>();
  for (const entry of entries) {
    if (entry.id.trim().length === 0) violations.push("empty_template_id");
    if (seenIds.has(entry.id)) violations.push(`duplicate_template_id:${entry.id}`);
    seenIds.add(entry.id);

    if (entry.default_enabled !== false) violations.push(`must_default_disabled:${entry.id}`);
    if (entry.autoDownload !== false) violations.push(`auto_download_forbidden:${entry.id}`);
    if (entry.autoShellExec !== false) violations.push(`auto_shell_exec_forbidden:${entry.id}`);
    if (entry.requiresNti69Approval !== true) violations.push(`nti69_required:${entry.id}`);
    if (!ALLOWED_STARTER_PACK_SPDX.includes(entry.spdxLicense)) {
      violations.push(`disallowed_spdx:${entry.id}:${String(entry.spdxLicense)}`);
    }
    if (!GITHUB_REPO_URL_RE.test(entry.sourceUrl)) {
      violations.push(`invalid_source_url:${entry.id}`);
    }
    if (!entry.sourceUrl.endsWith(`/${entry.sourceRepo}`)) {
      violations.push(`source_url_repo_mismatch:${entry.id}`);
    }
    if (entry.provenanceBadge.trim().length === 0) {
      violations.push(`missing_provenance_badge:${entry.id}`);
    }
    if (MARKUP_HINT_RE.test(entry.title) || MARKUP_HINT_RE.test(entry.summary)) {
      violations.push(`markup_disallowed:${entry.id}`);
    }
    for (const line of entry.promptOutline) {
      if (MARKUP_HINT_RE.test(line)) violations.push(`markup_disallowed_outline:${entry.id}`);
    }
  }
  return { ok: violations.length === 0, violations: Object.freeze(violations) };
}

/**
 * Fail-closed gate for activating, downloading, or executing anything from the
 * opt-in starter-pack catalog. Guarantees zero auto-download and zero shell exec
 * without explicit user opt-in and valid, unexpired NTI-69 raw-action-first proof.
 */
export function authorizeStarterPackAction(
  request: StarterPackActivationRequest,
  catalog: readonly StarterPackTemplate[] = STARTER_PACK_TEMPLATES,
): StarterPackActivationResult {
  const template = catalog.find((item) => item.id === request.templateId);
  if (template === undefined) {
    throw new DualLaneAdvisorError(
      "starter_pack_not_found",
      `Unknown starter-pack template: ${request.templateId}`,
    );
  }
  if (!ALLOWED_STARTER_PACK_SPDX.includes(template.spdxLicense)) {
    throw new DualLaneAdvisorError(
      "starter_pack_disallowed_spdx",
      `Template ${template.id} carries disallowed license ${String(template.spdxLicense)}.`,
    );
  }

  if (request.action === "preview") {
    return {
      ok: true,
      templateId: template.id,
      action: "preview",
      spdxLicense: template.spdxLicense,
      sourceUrl: template.sourceUrl,
      autoDownload: false,
      autoShellExec: false,
      nti69Verified: false,
      renderMode: "plain_text_only",
    };
  }

  if (request.explicitOptIn !== true) {
    throw new DualLaneAdvisorError(
      "starter_pack_opt_in_required",
      `Template ${template.id} is default_enabled: false and requires explicit user opt-in.`,
    );
  }

  const proof = request.nti69Approval;
  if (proof === undefined || proof === null) {
    throw new DualLaneAdvisorError(
      "nti69_approval_required",
      `Action ${request.action} on ${template.id} requires NTI-69 raw-action-first approval.`,
    );
  }
  if (proof.rawActionFirst !== true) {
    throw new DualLaneAdvisorError(
      "raw_action_must_be_displayed_first",
      "NTI-69 approval proof must display raw action first.",
    );
  }
  if (proof.nonce.trim().length === 0) {
    throw new DualLaneAdvisorError("nonce_required", "NTI-69 approval nonce is required.");
  }
  if (!HEX_64_RE.test(proof.actionSha256)) {
    throw new DualLaneAdvisorError(
      "invalid_action_digest",
      "NTI-69 action SHA-256 digest must be 64 hex characters.",
    );
  }
  if (!Number.isFinite(proof.expiresAtEpochS) || !Number.isFinite(proof.nowEpochS)) {
    throw new DualLaneAdvisorError("invalid_timestamp", "NTI-69 timestamps must be finite.");
  }
  if (proof.expiresAtEpochS <= proof.nowEpochS) {
    throw new DualLaneAdvisorError("approval_expired", "NTI-69 approval proof has expired.");
  }

  return {
    ok: true,
    templateId: template.id,
    action: request.action,
    spdxLicense: template.spdxLicense,
    sourceUrl: template.sourceUrl,
    autoDownload: false,
    autoShellExec: false,
    nti69Verified: true,
    renderMode: "plain_text_only",
  };
}

/** Exposes picker-first UI metadata (`CCR-3`, zero CLI-only switches). */
export function getDualLaneAdvisorPickerModel() {
  return Object.freeze({
    schema: DUAL_LANE_SCHEMA,
    renderMode: "plain_text_only" as const,
    defaultLaneId: "fast_single_chat" as const,
    lanes: DUAL_LANE_OPTIONS,
    memoryTiers: MEMORY_TIER_CHOICES,
    workloads: ADVISOR_WORKLOAD_CHOICES,
    kvQuants: KV_QUANT_CHOICES,
    starterPacks: STARTER_PACK_TEMPLATES,
    starterPackExclusions: STARTER_PACK_EXCLUSIONS,
  });
}
