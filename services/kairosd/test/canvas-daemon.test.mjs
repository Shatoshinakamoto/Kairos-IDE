// M19 canvas through a real kairosd (KAI-116, docs/modules/m19-canvas.md section 9): session
// files under tasks/<KEY>/canvas (M19-C2), at-least-once delivery (M19-C3), upload integrity and
// the Save and Finish exports (M19-C4), viewports (M19-C6), long polls, and strict schemas.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";
import { removeFolder } from "../../../conformance/lib/system.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function setup(t) {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true, timeoutMs: 30_000 });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const project = await c.request("project.create", { command_id: uuidv7(), name: "Canvas wire" });
  assert.equal(project.ok, true, JSON.stringify(project));
  const task = await c.request("task.create", { command_id: uuidv7(), project_id: project.body.project_id, title: "Prototype", key: "CAN-1" });
  assert.equal(task.ok, true, JSON.stringify(task));
  // Outside the support folder, whose files the library refuses.
  const mock = mkdtempSync(join(tmpdir(), "kairos-mock-"));
  t.after(() => removeFolder(mock));
  const file = join(mock, "login.html");
  writeFileSync(file, "<!doctype html><html><head><title>Login</title></head><body><h1>Hi</h1></body></html>\n");
  const call = async (type, body, ms) => {
    const answer = await c.request(type, body, ms === undefined ? {} : { timeoutMs: ms });
    assert.equal(answer.ok, true, `${type}: ${JSON.stringify(answer.error ?? answer)}`);
    return answer.body;
  };
  return { support, token, c, call, file: realpathSync(file), mock: realpathSync(mock), taskId: task.body.task_id ?? task.body.task?.task_id };
}

async function upload(call, key, json) {
  const bytes = Buffer.from(JSON.stringify(json), "utf8");
  const id = randomUUID();
  const page = 147_456;
  const count = Math.max(1, Math.ceil(bytes.length / page));
  for (let i = 0; i < count; i += 1) {
    await call("canvas.upload", { task: "CAN-1", key, upload_id: id, index: i, count, data_base64: bytes.subarray(i * page, (i + 1) * page).toString("base64") });
  }
  return { upload_id: id, sha256: sha(bytes), bytes: bytes.length, count, raw: bytes };
}

test("M19-C2/C3/C6: open writes tasks/<KEY>/canvas/<key>.json; await returns items until ack consumes them", { timeout: 90_000 }, async (t) => {
  const { support, call, c, file, mock } = await setup(t);
  const opened = await call("canvas.open", { command_id: uuidv7(), task: "can-1", path: file, viewport: "390x844", title: "Login" });
  assert.equal(opened.status, "open");
  const key = opened.session.key;
  assert.equal(key, sha(Buffer.from(file, "utf8")).slice(0, 12));
  assert.equal(opened.session.viewport, "390x844");
  assert.equal(opened.session.task_key, "CAN-1");
  const sessionFile = join(support, "tasks", "CAN-1", "canvas", `${key}.json`);
  assert.ok(existsSync(sessionFile), "the session file sits under the task's canvas folder");
  assert.equal(JSON.parse(readFileSync(sessionFile, "utf8")).file, file);

  for (const [viewport, ok] of [["mobile", true], ["desktop", true], ["custom", true], ["99x500", false], ["20001x500", false], ["tablet", false]]) {
    const answer = await c.request("canvas.open", { command_id: uuidv7(), task: "CAN-1", path: file, viewport }).catch((e) => ({ ok: false, error: { code: e.code ?? "E_SCHEMA" } }));
    assert.equal(answer.ok, ok, `${viewport}: ${JSON.stringify(answer.error ?? "")}`);
  }
  const txt = join(mock, "notes.txt");
  writeFileSync(txt, "x");
  const notHtml = await c.request("canvas.open", { command_id: uuidv7(), task: "CAN-1", path: txt });
  assert.equal(notHtml.error.code, "E_INVALID_ARGUMENT");
  assert.equal(notHtml.error.details.reason, "not_html");

  const idle = await call("canvas.await", { task: "CAN-1", key, wait_ms: 0 });
  assert.equal(idle.status, "waiting");
  const sent = await call("canvas.feedback", { command_id: uuidv7(), task: "CAN-1", key, items: [{ kind: "chat", text: "  Make the header blue  ", anchor: { selector: "h1", tag: "h1", snippet: "Hi" } }, { kind: "chat", text: "   " }] });
  assert.deepEqual(sent.items.map((i) => [i.id, i.text]), [["fb-1", "Make the header blue"]], "blank chat is dropped, text trimmed");
  const first = await call("canvas.await", { task: "CAN-1", key, wait_ms: 0 });
  assert.equal(first.status, "feedback");
  assert.equal(first.through, 1);
  const again = await call("canvas.await", { key, wait_ms: 0 });
  assert.deepEqual(again.items, first.items, "an un-acked await returns the same items (at least once)");
  const ackId = uuidv7();
  const acked = await call("canvas.ack", { command_id: ackId, task: "CAN-1", key, through: 1 });
  assert.equal(acked.removed, 1);
  assert.equal(acked.session.presence, "thinking");
  const replay = await call("canvas.ack", { command_id: ackId, task: "CAN-1", key, through: 1 });
  assert.equal(replay.removed, 1);
  assert.equal(replay.receipt.replayed, true);
  assert.equal((await call("canvas.await", { task: "CAN-1", key, wait_ms: 0 })).status, "waiting");
  await call("canvas.reply", { command_id: uuidv7(), task: "CAN-1", key, text: "Made it blue." });
  const typing = await call("canvas.typing", { task: "CAN-1", key, state: "typing" });
  assert.equal(typing.presence, "typing");
  assert.equal((await call("canvas.typing", { task: "CAN-1", key, state: "idle" })).presence, "listening", "the last await returned under 30 s ago");
  const got = await call("canvas.get", { task: "CAN-1", key });
  assert.deepEqual(got.session.chat.map((e) => [e.role, e.text]), [["user", "[Hi] Make the header blue"], ["agent", "Made it blue."]]);
  const list = await call("canvas.list", {});
  assert.deepEqual(list.sessions.map((s) => s.key), [key]);
  assert.deepEqual(c.violations, []);
});

test("M19-C2: concurrent feedback from many requests loses no item", { timeout: 90_000 }, async (t) => {
  const { call, file } = await setup(t);
  const { session } = await call("canvas.open", { command_id: uuidv7(), task: "CAN-1", path: file });
  await Promise.all(Array.from({ length: 25 }, (_, i) => call("canvas.feedback", { command_id: uuidv7(), task: "CAN-1", key: session.key, items: [{ kind: "chat", text: `note ${i}` }] })));
  const pending = await call("canvas.await", { task: "CAN-1", key: session.key, wait_ms: 0 });
  assert.equal(pending.items.length, 25);
  assert.deepEqual(new Set(pending.items.map((i) => i.id)).size, 25);
  assert.equal(pending.through, 25);
});

test("a parked await answers when feedback arrives, and shows listening while parked", { timeout: 90_000 }, async (t) => {
  const { call, file } = await setup(t);
  const { session } = await call("canvas.open", { command_id: uuidv7(), task: "CAN-1", path: file });
  const parked = call("canvas.await", { task: "CAN-1", key: session.key, wait_ms: 15_000 }, 30_000);
  let presence = "";
  for (let i = 0; i < 50 && presence !== "listening"; i += 1) {
    presence = (await call("canvas.get", { task: "CAN-1", key: session.key })).session.presence;
    if (presence !== "listening") await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(presence, "listening");
  const started = Date.now();
  await call("canvas.feedback", { command_id: uuidv7(), task: "CAN-1", key: session.key, items: [{ kind: "chat", text: "hello" }] });
  const answer = await parked;
  assert.equal(answer.status, "feedback");
  assert.ok(Date.now() - started < 5_000, "the await woke on the write, not at its deadline");
  // A watch with a stale revision answers at once; with the current one it waits.
  const now = await call("canvas.watch", { task: "CAN-1", key: session.key, revision: 0, wait_ms: 10_000 }, 30_000);
  assert.equal(now.changed, true);
  const quiet = await call("canvas.watch", { task: "CAN-1", key: session.key, revision: now.session.revision, artifact_sha256: now.artifact.sha256, wait_ms: 300 }, 30_000);
  assert.equal(quiet.changed, false);
  writeFileSync(session.file, "<!doctype html><h1>Changed by the agent</h1>\n");
  const edited = await call("canvas.watch", { task: "CAN-1", key: session.key, revision: now.session.revision, artifact_sha256: now.artifact.sha256, wait_ms: 10_000 }, 30_000);
  assert.equal(edited.changed, true, "the agent's rewrite of the mockup wakes the viewer");
  assert.notEqual(edited.artifact.sha256, now.artifact.sha256);
  const page = await call("canvas.read", { task: "CAN-1", key: session.key });
  assert.equal(Buffer.from(page.data_base64, "base64").toString("utf8"), "<!doctype html><h1>Changed by the agent</h1>\n");
  assert.equal(page.sha256, edited.artifact.sha256);
});

test("M19-C4: Save and Finish verifies the upload, writes the exports, records the library, and ends the session", { timeout: 90_000 }, async (t) => {
  const { call, c, file, mock } = await setup(t);
  const { session } = await call("canvas.open", { command_id: uuidv7(), task: "CAN-1", path: file, viewport: "mobile" });
  const key = session.key;
  const html = `<!doctype html><h1>Hello</h1>${"x".repeat(400_000)}`; // three chunks
  const edits = [{ kind: "text", selector: "h1", tag: "h1", snippet: "Hi", before: "Hi", after: "Hello", _private: 1 }, { kind: "bogus", selector: "p" }];

  const partial = await upload(call, key, { html, edits });
  assert.equal(partial.count, 3);
  const wrong = await c.request("canvas.feedback", { command_id: uuidv7(), task: "CAN-1", key, items: [{ kind: "finish" }], upload: { upload_id: partial.upload_id, sha256: "0".repeat(64), bytes: partial.bytes } });
  assert.equal(wrong.error.code, "E_INVALID_ARGUMENT");
  assert.equal(wrong.error.details.reason, "upload_incomplete");
  const missing = randomUUID();
  await call("canvas.upload", { task: "CAN-1", key, upload_id: missing, index: 0, count: 2, data_base64: Buffer.from("{}").toString("base64") });
  const gap = await c.request("canvas.feedback", { command_id: uuidv7(), task: "CAN-1", key, items: [{ kind: "finish" }], upload: { upload_id: missing, sha256: sha(Buffer.from("{}")), bytes: 2 } });
  assert.equal(gap.error.details.reason, "upload_incomplete");

  const good = await upload(call, key, { html, edits });
  const finish = await call("canvas.feedback", { command_id: uuidv7(), task: "CAN-1", key, items: [{ kind: "finish", text: "Ship it", viewport: { preset: "mobile", width: 393, height: 852 } }], upload: { upload_id: good.upload_id, sha256: good.sha256, bytes: good.bytes } });
  const item = finish.items[0];
  assert.equal(item.kind, "finish");
  assert.equal(item.exportPath, join(mock, "login.edited.html"));
  assert.equal(item.editsPath, join(mock, "login.edits.json"));
  assert.equal(readFileSync(item.exportPath, "utf8"), html);
  const record = JSON.parse(readFileSync(item.editsPath, "utf8"));
  assert.deepEqual(record.edits, [{ kind: "text", selector: "h1", tag: "h1", snippet: "Hi", before: "Hi", after: "Hello" }], "unknown kinds and _private keys are dropped");
  assert.equal(item.editCount, 1);
  assert.deepEqual(item.pendingEdits, ['text of h1 <h1> "Hi": "Hi" → "Hello"']);
  // M19 section 8: the finish commits the .edited.html export through KAI-115's library.commit.
  assert.equal(item.library.status, "committed", JSON.stringify(item.library));
  const artifact = await call("library.get", { artifact_id: item.library.artifact_id });
  assert.equal(artifact.artifact.kind, "prototype");
  assert.equal(artifact.artifact.relative_path, "prototypes/login.html", "named after the mockup, as M19 section 8 says");
  assert.equal(artifact.verification, "ok");
  assert.equal(artifact.artifact.size, Buffer.byteLength(html), "the library holds the saved page");
  assert.ok(String(artifact.artifact.hash).endsWith(sha(Buffer.from(html, "utf8"))), `hash ${artifact.artifact.hash}`);
  assert.equal(finish.session.status, "ended");
  assert.equal(finish.session.ended_by, "user");

  const got = await call("canvas.await", { task: "CAN-1", key, wait_ms: 0 });
  assert.equal(got.status, "feedback");
  assert.equal(got.session_ended, true);
  assert.equal(got.items[0].exportPath, item.exportPath);
  await call("canvas.ack", { command_id: uuidv7(), task: "CAN-1", key, through: got.through });
  assert.equal((await call("canvas.await", { task: "CAN-1", key, wait_ms: 0 })).status, "ended");
  const late = await c.request("canvas.feedback", { command_id: uuidv7(), task: "CAN-1", key, items: [{ kind: "chat", text: "one more" }] });
  assert.equal(late.error.code, "E_REFUSED");
  // A session the user ended stays closed unless the agent passes reopen.
  assert.equal((await call("canvas.open", { command_id: uuidv7(), task: "CAN-1", path: file })).status, "user-ended");
  const reopened = await call("canvas.open", { command_id: uuidv7(), task: "CAN-1", path: file, reopen: true });
  assert.equal(reopened.status, "open");
  assert.equal(reopened.session.library, null);
  assert.deepEqual(c.violations, []);
});
