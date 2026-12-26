// KAI-156 lane A: launch windows and command schedules, the pure rules (window.ts, fire-time.ts
// windowEndAt/addLocalDays, rules.ts launchBody for a command). Zone and clock are passed in.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  addLocalDays,
  commandArgv,
  commandLine,
  commandProblem,
  commandText,
  lateDecision,
  lateText,
  launchBody,
  localStamp,
  outputTail,
  windowEndAt,
} from "../dist/schedule/index.js";
import { IS_WINDOWS } from "../../../conformance/lib/system.mjs";

const NY = "America/New_York";
const iso = (ms) => new Date(ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// Mon 2026-12-07 02:30 EST is 07:30Z.
const FIRE = Date.parse("2026-12-07T07:30:00Z");

test("window end: HH:mm is the first such time at or after the fire time; other formats are absolute", () => {
  assert.equal(iso(windowEndAt("03:00", FIRE, NY)), "2026-12-07T08:00:00.000Z", "half an hour after 02:30");
  assert.equal(iso(windowEndAt("02:30", FIRE, NY)), "2026-12-07T07:30:00.000Z", "at the fire time itself (the caller refuses a 0 window)");
  assert.equal(iso(windowEndAt("01:00", FIRE, NY)), "2026-12-08T06:00:00.000Z", "a time before the fire is the next day");
  const late = Date.parse("2026-12-08T04:30:00Z"); // 23:30 EST on the 7th
  assert.equal(iso(windowEndAt("00:30", late, NY)), "2026-12-08T05:30:00.000Z", "crosses midnight");
  assert.equal(iso(windowEndAt("2026-12-07 04:00", FIRE, NY)), "2026-12-07T09:00:00.000Z");
  assert.equal(iso(windowEndAt("2026-12-07T09:00:00Z", FIRE, NY)), "2026-12-07T09:00:00.000Z");
  assert.equal(windowEndAt("soon", FIRE, NY), null);
  assert.equal(windowEndAt("25:00", FIRE, NY), null);
});

test("addLocalDays keeps the local time across DST, unlike adding 24 hours", () => {
  // Sat 2026-10-31 02:30 EDT (06:30Z); Sun Nov 1 02:30 is EST (07:30Z), 25 hours later.
  const before = Date.parse("2026-10-31T06:30:00Z");
  assert.equal(iso(addLocalDays(before, 1, NY)), "2026-11-01T07:30:00.000Z");
  assert.equal(iso(addLocalDays(FIRE, 2, NY)), "2026-12-09T07:30:00.000Z");
  assert.equal(localStamp(FIRE, NY), "2026-12-07 02:30 EST");
});

test("lateDecision: no window fires; within the window fires; past it skips or moves", () => {
  const one = { fire_at: FIRE, window_ms: 30 * MIN, on_late: "skip", repeat_every_ms: null };
  assert.deepEqual(lateDecision({ ...one, window_ms: null, on_late: null }, FIRE + 5 * DAY, NY), { kind: "on_time" }, "no window: today's catch-up rule");
  assert.deepEqual(lateDecision(one, FIRE + 30 * MIN, NY), { kind: "on_time" }, "the window's last instant still fires");
  assert.deepEqual(lateDecision(one, FIRE + 31 * MIN, NY), { kind: "skip", window_end: FIRE + 30 * MIN });
  const next = { ...one, on_late: "next_day" };
  assert.deepEqual(lateDecision(next, FIRE + 3 * HOUR, NY), { kind: "move", window_end: FIRE + 30 * MIN, fire_at: FIRE + DAY, due: false });
  // Two days late, inside the second day's window: moved there and due now.
  assert.deepEqual(lateDecision(next, FIRE + 2 * DAY + 10 * MIN, NY), { kind: "move", window_end: FIRE + 30 * MIN, fire_at: FIRE + 2 * DAY, due: true });
  // Two days late, after the second day's window: the third day.
  assert.equal(lateDecision(next, FIRE + 2 * DAY + 40 * MIN, NY).fire_at, FIRE + 3 * DAY);
  // A repeat always skips a late occurrence, even with next_day.
  assert.equal(lateDecision({ ...next, repeat_every_ms: DAY }, FIRE + 3 * HOUR, NY).kind, "skip");
});

test("late texts name kairosd's fire time and the window's end in local time", () => {
  assert.equal(lateText.skipped(FIRE + 42 * MIN, FIRE + 30 * MIN, NY, null), "Late: kairosd fired at 2026-12-07 03:12 EST, after the window ended at 2026-12-07 03:00 EST. Skipped.");
  assert.equal(lateText.skipped(FIRE + 42 * MIN, FIRE + 30 * MIN, NY, FIRE + DAY), "Late: kairosd fired at 2026-12-07 03:12 EST, after the window ended at 2026-12-07 03:00 EST. Skipped; the next fire is 2026-12-08 02:30 EST.");
  assert.equal(lateText.moved(FIRE + 42 * MIN, FIRE + 30 * MIN, FIRE + DAY, NY), "Late: kairosd fired at 2026-12-07 03:12 EST, after the window ended at 2026-12-07 03:00 EST. Moved to 2026-12-08 02:30 EST.");
});

test("command options: argv and an absolute cwd only; shown as a shell line; wrapped in script(1) with cd", () => {
  assert.equal(commandProblem({ argv: ["/usr/bin/env", "node", "gate.mjs"], cwd: "/Users/me/Documents/bot" }), null);
  assert.match(commandProblem({ argv: [] }), /non-empty array/);
  assert.match(commandProblem({ argv: ["-x"] }), /start with the command/);
  assert.match(commandProblem({ argv: ["a\0b"] }), /without NUL/);
  assert.match(commandProblem({ argv: ["/bin/true"], cwd: "rel" }), /absolute/);
  assert.match(commandProblem({ argv: ["/bin/true"], role: "engineering" }), /only provider_options.argv and provider_options.cwd, not role/);
  assert.match(commandProblem({ argv: ["x".repeat(70_000)] }), /at most 65536/);
  assert.match(commandProblem(null), /object/);
  assert.match(commandProblem({ argv: ["node", "gate.mjs"] }, "win32"), /not available on Windows/);

  assert.equal(commandLine({ argv: ["/bin/echo", "it's", "a b", "--flag=1"] }), `/bin/echo 'it'\\''s' 'a b' --flag=1`);
  assert.equal(commandLine({ argv: ["./gate.sh"], cwd: "/Users/me/My Bot" }), "cd '/Users/me/My Bot' && ./gate.sh");

  assert.deepEqual(commandArgv({ argv: ["/bin/echo", "hi"] }, null), ["/bin/echo", "hi"]);
  assert.deepEqual(commandArgv({ argv: ["/bin/echo", "hi"] }, "/logs/c.log"), ["/usr/bin/script", "-q", "-F", "/logs/c.log", "/bin/echo", "hi"]);
  const wrapped = commandArgv({ argv: ["./gate.sh", "--dry"], cwd: "/d" }, "/logs/c.log");
  assert.deepEqual(wrapped.slice(0, 7), ["/usr/bin/script", "-q", "-F", "/logs/c.log", "/bin/sh", "-c", 'cd -- "$1" || { echo "kairos: cannot enter $1" >&2; exit 126; }; shift; exec "$@"']);
  assert.deepEqual(wrapped.slice(7), ["kairos-schedule", "/d", "./gate.sh", "--dry"]);

  // launchBody turns the stored { argv, cwd } into the generic adapter's argv; no start_args.
  const body = launchBody({ command_id: "c", task_id: "t", provider: "generic", provider_options: { argv: ["/bin/true"], cwd: "/d" }, prompt: "cd /d && /bin/true", title: "Gate", log_path: "/l/c.log" });
  assert.deepEqual(body.provider_options, { argv: ["/usr/bin/script", "-q", "-F", "/l/c.log", "/bin/sh", "-c", wrapped[6], "kairos-schedule", "/d", "/bin/true"] });
  assert.equal(body.provider, "generic");
  assert.equal(body.agent_id, null);
  assert.equal(body.title, "Gate");
});

test("on Linux the command is one line for /bin/sh, with every word kept, and script(1) returns its exit status (KAI-240)", () => {
  const argv = commandArgv({ argv: ["/bin/echo", "it's", "a  b", "$HOME", "x\ny"], cwd: "/my dir" }, "/logs/c.log", "linux");
  assert.deepEqual(argv.slice(0, 7), ["/usr/bin/env", "SHELL=/bin/sh", "/usr/bin/script", "-q", "-e", "-f", "-c"]);
  assert.equal(argv.length, 9);
  assert.equal(argv[8], "/logs/c.log");
  // Windows has no /bin/sh, and no command schedules (COMMAND_SCHEDULE_NO_WINDOWS): the line itself is checked instead of run.
  if (IS_WINDOWS) assert.ok(argv[7].endsWith(` '/my dir' /bin/echo 'it'\\''s' 'a  b' '$HOME' 'x\ny'`), argv[7]);
  else {
    const run = spawnSync("/bin/sh", ["-c", argv[7].replace("'/my dir'", "/")], { encoding: "utf8" });
    assert.equal(run.stdout, "it's a  b $HOME x\ny\n");
  }
  const body = launchBody({ command_id: "c", task_id: "t", provider: "generic", provider_options: { argv: ["/bin/true"] }, prompt: "/bin/true", title: "Gate", log_path: "/l/c.log", platform: "linux" });
  assert.deepEqual(body.provider_options.argv.slice(2), ["/usr/bin/script", "-q", "-e", "-f", "-c", "/bin/true", "/l/c.log"]);
});

test("output tail: the lines Linux's script(1) adds are dropped, and a command's own lines are not", () => {
  // As util-linux 2.39 and 2.41 write it.
  const head = 'Script started on 2026-12-17 03:53:25+00:00 [COMMAND="echo hi; exit 5" <not executed on terminal>]\n';
  const foot = '\nScript done on 2026-12-17 03:53:25+00:00 [COMMAND_EXIT_CODE="5"]\n';
  assert.equal(outputTail(`${head}hi\r\n${foot}`), "hi");
  assert.equal(outputTail(`${head}${foot}`), "", "no output");
  assert.equal(outputTail(`${head}still going\r\n`), "still going", "not ended yet");
  assert.equal(outputTail(`Skript gestartet am 17. Dez [COMMAND="x" TERM="xterm" TTY="/dev/pts/1" COLUMNS="80" LINES="24"]\na\r\n${foot}`), "a", "another language");
  assert.equal(outputTail("Script started on time\r\nScript done on budget\r\n"), "Script started on time\nScript done on budget");
});

test("output tail: script(1)'s log becomes plain text, cut from the front", () => {
  // Bytes as macOS script -q writes them: ^D^H^H at EOF, CRLF line ends, colors, a progress redraw.
  const raw = "\x04\b\bstarting\r\n\x1b[32mok\x1b[0m 3 checks\r\nprogress 10%\rprogress 100%\r\n\x1b]0;title\x07done\r\n\x04";
  assert.equal(outputTail(raw), "starting\nok 3 checks\nprogress 100%\ndone");
  const long = outputTail("x".repeat(5_000), 100);
  assert.equal([...long].length, 100);
  assert.ok(long.startsWith("…"));
});

test("exit details: code, signal, or session end, with the output's last lines on one line", () => {
  assert.equal(commandText.exited({ exit_code: 0, signal: null, reason: "exited", duration_ms: 65_000, tail: "a\n\nb" }), "The command exited 0 after 1m 5s. Output: a ⏎ b");
  assert.equal(commandText.exited({ exit_code: 3, signal: null, reason: "exited", duration_ms: 4_000, tail: "" }), "The command failed with exit code 3 after 4s.");
  assert.equal(commandText.exited({ exit_code: null, signal: "SIGTERM", reason: "terminated", duration_ms: 2 * HOUR, tail: "" }), "The command was killed by SIGTERM after 2h 0m.");
  assert.equal(commandText.exited({ exit_code: null, signal: null, reason: "host_drain", duration_ms: 0, tail: "" }), "The command's session ended (host_drain) after 0s.");
  const long = commandText.exited({ exit_code: 1, signal: null, reason: "exited", duration_ms: 1_000, tail: "y".repeat(2_000) });
  assert.ok([...long].length <= 500);
  assert.ok(long.endsWith("y"), "the newest output is kept");
});
