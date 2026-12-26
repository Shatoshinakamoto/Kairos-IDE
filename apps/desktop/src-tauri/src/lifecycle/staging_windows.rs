// The Windows half of staging.rs (KWB-12): free space and flushing. A child module of staging.rs, which
// picks it with `#[path]`.
//   In:  a folder or file path that staging.rs built. Out: a number of bytes, or a file on the disk.
//   Trust boundary: the Windows API. The paths carry no NUL character, which would cut them short.
//   Dependencies: std, and one call of kernel32.dll, declared here as in pipe_windows.rs.
use std::ffi::c_void;
use std::fs;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::null_mut;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetDiskFreeSpaceExW(folder: *const u16, available_to_me: *mut u64, total: *mut c_void, free: *mut c_void) -> i32;
}

/// GetDiskFreeSpaceExW stops at 260 characters. The standard library avoids that limit only in its own calls.
const LONG_PATH: usize = 248;

/// Free bytes for this user on the volume holding `dir`, with a disk quota already taken off.
/// `dir` must exist.
pub fn free_bytes(dir: &Path) -> io::Result<u64> {
    // A long name is no reason to refuse a start: a folder further up is on the same drive.
    let dir = dir.ancestors().find(|folder| folder.as_os_str().len() < LONG_PATH).unwrap_or(dir);
    // An empty last part adds the closing backslash that a folder on a network share needs.
    let mut name: Vec<u16> = dir.join("").as_os_str().encode_wide().collect();
    // SECURITY: Windows would stop reading at a NUL and answer for another folder (CWE-158).
    if name.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL character"));
    }
    name.push(0);
    let mut available = 0u64;
    // SAFETY: `name` ends with NUL and outlives the call; `available` is one aligned 64-bit number; null is
    // allowed for the two figures nobody asked for.
    if unsafe { GetDiskFreeSpaceExW(name.as_ptr(), &raw mut available, null_mut(), null_mut()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(available)
}

/// Writes a staged file through to the disk. Windows flushes only through a handle that may write, and the
/// copy inherits a read-only mark, so that mark is taken off first. It is this app's own copy.
pub fn flush(file: &Path) -> io::Result<()> {
    let mut permissions = fs::metadata(file)?.permissions();
    if permissions.readonly() {
        #[expect(clippy::permissions_set_readonly_false, reason = "Windows: only the read-only mark, not who may write")]
        permissions.set_readonly(false);
        fs::set_permissions(file, permissions)?;
    }
    fs::OpenOptions::new().write(true).open(file)?.sync_data()
}
