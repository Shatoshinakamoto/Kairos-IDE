use super::{log_file_of, loggable, record_start_failure, version_line};

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(ToString::to_string).collect()
}

#[test]
fn prints_the_crate_version() {
    assert_eq!(version_line(), "kairos-pty 0.0.0");
}

#[test]
fn a_failed_start_leaves_one_line_in_the_log_file() {
    let path = std::env::temp_dir().join(format!("kpty-start-{}.log", crate::util::random_uuid()));
    let file = path.to_string_lossy().into_owned();
    let token = "0123456789abcdef".repeat(4);
    record_start_failure(Some(file), 12, &format!("unknown flag --x{token}\r\n{{\"event\":\"forged\"}}\u{1b}[2J"));
    let text = std::fs::read_to_string(&path).unwrap();
    std::fs::remove_file(&path).unwrap();
    assert_eq!(text.lines().count(), 1, "{text}");
    assert!(!text.contains(&token) && !text.contains('\u{1b}'), "{text}");
    let line: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!((line["event"].as_str(), line["code"].as_i64()), (Some("startup_failed"), Some(12)));
    assert!(line["message"].as_str().unwrap().starts_with("unknown flag --x[hidden]\r\n"));
}

#[test]
fn a_log_that_cannot_be_written_stops_nothing() {
    record_start_failure(None, 11, "token file unreadable");
    record_start_failure(Some(std::env::temp_dir().to_string_lossy().into_owned()), 11, "token file unreadable");
}

#[test]
fn a_message_is_cut_after_the_token_is_hidden() {
    let token = "a1".repeat(32);
    assert_eq!(loggable(&token), "[hidden]");
    assert_eq!(loggable(&token[1..]), token[1..], "63 characters are no token");
    let long = loggable(&format!("{}{}{}", "x".repeat(290), token, "y".repeat(500)));
    assert_eq!(long, format!("{}[hidden]yy", "x".repeat(290)));
    assert_eq!(loggable("a \u{fc}nicode name "), "a \u{fc}nicode name ");
    assert_eq!(loggable(""), "");
}

#[test]
fn the_log_file_is_found_on_a_refused_command_line() {
    assert_eq!(log_file_of(&args(&["--new-flag", "--log-file", "/l/k.log", "--model", "none"])), Some("/l/k.log".into()));
    assert_eq!(log_file_of(&args(&["--log-file"])), None);
    assert_eq!(log_file_of(&args(&["--log-file", "--model", "none"])), None);
    assert_eq!(log_file_of(&args(&["--model", "none"])), None);
}
