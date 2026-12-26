# apps/desktop/scripts/package-windows.mjs (KWB-09, KWB-11, KWB-17)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Purpose

Builds the Windows installer: one file that holds the app, both background services, Node and the licence files. It then checks what is in it, and it does not hand out a file that fails a check.

```
node apps/desktop/scripts/package-windows.mjs [--out <folder>] [--drill <name> [--version <version>]] [--host <file>] [--cross] [--keep-target]
```

It installs nothing, uploads nothing and signs nothing. It needs no administrator rights. What the finished installer does is described in [../features/windows-installer.md](../features/windows-installer.md).

## What you need

- Windows 11 on a 64-bit PC (x64), and about 10 GB of free space.
- The tools that `scripts\install.ps1 -Only dependencies` names: Node 24, pnpm, Rust, and Microsoft's C++ build tools. That script shows every command and asks first. Microsoft's licence terms are yours to read and to accept.
- The packages: `pnpm install` in the checkout.
- The checkout in a short folder such as `C:\src\kairos`. Its path may hold no `"`, `$` or backtick.

The first run downloads Node for Windows, the installer builder NSIS and one plug-in for it, and Cargo downloads Rust packages. Every download is compared with a SHA-256 in this repository. The first run takes long, because the whole app is compiled.

## Options

There are no short forms. An unknown option stops the command before it does anything.

| Option | Value | Default | What it does |
|---|---|---|---|
| `--out` | folder | `apps/desktop/release/<version>` | Where the two result files go. The folder is made when it is missing. Only files with the names of the two results are replaced |
| `--drill` | 1 to 12 small letters or digits, first a letter | off | A throwaway package for the test in [drill-windows.md](drill-windows.md). It is called "Kairos Fork Drill \<name\>" and has its own folder, registry keys and entry in "Installed apps". It refuses to run without `KAIROS_SUPPORT` and `KAIROS_SERVICE_LABEL_PREFIX`, so it cannot touch a real installation |
| `--version` | such as `0.0.1-drill.2` | from the Git tags | Only for a drill, to try an update. At most 36 characters, because the app takes a version of 64 and the commit and a hash come behind it. Without `--drill` the value is ignored, with a note, because a real version must name its source |
| `--host` | file | built by this command | A finished `kairos-pty.exe`. **It must come from the Rust sources of this checkout.** The command checks that it is a program for x64 that needs only Windows' own DLLs. It cannot check which source it was made from |
| `--cross` | none | off | **For checks on Linux only.** Runs the same steps with the GNU toolchain. Needs `--host`. The result is called `NOT-FOR-USE_...`, was never started on Windows, and must not be installed or passed on |
| `--keep-target` | none | off | Leaves Tauri's own copy of the installer in Cargo's folder |

There is no option that skips a check.

## Environment variables

| Variable | Meaning |
|---|---|
| `CARGO_TARGET_DIR` | Cargo's build folder. Default `%LOCALAPPDATA%\kairos-fork\Cache\cargo-target-tauri` |
| `KAIROS_CI_CACHE` | The folder for downloads. Default `%LOCALAPPDATA%\kairos-fork\Cache` |
| `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY` | Downloads through a proxy |
| `TAURI_CONFIG` | Must not be set. The command stops, because this variable would change the app's configuration |
| `NSISDIR`, `NSISCONFDIR`, `NSIS_PATH` | Taken away from the installer builder, because they name other builder files |

No option and no variable takes a password or a token.

## Results

Two files in the output folder:

- `Kairos Fork_<version>_x64-setup.exe`, the installer. It is **not signed**.
- `build-record.json`: the version, the commit, whether the checkout had changes that are in no commit (a new file in a source folder counts too), the size and SHA-256 of the installer, the number of files, the longest path, every program with the DLLs that it needs, whether `kairos-pty.exe` was built from this source or given with `--host`, and the versions of the tools. It names no folder of your PC.

The last lines on the screen repeat the path and the SHA-256.

**Exit codes:** 0 the installer is there and passed every check, 1 something failed or the command line was wrong. After 1 there is no new installer in the output folder. An older one that was there stays, so compare the version and the SHA-256.

## What it does

1. It looks at the command line, at the system, and at two settings of the PC that would change every installer (`TAURI_CONFIG` and a file `nsisconf.nsh` in your user folder).
2. It takes `apps/desktop/build` and Cargo's build folder for itself, with a folder `.package-lock` in each. A second package build at the same time is refused, because the two would mix their files.
3. It deletes the results of earlier TypeScript builds (the folders `dist` of all parts) and builds them again, so that nothing of a deleted source file gets into the package. Then it builds `kairos-pty.exe`.
4. It puts the services, Node and all their packages into `apps/desktop/build/daemon` and writes `manifest.json` with the size and SHA-256 of every file.
5. It writes the licence files into `apps/desktop/build/licenses`. See [../features/about-and-licences.md](../features/about-and-licences.md).
6. It puts the pinned NSIS and its plug-in where Tauri looks for them. Tauri would otherwise download both and check them with SHA-1 only.
7. It starts `tauri build` with our own installer script.
8. It checks the result, see below, and copies it to the output folder.

### The checks

| Check | Why |
|---|---|
| Every payload file has the size and SHA-256 of the manifest | The app compares them again at its first start and refuses a wrong file |
| The finished installer script copies exactly the app, the payload and the three licence files, each from the checked folder | Nothing gets in unseen and nothing is forgotten |
| `KairosFork.exe` says that it has the name and the version of this package | A real package and a drill share Cargo's folder. The program of the one in the installer of the other would use its data |
| Git names the same commit after the build as before, and no new changes | A build takes minutes. Work in the checkout meanwhile would get into the package, and the record would name a commit without it |
| The payload was not put together on Linux (`cross_built`) | Such a payload was never started |
| Every `.exe`, `.dll` and `.node`, and the installer itself, is for the right processor and needs only DLLs that a clean Windows 11 has | A PC without Microsoft's Visual C++ runtime could not start it |
| The app has the manifest that asks for version 6 of Windows' Common Controls | Without it Windows ends the app at its start with 0xc0000139. The manifest is `apps/desktop/src-tauri/windows/app-manifest.xml`, and `build.rs` gives it to Microsoft's linker for the app and for the test programs |
| No path is longer than 140 characters, every name has only characters that the app allows (letters, digits, space and a few signs) and is not a device name of Windows, and no two names differ only in upper and lower case | Windows limits a path to 259 characters in many programs. The app has the same rules and refuses any other payload |
| The licence files exist, `LICENSE.txt` is the AGPL, and every part in the package has its licence text | The licences ask for them |
| The folder with NSIS holds exactly the pinned files, also after the build | A newer Tauri could fetch something else |
| Tauri made one installer, with the expected name | An old result does not pass for a new one |

## Examples

Basic, an installer from this checkout:
```
node apps/desktop/scripts/package-windows.mjs
```
Common, with a folder of your own. Look at the record afterwards:
```
node apps/desktop/scripts/package-windows.mjs --out ..\kairos-installer
type ..\kairos-installer\build-record.json
```
Two drill packages, to test an update:
```
node apps/desktop/scripts/package-windows.mjs --drill a --version 0.0.1-drill.1 --out ..\kairos-drill\v1
node apps/desktop/scripts/package-windows.mjs --drill a --version 0.0.1-drill.2 --out ..\kairos-drill\v2
```
On Linux, for checks only. This needs `makensis`, the MinGW compiler and Rust's target `x86_64-pc-windows-gnu`:
```
cargo build --release --locked -p kairos-pty --target x86_64-pc-windows-gnu
node apps/desktop/scripts/package-windows.mjs --cross --host target/x86_64-pc-windows-gnu/release/kairos-pty.exe
```

## Security of the options

- `--host` puts a program that you name into the installer. Use a file that you built yourself a moment ago.
- `--cross` makes an installer that nobody has started. Its name, its build record and the payload's manifest say so, and a build on Windows refuses such a payload.
- A build from a checkout with uncommitted changes gets a version of its own, such as `0.1.0-dev.20+0123456789ab.dirty.89abcdef`. The last part is a hash of the services' files, so the app notices that a second such build has other services. The build says so on the screen, in `SOURCE.txt` and in the build record. **Do not pass it on:** the public source would not match it, and AGPL-3.0 asks for the exact source.

## Troubleshooting

| Message | What to do |
|---|---|
| "builds on Windows only" | Use `package-linux.mjs` or `package-mac.mjs`, or `--cross` for a check |
| "nsisconf.nsh in your user folder" | Move `%APPDATA%\nsisconf.nsh` to another folder while you build. NSIS runs it inside every installer |
| "has sha256 ..., expected ..." | The download was changed or cut off. Try again. If it stays, do not go on. Somebody replaced the file or a proxy changes it |
| "the installer's tools are not the pinned ones" | Tauri was updated and fetched something new. Look up the versions of its bundler and change `windows-tools.mjs` |
| "needs VCRUNTIME140.dll, which Windows does not bring" | With `--host`: that program was built without its C runtime inside. Leave out `--host`, so that this command builds it the right way. Without `--host`: a package brought a new program. Look at its name in the message |
| "Git cannot say which commit this is" | Build from a clone with Git installed, not from a downloaded ZIP file of the source. The licence files must name the exact source |
| "the path of this checkout is too long" | Move the checkout to a shorter folder |
| "another package build ... uses" | Wait until the other build has ended. A build that was cut off does not block the next one. If the message stays although none runs, delete the folder that it names |
| "the source changed while it was built" | Build again, and leave the checkout alone until the build has ended |
| "characters too long" | Take a shorter `--version` for the drill |
| "pnpm" is not found | Open a new terminal after `scripts\install.ps1 -Only dependencies`, or use the terminal in which that script ran |

## Limits

- **It has not run on a real Windows PC yet.** On Linux the whole build ran with `--cross` on 2026-12-26. See the test evidence in [../features/windows-installer.md](../features/windows-installer.md).
- The Windows form of the pinned NSIS 3.13 built the whole installer script in Wine on 2026-12-26, without a warning. The `--cross` build uses the NSIS of the Linux system instead.
- The packages in `node_modules` are taken as `pnpm install` left them. A file that somebody changed there by hand gets into the package, and no check here notices it. After such a change, delete `node_modules` and run `pnpm install --frozen-lockfile`.
- The checks read the script that builds the installer, not the finished installer file. NSIS copies what that script says.
- `KairosFork.exe` in the installer differs in three bytes from the one in Cargo's folder. Tauri writes the kind of package into it while it packs, and takes it out again afterwards.
- The DLL check sees the DLLs that a program names itself. A DLL that a program loads later by name is not seen.
- Program files hold names of folders of the PC on which they were built, because Rust writes source paths into its error messages. Build in a neutral folder such as `C:\src\kairos` if you want to pass the installer on.

Dependencies: Node's own modules, the locked Tauri command `@tauri-apps/cli` 2.12.6, NSIS 3.13 and nsis_tauri_utils 0.5.3.
