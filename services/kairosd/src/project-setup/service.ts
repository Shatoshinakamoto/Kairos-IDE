// KAI-110 lane 3: the project wizard's backend, a port of Focus Queue's ProjectSetupService
// (ECCFocusQueue Sources/FocusQueueCore/ProjectSetup.swift and ProjectSetupGitHub.swift).
// Behavior, limits and user-facing text follow Focus Queue; Kairos differences:
//   - the draft travels as KSP snake_case (`folder_mode`, `task_prefix`, ...);
//   - `<support>` is Kairos's support folder, and the project row is written by kairosd's
//     `project.setup` storage command after this file's effects (register.ts);
//   - `gh` runs through @kairos/git's Gh (packages/git/src/gh.ts), whose stderr is redacted;
//   - dashboard.json is not written: Kairos's context layer creates and regenerates it.
// Every process runs through `Runner`, so tests stub `gh` and `git` (Focus Queue's ProcessRunning).
import { execFile } from "node:child_process";
import { constants as FS, lstatSync, realpathSync } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { openNoFollow } from "@kairos/context";
import { GITHUB_LOGIN as LOGIN, githubRepositoryName, githubSignInCommand, normalizeRemote, PROJECT_SETUP_MESSAGES, TASK_PREFIX_INPUT } from "@kairos/domain";
import { Gh, gitChildEnvironment, nativePath } from "@kairos/git";

// ---------------------------------------------------------------- processes

export interface RunSpec { executable: string; args: readonly string[]; cwd: string; env?: Record<string, string>; timeoutMs: number }
export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export type Runner = (spec: RunSpec) => Promise<RunResult>;
const succeeded = (r: RunResult) => r.code === 0 && !r.timedOut;

/** The real runner: `gh` through @kairos/git's Gh (quiet env, redacted stderr), anything else through execFile. */
export function defaultRunner(options: { ghPath: string | null; env: Record<string, string | undefined> }): Runner {
  const base = gitChildEnvironment(options.env, {}, null);
  return (spec) => {
    if (options.ghPath !== null && spec.executable === options.ghPath) {
      return new Gh({ ghPath: options.ghPath, env: { ...base, ...spec.env }, timeoutMs: spec.timeoutMs })
        .run([...spec.args], { cwd: spec.cwd })
        .catch((error: Error) => ({ code: null, stdout: "", stderr: error.message, timedOut: false }));
    }
    return new Promise((done) => {
      execFile(spec.executable, [...spec.args], { cwd: spec.cwd, env: { ...base, ...spec.env }, timeout: spec.timeoutMs, killSignal: "SIGTERM", maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
        if (error === null) { done({ code: 0, stdout, stderr, timedOut: false }); return; }
        const e = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string | null };
        done({ code: typeof e.code === "number" ? e.code : null, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), timedOut: e.killed === true && e.signal === "SIGTERM" });
      });
    });
  };
}

// ---------------------------------------------------------------- the draft

export type FolderMode = "new" | "existing";
/** Focus Queue's ProjectSetupDraft on the wire, plus Kairos's development flags. */
export interface ProjectSetupDraft {
  /** Focus Queue's `draft.id`: the project's ID, minted once per wizard so a retry reuses its folder. */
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
}

export const DRAFT_DEFAULTS: Omit<ProjectSetupDraft, "project_id"> = {
  name: "", task_prefix: "", folder_mode: "existing", folder_path: "", new_folder_name: "", repository_path: "",
  remote: "", create_repository: false, repository_name: "", purpose: "", audience: "", success_criteria: "",
  documents: [], create_prd: false, enable_development_process: true, planning_guidelines: false,
};

export const hasValidTaskPrefix = (draft: Pick<ProjectSetupDraft, "task_prefix">) => TASK_PREFIX_INPUT.test(draft.task_prefix);

/** Focus Queue's `workingFolder(supportDirectory:)`. */
export function workingFolder(draft: ProjectSetupDraft, support: string): string {
  if (draft.folder_mode === "existing") return draft.folder_path;
  if (draft.folder_path !== "") return join(draft.folder_path, draft.new_folder_name);
  return join(support, "projects", draft.project_id, "workspace");
}

export const projectDirectory = (support: string, projectId: string) => join(support, "projects", projectId);

// ---------------------------------------------------------------- Focus Queue's text

/** A refusal with Focus Queue's user-facing message. `code` sorts it for the KSP error. */
export class ProjectSetupError extends Error {
  readonly code: string;
  constructor(message: string, code = "invalid") { super(message); this.code = code; }
}
const fail = (message: string, code?: string): never => { throw new ProjectSetupError(message, code); };

export const SETUP_TEXT = {
  ...PROJECT_SETUP_MESSAGES,
  purpose: "Describe the project's purpose before continuing.",
  catalog: "Projects need unique IDs and task prefixes, a name, and an optional absolute repository folder.",
  invalidWorkspace: "Choose an existing workspace folder.",
  redirected: "Project setup storage is redirected. Choose a different folder.",
  createWithRemote: "Choose an existing repository URL or create a new repository.",
  repositoryName: "Enter a repository name, optionally prefixed with owner/.",
  ghUnavailable: "Install GitHub CLI and run gh auth login, or use an existing repository URL.",
  folderName: "Enter a new folder name without slashes, colons, or surrounding spaces.",
  folderTaken: (name: string) => `A folder or file named ${name} already exists here. Choose another name or uncheck Create new folder.`,
  parentNotWritable: "The selected parent folder is not writable. Choose another location.",
  insideRepository: "This folder is inside another repository. Choose that repository's root or a separate folder.",
  hasRemotes: "This folder already has Git remotes. Use an existing URL or choose a separate folder.",
  mkdirFailed: "The new working folder could not be created. Check that its name is unused and the parent folder is writable.",
  createFailed: (reason: "timed out" | "failed", stderr: string) => `GitHub repository creation ${reason}. ${stderr} Check GitHub before retrying, or enter its URL.`,
  urlUnreadable: "GitHub created the repository but its URL could not be read. Enter its URL to finish setup.",
  redirectedDocument: (name: string) => `Project setup found a redirected ${name}. Choose a new project setup.`,
  existingDocument: (name: string) => `Project setup found an existing ${name}. Keep that document and choose a new project setup.`,
  gitTimeout: "Git discovery timed out. Check the selected folder and retry.",
  gitInit: "Git could not initialize this project folder.",
  invalidRemote: (name: string) => `Invalid repository URL for ${name}.`,
  document: (name: string) => `Choose a Markdown, text, or PDF document smaller than 10 MB: ${name}`,
  documentsTotal: "Choose less than 40 MB of project documentation.",
  documentName: (name: string) => `Two documents share the name ${name}. Select one copy or rename the source.`,
} as const;

/** ProjectSetupGitHub.swift ProjectGitHubError, its cases and text. */
export const GITHUB_TEXT = {
  cli_missing: "Install GitHub CLI, then sign in with gh auth login --hostname github.com.",
  sign_in_required: "GitHub sign-in required. Run gh auth login --hostname github.com, then check again.",
  repository_exists: (name: string) => `The GitHub repository ${name} already exists. Use its URL or choose another name.`,
  check_failed: (reason: string) => `Could not check GitHub: ${reason}`,
} as const;
export class GitHubError extends ProjectSetupError {
  constructor(code: "cli_missing" | "sign_in_required" | "repository_exists" | "check_failed", message: string) { super(message, code); }
}
const checkFailed = (reason: string) => new GitHubError("check_failed", GITHUB_TEXT.check_failed(reason));

// ---------------------------------------------------------------- GitHub names

// githubRepositoryName and githubSignInCommand live in @kairos/domain/project-rules, shared with the renderer's wizard.
export { githubRepositoryName, githubSignInCommand };

export interface GitHubRepositoryCheck { full_name: string; url: string; is_available: boolean }

// ---------------------------------------------------------------- discovery

export interface Discovery {
  repository_path: string | null;
  remotes: { name: string; url: string }[];
  suggested_remote: { name: string; url: string } | null;
  documents: string[];
}

/** origin, else the first GitHub remote, else the first. */
export function suggestedRemote(remotes: Discovery["remotes"]): Discovery["suggested_remote"] {
  return remotes.find((r) => r.name === "origin")
    ?? remotes.find((r) => normalizeRemote(r.url)?.startsWith("github.com/") === true)
    ?? remotes[0] ?? null;
}

const DOCUMENT_EXTENSIONS = new Set(["md", "markdown", "txt", "pdf"]);
const DOCUMENT_FOLDERS = new Set(["docs", "documentation", "documents"]);
const extensionOf = (path: string) => extname(path).slice(1).toLowerCase();

/**
 * Focus Queue's `discoverDocuments(in:)`: Markdown, text and PDF files in the folder itself and
 * under a top-level docs, documentation or documents folder, at most 3 levels deep; hidden
 * entries and symlinks skipped; at most 100 found after 3,000 visits, 1,000 entries per folder.
 */
export async function discoverDocuments(root: string): Promise<string[]> {
  const found: string[] = [];
  let visited = 0;
  async function scan(directory: string, depth: number): Promise<void> {
    if (found.length >= 100 || visited >= 3000) return;
    let names: string[];
    try { names = (await readdir(directory)).filter((n) => !n.startsWith(".")); } catch { return; }
    // Foundation sorts lastPathComponent with String <, which compares Unicode scalars; so does this.
    names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names.slice(0, 1000)) {
      if (found.length >= 100 || visited >= 3000) break;
      visited += 1;
      const child = join(directory, name);
      let entry;
      try { entry = await lstat(child); } catch { continue; }
      if (entry.isSymbolicLink()) continue;
      if (entry.isFile() && DOCUMENT_EXTENSIONS.has(extensionOf(name))) found.push(child);
      else if (entry.isDirectory() && depth < 3 && (depth > 0 || DOCUMENT_FOLDERS.has(name.toLowerCase()))) await scan(child, depth + 1);
    }
  }
  await scan(root, 0);
  return found;
}

// ---------------------------------------------------------------- the service

export interface ExistingProject { name: string; task_prefix: string | null }

const isSymlink = async (path: string) => { try { return (await lstat(path)).isSymbolicLink(); } catch { return false; } };
const exists = async (path: string) => { try { await lstat(path); return true; } catch { return false; } };
const resolved = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };

export interface ProjectSetupOptions {
  support: string;
  runner: Runner;
  /** Absolute `gh`, or null when the GitHub CLI is not installed (Focus Queue's githubExecutable). */
  ghPath: string | null;
  gitPath: string;
}

/** The setup's outcome before kairosd writes the project row. */
export interface PreparedProject { project_dir: string; workspace_path: string; repository_path: string; remote: string | null }

export class ProjectSetupService {
  readonly #o: ProjectSetupOptions;
  constructor(options: ProjectSetupOptions) { this.#o = options; }
  get ghPath(): string | null { return this.#o.ghPath; }

  async #git(args: string[], cwd: string): Promise<string | null> {
    const result = await this.#o.runner({ executable: this.#o.gitPath, args, cwd, timeoutMs: 5_000 });
    if (result.timedOut) fail(SETUP_TEXT.gitTimeout);
    return succeeded(result) ? result.stdout.trim() : null;
  }

  /** The top folder of the repository around `cwd`, or null. Git writes "/" on Windows too; the rest of Kairos compares and shows the system's own spelling. */
  async #gitRoot(cwd: string): Promise<string | null> {
    const root = await this.#git(["rev-parse", "--show-toplevel"], cwd);
    return root === null ? null : nativePath(root);
  }

  /** Focus Queue's `validateFolder`: an existing absolute directory. */
  static async validateFolder(path: string): Promise<void> {
    let ok = false;
    try { ok = isAbsolute(path) && (await stat(path)).isDirectory(); } catch { ok = false; }
    if (!ok) fail(SETUP_TEXT.invalidWorkspace);
  }

  /** `project.discover`: Git root, remotes and documentation, without changing the folder. */
  async discover(folder: string): Promise<Discovery> {
    await ProjectSetupService.validateFolder(folder);
    const root = await this.#gitRoot(folder);
    const remotes: Discovery["remotes"] = [];
    if (root !== null) {
      const names = (await this.#git(["remote"], root)) ?? "";
      for (const name of names.split("\n").filter((n) => n !== "")) {
        const url = await this.#git(["remote", "get-url", "--", name], root);
        if (url !== null && normalizeRemote(url) !== null) remotes.push({ name, url });
      }
    }
    return { repository_path: root, remotes, suggested_remote: suggestedRemote(remotes), documents: await discoverDocuments(folder) };
  }

  /** Focus Queue's `validateWorkingFolder`: the folder step's checks. */
  async validateWorkingFolder(draft: ProjectSetupDraft): Promise<void> {
    if (draft.folder_mode === "existing") { await ProjectSetupService.validateFolder(draft.folder_path); return; }
    if (draft.folder_path === "") return; // A managed workspace under the project's support folder.
    await ProjectSetupService.validateFolder(draft.folder_path);
    const name = draft.new_folder_name;
    const control = [...name].some((c) => { const code = c.codePointAt(0)!; return code < 0x20 || (code >= 0x7f && code <= 0x9f); });
    // SECURITY: "\" is a slash on Windows, so "..\x" would make the folder outside the chosen one (CWE-22).
    if (name === "" || name !== name.trim() || name === "." || name === ".." || name.includes("/") || (process.platform === "win32" && name.includes("\\")) || name.includes(":") || control) {
      fail(SETUP_TEXT.folderName);
    }
    const target = workingFolder(draft, this.#o.support);
    if (await exists(target)) fail(SETUP_TEXT.folderTaken(name));
    try { await access(draft.folder_path, FS.W_OK); } catch { fail(SETUP_TEXT.parentNotWritable); }
  }

  /** Focus Queue's `validate`: every check before any write. */
  async validate(draft: ProjectSetupDraft, projects: readonly ExistingProject[]): Promise<void> {
    if (!hasValidTaskPrefix(draft)) fail(SETUP_TEXT.prefix);
    const name = draft.name.trim();
    if (name === "") fail(SETUP_TEXT.catalog);
    if (projects.some((p) => p.task_prefix !== null && p.task_prefix === draft.task_prefix.toUpperCase())) fail(SETUP_TEXT.inUse);
    if (draft.remote.trim() !== "" && normalizeRemote(draft.remote.trim()) === null) fail(SETUP_TEXT.invalidRemote(name));
    if (projects.some((p) => p.name.toLowerCase() === name.toLowerCase())) fail(SETUP_TEXT.name);
    if (draft.purpose.trim() === "") fail(SETUP_TEXT.purpose);
    await this.validateWorkingFolder(draft);
    if (draft.repository_path !== "") await ProjectSetupService.validateFolder(draft.repository_path);
    const directory = projectDirectory(this.#o.support, draft.project_id);
    for (const path of [dirname(directory), directory, resolve(workingFolder(draft, this.#o.support))]) {
      if (await isSymlink(path)) fail(SETUP_TEXT.redirected);
    }
    if (draft.create_repository) {
      if (draft.remote.trim() !== "") fail(SETUP_TEXT.createWithRemote);
      if (githubRepositoryName(draft.repository_name) === null) fail(SETUP_TEXT.repositoryName);
      if (this.#o.ghPath === null) fail(SETUP_TEXT.ghUnavailable);
    }
    await this.documentPayloads(draft);
  }

  /**
   * Focus Queue's `prepare`, up to the project row: folder, repository and documents. It updates
   * `draft` as it goes (folder made → existing, repository made → its remote), so a failed later
   * step can retry without making another folder or repository.
   */
  async prepare(draft: ProjectSetupDraft, projects: readonly ExistingProject[]): Promise<PreparedProject> {
    await this.validate(draft, projects);
    const support = this.#o.support;
    let workspace = workingFolder(draft, support);
    let repositoryToCreate: string | null = null;
    if (draft.create_repository) {
      // Refuse a changed folder or inherited parent repository before making a remote. A folder
      // made here gets its own repository below, so a parent repository does not block it (KAI-194).
      const checkDirectory = existingDirectory(workspace);
      const root = draft.folder_mode === "existing" ? await this.#gitRoot(checkDirectory) : null;
      if (root !== null) {
        if (resolved(root) !== resolved(workspace)) fail(SETUP_TEXT.insideRepository);
        if (((await this.#git(["remote"], root)) ?? "") !== "") fail(SETUP_TEXT.hasRemotes);
      }
      const account = await this.githubAccount(checkDirectory);
      const check = await this.checkGitHubRepository(draft.repository_name, account, checkDirectory);
      if (!check.is_available) throw new GitHubError("repository_exists", GITHUB_TEXT.repository_exists(check.full_name));
      repositoryToCreate = check.full_name;
    }
    if (draft.folder_mode === "new") {
      if (draft.folder_path === "") await mkdir(workspace, { recursive: true, mode: 0o700 });
      else {
        try { await mkdir(workspace, { mode: 0o700 }); } catch { fail(SETUP_TEXT.mkdirFailed); }
      }
      // A later failure can reuse the folder just made, without allowing a name collision the first time.
      draft.folder_mode = "existing";
      draft.folder_path = workspace;
      workspace = draft.folder_path;
    }
    if (repositoryToCreate !== null && this.#o.ghPath !== null) {
      // Never attach origin to an enclosing repository: the workspace must be its own root.
      const root = await this.#gitRoot(workspace);
      if (root === null || resolved(root) !== resolved(workspace)) {
        if ((await this.#git(["init"], workspace)) === null) fail(SETUP_TEXT.gitInit);
      }
      const created = await this.#o.runner({
        executable: this.#o.ghPath, cwd: workspace, timeoutMs: 60_000,
        args: ["repo", "create", repositoryToCreate, "--private", "--source", workspace, "--remote", "origin"],
        env: { GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" },
      });
      if (!succeeded(created)) fail(SETUP_TEXT.createFailed(created.timedOut ? "timed out" : "failed", created.stderr.trim()), "github_create_failed");
      const detected = await this.#git(["remote", "get-url", "origin"], workspace).catch(() => null);
      const reported = created.stdout.split(/\s+/).find((w) => w.startsWith("https://github.com/") && normalizeRemote(w) !== null) ?? null;
      const remote = detected ?? reported;
      if (remote === null) fail(SETUP_TEXT.urlUnreadable);
      draft.remote = remote!;
      draft.repository_path = workspace;
      draft.create_repository = false;
    }
    if (draft.repository_path === "") {
      const repository = await this.#gitRoot(workspace);
      if (repository !== null) draft.repository_path = repository;
    }
    const directory = projectDirectory(support, draft.project_id);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const payloads = await this.documentPayloads(draft);
    const name = draft.name.trim();
    const prefix = draft.task_prefix.trim().toUpperCase();
    const purpose = draft.purpose.split(/\r\n|\r|\n/).filter((line) => line !== "").join(" ");
    payloads.set("plan.md", Buffer.from(`# ${name}\n\n${purpose}\n\nTasks use \`${prefix}-###\` IDs.\n`));
    const remote = draft.remote.trim() === "" ? null : draft.remote.trim();
    const context = {
      audience: draft.audience,
      links: remote === null ? [] : [{ kind: "repository", label: "Main repository", url: remote }],
      purpose: draft.purpose,
      sourceDocuments: draft.documents,
      successCriteria: draft.success_criteria,
    };
    payloads.set("context.json", Buffer.from(JSON.stringify(context, null, 2)));
    if (draft.create_prd && !payloads.has("prd.md")) payloads.set("prd.md", Buffer.from(prdStarter(name, draft)));
    // Check all collisions before writing. Never replace authored documents on a retry.
    for (const [file, data] of payloads) {
      const target = join(directory, file);
      if (await isSymlink(target)) fail(SETUP_TEXT.redirectedDocument(file), "document_conflict");
      if (await exists(target) && !(await readFile(target)).equals(data)) fail(SETUP_TEXT.existingDocument(file), "document_conflict");
    }
    for (const [file, data] of payloads) {
      const target = join(directory, file);
      if (!(await exists(target))) await writeFile(target, data, { flag: "wx", mode: 0o600 });
    }
    // Project data starts empty; prompt extraction appends durable facts to it later, so it stays
    // out of the authored-document collision check above (Focus Queue's ensureData).
    const data = join(directory, "data.md");
    if (await isSymlink(data)) fail(SETUP_TEXT.redirectedDocument("data.md"), "document_conflict");
    if (!(await exists(data))) await writeFile(data, "", { flag: "wx", mode: 0o600 });
    return { project_dir: directory, workspace_path: workspace, repository_path: draft.repository_path, remote };
  }

  /** Focus Queue's `documentPayloads`: each selected document's copy name and bytes. */
  async documentPayloads(draft: ProjectSetupDraft): Promise<Map<string, Buffer>> {
    const payloads = new Map<string, Buffer>();
    let total = 0;
    for (const path of [...new Set(draft.documents)]) {
      const file = basename(path);
      const extension = extensionOf(path);
      let size = -1;
      try {
        const entry = lstatSync(path);
        if (entry.isFile()) size = entry.size;
      } catch { size = -1; }
      if (!isAbsolute(path) || size < 0 || !DOCUMENT_EXTENSIONS.has(extension) || size > 10_000_000) fail(SETUP_TEXT.document(file));
      total += size;
      if (total > 40_000_000) fail(SETUP_TEXT.documentsTotal);
      const base = basename(path, extname(path)).toLowerCase();
      let name = ["prd", "requirements", "product-requirements"].includes(base) && (extension === "md" || extension === "markdown") ? "prd.md" : file;
      if (name.toLowerCase() === "plan.md") name = "source-plan.md";
      if ([...payloads.keys()].some((key) => key.toLowerCase() === name.toLowerCase())) fail(SETUP_TEXT.documentName(name));
      // The limits above came from metadata; recheck them against the bytes actually read,
      // which also catches a file growing after the check.
      const data = await readLimited(path, 10_000_000).catch(() => fail(SETUP_TEXT.document(file)));
      total += data.length - size;
      if (total > 40_000_000) fail(SETUP_TEXT.documentsTotal);
      payloads.set(name, data);
    }
    return payloads;
  }

  /** Focus Queue's `githubAccount(at:)`: the active login only; the command never prints a token. */
  async githubAccount(directory: string): Promise<string> {
    const gh = this.#o.ghPath;
    if (gh === null) throw new GitHubError("cli_missing", GITHUB_TEXT.cli_missing);
    const result = await this.#o.runner({
      executable: gh, cwd: directory, timeoutMs: 15_000, env: { GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" },
      args: ["auth", "status", "--active", "--hostname", "github.com", "--json", "hosts", "--jq", '(.hosts["github.com"] // []) | map(select(.active) | {login,state,error}) | .[0] // {}'],
    });
    if (result.timedOut) throw checkFailed("The sign-in check timed out. Check your connection and retry.");
    type Account = { login?: unknown; state?: unknown; error?: unknown };
    let account: Account | null = null;
    try {
      const parsed = JSON.parse(result.stdout) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) account = parsed as Account;
    } catch { account = null; }
    if (succeeded(result) && account !== null && account.state === "success" && typeof account.login === "string" && LOGIN.test(account.login)) return account.login;
    const detail = (typeof account?.error === "string" ? account.error : result.stderr).toLowerCase();
    if (["timeout", "timed out", "connect", "resolve", "network"].some((w) => detail.includes(w))) {
      throw checkFailed("The sign-in check could not reach GitHub. Check your connection and retry.");
    }
    throw new GitHubError("sign_in_required", GITHUB_TEXT.sign_in_required);
  }

  /** Focus Queue's `checkGitHubRepository`: a 404 is an availability hint; other failures never count as available. */
  async checkGitHubRepository(input: string, account: string, directory: string): Promise<GitHubRepositoryCheck> {
    const gh = this.#o.ghPath;
    if (gh === null) throw new GitHubError("cli_missing", GITHUB_TEXT.cli_missing);
    const name = githubRepositoryName(input);
    if (name === null || !LOGIN.test(account)) throw checkFailed("Enter a repository name, owner/name, or a GitHub repository URL.");
    const fullName = name.includes("/") ? name : `${account}/${name}`;
    const result = await this.#o.runner({
      executable: gh, cwd: directory, timeoutMs: 15_000, env: { GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" },
      args: ["api", "--hostname", "github.com", "--method", "GET", "--include", "--silent", `repos/${fullName}`],
    });
    if (result.timedOut) throw checkFailed("The repository check timed out. Check your connection and retry.");
    const statusLine = result.stdout.split(/\r?\n/).filter((line) => line.startsWith("HTTP/")).at(-1);
    const status = statusLine === undefined ? null : Number.parseInt(statusLine.split(" ")[1] ?? "", 10);
    const check = (available: boolean): GitHubRepositoryCheck => ({ full_name: fullName, url: `https://github.com/${fullName}`, is_available: available });
    if (succeeded(result) && status === 200) return check(false);
    if (status === 404) return check(true);
    if (status === 401 || result.code === 4) throw new GitHubError("sign_in_required", GITHUB_TEXT.sign_in_required);
    if (status === 403 || status === 429) throw checkFailed("GitHub denied the check or rate-limited this account. Verify access and retry.");
    throw checkFailed("GitHub did not return a usable repository status. Check your connection and retry.");
  }

  /**
   * The wizard's GitHub status (ProjectCreationWizard.swift `checkGitHub`): the account, then a
   * repository check when the input names one to create or a GitHub URL. An error after the
   * account keeps the account, as the wizard does; sign-in required clears it.
   */
  async githubCheck(input: { directory: string; repository: string; create: boolean }): Promise<{ account?: string; check?: GitHubRepositoryCheck; error?: { code: string; message: string } }> {
    let account: string | undefined;
    try {
      account = await this.githubAccount(input.directory);
      const isGitHubURL = normalizeRemote(input.repository)?.startsWith("github.com/") === true;
      if (input.repository !== "" && (input.create || isGitHubURL) && githubRepositoryName(input.repository) !== null) {
        return { account, check: await this.checkGitHubRepository(input.repository, account, input.directory) };
      }
      return { account };
    } catch (error) {
      if (!(error instanceof ProjectSetupError)) throw error;
      const keep = error.code === "sign_in_required" ? undefined : account;
      return { ...(keep === undefined ? {} : { account: keep }), error: { code: error.code, message: error.message } };
    }
  }
}

/** The PRD starter, verbatim from ProjectSetup.swift. */
export function prdStarter(name: string, draft: Pick<ProjectSetupDraft, "purpose" | "audience" | "success_criteria">): string {
  return `# ${name}: Product requirements\n\n## Purpose\n${draft.purpose}\n\n## Who is it for?\n${draft.audience === "" ? "To define." : draft.audience}\n\n## Success criteria\n${draft.success_criteria === "" ? "To define." : draft.success_criteria}\n\n## Requirements\nTo define.\n\n## Open questions\nTo define.\n`;
}

/** The nearest existing ancestor of `path` (Focus Queue's `existingDirectory(for:)`). */
export function existingDirectory(path: string): string {
  let current = resolve(path);
  for (;;) {
    try { lstatSync(current); return current; } catch { /* walk up */ }
    const parent = dirname(current);
    // The top is "/", or on Windows the top of a drive. A drive may not exist, and then the walk never ended.
    if (parent === current) return current;
    current = parent;
  }
}

/** Focus Queue's SafeFileRead without following a symlink: at most `limit` bytes, else throws. */
async function readLimited(path: string, limit: number): Promise<Buffer> {
  const handle = await openNoFollow(path, FS.O_RDONLY);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    const buffer = Buffer.alloc(limit + 1);
    let read = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
      if (read > limit) throw new Error("over the limit");
    }
    return buffer.subarray(0, read);
  } finally { await handle.close(); }
}
