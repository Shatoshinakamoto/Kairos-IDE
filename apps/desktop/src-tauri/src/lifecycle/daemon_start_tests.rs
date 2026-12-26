// The order, the clock, the texts and the log of a start (KWB-13, KWB-16). Unlike the tests in
// daemon.rs these need no Unix socket: a stand-in answers `hello`, so they also run on Windows.
use super::*;
use crate::lifecycle::desktop_log::FILE;
use crate::lifecycle::staging::StageStep;
use crate::lifecycle::support::resolve_endpoint;
use std::cell::RefCell;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};

const KSP_TOKEN: &str = "a1b2c3d4e5f60718a1b2c3d4e5f60718a1b2c3d4e5f60718a1b2c3d4e5f60718";
const PTY_TOKEN: &str = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
const INSTALL_ID: &str = "0123456789abcdef0123456789abcdef";

/// A support folder of its own, resolved as on Windows, and removed at the end.
struct Support(Endpoint);

impl Support {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("kairos-start-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let at = dir.clone().into_os_string();
        Self(resolve_endpoint("windows", |key| (key == support::SUPPORT_ENV).then(|| at.clone()), dir))
    }

    /// What `kairos-services ensure` and then kairosd leave behind.
    fn set_up(&self) {
        fs::create_dir_all(&self.0.layout.run).unwrap();
        fs::write(&self.0.layout.install_id, INSTALL_ID).unwrap();
        fs::write(&self.0.layout.ksp_token, KSP_TOKEN).unwrap();
        fs::write(self.0.layout.run.join("pty.token"), PTY_TOKEN).unwrap();
    }

    fn log(&self) -> Vec<Value> {
        let text = fs::read_to_string(self.0.layout.logs.join(FILE)).unwrap_or_default();
        text.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }

    fn events(&self) -> Vec<String> {
        self.log().iter().map(|entry| entry["event"].as_str().unwrap().to_string()).collect()
    }
}

impl Drop for Support {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0.layout.support);
    }
}

/// A starter that runs `work` and answers with its result.
struct Helper<F: Fn() -> Result<(), String>>(F);

impl<F: Fn() -> Result<(), String>> Starter for Helper<F> {
    fn started_by(&self) -> StartedBy {
        StartedBy::KairosServices
    }
    fn start(&self) -> Result<(), String> {
        (self.0)()
    }
}

#[expect(clippy::unnecessary_wraps, reason = "what find_starter answers")]
fn helper(work: impl Fn() -> Result<(), String> + 'static) -> Result<Box<dyn Starter>, String> {
    Ok(Box::new(Helper(work)))
}

fn quick() -> Timings {
    Timings { first_hello: Duration::ZERO, poll_hello: Duration::ZERO, poll_interval: Duration::from_millis(5), deadline: Duration::from_millis(150) }
}

fn answer(state: &str) -> Probe {
    Probe::Accepted(json!({ "daemon_state": state }))
}

fn silent() -> Probe {
    Probe::Unreachable("no pipe".into())
}

#[test]
fn a_first_start_asks_the_pipe_that_the_helper_has_just_named() {
    let support = Support::new("pipe");
    let asked = RefCell::new(Vec::new());
    let id_file = support.0.layout.install_id.clone();
    let write_id = move || {
        fs::create_dir_all(id_file.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::write(&id_file, INSTALL_ID).map_err(|e| e.to_string())
    };
    // kairosd listens only on the full name, as it does on Windows.
    let hello = |endpoint: &Endpoint, _: Duration| {
        asked.borrow_mut().push(endpoint.socket.clone());
        if endpoint.socket.to_string_lossy().ends_with(INSTALL_ID) { answer("ready") } else { silent() }
    };
    let status = start_and_log(&support.0, || helper(write_id), quick(), hello);
    assert_eq!((status.state, status.started_by), (DaemonState::Ready, Some(StartedBy::KairosServices)), "{status:?}");
    assert_eq!(asked.borrow().len(), 2, "the old name once, then the new one: {asked:?}");
    assert_eq!(support.events(), ["start.begin", "start.helper", "start.end"]);
}

#[test]
fn copying_and_the_helper_do_not_use_up_the_time_kairosd_has() {
    let support = Support::new("clock");
    let slow = Duration::from_millis(200); // Each alone is longer than the deadline.
    let running = Arc::new(AtomicBool::new(false));
    let started = running.clone();
    let find = || {
        std::thread::sleep(slow);
        helper(move || {
            std::thread::sleep(slow);
            started.store(true, Ordering::SeqCst);
            Ok(())
        })
    };
    let hello = |_: &Endpoint, _: Duration| if running.load(Ordering::SeqCst) { answer("ready") } else { silent() };
    let status = start_and_log(&support.0, find, quick(), hello);
    assert_eq!(status.state, DaemonState::Ready, "{status:?}");
    assert!(status.elapsed_ms >= 400, "the time shown is the whole time: {status:?}");
    let log = support.log();
    assert!(log[1]["ms"].as_u64().unwrap() >= 200 && log[2]["ms"].as_u64().unwrap() >= 400, "{log:?}");
}

#[test]
fn a_kairosd_that_is_already_recovering_is_waited_for_and_never_started_again() {
    let support = Support::new("recovering");
    let asked = RefCell::new(0);
    let hello = |_: &Endpoint, _: Duration| {
        *asked.borrow_mut() += 1;
        answer(if *asked.borrow() < 4 { "recovering" } else { "ready" })
    };
    let status = start_and_log(&support.0, || panic!("nothing to start"), quick(), hello);
    let expected = if WAITS_FOR_READY { DaemonState::Ready } else { DaemonState::Recovering };
    assert_eq!((status.state, status.started_by), (expected, Some(StartedBy::AlreadyRunning)));
    // One that stays there is reported as it is, and the window asks again.
    let status = start_and_log(&support.0, || panic!("nothing to start"), quick(), |_, _| answer("recovering"));
    assert_eq!(status.state, DaemonState::Recovering);
}

#[test]
fn every_failure_is_logged_and_names_the_log() {
    let support = Support::new("failures");
    let log_path = support.0.layout.logs.join(FILE).display().to_string();
    let no_answer = start_and_log(&support.0, || helper(|| Ok(())), quick(), |_, _| silent());
    assert_eq!(support.events(), ["start.begin", "start.helper", "start.no_answer", "start.end"]);
    let failed_helper = start_and_log(&support.0, || helper(|| Err("it broke".into())), quick(), |_, _| silent());
    let nothing_to_start = start_and_log(&support.0, || Err("nothing here".into()), quick(), |_, _| silent());
    for (status, text) in [(&no_answer, "did not answer"), (&failed_helper, "it broke"), (&nothing_to_start, "nothing here")] {
        assert_eq!(status.state, DaemonState::Failed);
        let shown = status.remediation.as_deref().unwrap();
        assert!(shown.contains(text) && shown.ends_with(&format!(". The log is {log_path}.")), "{shown}");
    }
    let log = support.log();
    assert_eq!(log.iter().filter(|entry| entry["event"] == "start.end" && entry["state"] == "failed").count(), 3, "{log:?}");
    assert_eq!(log.iter().find(|entry| entry["ok"] == false).unwrap()["error"], "it broke");
    assert!(log.last().unwrap()["text"].as_str().unwrap().contains("nothing here"));
}

/// Retry, pressed while a start still runs, and a second window at the first start: both only wait.
#[test]
fn who_waited_for_a_start_that_failed_hears_its_reason_and_starts_nothing_again() {
    let ended = |state, why: &str| DaemonStatus { state, remediation: Some(why.into()), hello: None, started_by: None, elapsed_ms: 1 };
    let starts = OneAtATime::new();
    let (running, wait_for_start) = channel();
    let (go_on, wait_for_end) = channel::<()>();
    std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            starts.run(move || {
                running.send(()).unwrap();
                wait_for_end.recv().unwrap();
                ended(DaemonState::Failed, "the disk is full")
            })
        });
        wait_for_start.recv().unwrap();
        let asking = || starts.run(|| panic!("nobody may start it again"));
        let waiting = [scope.spawn(asking), scope.spawn(asking)];
        // Nothing tells that the two are waiting, so give them time to get there.
        std::thread::sleep(Duration::from_millis(500));
        go_on.send(()).unwrap();
        let first = first.join().unwrap();
        assert_eq!(first.remediation.as_deref(), Some("the disk is full"));
        for one in waiting {
            assert_eq!(one.join().unwrap(), first);
        }
    });
    // Retry after the failure is a new start, and so is every one after that.
    assert_eq!(starts.run(|| ended(DaemonState::Failed, "still full")).remediation.as_deref(), Some("still full"));
    assert_eq!(starts.run(|| ended(DaemonState::Ready, "")).state, DaemonState::Ready);
}

/// After five crashes kairosd writes a marker and ends. "Did not answer" would send nobody the right way.
#[test]
fn a_kairosd_that_is_locked_after_crashes_is_named_with_the_way_out() {
    let support = Support::new("crash-lock");
    support.set_up();
    let marker = support.0.layout.run.join("kairosd.fault");
    let written = |at: u64| {
        fs::write(&marker, "{}").unwrap();
        fs::File::options().write(true).open(&marker).unwrap().set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(at)).unwrap();
    };
    // The marker of an old lock that ended long ago means nothing.
    written(1_000);
    let old = start_and_log(&support.0, || helper(|| Ok(())), quick(), |_, _| silent());
    assert!(old.remediation.unwrap().contains("did not answer within"));
    // This start wrote it again.
    let locked = start_and_log(
        &support.0,
        || {
            written(2_000);
            helper(|| Ok(()))
        },
        quick(),
        |_, _| silent(),
    );
    let text = locked.remediation.unwrap();
    assert!(text.contains("crashed several times") && text.contains("kairosd.crash-count and press Retry."), "{text}");
    let seen: Vec<Value> = support.log().into_iter().filter(|entry| entry["event"] == "start.no_answer").map(|entry| entry["crash_lock"].clone()).collect();
    assert_eq!(seen, [json!(false), json!(true)]);
}

/// The security test of KWB-16 for this app: whatever another program says, no log and no text for
/// the window holds a token.
#[test]
fn no_token_reaches_the_log_or_the_window() {
    let support = Support::new("token");
    support.set_up();
    let leak = format!("{KSP_TOKEN}\n{PTY_TOKEN} {}", KSP_TOKEN.to_uppercase());
    let refused = {
        let leak = leak.clone();
        move |_: &Endpoint, _: Duration| Probe::Refused { code: "E_AUTH2".into(), message: leak.clone() }
    };
    let said = CommandFailure { what: "exit code: 1".into(), stdout: format!("{}\n", json!({ "ok": false, "error": leak })), stderr: leak.clone() };
    let from_helper = shown(&helper_said(&said));
    let silent_with_leak = |_: &Endpoint, _: Duration| Probe::Unreachable(leak.clone());
    let staged = staging_failed(StageStep::Verify, &format!("a.js: sha256 {KSP_TOKEN}, manifest says {PTY_TOKEN}"), &support.0.layout.runtime);
    let statuses = [
        start_and_log(&support.0, || panic!("answered"), quick(), refused),
        start_and_log(&support.0, || helper(move || Err(from_helper.clone())), quick(), silent_with_leak),
        start_and_log(&support.0, || helper(|| Ok(())), quick(), silent_with_leak),
        start_and_log(&support.0, || Err(staged), quick(), silent_with_leak),
        start_and_log(&support.0, || helper(|| Ok(())), quick(), |_, _| answer("ready")),
    ];
    let mut texts = vec![serde_json::to_string(&statuses).unwrap()];
    for entry in fs::read_dir(&support.0.layout.logs).unwrap().flatten() {
        texts.push(fs::read_to_string(entry.path()).unwrap());
    }
    assert!(texts.len() == 2 && texts[1].contains("[hidden]"), "{texts:?}");
    for text in texts {
        for token in [KSP_TOKEN, PTY_TOKEN] {
            assert!(!text.to_lowercase().contains(token), "{text}");
        }
    }
}

#[test]
fn the_helper_says_what_failed() {
    let failure = |stdout: &str, stderr: &str| CommandFailure { what: "exit code: 1".into(), stdout: stdout.into(), stderr: stderr.into() };
    let schtasks = r#"{"ok":false,"refused":false,"error":"schtasks /Create /TN x failed (1): ERROR: Access is denied."}"#;
    assert_eq!(helper_said(&failure(schtasks, "a warning")), "schtasks /Create /TN x failed (1): ERROR: Access is denied.");
    assert_eq!(helper_said(&failure("{\"ok\":false,\"refused\":true,\"reason\":\"not here\"}\n", "")), "not here");
    // Node itself failed, so there is no JSON: its text is passed on.
    assert_eq!(helper_said(&failure("", "Error: Cannot find module\n")), "exit code: 1: Error: Cannot find module");
    assert_eq!(helper_said(&failure("", "")), "exit code: 1");
    assert_eq!(shown("a\r\n\u{1b}[31mb\0  c"), "a [31mb c");
    assert!(shown(&"long ".repeat(1_000)).chars().count() <= SHOWN_LIMIT + 1);
}

#[test]
fn an_installed_app_never_talks_about_a_clone() {
    let support = Support::new("texts");
    let runtime = &support.0.layout.runtime;
    let mut texts = vec![services_missing(&support.0, true)];
    for step in [StageStep::Manifest, StageStep::Disk, StageStep::Copy, StageStep::Verify, StageStep::Signature, StageStep::Commit] {
        texts.push(staging_failed(step, "node/bin/node.exe: it is in use.", runtime));
    }
    for text in &texts {
        assert!(!text.contains("clone") && !text.contains("scripts/") && !text.contains("pnpm"), "{text}");
        assert!(text.contains("Install it again.") || text.contains("press Retry") || text.contains("Press Retry"), "{text}");
        assert!(!text.contains(".."), "{text}");
    }
    assert!(services_missing(&support.0, false).contains("--from-checkout"), "a development run still names the script");
}

#[test]
fn windows_runs_the_exe_of_the_staged_runtime() {
    let bin = Path::new("rt").join("node").join("bin");
    assert_eq!(node_program(Path::new("rt"), "windows"), bin.join("node.exe"));
    assert_eq!(node_program(Path::new("rt"), "linux"), bin.join("node"));
    assert_eq!(node_program(Path::new("rt"), "macos"), bin.join("node"));
    assert_eq!(HELPER_TIMEOUT.as_secs(), if cfg!(windows) { 60 } else { 10 });
}

/// A program that prints and then does not end: `sh` here, `cmd.exe` on Windows.
fn endless() -> Command {
    let mut command;
    if cfg!(windows) {
        command = Command::new("cmd.exe");
        command.args(["/d", "/c", "echo so far & ping -n 30 127.0.0.1 >nul"]);
    } else {
        command = Command::new("/bin/sh");
        command.args(["-c", "echo so far; exec sleep 30"]);
    }
    command
}

#[test]
fn a_command_that_hangs_is_ended_and_its_output_is_kept() {
    let began = Instant::now();
    let failure = run_bounded(endless(), Duration::from_millis(500)).unwrap_err().to_string();
    assert!(began.elapsed() < Duration::from_secs(10), "{:?}", began.elapsed());
    assert!(failure.contains("did not finish within 1 seconds") && failure.contains("so far"), "{failure}");
}

#[test]
fn a_program_that_is_missing_is_named() {
    let failure = run_bounded(Command::new("kairos-no-such-program"), Duration::from_secs(1)).unwrap_err().to_string();
    assert!(failure.starts_with("kairos-no-such-program did not start: "), "{failure}");
}

#[cfg(unix)]
#[test]
fn a_command_that_prints_much_neither_blocks_nor_fills_the_memory() {
    let mut command = Command::new("/bin/sh");
    command.args(["-c", "head -c 3000000 /dev/zero | tr '\\0' x; exit 3"]);
    let failure = run_bounded(command, Duration::from_secs(20)).unwrap_err();
    assert!(failure.what.contains('3'), "{}", failure.what);
    assert_eq!(failure.stdout.len(), Captured::KEPT);
}
