# License texts some packages leave out

`apps/desktop/scripts/third-party-licenses.mjs` copies each dependency's license text from the installed package. The packages named in its `SUPPLEMENTS` publish none, so their upstream text is kept here (KAI-252, fetched 2026-12-30).

| File | Source |
|---|---|
| `objc2-MIT.txt` | https://github.com/madsmtm/objc2/blob/main/LICENSE-MIT.txt |
| `mac-notification-sys-MIT.txt` | https://github.com/h4llow3En/mac-notification-sys/blob/master/LICENSE-MIT |
| `tauri-plugins-MIT.txt` | https://github.com/tauri-apps/plugins-workspace/blob/v2/LICENSE_MIT; the npm halves of the plugins carry only an `.spdx` file |
| `MPL-2.0.txt` | The standard text, from the `cssparser` 0.37.0 crate; used for `selectors` |
| `rust-MIT.txt` | https://github.com/rust-lang/rust/blob/HEAD/LICENSE-MIT, for the standard library compiled into both programs |
| `dlopen2-MIT.txt` | https://github.com/OpenByteDev/dlopen2/blob/master/LICENSE, for `dlopen2` and `dlopen2_derive` (Linux) |
| `libappindicator-MIT.txt` | https://github.com/tauri-apps/libappindicator-rs/blob/main/LICENSE-MIT, for `libappindicator-sys` (Linux; crate metadata omits repository URL) |

When a new dependency has no text, the packaging build stops and names it. Check its repository, add the text here and an entry to `SUPPLEMENTS`.
