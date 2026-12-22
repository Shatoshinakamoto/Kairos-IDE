// Written by scripts/sync-identity.mjs from scripts/fork-identity.mjs. Do not edit by hand.
// The fork's name for the desktop app. Constants only.
/// The name people see.
pub const PRODUCT: &str = "Kairos Fork";
/// The per-user data folder on Windows and macOS.
pub const SUPPORT_FOLDER: &str = "KairosFork";
/// The data, socket and cache folder on Linux.
pub const UNIX_FOLDER: &str = "kairos-fork";
/// The start of both Windows pipe names.
pub const PIPE_PREFIX: &str = "kairos-fork";
/// The launchd label and the Windows task name of the coordinator (kairosd).
pub const COORDINATOR_LABEL: &str = "io.github.shatoshinakamoto.kairos-fork.kairosd";
/// The coordinator's systemd user unit.
pub const COORDINATOR_UNIT: &str = "kairos-fork-kairosd.service";
