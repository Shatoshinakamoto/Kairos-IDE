# NEXUS (`nexus-router` / `nexus-runtime`) Native Integration Plan and Evidence

Created: 2027-01-01
Updated: 2027-01-01
Target: `nexus-runtime` / `nexus-router` OpenAI-compatible local & P2P provider (`0.1.x`)

## 1. Request and Success Criteria

Integrate NEXUS (`nexus-runtime` / `nexus-router`) as an OpenAI-compatible local/P2P provider in `@kairos/providers` and `@kairos/kairosd`:
- Closed version range (`>=0.1.0 <0.2.0`); unreviewed or unreadable versions are refused with `E_LAUNCH_UNSUPPORTED` (never silently defaulting to `0.1.0`).
- Loopback/auth check: local endpoints must bind loopback (`127.0.0.1`, `localhost`, `[::1]`) unless an explicit valid `secret_ref` (`env:<NAME>`, `vault:<KEY>`, or `keychain:<KEY>`) is configured; non-loopback endpoints require `https://` unless `allow_insecure_http: true` is explicitly set, embedded URL credentials are rejected, and secrets never enter `argv`, logs, traces, stored launch metadata, or receipts.
- Dash-prefixed prompt safety: prompts starting with `-` or `--` are never passed as bare CLI flags (`--` separator).
- Conversation resume (`buildNexusResumeLaunch`): resumes by validated `provider_session_id` without replaying initial `prompt` or `start_args`.
- Whole-arrival long-context payload (`buildNexusLongContextPayload`): delivers `> 64 KiB` instructions intact via owner-only `nexus-instructions.md` (`0600`) with SHA-256 digest and zero truncation (verified with a 120 KiB payload in `@kairos/providers` and a 70 KiB+ payload through `nexusBinding`).
- Cross-platform Coordinator `PATH` lookup (`resolveNexusBinaryPath`): prefers `nexus-runtime` then `nexus-router`, requires `.exe` on Windows (rejects `.cmd`/`.bat`/`.ps1` shims), skips relative `PATH` directories, never uses a shell.
- Strict permission-mode mapping (`mapNexusPermissionMode`): accepts only `ask`, `plan`, and `auto`; refuses `acceptEdits`, `dontAsk`, `bypass`, and unreviewed/forbidden flags; preserves `NTI-69` raw-action-first approval preview (full untruncated argv first, ANSI/control/bidi stripped, model-written summary last and labelled untrusted).
- Non-interrupting `WaitBoard` status mapping (`mapNexusWaitBoardStatus`): maps `working`, `waiting_timer`, `waiting_approval`, and `idle` with `interrupts_foreground: false`, enforcing `1..=900 s` cap and `<= 16` concurrent active timers (`CCR-1`, `CCR-5`, `WAIT-01..05`).
- Pure adapter/descriptor module in `packages/providers/src/nexus.ts` (exported via `packages/providers/src/index.ts`), daemon launch binding & `ProviderAdapter` wrapper in `services/kairosd/src/launch/nexus.ts`, and provider registry wiring in `services/kairosd/src/launch/runtime.ts` and `services/kairosd/src/launch/resolve-binary.ts`.

## 2. Step-by-step Checklist

### 1. Prepare & Upstream Sync Baseline
- [x] Create `docs/evidence/nexus-native-integration-plan.md` and record request and success criteria.
- [x] Record installed binary version: `nexus-runtime 0.1.0 (0878ed5d4fcc)` on Windows (`%LOCALAPPDATA%\NEXUS Desktop\bin\nexus-runtime.exe`).
- [x] Local/P2P OpenAI-compatible API (`/v1/chat/completions`, `/v1/models`) + `/v1/nexus/waits` verified against live `nexus-runtime 0.1.0`.
- [x] `projects/kairos-ide` synced to `haelyra/Kairos-IDE` `v0.1.0` (including `packages/providers/manifest/kimi-macos-2.12.json` and 18 shipped macOS manifest entries) alongside `packages/providers/src/nexus.ts`.

### 2. `@kairos/providers` Pure Adapter (`packages/providers/src/nexus.ts`)
- [x] Closed version range `>=0.1.0 <0.2.0` (`isReviewedNexusVersion`).
- [x] Loopback/auth validation (`isLoopbackEndpoint`, `isValidNexusSecretRef`, `validateNexusEndpoint` enforcing HTTPS-by-default on remote non-loopback endpoints unless `allow_insecure_http: true` and rejecting embedded URL credentials and malformed/raw refs without echoing them).
- [x] Dash-prefixed prompt safety (`--` separator before prompt words).
- [x] Strict flag allowlist & permission-mode mapping (`mapNexusPermissionMode`, refusing `bypass`, `acceptEdits`, `dontAsk`, forbidden flags, and unreviewed flags).
- [x] `NTI-69` raw-action-first approval preview (`sanitizeApprovalText`, `formatNexusApprovalPreview`: full untruncated argv first, ANSI/control/bidi stripped, model-written summary last and labelled untrusted).
- [x] Conversation resume without prompt/start_args replay (`buildNexusResumeLaunch`, `context_in_conversation: true` when no fresh context attached).
- [x] Whole-arrival long-context payload builder (`buildNexusLongContextPayload`: `> 64 KiB` instructions delivered intact via owner-only `nexus-instructions.md`, zero truncation, SHA-256 + byte length metadata).
- [x] Cross-platform Coordinator `PATH` binary lookup (`resolveNexusBinaryPath`: Windows `.exe` only / POSIX, rejects shell shims and relative `PATH` entries, never shell).
- [x] Non-interrupting `WaitBoard` status mapping (`mapNexusWaitBoardStatus`: `working`, `waiting_timer`, `waiting_approval`, `idle`, `<= 900 s` cap, `<= 16` active timers).
- [x] Re-exported from `packages/providers/src/index.ts` and documented in `docs/usage-cli.md`.

### 3. Daemon Launch Binding & Provider Registry (`services/kairosd`)
- [x] Add `services/kairosd/src/launch/nexus.ts`: `parseNexusVersion`, `nexusAdapter` (`ProviderAdapter`), and `nexusBinding` (`ProviderBinding`) importing `buildNexusLaunchSpec`, `buildNexusResumeLaunch`, and `resolveNexusBinaryPath` from `@kairos/providers`.
- [x] Fail closed on unreadable/missing/unreviewed probe versions (never falling back to a default `0.1.0` version); keep `unknownEntry("nexus", version, os)` (process-only status, Rule 1 / Rule 2) until a manifest entry is live-verified.
- [x] Attach `reportEnvironment(req)` (`KAIROS_REPORT_TOKEN`, `KAIROS_SESSION_ID`, `KAIROS_RUNTIME_EPOCH`) without materializing `NEXUS_API_KEY` (`secret_ref` placeholder preserved).
- [x] Wire `nexus: nexusBinding({ env })` into `services/kairosd/src/launch/runtime.ts`.
- [x] Add `nexus` install hint and `PROGRAM` mapping (`nexus-runtime`) to `services/kairosd/src/launch/resolve-binary.ts`.
- [x] Add unit tests in `services/kairosd/test/launch-nexus-binding.test.mjs` mirroring `launch-kimi-binding.test.mjs`.
- [x] Add fail-closed spawn-time `secret_ref` broker resolution (`resolveNexusSecretRef` in `services/kairosd/src/launch/nexus.ts`, `SecretBroker`/`resolveSecret`/`secretBroker` wiring in `services/kairosd/src/launch/pipeline.ts` and `services/kairosd/src/launch/runtime.ts`): supports explicit `env:<NAME>` lookup and injected `SecretBroker` (`vault:<KEY>`, `keychain:<KEY>`, or `env:<NAME>` override), enforces HTTPS-by-default for non-loopback endpoints BEFORE invoking any broker or reading env vars, rejects empty/CR/LF/NUL values and malformed refs without echoing them, preserves `stored.env_names` only, and redacts resolved secrets/tokens from spawn error receipts.
- [x] Add cross-platform pipeline tests in `services/kairosd/test/launch-nexus-secret-broker.test.mjs` and extend `services/kairosd/test/launch-nexus-binding.test.mjs` for `secret_ref` resolution and HTTPS enforcement.
- [x] Verify `packages/providers/test/manifest.test.mjs` stays green with 0 regressions.

### 4. Remaining Live / Owner-Account / UI Items
- [ ] Ship verified `packages/providers/manifest/nexus-*.json` entry after live hook/transcript/PTY verification (and update `manifest.test.mjs` expected list and `launch/nexus.ts` / `runtime.ts` selection in the same change). No placeholder manifest was added because all 18 shipped entries in `packages/providers/manifest/` are reviewed `os: "macos"` entries gated by `manifest.test.mjs`'s exact allowlist, `runtime.ts` adoption queries `os: "macos"`, `nexusAdapter.probe` intentionally returns `unknownEntry` (process-only status, Rule 1 / Rule 2), and no repo fixture covers live `nexus-runtime`/`nexus-router` hooks, transcripts, or PTY wire behavior.
- [x] Implement/verify fail-closed `secret_ref` environment (`env:<NAME>`) and injected `SecretBroker` resolution in `services/kairosd/src/launch/nexus.ts`, `services/kairosd/src/launch/pipeline.ts`, and `services/kairosd/src/launch/runtime.ts` (loopback HTTP allowed; remote non-loopback requires HTTPS unless `allow_insecure_http: true`; zero secret leaks to `argv`, stored metadata, traces, or receipts).
- [x] Wire an async per-project `VaultService` / OS-keychain secret broker into `services/kairosd/src/daemon.ts` so `vault:<KEY>` / `keychain:<KEY>` resolve automatically in daemon launches without an injected `SecretBroker` (`VaultService.readForLaunch` internal method — not exposed on KSP, strict `desktop`/`cli` role + `project_id`/`task_id` ownership check, `exec`/`exec_denied` audit log; `services/kairosd/src/launch/secret-broker.ts` `createLaunchSecretBroker` + `createOsKeychainReader` using macOS `/usr/bin/security` under `io.github.haelyra.kairos.secret` and returning `null` / failing closed on Windows/Linux where no built-in OS keychain adapter is wired yet; `LaunchPipeline` awaits async `SecretBroker`). Live macOS `/usr/bin/security` Keychain lookup remains host-only verification.
- [ ] Run live owner-account daemon `session create` / `session resume` E2E against installed `nexus-runtime.exe` PTY (and live POSIX shim probe on macOS/Linux).
- [ ] Run phone-width (`apps/remote-web`) and desktop UI live QA for NEXUS provider selection, `NTI-69` approval preview rendering, and `WaitBoard` non-interrupting status badges.
- [x] `KAI-NXH-01`: Replace hardcoded `/usr/bin/which git` in `packages/git/test/helpers.mjs` with cross-platform PATH lookup so `launch-pipeline.test.mjs` passes reliably on Win32 and POSIX hosts (plus explicit `lstat` symlink refusal in `services/kairosd/src/vault/store.ts` for Win32 CWE-59).

## 3. Verification Matrix

| Check | Command | Expected | Status |
|---|---|---|---|
| Providers TypeScript build | `pnpm exec tsc -b packages/providers services/kairosd` | Exit 0 | Pass (`TSC_EXIT=0`) |
| Daemon TypeScript build | `pnpm exec tsc -b packages/providers services/kairosd` | Exit 0 | Pass (`TSC_EXIT=0`) |
| Provider unit tests | `node --test packages/providers/test/nexus.test.mjs` | 10/10 pass | Pass (`10/10`, `0` fail) |
| Daemon launch binding unit tests | `node --test services/kairosd/test/launch-nexus-binding.test.mjs` | Pass on Windows (POSIX shim test skipped) | Pass (`6/6` pass, `1` skip, `0` fail) |
| Daemon secret_ref pipeline tests | `node --test services/kairosd/test/launch-nexus-secret-broker.test.mjs` | 4/4 pass | Pass (`4/4`, `0` fail) |
| Manifest regression suite | `node --test packages/providers/test/manifest.test.mjs` | 4/4 pass, 0 regressions | Pass (`4/4`, `0` fail) |
| Combined requested suite | `node --test packages/providers/test/nexus.test.mjs packages/providers/test/manifest.test.mjs services/kairosd/test/launch-nexus-binding.test.mjs services/kairosd/test/launch-nexus-secret-broker.test.mjs` | Pass on Windows (1 POSIX skip) | Pass (`24/24` pass, `1` skip, `0` fail, `636.56 ms`) |
| Vault regression suite (informational) | `node --test services/kairosd/test/vault.test.mjs` | All cross-platform checks pass | Partial on Windows (`16` pass, `7` pre-existing POSIX-on-Windows failures: `0600` mode bits, `O_NOFOLLOW` symlink, `/bin/sh` exec) |
| Resolve-binary sanity check | `node --test services/kairosd/test/resolve-binary.test.mjs` | Hint + Windows tests pass | Prior run: Partial on Windows (`2` pass, `3` pre-existing POSIX extensionless-binary tests fail on Windows) |

### Unit-test Coverage Highlights
- `packages/providers/test/nexus.test.mjs` (10/10): closed version range, loopback + HTTPS-by-default remote transport + URL credential rejection + `isValidNexusSecretRef` + `allow_insecure_http`, dash-prefixed prompt `--`, forbidden/unreviewed flags, strict permission modes, `NTI-69` approval ordering, resume without prompt/`start_args` replay, 120 KiB whole-arrival payload, cross-platform `PATH` lookup, and `WaitBoard` status + `<= 900 s` / `<= 16` caps.
- `services/kairosd/test/launch-nexus-binding.test.mjs` (6/6 pass, 1 POSIX skip): `parseNexusVersion`, `prepare` + `unknownEntry` process-only + `launchSpec` report env + 70 KiB file payload + `NTI-69` preview + dash prompt, fail-closed unreviewed/failed/timed-out/missing versions, `resumeSpec` without replay + `secret_ref` + `normalizeHook` rejected, missing/non-string binary + `providerProgram`/`installHint`, POSIX `--version` shim probe (skipped on Windows), and `resolveNexusSecretRef` (`env:<NAME>` incl. Windows case-insensitivity, loopback HTTP allowed, `allowEnvSecrets: false`, empty/CR/LF/NUL rejection, `vault:`/`keychain:` broker lookup & fail-closed, malformed/raw ref rejection without echo, remote HTTP refused before broker call, `allow_insecure_http: true` opt-in, non-literal `NEXUS_ENDPOINT`, and `resolveLaunch` zero-leak check).
- `services/kairosd/test/launch-nexus-secret-broker.test.mjs` (4/4 pass): cross-platform `LaunchPipeline.create` tests (in-memory `LaunchStorage`, folder workspace, no `/usr/bin/which` dependency) covering fail-closed missing broker, pipeline-level `secretBroker` flowing through `nexusBinding` guards, `env:<NAME>` resolution stripping source var from child env (including alongside the async daemon broker returning `Promise<null>`), HTTPS-by-default refusal before broker invocation, explicit `allow_insecure_http: true` opt-in, zero secrets in `argv`/stored metadata/traces/emitted events/receipts, `[REDACTED]` scrubbing on spawn errors (sync and async), real `createVaultService` + `createLaunchSecretBroker` async `vault:<KEY>` lookup strictly scoped to the launching task's `project_id` with `exec` audit logging (never `reveal`), cross-project refusal with zero side effects on the other project's vault, `desktop`/`cli` allowlist refusing `remote`/`peer`/`hook` launches for both `vault:` and `keychain:`, locked passphrase-protected vault refusal (`vault_locked`), missing `vault:`/`keychain:` fail-closed errors, and `createOsKeychainReader` darwin mock-runner & non-darwin short-circuit checks.
