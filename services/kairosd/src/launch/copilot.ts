// Native Copilot binding. Uses the real provider home; never copies credentials or user hooks.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { isAbsolute, join, posix, resolve, win32 } from "node:path";
import { homedir } from "node:os";
import { copilotAdapter, within } from "@kairos/providers";
import { probeRun } from "./codex.js";
import type { ProviderBinding } from "./pipeline.js";
import { providerBinary } from "./resolve-binary.js";

/**
 * KAI-148: whether Copilot's saved folder trust covers `cwd`. Copilot keeps it in `<home>/config.json`
 * (`trustedFolders`; the file is JSON with `//` comment lines and Copilot manages it). A folder inside a
 * trusted one is trusted (1.0.121, checked live). Read only; null when the file cannot be read.
 */
export function copilotFolderTrusted(providerHome: string, cwd: string): boolean | null {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return null;
  let config: unknown;
  try {
    // Nonblocking and regular-file only: a FIFO here must never stall the daemon (as the journal reader).
    const fd = openSync(join(providerHome, "config.json"), constants.O_RDONLY | constants.O_NONBLOCK);
    let text: string;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 1_048_576) return null;
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
    config = JSON.parse(text.split("\n").filter((line) => !line.trimStart().startsWith("//")).join("\n"));
  } catch {
    return null;
  }
  if (typeof config !== "object" || config === null || Array.isArray(config)) return null;
  const folders = (config as Record<string, unknown>)["trustedFolders"];
  if (folders === undefined) return false;
  if (!Array.isArray(folders)) return null;
  // `within` knows both slashes and the missing case of Windows, where a comparison with "/" covered nothing below the folder.
  return folders.some((f) => typeof f === "string" && isAbsolute(f) && within(cwd, f));
}

/**
 * The PATH a provider CLI runs with. kairosd's own is /usr/bin:/bin:/usr/sbin:/sbin (launchd), where Copilot
 * finds no `gh` and answers "Not authenticated"; the binary's folder and the install folders come first.
 *
 * SECURITY: on Windows the fixed folders are left out. There `/usr/local/bin` means a folder on the
 * current drive, which another account may be able to create and fill with programs (CWE-426, CWE-427;
 * KWB-28). `platform` is a parameter so that both rules are tested on every system.
 */
export function providerPath(binary: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  const windows = platform === "win32";
  const { delimiter, dirname, isAbsolute, join } = windows ? win32 : posix;
  const [first, last] = windows ? [[], []] : [["/opt/homebrew/bin", "/usr/local/bin"], ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]];
  return [...new Set([dirname(binary), ...first, ...(env["HOME"] ? [join(env["HOME"], ".local", "bin")] : []), ...last, ...(env["PATH"] ?? "").split(delimiter).filter(p => isAbsolute(p))])].join(delimiter);
}

export interface CopilotBindingOptions {
  env: Record<string, string | undefined>;
  resolveBinary?: (given: unknown) => string;
}
export function copilotBinding(options: CopilotBindingOptions): ProviderBinding {
  return { adapter: copilotAdapter, async prepare(input) {
    const binary = (options.resolveBinary ?? (given => providerBinary("copilot", given, options.env)))(input.options["binary"]);
    const configuredHome = options.env["COPILOT_HOME"];
    if (configuredHome !== undefined && !isAbsolute(configuredHome)) throw new Error("COPILOT_HOME must be an absolute path");
    const providerHome = resolve(configuredHome ?? join(options.env["HOME"] ?? homedir(), ".copilot"));
    const env: Record<string, string> = {};
    for (const k of ["HOME", "PATH", "COPILOT_HOME"]) if (options.env[k] !== undefined) env[k] = options.env[k]!;
    const path = providerPath(binary, options.env);
    env["PATH"] = path;
    env["COPILOT_HOME"] = providerHome;
    const probe = await copilotAdapter.probe({ os: "macos", binary, run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env }) });
    return { entry: probe.entry, version: probe.version, provider_home: providerHome,
      request: { binary, runtime_version: probe.version, folder_trusted: copilotFolderTrusted(providerHome, input.cwd) },
      // Resume must stay in this agent's managed checkout, even if the saved native cwd differs.
      env: { COPILOT_HOME: { literal: providerHome }, PATH: { literal: path }, COPILOT_DISABLE_RESUME_AUTO_CD: { literal: "1" } },
    };
  } };
}
