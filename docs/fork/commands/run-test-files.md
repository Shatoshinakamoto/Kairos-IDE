# scripts/run-test-files.mjs (KWB-08)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Purpose

`pnpm run test` stops at the first package with a failing test. That is no use on a system where nobody has run the tests before. This script runs **every** test file on its own, never stops, and writes a list that can be compared with an earlier run. It skips no test and changes no result.

```
node scripts/run-test-files.mjs --out <folder> [--jobs <n>] [--timeout <seconds>] [--list <file>] [--compare <results.json>]
```

It needs no administrator rights. Install and build first: `pnpm install --frozen-lockfile`, then `pnpm run build`. On Windows also build the terminal host, or `conformance/test/pty-conformance.test.mjs` is red: `cargo build --release --locked -p kairos-pty`.

## Options

| Option | Value | Default | What it does |
|---|---|---|---|
| `--out` | folder, required | none | Where the results and the tests' own home folder go. It must be new or empty, so an older run is never overwritten. On Linux and macOS take a short path that is not below `/tmp`, such as `~/kt/o`. The services' sockets lie below it, and their paths may have about 100 characters. A folder below `/tmp` makes one test of the agents' permissions fail |
| `--jobs` | 1 to 32 | half of the processors, at least 1 | How many files run at the same time. Too many make slow tests fail for lack of time |
| `--timeout` | 10 to 3600 seconds | 300 | How long one file may take. Then it is ended with everything it started and counts as failed |
| `--list` | file | all test files | Runs only the files named there, one per line, for example the failing ones of the last run. An unknown name stops the script |
| `--compare` | `results.json` of an earlier run | none | Says which files fail only now, which are fixed, which fail in both, and which fail with more tests than before |

There are no short forms. No environment variable changes what it does.

**Exit codes:** 0 every file passed, 1 at least one file failed, 2 wrong usage.

**Results:** `<out>/summary.txt` for reading, `<out>/results.json` for comparing. For a failing file the last 60,000 characters of its output are kept.

Tests in a folder named `live` need a real account or a real agent, so they are never part of a run.

## How it is secure

The tests are this repository's own code and run with your rights. This is **not a sandbox**. What the script does to keep a run apart from your own things:

| Risk | What helps | References |
|---|---|---|
| A test reads or changes your settings and sign-ins | Every run gets its own home, settings and temp folders inside `--out` | CWE-668 |
| A test starts a real agent program that is installed on the PC | The search path holds only Node, Git and the system's own folders | CWE-427 |
| A secret from your environment ends up in the results | Your environment variables are not passed on. On Windows only the few that programs need to start are kept | CWE-526, CWE-532 |
| The results show your user name | The run's folder and the checkout's folder are replaced by `<home>` and `<repo>` in the kept output. Read the results before you send them on, because a test can print other things | CWE-200 |
| A file name is taken for a command | Programs are started without a shell | CWE-78 |

## Examples

Basic:
```
node scripts/run-test-files.mjs --out ../kairos-results/run1
```
Only the files that failed, one at a time and with more time:
```
node scripts/run-test-files.mjs --out ../kairos-results/run2 --list red.txt --jobs 1 --timeout 900
```
Compared with a run on another system:
```
node scripts/run-test-files.mjs --out ../kairos-results/run3 --compare ../kairos-results/linux/results.json
```

## Limits and troubleshooting

- "Git was not found": many tests make throwaway Git repositories. Install Git, or expect these tests to fail.
- Some tests fail in containers for reasons of the container, for example when they run as root. So compare two runs instead of judging one.
- A file that needs a built package says `Cannot find module`. Run `pnpm run build` first.
- `scripts/test/ci-quick.test.mjs` needs `pnpm` in the search path. The runner leaves it out unless it lies beside Node, so on macOS and Linux this file can fail for that reason. Run it once more with `node --test scripts/test/ci-quick.test.mjs`.
- `services/kairosd/test/sync-convergence-full.test.mjs` runs 1,000 random cases and needed 685 seconds on Linux. Give it `--timeout 1800`.
- Test evidence: `scripts/test/run-test-files.test.mjs` (5 tests). The script ran on Linux, on a Windows 11 PC and with the Windows version of Node in Wine. The results are in [../test-runs.md](../test-runs.md).
