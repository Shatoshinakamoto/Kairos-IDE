// KAI-110 lane 3: Focus Queue's "Create a project" wizard. Each step's Continue rule (canContinue),
// what each step renders from a given draft (Focus Queue's init(draft:step:discovery:)), the Review
// summary, and the project.setup / project.validate calls against the fake bridge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { githubRepositoryName as domainRepositoryName, githubSignInCommand as domainSignIn, normalizeRemote } from "@kairos/domain/project-rules";
import { ListModel } from "../dist/renderer/load.js";
import { ProjectWizard, DEVELOPMENT_HELP, GUIDELINES_HELP } from "../dist/renderer/queue/ProjectWizard.js";
import { NewProjectSheet } from "../dist/renderer/queue/Sheets.js";
import {
  canContinue, checkMessage, checksRepository, documentationSummary, githubCheckInput, githubRepositoryName, githubSignInCommand, GITHUB_IDLE,
  isWindowsPath, nameOrPrefixInUse, newProjectDraft, normalizedRemote, repositoryNameFrom, resetDiscovery, reviewRows, setUpProjectFromDraft, validateDraft,
  withCreateRepository, withProjectName, withRepositoryName, wizardSteps, WINDOWS_FOLDER, workingFolder, WIZARD_STEPS,
} from "../dist/renderer/api/projects.js";
import { FakeBridge } from "./fake-bridge.mjs";

const ready = (patch = {}) => ({ ...newProjectDraft("01900000-0000-7000-8000-000000000001"), name: "Garden", task_prefix: "gdn", folder_path: "/Users/me/garden", purpose: "Grow things.", ...patch });
const render = (initial, bridge = new FakeBridge()) => renderToStaticMarkup(createElement(ProjectWizard, { bridge, model: new ListModel(bridge), onClose() {}, initial }));
const continueButton = (html) => html.match(/<button type="button" class="primary"[^>]*>(Continue|Create project)<\/button>/)?.[0] ?? assert.fail("no primary button");
const enabled = (html) => !/ disabled=""/.test(continueButton(html));
const escaped = (text) => text.replaceAll("'", "&#x27;");
const checked = (input, check, account = "octocat") => ({ ...GITHUB_IDLE, account, check, checked: input });

test("New project opens the wizard with Focus Queue's header, and Add repository keeps its form", () => {
  const bridge = new FakeBridge();
  const html = renderToStaticMarkup(createElement(NewProjectSheet, { bridge, model: new ListModel(bridge), onClose() {} }));
  assert.match(html, /class="fq-sheet wide pw-wizard"/, "keeps .fq-sheet for the walkthrough");
  assert.match(html, /<h2>Create a project<\/h2>/);
  const header = html.match(/<ol class="pw-steps"[^>]*>(.*?)<\/ol>/)[1].replace(/<[^>]+>/g, "");
  assert.equal(header, "1. Project› 2. Repository› 3. Purpose› 4. Documents› 5. Review");
  assert.match(html, /aria-current="step">1\. Project</);
  const adding = renderToStaticMarkup(createElement(NewProjectSheet, { bridge, model: new ListModel(bridge), existing: { project_id: "p1", name: "Kairos" }, onClose() {} }));
  assert.match(adding, /Add a repository to Kairos/);
  assert.doesNotMatch(adding, /pw-wizard/);
});

test("step 1 (Project): Focus Queue's questions, Required outlines, and Continue only with a name, a 2-5 letter prefix, and an absolute folder", () => {
  const empty = render(undefined);
  for (const text of ["What is your project called?", 'placeholder="Project name"', "Task prefix", 'placeholder="Choose 2 to 5 letters, e.g. APP"',
    "The letters before each task number. For example, APP creates APP-001 and APP-002. Use letters only, without spaces or numbers.",
    "Working folder", "Create new folder", 'placeholder="Existing project folder"', "Choose…",
    "We will look for Git remotes, a PRD, and other documentation in this folder."]) assert.ok(empty.includes(text), text);
  assert.equal(empty.match(/pw-required missing/g).length, 3, "name, prefix and folder are outlined");
  assert.equal(enabled(empty), false);
  assert.doesNotMatch(empty, />Back</, "no Back on the first step");

  const draft = ready();
  assert.equal(canContinue("folder", draft, GITHUB_IDLE, null), true);
  for (const bad of [{ name: "  " }, { task_prefix: "G" }, { task_prefix: "GARDEN" }, { task_prefix: "G1" }, { task_prefix: "G N" }, { folder_path: "garden" }, { folder_path: "" }]) {
    assert.equal(canContinue("folder", { ...draft, ...bad }, GITHUB_IDLE, null), false, JSON.stringify(bad));
  }
  const filled = render({ draft });
  assert.doesNotMatch(filled, /pw-required missing/);
  assert.equal(enabled(filled), true);

  const badPrefix = render({ draft: { ...draft, task_prefix: "G1" } });
  assert.match(badPrefix, /Enter 2 to 5 letters. Spaces, numbers, and punctuation are not accepted./);

  // Create new folder: the parent and the new folder's name are both required, and the path is shown.
  const newFolder = { ...draft, folder_mode: "new", folder_path: "/Users/me" };
  assert.equal(canContinue("folder", newFolder, GITHUB_IDLE, null), false);
  assert.equal(canContinue("folder", { ...newFolder, new_folder_name: "garden" }, GITHUB_IDLE, null), true);
  const parent = render({ draft: { ...newFolder, new_folder_name: "garden" } });
  assert.match(parent, /placeholder="Parent folder for the new project"/);
  assert.match(parent, /placeholder="New folder name"/);
  assert.match(parent, /Create: \/Users\/me\/garden/);
  assert.match(parent, /The folder is created when you submit the final review./);
  assert.equal(workingFolder({ ...newFolder, new_folder_name: "garden" }), "/Users/me/garden");

  // Focus Queue's duplicate check, case-insensitive on the name and on the uppercased prefix.
  assert.equal(nameOrPrefixInUse(draft, [{ name: "garden" }]), true);
  assert.equal(nameOrPrefixInUse(draft, [{ name: "Other", task_prefix: "GDN" }]), true);
  assert.equal(nameOrPrefixInUse(draft, [{ name: "Other", task_prefix: null }, { name: "Kairos", task_prefix: "KAI" }]), false);
});

test("step 2 (Repository): an optional valid URL, or a private repository GitHub has confirmed for this exact input", () => {
  const draft = ready();
  const none = githubCheckInput("repository", draft, 0);
  assert.equal(githubCheckInput("folder", draft, 0), null, "the check runs only on the repository step");
  assert.equal(canContinue("repository", draft, GITHUB_IDLE, none), true, "continue without a repository URL");
  assert.equal(canContinue("repository", { ...draft, remote: "git@github.com:me/garden.git" }, GITHUB_IDLE, none), true);
  assert.equal(canContinue("repository", { ...draft, remote: "not a url" }, GITHUB_IDLE, none), false);

  // Discovered remotes: suggested and selectable. Creating a repository is chosen on step 1 (KAI-194).
  const discovery = { repository_path: "/Users/me/garden", remotes: [{ name: "origin", url: "git@github.com:me/garden.git" }], suggested_remote: { name: "origin", url: "git@github.com:me/garden.git" }, documents: [] };
  const found = render({ step: "repository", draft: { ...draft, repository_path: "/Users/me/garden", remote: "git@github.com:me/garden.git" }, discovery });
  for (const text of ["Which repository belongs to this project?", "✓ Git repository found", "Suggested main repository", "origin", 'aria-pressed="true"',
    "Continue without a repository URL", "Check again"]) assert.ok(found.includes(text), text);
  assert.doesNotMatch(found, /Create new GitHub repository/);
  assert.match(found, /aria-current="step"><span class="pw-sep" aria-hidden="true">› <\/span>2\. Repository</);
  assert.match(found, />Back</);

  const nothing = render({ step: "repository", draft, discovery: { remotes: [], documents: [] } });
  assert.match(nothing, /No repository URL detected. Add one below, or continue without one. To create a GitHub repository, go Back and turn on Create new GitHub repository./);
  assert.match(nothing, /placeholder="Git repository URL \(optional\)"/);
  assert.match(nothing, /Copy sign-in command/);
  assert.match(nothing, /Run the copied command in your terminal to sign in from the selected folder, then Check again./);
  const invalid = render({ step: "repository", draft: { ...draft, remote: "not a url" } });
  assert.match(invalid, /Enter a repository URL such as https:\/\/github.com\/owner\/repo or git@github.com:owner\/repo.git./);
  assert.equal(enabled(invalid), false);

  // Focus Queue's status lines and when GitHub is asked at all.
  const available = { full_name: "me/garden", url: "https://github.com/me/garden", is_available: true };
  assert.deepEqual(checkMessage(draft, { ...available, is_available: false }), { text: "Repository found: me/garden", warning: false, offerExisting: false });
  assert.equal(checkMessage(draft, available).text, "Repository not found or not accessible to this account. Check the URL and permissions.");
  assert.equal(checksRepository({ directory: "/x", repository: "https://github.com/me/garden", create: false, refresh: 0 }), true);
  assert.equal(checksRepository({ directory: "/x", repository: "https://gitlab.com/me/garden", create: false, refresh: 0 }), false);
  assert.equal(checksRepository({ directory: "/x", repository: "garden", create: true, refresh: 0 }), true);
  assert.equal(checksRepository({ directory: "/x", repository: "", create: true, refresh: 0 }), false);
  assert.equal(repositoryNameFrom("My Garden: v2"), "my-garden-v2");
});

test("KAI-194 step 1 (Project): a new GitHub repository creates its own folder on the same pane, and the Repository step drops out", () => {
  // The reported case: no folder and no repository yet, so both are made together.
  const base = ready({ name: "FileOptimizer", task_prefix: "fop", folder_path: "/Users/me/Documents/Github" });
  const create = withCreateRepository(base, true);
  assert.deepEqual([create.create_repository, create.folder_mode, create.repository_name, create.new_folder_name, create.remote], [true, "new", "fileoptimizer", "fileoptimizer", ""]);
  assert.equal(workingFolder(withRepositoryName(create, "me/FileOptimizer")), "/Users/me/Documents/Github/FileOptimizer", "the folder is named after the repository, without its owner");
  assert.equal(withRepositoryName(create, "my garden").new_folder_name, "", "an invalid repository name names no folder");
  assert.equal(withProjectName(create, "File Optimizer").repository_name, "file-optimizer", "an untouched repository name follows the project name");
  assert.equal(withProjectName(withRepositoryName(create, "me/custom"), "Other").repository_name, "me/custom");
  assert.deepEqual(wizardSteps(create), ["folder", "purpose", "documentation", "review"]);
  assert.deepEqual(wizardSteps(withCreateRepository(create, false)), WIZARD_STEPS);

  // Continue waits for GitHub to confirm this exact name, checked from the parent folder.
  const input = githubCheckInput("folder", create, 0);
  assert.deepEqual(input, { directory: "/Users/me/Documents/Github", repository: "fileoptimizer", create: true, refresh: 0 });
  assert.equal(githubCheckInput("folder", { ...create, folder_path: "" }, 0), null);
  const available = { full_name: "me/fileoptimizer", url: "https://github.com/me/fileoptimizer", is_available: true };
  assert.equal(canContinue("folder", create, GITHUB_IDLE, input), false, "no check yet");
  assert.equal(canContinue("folder", create, checked(input, available), input), true);
  assert.equal(canContinue("folder", create, checked(input, { ...available, is_available: false }), input), false, "the name is taken");
  assert.equal(canContinue("folder", create, checked(githubCheckInput("folder", withRepositoryName(create, "me/old"), 0), available), input), false, "a check of an older input");
  assert.equal(canContinue("folder", create, checked(input, available), githubCheckInput("folder", create, 1)), false, "Check again invalidates the last answer");

  const html = render({ draft: create, github: checked(input, available) });
  assert.match(html, /<input type="checkbox" checked=""\/><span>Create new GitHub repository \(private\)/);
  assert.doesNotMatch(html, /Create new folder|placeholder="New folder name"/, "no separate folder choice beside a new repository");
  assert.match(html, /placeholder="Parent folder for the new project"/);
  assert.match(html, /placeholder="Repository name, owner\/name, or GitHub URL"/);
  assert.match(html, /Create: \/Users\/me\/Documents\/Github\/fileoptimizer/);
  assert.match(html, /Signed in to GitHub as octocat/);
  assert.match(html, /No repository found: me\/fileoptimizer. GitHub confirms availability during creation./);
  assert.doesNotMatch(html, /Copy sign-in command/, "signed in: no sign-in command");
  assert.equal(enabled(html), true);
  const header = html.match(/<ol class="pw-steps"[^>]*>(.*?)<\/ol>/)[1].replace(/<[^>]+>/g, "");
  assert.equal(header, "1. Project› 2. Purpose› 3. Documents› 4. Review");
  assert.match(html, /aria-label="Step 1 of 4: Project"/);
  assert.match(render({ step: "purpose", draft: create }), /aria-current="step"><span class="pw-sep" aria-hidden="true">› <\/span>2\. Purpose</);

  const taken = render({ draft: create, github: checked(input, { ...available, is_available: false }) });
  assert.match(taken, /me\/fileoptimizer already exists. Choose another name or use the existing repository./);
  assert.match(taken, /Use existing repository/);
  assert.equal(enabled(taken), false);
  assert.match(render({ draft: withRepositoryName(create, "my garden") }), /Use a repository name, owner\/name, or a GitHub repository URL. Spaces are not accepted./);
  const signedOut = render({ draft: create, github: { ...GITHUB_IDLE, error: "Sign in to GitHub CLI before creating a repository.", checked: input } });
  assert.match(signedOut, /Sign in to GitHub CLI before creating a repository./);
  assert.match(signedOut, /Copy sign-in command/);

  // Turning it off brings back the folder choice, keeping the folder it would have made.
  const off = render({ draft: withCreateRepository(create, false) });
  assert.match(off, /<input type="checkbox" checked=""\/><span>Create new folder/);
  assert.match(off, /Create: \/Users\/me\/Documents\/Github\/fileoptimizer/);
});

test("the wizard uses @kairos/domain's remote and repository-name rules, the ones kairosd checks", () => {
  assert.equal(normalizedRemote, normalizeRemote);
  assert.equal(githubRepositoryName, domainRepositoryName);
  assert.equal(githubSignInCommand, domainSignIn);
  assert.equal(normalizedRemote("https://github.com/a%zz/b"), null, "a malformed escape is not a remote");
  assert.deepEqual(["garden", "me/garden", "https://github.com/me/garden.git", "my garden", "a/b/c", "https://gitlab.com/me/garden"].map(githubRepositoryName),
    ["garden", "me/garden", "me/garden", null, null, null]);
  assert.equal(githubSignInCommand("/tmp/it's here"), "cd '/tmp/it'\\''s here' && gh auth login --hostname github.com");
});

test("steps 3 and 4 (Purpose, Documents): the purpose is required; documents are optional", () => {
  const draft = ready({ purpose: "" });
  assert.equal(canContinue("purpose", draft, GITHUB_IDLE, null), false);
  assert.equal(canContinue("purpose", { ...draft, purpose: "   \n" }, GITHUB_IDLE, null), false);
  assert.equal(canContinue("purpose", { ...draft, purpose: "Grow things." }, GITHUB_IDLE, null), true);
  const purpose = render({ step: "purpose", draft });
  for (const text of ["What is the purpose of this project?", 'placeholder="What are you building, and why?"', "Who is it for? (optional)", 'placeholder="Users, audience, or team"',
    "What would success look like? (optional)", 'placeholder="Outcomes or acceptance criteria"', "These answers become project guidance that your agents can read."]) assert.ok(purpose.includes(text), text);
  assert.equal(purpose.match(/pw-required missing/g).length, 1);
  assert.equal(enabled(purpose), false);

  assert.equal(canContinue("documentation", ready(), GITHUB_IDLE, null), true);
  const none = render({ step: "documentation", draft: ready() });
  for (const text of ["Would you like to include a PRD or documentation?", "Select documents to copy into this project&#x27;s Files. Original files stay in their current folder.",
    "No documentation found. Add files or start a PRD below.", "Add documents…", "Create a PRD starter from my answers",
    "An imported Markdown PRD takes precedence over the starter. You can skip documentation and add it later."]) assert.ok(none.includes(text), text);
  const discovery = { remotes: [], documents: ["/Users/me/garden/docs/prd.md", "/Users/me/garden/README.md"] };
  const some = render({ step: "documentation", draft: ready({ documents: ["/Users/me/garden/docs/prd.md", "/Users/me/notes/extra.md"] }), discovery });
  assert.deepEqual([...some.matchAll(/<input type="checkbox"( checked="")?\/><span><span>([^<]+)<\/span><small class="muted">([^<]+)</g)].map((m) => [m[2], m[3], m[1] !== undefined]), [
    ["README.md", "/Users/me/garden", false],
    ["prd.md", "/Users/me/garden/docs", true],
    ["extra.md", "/Users/me/notes", true],
  ]);
  assert.deepEqual(resetDiscovery(ready({ remote: "x", repository_path: "/r", create_repository: true, documents: ["/d"] })), ready({ remote: "", repository_path: "", create_repository: false, documents: [] }));
});

test("step 5 (Review): Focus Queue's summary, Development process on by default, and Planning guidelines marked Experimental", () => {
  const draft = ready({ audience: "Gardeners", success_criteria: "Tomatoes", documents: ["/a.md", "/b.pdf"], create_prd: true, remote: "git@github.com:me/garden.git" });
  assert.deepEqual(reviewRows(draft), [
    { label: "Task IDs", value: "GDN-###" },
    { label: "Folder", value: "/Users/me/garden" },
    { label: "Repository", value: "git@github.com:me/garden.git" },
  ]);
  assert.equal(reviewRows({ ...draft, remote: "" })[2].value, "None");
  assert.equal(reviewRows({ ...draft, create_repository: true, repository_name: "me/garden" })[2].value, "Create me/garden (private)");
  assert.equal(documentationSummary(draft), "2 selected file(s) + PRD starter if needed");
  assert.equal(documentationSummary(ready()), "0 selected file(s)");
  assert.equal(canContinue("review", draft, GITHUB_IDLE, null), true);

  const html = render({ step: "review", draft });
  const text = html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
  for (const row of ["|Task IDs|GDN-###|", "|Folder|/Users/me/garden|", "|Repository|git@github.com:me/garden.git|", "|Grow things.|", "|Audience|Gardeners|", "|Success|Tomatoes|",
    "|Documentation|2 selected file(s) + PRD starter if needed|"]) assert.ok(text.includes(row), row);
  assert.match(html, /Ready to create Garden\?/);
  assert.match(html, /<input type="checkbox" checked=""\/><span>Development process<\/span>/);
  assert.match(html, /<span>Development process<\/span><\/label><span class="pw-badge">Experimental<\/span>/);
  assert.ok(html.includes(escaped(DEVELOPMENT_HELP)), "Development process help");
  assert.match(html, /<input type="checkbox"\/><span>Planning guidelines<\/span><\/label><span class="pw-badge">Experimental<\/span>/);
  assert.ok(html.includes(escaped(GUIDELINES_HELP)), "Planning guidelines help");
  assert.match(html, /You can edit the project and its documents after setup./);
  assert.match(continueButton(html), />Create project</);
  assert.equal(enabled(html), true);
  const off = render({ step: "review", draft: { ...draft, enable_development_process: false } });
  assert.match(off, /<label class="fq-toggle pw-toggle disabled"><input type="checkbox" disabled=""\/><span>Planning guidelines/, "guidelines need the process");
  assert.deepEqual(WIZARD_STEPS, ["folder", "repository", "purpose", "documentation", "review"]);
  const defaults = newProjectDraft();
  assert.deepEqual([defaults.enable_development_process, defaults.planning_guidelines, defaults.folder_mode], [true, false, "existing"]);
});

test("project.setup retries one command_id until a terminal answer; a refusal hands back kairosd's draft", async () => {
  const bridge = new FakeBridge();
  let attempt = 0;
  const leftover = ready({ folder_mode: "existing", remote: "https://github.com/me/garden" });
  bridge.on("project.setup", () => {
    attempt += 1;
    if (attempt === 1) return Object.assign(new Error("kairosd is starting"), { code: "E_DAEMON_UNAVAILABLE" });
    if (attempt === 2) return Object.assign(new Error("still running"), { code: "E_IN_PROGRESS" });
    if (attempt === 3) return Object.assign(new Error("This project name or task prefix is already in use. Choose a unique name and prefix."), { code: "E_INVALID_ARGUMENT", details: { code: "in_use", draft: leftover } });
    return { project_id: "01900000-0000-7000-8000-000000000001", project_dir: "/support/projects/x", receipt: {} };
  });
  const sleeps = [];
  const refused = await setUpProjectFromDraft(bridge, ready(), { mintId: () => "cmd-1", sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(refused, { ok: false, message: "This project name or task prefix is already in use. Choose a unique name and prefix.", draft: leftover });
  assert.deepEqual(bridge.callsOf("project.setup").map((c) => c.body.command_id), ["cmd-1", "cmd-1", "cmd-1"]);
  assert.deepEqual(sleeps, [1000, 1000]);
  assert.equal(bridge.callsOf("project.setup")[0].body.draft.task_prefix, "gdn");
  const done = await setUpProjectFromDraft(bridge, leftover, { mintId: () => "cmd-2", sleep: async () => {} });
  assert.deepEqual(done, { ok: true, projectId: "01900000-0000-7000-8000-000000000001" });
  assert.equal(bridge.callsOf("project.setup").at(-1).body.command_id, "cmd-2", "a retry after a refusal is a new command");
});

test("project.validate gates step 1 and Review with Focus Queue's message", async () => {
  const bridge = new FakeBridge();
  bridge.on("project.validate", (body) => body.scope === "folder"
    ? Object.assign(new Error("A folder or file named garden already exists here. Choose another name or uncheck Create new folder."), { code: "E_INVALID_ARGUMENT" })
    : { ok: true });
  assert.equal(await validateDraft(bridge, ready(), "folder"), "A folder or file named garden already exists here. Choose another name or uncheck Create new folder.");
  assert.equal(await validateDraft(bridge, ready(), "all"), null);
  assert.deepEqual(bridge.callsOf("project.validate").map((c) => c.body.scope), ["folder", "all"]);
});

test("step 1: a Windows folder gets a sentence instead of a \"Required\" mark on a filled field (KWB-20)", () => {
  for (const folder_path of ["C:\\Users\\Jörg Müller\\code\\garden", "d:/code/garden", "\\\\server\\share\\garden"]) {
    const html = render({ draft: ready({ folder_path }) });
    assert.equal(isWindowsPath(folder_path), true, folder_path);
    assert.ok(html.includes(WINDOWS_FOLDER), `${folder_path} gets no sentence`);
    assert.doesNotMatch(html, /pw-required-badge/, "the field is filled in");
    assert.doesNotMatch(html, /Fill in the fields marked Required/);
    assert.match(html, /class="primary" disabled=""/, "the services would refuse it, so Continue stays off");
  }
  for (const folder_path of ["/Users/me/garden", "", "garden"]) assert.equal(render({ draft: ready({ folder_path }) }).includes(WINDOWS_FOLDER), false, folder_path);
  assert.match(render({ draft: ready({ folder_path: "" }) }), /pw-required-badge/, "an empty field is still marked");
});
