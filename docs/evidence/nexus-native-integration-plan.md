# NEXUS (`nexus-router` / `nexus-runtime`) Native Integration Plan and Evidence

Created: 2027-01-01
Target: `nexus-runtime` / `nexus-router` OpenAI-compatible local & P2P provider (`0.1.x`)

## 1. Request and Success Criteria

Integrate NEXUS (`nexus-runtime` / `nexus-router`) as an OpenAI-compatible local/P2P provider in `@kairos/providers`:
- Closed version range (`>=0.1.0 <0.2.0`); unreviewed versions are refused with `E_LAUNCH_UNSUPPORTED`.
- Loopback/auth check: local endpoints must bind loopback (`127.0.0.1`, `localhost`, `[::1]`) unless an explicit `secret_ref` bearer token is configured.
- Dash-prefixed prompt safety: prompts starting with `-` or `--` are never passed as bare CLI flags (`--` separator).
- Conversation resume (`buildNexusResumeLaunch`): resumes by validated `provider_session_id` without replaying initial `prompt` or `start_args`.
- Whole-arrival long-context payload (`buildNexusLongContextPayload`): delivers `> 64 KiB` instructions intact via owner-only `nexus-instructions.md` (`0600`) with SHA-256 digest and zero truncation (verified with a 120 KiB payload).
- Cross-platform Coordinator `PATH` lookup (`resolveNexusBinaryPath`): prefers `nexus-runtime` then `nexus-router`, requires `.exe` on Windows (rejects `.cmd`/`.bat`/`.ps1` shims), skips relative `PATH` directories, never uses a shell.
- Strict permission-mode mapping (`mapNexusPermissionMode`): accepts only `ask`, `plan`, and `auto`; refuses `acceptEdits`, `dontAsk`, `bypass`, and unreviewed/forbidden flags; preserves `NTI-69` raw-action-first approval preview (full untruncated argv first, ANSI/control/bidi stripped, model-written summary last and labelled untrusted).
- Non-interrupting `WaitBoard` status mapping (`mapNexusWaitBoardStatus`): maps `working`, `waiting_timer`, `waiting_approval`, and `idle` with `interrupts_foreground: false`, enforcing `1..=900 s` cap and `<= 16` concurrent active timers (`CCR-1`, `CCR-5`, `WAIT-01..05`).
- Pure adapter/descriptor module in `packages/providers/src/nexus.ts` with `node --test` unit tests in `packages/providers/test/nexus.test.mjs`.

## 2. Step-by-step Checklist

### 1. Prepare & Upstream Parity Audit
- [x] Create `docs/evidence/nexus-native-integration-plan.md` and record request and success criteria.
- [x] Record installed binary version: `nexus-runtime 0.1.0 (0878ed5d4fcc)` on Windows (`%LOCALAPPDATA%\NEXUS Desktop\bin\nexus-runtime.exe`).
- [x] Local/P2P OpenAI-compatible API (`/v1/chat/completions`, `/v1/models`) + `/v1/nexus/waits` verified against live `nexus-runtime 0.1.0`.
- [x] Read-only parity check of `projects/kairos-ide` against `third_party/upstream/kairos-ide` (`71df6f4dab4` vs `96c58de6bd0` / `1cf4cc657c4`):
  - **96 upstream-only files** not yet synced into `projects/kairos-ide`.
  - **4 project-only files**: `apps/remote-web/scripts/make-icons.mjs`, `docs/evidence/nexus-native-integration-plan.md`, `packages/providers/src/nexus.ts`, `packages/providers/test/nexus.test.mjs`.
  - **256 modified files**: `apps/` (167), `services/` (34), `packages/` (30), `docs/` (15), `scripts/` (4), `conformance/` (2), `README.md`, `CONTRIBUTING.md`, `benchmarks/`, `plan.md`.
  - Notable unsynced upstream files/areas:
    - Provider manifests & context updates: `packages/providers/manifest/kimi-macos-2.11.json`, `kimi-macos-2.12.json`; diffs in `packages/providers/src/{adapter.ts,kimi.ts,kimi-wire.ts}` (`runtime_dir` / `kimi_context_saved`) and `test/{kimi,manifest,permissions}.test.mjs`; `docs/evidence/kai-219-kimi-context.md`.
    - KSP schema & fixtures: `packages/ksp/schema/ksp/v1/` (`owner.approval_list`, `owner.approval_answer`, `file.open_with_apps`, `sync.project.progress`, `schedule.add`).
    - Daemon & storage: `services/kairosd/src/files-api/open-with.ts`, `services/kairosd/src/schedule/{live-session.ts,undelivered-store.ts,undelivered.ts}` (+ tests), `migrations/kairos/0035-schedule-sender.sql`.
    - Domain/Git & Windows packaging: `packages/domain/src/source-code.ts`, `packages/git/src/own-commits.ts` (+ test), `.github/workflows/windows.yml`, `windows/` (`README.md`, `test/{cli,helpers,launch,os-labels}.test.mjs`), `apps/desktop/scripts/{package-windows,third-party-licenses}.mjs`, `apps/desktop/build-resources/licenses/*`, `SECURITY.md`.
    - Desktop UI & Tauri helpers: `apps/desktop/src/renderer/{file-drop/paste.ts,files/open-with-menu.ts,supervise/keyboard.ts,terminal-link.tsx,settings/sections/*,theme/*,walkthrough/logo.png}` and `apps/desktop/src-tauri/src/{project_picker.rs,title_bar.rs}` (+ tests).
    - Doc note: `docs/usage-cli.md` upstream also clarifies `--state` (process state vs agent `waiting_approval`) and `kairos notify` task-key error behavior (not yet synced into `projects/kairos-ide`).

### 2. Launch, Resume, Payload, Lookup, Permission & WaitBoard Adapter
- [x] Closed version range `>=0.1.0 <0.2.0` (`isReviewedNexusVersion`).
- [x] Loopback/auth validation (`isLoopbackEndpoint`, `validateNexusEndpoint`).
- [x] Dash-prefixed prompt safety (`--` separator before prompt words).
- [x] Strict flag allowlist & permission-mode mapping (`mapNexusPermissionMode`, refusing `bypass`, `acceptEdits`, `dontAsk`, forbidden flags, and unreviewed flags).
- [x] `NTI-69` raw-action-first approval preview (`sanitizeApprovalText`, `formatNexusApprovalPreview`: full untruncated argv first, ANSI/control/bidi stripped, model-written summary last and labelled untrusted).
- [x] Conversation resume without prompt/start_args replay (`buildNexusResumeLaunch`, `context_in_conversation: true` when no fresh context attached).
- [x] Whole-arrival long-context payload builder (`buildNexusLongContextPayload`: `> 64 KiB` instructions delivered intact via owner-only `nexus-instructions.md`, zero truncation, SHA-256 + byte length metadata).
- [x] Cross-platform Coordinator `PATH` binary lookup (`resolveNexusBinaryPath`: Windows `.exe` only / POSIX, rejects shell shims and relative `PATH` entries, never shell).
- [x] Non-interrupting `WaitBoard` status mapping (`mapNexusWaitBoardStatus`: `working`, `waiting_timer`, `waiting_approval`, `idle`, `<= 900 s` cap, `<= 16` active timers).
- [x] `docs/usage-cli.md` updated with `nexus` provider entry and adapter contract summary.

## 3. Verification Matrix

| Check | Command | Expected | Status |
|---|---|---|---|
| TypeScript build | `pnpm exec tsc -b packages/providers` | Exit 0 | Pass (`TSC_EXIT=0`, `typescript 7.0.2`) |
| Unit tests | `node --test packages/providers/test/nexus.test.mjs` | 10/10 tests passing | Pass (`10/10`, `0` fail, `178.34 ms`, `node 24.22.2`) |
| Closed version range | `closed version range accepts 0.1.x and refuses unreviewed versions` | Pass | Pass |
| Loopback & auth | `loopback and auth validation` | Pass | Pass |
| Dash-prefixed prompt | `dash-prefixed prompt safety places -- before prompt` | Pass | Pass |
| Forbidden & unreviewed flags | `forbidden and unreviewed flags are refused strictly` | Pass | Pass |
| Strict permission mapping | `strict permission mode mapping refuses unqualified modes` | Pass | Pass |
| NTI-69 approval ordering | `NTI-69 approval preview puts raw action and full argv before labelled model summary` | Pass | Pass |
| Resume without prompt replay | `buildNexusResumeLaunch resumes conversation without replaying initial prompt or start_args` | Pass | Pass |
| 120 KiB whole-arrival payload | `whole-arrival long-context payload delivers 120 KiB instructions intact without truncation` | Pass | Pass |
| Cross-platform PATH lookup | `resolveNexusBinaryPath handles cross-platform Windows .exe and POSIX PATH lookup without shell` | Pass | Pass |
| WaitBoard status & 900 s cap | `mapNexusWaitBoardStatus maps non-interrupting states and enforces <= 900 s cap` | Pass | Pass |
