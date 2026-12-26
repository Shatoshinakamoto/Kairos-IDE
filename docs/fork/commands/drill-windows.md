# conformance/packaging/drill-windows.mjs (KWB-19)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Purpose

The package test for Windows. It installs a throwaway version of the program, starts it, upgrades it, and removes it again, and checks after each step what is on the PC. It answers the question "does the installer work, and does it leave the rest of the PC alone?".

```
node conformance/packaging/drill-windows.mjs --v1 <folder> --v2 <folder> --out <file> [--root <folder>] [--look <seconds>] [--keep] [--install]
node conformance/packaging/drill-windows.mjs --clean [--root <folder>]
```

**It changes the PC it runs on for a few minutes.** Ask the person whose PC it is before you add `--install`. Without `--install` it only checks the two packages and prints what it would do.

It needs no administrator rights and refuses to run with them. It is made for Windows 11 x64. On another system it checks the two packages and stops.

## Options

| Option | Value | Default | What it does |
|---|---|---|---|
| `--v1`, `--v2` | folder, required | none | Two results of `package-windows.mjs --drill <name>` with the same name. `--v2` must be the newer version |
| `--out` | file, required | none | Where the result goes. With `--install` an existing file is replaced at the start, so an old result cannot pass for a new one |
| `--root` | full path of a new or empty folder | a new one in your folder for temporary files | Holds the throwaway data. It must be on a drive with NTFS and must not be a link. A folder that was there before is emptied and stays |
| `--look` | 0 to 999 seconds | 0 | Leaves the first window open that long, so that somebody can look at it |
| `--keep` | none | off | Leaves the logs of the program in `<scratch folder>\logs`. The program and its data are removed all the same |
| `--install` | none | off | **Really does it** |
| `--clean` | none | off | Removes what a test left that was cut off, and does nothing else. It goes only with `--root`. Without `--root` it looks into your folder for temporary files |

There are no short forms. It reads `LOCALAPPDATA`, `APPDATA` and `SystemRoot`, which Windows sets. It sets `KAIROS_SUPPORT` and `KAIROS_SERVICE_LABEL_PREFIX` for the programs that it starts, and gives them no other variable whose name begins with `KAIROS_`, `WEBVIEW2_` or `NODE_`.

**Exit codes:** 0 everything passed, or `--clean` removed everything. 1 something failed or is left. 2 wrong usage or a package that this test does not take.

## What it does

| Step | What happens | What is checked |
|---|---|---|
| 0 | Nothing yet | No administrator rights. No folder, registry key or task with a name of the test is there. The rest of the PC can be read |
| 1 | The installer is started without the drill's variables, then with a program folder inside the data folder | Both are refused, and nothing was made |
| 2 | Version 1 is installed | Every file against its SHA-256, the licence files, the entry in "Installed apps", that the installer is done, who owns the program and who may change it, and that nothing was started |
| 3 | The program starts for the first time | The copy of the services, both tasks and which copy they start, the window, the web view and its sandbox, that only this user and Windows may read the data, and that no log holds a key |
| 4 | The window is closed and opened again | The services go on, and the window is there within 15 seconds |
| 5 | A harmless program (`ping` to this PC itself) runs in the terminal host | It runs |
| 6 | Version 2 is installed over version 1 while the window is open | The window is closed, the new files are there, no old ones are, and the services and `ping` are still the same processes |
| 7 | Version 1 is installed over version 2. Then version 2 is installed again while the test holds a file of it open | The older version is refused. After the second try the program is whole, whether the installer stopped with 2 or ended with 0 |
| 8 | Version 2 opens | The window, and the same services. The tasks still start the copy of version 1, as [windows-installer.md](../features/windows-installer.md) says |
| 9 | The uninstaller runs without a switch | It refuses with 3, because `ping` still runs, and changes nothing |
| 10 | The uninstaller runs with `/DRAIN` | Program, services, `ping`, tasks, registry keys, secret keys and the web view's folder are gone. The data is kept. The report names no user folder |
| 11 | Version 2 is installed again | It finds the project of step 5, and now the tasks start the copy of version 2 |
| 12 | It is removed with its data, without a wait, as Windows does it from "Installed apps" | The entry names the right uninstaller, and nothing is left |
| 13 | The test removes what is left | It looks for itself: no folder, process, task or registry key of the test is there |
| 14 | Nothing | Tasks of Kairos, start menu, desktop, search path, autostart entries, file types and the real installation are as before |

After a failure it goes on where it can. When the first installation fails, it stops, because there is nothing to try the rest with. At the end it always removes what it made, also after an error and after Ctrl+C. The result says what was removed (`cleanup`). When something is left, step 13 fails.

**Ctrl+C** ends the test after the step that runs now, which can take a minute. **A closed window, a crash or a power failure** gives no time to clean up. For that case a small file, `kairos-drill.json`, stands in the scratch folder. It holds the drill's name and a random number, and `--clean` works out from them what belongs to the test.

## How it is secure

| Risk | What helps | References |
|---|---|---|
| The test replaces or removes a real installation | It takes only packages with a drill's names. Such a package refuses to run without its own data folder and task names. The test stops at step 0 when one of its names is already used | NIST CM-5 |
| A variable that is already set, for example in a terminal of Kairos, leads it to the real services | Such variables are left out. The program folder is compared with what Windows itself says | CWE-15, CWE-427 |
| Another program is started instead of the one that was built | The SHA-256 of the installer must be the one in its build record. Version numbers in the record follow a fixed form before they are used in a path | NIST SI-7, CWE-22 |
| More rights than needed | It refuses administrator rights | NIST AC-6 |
| A process or window of somebody else is ended | Only programs that run from the test's own folders, its web view, and the `ping` that it started. Processes are ended by id and start time together, windows closed by id and program file | CWE-367 |
| It deletes files of somebody else | Every name is worked out from the drill's name. In the scratch folder only the test's own names are deleted, and in the registry only keys that end with "Drill \<name\>". No link is followed. A `kairos-drill.json` that was changed can only name things of a drill | CWE-59, CWE-73 |
| A path is read as a command | Programs get a list of arguments without a shell. PowerShell gets fixed text, and its data in a variable | CWE-78 |
| "Could not be read" passes for "all is well" | An error of PowerShell or Task Scheduler is a failure of the check | NIST SI-17 |
| The result shows keys, your user name or your other programs | Folders, the user and the PC are replaced by words such as `<scratch>`, also with a short name such as `MIAMUS~1`. The number of your account and long hexadecimal text are hidden. Of the rest of the PC the result says only "as before" or not | CWE-532, CWE-200 |

The logs that `--keep` leaves are **not** cleaned like the result. They hold names of folders. Read them before you give them to somebody.

**What the test does not keep from you.** The app does what it does at every start: it looks for agent programs such as Claude and Codex on the PC, and asks their makers with your sign-in how much of your plan is used. No agent is started. The test says this before it begins.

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
Remove what a test left that was cut off:
```
node conformance/packaging/drill-windows.mjs --clean
```

## Limits

- **It has not run on a real Windows PC yet.** See "Test evidence" for what ran instead.
- It does not look at what the window shows. Use `--look` and your eyes.
- It checks these promises of the other pages **not**, or only in part:

| Page | Not checked here |
|---|---|
| [windows-installer.md](../features/windows-installer.md) | Shortcuts, because a drill package makes none. The pages and questions of the installer in a window. The switches `/P`, `/R`, `/NS`, `/UPDATE`. A folder outside the user folder and its rights. All folder rules except one. An installation that is cut off. The uninstaller's exit codes 2, 4 and 5. A PC without WebView2 or without Microsoft's Visual C++ runtime. What SmartScreen and Defender say |
| [first-start-and-logs.md](../features/first-start-and-logs.md) | Every start that fails, **Retry**, the crash lock, the size limits of the logs, and opening pages in the browser |
| [kairos-services.md](kairos-services.md) | Chat answers, `--force` with services that hang, services of an install from the source code, links and locked files in the data folder, `activate`, a program copy that `kairosd` needs again after a crash, and whether other accounts reach the pipe |

- NSIS leaves a copy of the uninstaller in the folder for temporary files (`~nsu*.tmp`) after step 12. That is how NSIS works. It is only this one program file, and you can delete it.

## Troubleshooting

The names below are in the result, in the list `failed` of a step.

| You see | Do this |
|---|---|
| `programFolderIsFree`, `webViewFolderIsFree`, `registryIsFree` or `noTaskOfAnEarlierTest` in step 0 | An earlier test was cut off. Run this command with `--clean`, and with `--root` if you used it then. The Windows settings cannot uninstall it: this package's uninstaller also refuses to run without the drill's variables |
| `--clean` finds nothing, but something is there | The scratch folder was deleted by hand. In Task Scheduler, end and delete the two tasks whose names begin with `io.github.shatoshinakamoto.kairos-fork.drill-`. Then delete the folder "Kairos Fork Drill ..." in `%LOCALAPPDATA%\Programs` and the folder `io.github.shatoshinakamoto.kairos-fork.drill-...` in `%LOCALAPPDATA%`. The entry in "Installed apps" does no harm. For the next test, take another `--drill` name |
| `noAdministratorRights` | Start it from a normal terminal |
| `restOfThePcCouldBeRead` | PowerShell or Task Scheduler gave no answer. On a work PC a rule of your administrator can block them. Then the program cannot run there either |
| `userFolderIsTheUsualOne` | `LOCALAPPDATA` in this terminal is not the folder that Windows uses, or a link lies on the way. Open a new terminal |
| `startEndedReady` | Run it again with `--keep` and read `desktop.log` and `kairosd.log` in the folder that the last line names |
| `autostart`, `shortcuts`, `searchPath` or `programs` in step 14 | Another program, such as an updater, can have changed them in these minutes. Run the test again. If it fails again, it is this program |
| `realProgram` or `dataFolders` in step 14 | Kairos was started, closed or updated during the test. Leave it as it is and run the test again |
| A name ends with `.replaced-by-setup` in `files` of step 6 or 7 | No failure. Something, mostly a virus scanner, still held an old part. Step 10 checks that it goes |

Dependencies: none besides Node and Windows' own `reg.exe`, `schtasks.exe`, `whoami.exe` and PowerShell 5.1.

## Test evidence

`node --test conformance/test/packaging/drill-windows.test.mjs` runs the test against a PC that exists only in memory. 26 faults are put in one at a time, and each is noticed and cleaned up after. Other checks are about Ctrl+C, a test that was cut off, a clean-up that does not work, hostile packages and damaged marks.

| Where, on 2026-12-26 | Result |
|---|---|
| Linux | 21 passed. The one for Windows was skipped |
| Node for Windows in Wine, a program that imitates Windows | 20 of 22 passed. One needs a kind of link that this Wine cannot make, one needs PowerShell 5.1 |
| PowerShell 7 on Linux, by hand | The PowerShell texts have no syntax error. Those that Linux can answer gave the expected form. The registry and access rules were stand-ins |

On Windows run that file first. Its last check only reads. It shows within a minute whether Windows answers as the test expects, before anything is installed.
