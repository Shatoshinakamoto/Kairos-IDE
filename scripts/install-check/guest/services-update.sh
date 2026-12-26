# Runs after the services step, in a container that has just booted: a newer commit replaces the installed one.
set -eu
fail() { echo "NOT OK: $*"; tail -n 30 ~/update.log 2>/dev/null; exit 1; }
kairos="$HOME/.local/bin/kairos"
installed() { basename "$(dirname "$(dirname "$(readlink "$kairos")")")"; }
json() { ~/kairos/node_modules/.bin/node -e '
  let text = ""; process.stdin.on("data", (data) => { text += data; }).on("end", () => {
    const find = (value) => value && typeof value === "object" ? value[process.argv[1]] ?? Object.values(value).map(find).find(Boolean) : undefined;
    console.log(find(JSON.parse(text)) ?? "");
  });' "$1"; }
pids() { echo "$(systemctl --user show -p MainPID --value "$KAIROS_PTY_UNIT") $(systemctl --user show -p MainPID --value "$KAIROSD_UNIT")"; }
answers() { for _ in $(seq 1 60); do "$kairos" session list --json >/dev/null 2>&1 && return 0; sleep 0.5; done; return 1; }
open_terminal() { # <text it writes>; leaves its session in $session
  rm -f ~/work/proof
  session=$("$kairos" session create --task "$task" --provider generic --json -- /bin/sh -c "echo \$\$ > ~/work/agent.pid; echo $1 > ~/work/proof; sleep 3600" | json session_id)
  for _ in $(seq 1 60); do [ -s ~/work/proof ] && break; sleep 0.5; done
  [ "$(cat ~/work/proof 2>/dev/null)" = "$1" ] && [ -n "$session" ] || fail "no terminal: $1"
  agent=$(cat ~/work/agent.pid)
}
# No real GitHub: a stand-in that records every call.
printf '#!/bin/sh\necho "$@" >> /tmp/gh-calls\n' > /tmp/fake-gh; chmod +x /tmp/fake-gh; rm -f /tmp/gh-calls
update() { code=0; (cd ~/kairos && KAIROS_GH=/tmp/fake-gh KAIROS_REPORT_DRY_RUN=1 bash scripts/install.sh --only services --yes) > ~/update.log 2>&1 || code=$?; }

answers || fail "kairosd did not start with the system"
old=$(installed); cd ~/kairos
# Run with a newer --ref, this is a real update. Alone, the same source gets a commit of its own.
[ "$old" != "cli-$(git rev-parse HEAD)" ] || git -c user.name=check -c user.email=check@example.invalid commit -q --allow-empty -m "install-check: an update"
new="cli-$(git rev-parse HEAD)"; cd ~
echo "$old is installed, $new comes next"
mkdir -p ~/work
project=$("$kairos" project create --name "Update check" --json | json project_id)
task=$("$kairos" task create --project "$project" --title "Keeps a terminal open" --json | json task_id)

key=$("$kairos" task list --all --json | ~/kairos/node_modules/.bin/node -e '
  let text = ""; process.stdin.on("data", (data) => { text += data; }).on("end", () => console.log(JSON.parse(text).tasks.find((task) => task.task_id === process.argv[1])?.key ?? ""));' "$task")
[ -n "$key" ] || fail "the task has no key"

echo "--- with a terminal open the update is refused, and stops nothing"
open_terminal before; host=$(pids)
update; tail -n 8 ~/update.log
[ "$code" -eq 4 ] || fail "install.sh must exit 4, not $code"
grep -q '1 terminal is still open in Kairos' ~/update.log || fail "it does not count the terminal"
grep -qxF "  $key Keeps a terminal open" ~/update.log || fail "it does not name the task $key"
if grep -qE '^(FAILED|Title):? ' ~/update.log || [ -e /tmp/gh-calls ]; then fail "it offers a failure report"; fi
kill -0 "$agent" && [ "$(pids)" = "$host" ] && [ "$(installed)" = "$old" ] || fail "something changed: terminal $agent, services $host, now $(pids), $(installed)"
echo "ok: refused with exit 4 and the task's name, no report; terminal $agent, kairos-pty and kairosd ($host) still run"

echo "--- with the terminal closed the update replaces both services"
"$kairos" session terminate "$session" >/dev/null || fail "session terminate"
for _ in $(seq 1 60); do kill -0 "$agent" 2>/dev/null || break; sleep 0.5; done
sleep 2
update
[ "$code" -eq 0 ] || fail "the update failed with exit $code"
answers || fail "the CLI does not answer after the update"
[ "$(installed)" = "$new" ] || fail "$(installed) is installed, not $new"
open_terminal after
now=$(pids)
[ "${now% *}" != 0 ] && [ "${now% *}" != "${host% *}" ] && [ "${now#* }" != "${host#* }" ] || fail "the services were $host and are $now"
for pid in $host; do if kill -0 "$pid" 2>/dev/null; then fail "old process $pid still runs"; fi; done
for pid in $now; do tr '\0' ' ' < "/proc/$pid/cmdline" | grep -q "$new" || fail "process $pid is not from $new: $(tr '\0' ' ' < "/proc/$pid/cmdline")"; done
"$kairos" task list --all --json | grep -q "Keeps a terminal open" || fail "the task is gone"
echo "ok: updated to $new; kairos-pty and kairosd were $host and are $now; the task is kept and a new terminal works"
"$kairos" session terminate "$session" >/dev/null
