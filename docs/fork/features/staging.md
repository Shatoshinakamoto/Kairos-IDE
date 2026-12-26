# Copying the services into place (KWB-12)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Overview

The installed app brings its background services along, in the folder `daemon` next to the program. They do not run from there. At the first start the app copies them to `<data folder>\runtime\<version>\` and starts them from that copy, so an update of the app can replace its own files while the services keep running.

This step is called **staging**. In the original it could not work on Windows: the free space was never read, the check of the file permissions always failed, and the files could not be written through to the disk. Now it works there, and it is stricter on every system about what the list of files may say.

You do not have to do anything for it. It takes part in every start that does not find the services running, and it ends at once when a complete copy is there.

## How it works

```mermaid
flowchart TD
  A[Read and check manifest.json] --> B{Complete copy of<br>this version there?}
  B -->|yes| Z[Use it]
  B -->|no| C[Wait for the lock<br>staging.lock]
  C --> D[Delete left-overs<br>.staging-*]
  D --> E{Room for twice<br>the size?}
  E -->|no| X[Stop and say<br>how much is missing]
  E -->|yes| F[Copy every listed file<br>to .staging-id]
  F --> G[Compare size and SHA-256]
  G --> H[Write through to the disk]
  H --> I[Rename to the version's name]
  I --> Z
```

- **All or nothing.** The copy gets its real name in one step at the very end. When anything goes wrong before that, the unfinished folder is deleted and the versions that were there stay as they are.
- **A copy counts only when it is complete.** The app looks at every file in the copy's own list and compares its size. If a file is missing or too short, for example after a power cut or a delete that was interrupted, the whole copy is replaced. If the new copy cannot take its place, the old one is put back. Before this change, such a copy was started as it was. The look takes a small part of a second.
- **One start at a time.** The app holds an empty file, `staging.lock` in the data folder, while it copies. A second start waits up to 3 minutes and then uses the finished copy. Windows, macOS and Linux free the lock when a program ends, also after a crash. So every `.staging-…` folder that is found under the lock is a left-over and can go.
- **Patience on Windows.** A virus scanner or the search indexer opens new files for a moment, and Windows then refuses to copy, flush or rename them. The app tries again, first after 0.02 seconds, later every 0.5 seconds, and for 10 seconds in all. The final rename has 10 more seconds of its own. Any other error, such as a full disk, stops at once.

What the list of files (`manifest.json`) may hold. The rules are the same on every system:

| Part | Rule |
|---|---|
| File paths | At most 140 characters. Parts separated by `/`, made of ASCII letters, digits and the signs `` !#$%&'()+,-.;=@[]^_`{}~ `` and space. No empty part, no `.` or `..`, no part that ends with a dot or a space, no Windows device name such as `NUL` or `COM1`, also not with an ending |
| The same file twice | Refused, also when only upper and lower case differ |
| Version | At most 64 letters, digits, `.`, `+` and `-`. Does not start with a dot and follows the rules above |
| Number of files, size of the list | At most 20,000 files and 8 MB. The real list has under 3,000 files and 0.6 MB |
| Sizes | Twice their sum has to fit into 64 bits |
| File mode | Compared on macOS and Linux. On Windows it is always `100644` and not compared, because Windows has no such mode |

The code is in `apps/desktop/src-tauri/src/lifecycle/staging.rs`, the two Windows calls in `staging_windows.rs` beside it. The list is written by `apps/desktop/scripts/assemble-daemon-payload.mjs`.

## How it is secure

What is protected: your files outside the runtime folder, and that the services start from exactly the files that came with the app.

| Threat | Control | Reference |
|---|---|---|
| A path in the list leads out of the folder: `..`, `C:\…`, `\\server\…`, `file:stream` | An allow list of characters, and rules for every part of a path. A list with one bad entry is refused as a whole, before anything is written | CWE-22, NIST SI-10 |
| Two entries mean one file on Windows, so the second replaces the first after a check | Compared without upper and lower case. Other alphabets are not allowed, because `é` has two spellings. The hashes are compared after the last copy | CWE-178 |
| Sizes that overflow make a full disk look empty | Checked addition | CWE-190 |
| A huge list fills the memory | Limits for the size of the file and the number of entries | CWE-400 |
| A link or a junction in the program folder brings in a foreign file | The folder itself, every folder in it and every file must be real | CWE-59 |
| `runtime` is a junction, so deleting and renaming happen somewhere else | Refused. A version folder that is a link is replaced by a real copy, and what it led to is not touched | CWE-59 |
| Deleting a left-over follows a junction into your files | The junction itself is removed, never what it leads to | CWE-59 |
| A file is damaged, or was changed on the way | Size and SHA-256 of every file after copying. The list that is stored with the copy is the text that was checked, not read a second time | CWE-354, CWE-367, NIST SI-7 |
| Two starts at once delete each other's files | The lock | CWE-362 |
| A power cut leaves empty files that look finished | Every file is written through to the disk before the rename, and the sizes are looked at again at the next start | NIST SC-24 |

**What it does not protect against.** The hashes find damage and mix-ups, they are not a signature. The program folder and the data folder belong to your account, so a program that runs as you can change the files and the list together, in either place. The app is not signed yet, so nothing can tell you that this happened.

## How to use it

There is nothing to set. To test it, from a clone of the repository:

```
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib lifecycle::staging
```

To copy a real payload into a folder of your choice, in PowerShell:

```
$env:KAIROS_TEST_PAYLOAD = "<clone>\apps\desktop\build\daemon"
$env:KAIROS_TEST_SUPPORT = "<an empty folder>"
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml --lib real_build -- --ignored --nocapture
```

It prints the result and how long the look at a finished copy took. It fails when that look takes a second or more. Delete the second folder afterwards.

## Dependencies

None were added. The free space comes from one call of `kernel32.dll`, everything else from Rust's standard library and the crates that were there before (`serde`, `serde_json`, `sha2`, `libc`).

## Limits and known risks

- Not yet run on a real Windows PC. The tests ran on Linux and, built for Windows, in Wine 9. Wine showed locked files, free space, flushing, the lock and the long form of paths (`\\?\C:\…`) in which the app learns its own folder. Three things only Windows itself can show: Wine cannot make a junction, it renames a folder in which a file is open, and it does not stop at 260 characters in a path. The tests for them are there. The Windows part of `.github/workflows/rust.yml` runs them for a pull request.
- The time for the first copy on Windows is not measured.
- A changed file of the same size in a finished copy is not noticed. Hashing about 140 MB at every start would cost more than it brings, because a program that can change the file can change the list too.
- Two builds with the same version share one folder, and the first one stays. The version holds the commit, so this only happens to builds with changes that are not committed. Commit your changes before you build a second setup, or a PC that has the first one keeps its services.
- A copy that is incomplete **and** still in use cannot be replaced on Windows. The app says so. Ending the services, or a restart of the PC, helps.
- A runtime that `scripts/install-cli.mjs` made (`cli-…`) is never judged, replaced or deleted here.
- `staging.lock` stays in the data folder. It is empty. Deleting it while no copy is running does no harm.
- A build of this fork from before this change does not know the lock.

## Troubleshooting

The window shows what went wrong and offers Retry. The exact text follows after "Details".

| You see | It means | Do this |
|---|---|---|
| `needs … bytes free in …, has …; short by … bytes` | The disk is too full. Twice the size of the services is needed while copying | Free some space, then Retry |
| `… also after waiting 10 seconds for other programs to let go of it` | Another program keeps a file open, or your account may not write there | Retry in a moment. If it stays, see which program uses the folder named in the message |
| `another start has been copying the services for more than 180 seconds` | A second copy of the app is still at it, or hangs | Close the other one, then Retry |
| `… is incomplete and cannot be replaced; a program may still run from it` | The services run from a damaged copy | Restart the PC, then start the app |
| `… bytes, manifest says …`, `sha256 …, manifest says …`, `(os error 2)`, or `not a file of the payload` | The files of the installed app are damaged or missing. A virus scanner may have taken one away | Look into the scanner's list of blocked files, then install the app again |
| The app is not completely installed, and `"status":"no_payload"` in `logs\desktop.log` | The list `manifest.json` in the program folder is missing, damaged or breaks a rule from above. Nothing is copied then | Install the app again |
| `… is a link; it must be a folder of its own` | `runtime` in the data folder leads to another place | Replace the link by a normal folder. It is filled again by itself |
