// kairos-pty, portable-pty candidate (M2, KAI-019). Exit codes follow M2 section 3.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]
mod config;
#[cfg(unix)]
mod fdlimit;
mod frame;
mod host;
mod ids;
mod keeper;
mod limits;
#[cfg(windows)]
mod listen_windows;
mod log;
mod model;
mod msg;
mod net;
#[cfg(windows)]
mod pipe_windows;
mod procs;
#[cfg_attr(windows, path = "pty_windows.rs")]
mod pty;
mod pty_shared;
mod queue;
mod record;
mod ring;
mod schema;
mod util;
#[cfg(windows)]
mod win32;
#[cfg(any(windows, test))]
mod win_command;

use config::{EXIT_INTERNAL, EXIT_INVALID_CONFIG, EXIT_TOKEN_UNREADABLE};
use serde_json::json;
use std::sync::Arc;

fn version_line() -> String {
    format!("kairos-pty {}", env!("CARGO_PKG_VERSION"))
}

/// Ends a start that failed, with the reason on stderr and in the log file. A Windows task
/// has no stderr, so without the log nobody would ever see it (KWB-16).
fn die(log_file: Option<String>, code: i32, message: &str) -> ! {
    eprintln!("kairos-pty: {message}");
    record_start_failure(log_file, code, message);
    std::process::exit(code);
}

/// Adds `startup_failed` to the log file, when there is one. Best effort: a log that cannot
/// be written must not change the exit code, which kairosd and the service manager read.
fn record_start_failure(log_file: Option<String>, code: i32, message: &str) {
    // Without a file `Log` writes to stderr, which has the message already.
    if log_file.is_none() {
        return;
    }
    if let Ok(log) = log::Log::new(log_file) {
        log.write("startup_failed", json!({ "code": code, "message": loggable(message) }));
    }
}

/// The part of a message the log keeps: 300 characters, as for a panic. SECURITY: a refused command
/// line is quoted here, so 64 or more hex characters in a row, the shape of the token, are hidden
/// (CWE-532). JSON escapes line breaks and control characters, so it stays one line (CWE-117).
fn loggable(message: &str) -> String {
    let mut kept = String::new();
    let mut run = String::new();
    // The added space ends a run at the end of the message; `pop` takes it off again.
    for c in message.chars().chain([' ']) {
        if c.is_ascii_hexdigit() {
            run.push(c);
            continue;
        }
        kept.push_str(if run.len() >= 64 { "[hidden]" } else { &run });
        run.clear();
        kept.push(c);
    }
    kept.pop();
    kept.chars().take(300).collect()
}

/// The value of `--log-file` on a command line that `config::parse` refused. SECURITY: it comes from
/// the same caller as every other flag, so using it here gives nobody a new right.
fn log_file_of(args: &[String]) -> Option<String> {
    let at = args.iter().position(|arg| arg == "--log-file")?;
    args.get(at + 1).filter(|value| !value.starts_with("--")).cloned()
}

/// Blocks SIGTERM, SIGINT, and SIGHUP in every thread and waits for them on one
/// thread, which turns each into the drain path (M2 section 6.1). Children reset
/// the mask before exec, in std's spawn and in the PTY pre_exec.
#[cfg(unix)]
fn block_stop_signals() -> libc::sigset_t {
    // SAFETY: sigset_t is plain data, initialized by sigemptyset before use, and
    // the mask is set before any other thread exists.
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&raw mut set);
        for signal in [libc::SIGTERM, libc::SIGINT, libc::SIGHUP] {
            libc::sigaddset(&raw mut set, signal);
        }
        libc::pthread_sigmask(libc::SIG_BLOCK, &raw const set, std::ptr::null_mut());
        set
    }
}

#[cfg(unix)]
fn wait_stop_signals(set: libc::sigset_t, tx: msg::Tx) {
    let _ = std::thread::Builder::new().name("kpty-signals".into()).spawn(move || {
        loop {
            let mut signal: libc::c_int = 0;
            // SAFETY: `set` is a valid sigset and `signal` a valid out pointer.
            if unsafe { libc::sigwait(&raw const set, &raw mut signal) } != 0 {
                continue;
            }
            let name = match signal {
                libc::SIGTERM => "SIGTERM",
                libc::SIGINT => "SIGINT",
                _ => "SIGHUP",
            };
            if tx.send(msg::Msg::OsStop(name)).is_err() {
                return;
            }
        }
    });
}

fn main() {
    // The session keeper runs from this binary before any host setup (keeper.rs).
    let raw: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    if raw.first().is_some_and(|a| a == keeper::FLAG) {
        keeper::main(&raw);
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args[0] == "--version" {
        println!("{}", version_line());
        return;
    }
    let config = config::parse(&args).unwrap_or_else(|e| die(log_file_of(&args), EXIT_INVALID_CONFIG, &e));
    let log_file = || config.log_file.clone();
    let token = std::fs::read_to_string(&config.token_file).unwrap_or_else(|_| die(log_file(), EXIT_TOKEN_UNREADABLE, "token file unreadable"));
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        die(log_file(), EXIT_TOKEN_UNREADABLE, "token file must hold 64 lowercase hex characters and no newline");
    }
    let log = Arc::new(log::Log::new(log_file()).unwrap_or_else(|_| die(None, EXIT_INVALID_CONFIG, "log file unwritable")));
    // M2-C19 applies to node-pty; this host has no single-thread PTY library to guard (GATES.md G15).
    log.write("pty_thread_guard", json!({ "enabled": false, "library": "portable-pty" }));
    // KAI-166: room for every session's descriptors before anything else is opened (fdlimit.rs).
    #[cfg(unix)]
    match fdlimit::raise() {
        Ok(r) => log.write("open_file_limit", json!({ "before": r.before, "after": r.after, "hard": r.hard })),
        Err(errno) => log.write("open_file_limit", json!({ "error": errno })),
    }
    let panic_log = log.clone();
    std::panic::set_hook(Box::new(move |info| {
        let message: String = info.to_string().chars().take(300).collect();
        panic_log.write("internal_error", json!({ "message": message }));
        std::process::exit(EXIT_INTERNAL);
    }));
    let schemas = schema::Schemas::load().unwrap_or_else(|e| die(log_file(), EXIT_INTERNAL, &e));
    #[cfg(unix)]
    let stop_set = block_stop_signals();
    let (tx, rx) = std::sync::mpsc::channel();
    let mut host = host::Host::new(config, token, log.clone(), schemas, tx.clone());
    if let Err(code) = host.listen() {
        let message = if code == config::EXIT_ENDPOINT_SERVED { "another host serves the endpoint" } else { "the endpoint cannot be served" };
        log.write("startup_failed", json!({ "code": code, "message": message }));
        std::process::exit(code);
    }
    #[cfg(unix)]
    wait_stop_signals(stop_set, tx);
    #[cfg(windows)]
    win32::wait_stop_events(tx);
    host.run(rx);
}

#[cfg(test)]
#[path = "tests/main.test.rs"]
mod tests;
