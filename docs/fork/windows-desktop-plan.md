# Plan: a Windows desktop build of Kairos

Status: **plan only, no code written.** Dated 2026-12-22, read at commit `70c2dd9b`. The owner of this fork decides whether and how far to go (section 11). "You" on this page means that owner.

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

**Not checked:** nothing has run on Windows. The installer estimate (35 to 45 MB to download, about 250 MB on disk) is worked out from the Linux files and the size of the Windows `node.exe`.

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
| App packages for macOS and Linux only | `package-windows.mjs` and an installer. `install.ps1` already looks for that file | L | Phase 2 |
| Copying the services into place checks Unix file permissions (`lifecycle/staging.rs`), so it always fails | A Windows check | M | Phase 2 |
| LaunchAgents | Exists as Task Scheduler tasks. Needs fixes to timing, updates and crash handling | M | Phases 2, 3 |
| Folder paths must start with `/` | Windows paths everywhere, also for file links and dropped files | L | Phase 3 |
| A plain terminal starts `/bin/zsh` (`launch-options.ts:25,487`) | PowerShell, or Command Prompt if you prefer | M | Phase 3 |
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
| Prototype canvas and live HTML preview (`preview://localhost`) | The Windows form of that address, in the code and the content policy. Hidden until then, because it would be blank | L |
| Dragging tasks and tabs inside the window | Pointer-based dragging, because the Windows web view blocks page drags while file drops are on. Tasks can be moved with menus instead. **Tabs cannot be rearranged until this is done** | L |
| Phone access through Tailscale (`packages/remote/src/locate.ts`, `external.rs`) | Look for `tailscale.exe`, Windows help pages, keep the PC awake. iPhone and Android then work in the browser. The native iPhone app can only be built on a Mac | M |
| Sync between computers | The same key store work as the Vault. It refuses to start without it | L |
| Cluster nodes and screen sharing | Windows SSH paths and tools | L |
| "New Window" in the Mac menu bar | A Windows menu entry, created without blocking the app | M |
| Clicks on older notifications, recovery after the page crashes | Windows events for both | M |
| "Liquid Glass" window, Menlo and Apple fonts, "Finder", Homebrew and Command key texts | Plain window, Cascadia Mono and Segoe UI, Windows wording | M |

Apple code signing, macOS privacy prompts and the DMG have no counterpart here.

## 5. The work, in phases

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
| KWB-18 | Switch off or hide everything in section 4.2, the prototype view, and the Orchestrator chat until KWB-28 | M |
| KWB-19 | A package test that installs, starts, upgrades, stops and removes the app under throwaway names | M |

KWB-09 to KWB-13 are in the order in which a packaged app would fail today.

### Phase 3: usable every day

| ID | Work | Size |
|---|---|---|
| KWB-20 | Windows folders everywhere: the protocol rules that demand a leading `/` (`project-setup.schema.json:10`, `setup.schema.json:136`, `canvas.schema.json:20`, `library.schema.json:53,100`), the New Project wizard, Add Repository, file links, files dropped from Explorer on a terminal, a prompt or the workbench, and opening and signing agent contracts | L |
| KWB-21 | The terminal keys and shell rows of section 4.1 | M |
| KWB-22 | Terminal behaviour: tell the terminal that its output comes from Windows, so resizing does not lose or double lines, and check that agents keep working while the window is minimised or covered | M |
| KWB-23 | The `kairos` command for agents: found after an app install, and a real program instead of a batch file, so that text with `&`, `%` or quotes arrives unchanged (CWE-78) | M |
| KWB-24 | Crash lock-out. Stop the one-minute restart from renewing the lock. A manual start clears the lock, the count and the marker file `kairosd.fault`. Reaching "ready" removes only the marker, and the count ends after ten minutes without a crash. A sign-out or shutdown does not count as a crash | M |
| KWB-25 | Updating the app. After a newer version is installed, the app moves both services to it when it starts. The terminal host moves when no terminal is open, and the app says so until then. Old copies are removed. Today the services stay on the old version without a word | M |
| KWB-26 | Locked files and long paths: retry deletes and saves, turn on Git's long path support, keep finished worktrees and show how much space they use | M |
| KWB-27 | Long prompts. Windows allows [32,767 characters on a command line](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw), Kairos allows prompts of 65,536 bytes. Put long text in a private file that the first prompt points to | M |
| KWB-28 | Agent fixes: OpenCode gets a damaged search path, model lists are not read from `.cmd` CLIs, and a program in a folder that was not on the search path when Kairos started is not found. The Orchestrator chat runs only a fixed list of commands and refuses the rest. It cannot ask, because its runs have no screen (section 7) | M |
| KWB-29 | Protect the services' pipe: limited to your account, closed to other computers, and an owner check in the command line tool and the hooks. The services run on Node, which cannot do either, so this needs a small native part (upstream describes the same need in `docs/modules/m1-coordinator.md`, section 4.3) | L |
| KWB-30 | Protect the window: guard frames, switch off the reload and print keys, refuse web view settings that remove the sandbox (section 7) | M |

### Phase 4: the commands NEXUS calls

| ID | Work | Size |
|---|---|---|
| KWB-31 | The small program `kairosctl.exe` with `version`, `health` and `open` without a folder (section 9, contract 1). It works when the caller gives it almost no environment, and starts the app with your normal one. The app takes the request, shows its window and answers. Needs two small changes in the services: they tell their own version when asked, and a health question must not start the file scan that every new connection starts today, or fill the log | L |
| KWB-32 | `open` with a folder (contract 2): the folder checks, a new read-only question in the services that finds the project for a folder, including projects without Git and agents' worktrees, and the New Project window with the folder filled in | M |
| KWB-33 | The installer puts `kairosctl.exe` in place as an ordinary file and writes the entry that points to it. The uninstaller removes both. Both wait briefly for a running `kairosctl.exe` | S |

KWB-31 and KWB-33 are enough for the first NEXUS version that opens this fork, because it passes no folder. KWB-32 comes last. NEXUS may use it only after the owner allows it to pass a folder, a question that belongs to the NEXUS plan. You can use it from a terminal either way.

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

Rates used: S 10 to 15 minutes, M 30 to 45 minutes, L 1.5 to 2 hours, each with tests and documentation. These are estimates, not promises. Compiling the two programs took about 3 to 4 minutes in the Linux container. The time for a complete installer on a Windows machine has not been measured. The largest unknown is KWB-08, because nobody has counted how many existing tests fail on Windows. That number is known after phase 1, and this table gets corrected then.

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
- Whoever gets the installer must be able to get the exact source (section 6). The About page and `kairosctl version` link to the commit it was built from.
- As soon as program code changes, the phone and web pages of the fork must offer our source to the people who use them (section 13), because the fork still contains phone access. That is part of KWB-05.
- The licence gives no clear right to the Kairos name and logo, so we treat them as the author's. The fork gets its own name and icon.
- Nothing from this fork goes into the owner's MIT or Apache repositories. NEXUS starts `kairosctl.exe` as a separate program and reads an exit code and one line of text back.
- No pull request goes to haelyra from here. The owner handles contact with the author.

## 9. The command interface for other programs

### 9.1 What it is

A small Windows program, working name `kairosctl.exe`, that another program can start to ask three things: which version is this, is it healthy, and please show Kairos. The first caller is NEXUS.

The existing `kairos` command does not fit. It is a batch file on Windows, which makes folder names dangerous. It has no health command. It prints its version as plain text, and it cannot open the app.

**Two contracts.** Contract 1 has `version`, `health` and `open` without a folder. Every call in it is constant. Contract 2 adds `open` with a folder (section 9.7). A program built with KWB-31 speaks only contract 1, and one with KWB-32 speaks both.

**Who decides.** The binding contract page will be written in the NEXUS Engine repository, under that project's own licence and from its own launch rules. This fork implements that page. This section is the fork's side of it, fitted to the wishes NEXUS sent on 2026-12-22. Where the two differ, the NEXUS page counts and this section gets corrected. The names, words and numbers below are placeholders until that page is published. No format, text or code moves from this repository to NEXUS.

```mermaid
flowchart LR
  N[NEXUS] -- "argument list, no shell" --> C[kairosctl.exe]
  C -- "exit code, one line of JSON" --> N
  C -- "health: private pipe" --> S[Kairos services]
  C -- "open: request number" --> A[Kairos app]
  A -- "answer file" --> C
  A --> S
```

### 9.2 Rules for every command

1. Start it with a list of arguments, never through a shell or a `.cmd` file. It never reads standard input.
2. **The exit code alone is enough to decide.** The JSON is only for showing text. The exit code stays the same when nobody reads the output or it cannot be written.
3. It prints exactly one JSON object on one line of standard output, at most 4 KB, also when it fails. The object is flat and holds ASCII characters only. Explanations for people go to standard error.
4. Every answer has `contract`, `command` and `ok`. `ok` is true exactly when the exit code is 0. `command` is empty when the command word is missing or unknown. New fields can be added, and callers ignore fields they do not know.
5. `--contract` is required everywhere, and `--timeout-ms` is required for `health` and `open`. A missing argument, a number outside the range or a contract the program does not speak ends with 2, and nothing else happens. A change that breaks callers, or a new way to call, gets a new contract number.
6. Answers and explanations never contain a token, a pipe name, a file path, a Windows user name, a project name or an internal id. Version texts have at most 64 characters: letters, digits, dot, plus and hyphen. Anything else that the services send is left out.
7. **It needs almost no environment.** `SystemRoot` and a `PATH` with only Windows' own folders are enough. It ignores the caller's `LOCALAPPDATA`, `USERPROFILE`, `HOME`, `TEMP`, `KAIROS_*` and current folder. It takes your data folder from a fresh copy of your normal environment, which it asks Windows for (section 9.6). The app gets the same copy, so both use the same folder. Not tested yet. KWB-31 tests it with missing and with wrong variables.
8. `version` and `health` start no other program and change no file, so a caller may end them at any time.
9. It is one single program file that brings no DLL files. It loads DLL files only from Windows' own system folder (CWE-427).

| Exit code | Commands | Meaning | `error` |
|---|---|---|---|
| 0 | all | Done. For `health`: ready. For `open`: the Kairos window exists and is not minimised | none |
| 1 | all | Failed | `failed` |
| 2 | all | Wrong arguments, or a contract it does not speak | `usage`, `contract` |
| 3 | `open` | Refused, because it was started as administrator | `elevated` |
| 4 | `health`, `open` | No answer within the time limit | `timeout` |
| 5 | `health` | Not running | `not_ready` |
| 5 | `open` | Kairos could not be started | `not_started` |
| 6 to 10 | `health` | One number for each other state, see 9.5 | `not_ready` |
| 11 | `open` | Contract 2 only: the folder is refused | `folder_missing`, `folder_not_allowed` |

A caller treats every other number as "unknown". Windows itself uses other numbers when a program crashes.

An error looks like this:

```json
{"contract":1,"command":"open","ok":false,"error":"elevated"}
```

### 9.3 Finding it

The installer puts `kairosctl.exe` into the program folder as an ordinary file. It writes the full path to `HKEY_CURRENT_USER\Software\<fork name>\Interface`, text value `Path`. The name becomes final with KWB-02. If the entry or the file is missing, Kairos counts as not installed. The caller does not search `PATH` or the disk (CWE-426).

The entry is only a hint, because any program that runs as you can change it. NEXUS plans its own checks for the file. This is what the installer does to pass them:

| NEXUS plans to accept the file only if | What the installer does |
|---|---|
| It is on a local drive, inside your profile folder | The default folder is `%LOCALAPPDATA%\Programs\<fork name>`. If you pick a folder outside your profile, the installer says that NEXUS will not offer Kairos then |
| The path ends in `kairosctl.exe` and has at most 200 characters | It warns when the folder you pick makes the path too long |
| No junction or symbolic link is in the path | It creates none. There is no "current" link that moves between versions. The entry holds the true, long form of the path |
| You, Administrators or SYSTEM own it, and no other ordinary account can write to it | It runs as you, so you own the files. Files and folder keep the rights they inherit from your profile folder. KWB-19 checks both |
| You approved exactly this file | The path stays the same after an update, but the file changes. So NEXUS asks you again after each update |

What this does not do:

- The approval covers `kairosctl.exe` only, not the app or other files beside it.
- The app is unsigned, so the approval does not prove who made the file. A program that already runs as you can replace it, and the question then looks like the one after an update. Say yes only right after you installed a version yourself.
- If your whole profile folder was moved with a link, NEXUS will not offer Kairos.

### 9.4 `version`

`kairosctl version --contract 1` contacts nothing and answers at once. Exit code 0 means that it speaks contract 1. It has no time limit argument. A caller waits at most 5 seconds and then treats the answer as unknown. KWB-19 measures the real time, because a virus scanner may look at an unsigned program first.

```json
{"contract":1,"command":"version","ok":true,"product":"kairos-fork","unofficial_fork":true,"version":"0.1.0","commit":"<40 characters>","licence":"AGPL-3.0-only","source":"https://github.com/Shatoshinakamoto/Kairos-IDE/tree/<40 characters>"}
```

`source` is the public web address of the exact source, for people. A caller does not need it.

### 9.5 `health`

`kairosctl health --contract 1 --timeout-ms 3000` answers within the limit, which can be 500 to 10000 milliseconds.

```json
{"contract":1,"command":"health","ok":true,"state":"ready","terminals":"idle","running_version":"0.1.0"}
{"contract":1,"command":"health","ok":false,"error":"not_ready","state":"stopped"}
```

| Exit code | `state` | Meaning | Offer "open"? |
|---|---|---|---|
| 0 | `ready` | The services work | Yes |
| 1 | `unknown` | The question failed, see below | Yes |
| 2 | none | Wrong arguments, or a contract it does not speak | No |
| 4 | `unknown` | No answer in time | Yes |
| 5 | `stopped` | Installed, but not running or only just starting | Yes |
| 6 | `starting` | The services are starting or repairing themselves. Ask again | Yes |
| 7 | `crashed` | Stopped after repeated crashes. Opening Kairos is the way out (KWB-24) | Yes |
| 8 | `not_set_up` | The services do not exist yet, or are being copied into place right now. Normal before and during the first start of the app. After `open`, ask again | Yes |
| 9 | `mismatch` | The services have another version than the program. Opening Kairos moves them (KWB-25). If it stays, run the newest installer again | Yes |
| 10 | `refused` | The services refused the token, or the pipe belongs to someone else. Restart the PC. If it stays, do not use Kairos and look at the logs | No |

How it decides, in this order:

1. No saved task file (`run\kairosd.task.xml`): 8.
2. No pipe: 7 when the marker `run\kairosd.fault` exists, otherwise 5.
3. The pipe belongs to another account, or the services refuse the token: 10.
4. The services speak another protocol version: 9.
5. The token file is missing, the pipe closes without an answer, or the answer is any other refusal or unreadable: 1.
6. The services answer: 0 or 6. No answer in time: 4.

More about the answer:

- `running_version` is the version of the services that answered. It can differ from the program's own version after an update.
- `terminals` is `idle`, `starting`, `running` or `problem`. `idle` means that no terminal host is running. That is normal before the first agent, and it is also what you see after the host ended. With `problem` the exit code stays 0 or 6, because opening Kairos is still right. The caller may show a note.
- Both are given only for `ready` and `starting`.
- No timer is needed. A caller asks when a person wants to know, and a few times after `open`. How often is for the caller to decide, once per second at most. The very first start takes longest, because the services are copied into place. That time has not been measured yet.

### 9.6 `open`

`kairosctl open --contract 1 --timeout-ms 30000` starts Kairos if needed and shows its window. If Kairos already runs, it shows the window that is there and opens no second one. The limit can be 1000 to 120000 milliseconds.

```json
{"contract":1,"command":"open","ok":true}
```

It never creates a project, starts an agent or opens a terminal. It refuses to run as administrator, because Kairos and every agent would get those rights. `version` and `health` work either way. After exit code 4 the window can still appear, because the app may only have been slow to start.

**Which program it starts.** Only the app, by its fixed name, in `kairosctl`'s own folder. It never takes that path from the registry, `PATH` or the environment (CWE-426).

**With which environment.** The app looks for its data folder through `LOCALAPPDATA`. It looks for the agent programs through the search path when it checks your sign-ins. So it must not get the bare environment that `kairosctl` got.

- `kairosctl` asks Windows for a fresh copy of your normal environment ([`CreateEnvironmentBlock`](https://learn.microsoft.com/en-us/windows/win32/api/userenv/nf-userenv-createenvironmentblock), with your own account and nothing taken over from the caller). It removes every `KAIROS_*` entry from it.
- Agents get their search path from the services, not from the app. Windows' own Task Scheduler starts the services, so the caller has no influence on that.

**Free from the caller.** The app starts without the caller's output handles, outside the caller's process group and job objects, and with your profile folder as its current folder. A job object is a Windows group of programs that can be ended together. A program can leave one [only if the job allows it](https://learn.microsoft.com/en-us/windows/win32/procthread/process-creation-flags), and [jobs can lie inside each other](https://learn.microsoft.com/en-us/windows/win32/procthread/nested-jobs). So `kairosctl` starts the app paused and checks that it is in no job. If it still is in one, `kairosctl` ends it before it runs anything and returns 5. Otherwise Kairos could be closed together with the caller. When Kairos already runs, this check is skipped, because the second start only passes the request on and ends.

**How the request travels.** `kairosctl` writes a request file in the private data folder and gives the app only a random number. Before the very first start the folder does not exist, so `kairosctl` creates it.

- The app accepts exactly 32 characters from 0-9 and a-f, looks in one fixed folder and takes only an ordinary small file (CWE-22, CWE-59). It looks as soon as it starts, before the services are ready.
- It takes a request by renaming it, and acts only if that worked (CWE-367). The request says how long `kairosctl` waits. After that time the app drops it, so the window does not jump up later in a Kairos that was already open.
- It answers in a second file with the same number, written under a temporary name and then renamed. `kairosctl` accepts only the words it knows and builds its own line from them.
- `kairosctl` deletes both files. The app deletes old ones when it starts.

**Bringing the window forward.** Windows decides which program may come to the front and may only flash the taskbar button. So exit code 0 means that the window exists and is not minimised, not that it is in front. Not verified yet, checked in phase 5.

### 9.7 `open` with a folder (contract 2)

`kairosctl open --contract 2 --timeout-ms 30000 -- C:\code\my-app` does the same and shows the project for that folder. `--` without a folder, an empty folder or a second folder is a wrong argument, so a lost value never turns into the call without a folder. With `--contract 1` a folder is a wrong argument too.

```json
{"contract":2,"command":"open","ok":true,"next":"shown","match":"exact"}
```

| `match` | Meaning |
|---|---|
| `exact` | The folder belongs to a project |
| `inside` | A folder above it belongs to a project. The closest one wins |
| `none` | No project uses this folder |

| `next` | What the person sees |
|---|---|
| `shown` | The project. If several projects share the folder, the one used last |
| `confirm_new_project` | The New Project window with the folder filled in. **The person has to click.** Nothing is created before that |
| `waiting` | Kairos is still starting, or something else is on screen first: the first-start guide or an open form. Kairos shows the folder afterwards and never overwrites the form. `match` is left out when it is not known yet |

It runs nothing from the folder.

**What it refuses, with exit code 11.** Relative paths, network folders (`\\server\...`) and device paths (`\\?\...`, `\\.\...`) are refused from the text alone, before anything is opened. Then links and drive letters are resolved, the `\\?\` that Windows puts before an ordinary local folder is removed, and the result is checked again: it must be an existing folder on this PC. The app repeats these checks on the folder it finds in the request file. After 11 a caller can still offer `open` without a folder.

The folder is visible in `kairosctl`'s own argument list, to programs that run as you.

### 9.8 What NEXUS plans to do

None of this is built. Today the NEXUS plan starts no Kairos program on Windows, and its own launch rules must be reviewed first. The contract page will say what counts. This fork relies on these points:

1. When its page opens, NEXUS only looks for the entry and the file and starts nothing.
2. When the person asks for a check and approves exactly this file, NEXUS calls `version` and then `health`. It offers "Open" only if `version` ended with 0 and the table in 9.5 says yes.
3. NEXUS starts `kairosctl` without a console window, and stops waiting two seconds after the time limit it passed.
4. After `version` or `health` it may end everything they started, which is nothing. After `open` it ends only `kairosctl`, not Kairos. Every job object around `open` lets started programs leave it.
5. NEXUS decides by exit code. It treats the text as untrusted, limits its size, parses it strictly and shows its own wording.

## 10. Tests

| Where | What |
|---|---|
| Cloud, every change | Existing tests, Windows compile and lint, new tests for each row. Hostile input for paths, file lists, request numbers and folder names (`&`, `^`, `%`, quotes, line breaks, `..`, very long, non-English) |
| Windows, no install | The test suite, terminal copy and paste, resizing a terminal with long output, long paths, locked files |
| Windows, throwaway install, after your yes | Install, start, upgrade with and without a running agent, uninstall. Check the owner and rights of the installed files and their folder, and that no link is in the path. End the services five times within ten minutes: the app must show the crash state, and a manual start must bring it back. Each row of the table in section 9.5 gives its exit code, with the first `health` before the first start of the app. All commands also run with only `SystemRoot` and a `PATH` with Windows' own folders, with wrong `LOCALAPPDATA` and `USERPROFILE` values, without input, with closed output, and inside job objects that do and do not let programs leave |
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
| 2 | Name of the fork's app | Its own name, identifier and folders, so it can sit beside a real Kairos. "Kairos Fork" is only a working name and changes before anyone else gets a download |
| 3 | Which Windows machine | Your PC, if Smart App Control is off (checked first). GitHub's own Windows machines are [free for public repositories](https://docs.github.com/en/billing/concepts/product-billing/github-actions) and are the alternative, if you switch Actions on in the fork |
| 4 | Installing on your PC | Asked separately each time: missing build tools, throwaway installs in phases 2 to 4, and the normal install in phase 5 |
| 5 | Offering downloads to others | Not part of this plan. Comes up only after the notices, the security rows and the fork's own name are settled |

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
- **Assumption to verify:** nothing in this plan has run on Windows yet. Phase 1 and the checks in section 10 test it.
