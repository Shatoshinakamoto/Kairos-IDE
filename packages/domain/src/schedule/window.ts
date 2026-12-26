// KAI-156 lane A: launch windows and command schedules (M8 section 3.7). Pure, no I/O: the caller
// passes `now` (ms) and the IANA zone kairosd runs in.
//
// A launch window bounds how late a scheduled launch may still fire. kairosd fires a missed one-shot
// whenever it next runs (a sleeping Mac, a stopped kairosd); with a window, a fire after the window's
// end is either skipped (recorded as a skipped run) or, for a one-shot, moved to the same wall-clock
// time on the next day whose window is still open, and stays pending. The window is stored as a
// length, so a repeating launch's window applies to each occurrence and `retime` keeps it.
//
// A command schedule runs a command instead of an agent: a launch with provider `generic`, started
// in the PTY host like any session on the task (so it has the host's privacy grants and its output
// shows in the app). kairosd wraps it in script(1) so the run can record the output's tail, and
// records the exit code when the session ends.
import { offReason } from "../platform-features.js";
import { addLocalDays, localStamp } from "./fire-time.js";
import { capDetail } from "./rules.js";

export type ScheduleOnLate = "skip" | "next_day";
export const SCHEDULE_ON_LATE: readonly ScheduleOnLate[] = ["skip", "next_day"];
/** A window is 1 minute to 31 days (migration 0021 CHECK). */
export const SCHEDULE_WINDOW_MIN_MS = 60_000;
export const SCHEDULE_WINDOW_MAX_MS = 31 * 86_400_000;

export type LateDecision =
  | { kind: "on_time" }
  | { kind: "skip"; window_end: number }
  /** `fire_at` is the next day's occurrence whose window is still open; `due` when it is already at or before now. */
  | { kind: "move"; window_end: number; fire_at: number; due: boolean };

/**
 * What a due launch does at `now`. Without a window it fires (today's rule). Past the window's end it
 * is skipped, or, with `next_day` on a one-shot, moved by whole calendar days (the same local time,
 * across DST) to the first occurrence whose window has not ended. A repeating launch always skips a
 * late occurrence: its series already brings the next one.
 */
export function lateDecision(s: { fire_at: number; window_ms: number | null; on_late: ScheduleOnLate | null; repeat_every_ms: number | null }, now: number, zone: string): LateDecision {
  if (s.window_ms === null || s.on_late === null) return { kind: "on_time" };
  const end = s.fire_at + s.window_ms;
  if (now <= end) return { kind: "on_time" };
  if (s.on_late === "skip" || s.repeat_every_ms !== null) return { kind: "skip", window_end: end };
  // At most a year of days; a gap longer than that skips.
  for (let days = 1; days <= 366; days += 1) {
    const fire = addLocalDays(s.fire_at, days, zone);
    if (fire + s.window_ms >= now) return { kind: "move", window_end: end, fire_at: fire, due: fire <= now };
  }
  return { kind: "skip", window_end: end };
}

export const lateText = {
  skipped: (firedAt: number, windowEnd: number, zone: string, next: number | null) =>
    capDetail(`Late: kairosd fired at ${localStamp(firedAt, zone)}, after the window ended at ${localStamp(windowEnd, zone)}. Skipped${next === null ? "" : `; the next fire is ${localStamp(next, zone)}`}.`),
  moved: (firedAt: number, windowEnd: number, to: number, zone: string) =>
    capDetail(`Late: kairosd fired at ${localStamp(firedAt, zone)}, after the window ended at ${localStamp(windowEnd, zone)}. Moved to ${localStamp(to, zone)}.`),
} as const;

// ---- command schedules ------------------------------------------------------------------------------

/** The provider a command schedule launches with: the generic PTY adapter (any argv, no agent). */
export const SCHEDULE_COMMAND_PROVIDER = "generic";
/** While a command runs, kairosd checks for its exit at least this often. */
export const SCHEDULE_COMMAND_POLL_MS = 5_000;
/** A run's output tail is cut to this many characters (migration 0021 CHECK). */
export const SCHEDULE_OUTPUT_TAIL_MAX = 2_000;
/** A command's argv, in UTF-8 bytes, at most (the launch pipeline's argv budget, like start_args). */
export const SCHEDULE_COMMAND_MAX_BYTES = 64 * 1024;
/** script(1) records the session's output to the run's log and ends with the command's exit status. */
export const SCRIPT_BINARY = "/usr/bin/script";
const CD_THEN_EXEC = 'cd -- "$1" || { echo "kairos: cannot enter $1" >&2; exit 126; }; shift; exec "$@"';

export type CommandOptions = { argv: string[]; cwd?: string };

/** Command schedules run through script(1) and /bin/sh, which Windows does not have. */
export const COMMAND_SCHEDULE_NO_WINDOWS = offReason("schedule_commands", "windows")!;

/** Why a command schedule's options cannot run, or null. */
export function commandProblem(raw: unknown, platform?: string): string | null {
  if (platform === "win32") return COMMAND_SCHEDULE_NO_WINDOWS;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "provider_options must be an object with argv";
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => k !== "argv" && k !== "cwd");
  if (extra.length > 0) return `a command schedule takes only provider_options.argv and provider_options.cwd, not ${extra.join(", ")}`;
  const argv = o["argv"];
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== "string" || a.includes("\0"))) return "provider_options.argv must be a non-empty array of strings without NUL";
  if (argv[0] === "" || (argv[0] as string).startsWith("-")) return "provider_options.argv must start with the command to run";
  const cwd = o["cwd"];
  if (cwd !== undefined && (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0"))) return "provider_options.cwd must be an absolute path";
  const bytes = [...(argv as string[]), ...(typeof cwd === "string" ? [cwd] : [])].reduce((n, a) => n + new TextEncoder().encode(a).length + 1, 0);
  if (bytes > SCHEDULE_COMMAND_MAX_BYTES) return `the command is ${bytes} bytes in UTF-8; a scheduled command may be at most ${SCHEDULE_COMMAND_MAX_BYTES}`;
  return null;
}

const PLAIN = /^[A-Za-z0-9_/.,:=@%+-]+$/;
/** One word as a POSIX shell would need it typed. */
export const shellWord = (word: string): string => (PLAIN.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/** The command as a person would type it: what a command schedule stores and shows as its prompt. */
export function commandLine(options: CommandOptions): string {
  const line = options.argv.map(shellWord).join(" ");
  return options.cwd === undefined ? line : `cd ${shellWord(options.cwd)} && ${line}`;
}

/**
 * The generic adapter's argv for a command run: `cd` into cwd when given, and script(1) recording
 * the output to `logPath` when given (kairosd always gives one; tests may not).
 *
 * macOS's script takes the command's words. Linux's takes one line, which it gives to $SHELL: /bin/sh
 * here, because the quoting is POSIX and another shell (fish) would read it differently (KAI-240).
 */
export function commandArgv(options: CommandOptions, logPath: string | null, platform = "darwin"): string[] {
  const inner = options.cwd === undefined ? [...options.argv] : ["/bin/sh", "-c", CD_THEN_EXEC, "kairos-schedule", options.cwd, ...options.argv];
  if (logPath === null) return inner;
  if (platform === "linux") return ["/usr/bin/env", "SHELL=/bin/sh", SCRIPT_BINARY, "-q", "-e", "-f", "-c", inner.map(shellWord).join(" "), logPath];
  return [SCRIPT_BINARY, "-q", "-F", logPath, ...inner];
}

// Terminal escapes (CSI, OSC, DCS/PM/APC, and two-byte ESC sequences) are control bytes by definition.
// oxlint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]/g;

// Linux's script(1) adds a first and a last line of its own, even with -q. Their words are translated; the
// bracketed part is not.
const SCRIPT_HEADER = /^[^\n]* \[COMMAND="[^\n]*\]\r?\n/;
const SCRIPT_FOOTER = /(?:^|\r?\n)[^\n]* \[COMMAND_EXIT_CODE="\d+"[^\n]*\]\s*$/;

/** A terminal log's last `max` characters as plain text: escapes and control bytes dropped, carriage-return redraws kept as their last state. */
export function outputTail(raw: string, max: number = SCHEDULE_OUTPUT_TAIL_MAX): string {
  const lines = raw
    .replace(SCRIPT_HEADER, "")
    .replace(SCRIPT_FOOTER, "")
    .replace(ANSI, "")
    .replace(/\r+\n/g, "\n")
    .split("\n")
    .map((line) => (line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line))
    // Backspace erases the character before it; script(1) also writes ^D and ^H at EOF.
    .map((line) => {
      let out = "";
      for (const ch of line) {
        if (ch === "\b") out = [...out].slice(0, -1).join("");
        else if (ch === "\t" || ch >= " " && ch !== "\x7f") out += ch;
      }
      return out.trimEnd();
    });
  const text = lines.join("\n").trim();
  const chars = [...text];
  return chars.length <= max ? text : `…${chars.slice(chars.length - (max - 1)).join("")}`;
}

/** "3m 5s" */
export function durationText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export const commandText = {
  started: (key: string, line: string) => capDetail(`Started the command for ${key}; it is running: ${line}`),
  exited: (input: { exit_code: number | null; signal: string | null; reason: string | null; duration_ms: number; tail: string }) => {
    const how = input.exit_code === 0
      ? "The command exited 0"
      : input.exit_code !== null
        ? `The command failed with exit code ${input.exit_code}`
        : input.signal !== null
          ? `The command was killed by ${input.signal}`
          : `The command's session ended (${input.reason ?? "no exit status"})`;
    const head = `${how} after ${durationText(input.duration_ms)}.`;
    const flat = input.tail.split("\n").filter((l) => l.trim() !== "").join(" ⏎ ");
    if (flat === "") return capDetail(head);
    const room = 500 - head.length - " Output: ".length;
    const chars = [...flat];
    return capDetail(`${head} Output: ${chars.length <= room ? flat : `…${chars.slice(chars.length - (room - 1)).join("")}`}`);
  },
  gone: "The command's session is gone; its exit status is unknown.",
} as const;
