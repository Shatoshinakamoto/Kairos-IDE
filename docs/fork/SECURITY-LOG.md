# Security log of this fork

Newest first. This page belongs to an unofficial fork that is not affiliated with haelyra. It lists what changed for security in the fork only. An entry here is a record, not a certificate: no formal assessment has been made.

## 2026-12-26 — A link to a network share in a contract is not looked up (KWB-08)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-522, CWE-400, CWE-918
- **Severity:** not scored, found by the review of this fork's own change, before any release
- **Affected:** `lintContract` in `packages/domain/src/development/contract.ts`
- **What changed:** the check of an agent contract looks whether each linked file exists. With Windows paths understood, a link such as `\\server\share\plan.md` would have been looked up as well. Windows then contacts that server, may offer it your sign-in, and the service waits for the answer. Such a link is now reported and never looked up
- **Why it is secure now:** a text that a model or an agent wrote cannot make the service contact a computer of its choice
- **Verification:** `node --test packages/domain/test/development-contract.test.mjs`; the test fails when the link is looked up

## 2026-12-26 — Links are refused on Windows too (KWB-08)

- **Type:** patch
- **CVE / CWE / advisory:** none for this project; CWE-59, CWE-367, CWE-522. The same behaviour of Windows is described for another language in CVE-2025-0913
- **Severity:** not scored, found by the first test run on a real PC, before any release
- **Affected:** about 25 places that open a file in the support folder, a project folder or a worktree: launch context, vault file and key, scope files, task files, matcher, synced files, transcripts, contracts, the assistant's file tool
- **What changed:** macOS and Linux open these files with a flag that refuses a link (`O_NOFOLLOW`). Windows has no such flag, Node leaves it out without a word, and the link was followed. New files made with "must not exist yet" also followed a link whose target was missing. One helper, `openNoFollow`, now looks at the path before the open and compares the open file with it afterwards. Where a folder may not lead outside, its real path is checked too, because Node does not report every kind of folder link on Windows
- **Why it is secure now:** an agent that plants a link in its task folder no longer gets a file from elsewhere into a launch context or a sync, and cannot make the service write to a place of its choice
- **Limits:** hard links are not covered on any system. For folder links by volume number, the real path of the folders for tasks, projects and scopes is checked. The folder `user` and the private folders directly in the support folder are not; making a link there needs your own rights
- **Verification:** `node --test packages/context/test/open-no-follow.test.mjs packages/domain/test/open-no-follow.test.mjs` on Linux, also in the way that Windows takes. Wine cannot make links, so the real links are open for the next run on a PC

## 2026-12-26 — A deleted folder no longer keeps a processor core busy (KWB-08)

- **Type:** patch
- **CVE / CWE / advisory:** none of this program; CWE-835, CWE-400. The behaviour is in libuv, which Node uses (reported in nodejs/node issue 61398)
- **Severity:** not scored, found by a test run on a real PC, before any release
- **Affected:** all four places that watch a folder: `services/kairosd/src/schedule/builds.ts`, `services/kairosd/src/ksp/status-drivers.ts`, `services/kairosd/src/sync/files/service.ts`, `packages/context/src/files/service.ts`
- **What changed:** on Windows, watching a folder that is then deleted reports the folder itself without end and raises no error. The services then used a full core until they ended. All four places now watch through `packages/context/src/watch-folder.ts`, which closes the watcher at the first such report, and each watches again when its folder is back
- **Why it is secure now:** the loop is ended inside the first report, also when the folder was made again at once. Nothing is read from a folder that is reported as deleted
- **Verification:** `packages/context/test/watch-folder.test.mjs` with a stand-in for Windows, and on Windows with real folders (passed on a Windows 11 PC on 2026-12-26 at `67e0716ed`); two tests in `services/kairosd/test/builds.test.mjs`. All 242 test files of the context package and the services ran on Linux: 3 fail there with and without the change
- **Still open:** a watched folder that is moved within its drive reports nothing, on Windows as before

## 2026-12-26 — Paths and names are checked by the rules of Windows (KWB-08)

- **Type:** patch
- **CVE / CWE / advisory:** none; CWE-22, CWE-41, CWE-67, CWE-69, CWE-178
- **Severity:** not scored, found by the first test run on a real PC, before any release
- **Affected:** `packages/library`, `packages/domain/src/development`, `packages/domain/src/artifacts.ts`, `packages/git`, `packages/providers`, `services/kairosd/src/project-setup`, `files-api`, `development`
- **What changed:** these checks knew only "/" and exact spelling. On Windows they passed `..\..\x` in a module file, a new folder named `..\x`, a credential file written with "/", in other case, by its short name or as a stream, and names such as `NUL` or `a:b`, under which a file is lost. The file window accepted other names of the folder `.git`, such as `.git.` or `GIT~1`, so a client that may only save project files could have written a Git hook. The check that Kairos' own folder lies outside an agent's worktree never refused anything there, and the check that protects the primary checkout could be passed with another spelling
- **Why it is secure now:** each check compares one form of a path, made by the rules of the system it runs on, and refuses what has no such form
- **Verification:** the tests of these packages give Windows paths on every system. `services/kairosd/test/windows-names.test.mjs` is new

## 2026-12-26 — Programs are found, started and ended by the rules of Windows (KWB-08)

- **Type:** patch
- **CVE / CWE / advisory:** none; CWE-78, CWE-184, CWE-426, CWE-20, CWE-404, CWE-532
- **Severity:** not scored, found by the first test run on a real PC, before any release
- **Affected:** `services/kairosd/src/qchat`, `windows-command.ts`, `model-catalog.ts`, `latex/tectonic.ts`, `launch/copilot.ts`, `vault/exec.ts`, `services/kairos-pty/src`, `packages/git/src/gh.ts`, `apps/cli/src/cli.ts`
- **What changed:** `kairos.cmd` and the `.cmd` files of npm are read, and the program behind them is started with a list of arguments. The Unix folders `/usr/local/bin` and `/opt/homebrew/bin` are no longer searched on Windows, where they are folders on the current drive, and neither is an entry of the search path without its drive, such as `\tools`. The list of refused programs of the Vault knows `C:\tools\ENV.EXE`, `cmd /c` and PowerShell (the Vault itself is still off on Windows). A stopped `gh repo clone` ends the git below it. In the Node terminal host, closing one terminal no longer ends the host with all others; the Windows build carries the Rust host, which did not have this fault. Copilot's repeated prompt is kept out of error texts there too (CWE-532)
- **Why it is secure now:** no shell reads text that a model wrote, and another account cannot place a program where Kairos looks
- **Verification:** the tests beside these files; `services/kairosd/test/vault.test.mjs` checks both rules on every system

## 2026-12-26 — A file is replaced while somebody reads it, and an edit is never overwritten by the wait (KWB-08)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-367, CWE-755
- **Severity:** not scored, found by the first test run on a real PC, before any release
- **Affected:** `packages/domain/src/replace-file.ts` and `packages/context/src/replace-file.ts` (new), and every place in the services and the command line that writes a new file and renames it over the old one
- **What changed:** Windows refuses that rename while any program has the old file open, for example a virus scanner. A change was then refused at random. The rename is now tried again for at most 1.3 seconds, on Windows only
- **Why it is secure now:** for files that other programs write too (a file saved in the editor, synced files, scope files), the old content is compared again before every further try. When it changed, the save ends as a conflict
- **Verification:** `node --test packages/domain/test/replace-file.test.mjs packages/context/test/replace-file.test.mjs`

## 2026-12-26 — Backups before a database upgrade work on Windows (KWB-08)

- **Type:** patch
- **CVE / CWE / advisory:** none; CWE-755, NIST CP-9, CP-10
- **Severity:** not scored, found by the first test run on a real PC, before any release
- **Affected:** `packages/storage/src/migrations.ts`, `restore.ts`, `backups.ts`
- **What changed:** a finished backup is flushed through a handle with write access, in one shared place (`flush.ts`). Before, Windows refused the flush (EPERM), so the daily backup, the backup before an upgrade and the restore all failed there
- **Why it is secure now:** an upgrade still starts only after its backup is checked and on the disk, and now that step can succeed on Windows. It failed closed before: no upgrade ran and no data was changed
- **Verification:** `node --test packages/storage/test/flush.test.mjs packages/storage/test/migrations.test.mjs packages/storage/test/backup-restore.test.mjs`, 19 pass on Linux. `migrations.test.mjs` with the Windows Node in Wine: 6 of 10 failed before, as on the PC, now the 3 that wait for a Unix signal. Not yet run again on the PC

## 2026-12-26 — A failed update puts the old version back, and the uninstaller checks where your data is (KWB-11, KWB-14, review)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-73, CWE-367, CWE-282, CWE-20, NIST SI-17, CP-10
- **Severity:** not scored, found in a review before any release
- **Affected:** `apps/desktop/src-tauri/windows/installer.nsi`, `folder-rules.nsh`, `English.nsh`
- **What changed:** the old program files are set aside and come back when an update fails or is cut off. Before, such an update left no working program. The uninstaller stops when your data lies in a folder that it deletes, for example after a later change of `KAIROS_SUPPORT`. Before, it could delete that data. Outside your profile you become the owner of the program folder, and the folder is checked again for being empty. A quoted `/D=` ends at its quote. The uninstaller answers 5 when something of the program is left
- **Why it is secure now:** a failure no longer leaves half a program, a changed variable cannot cost you your data, and nobody else keeps control over the program folder
- **Verification:** `node --test apps/desktop/test/windows-installer.test.mjs`, 25 pass and none skipped, with Wine and stand-in programs. Not yet run on Windows

## 2026-12-26 — The Windows package holds only what its source says (KWB-09, KWB-10, review)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-345, CWE-362, CWE-22
- **Severity:** not scored, found in a review before any release
- **Affected:** `apps/desktop/scripts/package-windows.mjs`, `package-shared.mjs`, `assemble-daemon-payload.mjs`, `windows-tools.mjs`, `pe-imports.mjs`, `scripts/cli-runtime.mjs`, `scripts/install-cli.mjs`, `scripts/install.ps1`
- **What changed:** old results of TypeScript are deleted before a build, and only folders from a fixed list. A lock keeps a second build out. The state of the source is asked again after the build. The app program must name this package and this version. The build record says when the terminal host was given from outside. A start through a linked folder no longer ends without a word and with exit code 0
- **Why it is secure now:** a package that names a commit holds the result of that commit, except for a change by hand in `node_modules`, which the page names as a limit
- **Verification:** 90 tests passed and 1 was skipped on Linux, and one check build of a throwaway package. Not yet run on Windows

## 2026-12-26 — The package test cannot reach a real installation (KWB-19, review)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-15, CWE-22, CWE-59, CWE-73, CWE-200, CWE-367, CWE-532
- **Severity:** not scored, found in a review before the first run
- **Affected:** `conformance/packaging/drill-windows.mjs`
- **What changed:** variables of a real Kairos no longer reach the test. Version numbers from a build record are checked before they become part of a path. Only names of the test are deleted. A window is closed by its process id and its program file together. The result hides account ids and the short names of user folders. A test that was cut off can be cleaned up with `--clean`
- **Why it is secure now:** by reading and with stand-ins, the test ends and deletes only what has its own throwaway names
- **Verification:** `node --test conformance/test/packaging/drill-windows.test.mjs`, 21 pass on Linux and 1 skipped; 20 of 22 with Node for Windows in Wine. Not yet run on Windows

## 2026-12-26 — Sign-in windows no longer start in the program folder (KWB-28, second part)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-427, NIST AC-6
- **Severity:** not scored, no known attack
- **Affected:** `apps/desktop/src-tauri/src/accounts_windows.rs`
- **What changed:** the window started an agent's sign-in in its own current folder, which is the program folder. It now starts in your user folder. The window also looks for agent programs in the folders where the services look, after the normal search path
- **Why it is secure now:** an agent does not get the program folder as its workspace by accident, and a file in one of the added folders never replaces a program that Windows finds itself
- **Verification:** built for Windows, and run in Wine with a stand-in program. Not yet run on Windows

## 2026-12-26 — The Windows installer deletes only its own folder and follows no link (KWB-11, KWB-14, KWB-15)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-22, CWE-59, CWE-73, CWE-178, CWE-367, NIST SI-17
- **Severity:** not scored, preparation for the Windows build
- **Affected:** apps/desktop/src-tauri/windows/folder-rules.nsh, installer.nsi
- **What changed:** the program folder must be a full path on a local drive, new or empty or our own, and apart from the data folder, KAIROS_SUPPORT and the web view's folder. Windows resolves links, short names and ".." before the paths are compared. Folders are deleted name by name, and a link is deleted as a link. A `/D=` that NSIS would silently drop is read back and refused with a reason
- **Why it is secure now:** a wrong or manipulated path is refused instead of deleting the user's files. The uninstaller works only in the folder that the registry names and that holds our files. Unknown answers stop the work
- **Verification:** node --test apps/desktop/test/windows-installer.test.mjs, 18 pass and 1 skipped with Wine and a dummy payload. Links could not be deleted in Wine. Not yet run on Windows

## 2026-12-26 — The installer needs no administrator rights and keeps the program private (KWB-11)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-732, CWE-362, NIST AC-6, CM-7
- **Severity:** not scored
- **Affected:** apps/desktop/src-tauri/windows/installer.nsi, folder-rules.nsh
- **What changed:** installation for one user under HKCU only, with no service, driver, search path, file type, link type or autostart entry, and no download. Outside the user's profile the new folder gets rights for the user, SYSTEM and administrators only, and a drive without access rights is refused. Only one installer or uninstaller runs at a time
- **Why it is secure now:** other accounts of the PC cannot replace the program, and the installer never has more rights than the user
- **Verification:** node --test apps/desktop/test/windows-installer.test.mjs. The check of the rights themselves runs on Windows only and is still open

## 2026-12-26 — Agents and data go only after a clear yes, and Node starts with a clean environment (KWB-14, KWB-15)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-20, CWE-78, CWE-427, CWE-428, CWE-15, NIST SI-17
- **Severity:** not scored
- **Affected:** apps/desktop/src-tauri/windows/installer.nsi, English.nsh
- **What changed:** the uninstaller runs `kairos-services uninstall` first and deletes the program only after exit code 0. A silent run ends no agent without /DRAIN or /FORCE. Switches are compared as whole words, because NSIS' own function also finds /P in /PURGEDATA. NODE_OPTIONS and NODE_PATH are cleared, and programs start with full quoted paths and no shell
- **Why it is secure now:** a misread switch or an unclear answer can no longer end agents or delete data, and a variable of the user's session cannot load other code into Node
- **Verification:** node --test apps/desktop/test/windows-installer.test.mjs (exit codes 1, 2, 3 and 4, exact command line and cleared variables, with Wine and a stand-in program). Not yet run on Windows

## 2026-12-26 — The tools that build the installer are pinned with SHA-256 (KWB-11)

- **Type:** hardening
- **CVE / CWE / advisory:** none for the pinned versions; CWE-328, CWE-494, NIST SR-4, SI-7. NVD lists CVE-2015-9267, CVE-2015-9268, CVE-2023-37378, CVE-2025-43715 and CVE-2026-42171 for older NSIS versions, all fixed before 3.13 (looked up on 2026-12-26)
- **Severity:** not scored
- **Affected:** apps/desktop/scripts/windows-tools.mjs, package-windows.mjs
- **What changed:** Tauri would download NSIS and its plug-in and check them with SHA-1 only. The build now places NSIS 3.13 and nsis_tauri_utils 0.5.3 itself after a SHA-256 check, also from the cache, and compares the folder with the archive again after the build. A file nsisconf.nsh in the user's folder and TAURI_CONFIG stop the build
- **Why it is secure now:** nothing that was not compared with a strong hash can become part of the installer
- **Verification:** node --test apps/desktop/test/windows-tools.test.mjs apps/desktop/test/package-windows.test.mjs, and the whole build on Linux with --cross. On Linux only the plug-in is placed, so the NSIS archive has not been used in a build yet

## 2026-12-26 — A package with a wrong file or a missing DLL is not handed out (KWB-09, KWB-10, KWB-17)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-427, CWE-494, CWE-22, CWE-409, CWE-125, CWE-94, CWE-345, NIST SI-7, SI-10, CM-8
- **Severity:** not scored
- **Affected:** apps/desktop/scripts/package-windows.mjs, windows-payload.mjs, pe-imports.mjs, unzip.mjs, assemble-daemon-payload.mjs
- **What changed:** kairos-pty.exe and the app get the C runtime built in. The build reads the DLL names of every program and stops at one that Windows does not bring. Every payload file is compared with the manifest, the installer script with the list of expected files, and a payload that was put together on Linux is refused. Names and versions follow allow lists before they reach the installer script. ZIP files are read by a small reader with limits that writes nothing outside its folder
- **Why it is secure now:** a missing, changed, extra or foreign file stops the build before anything is copied to the output folder, and no program looks for a runtime DLL that somebody else could supply
- **Verification:** node --test apps/desktop/test/package-windows.test.mjs apps/desktop/test/pe-imports.test.mjs apps/desktop/test/windows-payload.test.mjs apps/desktop/test/unzip.test.mjs; build on Linux with --cross, and an earlier normal and the final drill installer read back with a separate reader: all payload files with the right SHA-256. Not yet built on Windows

## 2026-12-26 — The Windows installer is not signed (KWB-11)

- **Type:** accepted risk
- **CVE / CWE / advisory:** none; CWE-347, NIST SI-7
- **Severity:** not scored
- **Affected:** the finished installer and the programs in it
- **What changed:** nothing is signed, because this fork has no signing certificate. The first page of the installer says so, the build record has the SHA-256, and no text asks anybody to switch off SmartScreen, Defender or Smart App Control
- **Why it is acceptable now:** it is a test build that is not published. Before it is passed on to others, signing has to be decided again
- **Verification:** `signed: false` in build-record.json; a test checks that the texts say it

## 2026-12-26 — No Unix folders in the agents' search path on Windows (KWB-28, first part)

- **Type:** hardening
- **CVE / CWE / advisory:** none. CWE-426, CWE-427
- **Severity:** not scored, no known attack
- **Affected:** `services/kairosd/src/launch/copilot.ts`, `gemini.ts`, `openrouter.ts`, `opencode.ts`, `services/kairosd/src/core-agents/copilot.ts`
- **What changed:** Kairos adds fixed folders such as `/usr/local/bin` and `/bin` to the search path of an agent. On Windows such a path means a folder on the current drive, which another account may be able to create. They are now left out there. OpenCode's search path was also cut at `:`, which damaged every Windows path, and is now cut at `;`
- **Why it is secure now:** on Windows an agent finds programs only in the folder of its own CLI, in the user's own folders and on the user's own search path. Relative entries are left out
- **Verification:** `node --test services/kairosd/test/resolve-binary.test.mjs` with Windows and Unix rules. Not yet run on Windows

## 2026-12-26 — The uninstall no longer mistakes an error for "nothing runs" (KWB-14, review)

- **Type:** patch
- **CVE / CWE / advisory:** CWE-636, CWE-754, CWE-59, CWE-73. No CVE
- **Severity:** not scored. Found in our own review before any release
- **Affected:** `scripts/service-manager/schtasks.mjs`, `uninstall.mjs`, `remove-files.mjs`, `uninstall` in `scripts/kairos-services.mjs`
- **What changed:** a failed process query in PowerShell gave an empty list and a success code, so agents could be ended without a question. It now ends with an error, and a list without the command itself is refused. Services that name the data folder by its real path are found. A link in place of `runtime` is checked before anything behind it gets a new name. A folder counts as ours only with `run\install.id` or a real program copy. A test with its own service names cannot delete the data of the installed services
- **Why it is secure now:** what cannot be found out stops the uninstall (NIST SI-17), and no folder outside the data folder is changed
- **Verification:** `node --test scripts/test/schtasks.test.mjs scripts/test/uninstall.test.mjs scripts/test/remove-files.test.mjs`. 19 of 19 deliberate faults in the new rules were noticed. The PowerShell commands ran in PowerShell 7 on Linux, not yet in Windows PowerShell 5.1

## 2026-12-26 — A shell on Windows is not started from a folder on the drive (KWB-18, review)

- **Type:** hardening
- **CVE / CWE / advisory:** none. CWE-426
- **Severity:** not scored, no known attack
- **Affected:** `apps/desktop/src/renderer/launch-options.ts`
- **What changed:** the choice Shell started `/bin/zsh`, which on Windows means a folder `bin` on the current drive. It now starts `powershell.exe`
- **Why it is secure now:** `kairosd` looks the program up on your own search path, not in a folder that another account could create
- **Verification:** `node --test apps/desktop/test/launch-options.test.mjs`. Not yet run on Windows

## 2026-12-26 — A clean-up notices a terminal below a worktree on Windows (KWB-18, review)

- **Type:** patch
- **CVE / CWE / advisory:** none. CWE-41
- **Severity:** not scored
- **Affected:** `services/kairosd/src/cleanup/runtime.ts`
- **What changed:** paths were compared with `/` only. Now both slashes count, and on Windows upper and lower case do not matter
- **Why it is secure now:** a worktree is not removed while a terminal works in it (NIST SI-17)
- **Verification:** `node --test services/kairosd/test/cleanup.test.mjs`. Not yet run on Windows

## 2026-12-26 — A build cannot name a source it was not made from (KWB-05, review)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-345, NIST CM-8, SR-3
- **Severity:** not scored
- **Affected:** `scripts/page-version.mjs`, `scripts/third-party-notices.mjs`, `apps/desktop/vite.config.ts`
- **What changed:** a version from the environment must name the commit that is checked out. New source files count as a change. An archive that was unpacked inside another repository gets no commit. The licence script compares the version, the services and the built web page, and refuses unknown content in the services. The notices of LobeHub Icons, Feather, Simple Icons and Rust's compiler_builtins, which were missing, were added
- **Why it is secure now:** the source link and SOURCE.txt either name the exact source or say that it is unknown. A mixed build is refused before anything is written
- **Verification:** node --test scripts/test/page-version.test.mjs scripts/test/third-party-notices.test.mjs (20 pass); real run on the Linux services with the Windows Rust target: 348 parts, no missing text. Not yet run on Windows

## 2026-12-26 — A failed copy no longer takes the old version away (KWB-12, review)

- **Type:** patch
- **CVE / CWE / advisory:** none; CWE-459
- **Severity:** not scored; a loss of the program copy, never of your data
- **Affected:** `apps/desktop/src-tauri/src/lifecycle/{staging,staging_windows}.rs`
- **What changed:** when a damaged copy of the services was moved aside and the new one could not take its place, the damaged one stayed away and the next start deleted it. Now it is moved back. The question for free space also works for data folders with a path of more than 247 characters
- **Why it is secure now:** a failure leaves every existing version as it was (NIST SI-17)
- **Verification:** `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib lifecycle::staging`, 39 passed on Linux; 17 deliberate faults, 16 noticed

## 2026-12-26 — Features that are unsafe or broken on Windows are refused by the services (KWB-18)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-602, CWE-312, CWE-693, CWE-250, CWE-532, NIST CM-7, SC-28, SC-39, AC-6, AU-3
- **Severity:** not scored, preparation for the Windows build
- **Affected:** packages/domain/src/platform-features.ts, services/kairosd/src/platform-gate.ts, daemon.ts, launch/pipeline.ts, qchat/service.ts, and the window
- **What changed:** one table lists 16 features that are off on Windows, among them the Vault, LaTeX, OpenRouter agents, the Orchestrator chat, phone access, sync and cluster nodes. A check in front of every request refuses them with E_REFUSED and the table's sentence
- **Why secure now:** the command line and agents do not go through the window, so hiding a feature is not enough. What starts without a request (schedules, retries, resumed agents, Orchestrator turns, stored phone access, sync and node links) checks the same table, also when the data was copied from another computer. The log line names the request type and the feature, never the content
- **Verification:** node --test services/kairosd/test/platform-gate.test.mjs services/kairosd/test/platform-gate-daemon.test.mjs packages/domain/test/platform-features.test.mjs apps/desktop/test/platform-off.test.mjs (24 pass). Run on Linux with the platform given as win32. macOS and Linux have nothing in the table, which a test checks. Not yet run on Windows

## 2026-12-26 — `kairos node` starts no program on Windows (KWB-18)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-426, CWE-602, NIST CM-7
- **Severity:** not scored, no known attack
- **Affected:** packages/remote/src/nodes/ssh.ts, copy.ts, jobs.ts
- **What changed:** these commands start ssh in the command line's own process, so the services never see them. They are now refused on Windows before a program starts, a folder is made or a setting is stored
- **Why secure now:** the fixed path /usr/bin/ssh means a folder named usr on the drive under Windows, which other accounts may be able to create. A program placed there would have run with the user's rights
- **Verification:** node --test packages/remote/test/nodes-ssh.test.mjs apps/cli/test/platform-off.test.mjs (7 pass). Not yet run on Windows

## 2026-12-26 — Agents do not continue by themselves after a restart (KWB-18)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-250, NIST CM-7, AC-6
- **Severity:** not scored, changed default
- **Affected:** sessions.resume_after_restart in services/kairosd/src/core-agents/settings.ts, on every system
- **What changed:** the default is now off. A value that a user set before is kept
- **Why secure now:** an agent works with all rights of the account and uses up the user's plan. Nobody has to be at the computer when the services start, so continuing is the user's choice. Every automatic path after a restart goes through the one check of this setting. The end of a pause for a set time does not, because the user ordered it
- **Verification:** node --test services/kairosd/test/platform-settings.test.mjs services/kairosd/test/restart-daemon.test.mjs apps/desktop/test/restart-settings.test.mjs (no failures)

## 2026-12-26 — No worktree is deleted without a question where it cannot be brought back (KWB-18)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-636, NIST SI-17
- **Severity:** not scored, protects the user's files
- **Affected:** the new setting cleanup.automatic, services/kairosd/src/cleanup/runtime.ts
- **What changed:** on Windows finished worktrees are deleted at once instead of going to the Trash, and files that Git ignores, such as .env, are lost. The automatic clean-up is therefore off there until the user switches it on, and the text names what is lost
- **Why secure now:** nothing is deleted unasked by default on Windows. If the settings file cannot be read, nothing is cleaned up automatically on any system (fail closed)
- **Verification:** node --test services/kairosd/test/platform-settings.test.mjs (4 pass) and the existing cleanup tests (no failures). Not yet run on Windows

## 2026-12-26 — Logs of a start hold no token and no forged line (KWB-16)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-117, CWE-532, CWE-400, CWE-59, CWE-732, NIST AU-3, AU-9
- **Severity:** not scored, new function
- **Affected:** apps/desktop/src-tauri/src/lifecycle/desktop_log.rs and daemon.rs, services/kairosd/src/log.ts and main.ts, services/kairos-pty/rust/src/main.rs
- **What changed:** the window writes desktop.log, and kairosd and the terminal host write the reason of a failed start into their log files
- **Why secure now:** no code passes a token or the environment to these lines. As a second net, 64 or more hex characters in a row are replaced by [hidden] before a text is cut. Every line is JSON with line breaks and control characters escaped. In desktop.log and kairosd.log the characters that turn the reading direction are escaped as well. Values and files have size limits. kairosd refuses a log folder that is a link or belongs to somebody else. The logs are not encrypted, and any program that runs as the same user can read them
- **Verification:** cargo test --lib -- external:: lifecycle:: in apps/desktop/src-tauri (90 pass); kairos-pty Rust tests (59 pass); node --test services/kairosd/test/startup-log.test.mjs (6 pass) and services/kairos-pty/test/start-failure.test.mjs (2 pass), which search the logs of real starts for the real tokens. Desktop tests also pass in Wine. Not yet run on Windows

## 2026-12-26 — The install ID is checked before it becomes a pipe name, and a helper cannot block the window (KWB-13)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-20, CWE-400, NIST SI-10, SI-11
- **Severity:** not scored, no known weakness was fixed
- **Affected:** apps/desktop/src-tauri/src/lifecycle/support.rs and daemon.rs, apps/desktop/src/renderer/coordinator-start.ts
- **What changed:** the pipe name is worked out again after the set-up, the helper has a time limit and its output is capped, and the window shows its error
- **Why secure now:** only 32 lower-case hex characters are accepted as an ID, so a changed file cannot steer the window to a pipe with another form of name. A helper that hangs is ended, and only the first part of its output is kept. Text of other programs is cleaned and cut, and the window shows it as text and not as HTML (CWE-79). This does not stop another program of the same user from serving the pipe, see KWB-29
- **Verification:** cargo test --lib -- external:: lifecycle:: in apps/desktop/src-tauri (90 pass); node --test apps/desktop/test/coordinator-start.test.mjs (7 pass, with HTML in the reason). Not yet run on Windows

## 2026-12-26 — Opening a page on Windows uses no shell and no arguments

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-78, CWE-88, CWE-158, CWE-601, CWE-939, NIST SI-10
- **Severity:** not scored, new function on Windows
- **Affected:** apps/desktop/src-tauri/src/external.rs
- **What changed:** open_external works on Windows through ShellExecuteW. Before, it tried to run a program that only a Mac has
- **Why secure now:** the short list of allowed addresses is checked first. It holds the Tailscale pages of the original and, new for the About page, the fork's repository, one commit in it, and the original's repository. Right before the call the address is checked again: only https:// or the screen tunnel on this computer, only visible ASCII, no quote. The field for arguments is always empty, so nothing from the window can become an option or start a program
- **Verification:** cargo test --lib -- external:: in apps/desktop/src-tauri (passes, with programs, files and commands as hostile input); in Wine the real call gave a stand-in browser exactly one argument. Not yet run on Windows

## 2026-12-26 — Processes are ended only when they are proven ours

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-367, CWE-283, CWE-78. No CVE
- **Severity:** not scored. Found in our own code, no known abuse
- **Affected:** `scripts/service-manager/schtasks.mjs`, `scripts/service-manager/uninstall.mjs` (Windows)
- **What changed:** a process was ended by its id alone. Now id and start time are used together: a handle is opened first, the start time is read again, and the process is ended through that handle. The uninstall accepts a process only by its program file, by its own `--support` or `--token-file` option, as a child of the terminal host, or as a chat answer whose id, program and start time fit
- **Why it is secure now:** an id that Windows gave to another program meanwhile is not hit. PowerShell gets fixed text and digits only
- **Verification:** `node --test scripts/test/schtasks.test.mjs scripts/test/uninstall.test.mjs`. The PowerShell command itself has not run on Windows yet

## 2026-12-26 — Deleting stays inside the data folder

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-59, CWE-22, CWE-73. No CVE
- **Severity:** not scored
- **Affected:** `scripts/service-manager/remove-files.mjs`, `scripts/service-manager/uninstall.mjs`, `gc` in `scripts/kairos-services.mjs`
- **What changed:** links and junctions are deleted themselves and never followed, and the real path of each folder is compared before it is entered. A drive, the user profile, Windows and every folder around them are refused. A folder without this program's marks is left alone. `--purge-data` deletes known names only and names the rest
- **Why it is secure now:** a link that an agent put into the data folder cannot lead the deletion to a repository (NIST SI-10). It does not protect against a program that runs as you: such a program can delete files itself
- **Verification:** `node --test scripts/test/remove-files.test.mjs scripts/test/uninstall.test.mjs`. Junctions still need a run on a real Windows PC

## 2026-12-26 — No uninstall over running agents without a yes, and no secrets in the report

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-862, CWE-532, CWE-117. No CVE
- **Severity:** not scored
- **Affected:** `kairos-services uninstall`
- **What changed:** when it cannot be found out whether agents run, the command stops with its own exit code and changes nothing. It refuses to run inside a terminal that it would end. The report holds no command line, takes out long hexadecimal text, writes the user's folders as `%LOCALAPPDATA%` and replaces control characters. Both access tokens are deleted with the services
- **Why it is secure now:** it fails closed (NIST SI-17), and the text can be shown and sent on. The refusal inside a terminal stops accidents, not an agent that deletes files by itself, because agents have the user's rights
- **Verification:** `node --test scripts/test/uninstall.test.mjs`

## 2026-12-26 — A failed stop no longer leaves the services switched off

- **Type:** patch
- **CVE / CWE / advisory:** CWE-460, CWE-755. No CVE
- **Severity:** not scored. It affected availability only
- **Affected:** `scripts/service-manager/schtasks.mjs`, `ensure` in `scripts/kairos-services.mjs`
- **What changed:** a stop that timed out left the task switched off and still registered, so kairosd never started again. The task is now switched on again, or the message says that it is off, and `ensure` repairs both cases. An empty `run\\install.id` after a power cut is taken back from the task file. Other text in it is reported and not overwritten
- **Why it is secure now:** the services return to a known state after an error (NIST SI-17)
- **Verification:** `node --test scripts/test/schtasks.test.mjs scripts/test/kairos-services.test.mjs`

## 2026-12-26 — Every bundled part needs a known licence and a known origin (KWB-05)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-22, CWE-59, CWE-150, CWE-345, NIST SA-4, SR-3, CM-8
- **Severity:** not scored, no known weakness was fixed
- **Affected:** scripts/third-party-notices.mjs, scripts/licence-texts/, and the installer that calls it
- **What changed:** a script lists every npm package, Rust crate and other part from what is really in the program, and writes LICENSE.txt, THIRD-PARTY-NOTICES.txt and SOURCE.txt
- **Why secure now:** a part with no licence, with one outside a short list, or a Rust crate that is not from crates.io stops the build before a file is written. Services built from another commit, or from a changed source that nobody mentioned, are refused. Names are checked before they become a path, links are not followed, control characters are removed from texts, and programs start without a shell
- **Verification:** node --test scripts/test/third-party-notices.test.mjs (15 pass); real run on the Linux payload with the Windows Rust target: 348 parts, no missing text. Not yet run on Windows

## 2026-12-26 — Links to the source cannot be steered elsewhere (KWB-05)

- **Type:** hardening
- **CVE / CWE / advisory:** none; CWE-601, CWE-79, CWE-94, CWE-1022, NIST SI-10
- **Severity:** not scored, new function
- **Affected:** apps/remote-web/src/source-link.ts, apps/remote-web/src/ui/SourceNote.tsx, apps/desktop/src/renderer/settings/sections/AboutFork.tsx, scripts/page-version.mjs
- **What changed:** the About page and the web page link the exact source of the build
- **Why secure now:** only 12 or 40 lower-case hex digits of the version get into the address, and the rest is constant. The build refuses a version with other characters and quotes it. In the desktop window the links are buttons that go through the Rust allow list, so the window never loads a web page. In a browser the new tab gets no handle on the page and no referrer
- **Verification:** node --test apps/remote-web/test/source-link.test.mjs apps/desktop/test/settings-about.test.mjs scripts/test/page-version.test.mjs (all pass), with hostile versions

## 2026-12-26 — The About page says what Kairos does not protect (KWB-05)

- **Type:** accepted risk
- **CVE / CWE / advisory:** none; CWE-250, CWE-276, NIST AC-3, AC-6
- **Severity:** not scored
- **Affected:** agents on every system; the pipe of the background services on Windows
- **What changed:** Settings, General, About says that Kairos adds no sandbox and that agents run with your rights. For a Windows computer it also says that other accounts can open the services' pipe and that only a secret token protects it
- **Why secure now:** it is not solved, only said plainly. KWB-29 will close the pipe, and the sentence goes away with it
- **Verification:** node --test apps/desktop/test/settings-about.test.mjs (6 pass)

## 2026-12-26 — The list of service files cannot lead out of its folder

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-22, CWE-178, CWE-190, CWE-400. No CVE
- **Severity:** no score. The list comes with the installed app, so an attacker needs write access to the program folder first
- **Affected:** `apps/desktop/src-tauri/src/lifecycle/staging.rs`, on all systems
- **What changed:** before, only a leading `/` and `..` between forward slashes were refused, and `..` was accepted as a version. Now every part of a path is checked against an allow list, which leaves out `\`, `:`, control characters and other alphabets. Device names, trailing dots and spaces, duplicates apart from upper and lower case, sizes that overflow, and lists that are too long are refused too
- **Why it is secure now:** one bad entry refuses the whole list before anything is written (NIST SI-10). The stored list is the text that was checked, not a second reading (CWE-367)
- **Verification:** `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib lifecycle::staging`, 39 passed on Linux

## 2026-12-26 — Copying and cleaning up do not follow links, and two starts do not disturb each other

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-59, CWE-362, CWE-377. No CVE
- **Severity:** no score. Only programs that already run as you could set such links
- **Affected:** `apps/desktop/src-tauri/src/lifecycle/staging.rs`, on all systems
- **What changed:** links and junctions in the payload and in place of the `runtime` folder are refused. A version folder that is a link is replaced by a real copy. A left-over that is a link is removed itself, never what it leads to. A lock file, `staging.lock`, lets one start copy at a time, so left-overs can be told from a copy in progress
- **Why it is secure now:** nothing is read, renamed or deleted outside the payload and the runtime folder. The system frees the lock when a program ends, also after a crash
- **Verification:** the same command. The link cases pass with symbolic links on Linux. With junctions they still have to run on Windows

## 2026-12-26 — Damaged copies of the services are not started

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-354
- **Severity:** no score
- **Affected:** `apps/desktop/src-tauri/src/lifecycle/staging.rs`, on all systems
- **What changed:** before, a runtime folder counted as complete when it held a `manifest.json`. Now every listed file must be there with its size, or the folder is replaced by a fresh copy that is checked with SHA-256
- **Why it is secure now:** the services start only from a complete copy (NIST SI-7, SC-24). The hashes find damage, they are no signature: a program that runs as you can change files and list together
- **Verification:** the same command, test `a_copy_with_missing_or_short_files_is_replaced_not_started`

## 2026-12-22 — Failure reports cannot leave the PC

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-200, CWE-359
- **Severity:** no score, not a flaw of the original. There the reports go to its own author, and only if you agree
- **Affected:** `scripts/report-failure.mjs`, the desktop app's bridge, the release and contributor workflows
- **What changed:** filing is switched off in the script (`FILING = false`), the app does not offer it, and workflow steps that publish run only in the original repository
- **Why it is secure now:** a failure of this fork, with details about your PC, cannot become a public issue in somebody else's repository (NIST SI-11, AC-4)
- **Verification:** `node --test scripts/test/report-failure.test.mjs`. It gives every consent and checks that nothing is sent

## 2026-12-22 — The fork cannot touch an installed original

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-668
- **Severity:** no score
- **Affected:** folders, pipes, scheduled tasks and service names on all systems
- **What changed:** all of them have names of their own, set in one checked file
- **Why it is secure now:** the fork does not read the tokens or overwrite the tasks of an installed original (NIST CM-7). This is a separation by name, not an access control: a program that runs as you can still reach both
- **Verification:** `node --test scripts/test/fork-identity.test.mjs`

## 2026-12-22 — Vite 8.3.6 to 8.3.8

- **Type:** CVE remediation
- **CVE / CWE / advisory:** CVE-2026-140097, [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)
- **Severity:** rated critical by GitHub, `CVSS:4.0/AV:N/AC:L/AT:P/PR:N/UI:N/VC:H/VI:H/VA:N/SC:N/SI:N/SA:N`. EPSS 0.595 (99th percentile, 2026-12-22). On CISA's list of exploited vulnerabilities since 2026-12-11
- **Affected:** the development server, when it is opened to the network. This project does not do that, and Vite is not part of an installed app
- **What changed:** 8.3.8, the fix is in 8.3.7 and later
- **Why it is secure now:** the version is outside the affected range (NIST SI-2)
- **Verification:** `pnpm audit`: no known vulnerabilities. OSV.dev: no advisory for 8.3.8 (2026-12-22)

## 2026-12-22 — Node 24.22.2 to 24.24.0

- **Type:** CVE remediation
- **CVE / CWE / advisory:** the 31 CVE numbers of the Node security releases of 2026-11-11 and 2026-12-09, see [nodejs.org](https://nodejs.org/en/blog/vulnerability)
- **Severity:** different for each. None was on CISA's list dated 2026-12-18
- **Affected:** the Node that the app brings for its background services
- **What changed:** the pinned version and its SHA-256 sums for all six downloads
- **Why it is secure now:** it is the newest security release of the 24 line on that day, and every download is compared with a pinned SHA-256 (NIST SI-2, SI-7)
- **Verification:** `node --test scripts/test/dependencies.test.mjs scripts/test/check-pins.test.mjs`

## 2026-12-22 — serde_json 1.0.154 to 1.0.157

- **Type:** CVE remediation
- **CVE / CWE / advisory:** RUSTSEC-2026-0649, RUSTSEC-2026-0650 (stack overflow on hostile input), RUSTSEC-2026-0659. No CVE numbers
- **Severity:** no scores published
- **Affected:** the desktop app and the terminal host, which both read JSON
- **What changed:** 1.0.157 in all three lock files
- **Why it is secure now:** outside the affected ranges (CWE-674, NIST SI-2)
- **Verification:** OSV.dev: no advisory for 1.0.157 (2026-12-22)

## Accepted for now

| Risk | Why, and until when |
|---|---|
| Agents run with all your rights, and Kairos adds no sandbox (CWE-250) | The original works this way. The About page and the installer say so |
| Other accounts can open the services' pipe for reading (CWE-276). Only the token protects it | Until KWB-29 |
| The app is not signed | Test builds only, on the owner's own PC |
