# About, source code and licence files (KWB-05)

This page belongs to an unofficial fork that is not affiliated with haelyra. Licence: AGPL-3.0-only.

## Overview

Kairos is free software under the licence AGPL-3.0. Whoever gives a changed version to others, or lets others use it over a network, must say so, must pass on the licence text and must offer the source code of exactly that version. This fork does that in three places:

| Where | What a person sees |
|---|---|
| The app: Settings, General, About Kairos Fork | Name, version with its commit, "unofficial fork", copyright, licence, no warranty, a link to the exact source, a link to the original project, and what Kairos does not protect |
| The web page that a phone opens over Remote access | One small paragraph with the version, the licence and the source link: on the pair screen, below the task list, and on "This device". The page of the phone app shows the same card as the desktop app |
| The installed Windows program, folder `licenses` | `LICENSE.txt`, `THIRD-PARTY-NOTICES.txt` and `SOURCE.txt` |

The parts of AGPL-3.0 behind this are section 0 (the notices a program shows), 4 to 6 (passing on the licence, the notices and the source) and 13 (people who use the program over a network). This page explains what was built. It is not legal advice, and no lawyer has checked it.

## How it works

```mermaid
flowchart LR
  G[Git: version and commit] --> P[page-version.mjs]
  P --> W[web page and phone page]
  G --> B[packaging script] --> D[desktop window]
  W --> L[source-link.ts: commit to address]
  D --> L
  S[assembled services] --> N[third-party-notices.mjs]
  C[package.json files, cargo metadata,<br>Rust's own copyright pages] --> N
  N --> F[licenses folder of the installer]
```

**The version names the source.** A version looks like `0.1.0-dev.12+a7d03a10b983`. The part after `+` is the commit. `apps/remote-web/src/source-link.ts` turns it into `https://github.com/<repository>/tree/<commit>`.

| The version ends with | Meaning | Where the link goes |
|---|---|---|
| `+` and 12 or 40 hex digits | Built from exactly this commit | To this commit |
| `+<commit>.dirty` | The source had changes that no commit holds | To the repository, with the sentence that the exact source is unknown |
| Nothing, or anything else | The build does not know its commit | To the repository, with the same kind of sentence |

The web page and the phone page ask `scripts/page-version.mjs` when they are built. It takes the version from Git, or from `VITE_KAIROS_APP_VERSION` if a packaging script has set it. A version in that variable that names another commit than the one that is checked out stops the build. `.dirty` is added when a tracked file was changed, and also when one of the source folders (`apps`, `migrations`, `packages`, `patches`, `scripts`, `services`) has a new file that is in no commit. An unpacked archive that lies inside another Git repository does not get the commit of that repository. The desktop window gets its version from the packaging script only, so a window from a development build says "development build" and links the repository.

**The links.** In the desktop app a link is a button. It asks the app's Rust part to open the address in your browser. If that is refused or fails, the address is copied and the page says so. In a browser it is a normal link in a new tab.

**The licence files.** `scripts/third-party-notices.mjs` looks at what is really in the program, not at a list that somebody keeps by hand:

1. every npm package in the assembled services, found in the folders themselves,
2. every npm package that the two pages use, with everything those packages use,
3. every Rust crate of both programs for Windows, from `cargo metadata` and `Cargo.lock`,
4. Rust's standard library and the crates in it, from the documents of the installed Rust toolchain,
5. Node, SQLite, Microsoft's WebView2 loader, the installer program itself, and what was copied into the source from other projects: an editor and a few icon shapes. These are entries in the script, because nothing in the packages names them.

It then writes one list with name, version, licence, authors, source and use of every part, and after it every licence text once. A run on the assembled services of a Linux test build with the Windows crates found 348 parts, and a licence text for each of them.

Before that it checks that the version, the services and the web page inside them were all built from the commit that `SOURCE.txt` will name. The web page is built first and can be left over from an older source, so the script looks for the version in the built page itself. If something does not fit, it stops and writes nothing.

A few packages are published without their licence text. For those the text was copied, unchanged, from their own repository into `scripts/licence-texts/`. The addresses stand in the script next to each entry.

**Fonts, icons, pictures and sounds.** The pages ship no font, no sound, and no picture files except the program's own icon. They use the fonts of your system. Most small icons were drawn for Kairos. A few shapes in the source come from other projects: the marks of Codex, Claude and Kimi are from LobeHub Icons (MIT), the mark of GitHub Copilot is from Simple Icons (CC0), and one gear is from Feather (MIT). The notices name them. The marks stand for the products of other companies and are their trademarks. They do not mean that these companies have anything to do with this fork. A test fails when a font, picture or sound file is added, so that somebody thinks of its licence. The names and colours of well-known terminal colour schemes are in the program as colour values only.

## How it is secure

| Threat | Control | Reference |
|---|---|---|
| A manipulated version sends people to another page | Only 12 or 40 lower-case hex digits of the version get into the address. The rest is a constant. Everything else gives the plain repository link | CWE-601, NIST SI-10 |
| A version text becomes code in a page | The build accepts only the characters of a version and quotes it. The pages show it as text | CWE-79, CWE-94 |
| The window of the app loads a web page, which would then sit next to the app's own functions | Links are buttons in the app. The Rust part opens the browser, and only for addresses on its own list | CWE-939, NIST SC-7 |
| The opened page controls or learns about the page it came from | `noopener` and `noreferrer` | CWE-1022, CWE-200 |
| The page or `SOURCE.txt` claims a source that is not the one in the build | `.dirty` marks a changed source, new files included. A variable cannot name another commit. The licence script stops when the version, the services or the web page in them come from another commit than the one it is told, or from a changed source that nobody mentioned | CWE-345, NIST CM-8 |
| A part with an unsuitable or unknown licence, or from an unknown place, gets into the installer | The script knows a short list of accepted licences and takes Rust crates from crates.io only. A folder in the services that it does not know stops the build too. Nothing is written then | NIST SA-4, SR-3 |
| A hostile package name or text writes outside the folder or tricks a terminal | Names are checked before they become a path, links are not followed, and control characters and direction marks are removed from texts | CWE-22, CWE-59, CWE-150 |
| People think that Kairos protects them from agents | The About card says plainly that it does not | CWE-250, NIST AC-6 |

**What the warnings mean.** Kairos adds no sandbox. An agent can do everything that your account can do. On Windows other accounts on the same PC can open the pipe of the background services, and only a secret token protects it. KWB-29 will close the pipe. The warning goes away with that change and not before.

## How to use it

**Read the licence.** Settings, General, About Kairos Fork. The licence text is the file `LICENSE` in the source code. In an installed Windows program it is also `licenses\LICENSE.txt` in the program's folder.

**Try the licence files by hand**, for example after you added a package. You need the installed packages and the assembled services (`apps/desktop/build/daemon`):

```
node scripts/third-party-notices.mjs apps/desktop/build/daemon <an empty folder>
```

It prints the three files, the number of parts and `missingTexts`. That list names parts for which no licence text was found. It should be empty. Exit code 0 means the files are written, 1 means a part was refused or something is missing, 2 means wrong usage.

**Accept a new licence.** Read its text, check that it may be part of an AGPL-3.0 program, then add its SPDX name to `ALLOWED` in the script. Do not add a licence only to make a build pass.

**Add a missing text.** Copy it unchanged from the project's own repository into `scripts/licence-texts/`, and add an entry with its address to `KNOWN_TEXTS`. The entry is used only while the package names the same licence.

**Another version of the installer program.** Change `INSTALLER_PARTS` and the texts together with the version. A test compares the versions with the tools that the installer build uses.

**Code or a drawing from another project in the source.** Add an entry to `otherParts` in the script, with its licence text. A new Rust version can also change the licence texts of its built-in functions: compare `scripts/licence-texts/compiler-builtins.txt` and `libm.txt` with the files of that version.

Tests: `node --test scripts/test/third-party-notices.test.mjs scripts/test/page-version.test.mjs`. After `pnpm run build` also `apps/remote-web/test/source-link.test.mjs` and `apps/desktop/test/settings-about.test.mjs`.

## Dependencies

No new ones. The scripts use Node, Git, and the cargo and rustc that the project already pins.

## Limits

- The link to the exact source works only after the commit was pushed to the public repository. Publish the commit before you give a build to anybody.
- A copy of the source without its Git history cannot name its commit. The pages then link the repository and say that the exact source is unknown.
- The licence files are made for the Windows installer. The Mac and Linux packages of the original do not contain them, and a script install has the texts of its packages only where the packages bring them.
- The notices are in the installed program and not in the web page. A phone gets the small paragraph and the source link.
- The script reads what packages say about themselves. It cannot notice a package that names a wrong licence, or code and drawings that were copied into a package or into the source of Kairos without a word. The icon shapes above were found by comparing them with nine public icon collections. Something from elsewhere can still be missing.
- The script has not run on Windows yet. The official Rust download for Windows was looked at: it has the same licence documents, in the same place, as the one for Linux.

## Troubleshooting

| What you see | What it means and what to do |
|---|---|
| "The browser did not open. The address is copied" | The app's list of allowed addresses does not contain the page, or Windows has no default browser. Paste the address into a browser |
| The source link shows "404" | The commit is not published yet, or it was removed |
| "its exact source is unknown" | The build comes from a changed or unknown source. Commit the changes and build again |
| `... is under ..., which is not on the list of licences that may go into this program` | A new package needs a decision. See "Accept a new licence" |
| `the services were built from another commit, or from a changed source` | `apps/desktop/build/daemon` is old. Assemble it again |
| `the web page in the services was not built from this commit`, or `from a changed source`, or `from an unchanged source` | `apps/remote-web/dist` was built at another time than the services. Run `pnpm run build`, then assemble the services again. If the message speaks of a changed source, look with `git status` for changed and new files first |
| `the services contain ..., which scripts/third-party-notices.mjs does not know` | Something new is in the services. Find out who wrote it, add its notice, then add its name to `SERVICE_ENTRIES` |
| `Rust's standard library for ... is not installed` | Run the `rustup target add` command from the message |
| `page-version: VITE_KAIROS_APP_VERSION is not a version`, or `names another commit` | The variable is set in your terminal, maybe from an earlier build. Remove it |
