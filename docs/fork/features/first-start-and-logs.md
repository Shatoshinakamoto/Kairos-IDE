# First start, logs, and opening pages (KWB-13, KWB-16)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Overview

The window is only the front of the program. The work is done by two background services: `kairosd`, which knows your projects and agents, and `kairos-pty`, which runs the terminals. When the window opens, it makes sure that they are there and running. The first time this means copying them out of the installed program ([how the copy works](staging.md)) and setting them up, which can take a few minutes on a slow disk.

This page explains that start, what the window shows meanwhile, which logs are written, and how the window opens a web page.

## How it works

```mermaid
flowchart TD
  A[Window opens] --> B{Do the services answer?}
  B -->|yes| R[Ready]
  B -->|no| C[Copy the services into<br>your data folder and check every file]
  C -->|failed| F[Message with the reason,<br>the log and Retry]
  C --> D[Run the set-up helper<br>kairos-services ensure]
  D -->|failed| F
  D --> E[Read the new install ID,<br>work out the pipe name]
  E --> G{Answer within 30 seconds?}
  G -->|yes| R
  G -->|no| F
  F -->|Retry| B
```

**Times.** The copy has no time limit. The helper gets 60 seconds on Windows, because each of its steps asks PowerShell and the Task Scheduler, and 10 seconds elsewhere. The 30 seconds for the answer start only after both, so a slow disk does not use them up. Only one start runs at a time in the program. A second window, or a **Retry** while a start still runs, waits for that start. If it fails, everybody who waited gets its reason, and nothing is started again until somebody presses Retry after that.

**The pipe name.** On Windows the window talks to `kairosd` through a named pipe whose name contains a random ID. On a first start that ID does not exist until the helper has made it, so the window reads it again afterwards.

**What the window shows** (`apps/desktop/src/renderer/coordinator-start.ts`):

| Situation | The window shows |
|---|---|
| The start is running | "Coordinator starting…" |
| It has run for 10 seconds | The same, and that a first start can take a few minutes |
| It has run for 90 seconds | The same, that it takes longer than expected, and **Retry**. If the first try still ends well, the window opens without a click |
| The services say that they are still starting or repairing their data | The window asks again every 2 seconds |
| Anything else: not running, failed, no answer | "Coordinator unavailable", the reason, and **Retry** |

**The logs** are all in the folder `logs` in your data folder (`%LOCALAPPDATA%\KairosFork\logs` on Windows):

| File | Written by | Holds | Limit |
|---|---|---|---|
| `desktop.log` | the window | each start of the services, step by step, and crashes of the window | 1 MB, plus one older file `desktop.log.1` |
| `kairosd.log` | `kairosd` | its start, its errors, and since this change also the reason when it ends by itself | 10 MB, plus four older files |
| `kairos-pty.log` | the terminal host | its start and stop, sessions by number, and since this change also a start that failed | 10 MB, plus two older files |
| `kairosd.stderr.log`, `kairos-pty.stderr.log` | the Mac and Linux service managers | what the services print themselves. Windows has no such file, which is why the two rows above were needed | none |
| `uninstall.log` | the uninstaller on Windows | what was removed, as plain text | small |

In the first three files every line is one JSON object with the time in UTC (`t`) and an `event`. On Linux the window also notes whether the sandbox of its web page is on (`web_sandbox`). The events of a start:

| File | `event` | Meaning |
|---|---|---|
| `desktop.log` | `start.begin` | The services did not answer (`reason`), so a start begins |
| | `start.staging` | The copy: `present` (was there already), `staged` (copied now), `failed` with the step and the error, or `no_payload`. `ms` is the time it took |
| | `start.helper` | The helper: `ok`, or the `error` it gave, and `ms` |
| | `start.no_answer` | The services were started and did not answer in time. `crash_lock` says whether `kairosd` refused to start because it had crashed too often |
| | `start.end` | How it ended: `ready`, `recovering` or `failed`, with the text the window shows |
| | `app.crash` | An error in the program's own code, with the place. Usually the window ended with it |
| `kairosd.log` | `startup.step` | The steps of its start. Step 9 is `ready` |
| | `startup.failed` | Why it could not start, with its exit code |
| | `crashed` | An error nobody handled, with the place in the code |
| | `crash_loop.fault` | It had crashed too often and refused to start, see [Troubleshooting](#troubleshooting) |
| `kairos-pty.log` | `serving` | It is ready |
| | `startup_failed` | Why it could not start, with its exit code |

**Opening a page.** Some buttons in the window open a page in your browser. The window may not do that itself. It asks the program, which checks the address against a short fixed list and then hands it to Windows (`ShellExecuteW`), to `/usr/bin/open` on a Mac. The list has the entries of the original: the Tailscale download page, pages of the Tailscale admin console, the two Mac apps of Tailscale, and a screen tunnel on this computer. The fork added the links of its [About page](about-and-licences.md): its own source code, the source of one commit in it, and the original program's page.

## How it is secure

| Threat | Control | Reference |
|---|---|---|
| A token ends up in a log that somebody sends along with a question | No code passes a token, the environment or a whole answer to a log. As a second net, all of `desktop.log`, the lines `startup.failed` and `crashed` of `kairosd`, and the lines of the terminal host about a failed start or a crash replace 64 or more hex characters in a row, the shape of our tokens, with `[hidden]`, before the text is shortened. Tests start the services and search every log for the real tokens | CWE-532, NIST AU-9 |
| Text of another program forges a log line or hides something in a terminal | Every line is JSON. Line breaks, control characters and the characters that turn the reading direction are escaped | CWE-117, NIST AU-3 |
| A log fills the disk | Every value, line and file has a limit, and old files are dropped | CWE-400 |
| Other users of the PC read the logs | On Windows the data folder admits only you and the system account. On Mac and Linux the files have the mode 0600. `kairosd` refuses a log folder that is a link or belongs to somebody else | CWE-732, CWE-59 |
| A changed `install.id` sends the window to a foreign pipe | Only 32 lowercase hex characters are accepted as an ID | CWE-20, NIST SI-10 |
| A helper that hangs, or prints without end, blocks the window | It is ended after its time, and only the first part of its output is kept | CWE-400 |
| A start that fails halfway leaves the window in a state without a way out | Every state offers Retry, at the latest after 90 seconds | |
| The web page inside the window opens a program or a file | The fixed list is checked first. On Windows the address is checked a second time right before the call: only `https://` or the screen tunnel, only visible ASCII, no quotes. There is no shell, no command line, and the field for arguments is always empty | CWE-78, CWE-88, CWE-601, CWE-939 |
| The reason in the window contains HTML | It is shown as text | CWE-79 |

The logs are **not** encrypted, and any program that runs as you can read and change them. They help to find a fault. They are no proof of what happened.

## How to use it

Usually there is nothing to do. When the services do not start:

1. Read the message in the window. It names the reason and the log file.
2. Press **Retry**. A start that was only slow then usually finds the services running.
3. Open the log: press Windows+R, enter `%LOCALAPPDATA%\KairosFork\logs`, and open `desktop.log` with any editor. The newest lines are at the end.
4. If `start.helper` says `"ok":true` and the services still did not answer, the reason is in `kairosd.log`: look for `startup.failed`, `crashed` or `crash_loop.fault`.

**Before you send a log to somebody**, read it. It holds no tokens, but it holds folder names, and with them usually your user name. It can also hold the names of projects. SHA-256 sums show up as `[hidden]`, because they look like a token.

For developers, the tests of this page:

```
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib -- lifecycle:: external::
node --test services/kairosd/test/startup-log.test.mjs apps/desktop/test/coordinator-start.test.mjs
KAIROS_PTY_BIN=<the built kairos-pty> node --test services/kairos-pty/test/start-failure.test.mjs
```

## Dependencies

None were added. The three Windows calls for opening a page come from `shell32.dll` and `ole32.dll`, which are part of Windows.

## Limits and known risks

- **Not yet seen on a real Windows PC.** The window's own tests of the start, of `desktop.log` and of opening pages passed on a Windows 11 PC on 2026-12-26 ([test runs](../test-runs.md)). The tests of `kairosd.log`, of the window's texts and of the terminal host's failed start have not run there yet, and nobody has started the app there. How long a first start takes there, and whether 60 and 30 seconds are enough on a slow PC, still has to be measured. `start.staging` and `start.helper` hold the numbers.
- If Node.js itself cannot start, for example because its settings file is missing, no code of `kairosd` runs and `kairosd.log` stays silent. The window then says that the services did not answer.
- When the web view of Windows (WebView2) is missing, no window can appear at all, so there is no message either.
- The window shows time and not progress: it does not say how much is copied already.
- After five starts within a short time that did not end cleanly, `kairosd` refuses to start. On Windows this lock does not end by itself while you are signed in, because Windows starts `kairosd` every minute and each refused start renews it. The window names the lock and the file to delete. Changing the rule itself is a later step (KWB-24).
- Two of the targets for opening are Mac apps. On Windows they give an error instead of an app. Phone access, where they are used, is off in this fork's Windows build.

## Troubleshooting

| You see | Do this |
|---|---|
| "There may not be enough free space…" | The details say how much is missing on the drive with your data folder. Free that much, then press Retry |
| "The services could not be copied… Another program, such as a virus scanner, may have a file open" | Wait a moment, then press Retry |
| "The program files … are incomplete or damaged" | Install the program again. Your projects stay |
| "… could not set up its services. Details: …" | The details come from the helper. On a work PC the Task Scheduler or PowerShell may be blocked by a rule of your administrator |
| "The services were started, but they did not answer within 30 seconds" | Look for `startup.failed` in `kairosd.log`, then press Retry |
| "The services crashed several times in a short time, so they no longer start" | Read in `kairosd.log` why, and solve that first. Then delete the file `kairosd.crash-count` in the folder `run` of your data folder and press Retry. The file holds only a counter |
| "The running services belong to another version…" | Update the program. The services and your agents keep running meanwhile |
| `startup.failed` with exit code 20 | Another `kairosd` was running already. This is normal when two starts meet |
| `startup.failed` with exit code 21 | A folder or its access rights are not as they must be. The message names it |
| `startup_failed` with code 11 | The terminal host could not read its token file `run\pty.token` |
| There is no `desktop.log` | The program could not write into your data folder, or it did not start at all |
