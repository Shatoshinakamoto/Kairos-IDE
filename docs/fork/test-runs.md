# Test runs of this fork (KWB-08)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

The tests of Kairos were written on a Mac. This page says what happened when they ran on Windows, which of them are still red there, and why. "Red" means that at least one test in the file fails. The rule for this work was: **no test is skipped or taken out to get a green result.** A red file is repaired, or it stays red and has its reason here. A test about something that Windows does not have, such as file modes, is left out on Windows only, and [the list below](#tests-that-do-not-run-on-windows) names it.

## The runs

Each run started every test file on its own with [scripts/run-test-files.mjs](commands/run-test-files.md).

| Date | System | Commit | Files | Green | Red | Single tests |
|---|---|---|---|---|---|---|
| 2026-12-26 | Windows 11 PC, 12 cores, Node 24.24.0 | `a7d03a10b` | 693 | 422 | 271, of which 39 at the time limit of 600 s | 3,914 passed, 564 failed, 88 skipped, 61 minutes |
| 2026-12-26 | Linux container, 4 cores, Node 24.24.0 | `aba07b77e` | 724 | 719 | 5 | 5,472 passed, 6 failed, 97 skipped, 19 minutes |
| 2026-12-26 | Windows version of Node 24.24.0 in Wine 9, same container | `e9fef5b13` with the tests of `2d26966d7` | 724 | 613 | 111 | 5,017 passed, 300 failed, 133 skipped |

The 31 newer files are tests of this fork. The Rust tests of the window ran once on the same PC, at `768c0ac55`: 205 passed, 4 failed and 2 were left out. Three of the 4 failed tests relied on something that only a Mac or Linux has, such as `/etc/hosts`. The fourth showed a wrong message for a dropped folder. All four are repaired, and all of them passed on the PC in the second run.

The Wine row is one run in three parts. The first, at `39eada8c1`, left 168 files unstarted because its copy of Node was removed meanwhile. So 205 files were repeated at `e9fef5b13`, and 4 of them once more after their tests were changed. No program code changed in between. The time limit was 300 s for a file, later 400 s. Tests in files that ended at the time limit (39 on the PC, 3 in Wine) are not in the numbers of single tests, so more tests failed than the table says.

**What Wine is good for.** Wine imitates Windows. In the files that were compared it showed the same failures as the PC, so the repairs could be tried at once. It has no links between folders, no working PowerShell, no Task Scheduler, no list of who may open a file, and no output from a console window. Node cannot open a network connection in it, and hears nothing about changes in a folder below the one that it watches. What needs one of these is red there and says nothing about Windows. The second run on the PC, below, is what counts.

## The second run on the PC

2026-12-26, the same Windows 11 PC, commit `698dda4b1`, on a drive where every signed-in account may change files.

- **All test files:** 666 of 724 green with several at a time, in 17 minutes (5,289 tests passed, 143 failed, 137 skipped). The red files were then run again one at a time: 56 stayed red, and `kill-matrix` and `sync-convergence-full` passed.
- **The window and the terminal host in Rust:** 209 passed, none failed, 2 left out; and 61 passed, none failed.
- **The test packages could not be built.** The check of the finished program read its version from the wrong place in the file and stopped the build. The program was right. The check is repaired.

48 of the 56 are the files of the next section. The other 8 were not expected:

| File | What was wrong | Now |
|---|---|---|
| `scripts/test/runtime-wrappers.test.mjs` | **A fault of the program:** `kairos.cmd`, started in quotes and found on the search path, looked for its files in the current folder | Repaired |
| `conformance/test/packaging/drill-windows.test.mjs` | The test: its stand-in did not damage the program when Windows refused a renaming, one way of asking Windows could not be replaced by the test, and it expected a folder rule that this drive does not have | Repaired |
| `scripts/test/kairos-services.test.mjs` | The test expected two spellings of an existing folder to differ for Linux | Repaired |
| `services/kairosd/test/launch-gates.test.mjs` | The test ended a program that had ended already | Repaired |
| `services/kairosd/test/startup-log.test.mjs` | The test's copy of the services did not find its packages through a link to a folder of links | Repaired, not confirmed |
| `services/kairosd/test/builds.test.mjs` | Every test passed, and then the run did not end. The likely cause is a folder that was removed while it was watched | Order changed, and the test now says what is still open |
| `services/kairos-pty/test/child-number.test.mjs` | The Node terminal host ended while it started a program. The Windows build does not carry this host | **Open.** The test now records what the host said |
| `conformance/test/pty-conformance.test.mjs` | Six of 128 tests of the terminal host: `IN-08`, `EX-07`, `EX-08`, `EX-12`, `ST-06` and `MO-07`. In several, the bytes that arrive differ from those that were sent | **Open.** The causes are not known yet. Windows' own console rewrites output, but that has not been shown to explain them |

At the time of the second run none of these repairs had run on the PC.

## The third run on the PC

2026-12-26, commit `3b378f447`. Only the 13 files that the repairs touch, one at a time: 133 tests passed, 1 failed, 6 were skipped.

- Every file of the table above that was marked as repaired is green, except `builds.test.mjs`. It reached its limit of 10 minutes while other work ran on the PC, so it was run again alone. All its tests passed, and then the run did not end: a **fault of the program**, a deleted folder that was still watched (see the [security log](SECURITY-LOG.md)). It is repaired; the fourth run below confirmed the repair. `child-number.test.mjs` is still red.
- **Both test packages were built** and passed the checks of the build script. The package tests passed 91, skipped 1 and failed none; the tests of the installer script passed 9. Windows showed no warning. Nothing was installed.
- The test that installs a small stand-in program in temporary folders passed 24 of 25. The one red test was a fault of the test: a part that runs on Windows only removed a file that the next test but two expects. The install of the app was therefore not started. It is repaired, checked with Wine, and has not run on the PC since.

## The fourth run on the PC

2026-12-26, commit `67e0716ed`. 36 test files around the repairs: 34 green (239 tests passed, 4 failed, 4 skipped).

- **The repair of the watched folder is confirmed on Windows.** `builds.test.mjs` ends by itself (10 of 10), and the 6 tests of `watch-folder.test.mjs` pass with real folders.
- The 4 red tests are in `sync-files-daemon.test.mjs` and `sync-files-first-join.test.mjs`. They are expected: sync between computers is switched off on Windows, and both files stand in the [KWB-18 list below](#kwb-18-switched-off-on-windows-so-the-test-is-refused). The 4 skipped tests are those of `sync-files-two-host`.
- Both test packages were built again and passed the checks of the build script. The package tests passed 91, skipped 1 and failed none; the tests of the installer script passed 9. Nothing was installed. The test with the stand-in program has not run again yet.

## What the first run on the PC found

The largest causes lay in the tests themselves: they looked for programs in `/usr/bin`, waited at the path of a socket file that Windows does not have, or compared paths with `/`. But the search for the causes also found about 60 **faults of the program and its developer tools on Windows**, some of them in places that no test had reached. They are repaired, except for small ones in parts that are switched off or belong to a later step of the plan. Two that belong to a later step concern parts that are in use on Windows: Gemini's settings for the whole computer are looked for at the path of a Mac only, and an update that Copilot made by itself is not noticed, so its model list can be old. Both stand in the [plan](windows-desktop-plan.md) under KWB-28. The worst ones:

| Fault | What it meant |
|---|---|
| Backups could not be flushed | No database could be upgraded or backed up |
| Links were followed | An agent could bring a file from elsewhere into the text for an AI provider |
| Names such as `..\x`, `.git.` or `GIT~1` were accepted | A file could be read or written outside its folder, or in Git's own folder |
| A file in use could not be replaced | A change was lost now and then |
| `.cmd` programs could not be started or read | No App assistant with Copilot, no model lists, Codex and Kimi not found by the command line |
| A task with a new prefix | Its running agent lost the folder |
| A typed command lost its backslashes | No program could be started by its path |

All of them are in the [list of changes](README.md) and, where they touch security, in the [security log](SECURITY-LOG.md).

## Red on Windows until a later step of the plan

48 files. They need something that this fork does not have on Windows yet. The numbers say how many tests of a file were red in Wine, as the runner counts them, and a few of those are red there for another reason too. The [plan](windows-desktop-plan.md) explains the rows.

### KWB-18: switched off on Windows, so the test is refused

| What | Files |
|---|---|
| Sync between computers | `apps/cli/test/across-macs.test.mjs` (5 of 5), `apps/cli/test/node-link.test.mjs` (1 of 1), `apps/cli/test/peer-commands.test.mjs` (1 of 2), `services/kairosd/test/peer-agents.test.mjs` (1 of 24), `services/kairosd/test/peer-gateway.test.mjs` (2 of 2), `services/kairosd/test/peer-socket.test.mjs` (1 of 1), `services/kairosd/test/sync-daemon.test.mjs` (1 of 1), `services/kairosd/test/sync-files-daemon.test.mjs` (2 of 2), `services/kairosd/test/sync-files-first-join.test.mjs` (2 of 2) |
| Access from a phone or another device | `apps/cli/test/remote-commands.test.mjs` (2 of 4), `services/kairosd/test/device-settings.test.mjs` (2 of 9), `services/kairosd/test/remote-gateway.test.mjs` (17 of 19), `services/kairosd/test/schedule-daemon.test.mjs` (1 of 3) |
| Work on other computers (nodes) | `apps/cli/test/node-commands.test.mjs` (7 of 10), `packages/remote/test/nodes-accounts.test.mjs` (12 of 13), `packages/remote/test/nodes-copy.test.mjs` (2 of 2), `packages/remote/test/nodes-jobs-run.test.mjs` (5 of 6), `packages/remote/test/nodes-jobs.test.mjs` (2 of 3), `packages/remote/test/nodes-sample.test.mjs` (3 of 5), `packages/remote/test/nodes-screens.test.mjs` (2 of 4), `packages/remote/test/nodes-ssh.test.mjs` (4 of 6), `services/kairosd/test/launch-host-full.test.mjs` (1 of 17), `services/kairosd/test/launch-node.test.mjs` (5 of 7), `services/kairosd/test/nodes.test.mjs` (7 of 7) |
| Scheduled shell commands | `apps/cli/test/schedule-launch-parity.test.mjs` (1 of 2), `services/kairosd/test/schedule-window.test.mjs` (3 of 10) |
| Vault | `services/kairosd/test/vault-daemon.test.mjs` (1 of 2), `services/kairosd/test/vault.test.mjs` (2 of 23) |
| Prototype canvas from the command line | `apps/cli/test/canvas-e2e.test.mjs` (2 of 2) |
| OpenRouter | `packages/providers/test/openrouter.test.mjs` (3 of 13) |
| LaTeX | `services/kairosd/test/latex.test.mjs` (2 of 23) |
| Orchestrator chat. It comes back with KWB-28 | `apps/cli/test/orchestrator-commands.test.mjs` (2 of 3) |

### KWB-20: the protocol accepts only a path that starts with `/`

| What | Files |
|---|---|
| Library: read, save, export | `apps/cli/test/library-commands.test.mjs` (2 of 6), `apps/cli/test/receipt-hash-workflow.test.mjs` (1 of 1), `services/kairosd/test/library-canary.test.mjs` (1 of 1), `services/kairosd/test/library.test.mjs` (4 of 8) |
| Add a project or a repository | `apps/cli/test/setup-workflow.test.mjs` (1 of 5), `services/kairosd/test/development-daemon.test.mjs` (1 of 3), `services/kairosd/test/project-setup.test.mjs` (3 of 32), `services/kairosd/test/setup-daemon.test.mjs` (1 of 1), `services/kairosd/test/task-cleaner.test.mjs` (1 of 9), `services/kairosd/test/vault-cli-e2e.test.mjs` (1 of 1) |
| Prototype canvas | `services/kairosd/test/canvas-browser.test.mjs` (3 of 6), `services/kairosd/test/canvas-daemon.test.mjs` (4 of 4), `services/kairosd/test/unknown-field-preservation.test.mjs` (2 of 6) |
| Links to files in texts | `services/kairosd/test/files-resolve-open.test.mjs` (2 of 3) |

### KWB-26: clean-up of worktrees

| What | Files |
|---|---|
| Left-over worktrees of ended agents are not found. Nothing is deleted by mistake | `services/kairosd/test/cleanup-finish.test.mjs` (1 of 10) |

### KWB-29: pipes closed to other accounts

| What | Files |
|---|---|
| Another account can reach the pipe of the services, which only a secret key protects. The test says so and stops | `conformance/test/survival/sc8-other-user.test.mjs` (2 of 2) |

## Red in Wine only

63 files. On the PC 16 of them were green in the first run. Another 41 were red there for other reasons, which are repaired. One, `sync-convergence-full`, was red there for the same reason, the time limit: it needed 685 s on Linux, so give it `--timeout 1800`. The last 5 are new. A file stands in the row of its main cause and can have a second one: `access` also needs PowerShell, `drill-windows`, `package-windows` and `files-rescan` also need links, `files-api-review` also stops at a path of more than 260 characters, and `copilot-gateway` also expects that Windows refuses to rename a folder with an open file.

| What Wine lacks | Files |
|---|---|
| Links to a file or a folder | 38. `apps/cli`: project-update; `benchmarks/test`: discrimination-oracle, discrimination-scoring; `conformance`: real-payload; `packages/context`: files-layout, files-task-plan, placement, scopes; `packages/domain`: artifacts, status; `packages/library`: bundle; `packages/providers`: copilot-transcript, gemini-transcript; `packages/storage`: startup; `scripts`: ci-snapshot, cli-runtime, install-cli, kairos-services, remove-files, uninstall; `services/kairosd`: access, attention-completion, context-placement, copilot-gateway, development-concept, development-contracts, development-store, files-api-review, files-api, files-diff, files-outputs, files-read-bytes, placement, project-lifecycle, project-update, resolve-binary, scopes, startup-log |
| A PowerShell that works | 7. `packages/providers`: codex-hooks, windows-hooks; `scripts`: schtasks, windows-install; `conformance`: drill-windows; `services/kairosd`: launch-antigravity, launch-codex |
| A network connection inside the PC | 5. `apps/desktop`: mobile-agent-remote, mobile-settings; `apps/remote-web`: bridge-terminal, pairing-ticket, reconnect |
| News about changes below a watched folder | 3. `packages/context`: files-rescan; `services/kairosd`: context-files, kimi-status |
| Read access that can be taken away with `icacls` | 2. `packages/analytics`: transcript; `services/kairosd`: usage-limits-codex-scan |
| Output of a console. `pty-conformance` also needs the built terminal host, which was not built for this run | 2. `services/kairos-pty`: node-pty.smoke; `conformance`: pty-conformance |
| Speed. Two files hold long series of random runs and ended at the time limit, one measures seconds | 3. `services/kairosd`: sync-convergence, sync-convergence-full, singleton |
| Something of this container: a checker without its Windows version, packages at another place | 3. `scripts`: boundaries; `services/kairosd`: release-gate; `apps/desktop`: package-windows |

## Red on Linux

Five files, in the container only. The same tests fail there in the untouched original, except for the last one.

| File | Why |
|---|---|
| `conformance/test/pty-conformance.test.mjs` | One of 128 tests: a terminal that ends while its output is held back |
| `conformance/test/survival/kill-matrix.test.mjs` | Under load only. The container needs a moment to clear away an ended program, and until then it still counts as running |
| `packages/remote/test/nodes-jobs-run.test.mjs` | The same reason, 2 tests |
| `services/kairosd/test/launch-gemini.test.mjs` | The tests run as administrator (`root`) there. A file that the test makes then belongs to `root` and counts as one of the system |
| `scripts/test/ci-quick.test.mjs` | It needs `pnpm` in the search path, and the runner does not give it that. It passes with `node --test scripts/test/ci-quick.test.mjs` when `pnpm` is in the path |

## Tests that do not run on Windows

This fork leaves these tests out on Windows, whole or in part, because they are about something that Windows does not have. The reason stands in the result of the test.

| What Windows does not have | Tests |
|---|---|
| Rights as numbers, such as `0600` | One test each of `packages/storage/test/startup.test.mjs`, `services/kairosd/test/access.test.mjs` and `apps/desktop/test/package-linux.test.mjs`, and single checks of such a number in about 25 other files. On Windows the access list of the data folder does this job. `access.test.mjs` reads the real one there |
| Named pipes inside a folder | One test of `packages/domain/test/artifacts.test.mjs`, and one check each in `copilot-transcript`, `gemini-transcript`, `attention-completion`, `copilot-gateway`, `launch-copilot` and `launch-gemini` |
| The signal to end politely (SIGTERM) | One test each of `scripts/test/drain.test.mjs` and `services/kairosd/test/singleton.test.mjs` |
| The keychain of a Mac | `services/kairosd/test/own-keychain.test.mjs`, one test of `services/kairosd/test/sync-engine.test.mjs` |
| Starter scripts for the Unix shell, and Unix paths | `scripts/test/runtime-wrappers.test.mjs` (4), one each of `scripts/test/cli-runtime.test.mjs`, `scripts/test/install-cli.test.mjs`, `scripts/test/kairos-services.test.mjs`, `scripts/test/qa-scoped-data.test.mjs`. The same promises have tests of their own for Windows |
| A number for the load of the computer | Two tests of `scripts/test/heavy.test.mjs` and one of `scripts/test/ci-guard.test.mjs`. So the limit for the load does nothing on Windows |
| Perl | One test of `conformance/test/terminal/flood-e2e-verifier.test.mjs`, which compares two generators |
| Hiding the time of a file from someone who may list its folder | One test of `services/kairosd/test/usage-limits-codex-scan.test.mjs` |
| The refusal to build on another system | One test of `apps/desktop/test/package-windows.test.mjs` |

The original already left out others on Windows: what needs `/bin/zsh`, `bash`, `/proc`, a Mac or Linux (`nodes-*`, `dependencies`, `service-manager`, `linux-service`, `ci-history`), a disk that keeps `Plan.md` and `plan.md` apart (4 tests of `sync-files-two-host`), and 13 tests of the terminal host that need Unix or wait for its own Windows phase (`pty-conformance`, `pty-footprint`, `terminate-reuse`).

Two groups of `apps/desktop/test/windows-installer.test.mjs` run only after [package-windows.mjs](commands/package-windows.md) has fetched its tools once. Tests that need a real account, a real agent or the built terminal host (`KAIROS_PTY_BIN`) are left out on every system unless you ask for them. One file is an exception: on Windows `conformance/test/pty-conformance.test.mjs` always wants the terminal host and is red without it. Build it first with `cargo build --release --locked -p kairos-pty`.

## What only a Windows PC can show

1. Links: that a planted link is refused, that the link at the old name of a task folder leads to the new one, and that the uninstaller follows none.
2. The real access list of the data folder, and the checks that ask PowerShell.
3. Folders that are taken away with `icacls`.
4. The terminal host under its own conformance tests, with real console output. Six of them failed in the second run.
5. The time limits: a second `kairosd` has to give up within a second, and a new one has to be ready 5 seconds after a crash.
6. That a folder cannot be renamed while a file in it is open. Wine allows it, and one test of `copilot-gateway` now expects the refusal.
7. Paths of more than 260 characters in the file window. One test of `files-api-review` fails on them in Wine. It was green in the first run on the PC.
8. Which spelling of a folder Claude Code reads in its own settings. Kairos writes both.

## Limits

- The raw results of the runs are not in this repository, because they hold paths and process lists of the PC. Counts and names of tests are.
- A green test is not a promise that the feature works in the app on Windows. The app has not been started there yet.
- One fault of the original was seen on all systems and left alone: when Git ends in the same moment in which its time limit is reached, Kairos takes the empty output for an answer (`packages/git/src/git.ts`). It is very rare with the normal limits.
