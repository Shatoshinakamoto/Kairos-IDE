// Stages the daemon payload into <support>/runtime/<version>/ (M13 section 7,
// rules U2 and U3). Staging is all or nothing: every failure removes its own
// .staging-<id> folder and leaves every existing version untouched, so the
// daemons keep running on the old one (KAI-008 R5, M13-C7). Ported from
// `apps/desktop/src/main/runtime-staging.ts`; the numbered fault tests below are the
// 11 tests of `conformance/test/packaging/staging.test.mjs`.
//
// Windows and the checks for hostile input came with KWB-12, see docs/fork/features/staging.md.
//   In:   the payload folder of the installed app with its manifest.json, and the support folder.
//   Out:  <support>/runtime/<version>/, and <support>/staging.lock, an empty file that only one
//         start at a time holds.
//   Trust boundary: manifest.json is data. Nothing in it is used before `parse_manifest` accepted it.
//   Controls: an allow list for every path (CWE-22), sizes that cannot overflow (CWE-190), limits for
//         the list (CWE-400), no links in the payload or at the target (CWE-59), size and SHA-256 of
//         every copied file (CWE-354, NIST SI-7), one start at a time (CWE-362).
//   The hashes find damage and mix-ups. They are no signature: whoever can change the payload can
//   change its manifest too.
use std::cell::Cell;
use std::collections::HashSet;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

#[cfg(windows)]
#[path = "staging_windows.rs"]
mod windows;

#[cfg(windows)]
use windows::flush;
#[cfg(windows)]
pub use windows::free_bytes;

/// The real payload has under 3,000 files and a manifest of 0.6 MB. The limits stop a broken or hostile
/// one from filling the memory (CWE-400).
const MAX_FILES: usize = 20_000;
const MAX_MANIFEST_BYTES: u64 = 8 << 20;
/// Together with the folder of a Windows account this stays under the 260 characters that some programs
/// still stop at. The payload's maker checks the same number.
const MAX_PATH_CHARS: usize = 140;
const MAX_VERSION_CHARS: usize = 64;
/// SECURITY: the allow list for names is ASCII letters, digits and these signs, all of which Windows
/// takes in a file name. `/` separates the parts of a path; `\` and `:` are missing on purpose (CWE-22).
/// ASCII only, because two different spellings of `é` can be one file.
const NAME_SIGNS: &str = " !#$%&'()+,-.;=@[]^_`{}~";

/// How long one start waits in all, first for its files and once more for the final rename, while
/// another program holds a file open.
const RETRY_TOTAL: Duration = Duration::from_secs(10);
const RETRY_FIRST: Duration = Duration::from_millis(20);
const RETRY_LAST: Duration = Duration::from_millis(500);
/// ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION: what Windows answers while a virus
/// scanner or the search indexer reads a file that was just written.
const HELD_BY_ANOTHER: [i32; 3] = [5, 32, 33];

/// How long a start waits for another one that is copying the same payload.
const LOCK_TOTAL: Duration = Duration::from_mins(3);
const LOCK_POLL: Duration = Duration::from_millis(250);

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct ManifestFile {
    pub path: String,
    pub sha256: String,
    pub bytes: u64,
    /// `st_mode` in octal, file type included, as `stat.mode.toString(8)` writes it ("100755").
    /// Always "100644" in a Windows payload, and not compared there.
    pub mode: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Manifest {
    pub version: String,
    pub files: Vec<ManifestFile>,
    /// Written by `scripts/cli-runtime.mjs` for a real runtime; the stub payload has none.
    #[serde(default)]
    pub source_commit: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StageStep {
    Manifest,
    Disk,
    Copy,
    Verify,
    Signature,
    Commit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum StageResult {
    Present { version: String, rt: PathBuf },
    Staged { version: String, rt: PathBuf, removed_stale: Vec<String> },
    Failed { version: Option<String>, step: StageStep, error: String },
}

/// Test seams for fault injection (M13-C7). Production uses `NoHooks`.
pub trait StageHooks {
    fn free_bytes(&self, dir: &Path) -> io::Result<u64> {
        free_bytes(dir)
    }
    /// Copies one file. `fs::copy` keeps the source mode, so a payload that
    /// lost spawn-helper's exec bit fails the mode check instead of being fixed.
    fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::copy(from, to).map(|_| ())
    }
    fn after_copy(&self, _staged: &Path, _file: &ManifestFile) -> io::Result<()> {
        Ok(())
    }
    fn verify_signature(&self, file: &Path) -> Result<(), String> {
        verify_signature(file)
    }
    /// Writes one staged file through to the disk.
    fn flush(&self, file: &Path) -> io::Result<()> {
        flush(file)
    }
    /// The commit point, and moving a damaged copy out of the way before it.
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::rename(from, to)
    }
    /// Every wait goes through here, so a test of the retries takes no time.
    fn sleep(&self, time: Duration) {
        std::thread::sleep(time);
    }
}

pub struct NoHooks;
impl StageHooks for NoHooks {}

pub struct StageOptions<'a> {
    pub payload_dir: &'a Path,
    pub support: &'a Path,
    /// `std::env::consts::OS` in production; tests pick the platform.
    pub os: &'a str,
    pub hooks: &'a dyn StageHooks,
}

struct StageError(StageStep, String);

/// True when `<payload>/manifest.json` names a real runtime: `source_commit`
/// is present, as `scripts/cli-runtime.mjs` writes. The stub payload has none.
pub fn is_real_runtime_payload(payload_dir: &Path) -> bool {
    read_manifest(payload_dir).is_ok_and(|(_, manifest)| manifest.source_commit.is_some_and(|commit| !commit.is_empty()))
}

/// The text of `<dir>/manifest.json` and what it says, or why it is refused.
fn read_manifest(dir: &Path) -> Result<(String, Manifest), String> {
    let mut text = String::new();
    // SECURITY: reads one byte more than allowed and stops, however long the file is (CWE-400).
    fs::File::open(dir.join("manifest.json"))
        .and_then(|file| file.take(MAX_MANIFEST_BYTES + 1).read_to_string(&mut text))
        .map_err(|e| format!("manifest.json: {e}"))?;
    if text.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(format!("manifest.json is larger than {MAX_MANIFEST_BYTES} bytes"));
    }
    let manifest = parse_manifest(&text)?;
    Ok((text, manifest))
}

/// Reads a manifest and refuses it as a whole when one entry breaks the rules. The rules are the same on
/// every system, so a payload that works on one cannot do harm on another.
///
/// SECURITY: every path that comes out of here stays inside the folder it is joined to, on Unix and on
/// Windows (CWE-22), names one file only once (CWE-178), and the sizes can be added up (CWE-190).
pub fn parse_manifest(text: &str) -> Result<Manifest, String> {
    let manifest: Manifest = serde_json::from_str(text).map_err(|e| format!("manifest.json is not a manifest: {e}"))?;
    // The version becomes a folder name next to `.staging-<id>`, so it must not start with a dot.
    let safe_version = manifest.version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '-'))
        && !manifest.version.starts_with('.')
        && manifest.version.len() <= MAX_VERSION_CHARS
        && name_problem(&manifest.version).is_none();
    if !safe_version || manifest.files.is_empty() {
        return Err("manifest.json lacks a safe version or a file list".into());
    }
    if manifest.files.len() > MAX_FILES {
        return Err(format!("manifest.json lists {} files, more than {MAX_FILES}", manifest.files.len()));
    }
    let mut seen = HashSet::with_capacity(manifest.files.len());
    for file in &manifest.files {
        let hex = file.sha256.len() == 64 && file.sha256.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'));
        let octal = (1..=6).contains(&file.mode.len()) && file.mode.chars().all(|c| matches!(c, '0'..='7'));
        let problem = path_problem(&file.path)
            .or_else(|| (!hex).then_some("no SHA-256 in lower case"))
            .or_else(|| (!octal).then_some("no octal mode"))
            // SECURITY: Windows and macOS see `A` and `a` as one file, so the second would replace the first.
            .or_else(|| (!seen.insert(file.path.to_ascii_lowercase())).then_some("the same path twice, apart from upper and lower case"));
        if let Some(problem) = problem {
            // `{:?}` escapes control characters; a long path is cut, because this text ends in a log (CWE-117).
            let shown: String = file.path.chars().take(MAX_PATH_CHARS).collect();
            return Err(format!("manifest.json has an unsafe entry: {shown:?}: {problem}"));
        }
    }
    needed_bytes(&manifest).ok_or("manifest.json lists sizes that are too large to add up")?;
    Ok(manifest)
}

/// Free space to ask for, twice the payload, or None when the sum does not fit into 64 bits.
fn needed_bytes(manifest: &Manifest) -> Option<u64> {
    // SECURITY: checked, because a sum that wraps round to a small number would pass the disk check (CWE-190).
    manifest.files.iter().try_fold(0u64, |sum, file| sum.checked_add(file.bytes))?.checked_mul(2)
}

/// Why `path` is no path of a payload file, or None. The caller may join an accepted path to a folder.
fn path_problem(path: &str) -> Option<&'static str> {
    if path.len() > MAX_PATH_CHARS {
        return Some("too long");
    }
    // The payload's own manifest is written last, from the text that was checked.
    if path.eq_ignore_ascii_case("manifest.json") {
        return Some("the manifest cannot list itself");
    }
    // A leading, doubled or trailing `/` leaves an empty part, so an absolute path is refused here too.
    path.split('/').find_map(name_problem)
}

/// Why `name` cannot be one file or folder name on every system, or None.
fn name_problem(name: &str) -> Option<&'static str> {
    if matches!(name, "" | "." | "..") {
        return Some("an empty part, \".\" or \"..\"");
    }
    // SECURITY: an allow list. It leaves out `\` and `:`, so no drive letter, network share or
    // alternate data stream (`file:stream`) can appear, and no control character or wildcard.
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || NAME_SIGNS.contains(c)) {
        return Some("a character that is not allowed");
    }
    // Windows drops these silently, so `a.js.` would be `a.js`.
    if name.ends_with(['.', ' ']) {
        return Some("a part that ends with a dot or a space");
    }
    // Windows opens a device for these names, also with an ending: `nul.js` is `NUL`.
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    let numbered = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")).is_some_and(|rest| rest.len() == 1 && rest.as_bytes()[0].is_ascii_digit());
    (numbered || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$")).then_some("a device name of Windows")
}

/// Copies the payload to `<support>/runtime/<version>/`, unless a complete copy is there.
///
/// The caller may run it at any time and as often as it likes. Starts in other processes wait for each
/// other (see `only_start`). The result names the step that failed; the text is for the window and the log.
pub fn stage_runtime(options: &StageOptions<'_>) -> StageResult {
    // SECURITY: a link in place of the payload would lead to files that did not come with the app (CWE-59).
    let read = if is_real_dir(options.payload_dir) {
        read_manifest(options.payload_dir)
    } else {
        Err(format!("{} is not a folder, or only a link to one", options.payload_dir.display()))
    };
    let (text, manifest) = match read {
        Ok(read) => read,
        Err(error) => return StageResult::Failed { version: None, step: StageStep::Manifest, error },
    };
    let version = manifest.version.clone();
    let runtime_dir = options.support.join("runtime");
    let rt = runtime_dir.join(&version);
    if is_complete(&rt) {
        return StageResult::Present { version, rt };
    }
    stage_alone(options, &manifest, &text, &runtime_dir, &rt).unwrap_or_else(|StageError(step, error)| StageResult::Failed {
        version: Some(version),
        step,
        error,
    })
}

/// Everything that writes, behind the lock that only one start holds.
fn stage_alone(options: &StageOptions<'_>, manifest: &Manifest, text: &str, runtime_dir: &Path, rt: &Path) -> Result<StageResult, StageError> {
    let copy_error = |e: String| StageError(StageStep::Copy, e);
    fs::create_dir_all(runtime_dir).map_err(|e| copy_error(format!("{}: {e}", runtime_dir.display())))?;
    // SECURITY: below, whole folders in here are deleted and replaced, so it must not lead anywhere else (CWE-59).
    if !is_real_dir(runtime_dir) {
        return Err(copy_error(format!("{} is a link; it must be a folder of its own", runtime_dir.display())));
    }
    let retry = Retry::new(options);
    let _lock = only_start(options, &retry).map_err(copy_error)?;
    if is_complete(rt) {
        // The start that held the lock before this one has finished the work.
        return Ok(StageResult::Present { version: manifest.version.clone(), rt: rt.to_path_buf() });
    }
    // Left-overs from earlier crashes go first: each is as large as the payload, and the space may be short.
    let mut removed_stale = remove_stale(runtime_dir);
    let staging = runtime_dir.join(format!(".staging-{}", staging_id()));
    let version = manifest.version.clone();
    let rt_path = rt.to_path_buf();
    match stage_into(options, manifest, text, &staging, &retry).and_then(|()| commit(options, &staging, rt)) {
        Ok(()) => {
            // The damaged copy that `commit` moved out of the way.
            removed_stale.extend(remove_stale(runtime_dir));
            Ok(StageResult::Staged { version, rt: rt_path, removed_stale })
        }
        Err(error) => {
            // If a scanner still holds a file, the next start removes the rest.
            let _ = retry.run(|| fs::remove_dir_all(&staging));
            // Another starter won the race; its copy is complete and immutable.
            if is_complete(rt) { Ok(StageResult::Present { version, rt: rt_path }) } else { Err(error) }
        }
    }
}

/// Steps 1 to 5: fills `staging` with a verified copy that is written through to the disk.
fn stage_into(options: &StageOptions<'_>, manifest: &Manifest, text: &str, staging: &Path, retry: &Retry<'_>) -> Result<(), StageError> {
    let hooks = options.hooks;
    let runtime_dir = staging.parent().unwrap_or(staging);
    // 1. Free space for twice the payload.
    // `parse_manifest` has refused a sum that does not fit; no disk has u64::MAX bytes free.
    let needed = needed_bytes(manifest).unwrap_or(u64::MAX);
    let free = hooks.free_bytes(runtime_dir).map_err(|e| StageError(StageStep::Disk, format!("free space of {}: {e}", runtime_dir.display())))?;
    if free < needed {
        return Err(StageError(
            StageStep::Disk,
            format!("needs {needed} bytes free in {}, has {free}; short by {} bytes", runtime_dir.display(), needed - free),
        ));
    }
    // 2. Copy every manifest file, and nothing else.
    // SECURITY: `create_dir` fails when something is there already, so nobody can put a link in its place
    // first (CWE-59, CWE-377).
    fs::create_dir(staging).map_err(|e| StageError(StageStep::Copy, format!("{}: {e}", staging.display())))?;
    let mut real_folders = HashSet::new();
    for file in &manifest.files {
        let to = staging.join(&file.path);
        // A missing file or a link: the payload is not what its manifest says, and trying again does not help.
        check_payload_file(options.payload_dir, &file.path, &mut real_folders).map_err(|e| StageError(StageStep::Verify, format!("{}: {e}", file.path)))?;
        let copied = to
            .parent()
            .map_or(Ok(()), fs::create_dir_all)
            .and_then(|()| retry.run(|| hooks.copy(&options.payload_dir.join(&file.path), &to)))
            .and_then(|()| hooks.after_copy(&to, file));
        copied.map_err(|e| StageError(StageStep::Copy, format!("{}: {e}", file.path)))?;
    }
    // 3. Verify size, mode, and hash; a non-executable spawn-helper fails here.
    for file in &manifest.files {
        let staged = staging.join(&file.path);
        let verify = |message: String| StageError(StageStep::Verify, format!("{}: {message}", file.path));
        let info = fs::metadata(&staged).map_err(|_| verify("missing after copy".into()))?;
        if info.len() != file.bytes {
            return Err(verify(format!("{} bytes, manifest says {}", info.len(), file.bytes)));
        }
        // Windows has no such mode: who may read or run a file follows from its folder there.
        let mode = file_mode(&info);
        if options.os != "windows" && mode != file.mode {
            return Err(verify(format!("mode {mode}, manifest says {}", file.mode)));
        }
        let digest = retry.run(|| sha256_file(&staged)).map_err(|e| verify(e.to_string()))?;
        if digest != file.sha256 {
            return Err(verify(format!("sha256 {digest}, manifest says {}", file.sha256)));
        }
    }
    // 4. macOS: signatures must still verify on the staged copy.
    if options.os == "macos" {
        for file in &manifest.files {
            let staged = staging.join(&file.path);
            if is_mach_o(&staged).map_err(|e| StageError(StageStep::Signature, format!("{}: {e}", file.path)))? {
                hooks.verify_signature(&staged).map_err(|e| StageError(StageStep::Signature, e))?;
            }
        }
    }
    // SECURITY: the text that was checked above, not the payload's file read a second time (CWE-367).
    retry.run(|| fs::write(staging.join("manifest.json"), text)).map_err(|e| StageError(StageStep::Copy, format!("manifest.json: {e}")))?;
    // 5. Flush, so that a power cut after the rename cannot leave empty files.
    for path in manifest.files.iter().map(|f| f.path.as_str()).chain(["manifest.json"]) {
        retry.run(|| hooks.flush(&staging.join(path))).map_err(|e| StageError(StageStep::Commit, format!("{path}: {e}")))?;
    }
    Ok(())
}

/// Step 6: one atomic rename is the commit point. An incomplete copy that has the final name already is moved
/// to a `.staging-` name first: no system replaces a folder that is not empty.
fn commit(options: &StageOptions<'_>, staging: &Path, rt: &Path) -> Result<(), StageError> {
    // Its own waiting time: Windows refuses to rename a folder while any file in it is open, and right
    // after the copying is when a virus scanner reads them.
    let retry = Retry::new(options);
    let aside = staging.with_file_name(format!(".staging-{}", staging_id()));
    let replaces = fs::symlink_metadata(rt).is_ok();
    if replaces {
        retry.run(|| options.hooks.rename(rt, &aside)).map_err(|e| {
            StageError(StageStep::Commit, format!("{} is incomplete and cannot be replaced; a program may still run from it: {e}", rt.display()))
        })?;
    }
    retry.run(|| options.hooks.rename(staging, rt)).map_err(|e| {
        if replaces {
            // A failed start changes nothing: a service or an agent may still use files of the old copy.
            let _ = Retry::new(options).run(|| options.hooks.rename(&aside, rt));
        }
        StageError(StageStep::Commit, e.to_string())
    })
}

/// True for a folder itself, false for a link or a Windows junction that leads to one.
fn is_real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|info| info.is_dir())
}

/// Whether `rt` holds every file that its own manifest lists, each with the right size. An interrupted
/// delete or a power cut can leave a folder with a manifest and without some of the files, and that one
/// has to be replaced, not started. Hashing it all again would cost far more at every start.
fn is_complete(rt: &Path) -> bool {
    // SECURITY: nor behind a link. `stage_alone` then refuses a linked `runtime` folder by name (CWE-59).
    if !is_real_dir(rt) || !rt.parent().is_some_and(is_real_dir) {
        return false;
    }
    // A runtime of scripts/install-cli.mjs is that script's own, with a file list of another form.
    if rt.file_name().is_some_and(|name| name.to_string_lossy().starts_with("cli-")) {
        return rt.join("manifest.json").exists();
    }
    read_manifest(rt).is_ok_and(|(_, manifest)| {
        manifest.files.iter().all(|file| fs::symlink_metadata(rt.join(&file.path)).is_ok_and(|info| info.is_file() && info.len() == file.bytes))
    })
}

/// Refuses a payload file that is missing, is a link, or lies behind one.
/// SECURITY: so nothing from outside the payload is copied (CWE-59). `real_folders` remembers the folders
/// that were looked at already.
fn check_payload_file<'a>(payload_dir: &Path, path: &'a str, real_folders: &mut HashSet<&'a str>) -> io::Result<()> {
    for (end, _) in path.match_indices('/') {
        let folder = &path[..end];
        if real_folders.contains(folder) {
            continue;
        }
        if !fs::symlink_metadata(payload_dir.join(folder))?.is_dir() {
            return Err(io::Error::other(format!("{folder} is not a folder of the payload")));
        }
        real_folders.insert(folder);
    }
    if fs::symlink_metadata(payload_dir.join(path))?.is_file() { Ok(()) } else { Err(io::Error::other("not a file of the payload")) }
}

/// Waits until no other start copies a payload into this support folder, for at most `LOCK_TOTAL`.
///
/// SECURITY: while the returned file is open, every `.staging-*` folder here is a left-over: the start that
/// made it is gone, so it can be removed (CWE-362). The system frees the lock when a program ends, also
/// after a crash. The file stays, because deleting it could let two starts lock two different files.
fn only_start(options: &StageOptions<'_>, retry: &Retry<'_>) -> Result<fs::File, String> {
    let path = options.support.join("staging.lock");
    let file = retry.run(|| fs::OpenOptions::new().write(true).create(true).truncate(false).open(&path)).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut waited = Duration::ZERO;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(fs::TryLockError::WouldBlock) if waited < LOCK_TOTAL => {
                options.hooks.sleep(LOCK_POLL);
                waited += LOCK_POLL;
            }
            Err(fs::TryLockError::WouldBlock) => {
                return Err(format!("another start has been copying the services for more than {} seconds", LOCK_TOTAL.as_secs()));
            }
            Err(fs::TryLockError::Error(e)) => return Err(format!("{}: {e}", path.display())),
        }
    }
}

/// Repeats a step that Windows refuses while another program holds the file. The waits are short, and all
/// of them together stay within `RETRY_TOTAL`, so a file that is really locked fails soon.
struct Retry<'a> {
    options: &'a StageOptions<'a>,
    left: Cell<Duration>,
}

impl<'a> Retry<'a> {
    fn new(options: &'a StageOptions<'a>) -> Self {
        Self { options, left: Cell::new(RETRY_TOTAL) }
    }

    fn run<T>(&self, mut step: impl FnMut() -> io::Result<T>) -> io::Result<T> {
        let mut pause = RETRY_FIRST;
        loop {
            let error = match step() {
                Ok(done) => return Ok(done),
                Err(error) => error,
            };
            // The numbers mean something else on other systems.
            let held = self.options.os == "windows" && error.raw_os_error().is_some_and(|code| HELD_BY_ANOTHER.contains(&code));
            if !held {
                return Err(error);
            }
            let left = self.left.get();
            if left.is_zero() {
                let seconds = RETRY_TOTAL.as_secs();
                return Err(io::Error::new(error.kind(), format!("{error}, also after waiting {seconds} seconds for other programs to let go of it")));
            }
            let wait = pause.min(left);
            self.left.set(left.saturating_sub(wait));
            self.options.hooks.sleep(wait);
            pause = (pause * 2).min(RETRY_LAST);
        }
    }
}

/// Deletes what starts that ended early left behind. The caller holds the lock of `only_start`.
/// SECURITY: `remove_dir_all` deletes a link or junction itself and never what it leads to, at the top and
/// inside (CWE-59).
fn remove_stale(runtime_dir: &Path) -> Vec<String> {
    let mut removed = Vec::new();
    for entry in fs::read_dir(runtime_dir).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".staging-") && fs::remove_dir_all(entry.path()).is_ok() {
            removed.push(name);
        }
    }
    removed.sort();
    removed
}

#[cfg(unix)]
fn file_mode(info: &fs::Metadata) -> String {
    use std::os::unix::fs::PermissionsExt;
    format!("{:o}", info.permissions().mode())
}

/// What the payload's maker writes for every file of a Windows payload.
#[cfg(windows)]
fn file_mode(_info: &fs::Metadata) -> String {
    "100644".into()
}

/// Reading is enough to flush on Unix, and a program file may be read-only.
#[cfg(unix)]
fn flush(file: &Path) -> io::Result<()> {
    fs::File::open(file)?.sync_data()
}

/// A unique folder name; uniqueness is all staging needs from it.
fn staging_id() -> String {
    use std::hash::{BuildHasher, RandomState};
    let seed = (std::process::id(), std::time::SystemTime::now(), std::thread::current().id());
    let high = RandomState::new().hash_one(seed);
    let low = RandomState::new().hash_one((high, &seed));
    let hex = format!("{high:016x}{low:016x}");
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

fn is_mach_o(file: &Path) -> io::Result<bool> {
    let mut magic = [0u8; 4];
    let mut handle = fs::File::open(file)?;
    let mut read = 0;
    while read < 4 {
        match handle.read(&mut magic[read..])? {
            0 => return Ok(false),
            n => read += n,
        }
    }
    #[expect(clippy::unreadable_literal, reason = "the Mach-O magic numbers as documented")]
    let magics = [0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcefaedfe];
    Ok(magics.contains(&u32::from_be_bytes(magic)))
}

fn verify_signature(file: &Path) -> Result<(), String> {
    let output = std::process::Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict"])
        .arg(file)
        .output()
        .map_err(|e| format!("codesign --verify --strict {}: {e}", file.display()))?;
    if output.status.success() {
        return Ok(());
    }
    Err(format!("codesign --verify --strict {}: {}", file.display(), String::from_utf8_lossy(&output.stderr).trim()))
}

/// Free bytes for an unprivileged user on the volume holding `dir`:
/// `statvfs`'s `f_bavail` fragments of `f_frsize` bytes, the figure `df`
/// prints as Available.
#[cfg(unix)]
pub fn free_bytes(dir: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(dir.as_os_str().as_bytes()).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: `path` is NUL-terminated and outlives the call; `stats` has room for one `statvfs`.
    if unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: statvfs returned 0, so it filled `stats`.
    let stats = unsafe { stats.assume_init() };
    // The field widths differ by platform: macOS counts blocks in 32 bits, and
    // `c_ulong` is 32 bits on 32-bit targets, so neither cast is a no-op everywhere.
    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    let free = u64::from(stats.f_bavail).saturating_mul(stats.f_frsize as u64);
    Ok(free)
}

/// Lowercase hex SHA-256 of a file.
pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut hasher = sha256::Sha256::new();
    let mut file = fs::File::open(path)?;
    let mut buffer = vec![0u8; 1 << 16];
    loop {
        match file.read(&mut buffer)? {
            0 => break,
            n => hasher.update(&buffer[..n]),
        }
    }
    Ok(hasher.finish().iter().map(|byte| format!("{byte:02x}")).collect())
}

/// SHA-256 from `sha2`, behind the small interface `sha256_file` and the
/// NIST-vector tests use.
mod sha256 {
    use sha2::Digest;

    #[derive(Default)]
    pub struct Sha256(sha2::Sha256);

    impl Sha256 {
        pub fn new() -> Self {
            Self::default()
        }

        pub fn update(&mut self, data: &[u8]) {
            self.0.update(data);
        }

        pub fn finish(self) -> [u8; 32] {
            self.0.finalize().into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// The system most cases run as: this one's own rules, and Linux's on a Mac, which has no signature step.
    const HOST: &str = if cfg!(windows) { "windows" } else { "linux" };

    #[cfg(unix)]
    fn set_mode(file: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(file, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[cfg(windows)]
    fn set_mode(_file: &Path, _mode: u32) {}

    /// A link to a folder. On Windows a junction, which needs no administrator rights.
    fn link_folder(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        {
            // `mklink` takes a `/` in a path for a switch; collecting the parts again joins them with `\`.
            let native = |path: &Path| path.components().collect::<PathBuf>();
            let made = std::process::Command::new("cmd").args(["/D", "/C", "mklink", "/J"]).arg(native(link)).arg(native(target)).output().unwrap();
            assert!(made.status.success(), "{made:?}");
        }
        assert!(fs::symlink_metadata(link).unwrap().is_symlink());
    }

    struct Case {
        root: PathBuf,
        payload: PathBuf,
        support: PathBuf,
    }

    impl Drop for Case {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn hex(bytes: &[u8]) -> String {
        let mut hasher = sha256::Sha256::new();
        hasher.update(bytes);
        hasher.finish().iter().map(|b| format!("{b:02x}")).collect()
    }

    impl Case {
        fn new(name: &str) -> Self {
            let root = std::env::temp_dir().join(format!("kai079-staging-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&root);
            let case = Self { payload: root.join("payload"), support: root.join("support"), root };
            fs::create_dir_all(&case.payload).unwrap();
            case.file("node/bin/node", b"#!/bin/sh\necho node\n", 0o755);
            case.file("kairosd/main.js", b"export {};\n", 0o644);
            case.file("native/node-pty/prebuilds/darwin-arm64/spawn-helper", b"helper", 0o755);
            case.file("native/better-sqlite3/prebuilds/darwin-arm64.node", &[7u8; 4096], 0o644);
            case.write_manifest("0.1.0");
            case
        }

        fn file(&self, path: &str, body: &[u8], mode: u32) {
            let full = self.payload.join(path);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(&full, body).unwrap();
            set_mode(&full, mode);
        }

        /// `buildManifest` from `assemble-daemon-payload.mjs`: every payload file, sorted.
        fn write_manifest(&self, version: &str) {
            fn walk(dir: &Path, base: &Path, out: &mut Vec<String>) {
                for entry in fs::read_dir(dir).unwrap().flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        walk(&path, base, out);
                    } else if path.file_name().unwrap() != "manifest.json" {
                        out.push(path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/"));
                    }
                }
            }
            let mut paths = Vec::new();
            walk(&self.payload, &self.payload, &mut paths);
            paths.sort();
            let files: Vec<ManifestFile> = paths
                .into_iter()
                .map(|path| {
                    let full = self.payload.join(&path);
                    let info = fs::metadata(&full).unwrap();
                    ManifestFile { sha256: hex(&fs::read(&full).unwrap()), bytes: info.len(), mode: file_mode(&info), path }
                })
                .collect();
            let manifest = serde_json::json!({ "version": version, "files": files });
            fs::write(self.payload.join("manifest.json"), manifest.to_string()).unwrap();
        }

        /// A previously staged version that the daemons are "running" from.
        fn seed_old_version(&self) -> PathBuf {
            let old = self.support.join("runtime/0.0.9");
            fs::create_dir_all(&old).unwrap();
            fs::write(old.join("manifest.json"), r#"{"version":"0.0.9"}"#).unwrap();
            fs::write(old.join("marker"), "old").unwrap();
            old
        }

        fn assert_old_intact_and_no_staging(&self, old: &Path) {
            assert_eq!(fs::read_to_string(old.join("marker")).unwrap(), "old");
            let leftovers: Vec<String> = fs::read_dir(self.support.join("runtime"))
                .unwrap()
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|name| name.starts_with(".staging-"))
                .collect();
            assert!(leftovers.is_empty(), "{leftovers:?}");
            assert!(!self.support.join("runtime/0.1.0").exists());
        }

        fn stage(&self, hooks: &dyn StageHooks) -> StageResult {
            self.stage_on(HOST, hooks)
        }

        fn stage_on(&self, os: &str, hooks: &dyn StageHooks) -> StageResult {
            stage_runtime(&StageOptions { payload_dir: &self.payload, support: &self.support, os, hooks })
        }

        /// Moves a folder for a test, with the patience that a virus scanner on a real PC asks for.
        fn move_folder(&self, from: &Path, to: &Path) {
            let options = StageOptions { payload_dir: &self.payload, support: &self.support, os: HOST, hooks: &NoHooks };
            Retry::new(&options).run(|| fs::rename(from, to)).unwrap();
        }
    }

    fn failed(result: StageResult) -> (StageStep, String) {
        match result {
            StageResult::Failed { step, error, .. } => (step, error),
            other => panic!("expected a failure, got {other:?}"),
        }
    }

    /// Copies with `fs::copy` except where `fail` returns an error for that call.
    struct FailingCopy<F: Fn(usize, &Path) -> Option<io::Error>> {
        calls: Mutex<usize>,
        fail: F,
    }

    impl<F: Fn(usize, &Path) -> Option<io::Error>> StageHooks for FailingCopy<F> {
        fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
            let mut calls = self.calls.lock().unwrap();
            *calls += 1;
            match (self.fail)(*calls, from) {
                Some(error) => Err(error),
                None => fs::copy(from, to).map(|_| ()),
            }
        }
    }

    fn failing_copy<F: Fn(usize, &Path) -> Option<io::Error>>(fail: F) -> FailingCopy<F> {
        FailingCopy { calls: Mutex::new(0), fail }
    }

    /// The `Available` column (1024-byte blocks) of `df -P -k`, in bytes: the
    /// oracle `free_bytes` is checked against.
    #[cfg(unix)]
    fn parse_df_available(text: &str) -> Option<u64> {
        let row = text.lines().nth(1)?;
        // The filesystem name may contain spaces; the last five columns never do.
        let columns: Vec<&str> = row.split_whitespace().collect();
        let available = columns.get(columns.len().checked_sub(3)?)?;
        available.parse::<u64>().ok().map(|kib| kib * 1024)
    }

    /// `free_bytes` (statvfs) agrees with the system's `df -P -k`, read just
    /// before and after it. The 1 GiB slack absorbs other processes writing to
    /// the volume in between; a wrong block size (APFS `f_bsize` is 1 MiB,
    /// `f_frsize` 4 KiB) would be off by orders of magnitude.
    #[cfg(unix)]
    #[test]
    fn free_bytes_agrees_with_df_available() {
        let dir = std::env::temp_dir();
        let df = || {
            let output = std::process::Command::new("/bin/df").args(["-P", "-k"]).arg(&dir).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            parse_df_available(&String::from_utf8_lossy(&output.stdout)).unwrap()
        };
        let before = df();
        let free = free_bytes(&dir).unwrap();
        let after = df();
        let slack = 1u64 << 30;
        assert!(free + slack >= before.min(after) && free <= before.max(after) + slack, "statvfs {free}, df {before} then {after}");
        assert_eq!(free_bytes(&dir.join("kai080-no-such-dir")).unwrap_err().kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn sha256_matches_the_nist_vectors() {
        assert_eq!(hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert_eq!(hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"), "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
        let mut hasher = sha256::Sha256::new();
        for _ in 0..1000 {
            hasher.update(&[b'a'; 1000]);
        }
        let million: String = hasher.finish().iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(million, "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
    }

    #[cfg(unix)]
    #[test]
    fn df_available_column_is_parsed_in_bytes() {
        let text = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk3s1s1 971350180 10845924 512302168 3% /\n";
        assert_eq!(parse_df_available(text), Some(512_302_168 * 1024));
        let spaced = "Filesystem 1024-blocks Used Available Capacity Mounted on\nmap auto home 0 0 0 100% /System/Volumes/Data/home\n";
        assert_eq!(parse_df_available(spaced), Some(0));
        assert!(free_bytes(&std::env::temp_dir()).unwrap() > 0);
    }

    // 1
    #[test]
    fn a_clean_stage_lands_every_manifest_file_with_its_hash_and_mode_then_reports_present() {
        let case = Case::new("clean");
        let rt = case.support.join("runtime/0.1.0");
        assert_eq!(case.stage(&NoHooks), StageResult::Staged { version: "0.1.0".into(), rt: rt.clone(), removed_stale: vec![] });
        #[cfg(unix)]
        assert_eq!(file_mode(&fs::metadata(rt.join("native/node-pty/prebuilds/darwin-arm64/spawn-helper")).unwrap()), "100755");
        assert_eq!(fs::read_to_string(rt.join("kairosd/main.js")).unwrap(), "export {};\n");
        assert!(rt.join("manifest.json").exists());
        let entries: Vec<String> =
            fs::read_dir(case.support.join("runtime")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(entries, vec!["0.1.0"]);
        assert_eq!(case.stage(&NoHooks), StageResult::Present { version: "0.1.0".into(), rt });
    }

    // 2
    #[test]
    fn a_stale_staging_folder_from_an_earlier_crash_is_removed_after_a_good_stage() {
        let case = Case::new("stale");
        fs::create_dir_all(case.support.join("runtime/.staging-crashed")).unwrap();
        match case.stage(&NoHooks) {
            StageResult::Staged { removed_stale, .. } => assert_eq!(removed_stale, vec![".staging-crashed"]),
            other => panic!("{other:?}"),
        }
    }

    // 3
    #[test]
    fn partial_copy_a_truncated_file_fails_verify_and_leaves_the_old_version() {
        struct Truncate;
        impl StageHooks for Truncate {
            fn after_copy(&self, staged: &Path, file: &ManifestFile) -> io::Result<()> {
                if Path::new(&file.path).extension().is_some_and(|ext| ext == "node") {
                    fs::OpenOptions::new().write(true).open(staged)?.set_len(100)?;
                }
                Ok(())
            }
        }
        let case = Case::new("truncated");
        let old = case.seed_old_version();
        let (step, error) = failed(case.stage(&Truncate));
        assert_eq!(step, StageStep::Verify);
        assert!(error.contains("darwin-arm64.node: 100 bytes, manifest says 4096"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 4
    #[test]
    fn partial_copy_a_copy_that_dies_midway_fails_at_copy_and_leaves_the_old_version() {
        let case = Case::new("midway");
        let old = case.seed_old_version();
        let hooks = failing_copy(|call, _| (call == 3).then(|| io::Error::other("EIO: i/o error, copyfile")));
        let (step, error) = failed(case.stage(&hooks));
        assert_eq!(step, StageStep::Copy);
        assert!(error.contains("EIO"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 5
    #[test]
    fn full_disk_staging_refuses_before_copying_and_reports_the_exact_shortfall() {
        struct Short(u64, Mutex<u32>);
        impl StageHooks for Short {
            fn free_bytes(&self, _dir: &Path) -> io::Result<u64> {
                Ok(self.0)
            }
            fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
                *self.1.lock().unwrap() += 1;
                fs::copy(from, to).map(|_| ())
            }
        }
        let case = Case::new("disk");
        let old = case.seed_old_version();
        let manifest = parse_manifest(&fs::read_to_string(case.payload.join("manifest.json")).unwrap()).unwrap();
        let needed = 2 * manifest.files.iter().map(|f| f.bytes).sum::<u64>();
        let hooks = Short(needed - 1, Mutex::new(0));
        let (step, error) = failed(case.stage(&hooks));
        assert_eq!(step, StageStep::Disk);
        assert!(error.starts_with(&format!("needs {needed} bytes free ")), "{error}");
        assert!(error.ends_with(&format!("has {}; short by 1 bytes", needed - 1)), "{error}");
        assert_eq!(*hooks.1.lock().unwrap(), 0, "nothing is copied");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 6
    #[test]
    fn full_disk_enospc_during_the_copy_also_fails_cleanly() {
        let case = Case::new("enospc");
        let old = case.seed_old_version();
        let hooks = failing_copy(|_, _| Some(io::Error::other("ENOSPC: no space left on device, copyfile")));
        let (step, error) = failed(case.stage(&hooks));
        assert_eq!(step, StageStep::Copy);
        assert!(error.contains("ENOSPC"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 7. The Windows form of it is `on_windows::a_payload_file_that_stays_locked_fails_at_copy`.
    #[cfg(unix)]
    #[test]
    fn locked_file_an_unreadable_payload_file_fails_at_copy_with_the_os_error() {
        let case = Case::new("eacces");
        let old = case.seed_old_version();
        let locked = case.payload.join("kairosd/main.js");
        set_mode(&locked, 0o000);
        if fs::File::open(&locked).is_ok() {
            // Root ignores file modes, as the Node test skips under uid 0.
            set_mode(&locked, 0o644);
            return;
        }
        let result = case.stage(&NoHooks);
        set_mode(&locked, 0o644);
        let (step, error) = failed(result);
        assert_eq!(step, StageStep::Copy);
        // EACCES is errno 13 on every Unix.
        assert!(error.starts_with("kairosd/main.js: ") && error.contains("(os error 13)"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 8
    #[test]
    fn locked_file_a_sharing_violation_ebusy_as_on_windows_fails_at_copy() {
        let case = Case::new("ebusy");
        let old = case.seed_old_version();
        let hooks = failing_copy(|_, from| from.ends_with("spawn-helper").then(|| io::Error::other("EBUSY: resource busy or locked, copyfile")));
        let (step, error) = failed(case.stage(&hooks));
        assert_eq!(step, StageStep::Copy);
        assert!(error.contains("spawn-helper: EBUSY"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 9
    #[cfg(unix)]
    #[test]
    fn a_spawn_helper_that_lost_its_exec_bit_fails_the_mode_check() {
        let case = Case::new("mode");
        let old = case.seed_old_version();
        let helper = case.payload.join("native/node-pty/prebuilds/darwin-arm64/spawn-helper");
        set_mode(&helper, 0o644);
        let (step, error) = failed(case.stage(&NoHooks));
        assert_eq!(step, StageStep::Verify);
        assert!(error.contains("spawn-helper: mode 100644, manifest says 100755"), "{error}");
        case.assert_old_intact_and_no_staging(&old);
    }

    // 10
    #[test]
    fn macos_a_staged_mach_o_whose_signature_fails_verification_stops_staging() {
        struct Unsigned(Mutex<Vec<PathBuf>>);
        impl StageHooks for Unsigned {
            fn verify_signature(&self, file: &Path) -> Result<(), String> {
                self.0.lock().unwrap().push(file.to_path_buf());
                Err(format!("{}: code object is not signed at all", file.display()))
            }
        }
        let case = Case::new("signature");
        let old = case.seed_old_version();
        // Mach-O 64-bit magic, so the signature step treats the file as code.
        let mut macho = vec![0xcf, 0xfa, 0xed, 0xfe];
        macho.extend_from_slice(&[0u8; 64]);
        case.file("node/bin/node", &macho, 0o755);
        case.write_manifest("0.1.0");
        let hooks = Unsigned(Mutex::new(Vec::new()));
        let (step, _) = failed(case.stage_on("macos", &hooks));
        assert_eq!(step, StageStep::Signature);
        let checked = hooks.0.lock().unwrap();
        assert_eq!(checked.len(), 1);
        let shown = checked[0].to_string_lossy();
        let folder = checked[0].ancestors().nth(3).unwrap().file_name().unwrap().to_string_lossy().into_owned();
        assert!(checked[0].ends_with("node/bin/node"), "{shown}");
        assert!(folder.strip_prefix(".staging-").is_some_and(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')), "{shown}");
        case.assert_old_intact_and_no_staging(&old);
    }

    /// Cross-checks a payload whose manifest the JS `buildManifest`
    /// (`apps/desktop/scripts/assemble-daemon-payload.mjs`) wrote, with real
    /// `df` and real `codesign` on a signed Mach-O. Run with
    /// KAIROS_TEST_PAYLOAD and KAIROS_TEST_SUPPORT set.
    #[test]
    #[ignore = "needs KAIROS_TEST_PAYLOAD (a buildManifest payload) and KAIROS_TEST_SUPPORT"]
    fn real_build_manifest_payload_stages_on_this_os() {
        let payload = PathBuf::from(std::env::var_os("KAIROS_TEST_PAYLOAD").expect("KAIROS_TEST_PAYLOAD"));
        let support = PathBuf::from(std::env::var_os("KAIROS_TEST_SUPPORT").expect("KAIROS_TEST_SUPPORT"));
        let options = StageOptions { payload_dir: &payload, support: &support, os: std::env::consts::OS, hooks: &NoHooks };
        let result = stage_runtime(&options);
        println!("{}", serde_json::to_string(&result).unwrap());
        assert!(matches!(result, StageResult::Staged { .. }), "{result:?}");
        let looked = std::time::Instant::now();
        assert!(matches!(stage_runtime(&options), StageResult::Present { .. }));
        // Every start that finds no kairosd pays for this look.
        println!("looking at a complete copy took {} ms", looked.elapsed().as_millis());
        assert!(looked.elapsed() < Duration::from_secs(1));
    }

    // 11
    #[test]
    fn a_manifest_with_an_escaping_path_is_refused_before_anything_is_copied() {
        let case = Case::new("escape");
        let manifest = serde_json::json!({"version":"0.1.0","files":[{"path":"../evil","sha256":"0".repeat(64),"bytes":1,"mode":"100644"}]});
        fs::write(case.payload.join("manifest.json"), manifest.to_string()).unwrap();
        let (step, _) = failed(case.stage(&NoHooks));
        assert_eq!(step, StageStep::Manifest);
        assert!(!case.support.join("runtime").exists());
    }

    // The cases below came with KWB-12. Those with `os: "windows"` run the Windows rules on any system.

    fn entry(path: &str, bytes: u64) -> serde_json::Value {
        serde_json::json!({"path": path, "sha256": "0".repeat(64), "bytes": bytes, "mode": "100644"})
    }

    fn manifest_with(version: &str, files: &[serde_json::Value]) -> Result<Manifest, String> {
        parse_manifest(&serde_json::json!({"version": version, "files": files}).to_string())
    }

    #[test]
    fn paths_that_could_leave_the_folder_or_name_something_else_are_refused_on_every_system() {
        let too_long = "a".repeat(MAX_PATH_CHARS + 1);
        #[rustfmt::skip]
        let hostile = [
            // Out of the folder: climbing, absolute, drive letters, network shares, device paths.
            "../evil", "a/../../evil", "a/..", "..", r"..\evil", r"a\..\..\evil", "/etc/passwd", "//server/share/x", r"\\server\share\x", r"\evil",
            "C:/Windows/x", r"C:\Windows\x", "C:evil", "a/C:/x", r"\\?\C:\x", r"\\.\pipe\x",
            // Parts that vanish or mean the folder itself.
            "", ".", "./a", "a/./b", "a//b", "a/",
            // Another stream of a file, and names that Windows shortens to a different one.
            "a.js:evil", "a.js::$DATA", "a/b:c/d", "a.js.", "a.js ", "a./b", "a /b", "a/...",
            // Devices, also with an ending, in any case, and in the middle of a path.
            "NUL", "nul", "bin/con", "a/aux.js", "COM1", "com9.txt", "lpt1/x", "nul .js", "NUL.tar.gz", "conin$", "CONOUT$", "clock$", "prn.",
            // Control characters, wildcards, and signs that are no ASCII: two spellings could be one file.
            "a\0b", "a\nb", "a\tb", "a\u{7f}b", "a*b", "a?b", "a<b", "a>b", "a|b", "a\"b", "é.js", "COM\u{b9}", "a\u{202e}b", "a\u{2215}b", "a\u{ff0e}",
            // Its own place, and too long.
            "manifest.json", "Manifest.JSON", &too_long,
        ];
        for path in hostile {
            let error = manifest_with("0.1.0", &[entry(path, 1)]).unwrap_err();
            assert!(error.starts_with("manifest.json has an unsafe entry: "), "{path:?}: {error}");
            assert!(error.is_ascii() || !error.chars().any(char::is_control), "{path:?}: {error}");
            assert!(error.len() < 2 * MAX_PATH_CHARS + 200, "{path:?}: a long path must not fill the log");
        }
    }

    #[test]
    fn paths_that_a_payload_really_has_are_accepted_and_stay_inside() {
        let longest = format!("a/{}", "b".repeat(MAX_PATH_CHARS - 2));
        for path in [
            "node/bin/node.exe",
            "node_modules/@kairos/ksp/schema/v1/a_b.c-d.json",
            "x/manifest.json",
            ".hidden/.file",
            "a/[id]+(1) x.js",
            "console.js",
            "common.js",
            "com10.js",
            "auxiliary/nullable.js",
            "a..b/c",
            &longest,
        ] {
            assert!(manifest_with("0.1.0", &[entry(path, 1)]).is_ok(), "{path:?}");
            // The same answer from the standard library's own reading of the path.
            assert!(Path::new(path).components().all(|part| matches!(part, std::path::Component::Normal(_))), "{path:?}");
        }
    }

    #[test]
    fn one_file_cannot_be_listed_twice_not_even_in_another_case() {
        for (first, second) in [("a/b.js", "a/b.js"), ("a/b.js", "A/B.js")] {
            let error = manifest_with("0.1.0", &[entry(first, 1), entry(second, 1)]).unwrap_err();
            assert!(error.contains("the same path twice"), "{error}");
        }
    }

    #[test]
    fn sizes_that_overflow_are_refused_before_the_disk_check() {
        let half = u64::MAX / 2;
        assert_eq!(needed_bytes(&manifest_with("0.1.0", &[entry("a", half)]).unwrap()), Some(u64::MAX - 1));
        for files in [vec![entry("a", half + 1)], vec![entry("a", u64::MAX), entry("b", 2)]] {
            let error = manifest_with("0.1.0", &files).unwrap_err();
            assert!(error.contains("too large to add up"), "{error}");
        }
    }

    #[test]
    fn a_manifest_that_is_too_long_is_refused() {
        let many: Vec<_> = (0..=MAX_FILES).map(|n| entry(&format!("f{n}"), 1)).collect();
        assert!(manifest_with("0.1.0", &many).unwrap_err().contains("more than 20000"));
        assert!(manifest_with("0.1.0", &many[1..]).is_ok());

        let case = Case::new("big-manifest");
        fs::OpenOptions::new().write(true).open(case.payload.join("manifest.json")).unwrap().set_len(MAX_MANIFEST_BYTES + 1).unwrap();
        let (step, error) = failed(case.stage(&NoHooks));
        assert_eq!(step, StageStep::Manifest);
        assert!(error.contains("larger than"), "{error}");
        assert!(!is_real_runtime_payload(&case.payload));
        assert!(!case.support.exists());
    }

    #[test]
    fn a_version_that_is_no_plain_folder_name_is_refused() {
        let long = "1".repeat(MAX_VERSION_CHARS + 1);
        for version in ["", ".", "..", "...", ".staging-x", "1.0.", "nul", "CON.1", "a/b", r"a\b", "C:x", "1 0", "é", &long] {
            assert!(manifest_with(version, &[entry("a", 1)]).is_err(), "{version:?}");
        }
        for version in ["0.0.0+70c2dd9bde4d", "0.1.0-dev.12+abcdef123456"] {
            assert!(manifest_with(version, &[entry("a", 1)]).is_ok(), "{version:?}");
        }
    }

    #[test]
    fn windows_ignores_the_mode_but_not_the_size_or_the_hash() {
        let case = Case::new("no-modes");
        let manifest = fs::read_to_string(case.payload.join("manifest.json")).unwrap().replace("100755", "100644");
        fs::write(case.payload.join("manifest.json"), manifest).unwrap();
        #[cfg(unix)]
        assert_eq!(failed(case.stage_on("linux", &NoHooks)).0, StageStep::Verify);
        // Damaged without a change of size.
        case.file("kairosd/main.js", b"export []\n;", 0o644);
        let (step, error) = failed(case.stage_on("windows", &NoHooks));
        assert_eq!(step, StageStep::Verify);
        assert!(error.starts_with("kairosd/main.js: sha256 "), "{error}");
        case.file("kairosd/main.js", b"export {};\n", 0o644);
        assert!(matches!(case.stage_on("windows", &NoHooks), StageResult::Staged { .. }));
    }

    /// Refuses the first `times` calls of one step with a Windows error number, and never really waits.
    struct Held {
        step: &'static str,
        code: i32,
        times: Mutex<usize>,
        waits: Mutex<Vec<Duration>>,
    }

    impl Held {
        fn new(step: &'static str, code: i32, times: usize) -> Self {
            Self { step, code, times: Mutex::new(times), waits: Mutex::new(Vec::new()) }
        }
        fn pass(&self, step: &str) -> io::Result<()> {
            let mut times = self.times.lock().unwrap();
            if step != self.step || *times == 0 {
                return Ok(());
            }
            *times -= 1;
            Err(io::Error::from_raw_os_error(self.code))
        }
        fn waited(&self) -> Duration {
            self.waits.lock().unwrap().iter().sum()
        }
    }

    impl StageHooks for Held {
        fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
            self.pass("copy")?;
            fs::copy(from, to).map(|_| ())
        }
        fn flush(&self, file: &Path) -> io::Result<()> {
            self.pass("flush")?;
            flush(file)
        }
        fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
            self.pass("rename")?;
            fs::rename(from, to)
        }
        fn sleep(&self, time: Duration) {
            self.waits.lock().unwrap().push(time);
        }
    }

    #[test]
    fn windows_a_file_held_for_a_moment_by_a_virus_scanner_is_tried_again() {
        for step in ["copy", "flush", "rename"] {
            for code in HELD_BY_ANOTHER {
                let case = Case::new(&format!("held-{step}-{code}"));
                let hooks = Held::new(step, code, 3);
                assert!(matches!(case.stage_on("windows", &hooks), StageResult::Staged { .. }), "{step} {code}");
                assert_eq!(hooks.waits.lock().unwrap().as_slice(), [20, 40, 80].map(Duration::from_millis), "{step} {code}");
            }
        }
    }

    #[test]
    fn windows_a_file_that_stays_held_fails_after_a_bounded_wait() {
        for (step, expected) in [("copy", StageStep::Copy), ("flush", StageStep::Commit), ("rename", StageStep::Commit)] {
            let case = Case::new(&format!("stuck-{step}"));
            let old = case.seed_old_version();
            let hooks = Held::new(step, 32, usize::MAX);
            let (failed_at, error) = failed(case.stage_on("windows", &hooks));
            assert_eq!(failed_at, expected);
            assert!(error.ends_with("also after waiting 10 seconds for other programs to let go of it"), "{error}");
            assert_eq!(hooks.waited(), RETRY_TOTAL, "{step}");
            case.assert_old_intact_and_no_staging(&old);
        }
    }

    #[test]
    fn only_the_three_errors_of_a_held_file_are_tried_again_and_only_on_windows() {
        // 112 is a full disk, 225 a file that Defender calls harmful.
        for (os, code) in [("windows", 112), ("windows", 225), ("linux", 5), ("macos", 32)] {
            let case = Case::new(&format!("final-{os}-{code}"));
            let hooks = Held::new("copy", code, 1);
            assert_eq!(failed(case.stage_on(os, &hooks)).0, StageStep::Copy);
            assert_eq!(hooks.waited(), Duration::ZERO, "{os} {code}");
        }
    }

    #[test]
    fn every_file_and_the_manifest_are_flushed_before_the_rename() {
        #[derive(Default)]
        struct Log(Mutex<Vec<String>>);
        impl StageHooks for Log {
            fn flush(&self, file: &Path) -> io::Result<()> {
                self.0.lock().unwrap().push(file.file_name().unwrap().to_string_lossy().into_owned());
                flush(file)
            }
            fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
                self.0.lock().unwrap().push("rename".into());
                fs::rename(from, to)
            }
        }
        let case = Case::new("flush");
        let hooks = Log::default();
        assert!(matches!(case.stage(&hooks), StageResult::Staged { .. }));
        assert_eq!(*hooks.0.lock().unwrap(), ["main.js", "darwin-arm64.node", "spawn-helper", "node", "manifest.json", "rename"]);
        assert_eq!(fs::read(case.support.join("runtime/0.1.0/manifest.json")).unwrap(), fs::read(case.payload.join("manifest.json")).unwrap());
    }

    #[test]
    fn the_stored_manifest_is_the_text_that_was_checked_not_a_second_reading() {
        struct Swap(PathBuf);
        impl StageHooks for Swap {
            fn after_copy(&self, _staged: &Path, _file: &ManifestFile) -> io::Result<()> {
                fs::write(&self.0, "changed while copying")
            }
        }
        let case = Case::new("manifest-swap");
        let manifest = case.payload.join("manifest.json");
        let checked = fs::read_to_string(&manifest).unwrap();
        assert!(matches!(case.stage(&Swap(manifest)), StageResult::Staged { .. }));
        assert_eq!(fs::read_to_string(case.support.join("runtime/0.1.0/manifest.json")).unwrap(), checked);
    }

    #[test]
    fn links_in_the_payload_are_refused_even_when_the_content_is_right() {
        let case = Case::new("payload-links");
        // The payload folder itself.
        let link = case.root.join("payload-link");
        link_folder(&case.payload, &link);
        let result = stage_runtime(&StageOptions { payload_dir: &link, support: &case.support, os: HOST, hooks: &NoHooks });
        assert_eq!(failed(result).0, StageStep::Manifest);
        assert!(!case.support.exists());
        // A folder in it.
        let outside = case.root.join("outside");
        case.move_folder(&case.payload.join("kairosd"), &outside);
        link_folder(&outside, &case.payload.join("kairosd"));
        let (step, error) = failed(case.stage(&NoHooks));
        assert_eq!((step, error.as_str()), (StageStep::Verify, "kairosd/main.js: kairosd is not a folder of the payload"));
        assert!(!case.support.join("runtime/0.1.0").exists());
        // A file. Windows asks for administrator rights or Developer Mode to make such a link.
        #[cfg(unix)]
        {
            fs::remove_file(case.payload.join("kairosd")).unwrap();
            fs::create_dir(case.payload.join("kairosd")).unwrap();
            std::os::unix::fs::symlink(outside.join("main.js"), case.payload.join("kairosd/main.js")).unwrap();
            assert_eq!(failed(case.stage(&NoHooks)), (StageStep::Verify, "kairosd/main.js: not a file of the payload".into()));
        }
    }

    /// For example after a virus scanner took a program out of the installed app: that is not a file to wait for.
    #[test]
    fn a_payload_with_a_missing_file_fails_at_once_and_as_damaged() {
        let case = Case::new("missing");
        let old = case.seed_old_version();
        fs::remove_file(case.payload.join("node/bin/node")).unwrap();
        let hooks = Held::new("nothing", 0, 0);
        let (step, error) = failed(case.stage_on("windows", &hooks));
        assert_eq!(step, StageStep::Verify);
        assert!(error.starts_with("node/bin/node: ") && error.contains("(os error 2)"), "{error}");
        assert_eq!(hooks.waited(), Duration::ZERO);
        case.assert_old_intact_and_no_staging(&old);
    }

    #[test]
    fn a_runtime_folder_that_is_a_link_is_refused_and_what_it_leads_to_is_left_alone() {
        let case = Case::new("runtime-link");
        let elsewhere = case.root.join("elsewhere");
        fs::create_dir_all(elsewhere.join(".staging-not-ours")).unwrap();
        fs::create_dir_all(&case.support).unwrap();
        link_folder(&elsewhere, &case.support.join("runtime"));
        let (step, error) = failed(case.stage(&NoHooks));
        assert_eq!(step, StageStep::Copy);
        assert!(error.ends_with("is a link; it must be a folder of its own"), "{error}");
        assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 1);
        // Not even a complete copy behind the link is used.
        let real = Case::new("runtime-link-target");
        assert!(matches!(real.stage(&NoHooks), StageResult::Staged { .. }));
        case.move_folder(&real.support.join("runtime/0.1.0"), &elsewhere.join("0.1.0"));
        assert_eq!(failed(case.stage(&NoHooks)).0, StageStep::Copy);
    }

    #[test]
    fn a_version_that_is_a_link_is_replaced_by_a_real_copy_without_touching_its_target() {
        let case = Case::new("version-link");
        let elsewhere = case.root.join("elsewhere");
        let rt = case.support.join("runtime/0.1.0");
        // Even a complete copy behind the link does not count.
        assert!(matches!(case.stage(&NoHooks), StageResult::Staged { .. }));
        case.move_folder(&rt, &elsewhere);
        link_folder(&elsewhere, &rt);
        assert!(matches!(case.stage(&NoHooks), StageResult::Staged { .. }));
        assert!(is_real_dir(&rt) && is_complete(&rt));
        assert!(is_complete(&elsewhere));
        assert_eq!(fs::read_dir(case.support.join("runtime")).unwrap().count(), 1);
    }

    #[test]
    fn removing_left_overs_never_follows_a_link() {
        let case = Case::new("stale-links");
        let precious = case.root.join("precious");
        fs::create_dir_all(&precious).unwrap();
        fs::write(precious.join("keep"), "keep").unwrap();
        let runtime = case.support.join("runtime");
        fs::create_dir_all(runtime.join(".staging-inside/deep")).unwrap();
        link_folder(&precious, &runtime.join(".staging-inside/deep/link"));
        link_folder(&precious, &runtime.join(".staging-link"));
        match case.stage(&NoHooks) {
            StageResult::Staged { removed_stale, .. } => assert_eq!(removed_stale, [".staging-inside", ".staging-link"]),
            other => panic!("{other:?}"),
        }
        assert_eq!(fs::read_to_string(precious.join("keep")).unwrap(), "keep");
        assert_eq!(fs::read_dir(&runtime).unwrap().count(), 1);
    }

    #[test]
    fn left_overs_go_before_the_disk_check_so_their_space_counts() {
        struct NoRoom;
        impl StageHooks for NoRoom {
            fn free_bytes(&self, dir: &Path) -> io::Result<u64> {
                assert!(!dir.join(".staging-crashed").exists());
                Ok(0)
            }
        }
        let case = Case::new("stale-first");
        fs::create_dir_all(case.support.join("runtime/.staging-crashed")).unwrap();
        assert_eq!(failed(case.stage(&NoRoom)).0, StageStep::Disk);
    }

    #[test]
    fn a_second_start_waits_for_the_first_and_does_not_delete_its_folder() {
        use std::sync::mpsc::{Receiver, Sender, channel};
        /// The first start: stops in its first copy until the second one is waiting.
        struct First(Mutex<Option<(Sender<()>, Receiver<()>)>>);
        impl StageHooks for First {
            fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
                if let Some((copying, second_waits)) = self.0.lock().unwrap().take() {
                    copying.send(()).unwrap();
                    second_waits.recv_timeout(Duration::from_secs(20)).unwrap();
                }
                fs::copy(from, to).map(|_| ())
            }
        }
        struct Second(Mutex<Sender<()>>);
        impl StageHooks for Second {
            fn copy(&self, _from: &Path, _to: &Path) -> io::Result<()> {
                panic!("the second start copies nothing")
            }
            fn sleep(&self, _time: Duration) {
                let _ = self.0.lock().unwrap().send(());
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        let case = Case::new("two-starts");
        let (copying, is_copying) = channel();
        let (waits, second_waits) = channel();
        std::thread::scope(|scope| {
            let first = scope.spawn(|| case.stage(&First(Mutex::new(Some((copying, second_waits))))));
            is_copying.recv_timeout(Duration::from_secs(20)).unwrap();
            let second = case.stage(&Second(Mutex::new(waits)));
            assert!(matches!(second, StageResult::Present { .. }), "{second:?}");
            let first = first.join().unwrap();
            assert!(matches!(first, StageResult::Staged { .. }), "{first:?}");
        });
    }

    #[test]
    fn a_start_gives_up_when_another_one_never_ends_and_deletes_nothing() {
        let case = Case::new("lock-held");
        fs::create_dir_all(case.support.join("runtime/.staging-live")).unwrap();
        let other = fs::File::create(case.support.join("staging.lock")).unwrap();
        other.try_lock().unwrap();
        let hooks = Held::new("nothing", 0, 0);
        let (step, error) = failed(case.stage(&hooks));
        assert_eq!(step, StageStep::Copy);
        assert_eq!(error, "another start has been copying the services for more than 180 seconds");
        assert_eq!(hooks.waited(), LOCK_TOTAL);
        assert!(case.support.join("runtime/.staging-live").is_dir());
        // The system frees the lock when the other program ends.
        drop(other);
        assert!(matches!(case.stage(&NoHooks), StageResult::Staged { .. }));
    }

    #[test]
    fn a_copy_with_missing_or_short_files_is_replaced_not_started() {
        let case = Case::new("damaged");
        let rt = case.support.join("runtime/0.1.0");
        assert!(matches!(case.stage(&NoHooks), StageResult::Staged { .. }));
        type Damage = fn(&Path);
        let damages: [(&str, Damage); 5] = [
            ("a file is gone", |rt| fs::remove_file(rt.join("kairosd/main.js")).unwrap()),
            ("a file is empty", |rt| fs::write(rt.join("node/bin/node"), "").unwrap()),
            ("a folder has a file's name", |rt| {
                fs::remove_file(rt.join("kairosd/main.js")).unwrap();
                fs::create_dir(rt.join("kairosd/main.js")).unwrap();
            }),
            ("the manifest is cut off", |rt| fs::write(rt.join("manifest.json"), "{\"version\":").unwrap()),
            ("the manifest is gone", |rt| fs::remove_file(rt.join("manifest.json")).unwrap()),
        ];
        for (name, damage) in damages {
            damage(&rt);
            match case.stage(&NoHooks) {
                StageResult::Staged { removed_stale, .. } => assert_eq!(removed_stale.len(), 1, "{name}"),
                other => panic!("{name}: {other:?}"),
            }
            assert!(is_complete(&rt), "{name}");
            assert!(matches!(case.stage(&NoHooks), StageResult::Present { .. }), "{name}");
            assert_eq!(fs::read_dir(case.support.join("runtime")).unwrap().count(), 1, "{name}");
        }
    }

    #[test]
    fn windows_a_damaged_copy_that_a_program_still_uses_stays_and_the_text_says_so() {
        let case = Case::new("damaged-in-use");
        let rt = case.support.join("runtime/0.1.0");
        fs::create_dir_all(&rt).unwrap();
        fs::write(rt.join("marker"), "in use").unwrap();
        let (step, error) = failed(case.stage_on("windows", &Held::new("rename", 5, usize::MAX)));
        assert_eq!(step, StageStep::Commit);
        assert!(error.contains("is incomplete and cannot be replaced; a program may still run from it"), "{error}");
        assert_eq!(fs::read_to_string(rt.join("marker")).unwrap(), "in use");
        assert_eq!(fs::read_dir(case.support.join("runtime")).unwrap().count(), 1);
    }

    #[test]
    fn a_damaged_copy_comes_back_when_the_new_one_cannot_take_its_place() {
        struct NewOneStuck;
        impl StageHooks for NewOneStuck {
            fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
                if from.join("marker").exists() { fs::rename(from, to) } else { Err(io::Error::other("EIO")) }
            }
        }
        let case = Case::new("damaged-comes-back");
        let rt = case.support.join("runtime/0.1.0");
        fs::create_dir_all(&rt).unwrap();
        fs::write(rt.join("marker"), "old").unwrap();
        assert_eq!(failed(case.stage(&NewOneStuck)), (StageStep::Commit, "EIO".into()));
        assert_eq!(fs::read_to_string(rt.join("marker")).unwrap(), "old");
        assert_eq!(fs::read_dir(case.support.join("runtime")).unwrap().count(), 1);
    }

    #[test]
    fn a_runtime_of_the_script_installer_is_never_judged_or_replaced() {
        let case = Case::new("cli");
        case.write_manifest("cli-abc");
        let rt = case.support.join("runtime/cli-abc");
        fs::create_dir_all(&rt).unwrap();
        // scripts/cli-runtime.mjs writes numbers as modes, and links.
        let manifest = r#"{"version":"cli-abc","files":[{"path":"a","link":"b"},{"path":"b","sha256":"","bytes":1,"mode":420}]}"#;
        fs::write(rt.join("manifest.json"), manifest).unwrap();
        assert_eq!(case.stage(&NoHooks), StageResult::Present { version: "cli-abc".into(), rt: rt.clone() });
        assert_eq!(fs::read_to_string(rt.join("manifest.json")).unwrap(), manifest);
    }

    /// A start without this lock, for example of an older build, may still finish first.
    #[test]
    fn a_rename_that_lost_the_race_reports_the_copy_that_won() {
        struct LostRace;
        impl StageHooks for LostRace {
            fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
                fs::rename(from, to)?;
                Err(io::Error::from(io::ErrorKind::DirectoryNotEmpty))
            }
        }
        let case = Case::new("race");
        let rt = case.support.join("runtime/0.1.0");
        assert_eq!(case.stage(&LostRace), StageResult::Present { version: "0.1.0".into(), rt });
    }

    /// What only Windows itself can show: its error numbers, its locks and its folder names.
    #[cfg(windows)]
    mod on_windows {
        use super::*;
        use std::os::windows::fs::OpenOptionsExt;

        #[test]
        fn free_bytes_answers_for_a_real_folder_and_refuses_a_cut_path() {
            assert!(free_bytes(&std::env::temp_dir()).unwrap() > 0);
            assert!(free_bytes(&std::env::temp_dir().join("kwb12-no-such-folder")).is_err());
            assert_eq!(free_bytes(Path::new("C:\\\0evil")).unwrap_err().kind(), io::ErrorKind::InvalidInput);
        }

        /// The app learns its own folder from Tauri in the form `\\?\C:\…`, in which Windows takes no `/`.
        #[test]
        fn folders_in_the_long_form_work() {
            let mut case = Case::new("long-form");
            fs::create_dir_all(&case.support).unwrap();
            for folder in [&mut case.payload, &mut case.support] {
                *folder = fs::canonicalize(&*folder).unwrap();
                assert!(folder.to_string_lossy().starts_with(r"\\?\"), "{folder:?}");
            }
            assert!(free_bytes(&case.support).unwrap() > 0);
            assert!(matches!(case.stage(&NoHooks), StageResult::Staged { .. }));
            assert!(matches!(case.stage(&NoHooks), StageResult::Present { .. }));
        }

        #[test]
        fn a_copy_of_a_read_only_file_can_be_flushed() {
            let case = Case::new("read-only");
            let file = case.payload.join("kairosd/main.js");
            let mut permissions = fs::metadata(&file).unwrap().permissions();
            permissions.set_readonly(true);
            fs::set_permissions(&file, permissions.clone()).unwrap();
            assert!(matches!(case.stage(&NoHooks), StageResult::Staged { .. }));
            #[expect(clippy::permissions_set_readonly_false, reason = "Windows: so that the test can delete it")]
            permissions.set_readonly(false);
            fs::set_permissions(&file, permissions).unwrap();
        }

        /// share_mode(0): nobody else may open the file while this handle lives.
        fn hold(file: &Path) -> fs::File {
            fs::OpenOptions::new().read(true).share_mode(0).open(file).unwrap()
        }

        #[test]
        fn a_payload_file_that_is_free_again_after_a_moment_is_copied() {
            let case = Case::new("released");
            let held = hold(&case.payload.join("kairosd/main.js"));
            std::thread::scope(|scope| {
                scope.spawn(move || {
                    std::thread::sleep(Duration::from_millis(300));
                    drop(held);
                });
                assert!(matches!(case.stage(&NoHooks), StageResult::Staged { .. }));
            });
        }

        #[test]
        fn a_payload_file_that_stays_locked_fails_at_copy() {
            let case = Case::new("locked");
            let old = case.seed_old_version();
            let held = hold(&case.payload.join("kairosd/main.js"));
            let (step, error) = failed(case.stage(&Held::new("nothing", 0, 0)));
            drop(held);
            assert_eq!(step, StageStep::Copy);
            assert!(error.starts_with("kairosd/main.js: ") && error.contains("(os error 32)"), "{error}");
            case.assert_old_intact_and_no_staging(&old);
        }

        /// Opens a staged file like a scanner does, right before the rename, and lets go a little later.
        /// Whatever number Windows gives the refusal, the start has to end well.
        #[test]
        fn the_rename_waits_for_a_scanner_that_reads_a_staged_file() {
            struct Scanner(Mutex<bool>);
            impl StageHooks for Scanner {
                fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
                    if std::mem::take(&mut *self.0.lock().unwrap()) {
                        let reading = fs::File::open(from.join("node/bin/node")).unwrap();
                        std::thread::spawn(move || {
                            std::thread::sleep(Duration::from_millis(300));
                            drop(reading);
                        });
                    }
                    fs::rename(from, to)
                }
            }
            let case = Case::new("scanner");
            assert!(matches!(case.stage(&Scanner(Mutex::new(true))), StageResult::Staged { .. }));
        }

        #[test]
        fn a_support_folder_with_a_long_name_works() {
            let mut case = Case::new("long");
            case.support = case.root.join("s".repeat(120)).join("t".repeat(120));
            assert!(matches!(case.stage(&NoHooks), StageResult::Staged { .. }));
            assert!(matches!(case.stage(&NoHooks), StageResult::Present { .. }));
        }
    }
}
