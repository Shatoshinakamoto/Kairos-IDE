# kairos-services (KWB-14, KWB-15)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## What it is

Kairos runs two background services: **kairosd**, which keeps projects, tasks and history, and the **terminal host**, in which the agents run. `kairos-services` installs these two, looks at them, moves them to a new version and removes them. The app and its uninstaller call it. You need it only to look at the services or to repair something.

Every version of the services is a folder of its own, a "program copy": `<data folder>\runtime\<version>`. The app puts it there (see [staging.md](../features/staging.md)). On Windows the two services are tasks in Task Scheduler that run as you, without administrator rights.

The data folder is `%LOCALAPPDATA%\KairosFork` on Windows, `~/Library/Application Support/KairosFork` on macOS and `~/.local/share/kairos-fork` on Linux.

## Commands

```
kairos-services ensure | activate | status | remove [--drain] | gc | start-host
kairos-services uninstall [--drain | --force] [--purge-data] [--text]
```

It needs no administrator rights, and it should not get any: the tasks belong to your user.

| Command | What it does |
|---|---|
| `ensure` | Installs a service that is missing and starts kairosd when it does not run. It never changes a service that is already installed. On Windows it also repairs an empty `run\install.id` and switches a task on again that an interrupted stop left off |
| `activate` | Moves both services to this program copy. kairosd restarts. The terminal host is moved only while it does not run, because agents live in it |
| `status` | Shows both services: name, program copy, whether they are installed, process id |
| `remove` | Stops and removes both services and keeps all data and program copies. Refuses while agents run |
| `remove --drain` | The same, but ends the agents first |
| `gc` | Deletes old program copies. It keeps the two newest, each copy that a service names or a process uses, and every copy of an install from the source code (`cli-...`). A copy that Windows does not release is left whole and the others still go |
| `start-host` | For kairosd only: starts the terminal host where no service manager can |
| `uninstall` | Windows only. Everything the app's uninstaller needs, see below |

All commands except `uninstall` work on the program copy they lie in, so they run only from `<data folder>\runtime\<version>\bin`. `uninstall` runs from any folder with a payload, because the uninstaller starts it from the program folder:

```
"%LOCALAPPDATA%\Programs\Kairos Fork\daemon\node\bin\node.exe" "%LOCALAPPDATA%\Programs\Kairos Fork\daemon\bin\kairos-services.js" uninstall --text
```

### Options of uninstall

There are no short forms. An unknown option stops the command before it does anything.

| Option | Default | What it does |
|---|---|---|
| `--drain` | off | Ends running agents: each one is asked through kairosd and has 30 seconds together with the others. Chat answers that are being written are ended without a question to them, because they have no way to be asked |
| `--force` | off | For services that do not answer. Stops them and everything that runs in the terminal host. Whatever `--drain` can still do is done first, so both together are the same as `--force` |
| `--purge-data` | off | **Deletes your data in the data folder:** projects and tasks, history and backups, chats, logs, terminal recordings, and repositories that Kairos made there for projects without one (`scratch-workspaces` and `projects\...\workspace`). There is no undo. Repositories and worktrees outside the data folder are never touched |
| `--text` | off | Prints lines for people instead of JSON |

### Exit codes

| Code | `uninstall` | The other commands |
|---|---|---|
| 0 | Done. Also when there was nothing to do | Done |
| 1 | Something could not be removed or found out. The text says what. Running it again is safe | An error |
| 2 | Wrong option, or a data folder that is not allowed (also when a test names its own services but not its own data folder). Nothing was changed | not used |
| 3 | Agents, terminals or chat answers are running. Nothing was changed. Ask the user, then use `--drain` | Refused: agents run, or the command is in the wrong place. Nothing was changed |
| 4 | The services do not answer and agents may be running, or agents did not end within the 30 seconds of `--drain`. Everything is still installed. Without `--drain` nothing was changed; with it some agents may already have ended. Ask the user, then use `--force` | not used |

### Output

One JSON object on the standard output. Everything has `ok`. `uninstall` also has `code`, `refused`, `reason`, `running` (agents that stand in the way), `services`, `agents`, `chats`, `processes`, `tokens` (how many were ended or removed), `runtimes` (deleted program copies), `script_install`, `data_deleted`, `stayed` (path and reason), `kept` (what, path, size), `unknown` (names that this program did not make) and `notes`.

With `--text` it is plain ASCII with Windows line ends, one thing per line. `uninstall` writes the same text to `<data folder>\logs\uninstall.log`, unless the data folder was deleted or nothing was done.

### Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `KAIROS_SUPPORT` | `uninstall` | Another data folder. It must be a full path on a drive |
| `KAIROS_SERVICE_LABEL_PREFIX` | all | Other names for the services, for tests. A data folder other than the default is refused without it, so a test can never replace your own services. `uninstall` also refuses it together with the default data folder while your own services are installed, so a test that forgot `KAIROS_SUPPORT` cannot delete your data |
| `LOCALAPPDATA`, `USERPROFILE`, `HOME`, `XDG_DATA_HOME` | all | Where the default data folder is |
| `SystemRoot` | all, on Windows | Where `schtasks.exe` and PowerShell are |
| `XDG_RUNTIME_DIR` | all, on Linux | Where the services' sockets are |

No option and no variable takes a password or a token.

## How uninstall works

1. It looks for reasons to stop: a data folder that is not allowed, no Task Scheduler, no list of processes, an install from the source code that is running right now, or a start from inside one of the terminals that it would end.
2. It asks kairosd for running agents and looks for chat answers. With any of them it stops with 3 or 4, unless you allowed it to go on.
3. It ends the agents, then kairosd, then the terminal host. For each service the task is switched off, ended and deleted. When a service does not stop within 15 seconds, its task is switched on again and the text says so, so that nothing is left switched off for good.
4. It ends what is still there: chat answers, programs that left the terminal host, and programs that run from the program copies.
5. It deletes both tokens, the task files, the state of the services and the program copies. `run\install.id` stays, because it is this PC's name in the history. A folder in `runtime` that holds none of the program's own files stays too and is named. If `runtime` is a link, only the link is deleted.
6. With `--purge-data` it deletes the known entries of the data folder, then the folder itself if it is empty. Other files stay and are named.
7. It says what was removed, what stayed and why, and what was kept, with sizes.

Some special cases:

- **Services of an install from the source code** (`scripts/install-cli.mjs`). When the task of kairosd runs a program copy named `cli-...`, both services stay and keep running, and so does the data, also with `--purge-data`. Only program copies of the app that nobody uses are deleted. The exit code is 0.
- **A second run** changes nothing and ends with 0. **A run that was cut off** is finished by the next one.
- **An upgrade** never calls `uninstall`. The installer replaces the program files. The app copies the new services only at a start that does not find the old ones running.

## How it is secure

The data folder is not trusted: agents, tools and other programs of the same user write there. The list of processes holds text of any program.

| Threat | Control | References |
|---|---|---|
| A process of somebody else is ended | A process counts as ours only by its program file in the program copies (with `--purge-data` anywhere in the data folder), by its own `--support` or `--token-file` option, as a child of the terminal host, or as a chat answer whose id, program and start time all fit | CWE-283 |
| Windows gives an id to another program between looking and ending | Always id and start time together. A handle is opened first, then the start time is read again, then the process is ended through that handle. Where a company's rules restrict PowerShell there is no handle, and the process is ended right after the comparison | CWE-367 |
| A link in the data folder leads the deletion somewhere else | A link is deleted, never followed. Before a folder is entered or renamed its real path is compared with the expected one | CWE-59, CWE-22 |
| A wrong setting makes it delete a drive or your profile | The root of a drive, your profile, Windows, and every folder around them are refused. A folder without `run\install.id` and without a program copy in `runtime` is left alone. Only known names are deleted | CWE-73 |
| Agents are ended without your yes | Everything that cannot be found out counts as "agents may be running": no answer from kairosd, no list of processes, or a list without this command itself in it. An error in PowerShell ends the query with an error, never with an empty list. A service counts as running also when it names the data folder by its real path | NIST SI-17 |
| An agent uninstalls the program that runs it, or deletes your history | It refuses to run below the terminal host, kairosd or a chat answer. This stops accidents. An agent has your rights, so it can still delete files by itself | CWE-862 |
| Tokens, passwords or your user name end up in the report | Command lines of running processes are never repeated. Of other programs only the error messages of `schtasks.exe` and PowerShell appear. Long hexadecimal text is taken out, your folders are written as `%LOCALAPPDATA%`, and control characters are replaced | CWE-532, CWE-117 |
| A file name becomes a command | Programs are started without a shell. PowerShell gets fixed text and digits only | CWE-78 |
| The log is written into another file through a link | The log is written only when the folder and the file are no links | CWE-59 |

Dependencies: none besides Node, which the app brings, and Windows' own `schtasks.exe` and PowerShell.

## Examples

Type these lines in the Command Prompt (cmd), not in PowerShell.

Basic, look at the services:
```
cd "%LOCALAPPDATA%\KairosFork\runtime"
dir
<version>\node\bin\node.exe <version>\bin\kairos-services.js status
```
Common, uninstall and keep the data. `node.exe` and `kairos-services.js` stand for the two full paths in the program folder shown above. After exit code 3 the second line ends the agents:
```
node.exe kairos-services.js uninstall --text
node.exe kairos-services.js uninstall --drain --text
```
Everything, also the data, for a script:
```
node.exe kairos-services.js uninstall --force --purge-data
echo %ERRORLEVEL%
```

For the uninstaller of the app there is no need to type any of this: "Installed apps" in the Windows settings runs it.

## Limits

- **Not yet run on a real Windows PC.** The tests use a Windows PC that exists only in memory. See "Test evidence".
- An open Kairos window can install the services again. Close it first. The uninstaller does that; when you run the command yourself, it only tells you.
- Started from a program copy in the data folder it cannot delete that copy, because it runs from it. It says so and ends with 1. Use the copy in the program folder.
- With `KAIROS_SUPPORT` set to a folder that you also use for other things, `--purge-data` deletes everything there with a name that Kairos uses, for example `projects`, `data` and `logs`. Give Kairos a folder of its own.
- These things stay, because they are not in the data folder: entries that Kairos made in the settings of Claude and other agent programs, the build files of a source install in `%LOCALAPPDATA%\kairos-fork`, its `kairos` command in `%USERPROFILE%\.local\bin`, and in each repository the worktrees of agents in the folder `.worktrees`, their branches and one line in `.git\info\exclude`. The web view's folder is removed by the app's uninstaller.
- An agent that starts in the few seconds between the question and the stop of kairosd is ended with the terminal host.
- `remove` does not end chat answers and does not delete tokens. It is meant for people who install from the source code. For the app use `uninstall`.
- A program that a finished agent left running outside the terminal host is not found, unless it runs from the data folder.
- Moving the services to the new version after an upgrade is `activate`. Nothing calls it by itself yet (KWB-25), so an upgrade takes effect for the services only after that. `activate` needs the new program copy in `runtime`, and the app makes that copy only when no services run at its start. Without it, uninstall without the tick and install again.

## Troubleshooting

| Message | What to do |
|---|---|
| "agents or terminals are still running" | End them in Kairos, or use `--drain` |
| "the background services do not answer" | Wait a minute: Windows starts kairosd again every minute. If it stays, use `--force` |
| "another program uses it, or access is denied" | Close the Kairos window and terminals that are open in the data folder. A virus scanner may still read the files. Then run it again |
| "Its task is still there and switched off" | Windows refused the last step. Run the command again, or delete the task by hand in Task Scheduler. Both names start with `io.github.shatoshinakamoto.kairos-fork` |
| "this command runs inside a terminal of Kairos Fork" | Start it from a normal Windows terminal |
| "The data folder does not look like this program's" | The folder has neither `run\install.id` nor a program copy in `runtime`. Look at it yourself and delete it by hand if it is yours |
| "is damaged: it does not hold an install id" | `run\install.id` holds other text. Look at the file. If it is empty, `ensure` repairs it |
| "schtasks /Change ... failed" with "Access is denied" (in the language of your Windows) | The task belongs to an administrator, for example because Kairos was once started as administrator. Delete the task in Task Scheduler as administrator, then run the command again |
| "cannot list processes" | PowerShell or the Windows service "Windows Management Instrumentation" is off, broken or blocked by a rule of your company. Nothing was changed. `ensure`, `activate` and `status` need the list too |
| "PowerShell is restricted on this PC, and the data folder's name has special letters" | A rule of your company restricts PowerShell, and its answer damages letters such as ö. End the agents yourself, delete the two tasks in Task Scheduler, then the data folder's `runtime` |
| "Task Scheduler does not answer" | The Windows service "Task Scheduler" is off or blocked by a rule of your company |

## Test evidence

| Tests | What they show |
|---|---|
| `scripts/test/uninstall.test.mjs` (52) | The whole uninstall on a PC in memory (`scripts/test/fake-windows.mjs`): tasks, processes, locked files, agents, chat answers, links, half-finished runs, dangerous folders |
| `scripts/test/remove-files.test.mjs` (10) | Deleting without following links, retries, sizes |
| `scripts/test/schtasks.test.mjs` (24, one on Windows only) | The Windows tasks: stopping, putting back, repair. The one for Windows runs the real PowerShell commands on a Node that it starts itself |
| `scripts/test/kairos-services.test.mjs` (19, one on Windows only) | The other commands |

```
node --test scripts/test/uninstall.test.mjs scripts/test/remove-files.test.mjs scripts/test/schtasks.test.mjs scripts/test/kairos-services.test.mjs
```

On 2026-12-26 they passed on Linux. `uninstall`, `remove-files` and `schtasks` also ran with Node for Windows in Wine. There everything passed except the tests with junctions and the one test that needs PowerShell, because that Wine has neither. The two PowerShell commands, which list processes and end one, also ran in PowerShell 7 on Linux, in the normal and in the restricted mode, with a stand-in for the Windows query. They have not run in Windows PowerShell 5.1 yet, and no command has reached a real Task Scheduler.

### Checks that need a real Windows PC

Use a PC or a virtual machine where Kairos may be removed. `status` means `kairos-services status`.

First run `node --test scripts/test/schtasks.test.mjs scripts/test/remove-files.test.mjs scripts/test/uninstall.test.mjs scripts/test/kairos-services.test.mjs`. It touches no service. Expected: no test fails, and "the real PowerShell lists processes and ends one only with the right start time" is not skipped.

1. Install the app, start it, close the window. Run `uninstall --text`. Expected: exit code 0, both tasks are gone from Task Scheduler, no `kairos-pty.exe` is left in Task Manager, `runtime` is gone, `projects` and `data` are there.
2. The same with an agent that runs a long command. Expected: exit code 3 and nothing changed. Then `--drain`: exit code 0, and the agent and its command are gone from Task Manager.
3. Switch the task that ends in `.kairosd` off in Task Scheduler and end its `node.exe` in Task Manager, while an agent runs. Expected: exit code 4. Then `--force`: exit code 0.
4. Open a terminal in `runtime\<version>\bin` of the data folder and leave it open. Expected: exit code 1, and the text names that folder. Close the terminal and run it again: exit code 0.
5. Put a file of your own into the data folder and a junction into `projects` (`mklink /J link C:\some\folder`). Run `uninstall --purge-data --text`. Expected: your file stays and is named, the junction is gone, and the folder that it led to is complete.
6. Move the data folder to another drive, put a junction in its place, start the app, then uninstall with `--purge-data`. Expected: both the junction and the folder are gone.
7. Switch the task that ends in `.kairosd` off and run `ensure`. Expected: it is switched on, and `status` shows a process id.
8. With a user name that has a letter such as ö: `uninstall --text`. Expected: `%LOCALAPPDATA%` in place of the folder and no `?` in it.
9. Start `status` from PowerShell 7 (`pwsh`). Expected: the same answer as from the normal Windows terminal.
