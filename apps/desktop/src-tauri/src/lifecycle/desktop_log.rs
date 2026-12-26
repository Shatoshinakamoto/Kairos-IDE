// The desktop app's own log, `<support>/logs/desktop.log` (KWB-16). A packaged Windows app has no
// console, so a start that failed left no trace outside the window. Now every start writes what it
// did: the copy of the services, the set-up helper, how long each took, and how it ended.
//
// Inputs: event names and fields from lifecycle/ (some hold text from other programs, such as the
// set-up helper). Output: one JSON object per line, readable with any editor. On Linux the web view's
// sandbox state goes into the same file (src/sandbox.rs).
// Trust boundary: the text of other programs. It is untrusted and leaves here cleaned.
// Security controls:
// - CWE-117: a line break or a control character in a value never starts a new line or changes how
//   the log looks: JSON escapes them, and `line` escapes the ones JSON allows.
// - CWE-532, NIST AU-9: callers pass no token and no environment. As a second net, `clean` removes
//   everything that has the shape of a Kairos token.
// - CWE-400: a value, a line and the file have a size limit; one old file is kept.
// Dependencies: std and serde_json, which this crate has already.
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

/// The file's name in the logs folder. The older one is `desktop.log.1`.
pub const FILE: &str = "desktop.log";
/// A start writes about five short lines, so this is thousands of starts.
const LIMIT_BYTES: u64 = 1_000_000;
/// The longest text one field may hold, in characters.
const TEXT_LIMIT: usize = 2_000;
/// Both service tokens are 64 hex characters (`readOrCreateSecret(path, 32)` in services/kairosd/src/files.ts).
const SECRET_HEX: usize = 64;
/// What stands in for a removed secret.
const HIDDEN: &str = "[hidden]";

/// Where this support folder's desktop log is, for messages that name it.
pub fn path_in(logs: &Path) -> PathBuf {
    logs.join(FILE)
}

/// Appends one event. `fields` is a JSON object; anything else is ignored.
/// Best effort: a start never fails or waits because the log cannot be written.
/// Security: every text in `fields` passes `clean`, whoever made it (CWE-532).
pub fn record(logs: &Path, event: &str, fields: Value) {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64);
    let _ = append(&path_in(logs), &line(now, event, fields), LIMIT_BYTES);
}

/// Writes a crash of the app itself to the log, for example when the web view cannot start, and then lets it
/// end as it would have. A Windows release build has no console, so without this it ends without a word.
/// Call it once, first thing in `run`.
pub fn record_crashes(logs: PathBuf) {
    let usual = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        record(&logs, "app.crash", json!({ "text": info.to_string() }));
        usual(info);
    }));
}

/// One log line, without its line break.
fn line(now_ms: u64, event: &str, fields: Value) -> String {
    let mut entry = Map::new();
    entry.insert("t".into(), json!(utc(now_ms)));
    entry.insert("pid".into(), json!(std::process::id()));
    entry.insert("event".into(), json!(event));
    if let Value::Object(fields) = fields {
        entry.extend(fields.into_iter().map(|(name, value)| (name, clean_value(value))));
    }
    // SECURITY: JSON escapes line breaks and the other characters below 0x20. DEL, the C1 controls, the
    // Unicode line breaks and the marks that turn text around are legal in JSON, so escape them too (CWE-117).
    let mut out = String::new();
    for c in Value::Object(entry).to_string().chars() {
        if c.is_control() || matches!(c, '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}') {
            out.push_str(&format!("\\u{:04x}", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

fn clean_value(value: Value) -> Value {
    match value {
        Value::String(text) => Value::String(clean(&text, TEXT_LIMIT)),
        Value::Array(items) => items.into_iter().map(clean_value).collect(),
        Value::Object(fields) => Value::Object(fields.into_iter().map(|(name, value)| (name, clean_value(value))).collect()),
        other => other,
    }
}

/// `text` without anything shaped like a Kairos token, at most `limit` characters long.
/// It is for the log and for text of another program that the window shows.
/// Security: 64 or more hex characters in a row are replaced whole (CWE-532). A SHA-256 sum has the
/// same shape and is hidden with them: a lost checksum is better than a kept token.
pub fn clean(text: &str, limit: usize) -> String {
    let mut out = String::new();
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut String| {
        out.push_str(if run.len() >= SECRET_HEX { HIDDEN } else { run.as_str() });
        run.clear();
    };
    for c in text.chars() {
        if c.is_ascii_hexdigit() {
            run.push(c);
        } else {
            flush(&mut run, &mut out);
            out.push(c);
        }
    }
    flush(&mut run, &mut out);
    // Cut only now: a cut in the middle of a token would leave a part of it that no longer has its shape.
    if out.chars().count() > limit {
        out = out.chars().take(limit).chain("…".chars()).collect();
    }
    out
}

/// Appends `line`, and first moves a full file aside to `<path>.1`, over the older one.
fn append(path: &Path, line: &str, limit: u64) -> io::Result<()> {
    // Two windows can start at once; one lock keeps their lines and the move apart. The app runs once per user.
    static WRITING: Mutex<()> = Mutex::new(());
    let _one = WRITING.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let bytes = format!("{line}\n");
    if let Some(folder) = path.parent() {
        create_private(folder)?;
    }
    let size = fs::metadata(path).map_or(0, |info| info.len());
    if size > 0 && size + bytes.len() as u64 > limit {
        let mut old = path.as_os_str().to_owned();
        old.push(".1");
        // Windows refuses while a viewer has the file open. The log then grows until it can move, as kairosd's does.
        let _ = fs::rename(path, PathBuf::from(old));
    }
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true);
    // SECURITY: only this user can read the log (CWE-732). On Windows the folder's access list does this.
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(bytes.as_bytes())
}

/// Creates the logs folder when the app gets here before kairosd, which refuses one that others can read.
fn create_private(folder: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder)
}

/// Milliseconds since 1970 as `2026-12-26T12:34:56.789Z`, the form kairosd's log uses, so the two can be compared.
fn utc(ms: u64) -> String {
    let (days, of_day) = (ms / 86_400_000, ms % 86_400_000);
    // Howard Hinnant's days-to-date method: years start on 1 March, so a leap day is a year's last day.
    let shifted = days + 719_468;
    let era = shifted / 146_097;
    let day_of_era = shifted % 146_097;
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_from_march = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_from_march + 2) / 5 + 1;
    let month = if month_from_march < 10 { month_from_march + 3 } else { month_from_march - 9 };
    let year = year_of_era + era * 400 + u64::from(month <= 2);
    let (hours, minutes, seconds) = (of_day / 3_600_000, of_day / 60_000 % 60, of_day / 1_000 % 60);
    format!("{year:04}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{:03}Z", of_day % 1_000)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn temp(name: &str) -> Dir {
        let dir = std::env::temp_dir().join(format!("kairos-desktop-log-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        Dir(dir)
    }

    #[test]
    fn times_are_utc_and_know_leap_years() {
        assert_eq!(utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(utc(951_782_399_999), "2000-02-28T23:59:59.999Z");
        assert_eq!(utc(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(utc(1_798_761_600_000), "2027-01-01T00:00:00.000Z");
        assert_eq!(utc(1_798_288_496_789), "2026-12-26T12:34:56.789Z");
    }

    #[test]
    fn a_line_has_the_time_the_event_and_the_fields() {
        let entry: Value = serde_json::from_str(&line(0, "start.end", json!({ "state": "ready", "ms": 12 }))).unwrap();
        assert_eq!(entry, json!({ "t": "1970-01-01T00:00:00.000Z", "pid": std::process::id(), "event": "start.end", "state": "ready", "ms": 12 }));
    }

    #[test]
    fn hostile_text_stays_on_one_line_and_is_read_back_unchanged() {
        // A line break that would forge an entry, a screen escape, DEL, a C1 control, Unicode's line breaks and right-to-left.
        let hostile = "a\r\n{\"event\":\"start.end\",\"state\":\"ready\"}\u{1b}[2J\u{7f}\u{9b}2J\u{2028}\u{2029}\u{202e}\u{2066}\"\\\0b";
        let written = line(0, "start.helper", json!({ "error": hostile }));
        assert!(written.chars().all(|c| (' '..='~').contains(&c)), "{written:?}");
        let entry: Value = serde_json::from_str(&written).unwrap();
        assert_eq!(entry["error"], hostile);
        assert_eq!(entry["event"], "start.helper");
    }

    #[test]
    fn a_token_never_reaches_a_line() {
        let nested = json!({ "error": format!("open {TOKEN} x"), "list": [TOKEN, { "in": TOKEN.to_uppercase() }], "ms": 1 });
        let written = line(0, "start.helper", nested);
        assert!(!written.to_lowercase().contains(TOKEN), "{written}");
        assert_eq!(written.matches(HIDDEN).count(), 3, "{written}");
    }

    #[test]
    fn clean_hides_only_the_shape_of_a_token_and_cuts_afterwards() {
        assert_eq!(clean(&format!("x{TOKEN}"), 99), "x[hidden]");
        assert_eq!(clean(&format!("{TOKEN}{TOKEN}"), 99), "[hidden]", "a longer run is hidden whole");
        assert_eq!(clean(&TOKEN[1..], 99), &TOKEN[1..], "a commit or an install id stays");
        assert_eq!(clean("0.1.0-dev.12+aaaaaaaaaaaa", 99), "0.1.0-dev.12+aaaaaaaaaaaa");
        // The cut falls inside the token: no part of it is left.
        assert_eq!(clean(&format!("ab {TOKEN}"), 8), "ab [hidd…");
        assert_eq!(clean("äöü€", 3), "äöü…");
        assert_eq!(clean("äöü", 3), "äöü");
    }

    #[test]
    fn a_long_text_is_cut_so_one_event_cannot_fill_the_disk() {
        let written = line(0, "start.helper", json!({ "error": "z".repeat(5_000_000) }));
        assert!(written.len() < TEXT_LIMIT + 200, "{}", written.len());
    }

    #[test]
    fn at_the_limit_one_old_file_is_kept() {
        let dir = temp("limit");
        let path = dir.0.join("logs").join(FILE);
        for n in 0..30 {
            append(&path, &format!("line {n:04}"), 100).unwrap(); // 10 bytes each with its line break
        }
        let mut names: Vec<_> = fs::read_dir(path.parent().unwrap()).unwrap().flatten().map(|entry| entry.file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, [FILE, "desktop.log.1"]);
        let read = |name: &str| fs::read_to_string(path.with_file_name(name)).unwrap();
        assert!(read(FILE).len() <= 100 && read("desktop.log.1").len() <= 100);
        assert!(read("desktop.log.1").starts_with("line 0010\n") && read(FILE).ends_with("line 0029\n"), "the newest lines stay");
    }

    #[test]
    fn a_log_that_cannot_be_written_is_no_error() {
        let dir = temp("blocked");
        fs::create_dir_all(&dir.0).unwrap();
        fs::write(dir.0.join("logs"), "a file where the folder should be").unwrap();
        record(&dir.0.join("logs"), "start.begin", json!({}));
        assert_eq!(fs::read_to_string(dir.0.join("logs")).unwrap(), "a file where the folder should be");
    }

    #[test]
    fn a_crash_of_the_app_is_written_down_without_a_token() {
        let dir = temp("crash");
        let logs = dir.0.join("logs");
        record_crashes(logs.clone());
        let crashed = std::thread::spawn(|| panic!("no web view\n{TOKEN}")).join();
        let _ = std::panic::take_hook(); // Back to the standard one for the other tests.
        assert!(crashed.is_err(), "the crash itself is not hidden");
        let text = fs::read_to_string(path_in(&logs)).unwrap();
        // Another test may crash on purpose at the same moment, so look for this one.
        let entry = text.lines().map(|line| serde_json::from_str::<Value>(line).unwrap()).find(|entry| entry["text"].as_str().unwrap().contains("no web view"));
        assert_eq!(entry.unwrap()["event"], "app.crash");
        assert!(!text.contains(TOKEN), "{text}");
    }

    #[cfg(unix)]
    #[test]
    fn the_folder_and_the_file_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp("private");
        let logs = dir.0.join("logs");
        record(&logs, "start.begin", json!({ "reason": "x" }));
        assert_eq!(fs::metadata(&logs).unwrap().permissions().mode() & 0o777, 0o700, "kairosd refuses any other mode");
        assert_eq!(fs::metadata(path_in(&logs)).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
