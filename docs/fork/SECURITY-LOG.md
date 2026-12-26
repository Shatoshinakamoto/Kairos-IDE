# Security log of this fork

Newest first. This page belongs to an unofficial fork that is not affiliated with haelyra. It lists what changed for security in the fork only. An entry here is a record, not a certificate: no formal assessment has been made.

## 2026-12-26 — The list of service files cannot lead out of its folder

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-22, CWE-178, CWE-190, CWE-400. No CVE
- **Severity:** no score. The list comes with the installed app, so an attacker needs write access to the program folder first
- **Affected:** `apps/desktop/src-tauri/src/lifecycle/staging.rs`, on all systems
- **What changed:** before, only a leading `/` and `..` between forward slashes were refused, and `..` was accepted as a version. Now every part of a path is checked against an allow list, which leaves out `\`, `:`, control characters and other alphabets. Device names, trailing dots and spaces, duplicates apart from upper and lower case, sizes that overflow, and lists that are too long are refused too
- **Why it is secure now:** one bad entry refuses the whole list before anything is written (NIST SI-10). The stored list is the text that was checked, not a second reading (CWE-367)
- **Verification:** `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib lifecycle::staging`, 37 passed on Linux

## 2026-12-26 — Copying and cleaning up do not follow links, and two starts do not disturb each other

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-59, CWE-362, CWE-377. No CVE
- **Severity:** no score. Only programs that already run as you could set such links
- **Affected:** `apps/desktop/src-tauri/src/lifecycle/staging.rs`, on all systems
- **What changed:** links and junctions in the payload and in place of the `runtime` folder are refused. A version folder that is a link is replaced by a real copy. A left-over that is a link is removed itself, never what it leads to. A lock file, `staging.lock`, lets one start copy at a time, so left-overs can be told from a copy in progress
- **Why it is secure now:** nothing is read, renamed or deleted outside the payload and the runtime folder. The system frees the lock when a program ends, also after a crash
- **Verification:** the same command. The link cases pass with symbolic links on Linux. With junctions they still have to run on Windows

## 2026-12-26 — Damaged copies of the services are not started

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-354
- **Severity:** no score
- **Affected:** `apps/desktop/src-tauri/src/lifecycle/staging.rs`, on all systems
- **What changed:** before, a runtime folder counted as complete when it held a `manifest.json`. Now every listed file must be there with its size, or the folder is replaced by a fresh copy that is checked with SHA-256
- **Why it is secure now:** the services start only from a complete copy (NIST SI-7, SC-24). The hashes find damage, they are no signature: a program that runs as you can change files and list together
- **Verification:** the same command, test `a_copy_with_missing_or_short_files_is_replaced_not_started`

## 2026-12-22 — Failure reports cannot leave the PC

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-200, CWE-359
- **Severity:** no score, not a flaw of the original. There the reports go to its own author, and only if you agree
- **Affected:** `scripts/report-failure.mjs`, the desktop app's bridge, the release and contributor workflows
- **What changed:** filing is switched off in the script (`FILING = false`), the app does not offer it, and workflow steps that publish run only in the original repository
- **Why it is secure now:** a failure of this fork, with details about your PC, cannot become a public issue in somebody else's repository (NIST SI-11, AC-4)
- **Verification:** `node --test scripts/test/report-failure.test.mjs`. It gives every consent and checks that nothing is sent

## 2026-12-22 — The fork cannot touch an installed original

- **Type:** hardening
- **CVE / CWE / advisory:** CWE-668
- **Severity:** no score
- **Affected:** folders, pipes, scheduled tasks and service names on all systems
- **What changed:** all of them have names of their own, set in one checked file
- **Why it is secure now:** the fork does not read the tokens or overwrite the tasks of an installed original (NIST CM-7). This is a separation by name, not an access control: a program that runs as you can still reach both
- **Verification:** `node --test scripts/test/fork-identity.test.mjs`

## 2026-12-22 — Vite 8.3.6 to 8.3.8

- **Type:** CVE remediation
- **CVE / CWE / advisory:** CVE-2026-140097, [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)
- **Severity:** rated critical by GitHub, `CVSS:4.0/AV:N/AC:L/AT:P/PR:N/UI:N/VC:H/VI:H/VA:N/SC:N/SI:N/SA:N`. EPSS 0.595 (99th percentile, 2026-12-22). On CISA's list of exploited vulnerabilities since 2026-12-11
- **Affected:** the development server, when it is opened to the network. This project does not do that, and Vite is not part of an installed app
- **What changed:** 8.3.8, the fix is in 8.3.7 and later
- **Why it is secure now:** the version is outside the affected range (NIST SI-2)
- **Verification:** `pnpm audit`: no known vulnerabilities. OSV.dev: no advisory for 8.3.8 (2026-12-22)

## 2026-12-22 — Node 24.22.2 to 24.24.0

- **Type:** CVE remediation
- **CVE / CWE / advisory:** the 31 CVE numbers of the Node security releases of 2026-11-11 and 2026-12-09, see [nodejs.org](https://nodejs.org/en/blog/vulnerability)
- **Severity:** different for each. None was on CISA's list dated 2026-12-18
- **Affected:** the Node that the app brings for its background services
- **What changed:** the pinned version and its SHA-256 sums for all six downloads
- **Why it is secure now:** it is the newest security release of the 24 line on that day, and every download is compared with a pinned SHA-256 (NIST SI-2, SI-7)
- **Verification:** `node --test scripts/test/dependencies.test.mjs scripts/test/check-pins.test.mjs`

## 2026-12-22 — serde_json 1.0.154 to 1.0.157

- **Type:** CVE remediation
- **CVE / CWE / advisory:** RUSTSEC-2026-0649, RUSTSEC-2026-0650 (stack overflow on hostile input), RUSTSEC-2026-0659. No CVE numbers
- **Severity:** no scores published
- **Affected:** the desktop app and the terminal host, which both read JSON
- **What changed:** 1.0.157 in all three lock files
- **Why it is secure now:** outside the affected ranges (CWE-674, NIST SI-2)
- **Verification:** OSV.dev: no advisory for 1.0.157 (2026-12-22)

## Accepted for now

| Risk | Why, and until when |
|---|---|
| Agents run with all your rights, and Kairos adds no sandbox (CWE-250) | The original works this way. The About page and the installer say so |
| Other accounts can open the services' pipe for reading (CWE-276). Only the token protects it | Until KWB-29 |
| The app is not signed | Test builds only, on the owner's own PC |
