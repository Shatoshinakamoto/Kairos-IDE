# Linux VM nightly runs (KAI-120, Phase P Linux part)

Installs Kairos from a `main` commit inside a local Ubuntu 24.04 arm64 VM, the
way a Linux user would, and runs its suites. It runs at night only, one
`pnpm run heavy` job per step.

- **Lane:** `lima-ubuntu-24.04-arm64`. Lima 2.3.0 with the `vz` backend on the
  Mac16,8 host, running the Ubuntu 24.04 minimal cloud image (pinned by digest
  in `lima.yaml`). **x64 is untested:** the host is Apple silicon and nothing is
  emulated.
- **Why Lima:** it supports cloud-init, a lingering `systemd --user` manager
  (which the systemd user units need), and headless `limactl shell` runs. Docker
  has no user systemd session. VMware Fusion would need a hand-built autoinstall
  image. The evidence is in the KAI-120 agent log (2026-12-02).
- **Isolation:** the VM has no host mounts. It receives `origin/main` as a git
  bundle and needs no GitHub credentials. Results come back as a tar stream
  over `limactl shell`.

## Run it

```sh
node scripts/linux-vm/vm.mjs preflight             # disk, Lima, window; changes nothing
node scripts/linux-vm/vm.mjs nightly --dry-run     # the plan for origin/main
node scripts/linux-vm/vm.mjs nightly               # all steps on origin/main (22:00 to 07:00 only)
node scripts/linux-vm/vm.mjs nightly --tier install --sha <main sha>
node scripts/linux-vm/vm.mjs nightly --only smoke-cli
node scripts/linux-vm/vm.mjs status                # latest run's step table
node scripts/linux-vm/vm.mjs report --run <run id> # rewrite result, summary, findings
```

**Keep the VM for yourself:** `vm.mjs hold --holder <name> --why <text> --until <ISO time>` makes `preflight`,
`nightly` and `step` refuse until then, except for a caller with `KAIROS_LINUX_VM_HOLDER=<name>`. `release
--holder <name>` ends it early. An ended hold is ignored.

`nightly` is not a CI script. It runs each step as
`pnpm run heavy -- node vm.mjs step <name> --run <id>`. Inside the heavy lock,
the step does four things:

1. Refuses to run outside 22:00 to 07:00.
2. Refuses to run if host free space minus the step's worst-case growth would
   drop below 5 GiB.
3. Logs its expected end: start time plus its cap, which is at most 60 minutes.
   The log goes to the run log and, when `FOCUS_QUEUE_TASK_ID` is set, to the
   task log.
4. Runs under a hard cap, with a watcher that stops the VM if free space falls
   under 5 GiB mid-step.

## Steps

| Step | Cap | What it proves |
|---|---|---|
| provision | 30 | The VM exists or starts; Ubuntu 24.04 aarch64 with a lingering systemd user manager |
| sync | 10 | Fresh clone of `main` at the run commit |
| toolchain | 45 | apt build deps; Node 24.24.0 (checksum-pinned), pnpm and Rust at the repository pins |
| build | 50 | `pnpm install --frozen-lockfile`, `check:pins`, `check:toolchain`, `pnpm run build`, release `kairos-pty`; writes `system.json` |
| install | 15 | The product installer (`scripts/install-cli.mjs`), as a user runs it. It is macOS-only until P.5, so it is expected to fail and file a finding |
| units | 15 | Harness stand-in for P.5: the product's `stageRuntime`, then `kairosd` and `kairos-pty` as systemd user units with the LaunchAgents' exact program arguments, and `kairos` on PATH |
| test-unit | 60 | `pnpm run test` with `KAIROS_PTY_BIN` and `KAIROS_KSP_FLOOD=1` |
| test-rust | 45 | `cargo test --locked -p kairos-pty` |
| test-conformance | 45 | PTY, survival, terminal and KSP conformance, one TAP report each |
| smoke-cli | 15 | Project, task, generic PTY agent; attach and detach; reattach; SIGKILL an interactive UI client; restart `kairosd`; the same agent process keeps ticking |
| app-xvfb | 60 | Tauri `deb` bundle installed with apt and launched under Xvfb with WebKitGTK; window present; services survive app exit |

A step runs only when the steps it consumes passed (`needs` in `plan.mjs`).
Otherwise it is recorded as `blocked`. A `gap` check is a known product gap
that the harness works around. It files a finding without failing the step.

## Where results go

- **Raw run:** `~/Library/Caches/kairos/linux-vm/runs/<run id>/` holds
  `run.json`, `run.log`, a host log for each step, and the guest's logs under
  `guest/<step>/`.
- **Committed result:** `benchmarks/results/linux-vm/<date>-lima-ubuntu-24.04-arm64-<sha>-<hhmmss>.json`.
  It uses result schema v1. Step wall times are the measurements, and
  pass/fail for each step is in the labels.
- **Evidence:** the task folder's `evidence/linux-vm/<run id>/` holds
  `summary.md`, `findings/<step>.md` and the step logs. Each finding names the
  failing checks and their guest logs. Product fixes go to their owners, not to
  this harness.

## Disk

On 2026-12-02 the host had 12.6 to 13.2 GiB free. The core steps' worst-case
growth is about 6.6 GiB, which fits with the 5 GiB reserve. `app-xvfb` adds
about 3 GiB (the WebKitGTK and GTK dev packages and the Tauri release target),
and it refuses to start unless that still leaves 5 GiB. The VM disk is sparse
with a 24 GiB ceiling. To reclaim the space:

```sh
limactl stop kairos-linux
limactl delete kairos-linux
```

Deleting the VM also removes its caches.
