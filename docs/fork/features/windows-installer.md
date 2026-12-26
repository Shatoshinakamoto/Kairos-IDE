# The Windows installer (KWB-09, KWB-10, KWB-11, KWB-14, KWB-15, KWB-17)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Overview

The installer is one file, `Kairos Fork_<version>_x64-setup.exe`. It puts the app on a PC with Windows 11, for one user, without administrator rights and without a download. An update is the same file in a newer version. The uninstaller also removes the two background services, and it asks before it ends an agent or deletes your data.

It is an unofficial test build. It is not signed, and it says so on its first page. How to build it is described in [../commands/package-windows.md](../commands/package-windows.md).

### Where things are

| What | Folder | Update | Uninstall |
|---|---|---|---|
| The program: the app, Node, the services as they are delivered, and `licenses` | `%LOCALAPPDATA%\Programs\Kairos Fork`, or the folder that you choose | Replaced as a whole | Deleted |
| The working copy of the services, one folder for each version | `%LOCALAPPDATA%\KairosFork\runtime` | Stays. The app adds the new version at its next start, see [staging.md](staging.md) | Deleted |
| Your data: projects, tasks, history, logs, recordings | The rest of `%LOCALAPPDATA%\KairosFork`, or the folder in `KAIROS_SUPPORT` | Stays | **Stays, unless you tick the box** |
| The page's own cache and settings (Microsoft Edge WebView2) | `%LOCALAPPDATA%\io.github.shatoshinakamoto.kairos-fork` | Stays | Deleted |
| The entry in "Installed apps", and two small registry keys | `HKEY_CURRENT_USER` only | Rewritten | Deleted |
| Shortcuts in the start menu and, if you want it, on the desktop | Your own | Written again | Deleted, if they still point to this program |

The installer makes no service, driver, search path entry, file type, link type or autostart entry. The two background tasks are made by the app at its first start, not by the installer.

## How it works

```mermaid
flowchart TD
  A[Start] --> B{x64, Windows new enough,<br>WebView2 there, no newer version?}
  B -- no --> X[Says why, exit code 2, nothing changed]
  B -- yes --> C[Welcome, licence, folder]
  C --> D{Folder rules}
  D -- refused --> C
  D -- fine --> E[Closes the app if it is open]
  E --> F[Renames the old program folders, then deletes them]
  F --> G[Copies the files, writes the entry in Installed apps]
```

**The script.** Tauri, the framework of the app, builds installers with NSIS. We use Tauri's own script, changed for this fork, in `apps/desktop/src-tauri/windows`:

| File | What it holds |
|---|---|
| `installer.nsi` | The pages, the installation, the uninstallation. Its header lists what was removed from Tauri's script and what was added |
| `folder-rules.nsh` | Which folder is allowed, and how a folder is deleted |
| `English.nsh` | Every text |

**The folder rules.** The program's folder must be

- a full path on a drive of this PC, not a whole drive and not a network folder, also not behind a drive letter,
- new or empty, or the folder of the installation that is being updated,
- apart from your data folder, from the folder in `KAIROS_SUPPORT` and from the web view's folder. None of them may be the same, inside or around the other,
- at most 100 characters long, because Windows limits a whole path to 259.

Windows itself resolves links, short names such as `PROGRA~1`, `..` and upper and lower case first, and only then are the paths compared. Outside your user folder, other accounts of the PC can often write. There the installer gives the new folder rights for you, Windows and administrators only, and refuses a drive that cannot do that, such as a USB stick with FAT32.

**An update** goes to the folder of the first installation, without asking. A second copy in another folder is refused, and so is an older version over a newer one, because it may not understand your data any more. The old program files go as a whole, so that no old file stays between the new ones. Each folder is renamed first. Windows refuses that while a file in it is in use, and then nothing has been changed yet. **The services keep running in their old version, with your agents.** The app cannot move them to the new version by itself yet. See "Update" below.

**An installation that was cut off**, for example by a power failure, is finished by starting the installer again. The folder is remembered as ours before the first file is copied.

**The uninstaller**

1. checks that the registry names exactly this folder,
2. closes the app,
3. runs `kairos-services uninstall` with the program's own Node, see [../commands/kairos-services.md](../commands/kairos-services.md). When agents run, it asks. "No" is the preset answer and changes nothing,
4. deletes the program only after that command has answered with 0. Until then every file is in place, so it can be started again,
5. deletes the shortcuts, the registry keys and the web view's folder.

The folders `daemon` and `licenses` belong to the program and are deleted with everything in them, by an update too. Anything else in the program's folder that did not come from the installer stays, and the uninstaller says so.

**The payload (KWB-10).** The `daemon` folder has about 1,280 files. Its list, `manifest.json`, has the size and SHA-256 of each. On Windows, three things differ from macOS and Linux: about 1,480 small test files of the protocol package are left out, only the database library for Windows on x64 is in it, and the `kairos` command is `bin\kairos.cmd`.

**The C runtime (KWB-17).** Many programs for Windows need Microsoft's Visual C++ runtime, which a clean PC does not have. Our two programs have it built in. A small reader, `pe-imports.mjs`, looks at every program in the package and stops the build when one needs a DLL that Windows does not bring.

## How it is secure

The installer runs with your rights and never with more, so nobody can gain rights through it. What it must not do is delete, overwrite or start the wrong thing.

| Threat | Control | Reference |
|---|---|---|
| A wrong or manipulated folder makes an update or the uninstaller delete your own files | The folder rules above. An installation counts as ours only when the registry names the folder and our files lie in it | CWE-22, CWE-73 |
| A link in the program folder leads the deletion somewhere else | Folders are walked name by name. A link is deleted as a link and never followed. NSIS' own command for deleting folders is not used, because it does not promise that | CWE-59 |
| Other accounts of the PC change the program | Your user folder is closed to them by Windows. Elsewhere the installer sets the rights itself, or refuses | CWE-732, NIST AC-6 |
| A switch is misunderstood, and data is deleted without a question | NSIS' own function finds `/P` also in `/PURGEDATA`. Ours compares whole words | CWE-20 |
| Agents are ended without your yes | The services are asked first. Every answer except "done" stops the uninstaller with all files in place. A silent run ends nothing without `/DRAIN` or `/FORCE` | NIST SI-17 |
| Another program or library is started instead of ours | Full paths in quotes, no shell. `NODE_OPTIONS` and `NODE_PATH` are removed before Node starts. The programs name no DLL that Windows does not have | CWE-78, CWE-427, CWE-428 |
| Somebody changes the tools that build the installer, or its content | NSIS and its plug-in are checked with SHA-256. After the build every file of the package is compared with the manifest | CWE-494, CWE-328, NIST SI-7, SR-4 |
| Two installers work in the same folder | Only one installer or uninstaller runs at a time | CWE-362 |
| An older version damages your data | A downgrade is refused, also in a silent run | NIST CM-5 |
| A test package replaces a real installation | A drill package has other names, and starts only with its own data folder and its own names for the services | NIST CM-5 |

**It does not protect you from everything.** The first page of the installer says so, too:

- The file is **not signed**. Windows cannot tell you who made it. Compare its SHA-256 with the one in the build record, and get the two from the builder in two different ways. This page never asks you to switch off SmartScreen, Defender or Smart App Control. If Smart App Control is on, it blocks the installer, and then the program cannot be used on that PC.
- The program adds **no sandbox**. An agent can do everything that your account can do, also change the program in your user folder.
- Other accounts on the PC can reach the pipe of the background services. Only a secret key in your user folder protects it, until KWB-29 closes the pipe.

These controls follow the named references. Nobody has formally assessed them.

## How to use it

**Install.** Start the file, read the first page, choose a folder or keep the one that is shown. Do not use "Run as administrator": the program would then be installed for the administrator's account.

**Update.** Start the newer file, then start the app once. It copies the new services next to the old ones, but the old ones stay in use, because moving them is not built yet (KWB-25). Until then you can do it by hand, when no agent runs. Take the newest folder in `%LOCALAPPDATA%\KairosFork\runtime` for `<version>`:

```
cd "%LOCALAPPDATA%\KairosFork\runtime"
<version>\node\bin\node.exe <version>\bin\kairos-services.js activate
```

**Uninstall.** Windows settings, Apps, Installed apps, Kairos Fork. Tick the box only if your projects list, history, logs and recordings should go as well. Your repositories stay in every case, unless Kairos made them itself in its data folder and you tick the box.

**Move it to another folder.** Uninstall it without the tick, then install it in the new folder. It finds your data again.

### Switches

`/S`, `/D=` and `_?=` belong to NSIS and must be written exactly like this. Unknown switches are ignored.

| Installer | What it does |
|---|---|
| `/S` | Silent: no window. Closes the app if it is open, and makes both shortcuts |
| `/P` | Shows only the progress, no question |
| `/NS` | Makes no shortcuts |
| `/R` | With `/S` or `/P`: starts the app afterwards |
| `/UPDATE` | Leaves the shortcuts as they are |
| `/D=C:\Tools\Kairos Fork` | The folder. It must be the last one, without quotes |

| Uninstaller (`uninstall.exe`) | What it does |
|---|---|
| `/S`, `/P` | As above. Both stop when agents run |
| `/DRAIN` | Ends running agents after asking them |
| `/FORCE` | Also stops services that do not answer, with everything in them. Work that is not saved is lost |
| `/PURGEDATA` | **Deletes your data in the data folder.** There is no undo. With `/S` or `/P` nobody is asked. Otherwise it only sets the tick on the first page |
| `/UPDATE` | Removes only the program files. Services, shortcuts, entries and data stay |
| `_?=<program folder>` | It must be the last one, without quotes. The uninstaller then runs from where it is, instead of from a copy, so that a script can wait for it and read the exit code. `uninstall.exe` itself then stays |

| Exit code | Installer | Uninstaller |
|---|---|---|
| 0 | Done | Done |
| 1 | Cancelled | Cancelled, or not finished. Starting it again is safe |
| 2 | Stopped, the text says why | Stopped, the text says why |
| 3 | not used | Agents or terminals are running. Nothing was changed |
| 4 | not used | The services do not answer, or an agent did not end in time |

In a command window, `start /wait` waits for the installer:
```
start /wait "" "Kairos Fork_0.1.0-dev.18_x64-setup.exe" /S /D=C:\Tools\Kairos Fork
echo %ERRORLEVEL%
```
A silent uninstall that keeps the data, and ends agents:
```
start /wait "" "C:\Tools\Kairos Fork\uninstall.exe" /S /DRAIN _?=C:\Tools\Kairos Fork
echo %ERRORLEVEL%
```

## Dependencies

| Name | Version | What for | Known weaknesses, looked up on 2026-12-26 |
|---|---|---|---|
| NSIS | 3.13 | Builds the installer, and its start program is part of it | NVD lists CVE-2015-9267, CVE-2015-9268, CVE-2023-37378, CVE-2025-43715 and CVE-2026-42171. All are fixed in 3.12 or earlier |
| nsis_tauri_utils | 0.5.3 | Compares versions, finds and closes the open app | Nothing under this name in NVD and OSV |
| `@tauri-apps/cli` with tauri-bundler | 2.12.6 with 2.10.6 | Fills in the script and starts NSIS | OSV: none |
| Microsoft Edge WebView2 | what Windows has | Shows the window | Comes and is updated with Windows. Not part of the package |

## Limits

- **Neither the installer nor the program in it has run on a real Windows PC yet.** See "Test evidence".
- Windows 11 on x64 is the only target. The installer also starts on Windows 10 from build 17763, which nobody has tested. There is no version for ARM.
- Without WebView2 it stops and names Microsoft's page. It does not download it.
- After an update the services stay in their old version until somebody runs `activate`, see "Update". The app does not say so. KWB-25 will change this.
- After an update that was refused in the middle ("Files of the installed version are in use"), the old version can already be closed. Close the program that uses the files and start the installer again.
- Program files hold names of folders of the PC on which they were built.
- Only English.

## Troubleshooting

| Message | What to do |
|---|---|
| "needs Windows 11 on a 64-bit PC" | The PC has another processor or an older Windows. There is no other package |
| "shows its window with Microsoft Edge WebView2, and that is missing" | Install the "Evergreen" runtime from Microsoft's page, then try again |
| "This folder already holds something else" | Choose a new folder. If it holds an older Kairos whose uninstall entry was lost, look into it and delete it yourself |
| "is, contains or lies inside the folder with your ... data" | Choose another folder. The preset one is always fine |
| "Windows could not limit this folder to your account" | The drive has no access rights (FAT32, exFAT), or a rule of your company forbids it. Choose a folder in your user folder |
| "is already installed in ..." | Leave out `/D=`, or uninstall first |
| "A newer version ... is installed" | You have the older file. To go back, uninstall the newer version first |
| "Files of the installed version are in use" | Close Kairos and every window or terminal in the program's folder. A virus scanner can hold files for a moment, then "Retry" helps |
| "Another installer or uninstaller ... is open" | Finish that one. If you see none, end it in Task Manager |
| "The background services could not be removed completely" | The list in the window says what is left. See the troubleshooting in [../commands/kairos-services.md](../commands/kairos-services.md), then start the uninstaller again |
| "This is a drill package" | It is for the test in [../commands/drill-windows.md](../commands/drill-windows.md) only |

## Test evidence

| Test | What it shows |
|---|---|
| `apps/desktop/test/windows-installer.test.mjs` (19, one on Windows only) | Seven checks of the script and its texts. Two build a small installer from the real script, and check that a setting it was not made for stops the build. Nine run it with stand-in programs, never with the real ones: refused folders, links, updates, interrupted installations, older versions, exit codes, and what is deleted and what stays. The one for Windows looks at the rights of a folder outside the profile |
| `apps/desktop/test/package-windows.test.mjs` (10) | The command line, hostile names, what Tauri is told, and that each fault in a package is found |
| `apps/desktop/test/pe-imports.test.mjs` (7) | The reader for DLL names, also with damaged and prepared files |
| `apps/desktop/test/windows-payload.test.mjs` (9), `apps/desktop/test/unzip.test.mjs` (3) | The rules for the payload, and unpacking Node and NSIS without leaving the folder |
| `apps/desktop/test/windows-tools.test.mjs` (4) | The pinned tools, with a wrong hash, a changed file and an extra file |

```
node --test apps/desktop/test/windows-installer.test.mjs apps/desktop/test/package-windows.test.mjs apps/desktop/test/pe-imports.test.mjs apps/desktop/test/windows-payload.test.mjs apps/desktop/test/unzip.test.mjs apps/desktop/test/windows-tools.test.mjs
```

The tests that build and run an installer need NSIS. On Windows they find it after `package-windows.mjs` has run once. Without it they are skipped.

On 2026-12-26 all of them passed on Linux. The nine that run an installer ran in Wine, a program that imitates Windows. Wine does not show everything: it cannot delete links to folders, and it knows neither SmartScreen nor Defender.

On the same day the whole build ran on Linux with `--cross`, as a normal package and as a drill:

| | |
|---|---|
| Installer | 33.8 MB (32.2 MiB) |
| Payload | 1,280 files and the manifest, 108 MB |
| Longest path in the payload | 73 characters |
| Parts in the licence notices | 348, all with a licence text |

The finished files were then unpacked with a separate reader. Every payload file, the manifest and the licence files were in them with the right SHA-256, and besides them only the app, Microsoft's WebView2 loader, NSIS' own plug-ins and pictures, and the uninstaller. These packages were never installed.

### Checks that need a real Windows PC

1. `node apps/desktop/scripts/package-windows.mjs`. Expected: exit code 0, and in `build-record.json` no `VCRUNTIME140.dll` and no `WebView2Loader.dll` below `programs`.
2. `node --test apps/desktop/test/windows-installer.test.mjs`. Expected: 19 passed, none skipped.
3. The package test in [../commands/drill-windows.md](../commands/drill-windows.md), with two drill packages. It installs and removes a throwaway copy, so ask the owner of the PC first.
4. By eye: every page of the installer and the uninstaller at 100 % and 150 % display size, with no text cut off.
5. On a PC, or a virtual machine, that never had Visual Studio or its runtime: install, start, and look for the window.
6. What SmartScreen and Defender say about the file. Write it down, do not switch them off.
