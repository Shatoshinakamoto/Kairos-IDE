# Plan: a Windows desktop build of Kairos

Status: **phases 0 to 2 are being built.** The owner chose a first test installer on 2026-12-22. Section 5 says what is done. The text below was written before the work began, on 2026-12-22, and describes the original at commit `70c2dd9b`. "You" on this page means the owner of this fork.

This page belongs to an unofficial fork that is not affiliated with haelyra. It is under the same licence as the rest of the repository, AGPL-3.0-only.

## 1. The short answer

A Windows desktop app is realistic. The hard part, running agents and terminals on Windows, already has Windows code upstream. What is missing is the last stretch: an installer, a first start that works, Windows folder paths, and Windows keys in the terminal.

- **The code compiles for Windows today, without changes.** The desktop app and the terminal host both compiled into Windows programs in a Linux container. They have not been run on Windows.
- **A packaged app would not start properly today.** Section 5, phase 2, lists why. The reasons come from reading the code, and each has a clear fix. The first real run on Windows may show more.
- **It would not be usable straight after that either.** You could not add a project, because every `C:\...` folder is refused, and Ctrl+C in a terminal would interrupt the agent instead of copying.
- **Effort.** About 8 to 12 hours of Claude's working time to a first test installer (phases 0 to 2). That proves it installs and opens, but it cannot add a Windows project yet. Daily use needs phase 3 as well, about 16 to 23 hours in total. The commands for NEXUS, the owner's own app, take another 2 to 3 hours (phase 4). Section 6 says what this rests on.
- **Main risks.** Agents run with your full Windows rights, and Kairos adds no sandbox. The app would be unsigned. The original moves fast and plans its own Windows installer, which could make this work unneeded. Section 7 has the list.

## 2. What was checked, and what was not

Checked on 2026-12-22, in a Linux cloud container, on a scratch copy at commit `70c2dd9b`:

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` and `pnpm run build` | Pass |
| `cargo check` of the terminal host for Windows (`x86_64-pc-windows-msvc`) | Pass |
| `cargo check` of the desktop app for Windows (same target) | Pass, 6 warnings about unused code |
| Release build of the desktop app into a Windows `.exe`, with its own pages inside (GNU toolchain) | Pass, 26.0 MB. The first build took 2 m 31 s and left the pages out, adding them took another 53 s |
| Release build of the terminal host into a Windows `.exe` (GNU toolchain) | Pass in 29 s, 2.8 MB |
| The background services assembled for Linux, to measure size | 2,752 files, 144 MB on disk, 34 MB compressed |
| Add a project with a Windows path, against the built protocol checker | Refused for `C:\code\app` and `C:/code/app`, accepted for `/code/app` |
| Five crashes in a row with the Windows one-minute restart, against the built code | Locks itself out at the fifth start and was still locked after a simulated 24 hours |

The source was also read in five parts (window pages, desktop core, services, install and update, commands). That gave 187 points, each with a file and line. A second pass checked every point against the source: 159 confirmed, 26 corrected, 2 could not be settled without a Windows PC. A third pass then checked this page itself.

**Not checked on that day:** nothing had run on Windows. The installer estimate (35 to 45 MB to download, about 250 MB on disk) is worked out from the Linux files and the size of the Windows `node.exe`.

## 3. What already has Windows code

The plan reuses these parts and does not rewrite them. Upstream says contributors ran the services, the command and agents on Windows 11 x64. The two desktop app rows have only been read and compiled.

| Part | State |
|---|---|
| Terminal host | Full Windows version: ConPTY terminals, process groups that end together, a private pipe limited to your account (`services/kairos-pty/rust/src/pty_windows.rs`, `win32.rs`) |
| Background services | Windows folders, named pipes, process stop, Explorer "show in folder" |
| Most agent CLIs | Also starts CLIs that npm installs as `.cmd` files. OpenRouter (Ori) is the exception, see section 4 |
| Start at logon | Two Task Scheduler tasks that run as you, without administrator rights (`scripts/service-manager/schtasks.mjs`). One starts at logon and is checked every minute. It starts the other when needed |
| Script install | `scripts/install.ps1` installs the services and the `kairos` command |
| Desktop app | Talks to the services over a pipe and checks who owns that pipe before sending its token. Knows the Windows page addresses. Uses the normal Windows title bar |
| Shortcuts and wording | Ctrl instead of Command for app shortcuts. Many screens already switch between Mac and PC wording |

Upstream plans Windows as its "Phase P" (`docs/development-plan-outline.md`), including a signed installer (P.4). It has no date, and some of the install work started on 2026-12-16. This plan does part of that work early, in the fork. It does not count as upstream's Phase P evidence.

## 4. What is Mac-only, or missing on Windows

Size: **S** is one or two files, **M** is several files plus new tests, **L** is a new part or a redesign.

### 4.1 Needed for a usable app

| Today | On Windows it needs | Size | When |
|---|---|---|---|
| App packages for macOS and Linux only. Written since 2026-12-26, not yet run on Windows | `package-windows.mjs` and an installer. `install.ps1` builds it and does not start it | L | Phase 2 |
| Copying the services into place checks Unix file permissions (`lifecycle/staging.rs`), so it always fails | A Windows check | M | Phase 2 |
| LaunchAgents | Exists as Task Scheduler tasks. Needs fixes to timing, updates and crash handling | M | Phases 2, 3 |
| Folder paths must start with `/` | Windows paths everywhere, also for file links and dropped files | L | Phase 3 |
| A plain terminal started `/bin/zsh`. Since 2026-12-26 it starts Windows PowerShell | A choice of another shell, such as PowerShell 7 or Command Prompt | S | Phase 3 |
| Command+C and Command+A in the terminal (`TerminalView.tsx:865`). Paste comes from the Mac web view | Copy, select all and paste with Windows keys | M | Phase 3 |
| App shortcuts take Ctrl+K, Ctrl+B, Ctrl+W and Ctrl+1 to 3 away from the terminal, where shells use them | While a terminal has the focus these keys go to the terminal, and the app uses Ctrl+Shift | M | Phase 3 |
| Agents find the `kairos` command only after a script install | The installed app brings its own command and puts it first on every agent's search path | M | Phase 3 |

### 4.2 Switched off or hidden first, so nothing pretends to work

| Today | What is wrong on Windows | Later work |
|---|---|---|
| Vault key in the Mac Keychain (`vault/crypto.ts`) | The key would be a plain file next to the locked data. Unlocking with the login password and commands written as shell text do not work | Windows data protection (DPAPI), L |
| LaTeX documents compile inside the macOS sandbox (`latex/service.ts:231`) | No sandbox and no size limit | Limits for the LaTeX program, M |
| Finished worktrees go to the Trash | The folder is removed directly. Uncommitted work is first saved inside Git and can be restored, but files that Git ignores, such as a local `.env`, are lost. With clean-up off, finished worktrees stay on disk until you delete them | Recycle Bin, M |
| OpenRouter (Ori) agents | They talk through a Unix socket file, which Node cannot use on Windows | A named pipe, if Ori supports one, L |
| Scheduled shell commands | Refused on Windows by upstream | A safe design first, L |
| Email password, iMessage, "keep awake during remote access" | Settings that would do nothing | Email password and keep-awake M, iMessage never |
| Holding a restart until agents are safe | Nothing to hide, but a Windows sign-out or restart ends running agents at once | L |

### 4.3 Later, one at a time, only if you want them

| Today | On Windows it needs | Size |
|---|---|---|
| Prototype canvas and running HTML pages (`preview://localhost`) | The Windows form of that address, in the code and the content policy. Hidden until then, because they would be blank. A still preview of an HTML file, without scripts, works | L |
| Dragging tasks and tabs inside the window | Pointer-based dragging, because the Windows web view blocks page drags while file drops are on. Tasks can be moved with menus instead. **Tabs cannot be rearranged until this is done** | L |
| Phone access through Tailscale (`packages/remote/src/locate.ts`, `external.rs`) | Look for `tailscale.exe`, Windows help pages, keep the PC awake. iPhone and Android then work in the browser. The native iPhone app can only be built on a Mac | M |
| Sync between computers | The same key store work as the Vault. It refuses to start without it | L |
| Cluster nodes and screen sharing | Windows SSH paths and tools | L |
| "New Window" in the Mac menu bar | A Windows menu entry, created without blocking the app | M |
| Clicks on older notifications, recovery after the page crashes | Windows events for both | M |
| "Liquid Glass" window, Menlo and Apple fonts, "Finder", Homebrew and Command key texts | Plain window, Cascadia Mono and Segoe UI, Windows wording | M |

Apple code signing, macOS privacy prompts and the DMG have no counterpart here.

## 5. The work, in phases

**Where it stands on 2026-12-26.** The tests ran once on a real Windows PC. The installer and the app have not run there yet, so "written" is not "proven".

| State | Rows |
|---|---|
| Done | KWB-01 to KWB-07 |
| Written, tested on Linux and partly in Wine, not yet run as an app on Windows | KWB-09 to KWB-19. The whole package was built on Linux for checks only, and never installed. The window's Rust tests for KWB-12, KWB-13 and KWB-16 passed on the PC on 2026-12-26, also with junctions, open files and paths of more than 260 characters. The app itself has not copied or started anything there yet |
| In work | KWB-08. The first run on a PC found 271 of 693 test files red. The faults of the program that it showed are repaired, and every file that is still red has a reason in [test-runs.md](test-runs.md). The second run on the PC confirmed the repairs of the first one and showed 8 more red files |
| Needs a Windows PC | The first build of the package with Microsoft's tools, and its first throwaway install (KWB-19, after a yes) |
| Not started, except for parts of KWB-26 and KWB-28. Needs the owner's decision | KWB-20 and later |

**What touches your PC, and when.** Phases 1 to 5 need a Windows machine, and by default that is yours (section 11).

1. **Phase 1, compile and test runs.** They do not install Kairos. The PC needs build tools: Visual Studio Build Tools with C++ (asks for administrator rights), Git, Node, pnpm and Rust, and several GB of space. What is missing is listed first and installed only after your yes.
2. **Phases 2 to 4, throwaway installs** under other names, removed again after each run. The first one is KWB-19. Each needs your yes.
3. **Phase 5, a normal install.** It needs a yes of its own.

### Phase 0: make the fork its own program

| ID | Work | Size |
|---|---|---|
| KWB-01 | Change notice and "unofficial fork" note. Done with this page, see [the fork's index](README.md) | S |
| KWB-02 | Own name, icon, app identifier, data folder, pipe names and task names, set in one place. Today they are repeated in `tauri.conf.json`, `scripts/service-units.mjs`, `services/kairosd/src/paths.ts`, `lifecycle/support.rs`, the installers and tests. Without this, the fork and a real Kairos would share one data folder and overwrite each other's tasks | M |
| KWB-03 | Failure reports. With your consent, `scripts/report-failure.mjs` files a public issue from your own GitHub account on the author's repository. Switch it off in the fork, and change the feedback links, so our bugs never land on the author | S |
| KWB-04 | Raise three versions: Node to 24.24.0 or later, `serde_json` to 1.0.157 or later, Vite to 8.3.7 or later (section 8). Small changes in about 15 files, because tests check the exact Node version | M |
| KWB-05 | An About page with the licence, "unofficial fork", a link to the exact source, and a plain warning that Kairos adds no sandbox for agents and that the services' pipe is not closed to others until KWB-29. The same source link in the phone and web pages. The full AGPL text and the notices of all bundled packages go into the installer. Today the services bundle has the texts of Node and two packages only | M |
| KWB-06 | Fork version numbers. The version comes from Git tags, and this copy has none | S |

### Phase 1: Windows checks before Windows features

| ID | Work | Size |
|---|---|---|
| KWB-07 | Check that Smart App Control is off, because it could block these unsigned programs. Compile and lint the desktop app for Windows on every change in the cloud, and run its tests in each Windows run. Upstream's Windows check covers only the terminal host | M |
| KWB-08 | Run the existing tests on Windows, list what fails, and fix or explain each one. No test is skipped to get a green result | L |

### Phase 2: installs, starts and uninstalls cleanly

| ID | Work | Size |
|---|---|---|
| KWB-09 | `package-windows.mjs`: build the app and pass it to the installer builder. The installer is built on a Windows machine with Microsoft's toolchain. Needs three things that a copy of the Linux script lacks: starting `pnpm` as a `.cmd`, reading `--version`, and shared helpers that do not sit in the Mac script (it stops when `HOME` is not set) | M |
| KWB-10 | Assemble the services for Windows. `assemble-daemon-payload.mjs:471` refuses Windows today, and the bundled `kairos.cmd` would point at a file that has moved | M |
| KWB-11 | The installer. Its default folder is the same as the data folder (`%LOCALAPPDATA%\Kairos`), so program files and your data would be mixed. Use `%LOCALAPPDATA%\Programs\<fork name>`. Tauri has no setting for this, so the fork needs its own copy of the installer template. Check the installer builder with our own SHA-256 | M |
| KWB-12 | Copying the services into place (`staging.rs`): free-space check, permission check, saving to disk with a writable file handle, a short retry when the virus scanner holds a file, and refusing `\`, drive letters and `..` in the file list (CWE-22) | M |
| KWB-13 | First start (`lifecycle/mod.rs:66`, `daemon.rs`): read the pipe name again after the services have created it, allow more than 10 seconds for the set-up helper, start the clock after copying, and always offer Retry instead of waiting for ever | M |
| KWB-14 | Uninstall. Stop the services, end chat turns that still run, remove both scheduled tasks, both token files, the program copies in the data folder and the web view's own folder. Refuse while agents run unless you confirm. Offer a forced uninstall when the services do not answer. Keep projects and history unless you tick a box, name the terminal recordings there, and report what was kept. The path that `kairos-services remove` uses inside an app is wrong on Windows (`kairos-services.mjs:239-244`) | M |
| KWB-15 | Upgrade or uninstall. The standard installer runs the old uninstaller before an upgrade, so KWB-14 must recognise an upgrade and then keep tasks, tokens and data | S |
| KWB-16 | Logs. The services' log shows how far a start got, but not the final error, and problems while copying are shown in the window only. Save both. A test checks that no log holds a token | S |
| KWB-17 | Build the Visual C++ runtime into the terminal host. The desktop app already has it by Tauri's default. Confirm by listing the DLL files that every shipped program asks for | S |
| KWB-18 | Switch off or hide everything in section 4.2, the prototype view, and the Orchestrator chat until KWB-28. Agents do not continue by themselves after a restart until you switch that on (section 11, row 6) | M |
| KWB-19 | A package test that installs, starts, upgrades, stops and removes the app under throwaway names | M |

KWB-09 to KWB-13 are in the order in which a packaged app would fail today.

### Phase 3: usable every day

| ID | Work | Size |
|---|---|---|
| KWB-20 | Windows folders everywhere: the protocol rules that demand a leading `/` (`project-setup.schema.json:10`, `setup.schema.json:136`, `canvas.schema.json:20`, `library.schema.json:53,100`), the New Project wizard, Add Repository, file links, files dropped from Explorer on a terminal, a prompt or the workbench, and opening and signing agent contracts. Until then New Project and Add Repository say that Windows folders do not work yet (`WINDOWS_FOLDER` in `api/projects.ts`); remove that sentence with this row | L |
| KWB-21 | The terminal keys and shell rows of section 4.1, and the places that still show Mac keys or the word Finder on Windows: `queue/Sheets.tsx`, `files/EditorPanel.tsx`, `files/FileTreePanel.tsx`, `viewers/OutputsSection.tsx`, `chat/useChatFileLink.tsx` | M |
| KWB-22 | Terminal behaviour: tell the terminal that its output comes from Windows, so resizing does not lose or double lines, and check that agents keep working while the window is minimised or covered | M |
| KWB-23 | The `kairos` command for agents: found after an app install, and a real program instead of a batch file, so that text with `&`, `%` or quotes arrives unchanged (CWE-78) | M |
| KWB-24 | Crash lock-out. Stop the one-minute restart from renewing the lock. A manual start clears the lock, the count and the marker file `kairosd.fault`. Reaching "ready" removes only the marker, and the count ends after ten minutes without a crash. A sign-out or shutdown does not count as a crash. **To do first in phase 3:** until then the lock never ends by itself while you are signed in. Since 2026-12-26 the window names the lock and the file to delete (`run\kairosd.crash-count`); change that text in `daemon.rs` when the rule changes | M |
| KWB-25 | Updating the app. After a newer version is installed, the app moves both services to it when it starts. The terminal host moves when no terminal is open, and the app says so until then. Old copies are removed, by age and not by name when two were built from changed source of the same version. Today the services stay on the old version without a word. The new program copy must also be made while the old services answer: `start_steps` in `daemon.rs` returns before the copying. `ensure` should replace a task whose program copy is gone. The text for another protocol version should then not say "Update the app" | M |
| KWB-26 | Locked files and long paths. Done on 2026-12-26: saves are tried again. Open: retry deletes, find left-over worktrees that no agent uses any more (today only `/` is split), turn on Git's long path support, keep finished worktrees and show how much space they use | M |
| KWB-27 | Long prompts. Windows allows [32,767 characters on a command line](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw), Kairos allows prompts of 65,536 bytes. Put long text in a private file that the first prompt points to | M |
| KWB-28 | Agent fixes. Done on 2026-12-26: OpenCode's damaged search path, no Unix folders in any agent's search path, and the window looks for agents in the same folders as the services, and model lists are read from `.cmd` CLIs (KWB-08). Open: Gemini's settings for the whole computer are looked for at the path of a Mac only, an update that Copilot made by itself is not noticed, and the services see a program in any other new folder only after you sign out and in. The Orchestrator chat runs only a fixed list of commands and refuses the rest. It cannot ask, because its runs have no screen (section 7) | M |
| KWB-29 | Protect the services' pipe: limited to your account, closed to other computers, and an owner check in the command line tool and the hooks. The services run on Node, which cannot do either, so this needs a small native part (upstream describes the same need in `docs/modules/m1-coordinator.md`, section 4.3) | L |
| KWB-30 | Protect the window: guard frames, switch off the reload and print keys, refuse web view settings that remove the sandbox (section 7). The still HTML preview was tried in Chromium with the content policy of the app: no script, no load and no link worked. Repeat that in WebView2 | M |

### Phase 4: the commands NEXUS calls

| ID | Work | Size |
|---|---|---|
| KWB-31 | The small program `kairosctl.exe` with `version`, `health` and `open` (section 9). It works when the caller gives it almost no environment, and starts the app with your normal one. The app takes the request, shows its window and answers. Needs two small changes in the services: they tell their own version when asked, and a health question must not start the file scan that every new connection starts today, or fill the log | L |
| KWB-32 | Only later: `open` with a folder (section 9.6). The folder checks, a new read-only question in the services that finds the project for a folder, including projects without Git and agents' worktrees, and the New Project window with the folder filled in | M |
| KWB-33 | The installer puts `kairosctl.exe` in place as an ordinary file and writes the entry that points to it. The uninstaller removes both, but the entry only if it still points to this copy. Both wait briefly for a running `kairosctl.exe` | S |

KWB-31 and KWB-33 are all that the first version of the contract needs. KWB-32 waits until the owner allows NEXUS to pass a folder and the contract has a second version. Without it, phase 4 is about 2 hours.

### Phase 5: prove it in normal use

| ID | Work | Size |
|---|---|---|
| KWB-34 | The checks in section 10, on your PC, results written down pass or fail | M |

## 6. Effort

| Part | Claude's working time | What you wait for |
|---|---|---|
| Phases 0 and 1, own name and Windows checks | about 4 to 5.5 hours | your yes for missing build tools, two Windows test runs |
| Phase 2, first test installer | about 4.5 to 7 hours | your yes for KWB-19, two Windows runs |
| Phase 3, usable every day | about 8 to 11 hours | your yes for each throwaway install, three or four Windows runs |
| Phase 4, NEXUS commands | about 2 to 3 hours | your yes for the throwaway install, one Windows run |
| Phase 5, checks in normal use | about 1 hour | your yes, one sign-out and one restart |

Rates used: S 10 to 15 minutes, M 30 to 45 minutes, L 1.5 to 2 hours, each with tests and documentation. These are estimates, not promises. Compiling the two programs took about 3 to 4 minutes in the Linux container. The time for a complete installer on a Windows machine has not been measured. The largest unknown was KWB-08. The count is known since 2026-12-26: 271 of 693 test files failed. Sorting and repairing them took about 2.5 hours by the clock, with up to eight workers at the same time.

## 7. Risks and security

### 7.1 Risks to the project

| Risk | How it is handled |
|---|---|
| **Unsigned app.** Windows SmartScreen warns on a downloaded installer. If Smart App Control is switched on, Windows can block the app, and [Microsoft offers no exception for a single app](https://support.microsoft.com/en-us/topic/what-is-smart-app-control-285ea03d-fa88-4d56-882e-6698afdb7003) | Local test builds only. Check the Smart App Control setting before the first install. Never ask anyone to switch protection off |
| **The original moves fast.** The fork can fall behind or conflict | Keep our changes in few files, merge regularly, run all checks after each merge |
| **The original plans its own signed Windows installer** (its Phase P.4, no date), which could make much of this unneeded | Phases that are useful on their own, and a look at the original before each phase |
| **The protocol is not frozen yet.** Allowing Windows paths changes it | Do KWB-20 first in phase 3. The fork's app and services always ship together |
| **Agent CLIs.** Upstream reviewed their behaviour on macOS only (all 16 descriptions) | Test Claude Code and Codex first, mark the others as untested |
| **The licence.** Everything here is AGPL | Section 8.2 |

### 7.2 Threat model

What needs protection: your source code, your agent sign-ins, the contents of the Vault, the access tokens of the Kairos services, and your Windows account.

Who could attack: a repository or web page with hidden instructions for an agent, another account on the same PC, another computer on your network, and a tampered download. A program that already runs as you can do anything you can. These controls do not stop it.

| Threat | Today | Control planned | Reference |
|---|---|---|---|
| An agent does something harmful | Agents run with all your rights. A sandbox from Kairos is only a plan (`docs/kairos-sandboxing.md`). Codex has its own, not tested here on Windows. Most agent CLIs ask first by default. The Orchestrator chat skips permission checks by default, and Ori has no ask mode | Not solved by this build, and said plainly (KWB-05). The Orchestrator stays off (KWB-18) until it is limited to a fixed list (KWB-28). Ori is hidden (KWB-18) | CWE-250, NIST AC-6 |
| Another account or computer reaches the services' pipe | The pipe uses the Windows default, which lets others [open it for reading](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights). Only the token protects it | KWB-29. Until it is done, the installer and the About page say so | CWE-276, NIST AC-3 |
| A fake service collects the token | The desktop app checks who owns the pipe, the command line tool does not | The same check in every client (KWB-29) | CWE-290, NIST IA-9 |
| Special characters in a folder name or message run a command | `kairos.cmd` passes its arguments through batch files | A real program that takes an argument list (KWB-23, KWB-31) | CWE-78, NIST SI-10 |
| A prepared path leaves its folder | The service file list knows only `/` | Allow list for every path, checked again after resolving links (KWB-12, KWB-31, KWB-32) | CWE-22, CWE-59 |
| Someone copies the data folder, for example from a backup | The Vault key would be a plain file in the same folder. Terminal recordings can hold anything an agent printed | The Vault stays off until its key is protected by Windows (KWB-18). The uninstaller names the recordings when it asks what to keep (KWB-14) | CWE-312, NIST SC-28 |
| A LaTeX file from a foreign repository misbehaves | No sandbox on Windows | LaTeX stays off until it has limits (KWB-18) | CWE-693, NIST SC-39 |
| Hostile content in a preview frame | On Windows the page guard sees the main page only. Frames rely on the content policy alone | KWB-30. Developer tools are already off in release builds | CWE-1021 |
| Settings from outside weaken the web view | The app checks its own options, but not the `WEBVIEW2_*` variables or the matching registry values | Refuse to start when they switch off the sandbox, open a debugging port or replace the browser engine. This stops accidents and simple tricks (KWB-30) | CWE-15, NIST CM-7 |
| A tampered build tool | Node is checked with SHA-256. The installer builder (NSIS) is checked by Tauri with SHA-1 only | Our own SHA-256 check (KWB-11) | CWE-328, NIST SI-7 |
| Left-overs after uninstall | Tasks, two token files and program copies would stay | KWB-14 removes them and reports what it kept | CWE-459 |
| Secrets in reports or logs | Reports are redacted, but become public issues | Reports are off (KWB-03). A test checks that no log holds a token (KWB-16) | CWE-532 |

The app installs for one user and needs no administrator rights. Phone access, sync and cluster nodes stay off, so nothing listens for other computers. Kairos itself still goes online: its usage meters use the sign-ins of your agent CLIs to ask each provider for your usage, at most once a minute. Following these references does not make the program certified or compliant with any standard. That needs a formal assessment.

## 8. Dependencies and licence

### 8.1 Dependencies, checked 2026-12-22

| What | Pinned | Result of the live check |
|---|---|---|
| npm packages used at run time | `pnpm-lock.yaml` | `pnpm audit --prod`: no known vulnerabilities |
| npm build tools | `pnpm-lock.yaml` | `pnpm audit`: one critical, **Vite 8.3.6** ([GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7), CVE-2026-140097), fixed in 8.3.7. It is on CISA's list of exploited vulnerabilities since 2026-12-11, so it is raised first. It matters only when the development server is opened to the network, which this project does not do, and Vite is not part of the installed app |
| Rust crates (554 in three lock files) | `Cargo.lock` | OSV.dev: 7 crates have advisories. Only one is part of the Windows build: **`serde_json` 1.0.154** (RUSTSEC-2026-0649, RUSTSEC-2026-0650, RUSTSEC-2026-0659, fixed in 1.0.157) |
| Node, shipped with the app | **24.22.2** | Behind two security releases, 24.22.3 (2026-11-11) and 24.24.0 (2026-12-09). None of the 31 CVE numbers in those releases is on CISA's list dated 2026-12-18 |
| Tauri 2.12.7, wry 0.57.3 | yes | No advisory found on OSV.dev |
| Installer builder: Tauri bundler 2.10.6, NSIS 3.13 and its Tauri plugin | by Tauri | Build time only. Checked again before first use |
| WebView2 | part of Windows 11 | Updated by Microsoft |

Planned additions: the installer builder, a small native part for the services' pipe, and direct use of `windows-sys` and `webview2-com`, which are already in the lock file. Each gets its own check before use.

### 8.2 Licence duties

This is our reading of the licence text, not legal advice.

- `LICENSE`, `CLA.md`, `DCO` and all copyright notices stay as they are.
- A changed version carries a dated notice (section 5a). It is at the top of the main `README.md` and in [the fork's index](README.md).
- The installer carries the full AGPL text and the notices of every bundled component (KWB-05).
- Whoever gets the installer must be able to get the exact source (section 6). The About page and `kairosctl.exe version` link to the commit it was built from.
- As soon as program code changes, the phone and web pages of the fork must offer our source to the people who use them (section 13), because the fork still contains phone access. That is part of KWB-05.
- The licence gives no clear right to the Kairos name and logo, so we treat them as the author's. The fork gets its own name and icon.
- Nothing from this fork goes into the owner's MIT or Apache repositories. NEXUS starts `kairosctl.exe` as a separate program and reads an exit code and one line of text back.
- No pull request goes to haelyra from here. The owner handles contact with the author.

## 9. The command interface for other programs

### 9.1 What it is, and which page counts

A small Windows program, working name `kairosctl.exe`, that another program can start to ask three things: which version is this, is it healthy, and please show Kairos. The first caller is NEXUS.

The existing `kairos` command does not fit. It is a batch file on Windows, which makes folder names dangerous. It has no health command. It prints its version as plain text, and it cannot open the app.

**The binding text is the [external IDE contract](https://github.com/Shatoshinakamoto/nexus-engine/blob/main/docs/files/external-ide-contract.md) in the NEXUS Engine repository.** It is version 1, a draft, read here at commit `32373e0` of that repository on 2026-12-22. It defines the commands, the options, the exit codes, the line of text, the registry entry and the checks NEXUS makes. This section does not repeat them. It says only how this fork fulfils them. If the two disagree, the contract counts and this section gets corrected. If a rule does not work for Kairos, the contract is changed first, over there. No format, text or code moves from this repository to NEXUS.

```mermaid
flowchart LR
  N[NEXUS] -- "argument list, no shell" --> C[kairosctl.exe]
  C -- "exit code, one line of JSON" --> N
  C -- "health: private pipe" --> S[Kairos services]
  C -- "open: request number" --> A[Kairos app]
  A -- "answer file" --> C
  A --> S
```

The three calls, as NEXUS sends them:

```
kairosctl.exe version --contract 1
kairosctl.exe health --wait-ms 3000
kairosctl.exe open --wait-ms 30000
```

### 9.2 `version`

All values are built into the program, so it answers even when other parts are damaged. `product` waits for the fork's own name. `licence` is `AGPL-3.0-only` and `official` is `false`. `commit` and `source_url` point to the exact source of the build. That link is also part of our licence duties (section 8.2).

### 9.3 `health`

It asks the services one question over their private pipe. It starts, repairs and changes nothing.

| What it finds, checked in this order | Exit code | `reason` |
|---|---|---|
| The app holds the set-up lock, because it copies, updates or starts the services right now | 21 | `updating` during an update, otherwise none |
| No saved task file (`run\kairosd.task.xml`), so the services were never set up | 20 | none |
| No pipe. The services are stopped, or they stopped themselves after repeated crashes | 20 | none |
| The pipe belongs to another account | 40 | `other_account` |
| The services answer, but refuse the token | 40 | `sign_in_failed` |
| There is a pipe, but the token file is missing or unreadable | 1 | `damaged` |
| The services speak another protocol version, or are not from the installed version | 23 | `version_mismatch` |
| The services are still repairing their records after a start | 21 | none |
| The services work, but the terminal host speaks another protocol version | 23 | `version_mismatch` |
| There is a pipe, but no answer comes in time | 30 | none |
| The services work | 0 | none |

- If the pipe closes without an answer, or the services say that too many connections are open, `kairosctl` tries again until the time is over. Then it ends with 30. Any other refusal is 1 with `internal_error`.
- An idle terminal host is normal and gives 0. So does an old one that still fits and waits for its last terminal to close after an update (KWB-25). When a terminal host crashes, the services notice it and carry on by themselves. When it hangs, the services do not notice, so `health` cannot say it.
- Codes 20, 21 and 23 leave "Open" switched on in NEXUS. That fits, because opening Kairos sets up, starts or updates the services. It also clears the lock after repeated crashes (KWB-24). After 1 and 40 NEXUS switches "Open" off. You can still start Kairos from the Start menu.
- The set-up lock is new. The app holds it until the services answer or the start has failed. It is an open file, so Windows releases it even if the app crashes. Without it, the one question that NEXUS asks after `open` would often give "Not running".
- Code 22 is not used by `health`, because the services do not know what is on the screen.

### 9.4 `open`

**Which program it starts.** Only the app, by its fixed name, in `kairosctl`'s own folder. It never takes that path from the registry, `PATH` or the environment (CWE-426).

**Whether Kairos already runs.** The app holds a named lock in Windows today, so that it runs only once. `kairosctl` looks for that lock. If the app runs, a second start only passes the request on and ends, and no second window opens.

**With which environment.** The app looks for its data folder through `LOCALAPPDATA`. It looks for the agent programs through the search path when it checks your sign-ins. So the contract asks for your normal environment, which `kairosctl` gets from Windows ([`CreateEnvironmentBlock`](https://learn.microsoft.com/en-us/windows/win32/api/userenv/nf-userenv-createenvironmentblock)). `kairosctl` finds the data folder in the same copy, so both use the same one. Agents get their search path from the services, and Windows' own Task Scheduler starts those, so the caller has no influence on it.

**How the request travels.** `kairosctl` writes a request file in the private data folder and gives the app only a random number. Before the very first start the folder does not exist, so `kairosctl` creates it.

- The app accepts exactly 32 characters from 0-9 and a-f, looks in one fixed folder and takes only an ordinary small file (CWE-22, CWE-59). It looks as soon as it starts, before the services are ready.
- It takes a request by renaming it, and acts only if that worked (CWE-367). The request says how long `kairosctl` waits. After that time the app drops it, so the window does not jump up later in a Kairos that was already open.
- It answers in a second file with the same number, written under a temporary name and then renamed. `kairosctl` accepts only the words it knows and builds its own line from them.
- `kairosctl` deletes both files. The app deletes old ones when it starts.

| What happens | Exit code |
|---|---|
| The window exists, is visible and is not minimised | 0 |
| The window is there, but shows the first-start guide or an error that needs a click | 22 |
| The app did not answer in time, or too little time is left to start it | 30 |
| `kairosctl` was started with administrator rights | 12 |
| Kairos is not running, and the caller's job object does not let it start on its own | 41 |
| Windows refuses to start the app, or something else fails | 1 |

Services that are only stopped or still starting do not change these codes. If the window already shows an error with a Retry button, the code is 22. NEXUS asks `health` right after `open`.

**No agent starts by `open` alone.** Kairos can continue agents by itself when its services start, and tells an interrupted agent to go on. In the original this is switched on. After a crash or a restart of the PC, `open` could then start the services and so set agents to work. The contract allows that only if you have switched it on yourself in Kairos. So this fork is installed with that setting off (KWB-18), and `open` never changes it.

**To the front.** The app's present way of running only once already passes on the right to come to the front. `kairosctl` has to pass it to the app it starts. Not verified on Windows yet.

### 9.5 What the build and the installer must do

| The contract asks for | How the fork does it |
|---|---|
| One single file that loads DLLs only from the Windows system folder | Built with Microsoft's toolchain, with the C runtime built in and [`/DEPENDENTLOADFLAG:0x800`](https://learn.microsoft.com/en-us/cpp/build/reference/dependentloadflag). At its start the program also calls `SetDefaultDllDirectories`, for DLLs that are loaded later. The GNU toolchain of the cloud check has no such setting, so a release never comes from there. The package build of that program must read the setting back from the finished file (CWE-427) |
| A crash never looks like another code | Every internal error ends with 1 |
| No administrator rights | The program says so in its manifest. `open` checks it again |
| An entry in the registry that names the file | The installer writes the true, long form of the path. The uninstaller removes the entry only if it still points to its own copy |
| A file inside your profile folder, without links, at most 200 characters | The default folder is `%LOCALAPPDATA%\Programs\<fork name>`. If you pick another folder that breaks a rule, the installer says that NEXUS will not offer Kairos then. An update replaces the file and uses no "current" link |
| Nobody else can change the file or its folders | The installer runs as you and keeps the rights that the folder inherits from your profile. KWB-19 checks owner and rights |

Three values are still open: the id of the entry, the file name and the product name. They wait until the owner has asked the author about the name and has chosen one (section 11, row 2). The owner approves them, and they are written into the contract before the first build of `kairosctl.exe`.

What this does not do:

- Your approval in NEXUS covers `kairosctl.exe` only, not the app or other files beside it.
- The app is unsigned, so the approval does not prove who made the file. A program that already runs as you can replace it, and the question then looks like the one after an update. Say yes only right after you installed a version yourself.
- If your whole profile folder was moved with a link, or if you use an administrator account with User Account Control switched off, NEXUS will not offer Kairos.

### 9.6 Later: `open` with a folder

The contract names this for its second version and asks that nobody builds it yet. The path would tell another program where a project is, so the owner decides first. What this fork would need (KWB-32):

- **Refuse early.** Relative paths, network folders (`\\server\...`) and device paths (`\\?\...`, `\\.\...`) are refused from the text alone, before anything is opened. Then links and drive letters are resolved and the result is checked again: it must be an existing folder on this PC. The app repeats these checks itself.
- **Show, never act.** If the folder belongs to a project, Kairos shows that project. If a folder above it does, Kairos shows the closest one. Otherwise the New Project window opens with the folder filled in, and **you have to click**. Nothing is created before that, and nothing from the folder is run.
- **Wait its turn.** If a form is open, Kairos shows the folder afterwards and never overwrites the form.

## 10. Tests

| Where | What |
|---|---|
| Cloud, every change | Existing tests, Windows compile and lint, new tests for each row. Hostile input for paths, file lists, request numbers and folder names (`&`, `^`, `%`, quotes, line breaks, `..`, very long, non-English) |
| Windows, no install | The test suite, terminal copy and paste, resizing a terminal with long output, long paths, locked files |
| Windows, throwaway install, after your yes | Install, start, upgrade with and without a running agent, uninstall. Check the owner and rights of the installed files and their folder, and that no link is in the path. End the services five times within ten minutes: the app must show the crash state, and a manual start must bring it back. Each row of the two tables in sections 9.3 and 9.4 gives its exit code, with the first `health` before the first start of the app. The small test program that the contract describes for the IDE side passes. In addition, `version --contract 2` gives 11, and all commands run with wrong `LOCALAPPDATA` and `USERPROFILE` values. By hand: `version` uses no network, and `open` changes no setting. After a crash, `open` continues no agent while the setting for that is off |
| Normal use, after your yes | The list below |

1. Check the Smart App Control setting again, and whether a Kairos script install exists.
2. Install, start, and reach "ready" without Retry. The first start has graphics drawing for terminals switched off, the second one on.
3. Add a project from a folder with a space and a non-English letter in its name. Add a second repository. Click a file link.
4. Start Claude Code and Codex. Copy, paste, drop a picture whose path has a space, send one very long prompt, and ask the agent to run `kairos task list`. Open a plain PowerShell terminal.
5. Minimise the window for ten minutes while an agent works. Close it, open it again, agent still running.
6. `version`, `health` and `open`, from NEXUS or from PowerShell, with Kairos running and stopped. Then stop Kairos and call `open` from a test program that passes only `SystemRoot` and a `PATH` with Windows' own folders. The app must show the same projects as before, its sign-in page must find Claude Code and Codex, and an agent must find its tools.
7. Sign out and in, then restart the PC. Services come back, and neither counts as a crash.
8. Install a newer test version once with an agent running and once without. The agent survives, and both services end up on the new version.
9. Finish a task, look at its worktree. Try to uninstall while an agent runs: it must refuse.
10. Uninstall. No task, no running program, no token and no entry for NEXUS left. Projects still there.

Test projects live on a separate drive. The throwaway and normal installs go under your user folder, as they would for anyone, and need about 250 MB there. Administrator prompts stay with you. Nothing uses the graphics card for computing, but the window and the terminals are drawn with it, as in a browser.

Scanners for each release candidate: `pnpm audit`, `cargo audit`, `cargo audit --file apps/desktop/src-tauri/Cargo.lock`, `osv-scanner scan -r .`, `gitleaks git .`, `semgrep scan`, and a comparison of the shipped Node version with the security releases on nodejs.org.

## 11. Decisions

Only the first one is needed now. The rest are the defaults this plan follows unless the owner says otherwise.

| # | Question | Default |
|---|---|---|
| 1 | Go ahead, and how far? | Phases 0 to 2, up to a first test installer that installs and opens. Then a new look before phase 3. A yes also allows compile and test runs on the machine in row 3 |
| 2 | Name of the fork's app | Its own name, identifier and folders, so it can sit beside a real Kairos. "Kairos Fork" is only a working name and changes before anyone else gets a download. The id, the file name and the product name in the NEXUS contract wait for it, so it must be settled before phase 4 |
| 3 | Which Windows machine | Your PC, if Smart App Control is off (checked first). GitHub's own Windows machines are [free for public repositories](https://docs.github.com/en/billing/concepts/product-billing/github-actions) and are the alternative, if you switch Actions on in the fork |
| 4 | Installing on your PC | Asked separately each time: missing build tools, throwaway installs in phases 2 to 4, and the normal install in phase 5 |
| 5 | Offering downloads to others | Not part of this plan. Comes up only after the notices, the security rows and the fork's own name are settled |
| 6 | Should interrupted agents continue by themselves when the services start? | Off at first, with a switch in the settings. The original has it on. Off is safer, because agents run with all your rights |

## 12. Limits of this plan

- Windows 11 on x64 only. Windows on Arm and Windows 10 are left out.
- No automatic updates. Upstream has none in normal builds either. A new version means running the new installer.
- Kairos adds no sandbox for agents.
- What is said about Windows itself comes from reading code and Microsoft's pages, and can change in phase 1.

If something goes wrong once there is a build: look at `health` first, then at the `logs` folder in the fork's data folder. For the script install that exists today, `docs/install.md` has the troubleshooting list.

## 13. Security notes

- **References used:** NIST SP 800-218 PW.1 (secure design and threat modelling) and RV.1 (finding vulnerabilities), NIST SP 800-53 AC-3, AC-6, CM-7, IA-9, SC-28, SC-39, SI-7 and SI-10, and the CWE numbers in the text.
- **Dependencies:** live check on 2026-12-22, results in section 8.1. Three versions need raising before any build is handed out: Vite, Node and `serde_json`.
- **Docs changed:** this page, [README.md](README.md) in this folder, and a notice at the top of the main `README.md`.
- **Assumption to verify:** the installer, the app and the services in the real Task Scheduler have not run on Windows yet. Only the tests have, see [test-runs.md](test-runs.md). The checks in section 10 test the rest.
