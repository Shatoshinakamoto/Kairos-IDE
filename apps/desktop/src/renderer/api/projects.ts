// KAI-110 lane 3: the project wizard's API (project.discover, project.github_check, project.validate,
// project.setup, project.choose_path) and its pure rules, ported from Focus Queue's
// ProjectCreationWizard.swift and ProjectSetupDraft, so tests can gate each step without a DOM.
// The naming rules come from @kairos/domain/project-rules, which kairosd uses too.
import { githubRepositoryName, githubSignInCommand, normalizeRemote, TASK_PREFIX_INPUT } from "@kairos/domain/project-rules";
import type { KairosBridge } from "../bridge.js";
import { asCommandError } from "../commands.js";
import { uuidv7 } from "../uuid.js";

// ---------------------------------------------------------------- the draft

export type FolderMode = "new" | "existing";
export type ProjectDraft = {
  project_id: string;
  name: string;
  task_prefix: string;
  folder_mode: FolderMode;
  folder_path: string;
  new_folder_name: string;
  repository_path: string;
  remote: string;
  create_repository: boolean;
  repository_name: string;
  purpose: string;
  audience: string;
  success_criteria: string;
  documents: string[];
  create_prd: boolean;
  enable_development_process: boolean;
  planning_guidelines: boolean;
};

/** Focus Queue's `ProjectSetupDraft()`, plus the Review step's process flags (development on, guidelines off). */
export function newProjectDraft(projectId: string = uuidv7()): ProjectDraft {
  return {
    project_id: projectId, name: "", task_prefix: "", folder_mode: "existing", folder_path: "", new_folder_name: "", repository_path: "",
    remote: "", create_repository: false, repository_name: "", purpose: "", audience: "", success_criteria: "", documents: [], create_prd: false,
    enable_development_process: true, planning_guidelines: false,
  };
}

export const WIZARD_STEPS = ["folder", "repository", "purpose", "documentation", "review"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];
export const STEP_TITLES: Readonly<Record<WizardStep, string>> = { folder: "Project", repository: "Repository", purpose: "Purpose", documentation: "Documents", review: "Review" };
/** KAI-194: creating a GitHub repository is chosen on the Project step, so the Repository step drops out. */
export const wizardSteps = (draft: Pick<ProjectDraft, "create_repository">): WizardStep[] =>
  WIZARD_STEPS.filter((step) => !(draft.create_repository && step === "repository"));
export const stepNumber = (step: WizardStep, draft: Pick<ProjectDraft, "create_repository"> = { create_repository: false }) => wizardSteps(draft).indexOf(step) + 1;

export type Remote = { name: string; url: string };
export type Discovery = { repository_path?: string | null; remotes: Remote[]; suggested_remote?: Remote | null; documents: string[] };
export type GitHubCheck = { full_name: string; url: string; is_available: boolean };
export type GitHubStatus = { account?: string; check?: GitHubCheck; error?: { code: string; message: string } };

// ---------------------------------------------------------------- Focus Queue's rules

export const hasValidTaskPrefix = (draft: Pick<ProjectDraft, "task_prefix">) => TASK_PREFIX_INPUT.test(draft.task_prefix);

/** Focus Queue's `normalizedRemote`, `githubRepositoryName` and `githubSignInCommand`, the same functions kairosd uses. */
export { githubRepositoryName, githubSignInCommand, normalizeRemote as normalizedRemote };

/** The repository name the Create toggle suggests: the project name's letters and digits joined by "-". */
export const repositoryNameFrom = (name: string) => name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((part) => part !== "").join("-");

/** The folder a new repository is created in: its name without the owner (`me/garden` → `garden`), or "" while invalid. */
export const repositoryFolderName = (input: string) => githubRepositoryName(input)?.split("/").at(-1) ?? "";

/**
 * KAI-194: creating a GitHub repository always creates its folder, under the chosen parent and
 * named after the repository, so the wizard never pairs a new repository with a second folder choice.
 */
export function withCreateRepository(draft: ProjectDraft, on: boolean): ProjectDraft {
  if (!on) return { ...draft, create_repository: false };
  const name = draft.repository_name === "" ? (draft.remote === "" ? repositoryNameFrom(draft.name) : draft.remote) : draft.repository_name;
  return { ...draft, create_repository: true, remote: "", repository_path: "", folder_mode: "new", repository_name: name, new_folder_name: repositoryFolderName(name) };
}
export function withRepositoryName(draft: ProjectDraft, name: string): ProjectDraft {
  return { ...draft, repository_name: name, ...(draft.create_repository ? { new_folder_name: repositoryFolderName(name) } : {}) };
}
/** A project rename carries over to a repository name the user has not edited. */
export function withProjectName(draft: ProjectDraft, name: string): ProjectDraft {
  const follows = draft.create_repository && draft.repository_name === repositoryNameFrom(draft.name);
  return follows ? withRepositoryName({ ...draft, name }, repositoryNameFrom(name)) : { ...draft, name };
}

/** The folder the project works in (Focus Queue's `workingFolder`; the managed folder is kairosd's). */
export function workingFolder(draft: ProjectDraft): string {
  if (draft.folder_mode === "existing" || draft.folder_path === "") return draft.folder_path;
  return `${draft.folder_path.replace(/\/+$/, "")}/${draft.new_folder_name}`;
}

/**
 * A folder as Windows writes it: C:\code, C:/code or \\server\share. The protocol takes only paths with a
 * leading "/" until KWB-20. Without a word of its own such a folder kept its "Required" mark although the field
 * was filled in, and nothing said why Continue stayed grey.
 */
export const isWindowsPath = (path: string): boolean => /^(?:[A-Za-z]:|\\\\)/.test(path.trim());
export const WINDOWS_FOLDER = "Kairos cannot use a Windows folder for a project yet. A later version will.";

/** What the repository step's GitHub check is for; a change re-runs the check (Focus Queue's `githubCheckInput`). */
export type GitHubCheckInput = { directory: string; repository: string; create: boolean; refresh: number };
export function githubCheckInput(step: WizardStep, draft: ProjectDraft, refresh: number): GitHubCheckInput | null {
  if (step === "folder" && draft.create_repository) {
    return draft.folder_path.startsWith("/") ? { directory: draft.folder_path, repository: draft.repository_name, create: true, refresh } : null;
  }
  if (step !== "repository") return null;
  return { directory: draft.folder_path, repository: draft.create_repository ? draft.repository_name : draft.remote, create: draft.create_repository, refresh };
}
export const sameInput = (a: GitHubCheckInput | null, b: GitHubCheckInput | null) =>
  a !== null && b !== null && a.directory === b.directory && a.repository === b.repository && a.create === b.create && a.refresh === b.refresh;

/** The repository step's checked state: the check, and the input it answered. */
export type GitHubState = { account: string | null; check: GitHubCheck | null; error: string | null; checking: boolean; checked: GitHubCheckInput | null };
export const GITHUB_IDLE: GitHubState = { account: null, check: null, error: null, checking: false, checked: null };

/** Focus Queue's `canContinue`, per step. */
export function canContinue(step: WizardStep, draft: ProjectDraft, github: GitHubState, input: GitHubCheckInput | null): boolean {
  switch (step) {
    case "folder": {
      const filled = draft.name.trim() !== "" && hasValidTaskPrefix(draft) && draft.folder_path.startsWith("/");
      if (draft.create_repository) {
        return filled && draft.folder_mode === "new" && draft.new_folder_name !== ""
          && github.check?.is_available === true && sameInput(github.checked, input);
      }
      return filled && (draft.folder_mode === "existing" || draft.new_folder_name !== "");
    }
    case "repository":
      return draft.create_repository
        ? github.check?.is_available === true && sameInput(github.checked, input)
        : draft.remote === "" || normalizeRemote(draft.remote) !== null;
    case "purpose":
      return draft.purpose.trim() !== "";
    case "documentation":
    case "review":
      return true;
  }
}

/** Focus Queue's step 1 duplicate check against the projects already listed. */
export const PREFIX_IN_USE = "This project name or task prefix is already in use. Choose a unique name and prefix.";
export function nameOrPrefixInUse(draft: ProjectDraft, projects: readonly { name: string; task_prefix?: string | null }[]): boolean {
  const name = draft.name.trim().toLowerCase();
  const prefix = draft.task_prefix.toUpperCase();
  return projects.some((p) => p.name.toLowerCase() === name || (p.task_prefix ?? null) === prefix);
}

/** Focus Queue's `resetDiscovery`: a new folder forgets what the old one suggested. */
export function resetDiscovery(draft: ProjectDraft): ProjectDraft {
  return { ...draft, repository_path: "", remote: "", create_repository: false, documents: [] };
}

/** The documents step's candidates: discovered and added files, deduplicated, sorted by path. */
export const documentCandidates = (discovery: Discovery | null, draft: ProjectDraft) => [...new Set([...(discovery?.documents ?? []), ...draft.documents])].sort();

/** The Review step's rows, in Focus Queue's order and words. */
export function reviewRows(draft: ProjectDraft): { label: string; value: string }[] {
  return [
    { label: "Task IDs", value: `${draft.task_prefix.toUpperCase()}-###` },
    { label: "Folder", value: workingFolder(draft) },
    { label: "Repository", value: draft.create_repository ? `Create ${draft.repository_name} (private)` : draft.remote === "" ? "None" : draft.remote },
  ];
}
export const documentationSummary = (draft: ProjectDraft) => `${draft.documents.length} selected file(s)${draft.create_prd ? " + PRD starter if needed" : ""}`;

/** The GitHub status line for a finished check (Focus Queue's `githubStatus`), or null for none. */
export function checkMessage(draft: ProjectDraft, check: GitHubCheck): { text: string; warning: boolean; offerExisting: boolean } {
  if (draft.create_repository && !check.is_available) {
    return { text: `${check.full_name} already exists. Choose another name or use the existing repository.`, warning: true, offerExisting: true };
  }
  const text = check.is_available
    ? (draft.create_repository ? `No repository found: ${check.full_name}. GitHub confirms availability during creation.` : "Repository not found or not accessible to this account. Check the URL and permissions.")
    : `Repository found: ${check.full_name}`;
  return { text, warning: check.is_available && !draft.create_repository, offerExisting: false };
}

/** Whether the wizard asks GitHub about the repository field (Focus Queue's `checkGitHub`). */
export function checksRepository(input: GitHubCheckInput): boolean {
  const isGitHubURL = normalizeRemote(input.repository)?.startsWith("github.com/") === true;
  return input.repository !== "" && (input.create || isGitHubURL) && githubRepositoryName(input.repository) !== null;
}

// ---------------------------------------------------------------- KSP

/** A refusal's Focus Queue text, without the code prefix; with the draft kairosd left, when it sent one. */
export type SetupFailure = { message: string; draft: ProjectDraft | null };
const failure = (error: unknown): SetupFailure => {
  const e = asCommandError(error);
  const draft = e.details?.["draft"];
  return { message: e.message, draft: typeof draft === "object" && draft !== null ? draft as ProjectDraft : null };
};

export async function discoverFolder(bridge: KairosBridge, path: string): Promise<Discovery> {
  return (await bridge.ksp.call("project.discover", { path })) as unknown as Discovery;
}

export async function checkGitHub(bridge: KairosBridge, input: GitHubCheckInput): Promise<GitHubStatus> {
  return (await bridge.ksp.call("project.github_check", { directory: input.directory, repository: input.repository, create: input.create })) as GitHubStatus;
}

/** null when the draft passes; else Focus Queue's message. */
export async function validateDraft(bridge: KairosBridge, draft: ProjectDraft, scope: "folder" | "all"): Promise<string | null> {
  try {
    await bridge.ksp.call("project.validate", { draft, scope });
    return null;
  } catch (error) { return failure(error).message; }
}

/** project.choose_path; [] on cancel. Throws when no chooser is available (the typed field stays). */
export async function choosePath(bridge: KairosBridge, kind: "folder" | "documents", prompt: string): Promise<string[]> {
  return ((await bridge.ksp.call("project.choose_path", { kind, prompt })) as { paths: string[] }).paths;
}

/**
 * project.setup under one command_id (M15 section 6.5): a lost response or a retryable error retries
 * the same id; a refusal ends it with Focus Queue's text and the draft to retry with.
 */
export async function setUpProjectFromDraft(bridge: KairosBridge, draft: ProjectDraft, options: { mintId?: () => string; sleep?: (ms: number) => Promise<void>; attempts?: number } = {}):
  Promise<{ ok: true; projectId: string } | ({ ok: false } & SetupFailure)> {
  const commandId = (options.mintId ?? uuidv7)();
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const attempts = options.attempts ?? 30;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const done = await bridge.ksp.call("project.setup", { command_id: commandId, draft: structuredClone(draft) });
      return { ok: true, projectId: String(done["project_id"]) };
    } catch (error) {
      const e = asCommandError(error);
      const transient = e.code === "E_IN_PROGRESS" || e.code === "E_DAEMON_UNAVAILABLE" || e.retryable;
      if (!transient || attempt >= attempts) return { ok: false, ...failure(error) };
      await sleep(1_000);
    }
  }
}
