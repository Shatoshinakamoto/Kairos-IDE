# Runs as the lingering user of a container that booted systemd.
set -eu
cd ~/kairos
# Start as Ubuntu leaves a user: group-writable folders. Only install.sh may close them (--yes agrees to that).
mkdir -p ~/.local/share; chmod g+w ~/.local ~/.local/share
folders() { stat -c '%a %n' ~/.local ~/.local/share | tr '\n' ' '; }
echo "before install.sh: umask $(umask), $(folders)"
[ "$(umask)" = 0002 ]
bash scripts/install.sh --only services --yes
closed=$(folders); echo "after install.sh: $closed"
systemctl --user --no-pager status "$KAIROSD_UNIT" | head -n 12
kairos="$HOME/.local/bin/kairos"
cd ~
"$kairos" session list --json
field() { ~/kairos/node_modules/.bin/node -e '
  let text = ""; process.stdin.on("data", (data) => { text += data; }).on("end", () => {
    const find = (value) => value && typeof value === "object" ? value[process.argv[1]] ?? Object.values(value).map(find).find(Boolean) : undefined;
    console.log(find(JSON.parse(text)) ?? "");
  });' "$1"; }
project=$("$kairos" project create --name "Install check" --json | field project_id)
task=$("$kairos" task create --project "$project" --title "Install check" --json | field task_id)
mkdir -p ~/work
rm -f "$HOME/work/proof" # an earlier run may have left one
"$kairos" session create --task "$task" --provider generic -- /bin/sh -c 'echo $$ > "$HOME/work/agent.pid"; echo started > "$HOME/work/proof"; sleep 600' || { tail -n 40 "$KAIROS_DATA"/logs/* 2>/dev/null; exit 1; }
for _ in $(seq 1 60); do [ -s ~/work/proof ] && break; sleep 0.5; done
echo "terminal says: $(cat ~/work/proof)"
systemctl --user is-active "$KAIROSD_UNIT" "$KAIROS_PTY_UNIT"
echo "--- one agent killed for memory must not stop the others"
for unit in "$KAIROSD_UNIT" "$KAIROS_PTY_UNIT"; do
  policy=$(systemctl --user show -p OOMPolicy "$unit"); echo "$unit $policy"
  [ "$policy" = OOMPolicy=continue ]
done
echo "--- kairosd stops retrying after an error a retry cannot fix"
limits=$(systemctl --user show -p StartLimitBurst -p RestartPreventExitStatus "$KAIROSD_UNIT"); echo "$limits"
echo "$limits" | grep -qx 'StartLimitBurst=5'
echo "$limits" | grep -qx 'RestartPreventExitStatus=20 21 22'
echo "--- the service comes back after a crash, and the terminal host and its terminal never stopped"
host=$(systemctl --user show -p MainPID --value "$KAIROS_PTY_UNIT"); agent=$(cat ~/work/agent.pid)
[ "$host" != 0 ]; kill -0 "$agent"
old=$(systemctl --user show -p MainPID --value "$KAIROSD_UNIT")
kill -KILL "$old"
for _ in $(seq 1 60); do "$kairos" session list --json >/dev/null 2>&1 && break; sleep 0.5; done
"$kairos" session list
new=$(systemctl --user show -p MainPID --value "$KAIROSD_UNIT")
echo "kairosd $old is now $new"
[ "$new" != 0 ]
[ "$old" != "$new" ]
now=$(systemctl --user show -p MainPID --value "$KAIROS_PTY_UNIT"); echo "kairos-pty $host is now $now; the terminal's process is $agent"
[ "$host" = "$now" ]
kill -0 "$agent"
echo "--- agents can report their status, although this user's folders started group-writable"
# Ubuntu's stock umask is 0002. kairosd refuses a hook client others could change, and then messages never arrive.
bad=0
runtime=$(dirname "$(dirname "$(readlink "$kairos")")"); support="$KAIROS_DATA"
if [ "$closed" = "755 $HOME/.local 755 $HOME/.local/share " ]; then echo "ok: install.sh closed the folders"; else echo "NOT OK: install.sh left $closed"; bad=1; fi
module() { find -L "$runtime" -path "*/$1" 2>/dev/null | head -n 1; }
hook_problems() { "$runtime/node/bin/node" --input-type=module -e '
  const [module, launch, support, home] = process.argv.slice(1);
  const p = await import(module), { installHookClient } = await import(launch);
  const facts = p.inspectHookClient({ node: process.execPath, script: installHookClient(support), socket: `${support}/kairos.sock` });
  const problems = p.hookClientProblems(facts, { worktree: `${home}/work`, codexHome: `${home}/.claude`, tmpRoots: p.DEFAULT_TMP_ROOTS });
  console.log(problems.join("; ") || "none");' "$(module providers/dist/index.js)" "$(module kairosd/dist/launch/codex.js)" "$support" "$HOME"; }
found=$(hook_problems) || found="the check itself failed"
if [ "$found" = none ]; then echo "ok: hookClientProblems finds nothing"; else echo "NOT OK: $found"; bad=1; fi
# The same check must fail for an open folder, or its pass above means nothing.
chmod g+w ~/.local/share; found=$(hook_problems) || found="the check itself failed"; chmod g-w ~/.local/share
case $found in *"writable by group or others (mode 775)"*) echo "ok: with ~/.local/share open to the group it reports: $found" ;; *) echo "NOT OK: with ~/.local/share open to the group it reports: $found"; bad=1 ;; esac
# The same through kairosd: a stand-in called claude must be started with the hook settings.
mkdir -p ~/work/bin; rm -f ~/work/claude.args
printf '#!/bin/sh\nprintf "%%s\\n" "$@" > "$HOME/work/claude.new"; mv "$HOME/work/claude.new" "$HOME/work/claude.args"; sleep 30\n' > ~/work/bin/claude; chmod +x ~/work/bin/claude
"$kairos" session create --task "$task" --provider generic -- "$HOME/work/bin/claude" hello >/dev/null
for _ in $(seq 1 60); do [ -e ~/work/claude.args ] && break; sleep 0.5; done
if grep -qx -- --settings ~/work/claude.args; then echo "ok: kairosd starts claude with its status hook"; else echo "NOT OK: claude was started without its status hook"; grep -h prompt_hook_off "$support"/logs/kairosd.log | tail -n 1; bad=1; fi
echo "--- scheduled commands run, and report their exit code"
"$kairos" schedule add "$task" "Check ok" --command --in 1 -- /bin/sh -c 'echo "it'"'"'s done" | tee "$HOME/work/scheduled"' >/dev/null
"$kairos" schedule add "$task" "Check exit 3" --command --in 1 -- /bin/sh -c 'echo stopping; exit 3' >/dev/null
for _ in $(seq 1 90); do
  runs=$("$kairos" schedule list "$task" --json | "$runtime/node/bin/node" -e '
    let text = ""; process.stdin.on("data", (data) => { text += data; }).on("end", () => {
      for (const run of JSON.parse(text).runs.filter((r) => r.ended_at || r.outcome === "failed").sort((a, b) => (a.title < b.title ? -1 : 1))) console.log([run.title, run.outcome, run.exit_code, run.output_tail].join("|"));
    });')
  [ "$(echo "$runs" | grep -c '^Check')" -ge 2 ] && break
  sleep 2
done
echo "$runs"
if [ "$runs" = "Check exit 3|failed|3|stopping
Check ok|completed|0|it's done" ] && [ "$(cat ~/work/scheduled)" = "it's done" ]; then echo "ok: both scheduled commands ran"; else echo "NOT OK: scheduled commands"; "$kairos" schedule list "$task" --json | tail -c 1500; bad=1; fi
echo "--- the command docs/install.md gives for starting the services again"
"$(dirname "$(readlink ~/.local/bin/kairos)")/kairos-services" ensure
[ "$bad" -eq 0 ]
