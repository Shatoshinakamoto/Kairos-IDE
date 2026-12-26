// The Windows half of daemon.rs (M13 section 8): `hello` over kairosd's named pipe,
// and the runtime that the coordinator's logon task runs. A child module of
// daemon.rs, which picks it with `#[path]`.
use super::{KairosServices, encode_control, hello_request, node_program, read_response, services_missing};
use crate::ksp::pipe::PipeStream;
use crate::lifecycle::support::Endpoint;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// For `Command::creation_flags`: no console window for a program this GUI app runs.
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct DeadlineReader<'a> {
    stream: &'a mut PipeStream,
    started: Instant,
    timeout: Duration,
}

impl DeadlineReader<'_> {
    fn left(&self) -> io::Result<Duration> {
        self.timeout.checked_sub(self.started.elapsed()).filter(|left| !left.is_zero()).ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "timeout"))
    }
}

impl Read for DeadlineReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.stream.set_read_timeout(Some(self.left()?))?;
        self.stream.read(buf)
    }
}

/// One `hello`, within one deadline. `connect` refuses a pipe that another account
/// owns, so the token never reaches it.
pub fn hello_exchange(socket: &Path, token: &str, timeout: Duration) -> io::Result<serde_json::Value> {
    let started = Instant::now();
    let mut stream = PipeStream::connect(socket, timeout)?;
    let mut reader = DeadlineReader { stream: &mut stream, started, timeout };
    let left = reader.left()?;
    reader.stream.set_write_timeout(Some(left))?;
    reader.stream.write_all(&encode_control(&hello_request(token)))?;
    read_response(&mut reader)
}

/// `kairos-services` of the runtime the coordinator's task names. The definition is
/// in this endpoint's own support folder (scripts/service-manager/schtasks.mjs), and
/// only a runtime inside that folder counts, so a drill never starts the user's kairosd.
pub fn installed_services(endpoint: &Endpoint) -> Result<KairosServices, String> {
    let runtime = std::fs::read_to_string(endpoint.layout.run.join("kairosd.task.xml"))
        .ok()
        .and_then(|text| runtime_named_by(&text))
        .filter(|rt| rt.starts_with(&endpoint.layout.runtime));
    runtime
        .map(|rt| KairosServices { node: node_program(&rt, "windows"), script: rt.join("bin").join("kairos-services.js") })
        .filter(|found| found.script.is_file())
        .ok_or_else(|| services_missing(endpoint, !tauri::is_dev()))
}

/// The runtime folder whose `kairosd\main.js` the task runs.
fn runtime_named_by(definition: &str) -> Option<PathBuf> {
    let main = definition.split('"').find(|part| part.ends_with(r"\kairosd\main.js"))?;
    let main = main.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&");
    Path::new(&main).parent()?.parent().map(Path::to_path_buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_runtime_is_read_from_the_task() {
        let task = r#"<Arguments>--headless "C:\A &amp; B\node.exe" "--env-file=C:\x" "C:\A &amp; B\runtime\cli-1\kairosd\main.js" "--support" "C:\A &amp; B"</Arguments>"#;
        assert_eq!(runtime_named_by(task), Some(PathBuf::from(r"C:\A & B\runtime\cli-1")));
        assert_eq!(runtime_named_by("<Task/>"), None);
    }

    #[test]
    fn a_missing_pipe_is_not_found_at_once() {
        let started = Instant::now();
        let error = hello_exchange(Path::new(r"\\.\pipe\kairos-ksp-none"), "t", Duration::from_secs(5)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}
