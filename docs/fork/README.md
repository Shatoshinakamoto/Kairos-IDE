# About this fork

This repository is an **unofficial, modified fork** of [haelyra/Kairos-IDE](https://github.com/haelyra/Kairos-IDE). It is not affiliated with haelyra and not endorsed by haelyra.

- **Licence:** AGPL-3.0-only, the same as the original. See [LICENSE](../../LICENSE). All original copyright notices stay in place.
- **Base:** commit `70c2dd9bde4d96905ba870c1a38d2b2f572b832c` of the original, copied on 2026-12-22.
- **Why it exists:** to prepare a Windows desktop build of Kairos as a separate program.
- **Original project:** for the real Kairos, its support and its releases, go to haelyra/Kairos-IDE. Please do not report problems with this fork there.

## Pages

| Page | What it holds |
|---|---|
| [windows-desktop-plan.md](windows-desktop-plan.md) | The plan for a Windows desktop build: what is Mac-only, the effort, the risks, and the commands other programs can call. The KWB numbers below are its rows |
| [features/fork-identity.md](features/fork-identity.md) | The fork's own name, folders, icon and version numbers, and how to change them |
| [features/staging.md](features/staging.md) | Copying the services into place at the first start: the rules for the file list, the retries, the lock and the messages |
| [features/about-and-licences.md](features/about-and-licences.md) | The About page, the link to the exact source, and the licence files of the installer |
| [commands/kairos-services.md](commands/kairos-services.md) | Installing, checking and removing the two background services, and the whole uninstall on Windows |
| [features/first-start-and-logs.md](features/first-start-and-logs.md) | What happens at the first start, what the window shows meanwhile, which logs are written and how to read them, and how the window opens a web page |
| [features/windows-switched-off.md](features/windows-switched-off.md) | What is switched off on Windows and why, finished worktrees, and agents after a restart |
| [commands/run-test-files.md](commands/run-test-files.md) | Running every test file on its own and comparing two runs |
| [SECURITY-LOG.md](SECURITY-LOG.md) | Security fixes, hardening and accepted risks of this fork |

Pages about this fork live in `docs/fork/`, so that merges from the original stay simple. The pages in `docs/` itself belong to the original project.

## Changes in this fork

This list is the dated change notice that section 5a of the licence asks for. Newest first.

| Date | Change | Files |
|---|---|---|
| 2026-12-26 | **Fixes after a second review (KWB-13 to KWB-16, KWB-18).** An error while listing processes no longer looks like "no agents run", and a link in place of `runtime` is never followed. A second window or a Retry that waited for a start that failed gets the reason, and nothing starts twice. The window names the lock after repeated crashes and the way out. `kairosd --version` again proves that every part loads. On Windows an HTML file keeps a preview without scripts, and the choice Shell starts PowerShell. A pause for a set time ends by itself on every system. Not yet run on a real Windows PC | `scripts/service-manager/`, `scripts/kairos-services.mjs`, `apps/desktop/src-tauri/src/lifecycle/daemon.rs`, `services/kairosd/src/main.ts`, `services/kairosd/src/launch/restart-engine.ts`, `services/kairosd/src/cleanup/runtime.ts`, `services/kairos-pty/rust/src/main.rs`, `packages/domain/src/platform-features.ts`, `apps/desktop/src/renderer/launch-options.ts` |
| 2026-12-26 | **What does not work on Windows is switched off, and agents wait after a restart (KWB-18).** One list says what is off on Windows and why. The services refuse it, the window hides it or shows the reason, and agents are no longer told to use the Vault or scheduled commands there. Finished worktrees are not removed by themselves on Windows, because files that Git ignores would be lost. On every system, agents that were running continue after a restart only if you switch that on. Not yet run on a real Windows PC | `packages/domain/src/platform-features.ts`, `services/kairosd/src/platform-gate.ts`, `services/kairosd/src/core-agents/settings.ts`, `packages/remote/src/nodes/ssh.ts`, `apps/desktop/src/renderer/`, and the files that [features/windows-switched-off.md](features/windows-switched-off.md) names |
| 2026-12-26 | **First start and logs (KWB-13, KWB-16), and opening pages on Windows.** The window copies the services, sets them up and then looks for the pipe again, with separate time limits, plain reasons and Retry in every state that does not go on by itself. The window has its own log, and `kairosd` and the terminal host write why they could not start into their log files. Allowed addresses open through Windows itself, without a shell. Not yet checked on a real Windows PC | `apps/desktop/src-tauri/src/lifecycle/`, `apps/desktop/src-tauri/src/external.rs`, `apps/desktop/src/renderer/coordinator-start.ts`, `apps/desktop/src/renderer/App.tsx`, `services/kairosd/src/main.ts`, `services/kairosd/src/log.ts`, `services/kairos-pty/rust/src/main.rs`, [features/first-start-and-logs.md](features/first-start-and-logs.md) |
| 2026-12-26 | **Uninstalling and upgrading, the services' half (KWB-14, KWB-15).** `kairos-services uninstall` ends agents only after a yes, removes both services, their tokens and program copies, and keeps your data unless you ask for its deletion. A stop that fails no longer leaves a task switched off, and an empty install id is repaired. Not yet run on a real Windows PC | `scripts/kairos-services.mjs`, `scripts/service-manager/uninstall.mjs`, `remove-files.mjs`, `sessions.mjs`, `schtasks.mjs`, [commands/kairos-services.md](commands/kairos-services.md) |
| 2026-12-26 | **About page, source link and licence files (KWB-05).** Settings, General, About names the fork, its licence, the exact source of the build and what Kairos does not protect. The phone and web pages offer the same source link. A script collects the licences of every bundled part for the installer and stops at an unknown one | `apps/desktop/src/renderer/settings/sections/AboutFork.tsx`, `apps/remote-web/src/source-link.ts`, `apps/remote-web/src/ui/SourceNote.tsx`, `scripts/third-party-notices.mjs`, `scripts/licence-texts/`, `scripts/page-version.mjs`, and the files listed in [features/about-and-licences.md](features/about-and-licences.md) |
| 2026-12-26 | **Copying the services into place on Windows (KWB-12).** Reads the free space, writes files through to the disk, and waits a short time when a virus scanner holds a file. On every system: strict rules for the file list, no links, one start at a time, and an incomplete copy is replaced instead of started. Not yet run on a real Windows PC | `apps/desktop/src-tauri/src/lifecycle/staging.rs`, `staging_windows.rs` |
| 2026-12-26 | **A test runner for systems without a known result (first part of KWB-08).** Runs every test file on its own, away from your settings, and compares two runs | `scripts/run-test-files.mjs` |
| 2026-12-22 | **Windows checks (KWB-07).** `pnpm run rust:lint:windows` lints the Windows code from any system. Fixed the 13 places it found, without changing what the program does. The Rust workflow now covers the desktop app on Windows and Linux too | `scripts/rust-checks.mjs`, `.github/workflows/rust.yml`, `apps/desktop/src-tauri/src/` |
| 2026-12-22 | **Version numbers of the fork (KWB-06).** Counted from its own tags, `fork-v…` | `scripts/version.mjs` |
| 2026-12-22 | **No reports and no releases to the original (KWB-03).** Failure reports are switched off, feedback links and texts name this fork, and workflow steps that publish run only in the original repository | `scripts/report-failure.mjs`, `.github/`, `README.md`, `CONTRIBUTING.md`, `docs/install.md` |
| 2026-12-22 | **Own name, icon, folders, pipes and service names (KWB-02).** Working name "Kairos Fork", set in one place | `scripts/fork-identity.mjs`, `scripts/sync-identity.mjs`, and the files listed in [features/fork-identity.md](features/fork-identity.md) |
| 2026-12-22 | **Security updates (KWB-04).** Node 24.24.0, Vite 8.3.8, serde_json 1.0.157 | `package.json`, `scripts/dependencies.json`, the lock files, and the scripts and tests that name the Node version |
| 2026-12-22 | Added the plan for a Windows desktop build, this page, and a notice at the top of the main README. No program code was changed | `docs/fork/README.md`, `docs/fork/windows-desktop-plan.md`, `README.md` |
