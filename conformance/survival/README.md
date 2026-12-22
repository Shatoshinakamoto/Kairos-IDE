# Service survival suite (`service-survival`, KAI-010)

Proves agents survive UI exit and coordinator restart (master plan B8, M1 section 10).

## Status: prep only (2026-11-12)

The Rust PTY host (KAI-019) is not on `main`. Everything here runs against `stub-host.mjs`, which uses pipes, not PTYs, and speaks no M2 protocol. Components are spawned directly, not by launchd. **No row here is service evidence** (KAI-010 R2). Each row says `direct/stub` in its mode column.

| File | Role | Kept after the spike (R8) |
|---|---|---|
| `kill-matrix.mjs` | One command runs every (event, workload) row, prints a table, writes rows plus a result.v1 record. `--mode launchd` runs real services | Yes |
| `launchd.mjs` | Test-label LaunchAgent helpers: plists, a kairosd plus host `ServicePair`, bootout, the stale sweep, and `stageKairosd` | Yes |
| `heartbeat.mjs` | SC2 workload: 64 KiB per 100 ms, a side-file counter, one start line per run (SC5 no-replay) | Yes |
| `heartbeat-analyze.mjs` | Largest counter gap in a window, open-gap stalls, discontinuities, start count | Yes |
| `client/ksp-client.mjs` | Thin KSP client: M2 framing, hello, requests | Yes |
| `client/ui-stub.mjs` | UI stand-in that holds a KSP connection and reconnects every 250 ms | Yes |
| `stub-host.mjs` | Placeholder host; `--no-drain` is the naive host SC2 must catch | No |
| SC6 (UI kill to first keystroke echo) | Measured by KAI-062's Tauri UI-kill reconnect harness, `apps/desktop/test/live/m15-uikill-reconnect.mjs`: 30 UI kills of the Tauri probe app, time to the first keystroke echo in the focused pane, grid equals model, lease held without a click. See [SC6](#sc6-reattach-timing) | Not in this folder |
| `human-drill.mjs`, `HUMAN_DRILLS.md` | SC1 and SC12 drills a person runs: sleep and wake, logout, reboot, plus the SC8 runbook. `prepare`, then the person acts, then `check` and `cleanup` | Yes |
| `sc11-soak.mjs` | SC11 soak: 10 heartbeat agents under test-label services for `--hours 24`, with a viewer that reconnects, RSS and PID samples of kairosd, the host, and every session keeper. Deaths, second-half RSS slope (< 1 MiB/h), and pmset sleep and wake. The summary is rewritten after every sample | Yes |
| `sc8-other-user.mjs` | SC8 and M1-C9 drill: a second OS user is refused at kairosd's private directory, after a control proves that user can connect to an open socket | Yes |

**Desktop shell (the maintainer, 2026-11-23, KAI-073).** The desktop app is Tauri 2. The four-pane SC6 rig (`client/four-pane/`, `client/run-four-pane.mjs`, `sc6-reattach.mjs`) was retired, not ported, on 2026-12-03 (the maintainer), and KAI-084 deleted it; see [SC6](#sc6-reattach-timing).

## Run

```sh
pnpm run build
# A few rows (light):
node conformance/survival/kill-matrix.mjs --events ui-kill,coordinator-restart,host-kill --workloads heartbeat
# Full matrix (heavy; about 2 minutes):
pnpm run heavy -- --label "KAI-010 kill matrix" -- node conformance/survival/kill-matrix.mjs --out <dir>
# Negative control: must FAIL with a gap over 1 s
node conformance/survival/kill-matrix.mjs --events ui-kill --workloads heartbeat --host stub-no-drain
```

SC8 second-OS-user drill (a human runs it, because sudo needs a password; about 10 s):

```sh
sudo -v && node conformance/survival/sc8-other-user.mjs --out <dir>   # --user <name> for a test account
```

It prints `PASS` only when the other user reaches the open control socket but is refused at kairosd's socket with a permission error. The support root sits under `/private/tmp` so the owner's 0750 home is not what refuses the other user.

Results: `HUMAN` rows (sleep and wake, logout, reboot) need the maintainer at the keyboard. `NEEDS-HOST` rows (vim, Codex) need a real PTY.

## Development runs against the real host (from 2026-11-15)

kairosd now speaks M2 pty/v1 to a real host. Until the Rust host is on `main`, kairosd starts it by a detached spawn named in `KAIROS_PTY_BIN`, not through launchd. **These runs are development evidence, never SC evidence.** Never point `KAIROS_PTY_BIN` at the night-run clones; copy the binary first.

```sh
KAIROS_PTY_BIN=<copy of kairos-pty> node --test services/kairosd/test/host-link.test.mjs
```

## Kill matrix under real services (from 2026-11-16)

`--mode launchd` runs each row with kairosd and the Rust host as per-user LaunchAgents under `io.github.shatoshinakamoto.kairos-fork.test-km.<pid>-<row>.*`. kairosd starts the host with `launchctl kickstart`. The coordinator and host events go through launchctl:

| Event | How |
|---|---|
| `coordinator-stop` | `launchctl kill SIGTERM`; the clean exit must keep kairosd down |
| `coordinator-kill` | `launchctl kill SIGKILL`; launchd must relaunch kairosd (KeepAlive, ThrottleInterval 5) |
| `coordinator-restart` | `launchctl kickstart -k` |
| `host-kill` | `launchctl kill SIGKILL` on the host job; KeepAlive false keeps it down |

Every row ends with a ready kairosd listing the session over KSP, so the coordinator rows also check adoption: the same session at the same `runtime_epoch`, still `running`. The agent PID is the command under the host's session keeper (`kairos-pty --kairos-session-keeper`, the PTY's session leader), and both daemons must have launchd as parent. vim now runs on the real PTY. Codex rows say `NEEDS-CODEX`.

```sh
pnpm run build && cargo build --release --locked -p kairos-pty
pnpm run heavy -- --label "KAI-010 kill matrix launchd" -- node conformance/survival/kill-matrix.mjs --mode launchd --out <dir>
```

Each row boots out its units and removes its folder. A run first sweeps test units an earlier run left, and SIGINT, SIGTERM and SIGHUP sweep them too.

**SC10 hazard pair** (`--sc10`, which implies `--mode launchd`). Three rows, all expected to PASS:

| Topology | What it shows |
|---|---|
| Naive single job: `sh -c 'host … & exec node kairosd …'` | Stopping kairosd's job (`launchctl kill SIGTERM`) kills the host and the agent: the hazard |
| The same naive job with `AbandonProcessGroup` true | The host and agent survive, so launchd's process-group cleanup is the mechanism |
| Two units (M13 section 6.1), with no `AbandonProcessGroup` | The same stop leaves the host and agent running: the fix |

The control's orphaned host has no job, so the row's `pgrep -f <row dir>` sweep ends it.

**SC4, SC5, SC9, and SC14 under launchd:**

| Flag or row | Criterion | What it checks |
|---|---|---|
| `--sc4` | SC4 adoption by identity | With kairosd stopped, an interloper controller ends runtime 1, starts the same `session_id` at runtime 2, releases runtime 1, and starts a stranger. The restarted kairosd orphans its own record (M1 section 7 row 5) and sends runtime 2 nothing: it keeps running at the same `lease_gen`. The stranger is neither adopted nor ended. Attaches at runtime 2 and 99 get `E_STALE_EPOCH`. Row 12's `unmanaged` record is not built in the spike |
| `host-kill` rows | SC5 host death | The record survives as `orphaned` with remediation; the host job (KeepAlive false) stays down; the workload started once |
| `host-kill` rows | SC14 explicit resume | `session.resume` starts the record's `resume_argv` at `runtime_epoch + 1` under the same session. The host job runs again only because kairosd kickstarted it for the resume |
| `--sc9` | SC9 coordinator upgrade | kairosd's unit is pointed at a new runtime folder with a newer version and restarted alone (M13 section 7 U4). The host PID is unchanged, the agent and heartbeat continue, and the session is adopted |

**SC3 and the crash-loop bound:**

| Command | Criterion | What it checks |
|---|---|---|
| `sc3-flood.mjs --out <dir>` (heavy, about 10 min for 100 kills) | SC3 | Two heartbeat sessions: `paced` at 640 KiB/s, inside the 2 MiB ring (D1's raw-stream bound, M2 section 10), and `flood` as fast as the PTY drains. Each of 100 kills SIGKILLs kairosd and reattaches each session after its last sequence. Inside the bound, the paced stream must rebuild line for line with zero markers. Beyond it, every flood loss must be explicit (`E_SEQ_EXPIRED` or `terminal.resync`), with no silent sequence gap. No agent may die and no session may be duplicated |
| `kill-matrix.mjs --crash-loop` | M1 section 5.4 | With KeepAlive on, launchd relaunches kairosd after kills 1 to 4. The 5th unclean start logs `crash_loop.fault` and exits 0, and launchd leaves kairosd down. The host and agent are untouched |

The crash-loop bound is why `sc3-flood.mjs` runs kairosd's unit without KeepAlive. After each kill it clears `run/kairosd.crash-count` and kickstarts kairosd itself: launchd could not carry 100 kills, and a first SC3 run stopped at kill 5 exactly as section 5.4 requires. The 5.5 s dwell keeps launchd's 5 s ThrottleInterval from delaying the relaunch.

**SC11 soak.** M1-C14 asks for 24 hours; the maintainer set an 8-hour run instead on 2026-11-16 (01:00 to 09:00 EST, 2026-11-17), with RSS judged over the final 4 hours. Run it without `caffeinate`: SC11 needs a sleep and wake, and `caffeinate -s` blocks both (the 10-minute dry run used it, so its "sleep not exercised" FAIL is expected). AC sleep is off on Mac16,8, so the Mac never sleeps on its own: `--sleep-at <local time>` forces one `pmset sleepnow`, and only when `pmset -g sched` shows a wake set by `sudo pmset schedule wake` 1 to 60 minutes ahead. Without that wake the step records `skipped` and the Mac stays up. After the wake the harness runs `caffeinate -u -t 60`, so the wake is a full one. Deaths and RSS are not timings, so the quiet-window preflight is recorded beside the run (`pre.json`, `post.json`) rather than gating it; gating would mean stopping every agent and app. Run it holding the heavy lock: `pnpm run heavy -- node conformance/survival/sc11-soak.mjs --hours 8 --sleep-at 2026-11-17T04:00 --out <dir>`. A 10-minute dry run's RSS slope comes from a 5-minute half, so it is not a verdict.

**Sleep during heavy runs.** `caffeinate -i` does not stop a Maintenance Sleep. On 2026-11-16 a 255 s Maintenance Sleep failed two kill-matrix rows that passed 3/3 under `caffeinate -i -s`. Check `pmset -g log` before trusting a failure, and use `-s` (on AC power) for long functional runs.

**macOS privacy (TCC).** A launchd job cannot read files in `~/Documents` without a privacy grant. On 2026-11-16 a test job's `open()` of the repo's `package.json` blocked with no answer, while a file in the temp folder read at once. So both harnesses copy kairosd (`dist`, `@kairos/ksp`, and `better-sqlite3`) and the heartbeat script into the run's temp root, as the product runs from Application Support. The night clones under `~/Library/Caches` are not affected either way.

## SC6 reattach timing

SC6 (UI kill to first keystroke echo, p95 < 1 s over 30 trials) is measured by KAI-062's Tauri UI-kill reconnect harness, `apps/desktop/test/live/m15-uikill-reconnect.mjs` (outline 2.6; master plan section 5.2 "Reconnect after UI kill"). It kills and restarts the Tauri probe app 30 times with no click, times the first `ksp_open` to the first rendered keystroke echo in the focused pane, and checks that the grid equals the model, the lease is held without a click, and no `seq` is skipped or doubled. Its run commands and quiet-window rules are in its header and in [M15](../../docs/modules/m15-agent-panes.md) (outline 2.6 gates). Timing counts only from a quiet window the maintainer names.

**History: the four-pane rig (2026-11-16 to 2026-12-03).** The first SC6 harness was `sc6-reattach.mjs` plus a four-pane `@xterm/xterm` client (`client/four-pane/`, launched by `client/run-four-pane.mjs`). It ran kairosd and the Rust host as test-label LaunchAgents (`io.github.shatoshinakamoto.kairos-fork.test-sc6`), SIGKILLed the client 30 times, and wrote a result.v1 record (`suite: sc6-reattach`) with p50, p95, and agent survival. It ran with `--model none`, so it never checked xterm against the model. Its November runs were functional dry runs of 3 trials on a busy machine (KAI-010 evidence `sc6-dry-6d2a7a7` and `sc6-dirtytree-aa270f6`; 3/3 trials, both daemons parented by launchd, agents survived), never timing evidence. The maintainer retired the rig on 2026-12-03 instead of porting it to Tauri, and KAI-084 deleted it; the code is in git history before that commit.

## Next, once the Rust host is on `main`

1. Replace `startHost` and `coordinator.start` with LaunchAgent bootstrap and `launchctl kickstart` (M13 section 6.1).
2. Read agent PID and `runtime_epoch` from the host's `session.list`, not the stub status file.
3. Add the SC10 hazard pair: the naive single-job launchd setup first, then the two-unit design.
4. Add adoption, resume, and 100-kill flood rows (SC3 to SC5, SC9, SC14).
