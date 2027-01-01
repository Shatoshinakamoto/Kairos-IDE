# NEXUS (`nexus-router` / `nexus-runtime`) Native Integration Plan and Evidence

Created: 2027-01-01
Target: `nexus-runtime` / `nexus-router` OpenAI-compatible local & P2P provider (`0.1.x`)

## 1. Request and Success Criteria

Integrate NEXUS (`nexus-runtime` / `nexus-router`) as an OpenAI-compatible local/P2P provider in `@kairos/providers`:
- Closed version range (`>=0.1.0 <0.2.0`); unreviewed versions are refused with `E_LAUNCH_UNSUPPORTED`.
- Loopback/auth check: local endpoints must bind loopback (`127.0.0.1`, `localhost`, `[::1]`) unless an explicit `secret_ref` bearer token is configured.
- Dash-prefixed prompt safety: prompts starting with `-` or `--` are never passed as bare CLI flags.
- Pure adapter/descriptor module in `packages/providers/src/nexus.ts` with `node --test` unit tests in `packages/providers/test/nexus.test.mjs`.

## 2. Step-by-step Checklist

### 1. Prepare
- [x] Create `docs/evidence/nexus-native-integration-plan.md` and record request and success criteria.
- [x] Record installed binary version: `nexus-runtime 0.1.0 (0878ed5d4fcc)` on Windows (`%LOCALAPPDATA%\NEXUS Desktop\bin\nexus-runtime.exe`).
- [x] Local/P2P OpenAI-compatible API (`/v1/chat/completions`, `/v1/models`) + `/v1/nexus/waits` verified against live `nexus-runtime 0.1.0`.

### 2. Launch Adapter
- [x] Add `packages/providers/src/nexus.ts` with closed version range `>=0.1.0 <0.2.0`.
- [x] Loopback/auth validation (`isLoopbackEndpoint`, `validateNexusEndpoint`).
- [x] Dash-prefixed prompt safety (`--` separator / structured payload).
- [x] `node --test packages/providers/test/nexus.test.mjs` unit tests passing.
