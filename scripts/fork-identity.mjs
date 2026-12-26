// The fork's own name, in one place (KWB-02). Everything that must differ from the original Kairos,
// so that both can be on one PC, is set here and nowhere else.
//
// Who reads it
//   - scripts/ (service names, support folder, installers) import this file. kairos-services runs from
//     inside an installed runtime, so scripts/cli-runtime.mjs ships this file beside it. That is why
//     this file imports nothing.
//   - The desktop app (Rust), kairosd and the command line (TypeScript) and two Tauri settings files
//     cannot import it. scripts/sync-identity.mjs writes the same values into them:
//         node scripts/sync-identity.mjs --write    after a change here
//         node scripts/sync-identity.mjs --check    fails when a copy differs (a core test runs it)
//
// "Kairos Fork" is a working name. The final name is the owner's decision, after the original author
// has been asked. To change it, edit this file, run --write, and draw a new icon if you like
// (docs/fork/features/fork-identity.md).
//
// Inputs: none. Outputs: constants. Trust boundary: none; no value here comes from outside.
// SECURITY: separate names keep this program away from the data, the tasks and the pipes of an
// installed original Kairos (CWE-668, exposure of a resource to the wrong sphere). They are not an
// access control: any program that runs as the same user can still reach both.

/** @type {Readonly<Record<string, string>>} */
export const IDENTITY = Object.freeze({
  /** The name people see: window title, installer, Start menu, "Installed apps". */
  product: "Kairos Fork",
  /** The program's file name without .exe. No space, so that a command line needs no quotes. */
  binary: "KairosFork",
  /**
   * The app identifier. Windows uses it for the web view's data folder (%LOCALAPPDATA%\<identifier>)
   * and for "only one window at a time"; macOS and Linux use it for the bundle and the desktop entry.
   * The prefix of both services' names, so it must be a valid launchd label, unit name and task name.
   */
  identifier: "io.github.shatoshinakamoto.kairos-fork",
  /** The folder with your projects, history, tokens and logs: %LOCALAPPDATA%\<this>, or ~/Library/Application Support/<this>. */
  supportFolder: "KairosFork",
  /** The same on Linux ($XDG_DATA_HOME/<this>), the folder of the sockets in $XDG_RUNTIME_DIR, and every cache folder. */
  unixFolder: "kairos-fork",
  /** Windows pipe names: <this>-ksp-<install id> and <this>-pty-<install id>. */
  pipePrefix: "kairos-fork",
  /** Shown as the publisher in Windows' "Installed apps". It must not look like the original author. */
  publisher: "Shatoshinakamoto (unofficial fork)",
  /** The original's copyright line stays (AGPL-3.0 section 5), and the fork says that it changed the program. */
  copyright: "Copyright © 2026 Haelyra. Modified by an unofficial fork that is not affiliated with Haelyra. AGPL-3.0-only.",
  /** Where the source of this program is (AGPL-3.0 sections 6 and 13). */
  repository: "https://github.com/Shatoshinakamoto/Kairos-IDE",
  /** The original, for credit only. Nothing in the fork sends anything there. */
  upstream: "https://github.com/haelyra/Kairos-IDE",
  /**
   * The last commit of the original that the fork contains. Fork version numbers count from here. Change it
   * in the same merge that brings in newer commits of the original, or the numbers jump and then fall back.
   */
  upstreamCommit: "70c2dd9bde4d96905ba870c1a38d2b2f572b832c",
  /** The start of the fork's version tags, so that a tag of the original is never read as one of ours. */
  tagPrefix: "fork-v",
});

/** The names of the two background services: launchd labels, and the task names on Windows. */
export const SERVICE_LABELS = Object.freeze({
  coordinator: `${IDENTITY.identifier}.kairosd`,
  host: `${IDENTITY.identifier}.kairos-pty`,
});

/** The same services as systemd user units, short enough to type: `systemctl --user status kairos-fork-kairosd`. */
export const SYSTEMD_UNITS = Object.freeze({
  coordinator: `${IDENTITY.unixFolder}-kairosd`,
  host: `${IDENTITY.unixFolder}-kairos-pty`,
});
