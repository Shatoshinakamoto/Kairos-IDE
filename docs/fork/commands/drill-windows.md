# conformance/packaging/drill-windows.mjs (KWB-19)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Purpose

The package test for Windows. It installs a throwaway version of the program, starts it, upgrades it, and removes it again, and checks after each step what is on the PC. It answers the question "does the installer work, and does it leave the rest of the PC alone?".

```
node conformance/packaging/drill-windows.mjs --v1 <folder> --v2 <folder> --out <file> [--root <folder>] [--look <seconds>] [--keep] [--install]
```

**It changes the PC it runs on for a few minutes.** Ask the person whose PC it is before you add `--install`. Without `--install` it only checks the two packages and prints what it would do.

It needs no administrator rights and refuses to run with them. It runs on Windows 11 x64 only.

## Options

| Option | Value | Default | What it does |
|---|---|---|---|
| `--v1`, `--v2` | folder, required | none | Two results of `package-windows.mjs --drill <name>` with the same name. `--v2` must be the newer version |
| `--out` | file, required | none | Where the result goes. An existing file is replaced |
| `--root` | new or empty folder | a new one in your folder for temporary files | Holds the throwaway data. It must be on a drive with NTFS |
| `--look` | 0 to 999 seconds | 0 | Leaves the first window open that long, so that somebody can look at it |
| `--keep` | none | off | Leaves the scratch folder with the logs. The program is removed all the same |
| `--install` | none | off | **Really does it** |

There are no short forms. It reads `LOCALAPPDATA`, `APPDATA` and `SystemRoot`, which Windows sets, and it sets `KAIROS_SUPPORT` and `KAIROS_SERVICE_LABEL_PREFIX` for the programs that it starts.

**Exit codes:** 0 everything passed, 1 something failed, 2 wrong usage or a package that this test does not take.

## What it does

| Step | What happens | What is checked |
|---|---|---|
| 0 | Nothing yet | No administrator rights, and no name or folder of the test is in use |
| 1 | The installer is started without the drill's variables, then with a program folder inside the data folder | Both are refused, and nothing was made |
| 2 | Version 1 is installed | Every file against its SHA-256, the licence files, the entry in "Installed apps", who may change the program, and that nothing was started |
| 3 | The program starts for the first time | The copy of the services, both tasks, the window, the web view and its sandbox, who may read the data, and that no log holds a key |
| 4 | The window is closed and opened again | The services go on, and the window is there within 15 seconds |
| 5 | A harmless program (`ping` to this PC itself) runs in the terminal host | It runs |
| 6 | Version 2 is installed over version 1 | The new files, no old ones, and the services and `ping` are still the same processes |
| 7 | Version 1 is installed over version 2 | It is refused |
| 8 | Version 2 opens | The window, and the same services |
| 9 | The uninstaller runs without a switch | It refuses, because `ping` still runs, and changes nothing |
| 10 | The uninstaller runs with `/DRAIN` | Program, services, tasks, keys and the web view's folder are gone. The data is kept |
| 11 | Version 2 is installed again | It finds the kept data |
| 12 | It is removed with its data, by the program that "Installed apps" names | Nothing is left |
| 13 | Nothing | Tasks, start menu, desktop, search path, autostart entries and the real installation are as before |

After a failure it goes on where it can, and at the end it always removes what it made. If that fails, the result says what is left (`cleanup`).

## How it is secure

| Risk | What helps | References |
|---|---|---|
| The test replaces or removes a real installation | It takes only packages with a drill's names. The installer of such a package refuses to run without its own data folder and task names. The test stops at step 0 when one of its names is already used | NIST CM-5 |
| Another program is started instead of the one that was built | The SHA-256 of the installer must be the one in its build record | NIST SI-7 |
| More rights than needed | It refuses administrator rights | NIST AC-6 |
| A process of somebody else is ended | Only programs that run from the test's own folders, and the `ping` that it started, by id and start time together | CWE-367 |
| A path is read as a command | Programs get a list of arguments without a shell. PowerShell gets fixed text, and its data in a variable | CWE-78 |
| The result shows keys, your user name or your other programs | Folders, the user and the PC are replaced by words such as `<scratch>`. The keys are only compared, and long hexadecimal text is hidden. Of the rest of the PC the result says only "as before" or not | CWE-532, CWE-200 |

The packages are not signed, so Windows may show a warning or refuse to start them. Do not switch off a protection of Windows for this test. If Smart App Control is on, it blocks them, and the test cannot run on that PC.

## Examples

Build two packages, then look at what the test would do:
```
node apps/desktop/scripts/package-windows.mjs --drill a --version 0.0.1-drill.1 --out ../kairos-drill/v1
node apps/desktop/scripts/package-windows.mjs --drill a --version 0.0.1-drill.2 --out ../kairos-drill/v2
node conformance/packaging/drill-windows.mjs --v1 ../kairos-drill/v1 --v2 ../kairos-drill/v2 --out ../kairos-drill/result.json
```
Really do it, after a yes, and leave the first window open for half a minute:
```
node conformance/packaging/drill-windows.mjs --v1 ../kairos-drill/v1 --v2 ../kairos-drill/v2 --out ../kairos-drill/result.json --look 30 --install
```

## Limits and troubleshooting

- **It has not run on a real Windows PC yet.** Its own test runs it against a PC that exists only in memory, where 18 faults are put in one at a time, and it notices all of them.
- It does not look at what the window shows. Use `--look` and your eyes.
- It does not click through the installer's pages, and it does not test a PC without WebView2.
- `notInInstalledApps` or a folder "is free" fails at step 0: an earlier test was cut off. Uninstall "Kairos Fork Drill ..." in the Windows settings, then try again.
- `noAdministratorRights` fails: start it from a normal terminal.
- `startEndedReady` fails: run it again with `--keep` and read `data\logs\desktop.log` and `kairosd.log` in the scratch folder.

Dependencies: none besides Node and Windows' own `reg.exe`, `schtasks.exe`, `whoami.exe` and PowerShell 5.1.

Test evidence: `node --test conformance/test/packaging/drill-windows.test.mjs`, 8 passed on Linux on 2026-12-26.
