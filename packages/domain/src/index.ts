// @kairos/domain: M8's identity spine (outline 1.3). Stable IDs, one task per agent, provider
// identity apart from process identity, runtime generations, and the three state machines.
export const packageName = "@kairos/domain";

/** File URL of the storage handler module; pass it in openStorage's `handlerModules`. */
export const DOMAIN_HANDLER_MODULE = new URL("./module.js", import.meta.url).href;

export { DOMAIN_CODES, DomainError, refuse, type DomainCode } from "./errors.js";
export { TASK_KEY_PATTERN, UUID_V7_PATTERN, isAbsolutePath, isId, mintTaskKey } from "./ids.js";
export { HASH_CHUNK_BYTES, resolveArtifact, type ArtifactRef, type ArtifactRoots, type RefusedArtifact, type ResolveArtifactHooks, type ResolvedArtifact } from "./artifacts.js";
export { openReadNoFollowSync } from "./open-no-follow.js"; // KWB-08; Node only
export { replaceFile, replaceFileSync } from "./replace-file.js"; // KWB-08; Node only
export * from "./states.js";
export { APP_PROJECT_ID, APP_PROJECT_NAME, GITHUB_LOGIN, githubRepositoryName, githubSignInCommand, isAppProject, TASK_PREFIX_INPUT } from "./project-rules.js"; // KAI-110 lane 3, KAI-187
export { PROJECT_UPDATE_MESSAGES, updateProject, type ProjectRekey, type ProjectUpdateResult } from "./project-update.js"; // KAI-156 lane F
export { aliasesOf, canonicalKeyColumn, formerPrefixes, keyInUse, nextProjectTaskKey, prefixHolder, prefixTakenElsewhere, taskKeyAliasesExist, taskRowByKey, taskRowsByKeys } from "./task-keys.js"; // KAI-156 lane F
export {
  addProjectRepository,
  applyRuntimeTrigger,
  bindProviderIdentity,
  createLaunchIntent,
  createProject,
  createTask,
  getAgent,
  getProject,
  getSession,
  getTask,
  isTaskPriority,
  PROJECT_SETUP_MESSAGES, // KAI-110 lane 3
  reportStage,
  resumeSession,
  setupProject, // KAI-110 lane 3
  TASK_PRIORITIES,
  TASK_SUMMARY_MAX,
  taskView,
  transitionSession,
  updateTask,
  type AgentRow,
  type AssignWorkspace,
  type LaunchIntent,
  type ProjectRow,
  type SessionRow,
  type StageArtifact,
  type TaskPriority,
  type TaskRow,
  type TaskView,
  type TransitionResult,
  type TriggerInfo,
} from "./identity.js";
export {
  INBOX_PROJECT_NAME,
  PLACEMENT_REASONS,
  PLACEMENT_STATUSES,
  decidePlacement,
  nextTaskKey,
  normalizeRemote,
  placementMatchScope,
  promptTickets,
  resolvePlacement,
  taskPrefixFor,
  titleFromPrompt,
  type CwdRepository,
  type MatchScope,
  type PlacementDecision,
  type PlacementInput,
  type PlacementReason,
  type PlacementRepository,
  type PlacementStatus,
} from "./placement.js";
export { agentView, queries, type AgentView } from "./queries.js";
export { AGENT_DESCRIPTION_MAX, AGENT_TITLE_MAX, agentLabel } from "./agent-label.js";
export { AGENT_RESOLUTIONS, updateAgent, type AgentResolution } from "./agent-update.js";
export { setAgentActivity } from "./agent-activity.js";
export { AGENT_ROLES, AGENT_ROLE_SOURCES, isAgentRole, type AgentRole, type AgentRoleSource, type OwedRoleNotice, type RoleAgent, type RoleNotice } from "./agent-role.js";
export { AGENT_ACTIVITY_MAX, LAUNCH_LABEL_MAX, activityText, launchLabels, type LaunchLabels } from "./agent-fields.js";
export * from "./agent-permissions.js";
export { handlers } from "./module.js";
export { traceToTask, type TraceClass, type TraceFailure, type TraceReport } from "./trace.js";
export type { CommandMetaView, DomainQueryDb, DomainTx } from "./tx.js";
// Outline 1.6: ranked, expiring status observations and the completion contract (M8 sections 8 and 9).
export * from "./status/index.js";
// Outline 1.9: attention records (M20) and the one status formatter every surface calls (M20 section 7 rule 7).
export * from "./attention/index.js";
export * from "./format-status.js";
export * from "./notifications.js"; // KAI-118: M20 device delivery
