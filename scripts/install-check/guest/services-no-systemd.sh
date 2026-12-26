# A container with no init system: the installer must say the services are not running, and how to start them.
set -eu
fail() { echo "NOT OK: $*"; tail -n 30 "$KAIROS_DATA"/logs/* 2>/dev/null; exit 1; }
cd ~/kairos
code=0; bash scripts/install.sh --only services --yes > ~/no-systemd.log 2>&1 || code=$?
cat ~/no-systemd.log
[ "$code" -eq 3 ] || fail "install.sh must exit 3, not $code"
grep -q '"status": "installed-not-started"' ~/no-systemd.log || fail "no installed-not-started status"
grep -q 'services are NOT running' ~/no-systemd.log || fail "it does not say the services are not running"
cd ~
kairos="$HOME/.local/bin/kairos"
services="$(dirname "$(readlink "$kairos")")/kairos-services"
if "$kairos" session list --json >/dev/null 2>&1; then fail "something answered before the services were started"; fi
"$services" ensure || fail "ensure"
for _ in $(seq 1 60); do "$kairos" session list --json >/dev/null 2>&1 && break; sleep 0.5; done
"$kairos" session list --json || fail "the CLI does not answer after ensure"
echo "ok: installed without systemd, then started by kairos-services ensure"
"$services" remove --drain || fail "remove --drain"
if pgrep -f 'kairosd/.*main\.js' >/dev/null; then fail "kairosd still runs"; fi
echo "ok: removed"
