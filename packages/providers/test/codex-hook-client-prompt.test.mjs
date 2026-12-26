// KAI-088 decision D1: the packaged Codex hook client forwards the user's typed UserPromptSubmit
// input as `user_prompt`, and nothing else from the payload's text. The cap is UTF-8 bytes of the
// serialized string (60 KiB), cut on a code-point boundary, so the agent.report body stays under
// M8's 64 KiB cap for any script (CJK, emoji, control characters that JSON escapes to six bytes).
// The real client runs as a child process against a fake KSP socket.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_HOOK_CLIENT_SOURCE } from "@kairos/providers";
import { socketAddress } from "../../../conformance/lib/system.mjs";

const BODY_CAP = 64 * 1024;
const PROMPT_CAP = 60 * 1024;
const TOKEN = "a".repeat(64);
const SESSION = "0193a0c1-0000-7000-8000-0000000000aa";
const THREAD = "0193a0c1-1111-7aaa-8bbb-0123456789ab";

function frame(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head[4] = 0x01;
  return Buffer.concat([head, body]);
}

/** Runs the client once with `payload` on stdin; resolves the agent.report frame's raw body bytes, or null. */
async function report(t, payload) {
  const dir = mkdtempSync(join(tmpdir(), "k88-hc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const socketPath = socketAddress(join(dir, "ksp.sock"));
  let reportBody = null;
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < 8 + length) return;
        const body = buffer.subarray(8, 8 + length);
        buffer = buffer.subarray(8 + length);
        const message = JSON.parse(body.toString("utf8"));
        if (message.type === "hello") socket.write(frame({ v: 1, kind: "res", id: message.id, ok: true, body: {} }));
        if (message.type === "agent.report") {
          reportBody = Buffer.from(body);
          socket.write(frame({ v: 1, kind: "res", id: message.id, ok: true, body: { kind: "observation" } }));
        }
      }
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    const child = spawn(process.execPath, [CODEX_HOOK_CLIENT_SOURCE, "--socket", socketPath, "--token", TOKEN, "--session", SESSION, "--epoch", "1"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.stdin.end(JSON.stringify(payload));
    const code = await new Promise((resolve) => child.on("exit", resolve));
    assert.equal(code, 0, "the client always exits 0");
    assert.equal(out, "", "the client writes nothing to stdout or stderr (M4)");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return reportBody;
}

const submit = (prompt, extra = {}) => ({
  session_id: THREAD,
  cwd: "/tmp/kairos-worktree",
  model: "gpt-5-codex",
  transcript_path: null,
  hook_event_name: "UserPromptSubmit",
  turn_id: "t1",
  permission_mode: "default",
  prompt,
  ...extra,
});

function checked(body, original) {
  assert.ok(body !== null, "the client sent agent.report");
  assert.ok(body.length <= BODY_CAP, `body is ${body.length} bytes, at most ${BODY_CAP}`);
  const text = body.toString("utf8");
  assert.equal(Buffer.byteLength(text, "utf8"), body.length, "the body decodes as UTF-8 with no replacement");
  const observation = JSON.parse(text).body.observation;
  const prompt = observation.user_prompt;
  assert.equal(typeof prompt, "string");
  assert.ok(prompt.isWellFormed(), "no lone surrogate: the cut is on a code-point boundary");
  assert.ok(original.startsWith(prompt), "the forwarded prompt is a prefix of the typed input");
  assert.ok(Buffer.byteLength(JSON.stringify(prompt), "utf8") <= PROMPT_CAP);
  return observation;
}

test("a short typed prompt is forwarded exactly, with no truncation flag; nothing else from the payload leaves", async (t) => {
  const observation = checked(await report(t, submit("This task ships behind the beta flag.", {
    additionalContext: "INJECTED CONTEXT must never leave",
    last_assistant_message: "ASSISTANT TEXT must never leave",
    tool_input: { command: "TOOL INPUT must never leave" },
  })), "This task ships behind the beta flag.");
  assert.equal(observation.user_prompt, "This task ships behind the beta flag.");
  assert.equal(Object.hasOwn(observation, "user_prompt_truncated"), false);
  assert.deepEqual(Object.keys(observation).sort(), ["hook_event_name", "kairos_observed_at", "session_id", "turn_id", "user_prompt"]);
});

test("other events never carry a prompt, even when the payload has one", async (t) => {
  const body = await report(t, { ...submit("SECRET PROMPT TEXT"), hook_event_name: "PreToolUse", tool_name: "Bash" });
  const observation = JSON.parse(body.toString("utf8")).body.observation;
  assert.equal(Object.hasOwn(observation, "user_prompt"), false);
  assert.ok(!body.toString("utf8").includes("SECRET PROMPT"));
});

const cases = [
  // [name, prompt, truncated?]. CJK is 3 bytes, emoji 4 bytes (2 UTF-16 units), U+0001 serializes to 6.
  ["CJK at the cap", "漢".repeat(Math.floor((PROMPT_CAP - 2) / 3)), false],
  ["CJK over the cap", "漢".repeat(21_000), true],
  ["emoji at the cap", "😀".repeat(Math.floor((PROMPT_CAP - 2) / 4)), false],
  ["emoji over the cap, odd UTF-16 cut point", "a" + "😀".repeat(15_500), true],
  ["control characters JSON escapes to six bytes", "\u0001".repeat(10_500), true],
];
for (const [name, prompt, truncated] of cases) {
  test(`UTF-8 byte cap: ${name}`, async (t) => {
    assert.ok(Buffer.byteLength(JSON.stringify(submit(prompt))) <= 64 * 1024, "the Codex payload itself fits the client's stdin cap");
    const observation = checked(await report(t, submit(prompt)), prompt);
    assert.equal(observation.user_prompt_truncated === true, truncated);
    if (!truncated) assert.equal(observation.user_prompt, prompt);
    else assert.ok(Buffer.byteLength(JSON.stringify(observation.user_prompt), "utf8") > PROMPT_CAP - 8, "truncation keeps as much as fits");
  });
}

test("a lone surrogate in the typed prompt is repaired to U+FFFD, so the stored text decodes cleanly", async (t) => {
  const typed = "Ship it \ud800 today.";
  const body = await report(t, submit(typed));
  const observation = JSON.parse(body.toString("utf8")).body.observation;
  assert.equal(observation.user_prompt, "Ship it \ufffd today.");
  assert.ok(observation.user_prompt.isWellFormed());
});
