# Kairos macOS packaging and signing runbook

**Scope.** macOS 15+ arm64 `.app`, DMG, and updater archive (`.app.tar.gz` plus `.sig`), built with the Tauri bundler (Phase 0, outline 0.7). Windows and Linux packaging is `Phase P: P.1` and `P.4`.

**Status (2026-11-24, KAI-081).** Tauri 2 replaced Electron as the shell (the maintainer, 2026-11-23, KAI-073). Ad hoc builds run end to end on the development Mac, and the Tauri updater installs an ad hoc update there. Developer ID signing, notarization, and the production update feed stay at Phase 5, outline 5.4 (master plan commit `f31b2ab`). Until then an ad hoc build runs only on the development Mac and never goes to an external install (M13-C14). The drill results are in the [Results](#results-2026-11-24-kai-081) section.

**Secrets rule.** Signing material and the update-signing private key live only in the login Keychain. No certificate, password, API key, profile secret, or update key enters the repo, a log, an evidence file, shell history, or an environment file. Notarization reads a Keychain profile by name. The drill key enters a build only as the `tauri build` child's environment.

## Components

| Piece | Path | Role |
|---|---|---|
| Release build | `apps/desktop/scripts/package-mac.mjs` (`pnpm --filter @kairos/desktop run package:mac`) | `pnpm run build`, the real-runtime payload, then `tauri build --bundles app,dmg`; checks the bundled payload against `manifest.json`; writes `build-record.json` |
| Payload assembler | `apps/desktop/scripts/assemble-daemon-payload.mjs --payload real` | The real CLI and service runtime (`scripts/cli-runtime.mjs` `stageRuntime`), hoisted into one `node_modules/` with no symlink, plus `kairos-services`; signs Mach-O inside out; writes `manifest.json` with `source_commit` |
| Unit installer | `scripts/kairos-services.mjs` (ships as `<rt>/bin/kairos-services.js`) | `ensure`, `activate`, `status`, `remove [--drain]`, `gc` over the LaunchAgents of `scripts/service-units.mjs`, the same plists `scripts/install-cli.mjs` writes |
| Tauri config | `apps/desktop/src-tauri/tauri.conf.json` | Product, identifier, window, CSP, `bundle` (ad hoc identity, macOS 15.0) |
| Build overlay | `package-mac.mjs` `buildConfig` | `bundle.resources` (`../build/daemon/` to `daemon/`), version, `bundle.macOS` when `KAIROS_MAC_IDENTITY` is a real identity, and with `--drill` the updater settings |
| Drill key | `conformance/packaging/drill-key.mjs` | The drill-only update-signing key pair in the login Keychain |
| Node entitlements | `apps/desktop/build-resources/entitlements.node.plist` | `allow-jit` only (M13 §4 rule 3) |
| Checks | `conformance/packaging/*.mjs` | Probe, size, signature, update, and uninstall drills |

**Why `bundle.resources` is not in `tauri.conf.json`.** `tauri-build` copies resources at compile time. A committed resources entry fails every `cargo test` and `tauri dev` run that has not assembled `apps/desktop/build/daemon/` first. `package-mac.mjs` passes it through `tauri build --config`.

### Cargo features

| Feature | Default | What it adds | Who builds it |
|---|---|---|---|
| none | yes | The shipped app | Releases |
| `probe` | off | `probe_report` (KAI-079) and `package_probe.rs`, active only with `KAIROS_PROBE_REPORT` | Packaging probes, cold start |
| `update-drill` | off | `tauri-plugin-updater` =2.14.1 and `update_drill.rs`, active only with `KAIROS_UPDATE_DRILL_REPORT` | The update drill (`package-mac.mjs --drill`) |

A default build has no updater plugin, no updater permission, and no insecure-transport setting: `cargo test` checks the resolved app manifest and the committed config (`src-tauri/src/update_drill.rs` tests).

### Identity switch

`KAIROS_MAC_IDENTITY` is the only switch for a `package-mac.mjs` build. The payload assembler signs the payload with it, and `buildConfig` passes a real identity to Tauri as `bundle.macOS.signingIdentity` with `hardenedRuntime: true`. Leave `tauri.conf.json` at `-`: other `tauri` and `cargo` builds use it, and so does the app when the variable is unset, `-`, or `none`.

The hardened runtime column is about the payload. The overlay sets no `hardenedRuntime` for an ad hoc app, so the app executable keeps Tauri's default (on); it loads no addon, so library validation does not affect it.

| Value | Meaning | Hardened runtime (payload) |
|---|---|---|
| `-` (default) | Ad hoc. Runs on this Mac only; Gatekeeper rejects it on any other. | **Off.** Library validation rejects ad hoc addons (`different Team IDs`, agent log 2026-11-10). |
| `Developer ID Application: <Name> (<TEAMID>)` or its SHA-1 | Release signing (5.4), payload and app. | On, with `--timestamp` |
| `none` | Payload binaries keep their shipped signatures; the app is still signed ad hoc | Unchanged |

### Entitlements and why

| Binary | Entitlement | Reason |
|---|---|---|
| `Resources/daemon/node/bin/node` | `com.apple.security.cs.allow-jit` | V8 maps JIT pages. The official binary carries five more (`allow-unsigned-executable-memory`, `disable-executable-page-protection`, `allow-dyld-environment-variables`, `disable-library-validation`, `get-task-allow`). They are dropped on purpose; add one only with a failing test, recorded here. |
| `Contents/MacOS/Kairos` (Tauri) | None | WKWebView runs JavaScript in Apple's web content processes (M13 §4 rule 5). `probe-launch.mjs` checks `appHasNoEntitlements`. |
| `Resources/daemon/kairos-pty/kairos-pty` | None | A plain executable |
| `better-sqlite3` addon | None | A library |

**First check after enrollment.** With a real identity, confirm the daemon Node still loads the SQLite addon with hardened runtime and `allow-jit` only. Library validation should accept code from the same Team ID (M13 §4 rule 4). If it fails, record the exact `dlopen` error before changing any entitlement.

## One-time setup (per signing Mac)

1. **Enroll** in the Apple Developer Program at Phase 5 entry. Not cleared until the maintainer says so.
2. **Create a Developer ID Application certificate** in Xcode or the developer portal. The private key stays in the login Keychain.
3. **Record the identity here**, never the key:

   | Identity | Team ID | SHA-1 | Expires |
   |---|---|---|---|
   | _pending enrollment_ | | | |

4. **Store notarization credentials in the Keychain**: `xcrun notarytool store-credentials kairos-notary --key <AuthKey.p8> --key-id <KEY_ID> --issuer <ISSUER_UUID>`, then delete the `.p8`.
5. **Update-signing key (release).** Custody and backup are an open M13 §13 question; the production key is chosen at 5.4. A lost private key strands installed builds on their current version.
6. **Drill key (development Mac only).** `node conformance/packaging/drill-key.mjs ensure` creates it once in the login Keychain (items `io.github.haelyra.kairos.update-drill.private` and `.public`). `status` and `pubkey` read it; nothing prints the private key. Release builds never trust it.

## Per-release steps

Every heavy step runs through `pnpm run heavy`, one at a time, with its expected end logged first. Set `CARGO_TARGET_DIR=$HOME/Library/Caches/kairos/cargo-target-tauri` so worktrees share one Rust build. In a worktree, first run `find apps/desktop/src-tauri -path '*/target' -prune -o -path '*/gen' -prune -o -type f -exec touch {} +` (the shared target dir otherwise reuses another worktree's build).

1. **Start from a clean checkout** at the release commit: `git status --porcelain` prints nothing, then `pnpm install --frozen-lockfile`. A dirty tree is recorded as `source_dirty` in `manifest.json`.
2. **Build:**

   ```sh
   CARGO_TARGET_DIR=$HOME/Library/Caches/kairos/cargo-target-tauri \
   pnpm run heavy --label "release mac <version>" -- \
     node apps/desktop/scripts/package-mac.mjs [--features probe]
   ```

   The version comes from the Git tags (`scripts/version.mjs`), so tag the release commit `v<version>` first. `--version` works only with `--drill`; any other build ignores it and prints a note. For a signed release, also set `KAIROS_MAC_IDENTITY="Developer ID Application: <Name> (<TEAMID>)"` on this command: it configures both the payload assembler and Tauri's `signingIdentity` ([Identity switch](#identity-switch)).

   The assembler builds the Rust host with `cargo build --release --locked -p kairos-pty` unless `--host <file>` names one built from the same Rust sources. `tauri build` runs `beforeBuildCommand` (the renderer), compiles the Rust core in release, and signs the app with `signingIdentity`. `CI=true` makes the DMG script skip its Finder AppleScript. `--drill` adds `createUpdaterArtifacts`, so Tauri writes `Kairos.app.tar.gz` and its minisign `.sig` with the Keychain drill key.
3. **Payload check (inventory risk 7).** `package-mac.mjs` compares every file in `Kairos.app/Contents/Resources/daemon/` with `manifest.json` (bytes, SHA-256, mode, and no extra file) and fails the build on any difference. The result is `bundledPayload` in `build-record.json`.
4. **Notarize and staple** (5.4): `xcrun notarytool submit <dmg> --keychain-profile kairos-notary --wait`, then `xcrun stapler staple` on the app and the DMG.
5. **Verify (M13-C2):** `node conformance/packaging/verify-signatures.mjs --app <out>/Kairos.app --expect developer-id`, `spctl -a -vv`, `xcrun stapler validate` on both.
6. **Size (M13-C11):** `node conformance/packaging/size-breakdown.mjs --app <out>/Kairos.app --dmg <out>/Kairos_<version>_aarch64.dmg --updater <out>/Kairos.app.tar.gz --out <evidence>`.
7. **Webview baseline (M13-C10)** on a `--features probe` build: `node conformance/packaging/probe-launch.mjs --app <out>/Kairos.app --out <evidence>` with `KAIROS_SUPPORT` and `KAIROS_SERVICE_LABEL_PREFIX` set to scratch values on a development Mac.
8. **Secret canary (M13-C13).** Grep the build log and every evidence file for the API key ID, the issuer, the Apple ID, `untrusted comment`, and `BEGIN PRIVATE KEY`. Any hit fails the release.
9. **Publish** (5.4): `latest.json` naming `darwin-aarch64` with the `.app.tar.gz` URL and the `.sig` contents, plus the archive, to the feed chosen under F1 to F4. The DMG is first install only.

## Drills (development Mac)

The drills never touch the user's install. They use a scratch app folder, `KAIROS_SUPPORT` on a scratch support folder, and a throwaway launchd label prefix (`KAIROS_SERVICE_LABEL_PREFIX`). `kairos-services` refuses the default labels for any support folder other than `~/Library/Application Support/Kairos`.

```sh
export CARGO_TARGET_DIR=$HOME/Library/Caches/kairos/cargo-target-tauri
pnpm run heavy --label "drill v1" -- node apps/desktop/scripts/package-mac.mjs --version 0.3.1 --features probe --drill --out <dir>/v1
pnpm run heavy --label "drill v2" -- node apps/desktop/scripts/package-mac.mjs --version 0.3.2 --features probe --drill --out <dir>/v2
pnpm run heavy --label "drill update-uninstall" -- node conformance/packaging/drill-update-uninstall.mjs --v1 <dir>/v1 --v2 <dir>/v2 --out <evidence>
```

The drill reads the user's real units before and after (step 9) and removes its scratch folder, its two units, and any process it started.

## Known limits

- **Dragging Kairos.app to Trash leaves both LaunchAgents registered.** The supported uninstall is `<support>/runtime/<version>/bin/kairos-services remove` (add `--drain` to end live sessions). M13 §14.
- **Updater on ad hoc builds (verified 2026-11-24).** Unlike Squirrel.Mac, `tauri-plugin-updater` on macOS checks the minisign signature, not the code requirement, then swaps the bundle; it installed v2 over an ad hoc v1. A Developer ID build repeats the drill at 5.4.
- **Staging is lazy in the product.** `daemon_ensure_started` stages the bundled payload only when kairosd does not answer (KAI-079). M13 rule U2 says the app stages at start. The probe stages at start explicitly, so drill step 6 shows U2's outcome, and its report says so.
- **Runtime version.** `manifest.json` `version` is `<app version>+<12-hex commit>`. Two builds of one version from one commit share a runtime folder, so a rebuild from a dirty tree is not re-staged.

## Results (2026-11-24, KAI-081)

Mac16,8, macOS developer account with a scratch app folder, scratch support folder, and throwaway unit labels (not a clean account; M13-C1 is 5.4). Builds v1 0.3.1 and v2 0.3.2 from clean commit `5e07d16` (on main `533816a`), features `probe,update-drill`, ad hoc. Evidence: the KAI-081 task folder, `evidence/packaging-2026-11-24/`. Drill run 5 on `5e07d16` is the record; run 4 on `5af7d5c` (before the rebase onto KAI-080's sha2 staging and KAI-077's throttling change) also passed every check; runs 1 to 3 failed on drill bugs, each fixed and logged. `pnpm run ci:quick` passed on `5e07d16` (320.4 s).

| Gate | Result | Evidence |
|---|---|---|
| Payload unchanged by the bundler (inventory risk 7) | Pass: 727 files, bytes, SHA-256, and mode equal `manifest.json`, no extra file | `build-record-v1.json`, `build-record-v2.json`, drill step 1 |
| DMG unattended (inventory risk 15) | Pass: `bundle_dmg.sh` ran under `pnpm run heavy` with `CI=true`, no Finder prompt | `build-v1.log` |
| M13-C5 daemons from the versioned folder | Pass: kairosd (`node`, `kairosd/main.js`), the Rust host, kairos-term, and the SQLite addon run from `runtime/0.3.1+5e07d16785d0`; staged signatures verify; both daemons have ppid 1 | drill step 2 |
| M13-C6 update leaves daemons untouched | Pass, **real updater**: `tauri-plugin-updater` 2.14.1 installed v2 over the ad hoc v1 from the signed `.app.tar.gz` (48,413,371 B, minisign-verified against the drill key); no bundle swap. kairosd, host, agent, and term PIDs and binary hashes unchanged (U1); v2 staged beside v1 (U2, U3); activation restarted only kairosd and deferred the live host (U4, U5); gc kept both (U6) | drill steps 4 to 7 |
| M13-C7 staging faults | Pass: the 11 fault tests in `lifecycle/staging.rs` (KAI-079), in `cargo test` for all four feature sets, and with `probe,update-drill` on `5e07d16` (102 passed) | KAI-081 task log |
| M13-C8 separate lifetimes | Pass: app quit stopped no daemon; a SIGTERM-stopped kairosd was started by `kairos-services` and answered `ready` in 414 ms | drill step 3 |
| M13-C9 uninstall | Pass: `remove` refused with a live agent (exit 3, nothing changed); `remove --drain` ended it and removed both units; user data kept; no process left | drill step 8 |
| M13-C10 webview baseline | Pass, 18 of 18 checks on the probe build: exact M13 CSP with the recorded `style-src 'unsafe-inline'` exception, eval blocked, no Node or `__TAURI__` globals, `freezePrototype` false as recorded, only the 8 Kairos permissions, `plugin:updater\|check`, `plugin:fs\|read_text_file`, and `plugin:shell\|open` denied by the ACL, `daemon_status` from a second webview denied by the ACL, off-origin navigation refused, release build, no app entitlements | drill step 2, `baselineChecks` |
| M13-C11 installer under 300 MiB | Pass: DMG 47,039,785 B; updater archive 48,413,354 B; installed 148,288,181 B, of which the standalone Node binary is 82.3% | `size-breakdown-v1.json` |
| M13-C12 cold start under 3 s | **Pending**: a timing run needs a quiet window the maintainer names | — |
| Secret canary (M13-C13, partial) | Pass: no drill key, key line, or private-key header in any build log or evidence file | KAI-081 task log |
| User's real units | Unchanged: real kairosd PID, both real plist hashes, and the real `runtime/` listing equal before and after | drill step 9 |

**What the probe build adds.** C10 ran on a `probe` build, because the shipped build has no way to report from inside the webview. The default build differs by the `probe` and `update-drill` features only; `cargo test` proves a default build's resolved app manifest has no probe command, no updater, and no insecure-transport setting.

**First start answers "recovering".** On a first start with no host yet, kairosd answered `daemon_state: recovering` (`host_link: absent`) at about 1.3 to 1.5 s, then `ready` within 0.4 s. M13 section 8 step 2 counts that as an answer; the drill also requires `ready`.
