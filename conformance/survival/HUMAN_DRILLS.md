# Human drills: sleep and wake, logout, reboot, and a second user (KAI-010)

These four drills need a person at the Mac. They cover SC1's three `HUMAN` events, SC12 (logout and reboot behavior is measured and recorded honestly), and SC8 (a second macOS user is refused). Each drill is a few copy-paste steps. Save the final line each one prints.

Run every step in Terminal.app, from the Kairos checkout on `main`. Do this once first:

```sh
cd ~/Documents/Github/Kairos
git pull --ff-only
pnpm install --frozen-lockfile && pnpm run build
```

The drills use a prebuilt release `kairos-pty` that matches `main`'s Rust code, so you never run a Rust build yourself:

```sh
ls -l ~/Library/Caches/kairos/kairos-pty-release/530e445/kairos-pty
```

If that file is missing, ask the KAI-010 agent for the current path rather than building one.

Each drill installs test services named `io.github.shatoshinakamoto.kairos-fork.test-drill.*`. They never touch a real Kairos install. `cleanup` removes them and keeps the results in `~/Library/Caches/kairos/human-drill/`.

If macOS asks whether `node` may access your Documents folder, choose **Don't Allow**. The drills don't need that access.

## 1. Sleep and wake (SC1), about 3 minutes

```sh
node conformance/survival/human-drill.mjs prepare sleep-wake --host-bin ~/Library/Caches/kairos/kairos-pty-release/530e445/kairos-pty
pmset sleepnow
```

Wait at least 30 seconds, then wake the Mac with a key press, and run:

```sh
node conformance/survival/human-drill.mjs check
node conformance/survival/human-drill.mjs cleanup
```

**Expected:** every line starts with `ok`, and the last line reads `PASS sleep-wake; result …`. That means the Mac really slept (pmset logged "Entering Sleep state", which a DarkWake doesn't count as), the agent kept its PID and session, the heartbeat resumed after wake, and nothing replayed. If the Mac didn't really sleep, `the Mac actually slept` fails. Run it again and wait longer before waking.

## 2. Logout (SC1, SC12), about 5 minutes

```sh
node conformance/survival/human-drill.mjs prepare logout --host-bin ~/Library/Caches/kairos/kairos-pty-release/530e445/kairos-pty
```

Log out (Apple menu, Log Out), log back in, open Terminal.app, and run:

```sh
cd ~/Documents/Github/Kairos
node conformance/survival/human-drill.mjs check
node conformance/survival/human-drill.mjs cleanup
```

**Expected:** `PASS logout`. This drill measures what macOS does; it doesn't assume an outcome:

- kairosd comes back at login from its LaunchAgent;
- the workload started exactly once;
- kairosd's report matches reality. If logout ended the agent, the session shows `orphaned` with a remediation message, and never `running`.

The result file records whether the agent survived the logout.

## 3. Reboot (SC1, SC12), about 5 minutes

```sh
node conformance/survival/human-drill.mjs prepare reboot --host-bin ~/Library/Caches/kairos/kairos-pty-release/530e445/kairos-pty
```

Restart the Mac (Apple menu, Restart), log in, open Terminal.app, and run:

```sh
cd ~/Documents/Github/Kairos
node conformance/survival/human-drill.mjs check
node conformance/survival/human-drill.mjs cleanup
```

**Expected:** `PASS reboot`. That means:

- `kern.boottime` changed, which proves the reboot;
- kairosd came back at login;
- the session shows `orphaned` with remediation;
- nothing replayed.

A reboot ends runtimes. The product keeps records and offers explicit resume (SC12, SC14).

## 4. A second macOS user is refused (SC8), about 1 minute

This one needs your administrator password, for `sudo`:

```sh
sudo -v && node conformance/survival/sc8-other-user.mjs --out ~/Library/Caches/kairos/human-drill/result-sc8-other-user
```

**Expected:** the last line reads `SC8 other-user drill: PASS. …`. The other user, `nobody` by default (`--user <name>` picks another account), reaches a world-open control socket, which proves it can connect at all. kairosd's socket then refuses it with a permission error. The full record is printed above that line and saved under `--out`. The `result-` name keeps it through the other drills' `cleanup`.

## After the drills

Send the four result lines to the KAI-010 agent, or point it at `~/Library/Caches/kairos/human-drill/`. If any drill prints `FAIL`, keep its result file. The failed line names the check, and the file holds what was observed.
