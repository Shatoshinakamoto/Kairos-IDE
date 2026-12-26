# The fork's own name (KWB-02, KWB-03, KWB-06)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Overview

The original Kairos and this fork must be able to sit on one PC without touching each other. So everything a computer uses to tell programs apart is different here: the name, the icon, the folders, the pipes and the scheduled tasks. "Kairos Fork" is a **working name**. The final name is the owner's decision, after the original author has been asked.

| What | The original | This fork |
|---|---|---|
| Name in windows and menus | Kairos | Kairos Fork |
| Program file | `Kairos` | `KairosFork` |
| App identifier | `io.github.haelyra.kairos` | `io.github.shatoshinakamoto.kairos-fork` |
| Your data on Windows | `%LOCALAPPDATA%\Kairos` | `%LOCALAPPDATA%\KairosFork` |
| Your data on a Mac | `~/Library/Application Support/Kairos` | `~/Library/Application Support/KairosFork` |
| Your data on Linux | `~/.local/share/kairos` | `~/.local/share/kairos-fork` |
| Build files on Windows | `%LOCALAPPDATA%\kairos` | `%LOCALAPPDATA%\kairos-fork` |
| Windows pipes | `kairos-ksp-…`, `kairos-pty-…` | `kairos-fork-ksp-…`, `kairos-fork-pty-…` |
| Background services | `io.github.haelyra.kairos.kairosd`, `io.github.haelyra.kairos.kairos-pty` | `<app identifier>.kairosd`, `<app identifier>.kairos-pty` |
| Version tags | `v1.2.3` | `fork-v1.2.3` |

Not changed: the command is still called `kairos`, and settings from outside still start with `KAIROS_`. A script install of both programs would therefore overwrite one `kairos` command with the other.

## How it works

```mermaid
flowchart LR
  A[scripts/fork-identity.mjs] -->|import| B[scripts: tasks, installers, packages]
  A -->|sync-identity.mjs --write| C[identity.rs<br>desktop app]
  A -->|sync-identity.mjs --write| D[fork-identity.ts<br>services and command]
  A -->|sync-identity.mjs --write| E[tauri.conf.json, install.ps1,<br>install.sh and a few more]
```

`scripts/fork-identity.mjs` is the only place to edit. `scripts/sync-identity.mjs` copies the values into the files that cannot read it, and a test fails when a copy differs.

**Failure reports are off (KWB-03).** The original can file a public issue in the author's repository when an install or a service fails, if you agree. In this fork `scripts/report-failure.mjs` never files anything (`FILING = false`), the desktop app does not offer it, and the links for feedback do not lead to the author. The parts of the release workflow that publish something run only in the original repository.

**Version numbers (KWB-06).** Builds count from the last commit of the original: `0.1.0-dev.12` is twelve commits later. After a tag `fork-v0.2.0` the next builds are `0.2.1-dev.1` and so on. A tag of the original is ignored. A copy that is too shallow to count gives `0.0.0` and says why. Branches must be merged and not squashed, or the numbers fall back.

## How it is secure

| Threat | Control | Reference |
|---|---|---|
| The fork overwrites the data, the tasks or the tokens of an installed original | Separate names for all of them. A test looks for the original's identifier in every file outside the documents | CWE-668 |
| A name with special characters ends up in a task, a pipe name or generated code | `sync-identity.mjs` accepts letters, digits and a few harmless signs only, and refuses to write anything else | CWE-94, CWE-116, NIST SI-10 |
| A problem of the fork, or details about your PC, are published in the author's repository | Filing is switched off in the script itself, and a test calls it with every consent given | CWE-200, NIST SI-11 |
| The fork is taken for the original | Own name, own icon, own publisher line, and "unofficial fork" in the texts | |

Separate names are **not** an access control. Any program that runs as you can still reach both.

## How to use it

To change the name:

1. Edit the values in `scripts/fork-identity.mjs`.
2. `node scripts/sync-identity.mjs --write`
3. `node --test scripts/test/fork-identity.test.mjs`
4. Build again. A new `supportFolder` starts empty: projects in the old folder stay there and are not moved.

To check without changing anything: `node scripts/sync-identity.mjs --check`. Exit code 0 means all copies agree, 1 means one differs, 2 means wrong usage.

To change the icon, edit `apps/desktop/src-tauri/icons/master.svg`, draw it as a PNG of 1024 by 1024 pixels with any SVG program, and let Tauri make the other sizes:

```
pnpm --filter @kairos/desktop exec tauri icon <the PNG> --output <an empty folder>
```

Then copy the files that already exist in `apps/desktop/src-tauri/icons`, and the iOS set in `gen/apple/Assets.xcassets/AppIcon.appiconset`, from that folder. The phone and web pages have their own copies in `apps/desktop/mobile-public` and `apps/remote-web/public/icons`.

## Dependencies

None. Both scripts use Node's own modules only.

## Limits and known risks

- The titles of the phone and web pages still say "Kairos". Phone access is off in this fork's Windows build.
- Some comments and Mac-only texts still name `Kairos.app`.
- `apps/desktop/scripts/ios-renew.mjs` keeps its own copy of an app under the old name.
- A merge from the original can bring its names back. The test named above finds the identifier, not every text.

## Troubleshooting

| You see | Do this |
|---|---|
| `fork-identity: … differs` | Run `node scripts/sync-identity.mjs --write` |
| `… is not in the allowed form` | Use letters and digits, see `FORMS` in `scripts/sync-identity.mjs` |
| The version is `0.0.0` | The copy is too shallow. `git fetch --unshallow` |
