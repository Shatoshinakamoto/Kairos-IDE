# Plan: a Windows desktop build of Kairos

Status: **plan only, no code written.** Dated 2026-12-22, read at commit `70c2dd9b`. The owner of this fork decides whether and how far to go (section 11).

This page belongs to an unofficial fork that is not affiliated with haelyra. It is under the same licence as the rest of the repository, AGPL-3.0-only.

## 1. The short answer

A Windows desktop app is realistic. The hard part, running agents and terminals on Windows, is already written upstream. What is missing is the last stretch: a package and installer, a first start that works, Windows folder paths, and Windows keys in the terminal.

- **It compiles for Windows today.** Unchanged, the desktop app and the terminal host both built into real Windows programs in a Linux container. They have not been run on Windows yet.
- **It would not start correctly today.** A packaged app would stop at its first launch for the reasons in section 5, phase 2. Each reason is small and known.
- **It would not be usable straight after that either.** You could not add a project, because every `C:\...` folder is refused, and Ctrl+C in a terminal would interrupt the agent instead of copying.
- **Effort.** About 3 to 5 hours of Claude's working time to a first test installer (phases 0 to 2), another 3 to 5 hours to make it usable (phase 3), and 1 to 2 hours for the commands NEXUS calls (phase 4). Section 6 says what this rests on. Each round on the real PC adds waiting time on top.
- **Main risks.** Agents run with your full Windows rights and no sandbox. The app would be unsigned. The code moves fast upstream, so the fork needs regular merges. Section 7 has the list.

## 2. What was checked, and what was not

Checked on 2026-12-22, in a Linux cloud container, on a scratch copy at commit `70c2dd9b`:

| Check | Result |
|---|---|
| `pnpm install --frozen-lockfile` and `pnpm run build` | Pass |
| `cargo check` of the terminal host for Windows (`x86_64-pc-windows-msvc`) | Pass |
| `cargo check` of the desktop app for Windows (same target) | Pass, 6 warnings about unused code |
| Release build of the desktop app into a Windows `.exe` (GNU toolchain) | Pass in 2 m 31 s, 24.3 MB |
| Release build of the terminal host into a Windows `.exe` (GNU toolchain) | Pass in 29 s, 2.8 MB |
| The background services assembled for Linux, to measure size | 2,752 files, 144 MB on disk, 34 MB compressed |
| Add a project with a Windows path, against the built protocol checker | Refused for `C:\code\app` and `C:/code/app`, accepted for `/code/app` |
| Five crashes in a row with the Windows one-minute restart, against the built code | Locks itself out after the fifth start and was still locked after a simulated 24 hours |

The source was also read in five parts (window pages, desktop core, services, install and update, commands). That gave 187 points, each with a file and line. A second pass checked every point against the source: 159 confirmed, 26 corrected, 2 could not be settled without a Windows PC.

**Not checked:** nothing has run on Windows. The installer estimate (35 to 45 MB to download, about 250 MB on disk) is worked out from the Linux files and the size of the Windows `node.exe`.

## 3. What already works on Windows

These parts have Windows code upstream. The plan reuses them and does not rewrite them.

| Part | State |
|---|---|
| Terminal host | Full Windows version: ConPTY terminals, process groups that end together, a private pipe limited to your account (`services/kairos-pty/rust/src/pty_windows.rs`, `win32.rs`) |
| Background services | Windows folders, named pipes, process stop, Explorer "show in folder" |
| Starting agent CLIs | Handles CLIs that npm installs as `.cmd` files |
| Start at logon | Two Task Scheduler tasks that run as you, without administrator rights (`scripts/service-manager/schtasks.mjs`) |
| Script install | `scripts/install.ps1` installs the services and the `kairos` command. Upstream says contributors ran it on Windows 11 x64 |
| Desktop app | Talks to the services over a pipe and checks who owns that pipe before sending its token. Knows the Windows page addresses. Uses the normal Windows title bar |
| Shortcuts and wording | Ctrl instead of Command for app shortcuts, and most screens already switch between Mac and PC wording |

Upstream lists Windows as its unscheduled "Phase P" (`docs/development-plan-outline.md`). This plan does part of that work early, in the fork. It does not count as upstream's Phase P evidence.

## 4. What is Mac-only

Size: **S** is one or two files, **M** is several files plus new tests, **L** is a new part or a redesign.

| Mac-only today | On Windows it needs | Size | When |
|---|---|---|---|
| App package and DMG (`package-mac.mjs`) | `package-windows.mjs` and an installer. `install.ps1` already looks for that file | M | Phase 2 |
| File permission checks while copying the services into place (`lifecycle/staging.rs`) | A Windows check. Today the check always fails | S | Phase 2 |
| LaunchAgents | Exists: Task Scheduler. Needs fixes to timing, updates and crash handling | M | Phases 2, 3 |
| Terminal starts `/bin/zsh` (`launch-options.ts:25,487`) | PowerShell, or Command Prompt if you prefer | M | Phase 3 |
| Command+C and Command+V in the terminal (`TerminalView.tsx:865`) | Ctrl+C copies when text is selected, Ctrl+Shift+C and Ctrl+V always | M | Phase 3 |
| Menu bar with "New Window" | A Windows menu entry, created without blocking the app | M | Later |
| Opening web pages and other apps (`external.rs`, runs `/usr/bin/open`) | The Windows open call, with the same short allow list | M | Later |
| Prototype canvas and live HTML preview (`preview://localhost`) | The Windows form of that address, in the code and the content policy | L | Later |
| Dragging tasks and tabs inside the window | Pointer-based dragging, because the Windows web view blocks page drags while file drops are on. Menus already offer the same moves | L | Later |
| Holding a restart until agents are safe | The Windows shutdown message | L | Later |
| Keychain for the vault key (`vault/crypto.ts`) | Windows data protection (DPAPI). Today the key would be a plain file | L | Later |
| Sync between computers, email password | The same key store work. Sync refuses to start without it | L | Later |
| Phone access through Tailscale (`packages/remote/src/locate.ts`) | Look for `tailscale.exe`, and Windows help text | M | Later |
| Cluster nodes and screen sharing | Windows SSH paths and tools | L | Later |
| Moving old worktrees to the Trash | Recycle Bin. Today they are deleted for good, so this is off in the fork until done | M | Phase 3 (off), later (bin) |
| Scheduled shell commands | Refused on Windows today, and stays refused until there is a safe design | L | Later |
| See-through "Liquid Glass" window, Menlo and Apple fonts, "Finder" and Homebrew texts | Plain window, Cascadia Mono and Segoe UI, Windows wording | S | Later |
| iMessage, macOS privacy prompts, code signing with Apple, iPhone app | Do not apply to Windows. Hidden there | S | Later |

## 5. The work, in phases

Every phase ends with something you can look at. Nothing goes on your PC before phase 5, and then only after your own yes.

### Phase 0: make the fork its own program

| ID | Work | Size |
|---|---|---|
| KWB-01 | Change notice and "unofficial fork" note. Done with this page, see [the fork's index](README.md) | S |
| KWB-02 | Own name, app identifier, data folder, pipe names, task names and command name, set in one place. Today they are repeated in `tauri.conf.json`, `scripts/service-units.mjs`, `services/kairosd/src/paths.ts`, `lifecycle/support.rs`, the installers and tests. Without this, the fork and a real Kairos would share one data folder and overwrite each other's tasks | M |
| KWB-03 | Failure reports. `scripts/report-failure.mjs` offers to file public issues on `haelyra/Kairos-IDE`. Switch it off in the fork, so our bugs never land on the author | S |
| KWB-04 | Raise two versions: Node 24.22.2 to 24.24.0 or later, and `serde_json` 1.0.154 to 1.0.157 or later (section 8) | S |
| KWB-05 | An About page with the licence, "unofficial fork" and a link to the exact source, plus a file with the notices of all bundled packages. Today the services bundle carries almost none | M |
| KWB-06 | Fork version numbers. The version comes from Git tags, and the fork has none | S |

### Phase 1: Windows checks before Windows features

| ID | Work | Size |
|---|---|---|
| KWB-07 | Compile, lint and test the desktop app for Windows on every change. Upstream's Windows check covers only the terminal host | M |
| KWB-08 | Run the existing Windows logic tests on Windows, list what fails, and fix or explain each one. No test is skipped to get a green result | L |

### Phase 2: installs, starts and uninstalls cleanly

In the order in which a packaged app would fail today:

| ID | Work | Size |
|---|---|---|
| KWB-09 | `package-windows.mjs`: build the app, add the services, make a per-user installer. Needs three things that a copy of the Linux script lacks: starting `pnpm` as a `.cmd`, reading `--version`, and shared helpers that do not sit in the Mac script (it stops when `HOME` is not set) | M |
| KWB-10 | Assemble the services for Windows. `assemble-daemon-payload.mjs:471` refuses Windows today, and the bundled `kairos.cmd` would point at a file that has moved | M |
| KWB-11 | Copying the services into place (`staging.rs`): free-space check, permission check, saving to disk with a writable file handle, a short retry when the virus scanner holds a file, and refusing `\`, drive letters and `..` in the file list (CWE-22) | M |
| KWB-12 | First start (`lifecycle/mod.rs:66`, `daemon.rs`): read the pipe name again after the services have created it, allow more than 10 seconds for the set-up helper, start the clock after copying, and always offer Retry instead of waiting for ever | M |
| KWB-13 | Install folder. The installer's default is the same folder as the data folder (`%LOCALAPPDATA%\Kairos`), so removing the app could touch your data. Use `%LOCALAPPDATA%\Programs\<fork name>` | S |
| KWB-14 | Uninstall. Before files go, stop the services and remove both logon tasks. Refuse while agents run unless you confirm. Keep your projects and history unless you tick a box. The path that `kairos-services remove` uses inside an app is wrong on Windows (`kairos-services.mjs:239-244`) | M |
| KWB-15 | A start-up log file and readable error texts. Today a failed start leaves no trace on Windows | S |
| KWB-16 | Check that both programs run on a clean Windows 11 without the Visual C++ runtime, or build it in | S |
| KWB-17 | A package test that installs, starts, stops and removes the app in a throwaway folder with throwaway names | M |

### Phase 3: usable every day

| ID | Work | Size |
|---|---|---|
| KWB-18 | Windows folders everywhere: the protocol rules that demand a leading `/` (`project-setup.schema.json:10`, `setup.schema.json:136`, `canvas.schema.json:20`, `library.schema.json:53,100`), the New Project wizard, Add Repository, and file links | M |
| KWB-19 | PowerShell as the plain terminal, and Windows copy, paste and select-all keys | M |
| KWB-20 | Crash lock-out. Stop the one-minute restart from renewing the lock, clear it on a manual start, and stop counting a sign-out or shutdown as a crash | M |
| KWB-21 | Updating the app. Installing a newer version must move the services to it. Today they stay on the old version without a word | M |
| KWB-22 | Locked files and long paths: retry deletes and saves, turn on Git's long path support, never delete a worktree for good | M |
| KWB-23 | Long prompts. Windows allows 32,767 characters on a command line, Kairos allows prompts of 65,536 bytes. Pass long text through a private file or standard input | M |
| KWB-24 | Agent fixes: OpenCode gets a damaged search path, model lists are not read from `.cmd` CLIs, and a CLI installed while Kairos runs is not found | M |
| KWB-25 | Security fixes from section 7: access lists on pipes, owner check before sending the token, no double batch file, guarded frames, browser keys off | L |

### Phase 4: the commands NEXUS calls

| ID | Work | Size |
|---|---|---|
| KWB-26 | The small program `kairosctl.exe` with `version` and `health` (section 9) | M |
| KWB-27 | `open`: hand a folder to the app and show the matching project | M |
| KWB-28 | Registration by the installer, so NEXUS can find the program without searching | S |

### Phase 5: prove it on the real PC

| ID | Work | Size |
|---|---|---|
| KWB-29 | The checks in section 10, on your PC, results written down pass or fail | M |

**Later**, one at a time and only if you want them: the rows marked "Later" in section 4.

## 6. Effort

| Part | Claude's working time | Waiting time |
|---|---|---|
| Phases 0 to 2, first test installer | about 3 to 5 hours | at least one Windows run |
| Phase 3, usable | about 3 to 5 hours | two or three Windows runs |
| Phase 4, NEXUS commands | about 1 to 2 hours | one Windows run |
| Phase 5, checks on the PC | about 1 hour | your yes, a PC slot, one sign-out and one restart |
| Each "Later" row | about half an hour (S) to 3 hours (L) | one Windows run each |

These are estimates, not promises. They rest on the measured build times in section 2 (a full Windows build takes 2 to 3 minutes, and each fix needs one or two) and on the number of files named above. The largest unknown is phase 1: nobody has listed how many existing tests fail on Windows. That number will be known at the end of phase 1, and this table gets corrected then.

## 7. Risks and security

### 7.1 Risks to the project

| Risk | How it is handled |
|---|---|
| **Unsigned app.** Windows SmartScreen warns on a downloaded installer. If Smart App Control is switched on, Windows can block the app, and [Microsoft offers no exception for a single app](https://support.microsoft.com/en-us/topic/what-is-smart-app-control-285ea03d-fa88-4d56-882e-6698afdb7003) | Local test builds only. Check the Smart App Control setting before the first install. Never ask anyone to switch protection off |
| **Upstream moves fast.** The fork can fall behind or conflict | Keep our changes in few files, merge upstream regularly, run all checks after each merge |
| **Upstream may ship its own Windows app** and make this work unneeded | Work in phases that are useful on their own, and look at upstream before each phase |
| **The protocol is not frozen yet.** Allowing Windows paths changes it | Do KWB-18 early. The fork's app and services always ship together |
| **Agent CLIs change.** Upstream reviewed their behaviour on macOS only (all 16 manifests) | Test Claude Code and Codex first, mark the others as untested |
| **The licence.** Everything here is AGPL | Section 8.2 |

### 7.2 Threat model

What needs protection: your source code, your agent sign-ins, the access token of the Kairos services, and your Windows account.

Who could attack: a repository or web page with hidden instructions for an agent, another program running as you, another person's account on the same PC, and a tampered download.

| Threat | Today | Control planned | Reference |
|---|---|---|---|
| An agent does something harmful | Agents run with all your rights. Upstream has no sandbox (`docs/kairos-sandboxing.md` is a plan) | Not solved by this build. Said plainly in the installer and the About page. The ask-first mode of each agent CLI stays the only brake | CWE-250, NIST AC-6 |
| Another account reads the service pipe | The services' pipe uses the Windows default, which lets others [open it for reading](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights). Only the token protects it | An access list for your account only, as the terminal host already has | CWE-276, NIST AC-3 |
| A fake service collects the token | The desktop app checks who owns the pipe, the command line tool does not | Same check in every client, before the token is sent | CWE-290, NIST IA-9 |
| A folder name such as `a&calc` runs a command | `kairos.cmd` passes its arguments through two batch files | A real program that takes an argument list, never a batch file | CWE-78, NIST SI-10 |
| A prepared folder path leaves its place | The service file list knows only `/` | Allow list for every path, checked again after resolving links | CWE-22, CWE-59 |
| Hostile content in a preview frame | On Windows the page guard sees the main page only, frames rely on the content policy alone | Guard frames too, keep the policy strict, switch off reload, print and developer keys | CWE-1021, OWASP ASVS |
| Start options weaken the web view | The app checks its own options, but not the variable `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` | Refuse to start when it switches the sandbox off | CWE-15, NIST CM-7 |
| A tampered build tool | Node is checked with SHA-256. The installer builder (NSIS) is checked by Tauri with SHA-1 only | Check it with our own SHA-256 before use | CWE-328, NIST SI-7 |
| Left-overs after uninstall | Logon tasks and the token file would stay | KWB-14 removes both and reports what it kept | NIST SI-12 |
| Secrets in reports or logs | Reports are redacted, but go to the author's repository | KWB-03 switches them off. Logs never contain the token | CWE-532 |

The app installs for one user, needs no administrator rights, and opens no network port by default. Following these references does not make the program certified or compliant with any standard. That needs a formal assessment.

## 8. Dependencies and licence

### 8.1 Dependencies, checked 2026-12-22

| What | Pinned | Result of the live check |
|---|---|---|
| npm packages used at run time | `pnpm-lock.yaml` | `pnpm audit --prod`: no known vulnerabilities |
| Rust crates (554 in three lock files) | `Cargo.lock` | OSV.dev: 7 crates have advisories. Only one is part of the Windows build: `serde_json` 1.0.154 (RUSTSEC-2026-0649, RUSTSEC-2026-0650, RUSTSEC-2026-0659, fixed in 1.0.157) |
| Node, shipped with the app | 24.22.2 | Behind two security releases, 24.22.3 (2026-11-11) and 24.24.0 (2026-12-09). None of the 31 CVE numbers in those releases is in the CISA list of exploited vulnerabilities dated 2026-12-18 |
| Tauri 2.12.7, wry 0.57.3, bundler 2.10.6 | yes | No advisory found |
| WebView2 | part of Windows 11 | Updated by Microsoft |

Nothing new is planned as a dependency except the Windows calls that the `windows-sys` family already provides. Each addition gets its own check.

### 8.2 Licence duties

This is our reading of the licence text, not legal advice.

- `LICENSE`, `CLA.md`, `DCO` and all copyright notices stay as they are.
- A changed version carries a dated notice (section 5a). It is at the top of the main `README.md` and in [the fork's index](README.md).
- Whoever gets the installer must be able to get the exact source (section 6). The About page and `kairosctl version` link to the commit it was built from.
- If phone access is switched on in a changed version, people who use it over the network must be offered the source (section 13). That becomes part of the phone access row.
- The name and logo belong to the author. The fork uses its own display name and says "unofficial fork, not affiliated with haelyra".
- Nothing from this fork goes into the owner's MIT or Apache repositories. NEXUS starts `kairosctl.exe` as a separate program and reads one line of text back.
- No pull request goes to haelyra from here. The owner handles contact with the author.

## 9. The command interface for other programs

### 9.1 What it is

A small Windows program, working name `kairosctl.exe`, that another program can start to ask three questions: which version is this, is it healthy, and please show this folder. The first caller is NEXUS.

The existing `kairos` command does not fit. It is a batch file on Windows, which makes folder names dangerous. It has no health command. It prints its version as plain text, and it cannot open the app.

```mermaid
flowchart LR
  N[NEXUS] -- "argument list, no shell" --> C[kairosctl.exe]
  C -- "one line of JSON, exit code" --> N
  C -- "health: private pipe" --> S[Kairos services]
  C -- "open: request number only" --> A[Kairos app]
  A --> S
```

### 9.2 Rules for every command

1. Start it with a list of arguments, never through a shell or a `.cmd` file.
2. It prints exactly one JSON object on one line of standard output, in UTF-8, also when it fails. Explanations go to standard error.
3. Every answer has `contract` (now 1), `command` and `ok`. New fields can be added. Callers ignore fields they do not know. A change that breaks callers raises `contract`.
4. Answers never contain the token, a pipe name, a folder path or a project name.
5. It refuses to run as administrator.

| Exit code | Meaning |
|---|---|
| 0 | Done. For `health`: ready |
| 1 | Failed |
| 2 | Wrong arguments |
| 3 | Refused for safety |
| 4 | Not known within the time limit |
| 5 | Kairos is not ready or not running |

These match the meanings the `kairos` command already uses.

### 9.3 Finding it

The installer writes the full path and the contract number under the fork's own key in the current user's registry. The caller checks that the path is absolute, on a local drive, and names an existing `kairosctl.exe`. If the key is missing, Kairos counts as not installed. The caller does not search `PATH` or the disk (CWE-426).

### 9.4 `version`

`kairosctl version --json` starts nothing, contacts nothing and answers at once. Call it first.

```json
{"contract":1,"command":"version","ok":true,"product":"kairos-fork","unofficial_fork":true,"version":"0.1.0","commit":"<40 characters>","licence":"AGPL-3.0-only","source":"https://github.com/Shatoshinakamoto/Kairos-IDE"}
```

### 9.5 `health`

`kairosctl health --json --timeout-ms 3000` starts nothing. The time limit can be 500 to 10000 milliseconds.

```json
{"contract":1,"command":"health","ok":true,"state":"ready","terminals":"idle","running_version":"0.1.0"}
```

| `state` | Meaning | Exit code |
|---|---|---|
| `ready` | Works | 0 |
| `recovering` | Starting up, ask again | 5 |
| `stopped` | Installed, not running | 5 |
| `faulted` | Stopped after repeated crashes | 5 |
| `incompatible` | App and services do not fit together | 5 |
| `auth_failed` | The services refused the token, or the pipe belongs to someone else | 5 |
| `not_installed` | The services are not set up yet. Normal before the first start of the app | 5 |
| `unknown` | No answer within the time limit | 4 |

`terminals` is `idle` before the first agent starts. That is normal, not a fault. Ask at most once per second. Every 5 seconds is enough for a status light.

### 9.6 `open`

`kairosctl open --json --timeout-ms 30000 -- C:\code\my-app` brings the app forward, or starts it, and shows the project for that folder.

```json
{"contract":1,"command":"open","ok":true,"match":"exact","next":"shown"}
```

| `match` | `next` | What the person sees |
|---|---|---|
| `exact` | `shown` | The project |
| `inside` | `shown` | The project that contains the folder |
| `none` | `confirm_new_project` | The New Project window with the folder filled in. **The person has to click.** Nothing is created before that |

`open` never creates a project, starts an agent, opens a terminal or runs anything from the folder. It refuses, with exit code 3: relative paths, network folders (`\\server\...`), device paths (`\\?\...`, `\\.\...`), and anything that is not an existing folder. Links are resolved first and the result is checked again.

How the folder travels: `kairosctl` writes it to a new file in the private data folder and gives the app only a random number. The app reads the file once, deletes it, refuses it when it is older than a minute, and checks the folder again itself. The folder name never appears in a window message or in another program's argument list.

An error looks like this:

```json
{"contract":1,"command":"open","ok":false,"error":"folder_not_allowed"}
```

`error` is one of `usage`, `folder_missing`, `folder_not_allowed`, `elevated`, `not_installed`, `timeout`, `failed`.

### 9.7 What NEXUS should do

Look up the path once per start, call `version`, and show the Kairos choice only when `contract` is 1. Call `health` before offering "open". When a person clicks, call `open` with the folder. Treat every answer as untrusted text: limit its size (4 KB is plenty), parse it strictly, and stop waiting after its own time limit plus two seconds.

## 10. Tests

| Where | What |
|---|---|
| Cloud, every change | Existing tests, Windows compile and lint, new tests for each row. Hostile input for paths, file lists, requests and folder names (`&`, `^`, `%`, quotes, line breaks, `..`, very long, non-English) |
| Windows, throwaway folder and names | Services start and stop, package test, terminal copy and paste, long paths, locked files |
| Your PC, after your yes | The list below |

Rules for the PC: test files live on the A: drive where the program allows it, the time slot comes from the project's coordinator, administrator prompts stay with you, and nothing uses the graphics card for computing.

1. Note the Smart App Control setting and whether a Kairos script install exists.
2. Install, start, and reach "ready" without Retry.
3. Add a project from a folder with a space and a non-English letter in its name.
4. Start one agent, copy and paste in its terminal, close the window, open it again, agent still running.
5. `version`, `health` and `open`, from NEXUS or from PowerShell.
6. Sign out and in, then restart the PC. Services come back, no crash lock-out.
7. Install a newer test version over the old one. Services move to it.
8. Uninstall. No task, no running program, no token left. Projects still there.

Scanners for each release candidate: `pnpm audit --prod`, `cargo audit`, `osv-scanner scan -r .`, `gitleaks git .`, `semgrep scan`.

## 11. Decisions

Only the first one is needed now. The rest are the defaults this plan follows unless the owner says otherwise.

| # | Question | Default |
|---|---|---|
| 1 | Go ahead, and how far? | Phases 0 to 4, up to a test installer that is not installed anywhere yet |
| 2 | Name of the fork's app | Its own name, identifier and folders, so it can sit beside a real Kairos. Working name "Kairos Fork" |
| 3 | Where Windows runs happen | Your PC, through the project's coordinator. GitHub's own Windows machines are [free for public repositories](https://docs.github.com/en/billing/concepts/product-billing/github-actions) and are the alternative, if you switch Actions on in the fork |
| 4 | Installing on your PC | Asked separately, right before phase 5 |
| 5 | Offering downloads to others | Not part of this plan. Comes up only after the notices, the security rows and the author's answer are settled |

## 12. Limits of this plan

- Windows 11 on x64 only. Windows on Arm and Windows 10 are left out.
- No automatic updates. Upstream has none in normal builds either. A new version means running the new installer.
- No sandbox for agents.
- Items about how Windows itself behaves come from reading code and Microsoft's pages, and can change in phase 1.

If something goes wrong once there is a build: look at `health` first, then at the `logs` folder in the fork's data folder. For the script install that exists today, `docs/install.md` has the troubleshooting list.

## 13. Security notes

- **References used:** NIST SP 800-218 PW.1 (design review) and RV.1 (find vulnerabilities), NIST SP 800-53 AC-3, AC-6, CM-7, IA-9, SI-7, SI-10, SI-12, OWASP ASVS, and the CWE numbers in section 7.
- **Dependencies:** live check on 2026-12-22, results in section 8.1. Two versions need raising before any build is handed out.
- **Docs changed:** this page, [README.md](README.md) in this folder, and a notice at the top of the main `README.md`.
- **Assumption to verify:** everything in section 5 marked for Windows, on a Windows machine.
