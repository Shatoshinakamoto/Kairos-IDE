# Runs after the services step, in a container that has just booted: systemd must start kairosd itself.
set -eu
fail() { echo "NOT OK: $*"; tail -n 30 "$KAIROS_DATA"/logs/* 2>/dev/null; exit 1; }
kairos="$HOME/.local/bin/kairos"
# The path docs/install.md gives for uninstalling.
services="$(dirname "$(readlink "$kairos")")/kairos-services"
field() { ~/kairos/node_modules/.bin/node -e '
  let text = ""; process.stdin.on("data", (data) => { text += data; }).on("end", () => {
    const find = (value) => value && typeof value === "object" ? value[process.argv[1]] ?? Object.values(value).map(find).find(Boolean) : undefined;
    console.log(find(JSON.parse(text)) ?? "");
  });' "$1"; }
unit_pid() { "$services" status 2>/dev/null | ~/kairos/node_modules/.bin/node -e '
  let text = ""; process.stdin.on("data", (data) => { text += data; }).on("end", () => console.log(JSON.parse(text).units[process.argv[1]].pid ?? ""));' "$1"; }
answers() { for _ in $(seq 1 60); do "$kairos" session list --json >/dev/null 2>&1 && return 0; sleep 0.5; done; return 1; }

answers || fail "kairosd did not start with the system"
echo "ok: kairosd started with the system"
limits=$(systemctl --user show -p StartLimitBurst -p RestartPreventExitStatus "$KAIROSD_UNIT"); echo "$limits"
echo "$limits" | grep -qx 'StartLimitBurst=5' || fail "kairosd has no start limit of 5"
echo "$limits" | grep -qx 'RestartPreventExitStatus=20 21 22' || fail "kairosd retries after an error a retry cannot fix"
project=$("$kairos" project create --name "Survival check" --json | field project_id)
task=$("$kairos" task create --project "$project" --title "Survival check" --json | field task_id)
mkdir -p ~/work
rm -f "$HOME/work/agent.pid" "$HOME/work/ticks"
"$kairos" session create --task "$task" --provider generic -- /bin/sh -c 'echo $$ > "$HOME/work/agent.pid"; while :; do echo tick >> "$HOME/work/ticks"; sleep 0.5; done' || fail "no session"
for _ in $(seq 1 60); do [ -s ~/work/ticks ] && break; sleep 0.5; done
[ -s ~/work/ticks ] || fail "the agent did not start"
host=$(unit_pid host); agent=$(cat ~/work/agent.pid); kairosd=$(unit_pid coordinator)
[ -n "$host" ] && [ -n "$agent" ] && [ -n "$kairosd" ] || fail "a pid is missing: host=$host agent=$agent kairosd=$kairosd"
echo "host $host, agent $agent, kairosd $kairosd"

same_agent() { # <what happened>
  local before after now
  answers || fail "the CLI does not answer after $1"
  now=$(unit_pid coordinator)
  [ -n "$now" ] && [ "$now" != "$kairosd" ] || fail "kairosd is not a new process after $1"
  kairosd=$now
  [ "$(unit_pid host)" = "$host" ] || fail "the terminal host changed after $1"
  [ "$(cat ~/work/agent.pid)" = "$agent" ] && kill -0 "$agent" || fail "the agent ended after $1"
  before=$(wc -l < ~/work/ticks); sleep 2; after=$(wc -l < ~/work/ticks)
  [ "$after" -gt "$before" ] || fail "the agent stopped working after $1"
  echo "ok: after $1, kairosd is $kairosd; host $host and agent $agent are unchanged and working"
}
systemctl --user restart "$KAIROSD_UNIT"; same_agent "a restart"
kill -KILL "$kairosd"; sleep 1; same_agent "a crash"

env -u XDG_RUNTIME_DIR "$kairos" session list --json >/dev/null || fail "the CLI needs XDG_RUNTIME_DIR"
echo "ok: the CLI works without XDG_RUNTIME_DIR"

code=0; "$services" remove >/dev/null 2>&1 || code=$?
[ "$code" -eq 3 ] && kill -0 "$agent" || fail "remove must refuse while an agent runs (exit $code)"
echo "ok: remove refuses while an agent runs"
"$services" remove --drain || fail "remove --drain"
sleep 2
if kill -0 "$agent" 2>/dev/null; then fail "the agent still runs"; fi
if kill -0 "$host" 2>/dev/null; then fail "the terminal host still runs"; fi
if pgrep -f 'kairosd/.*main\.js' >/dev/null; then fail "kairosd still runs"; fi
if ls ~/.config/systemd/user/kairos* 2>/dev/null | grep .; then fail "unit files are left"; fi
echo "ok: remove --drain ended the agent and removed both services"
