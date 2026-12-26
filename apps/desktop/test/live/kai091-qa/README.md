# KAI-091 real-app QA harness

Proves the KAI-091 IDE works in the real Tauri app against a real `kairosd`. One command builds the tree, starts a throwaway `kairosd` and Rust PTY host, seeds a project, launches the probe dev app, drives the KAI-091 flows, takes window screenshots, restarts the app, writes `REPORT.md`, and tears everything down.

## Run it

```sh
# From the repository root. tauri dev compiles Rust, so this is a heavy job:
pnpm run heavy --label "KAI-091 QA" -- pnpm exec node apps/desktop/test/live/kai091-qa/run.mjs

# Infrastructure dry run (no Rust, no app): build, throwaway, seed, teardown.
pnpm exec node apps/desktop/test/live/kai091-qa/run.mjs --no-app
```

Options: `--tag`, `--out <dir>`, `--host-bin <kairos-pty>`, `--port <n>` (default: the first free port in 5240-5299), `--no-build`, `--no-stage`, `--no-app`, `--flows a,b`. Evidence goes to `~/Library/Application Support/ECC Focus Queue/tasks/KAI-091/evidence/qa/<tag>/` unless `--out` names another folder. Regenerate a report from its `result.json` with `node apps/desktop/test/live/kai091-qa/report.mjs <dir>`.

## What it does

| Step | How |
|---|---|
| Identity | Commit, dirty flag, branch, time, and screen lock state (`screen-state.swift`, key `CGSSessionScreenIsLocked`). A locked screen blanks captures and throttles webviews, so each screenshot records it too |
| Host binary | The cached release `kairos-pty` under `~/Library/Caches/kairos/kairos-pty-release/<commit>/` whose Rust sources (`services/kairos-pty/rust`, `Cargo.toml`, `Cargo.lock`) match `HEAD`; otherwise it stops and asks for `--host-bin` |
| Runtime | `stageRuntime()` (`scripts/cli-runtime.mjs`) copies kairosd, kairos-term, the CLI, and their dependencies to `~/Library/Caches/kairos/kai091-qa-runtime/<stamp>`; the host runs kairos-term from there, and teardown deletes it. Reason: on 2026-11-26 a launchd PTY host's model reading the worktree under `~/Documents` stalled on TCC (`model_crash: model.hello failed`, terminal never ready), then later started normally. `--no-stage` runs it from the worktree. Each report prints the host's `model_ready` and `model_crash` counts and marks a model that never started as environmental |
| Throwaway | `../throwaway-kairosd.mjs up --root /tmp/kai091-qa-<hhmmss>`: test launchd labels, never the installed `io.github.shatoshinakamoto.kairos-fork.kairosd` |
| Seed | Recreates the scratch Git repository `~/Library/Caches/kairos/kai091-qa-repo` (and `-repo2` for the project flow); CLI `project create`, `project add-repository`, three `task create`, two generic agents: a clock (`while :; do date; sleep 1; done`) and an echo reader. Tries lane 1's `task.update` and lane 2's `file.save` (plan.md) and records whether they exist |
| App | Probe Vite server (`vite.qa.config.mjs` = KAI-056's `vite.probe.config.mjs` plus `qa-probe.js`) on its own port, then `tauri dev` (on a free port, since other agents run their own Vite servers) with `beforeDevCommand: ""`, `devUrl` and the dev CSP's `ws://` origin pointed at that port, and `backgroundThrottling: "disabled"`. It touches `apps/desktop/src-tauri` before every `tauri dev` |
| Flows | Below. Each records pass, fail, or not-run with the reason, the checks it made, and screenshots |
| Screenshots | `screencapture -l <window id>`; the window ID comes from `CGWindowListCopyWindowInfo` filtered to the app's PID |
| Teardown | Always, also on SIGINT or SIGTERM: quit the app, stop Vite, `throwaway-kairosd.mjs down`, then check that no process names the root or the agent marker, the Vite process is gone, both labels are unloaded, and the root is gone |

## Flows

| Flow | Criterion | Pass means |
|---|---|---|
| `launch` | 8 | The app window exists, the rail is not "Coordinator unavailable", 0 CSP violations |
| `task-list` | 1 | All seeded task titles show in the rail |
| `fq-cards` | 1 | Priority and status badges, Focus and Completed tabs, search, New Agent, and the seeded summary all show (not-run before lane 3) |
| `terminal` | 4 | The clock agent's terminal is ready and a new date line arrives within 2.5 s |
| `typing` | 4 | Typed text reaches the echo agent and its `got: <text>` reply shows |
| `hidden-tab-resize` | 4 | In Prototype mode (Supervise shows the multiplexer, not tabs; KAI-107), with the clock tab hidden behind the echo tab, a KSP watcher sees no `terminal.resized` to 2 columns or 1 row, and the session's size stays normal |
| `no-polling` | 1 | 0 `task.list`/`project.list` requests over 6 idle seconds, and a task created by the CLI appears |
| `launch-agent` | 4 | New Agent options, Shell, a command, Launch Shell: a session starts and its output shows |
| `agent-panel` | 4 | That launch added a workbench tab, or (Supervise, KAI-107) a multiplexer tile for the new agent |
| `supervise` | 4, 5 | KAI-107 multiplexer: one terminal tile per task with agents; seven CLI-launched agents in a new task open as six live tiles plus a second tab; back returns to the tasks level; a rail click reveals the clock agent without adding a workbench tab |
| `create-task` | 2 | The New Task sheet creates a task with title, summary, and priority high |
| `edit-task` | 2 | Priority, status, pin, reorder (Move down or up), complete, and reopen all reach kairosd; also records a revision race |
| `plan-doc` | 6 | View Plan renders the seeded `plan.md` as Markdown |
| `context` | 6 | View Context lists the task folder (`plan.md` and siblings) |
| `files` | 6 | Open workspace files, edit `notes.txt`, Cmd+S saves to disk, and the agent's own shell write shows the Changed on disk banner with Keep mine and Take disk |
| `mode` | 5 | Switching Supervise to Review changes the layout and back |
| `project` | 3 | New Project creates a project with `kai091-qa-repo2`; a generic launch in it proves the repository |
| `restart` | 5 | Panel tabs and work mode are the same after quitting and relaunching the app |
| `drop-new-task` | KAI-174 1 | Two files dropped on the New task sheet highlight it ("Add to the prompt") and land in the prompt at the caret as quoted paths |
| `drop-new-agent` | KAI-174 1 | The same on a task card's New Agent sheet |
| `drop-qchat` | KAI-174 2 | A file dropped on Queue chat lands in the composer as its path |
| `drop-terminal` | KAI-174 3 | A file dropped on the echo agent's terminal arrives as a backslash-escaped shell word (`got: …` after Enter); on an agent that turned on bracketed paste, `cat -v` shows it inside `ESC[200~ … ESC[201~` |
| `drop-review` | KAI-174 4, 5 | In Review, a PNG and a Markdown file dropped on the workbench render (image decoded, Markdown in Live Preview); typing and Save change the dropped Markdown file itself; a folder drop shows the "cannot be viewed" note; `dropped_file_stat`/`dropped_file_read` answer for dropped paths and refuse a never-dropped one (also inside a dropped folder) with `E_NOT_DROPPED`, and a relative path with `E_INVALID_ARGUMENT` |
| `drop-prototype` | KAI-174 6 | In Prototype, an HTML file dropped on the workbench opens there and runs; in Design a color change leaves the file alone until Save, then changes that one line and no script output; a PNG and a Markdown file dropped right on the page's own webview open beside it |

### KAI-174 drop flows

No shell here can post a real Finder drag (that needs Accessibility access), so the drop flows build the app with the cargo feature `probe` (`tauri dev --features probe`) and set `KAIROS_PROBE_DROPS=<out>/drops.jsonl`. The probe build follows that file and turns each line, `{"kind":"enter"|"over"|"drop"|"leave","paths":[…],"x":…,"y":…}` in CSS pixels, into AppKit's drag calls on the view under that point (`src-tauri/src/drops_native_probe.rs`): `draggingEntered:`, `draggingUpdated:`, `prepareForDragOperation:`, `performDragOperation:`, with a real pasteboard of file URLs. wry's capture, Tauri's event, grants, the IPC channel, the renderer's router and highlight, and every surface run for real; only the mouse and Finder are not. Each view's answer is in `<out>/drops.native.jsonl`. (The first version called `drops::forward` itself and passed while every real drop was lost.) A default build has no feed. Fixtures (`shot one.png`, `notes (draft).md`, `mock page.html`, `inside.txt`) live in `~/Library/Caches/kairos/kai174-drop` (outside every project root) and teardown deletes them. Run only these flows with `--flows drop-new-task,drop-new-agent,drop-qchat,drop-terminal,drop-review,drop-prototype`.

Leave the test window open and showing: closing it ends the run, and hiding it stops the page drawing, so tabs no longer switch. It carries a label saying so.

Controls are found by visible text, `aria-label`, `title`, placeholder, and role (`qa-probe.js`), not lane-private class names, so flows keep working while lanes reshape the DOM. A flow whose control does not exist yet reports not-run, never pass.

## Files

- `run.mjs`: the driver. `report.mjs`: `REPORT.md` from `result.json`.
- `qa-probe.js`: dev-server-only UI probe (no eval; the app CSP allows only same-origin scripts).
- `vite.qa.config.mjs`: probe Vite config on `KAI091_QA_PORT`.
- `screen-state.swift`: lock state and an app's windows as JSON.

## Known environment facts

- The dev app runs with the identifier `io.github.shatoshinakamoto.kairos-fork.kai091qa`: with the installed app's identifier the single-instance plugin hands the launch to a running `~/Applications/Kairos.app` and the dev app exits 0 at once (KAI-174).
- The dev binary's webview store is `~/Library/WebKit/kairos-desktop`, separate from the installed app's `io.github.shatoshinakamoto.kairos-fork`. Every agent's dev run shares it, so `launch` records the storage keys present at first launch.
- Other agents run their own Vite servers (lane 4 on 5191), so the harness picks a free port.
