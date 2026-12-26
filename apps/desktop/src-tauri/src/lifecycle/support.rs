// Per-user locations the Rust core shares with kairosd and the CLI (M13
// section 5, M1 sections 2 and 4.1). These mirror
// `services/kairosd/src/paths.ts` and `apps/cli/src/endpoint.ts`, so the app,
// the CLI, and kairosd always name the same socket and token. The relay
// (KAI-080) reads its socket path and token location from here.
use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};

/// launchd label of the kairosd unit (M13 section 6.1, `scripts/cli-runtime.mjs`).
pub use crate::identity::COORDINATOR_LABEL;
use crate::identity::{COORDINATOR_UNIT, PIPE_PREFIX, SUPPORT_FOLDER, UNIX_FOLDER};

/// Overrides the support folder, as kairosd's own `--support` does. Tests and
/// drills use it; the endpoint then stays under it.
pub const SUPPORT_ENV: &str = "KAIROS_SUPPORT";

/// Overrides only the KSP socket path.
pub const SOCKET_ENV: &str = "KAIROS_KSP_SOCKET";

/// The files under `<support>` the lifecycle reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    pub support: PathBuf,
    pub run: PathBuf,
    pub logs: PathBuf,
    pub runtime: PathBuf,
    pub install_id: PathBuf,
    pub ksp_token: PathBuf,
}

impl Layout {
    pub fn for_support(support: &Path) -> Self {
        let run = support.join("run");
        Self {
            support: support.to_path_buf(),
            logs: support.join("logs"),
            runtime: support.join("runtime"),
            install_id: run.join("install.id"),
            ksp_token: run.join("ksp.token"),
            run,
        }
    }
}

/// Where a same-user KSP client connects, and where it reads `ksp.token`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub layout: Layout,
    /// The KSP socket (a named pipe path on Windows).
    pub socket: PathBuf,
    /// `<support>/run/ksp.token`. Its contents never reach a log, the
    /// webview, or a `DaemonStatus` (M13 section 9.3, relay rule 1).
    pub token_path: PathBuf,
    /// True when `KAIROS_SUPPORT` chose the support folder.
    pub support_overridden: bool,
}

/// The per-user Kairos root for this OS, without overrides.
pub fn default_support() -> PathBuf {
    default_support_for(std::env::consts::OS, |name| std::env::var_os(name), home_dir())
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default()
}

/// `defaultSupport` from `services/kairosd/src/paths.ts`, written out per OS.
pub fn default_support_for(os: &str, env: impl Fn(&str) -> Option<OsString>, home: PathBuf) -> PathBuf {
    match os {
        "macos" => home.join("Library").join("Application Support").join(SUPPORT_FOLDER),
        "windows" => env("LOCALAPPDATA").map_or_else(|| home.join("AppData").join("Local"), PathBuf::from).join(SUPPORT_FOLDER),
        _ => env("XDG_DATA_HOME").filter(|value| !value.is_empty()).map_or_else(|| home.join(".local").join("share"), PathBuf::from).join(UNIX_FOLDER),
    }
}

/// The endpoint for this process: honors `KAIROS_SUPPORT` and
/// `KAIROS_KSP_SOCKET` the way the CLI does.
pub fn endpoint() -> Endpoint {
    resolve_endpoint(std::env::consts::OS, |name| std::env::var_os(name), home_dir())
}

/// `resolveEndpoint` from `apps/cli/src/endpoint.ts` plus `kspEndpoint` from
/// `services/kairosd/src/paths.ts`.
pub fn resolve_endpoint(os: &str, env: impl Fn(&str) -> Option<OsString>, home: PathBuf) -> Endpoint {
    let override_support = env(SUPPORT_ENV).filter(|value| !value.is_empty());
    let support_overridden = override_support.is_some();
    let support = override_support.map_or_else(|| default_support_for(os, &env, home), PathBuf::from);
    let layout = Layout::for_support(&support);
    let socket = env(SOCKET_ENV).filter(|value| !value.is_empty()).map_or_else(|| ksp_socket(os, &layout, &env, support_overridden), PathBuf::from);
    Endpoint { token_path: layout.ksp_token.clone(), layout, socket, support_overridden }
}

/// M1 section 4.1. Linux prefers `$XDG_RUNTIME_DIR/<UNIX_FOLDER>` unless the support
/// folder was overridden; Windows uses a named pipe keyed by `install.id`.
fn ksp_socket(os: &str, layout: &Layout, env: &impl Fn(&str) -> Option<OsString>, support_overridden: bool) -> PathBuf {
    match os {
        "windows" => ksp_pipe(&install_id(layout)),
        "linux" if !support_overridden => match env("XDG_RUNTIME_DIR").filter(|value| !value.is_empty()) {
            Some(dir) => PathBuf::from(dir).join(UNIX_FOLDER).join("ksp.sock"),
            None => layout.run.join("ksp.sock"),
        },
        _ => layout.run.join("ksp.sock"),
    }
}

/// The KSP pipe of the installation `id`, as `kspEndpoint` names it.
fn ksp_pipe(id: &str) -> PathBuf {
    PathBuf::from(format!(r"\\.\pipe\{PIPE_PREFIX}-ksp-{id}"))
}

/// The installation's id, or "" before the services were ever set up.
/// SECURITY: only the form kairosd writes (32 lowercase hex characters) becomes part of a pipe name,
/// so a damaged file never points the app at another pipe (CWE-20, NIST SI-10).
fn install_id(layout: &Layout) -> String {
    let id = std::fs::read_to_string(&layout.install_id).unwrap_or_default();
    let id = id.trim();
    if id.len() == 32 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) { id.to_string() } else { String::new() }
}

impl Endpoint {
    /// This endpoint with the pipe name it has now (KWB-13). On the very first start the name is
    /// worked out before `install.id` exists; the set-up helper creates that file. Without this, the
    /// app asks a pipe without an id until its deadline, while kairosd runs under the full name.
    /// An endpoint that had its id, a Unix socket and `KAIROS_KSP_SOCKET` stay as they are.
    #[must_use]
    pub fn refreshed(&self) -> Self {
        let mut now = self.clone();
        if self.socket == ksp_pipe("") {
            now.socket = ksp_pipe(&install_id(&self.layout));
        }
        now
    }
}

/// Reads `ksp.token` as written, the way any same-user client does. The value
/// is a secret: callers send it in `hello` and never log or return it.
pub fn read_token(endpoint: &Endpoint) -> io::Result<String> {
    std::fs::read_to_string(&endpoint.token_path)
}

/// The kairosd LaunchAgent the CLI installs (M13 section 6.1).
pub fn coordinator_plist() -> PathBuf {
    home_dir().join("Library").join("LaunchAgents").join(format!("{COORDINATOR_LABEL}.plist"))
}

/// Where `scripts/service-manager/` keeps the coordinator's definition on this OS:
/// the systemd user unit, then the plain-process definition used without a user session.
pub fn coordinator_definitions(support: &Path) -> Vec<PathBuf> {
    let config = std::env::var_os("XDG_CONFIG_HOME").filter(|value| !value.is_empty()).map_or_else(|| home_dir().join(".config"), PathBuf::from);
    vec![config.join("systemd").join("user").join(COORDINATOR_UNIT), support.join("run").join("kairosd.service.json")]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_of(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<OsString> {
        move |name| pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| OsString::from(value))
    }

    #[test]
    fn macos_defaults_match_kairosd_paths() {
        let endpoint = resolve_endpoint("macos", env_of(&[]), PathBuf::from("/Users/u"));
        let support = PathBuf::from("/Users/u/Library/Application Support/KairosFork");
        assert_eq!(endpoint.layout.support, support);
        assert_eq!(endpoint.socket, support.join("run/ksp.sock"));
        assert_eq!(endpoint.token_path, support.join("run/ksp.token"));
        assert!(!endpoint.support_overridden);
    }

    #[test]
    fn support_override_keeps_the_endpoint_under_it() {
        let endpoint = resolve_endpoint("linux", env_of(&[("KAIROS_SUPPORT", "/tmp/s"), ("XDG_RUNTIME_DIR", "/run/user/1")]), PathBuf::from("/home/u"));
        assert_eq!(endpoint.socket, PathBuf::from("/tmp/s/run/ksp.sock"));
        assert_eq!(endpoint.token_path, PathBuf::from("/tmp/s/run/ksp.token"));
        assert!(endpoint.support_overridden);
    }

    #[test]
    fn linux_prefers_xdg_runtime_dir_and_socket_env_wins() {
        let endpoint = resolve_endpoint("linux", env_of(&[("XDG_RUNTIME_DIR", "/run/user/1")]), PathBuf::from("/home/u"));
        assert_eq!(endpoint.socket, PathBuf::from("/run/user/1/kairos-fork/ksp.sock"));
        assert_eq!(endpoint.layout.support, PathBuf::from("/home/u/.local/share/kairos-fork"));
        let pinned = resolve_endpoint("macos", env_of(&[("KAIROS_KSP_SOCKET", "/tmp/k.sock")]), PathBuf::from("/Users/u"));
        assert_eq!(pinned.socket, PathBuf::from("/tmp/k.sock"));
    }

    #[test]
    fn the_pipe_name_is_worked_out_again_once_the_install_id_exists() {
        let support = std::env::temp_dir().join(format!("kairos-install-id-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&support);
        std::fs::create_dir_all(support.join("run")).unwrap();
        let at = support.clone().into_os_string();
        let resolve = || resolve_endpoint("windows", |name| (name == SUPPORT_ENV).then(|| at.clone()), PathBuf::from(r"C:\U"));
        let before = resolve();
        assert_eq!(before.socket, PathBuf::from(format!(r"\\.\pipe\{PIPE_PREFIX}-ksp-")), "nothing is set up yet");
        assert_eq!(before.refreshed(), before);
        // A damaged or hostile file never becomes part of the name.
        for bad in ["", "abc", r"..\other-pipe", "0123456789ABCDEF0123456789ABCDEF", &"0".repeat(33), "0123456789abcdef\n0123456789abcde"] {
            std::fs::write(&before.layout.install_id, bad).unwrap();
            assert_eq!(before.refreshed(), before, "{bad:?}");
        }
        std::fs::write(&before.layout.install_id, "0123456789abcdef0123456789abcdef").unwrap();
        let after = before.refreshed();
        assert_eq!(after.socket, PathBuf::from(format!(r"\\.\pipe\{PIPE_PREFIX}-ksp-0123456789abcdef0123456789abcdef")));
        assert_eq!((&after, &after.refreshed()), (&resolve(), &after), "the same as a new start would pick");
        std::fs::remove_dir_all(&support).unwrap();
    }

    #[test]
    fn a_socket_and_a_pinned_pipe_are_never_renamed() {
        let socket = resolve_endpoint("linux", env_of(&[("KAIROS_SUPPORT", "/tmp/s")]), PathBuf::from("/home/u"));
        assert_eq!(socket.refreshed(), socket);
        let pinned = resolve_endpoint("windows", env_of(&[("KAIROS_SUPPORT", "/tmp/s"), ("KAIROS_KSP_SOCKET", r"\\.\pipe\mine")]), PathBuf::from(r"C:\U"));
        assert_eq!(pinned.refreshed(), pinned);
    }

    #[test]
    fn windows_support_uses_localappdata() {
        let support = default_support_for("windows", env_of(&[("LOCALAPPDATA", r"C:\L")]), PathBuf::from(r"C:\U"));
        assert_eq!(support, PathBuf::from(r"C:\L").join("KairosFork"));
    }
}
