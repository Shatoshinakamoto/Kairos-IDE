#!/bin/bash
# Build dependencies from apt, and Node, pnpm and Rust at the repository's pins.
# Idempotent: a matching tool is kept, so later nights only top up.
source ~/kvm-harness/guest/common.sh
NODE_SHA256=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31  # node-v24.24.0-linux-arm64.tar.xz, nodejs.org SHASUMS256.txt
PNPM_VERSION=$(sed -n 's/.*"packageManager": "pnpm@\([^"]*\)".*/\1/p' "$REPO/package.json")
RUST_CHANNEL=$(sed -n 's/^channel = "\(.*\)"$/\1/p' "$REPO/rust-toolchain.toml")
# zsh and vim: the suites assume them (M2 SP-10, the latency benchmark shell, M8-C13); Kairos itself needs neither.
PACKAGES="build-essential pkg-config git curl ca-certificates xz-utils python3 libssl-dev procps psmisc util-linux expect lsof file jq zsh vim"
check apt-install sudo bash -c "export DEBIAN_FRONTEND=noninteractive; apt-get update -q && apt-get install -y -q --no-install-recommends $PACKAGES && apt-get clean" || finish
install_node() {
  set -e
  local tarball="/tmp/node-v$NODE_VERSION-linux-arm64.tar.xz"
  curl -fsSL -o "$tarball" "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-arm64.tar.xz"
  echo "$NODE_SHA256  $tarball" | sha256sum -c -
  mkdir -p "$HOME/.local/opt"
  rm -rf "$NODE_DIR"
  tar -C "$HOME/.local/opt" -xJf "$tarball"
  rm -f "$tarball"
}
if [ "$(node --version 2>/dev/null)" != "v$NODE_VERSION" ]; then check node install_node || finish; fi
install_pnpm() { set -e; npm install --global --prefix "$HOME/.local" "pnpm@$PNPM_VERSION"; }
if [ "$(pnpm --version 2>/dev/null)" != "$PNPM_VERSION" ]; then check pnpm install_pnpm || finish; fi
install_rust() {
  set -e
  if ! command -v rustup >/dev/null; then
    curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain none --no-modify-path
  fi
  # rust-toolchain.toml selects the channel; this installs it.
  (cd "$REPO" && rustup toolchain install "$RUST_CHANNEL" --profile minimal && rustc --version)
}
check rust install_rust || finish
check versions bash -c "node --version && pnpm --version && (cd '$REPO' && rustc --version && cargo --version)"
du -sh "$HOME/.local" "$HOME/.rustup" "$HOME/.cargo" > "$OUT/sizes.txt" 2>&1
df -h / >> "$OUT/sizes.txt"
finish
