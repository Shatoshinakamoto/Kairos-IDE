#!/usr/bin/env node
// Formatting and lints for the repository's Rust (KAI-290). The style is in rustfmt.toml; the lint
// levels are the [lints] table of each shipped crate's Cargo.toml. Warnings fail here, never in a
// plain `cargo build`, so a contributor can still build unfinished work.
// Callers: ci:fast (fmt), ci:quick (both), .github/workflows/rust.yml (both, on all three systems).
// clippy compiles: on the shared Mac run it as `pnpm run heavy -- pnpm run rust:lint`.
// Usage: node scripts/rust-checks.mjs fmt [--fix] | clippy [--windows] [pty|desktop]...
//   --windows  lints the Windows code from any system (KWB-07). About a third of both crates is compiled
//              for Windows only, so a Mac or Linux lint never sees it. Nothing is linked, so no Microsoft
//              tools are needed; `rustup target add x86_64-pc-windows-msvc` is. It cannot run the tests.
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const DESKTOP = "apps/desktop/src-tauri/Cargo.toml";
/** Every Cargo workspace here. The harness is test-only: formatted, not linted. */
export const MANIFESTS = { pty: "Cargo.toml", desktop: DESKTOP, harness: "conformance/terminal/tauri/Cargo.toml" };
const LINTED = {
  pty: ["-p", "kairos-pty"],
  desktop: ["--manifest-path", DESKTOP],
};

/** The one Windows build this fork makes: 64-bit, with Microsoft's toolchain. */
export const WINDOWS_TARGET = "x86_64-pc-windows-msvc";

/**
 * The cargo commands for one check, as argument lists.
 * @param {string} check "fmt" or "clippy"; anything else throws
 * @param {string[]} [names] crates to lint, from LINTED; empty means all
 * @param {{ fix?: boolean, windows?: boolean }} [options] fix: rewrite the files (fmt); windows: lint for Windows (clippy)
 * @returns {string[][]} one argument list per cargo call
 */
export function commands(check, names = [], { fix = false, windows = false } = {}) {
  if (check === "fmt") return Object.values(MANIFESTS).map((path) => ["fmt", "--all", "--manifest-path", path, ...(fix ? [] : ["--check"])]);
  if (check !== "clippy") throw new Error("usage: rust-checks.mjs fmt [--fix] | clippy [--windows] [pty|desktop]...");
  const unknown = names.filter((name) => !LINTED[name]);
  if (unknown.length) throw new Error(`unknown crate ${unknown.join(", ")}; use ${Object.keys(LINTED).join(" or ")}`);
  return (names.length ? names : Object.keys(LINTED)).map((name) => ["clippy", "--locked", ...LINTED[name], "--all-targets", ...(windows ? ["--target", WINDOWS_TARGET] : []), "--", "-D", "warnings"]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [check, ...rest] = process.argv.slice(2);
  const flag = check === "fmt" ? "--fix" : "--windows";
  const set = rest.includes(flag);
  try {
    for (const args of commands(check, rest.filter((arg) => arg !== flag), { fix: set, windows: set })) {
      console.log(`rust-checks: cargo ${args.join(" ")}`);
      const { status, error } = spawnSync("cargo", args, { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: "inherit" });
      if (error) throw error;
      if (status !== 0) process.exitCode = 1;
    }
    if (process.exitCode && check === "fmt") console.error("rust-checks: run `pnpm run rust:fmt` to format");
  } catch (error) { console.error(`rust-checks: ${error.message}`); process.exitCode = 1; }
}
