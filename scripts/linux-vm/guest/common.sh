#!/bin/bash
# KAI-120 guest helpers, sourced by every step script. Runs inside the Lima VM.
set -uo pipefail
: "${KVM_RUN:?}" "${KVM_SHA:?}" "${KVM_STEP:?}"
export OUT="$HOME/kvm-out/$KVM_RUN/$KVM_STEP"
mkdir -p "$OUT"
export REPO="$HOME/kairos"
export NODE_VERSION=24.24.0
export NODE_DIR="$HOME/.local/opt/node-v$NODE_VERSION-linux-arm64"
export CARGO_TARGET_DIR="$HOME/.cache/kairos/cargo-target"
export PATH="$HOME/.local/bin:$NODE_DIR/bin:$HOME/.cargo/bin:$PATH"
export KAIROS_PTY_BIN="$HOME/.cache/kairos/kairos-pty-$KVM_SHA"
# true, not 1: the Tauri CLI reads CI as its --ci flag, which takes only true or false.
export CI=true
# Findings the step wants filed, one markdown bullet each.
FINDINGS="$OUT/findings.md"
: > "$FINDINGS"
FAILED=0
finding() { echo "- $*" >> "$FINDINGS"; echo "FINDING: $*"; }
# check <name> <command...>: runs it, logs to $OUT/<name>.log, records pass/fail.
check() {
  local name="$1"; shift
  local started=$SECONDS
  echo "=== $name: $*"
  ( "$@" ) > "$OUT/$name.log" 2>&1
  local rc=$?
  tail -n 40 "$OUT/$name.log"
  echo "=== $name: exit $rc after $((SECONDS - started)) s"
  echo "$name $rc $((SECONDS - started))" >> "$OUT/checks.txt"
  if [ $rc -ne 0 ]; then
    FAILED=1
    finding "\`$name\` exited $rc ($((SECONDS - started)) s). Log: \`$KVM_STEP/$name.log\`."
  fi
  return $rc
}
# gap <name> <command...>: like check, but a failure is filed as a finding
# without failing the step (a known product gap the harness works around).
gap() {
  local name="$1"; shift
  echo "=== $name (gap check): $*"
  ( "$@" ) > "$OUT/$name.log" 2>&1
  local rc=$?
  tail -n 20 "$OUT/$name.log"
  echo "$name $rc gap" >> "$OUT/checks.txt"
  [ $rc -ne 0 ] && finding "Gap: \`$name\` exited $rc; the harness worked around it. Log: \`$KVM_STEP/$name.log\`."
  return 0
}
finish() { echo "step $KVM_STEP: $([ $FAILED -eq 0 ] && echo pass || echo fail)"; exit $FAILED; }
facts() { { echo "date: $(date -Is)"; uname -a; grep PRETTY_NAME /etc/os-release; df -h / | tail -1; free -m | sed -n 2p; } > "$OUT/facts.txt" 2>&1; }
facts
