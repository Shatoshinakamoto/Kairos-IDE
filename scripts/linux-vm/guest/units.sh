#!/bin/bash
# Harness stand-in for the missing Linux installer (P.5): stage the runtime with
# the product's own stageRuntime, run kairosd and kairos-pty as systemd user
# units with the same program arguments as the macOS LaunchAgents, link the CLI.
source ~/kvm-harness/guest/common.sh
cd "$REPO" || exit 1
check units node ~/kvm-harness/guest/units.mjs || finish
check unit-state bash -c 'sleep 3; systemctl --user --no-pager status kairos-pty.service kairosd.service; for u in kairos-pty kairosd; do systemctl --user is-active "$u.service" || exit 1; done'
check cli-help kairos --help
gap cli-default-endpoint kairos session list --json
cp ~/.config/systemd/user/kairos-*.service "$OUT/" 2>/dev/null
cp ~/.local/share/kairos-fork/logs/*.log "$OUT/" 2>/dev/null
finish
