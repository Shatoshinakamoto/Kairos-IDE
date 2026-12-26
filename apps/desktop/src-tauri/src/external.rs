// `open_external` (KAI-094 strategy section 6.5): the Remote access panel's
// fix buttons open a Tailscale page or the Tailscale app, and the About page of
// the fork opens the source code (KWB-05). The webview has no
// shell or opener plugin (M13 section 9.1), so this command is the only way
// out, and it opens only the allowlist below: through `/usr/bin/open`, and on
// Windows through ShellExecuteW (added by the fork). No new crate: the URL is checked with
// the `url` parser Tauri already re-exports, and Windows needs three system calls.
//
// Input: one text from the webview, which is untrusted. Output: one address or app
// handed to the system. Security controls: the allowlist decides before anything
// runs (CWE-601, CWE-939, NIST SI-10); no command line is built from the text and no
// shell reads it (CWE-78); on Windows the form is checked once more right before the
// call, because ShellExecuteW opens programs and files as readily as web pages.
use tauri::{Url, Webview};

use crate::Shell;
use crate::identity::{REPOSITORY, UPSTREAM};
use crate::security::IpcError;

/// Error code for a target outside the allowlist.
pub const E_IPC_DENIED: &str = "E_IPC_DENIED";
/// Error code for an allowlisted target that `open` failed to open.
pub const E_OPEN_FAILED: &str = "E_OPEN_FAILED";

#[cfg(not(windows))]
const OPEN: &str = "/usr/bin/open";

/// The exact download page (check `tailscale_installed`).
const DOWNLOAD_URL: &str = "https://tailscale.com/download/mac";
/// Admin console pages live under this host and path prefix (checks `magicdns`, `https_certs`, `not_tagged`).
const ADMIN_HOST: &str = "login.tailscale.com";
const ADMIN_PREFIX: &str = "/admin/";
/// The Mac app's bundle IDs: Standalone (`macsys`) and App Store (`macos`).
const BUNDLES: &[&str] = &["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"];

/// KAI-191: the only screen address: `node.screen.open`'s tunnel on this Mac's loopback.
const SCREEN_PREFIX: &str = "vnc://127.0.0.1:";

/// What the system is asked to open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Url(String),
    Bundle(&'static str),
}

impl Target {
    /// The `open` arguments. A URL target always starts with `https://` or
    /// `vnc://`, so it can never be read as an option.
    #[cfg(any(not(windows), test))]
    pub fn args(&self) -> Vec<&str> {
        match self {
            Self::Url(url) => vec![url.as_str()],
            Self::Bundle(id) => vec!["-b", id],
        }
    }
}

fn denied(message: impl Into<String>) -> IpcError {
    IpcError { code: E_IPC_DENIED, message: message.into() }
}

/// True for exactly `vnc://127.0.0.1:<1024 to 65535>`: no user, path, query, or
/// other host. Digits only, with no sign or leading zero, so nothing else fits.
fn is_screen(target: &str) -> bool {
    target
        .strip_prefix(SCREEN_PREFIX)
        .is_some_and(|port| port.bytes().all(|b| b.is_ascii_digit()) && !port.starts_with('0') && port.parse::<u16>().is_ok_and(|p| p >= 1024))
}

/// True for the links on the About page (KWB-05): this fork's repository, the source of one commit in it, and
/// the original's repository. AGPL-3.0 sections 6 and 13 ask for the link to the source.
/// SECURITY: two constants, and after `/tree/` only 12 or 40 lower-case hex digits, so no other page of the
/// site, no query and no path upwards fits (CWE-601).
fn is_about_page(target: &str) -> bool {
    let commit = target.strip_prefix(REPOSITORY).and_then(|rest| rest.strip_prefix("/tree/"));
    target == REPOSITORY
        || target == UPSTREAM
        || commit.is_some_and(|id| matches!(id.len(), 12 | 40) && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// Accepts only the strategy section 6.5 allowlist, a KAI-191 screen and the links of the About page. Any other
/// URL must parse and re-serialize to exactly the input, so no encoding trick, userinfo, port,
/// query, or fragment can slip a different page past the prefix check.
pub fn parse_target(target: &str) -> Result<Target, IpcError> {
    if let Some(id) = BUNDLES.iter().find(|id| **id == target) {
        return Ok(Target::Bundle(id));
    }
    if target == DOWNLOAD_URL {
        return Ok(Target::Url(DOWNLOAD_URL.to_string()));
    }
    if is_screen(target) || is_about_page(target) {
        return Ok(Target::Url(target.to_string()));
    }
    let url = Url::parse(target).map_err(|_| denied(format!("{target:?} is not an allowed target")))?;
    let page = url.path().strip_prefix(ADMIN_PREFIX);
    let allowed = url.as_str() == target
        && url.scheme() == "https"
        && url.host_str() == Some(ADMIN_HOST)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && page.is_some_and(|p| {
            !p.is_empty() && p.split('/').all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
        });
    if allowed { Ok(Target::Url(target.to_string())) } else { Err(denied(format!("{target:?} is not an allowed target"))) }
}

fn failed(message: impl Into<String>) -> IpcError {
    IpcError { code: E_OPEN_FAILED, message: message.into() }
}

/// The address ShellExecuteW gets: UTF-16 with a closing zero.
/// The two app targets are Mac bundle IDs, which mean nothing to Windows.
/// SECURITY: `parse_target` has allowed the address already. The same call would also start a program
/// or open a file, so only a web page or a screen address in plain visible ASCII passes here: no space,
/// quote, control character or zero that could end the text early (CWE-78, CWE-158, NIST SI-10).
#[cfg(any(windows, test))]
fn shell_address(target: &Target) -> Result<Vec<u16>, IpcError> {
    let Target::Url(url) = target else { return Err(failed("this app can be opened on a Mac only")) };
    let plain = url.bytes().all(|b| b.is_ascii_graphic() && b != b'"');
    if !plain || !(url.starts_with("https://") || is_screen(url)) {
        return Err(denied(format!("{url:?} is not a web or screen address")));
    }
    Ok(url.encode_utf16().chain(Some(0)).collect())
}

/// What ShellExecuteW's answer means: above 32 it worked, anything else is an error code.
#[cfg(any(windows, test))]
fn shell_answer(code: isize) -> Result<(), IpcError> {
    const SE_ERR_ACCESSDENIED: isize = 5;
    const SE_ERR_NOASSOC: isize = 31;
    match code {
        33.. => Ok(()),
        SE_ERR_NOASSOC => Err(failed("no program on this PC opens this kind of address")),
        SE_ERR_ACCESSDENIED => Err(failed("Windows did not allow this address to be opened")),
        _ => Err(failed(format!("Windows could not open the address (code {code})"))),
    }
}

/// Hands the address to the program Windows has for it, usually the default browser.
/// It returns once that program was asked, and does not wait for it to end.
#[cfg(windows)]
pub fn open(target: &Target) -> Result<(), IpcError> {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(window: *mut c_void, verb: *const u16, file: *const u16, parameters: *const u16, folder: *const u16, show: i32) -> *mut c_void;
    }
    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, model: u32) -> i32;
        fn CoUninitialize();
    }
    /// COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE, as the documentation of ShellExecuteW asks for.
    const APARTMENT: u32 = 0x2 | 0x4;
    const SW_SHOWNORMAL: i32 = 1;
    let file = shell_address(target)?;
    let verb: Vec<u16> = "open".encode_utf16().chain(Some(0)).collect();
    // SAFETY: both texts end with a zero and outlive the call; null is allowed for the window, the
    // parameters and the folder. A COM start that worked (0 or 1) is undone on the same thread; one that
    // did not (the thread already has another model) needs no undoing and does not stop the call.
    let answer = unsafe {
        let com = CoInitializeEx(null_mut(), APARTMENT);
        // SECURITY: the parameters are null, so nothing from the webview can become an argument (CWE-88).
        let answer = ShellExecuteW(null_mut(), verb.as_ptr(), file.as_ptr(), null(), null(), SW_SHOWNORMAL);
        if com >= 0 {
            CoUninitialize();
        }
        answer
    };
    shell_answer(answer as isize)
}

/// Runs `/usr/bin/open` and waits for it; `open` returns once Launch
/// Services has the request, so this does not wait on the opened app.
#[cfg(not(windows))]
pub fn open(target: &Target) -> Result<(), IpcError> {
    let output = std::process::Command::new(OPEN)
        .args(target.args())
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| failed(format!("{OPEN} did not start: {e}")))?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(failed(format!("{OPEN} exited {}: {}", output.status, stderr.trim())))
    }
}

#[tauri::command]
pub async fn open_external(webview: Webview, shell: tauri::State<'_, Shell>, target: String) -> Result<(), IpcError> {
    shell.check(&webview)?;
    let target = parse_target(&target)?;
    tauri::async_runtime::spawn_blocking(move || open(&target)).await.map_err(|e| failed(format!("open task failed: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_exactly_the_section_6_5_targets() {
        assert_eq!(parse_target("https://tailscale.com/download/mac").unwrap(), Target::Url("https://tailscale.com/download/mac".into()));
        for page in ["https://login.tailscale.com/admin/dns", "https://login.tailscale.com/admin/machines", "https://login.tailscale.com/admin/settings/keys"] {
            assert_eq!(parse_target(page).unwrap(), Target::Url(page.into()), "{page}");
        }
        assert_eq!(parse_target("io.tailscale.ipn.macsys").unwrap(), Target::Bundle("io.tailscale.ipn.macsys"));
        assert_eq!(parse_target("io.tailscale.ipn.macos").unwrap(), Target::Bundle("io.tailscale.ipn.macos"));
    }

    #[test]
    fn accepts_a_screen_tunnel_on_this_macs_loopback() {
        for target in ["vnc://127.0.0.1:1024", "vnc://127.0.0.1:5901", "vnc://127.0.0.1:52291", "vnc://127.0.0.1:65535"] {
            let parsed = parse_target(target).unwrap();
            assert_eq!(parsed, Target::Url(target.into()), "{target}");
            assert_eq!(parsed.args(), vec![target]);
        }
    }

    #[test]
    fn accepts_the_links_of_the_about_page_and_nothing_near_them() {
        let commit = "0123456789abcdef0123456789abcdef01234567";
        for page in [REPOSITORY.to_string(), UPSTREAM.to_string(), format!("{REPOSITORY}/tree/{commit}"), format!("{REPOSITORY}/tree/{}", &commit[..12])] {
            let parsed = parse_target(&page).unwrap();
            assert_eq!(parsed, Target::Url(page.clone()), "{page}");
            assert!(shell_address(&parsed).is_ok(), "{page}");
        }
        let refused = [
            format!("{REPOSITORY}/"),
            format!("{REPOSITORY}/issues/new"),
            format!("{REPOSITORY}/tree/main"),
            format!("{REPOSITORY}/tree/"),
            format!("{REPOSITORY}/tree/{}", &commit[..11]),
            format!("{REPOSITORY}/tree/{}", &commit[..39]),
            format!("{REPOSITORY}/tree/{commit}0"),
            format!("{REPOSITORY}/tree/{}", commit.to_uppercase()),
            format!("{REPOSITORY}/tree/{commit}/../../releases"),
            format!("{REPOSITORY}/tree/{commit}?x=1"),
            format!("{REPOSITORY}/tree/{commit}#x"),
            format!("{REPOSITORY}/tree/{commit}\n"),
            format!("{REPOSITORY}.evil.example/tree/{commit}"),
            format!("{REPOSITORY}-evil/tree/{commit}"),
            format!("{UPSTREAM}/tree/{commit}"),
            format!("{UPSTREAM}/issues/new"),
            format!("{UPSTREAM}-evil"),
            REPOSITORY.replace("https:", "http:"),
        ];
        for page in refused {
            assert_eq!(parse_target(&page).unwrap_err().code, E_IPC_DENIED, "{page:?}");
        }
    }

    #[test]
    fn refuses_everything_else() {
        let refused = [
            "",
            "https://tailscale.com/download/mac/",
            "https://tailscale.com/download/mac?x=1",
            "https://tailscale.com/download",
            "http://login.tailscale.com/admin/dns",
            "https://login.tailscale.com/admin",
            "https://login.tailscale.com/admin/",
            "https://login.tailscale.com/admin//dns",
            "https://login.tailscale.com/admin/dns/",
            "https://login.tailscale.com/admin/../logout",
            "https://login.tailscale.com/admin/%2e%2e/logout",
            "https://login.tailscale.com/admin/dns?next=https://evil.example",
            "https://login.tailscale.com/admin/dns#x",
            "https://login.tailscale.com:443/admin/dns",
            "https://login.tailscale.com:8443/admin/dns",
            "https://user@login.tailscale.com/admin/dns",
            "https://login.tailscale.com.evil.example/admin/dns",
            "https://evil.example/https://login.tailscale.com/admin/dns",
            "https://LOGIN.tailscale.com/admin/dns",
            "https://login.tailscale.com/ADMIN/dns",
            " https://login.tailscale.com/admin/dns",
            "file:///Applications/Tailscale.app",
            "/Applications/Tailscale.app",
            "-a Terminal",
            "io.tailscale.ipn.macsys ",
            "io.tailscale.ipn",
            "com.apple.Terminal",
            "javascript:alert(1)",
            "vnc://127.0.0.1",
            "vnc://127.0.0.1:",
            "vnc://127.0.0.1:0",
            "vnc://127.0.0.1:1023",
            "vnc://127.0.0.1:65536",
            "vnc://127.0.0.1:118085",
            "vnc://127.0.0.1:05901",
            "vnc://127.0.0.1:+5901",
            "vnc://127.0.0.1:5901/",
            "vnc://127.0.0.1:5901/path",
            "vnc://127.0.0.1:5901?quality=low",
            "vnc://127.0.0.1:5901#x",
            "vnc://127.0.0.1:5901 ",
            " vnc://127.0.0.1:5901",
            "vnc://127.0.0.1:5901\n",
            "vnc://user@127.0.0.1:5901",
            "vnc://user:secret@127.0.0.1:5901",
            "vnc://127.0.0.1:5901@evil.example",
            "vnc://127.0.0.1:5901@evil.example:5901",
            "vnc://localhost:5901",
            "vnc://192.0.2.2:5901",
            "vnc://[::1]:5901",
            "vnc://127.1:5901",
            "vnc://0.0.0.0:5901",
            "VNC://127.0.0.1:5901",
            "ssh://127.0.0.1:5901",
            "https://127.0.0.1:5901",
        ];
        for target in refused {
            let err = parse_target(target).unwrap_err();
            assert_eq!(err.code, E_IPC_DENIED, "{target:?}");
        }
    }

    /// Everything the allowlist lets through, and whether Windows can open it.
    #[test]
    fn windows_gets_the_allowed_address_unchanged_and_no_mac_app() {
        for page in ["https://tailscale.com/download/mac", "https://login.tailscale.com/admin/settings/keys", "vnc://127.0.0.1:5901"] {
            let address = shell_address(&parse_target(page).unwrap()).unwrap();
            assert_eq!(address.last(), Some(&0));
            assert_eq!(String::from_utf16(&address[..address.len() - 1]).unwrap(), page);
        }
        for id in BUNDLES {
            assert_eq!(shell_address(&parse_target(id).unwrap()).unwrap_err().code, E_OPEN_FAILED, "{id}");
        }
    }

    /// The second check stands on its own: a target that got past the allowlist by mistake is still refused.
    #[test]
    fn windows_never_gets_a_program_a_file_or_a_command() {
        let hostile = [
            r"C:\Windows\System32\cmd.exe",
            r"\\server\share\run.exe",
            "cmd.exe",
            "file:///C:/Windows/System32/calc.exe",
            "shell:startup",
            "ms-settings:privacy",
            "search-ms:query=x",
            "javascript:alert(1)",
            "http://login.tailscale.com/admin/dns",
            "HTTPS://login.tailscale.com/admin/dns",
            "https://login.tailscale.com/admin/dns & calc.exe",
            "https://login.tailscale.com/admin/dns\" calc",
            "https://login.tailscale.com/admin/dns\0.exe",
            "https://login.tailscale.com/admin/dns\n",
            "https://login.tailscale.com/admin/d\u{202e}ns",
            "vnc://192.0.2.2:5901",
            "vnc://127.0.0.1:5901/../x",
            "",
        ];
        for target in hostile {
            assert_eq!(shell_address(&Target::Url(target.into())).unwrap_err().code, E_IPC_DENIED, "{target:?}");
        }
    }

    #[test]
    fn windows_answers_above_32_mean_it_worked() {
        assert!(shell_answer(33).is_ok() && shell_answer(42).is_ok());
        for code in [-1, 0, 2, 5, 31, 32] {
            assert_eq!(shell_answer(code).unwrap_err().code, E_OPEN_FAILED, "{code}");
        }
        assert!(shell_answer(31).unwrap_err().message.contains("no program"));
    }

    // Only Windows can show this one, and it opens the default browser, so it runs only when asked for.
    #[cfg(windows)]
    #[test]
    #[ignore = "opens a web page in the default browser"]
    fn real_windows_opens_an_allowed_page() {
        open(&parse_target("https://login.tailscale.com/admin/machines").unwrap()).unwrap();
    }

    #[test]
    fn open_arguments_never_start_with_a_dash_except_the_bundle_flag() {
        assert_eq!(parse_target("https://login.tailscale.com/admin/dns").unwrap().args(), vec!["https://login.tailscale.com/admin/dns"]);
        assert_eq!(parse_target("io.tailscale.ipn.macos").unwrap().args(), vec!["-b", "io.tailscale.ipn.macos"]);
    }
}
