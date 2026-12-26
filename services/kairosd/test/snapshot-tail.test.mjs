// Outline 2.6 (P2, KAI-062): kairosd's snapshot install against a host with a model.
// - Tail expiry: a ring that expires between the snapshot and its tail is retried with a fresh
//   snapshot, at most three times (M2 model contract); the third expiry is E_SNAPSHOT_UNFAITHFUL
//   with reason tail_expired, retryable, and the client's next attach succeeds.
// - Slow tail during install: output past client_window while the snapshot installs ends that view
//   with terminal.resync (bounded memory; the host is never paused), and a re-attach succeeds.
// The host is tail-host.mjs, a scripted pty/v1 fake; no PTY or real model runs.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { client, socketPath, startedHostPid, startReady, tempSupport, trackHost } from "./helpers.mjs";

const TAIL_HOST = fileURLToPath(new URL("./fixtures/tail-host.mjs", import.meta.url));
// Every test starts kairosd, which takes several times longer on Windows. None of them is about the start's time.
const opts = { timeout: process.platform === "win32" ? 180_000 : 60_000 };

async function waitFor(what, predicate, ms = 5_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function tailDaemon(t) {
  const support = tempSupport(t);
  const logFile = join(dirname(support), "tail-host.log");
  const previous = process.env.GATE_HOST_LOG;
  process.env.GATE_HOST_LOG = logFile; // Inherited by kairosd and so by the host it spawns.
  t.after(() => {
    if (previous === undefined) delete process.env.GATE_HOST_LOG;
    else process.env.GATE_HOST_LOG = previous;
  });
  const host = {};
  trackHost(t, host);
  const proc = await startReady(t, support, [], { hostBin: TAIL_HOST });
  host.pid = startedHostPid(support, proc.trace().find((l) => l.event === "host.start"));
  const c = await client.connect(socketPath(support));
  t.after(() => c.close());
  const hello = await c.request("hello", client.helloBody(proc.token, { capabilities: ["terminal.stream", "event.push"] }));
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  const log = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { proc, c, log, support };
}

async function launch(c, id, marker) {
  const created = await c.request("session.create", { command_id: id, argv: ["/bin/cat", marker], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: "KAI-062", agent_id: id, resume_argv: null });
  assert.equal(created.ok, true, JSON.stringify(created.error));
  return { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };
}

test("tail expiry: two expired tails are retried with fresh snapshots and the third attempt attaches", opts, async (t) => {
  const { c, log } = await tailDaemon(t);
  const key = await launch(c, "tail-expire-2", "TAIL:expire-2");
  const attached = await c.request("session.attach", { ...key, after_seq: null, view_id: "v" });
  assert.equal(attached.ok, true, JSON.stringify(attached.error));
  assert.equal(attached.body.mode, "snapshot");
  const mine = log().filter((e) => e.key === `${key.session_id}/${key.runtime_epoch}`);
  assert.equal(mine.filter((e) => e.type === "stream.snapshot").length, 3, "one fresh snapshot per attempt");
  assert.equal(mine.filter((e) => e.type === "stream.subscribe").length, 3);
  // The tail starts right after the snapshot that finally attached.
  assert.equal(attached.body.first_seq, attached.body.snapshot.seq + 1);
  assert.equal(attached.body.snapshot.seq, 20, "the third snapshot is taken at the moved head");
});

test("tail expiry: a third expiry is E_SNAPSHOT_UNFAITHFUL (tail_expired, retryable) after exactly three attempts, and the next attach succeeds", opts, async (t) => {
  const { c, log } = await tailDaemon(t);
  const key = await launch(c, "tail-expire-3", "TAIL:expire-3");
  const refused = await c.request("session.attach", { ...key, after_seq: null, view_id: "v" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "E_SNAPSHOT_UNFAITHFUL");
  assert.equal(refused.error.retryable, true);
  assert.equal(refused.error.details?.reason, "tail_expired");
  const mine = () => log().filter((e) => e.key === `${key.session_id}/${key.runtime_epoch}`);
  assert.equal(mine().filter((e) => e.type === "stream.snapshot").length, 3, "bounded: three captures, never more");
  const again = await c.request("session.attach", { ...key, after_seq: null, view_id: "v" });
  assert.equal(again.ok, true, JSON.stringify(again.error));
  assert.equal(again.body.mode, "snapshot");
  assert.equal(again.body.first_seq, again.body.snapshot.seq + 1);
});

test("a tail past client_window during snapshot install resyncs that view (bounded), and a re-attach installs a fresh snapshot", opts, async (t) => {
  const { proc, c, log } = await tailDaemon(t);
  const key = await launch(c, "tail-flood", "TAIL:flood");
  const first = await c.request("session.attach", { ...key, after_seq: null, view_id: "v" });
  // The view ended while its tail was held: the client is told to resync, never fed past the bound.
  const resync = await waitFor("terminal.resync", () => c.events.find((e) => e.type === "terminal.resync" && e.body.session_id === key.session_id));
  assert.ok(resync.body.lost_from_seq >= 1);
  if (first.ok) assert.equal(first.body.mode, "snapshot");
  else assert.equal(first.error.retryable, true, `a dropped install is retryable: ${JSON.stringify(first.error)}`);
  const traced = await waitFor("resync trace", () => proc.trace().find((l) => l.event === "ksp.stream.resync" && l.session_id === key.session_id));
  // The held tail (output plus its events) outgrew client_window before the snapshot was released.
  assert.equal(traced.reason, "snapshot_tail_window");
  assert.equal(c.binaries.filter((b) => b.session_id === key.session_id.replace(/-/g, "")).length, 0, "nothing past the bound reached the view");
  const again = await c.request("session.attach", { ...key, after_seq: null, view_id: "v" });
  assert.equal(again.ok, true, JSON.stringify(again.error));
  assert.equal(again.body.mode, "snapshot");
  assert.equal(again.body.snapshot.seq, 48, "the fresh snapshot covers the 3 MiB the dropped view missed");
  assert.equal(again.body.first_seq, 49);
  assert.equal(log().filter((e) => e.type === "stream.subscribe" && e.key === `${key.session_id}/${key.runtime_epoch}`).length, 2);
});

test("a backward re-subscribe discards the old subscription's stale tail; the replay covers the view in order (KAI-062)", opts, async (t) => {
  const { c, log } = await tailDaemon(t);
  const key = await launch(c, "rewind", "TAIL:rewind");
  const hex = key.session_id.replace(/-/g, "");
  const positions = () => c.binaries.filter((b) => b.session_id === hex).map((b) => b.position);
  const first = await c.request("session.attach", { ...key, after_seq: 0, view_id: "v1" });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.equal(first.body.mode, "tail");
  await waitFor("the pump of 1..10", () => positions().length >= 10);
  assert.deepEqual(positions(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // Re-attach behind the head: kairosd rewinds the shared subscription. The
  // fixture writes two frames ahead of the head before its response (the old
  // subscription's in-flight tail). Delivering them would advance the view past
  // the replay, which would then be filtered: a silent hole (the KAI-062 flood
  // gate's disconnected reader saw exactly this). The replay 4..12 must arrive
  // whole, in order, and 11 and 12 exactly once.
  const again = await c.request("session.attach", { ...key, after_seq: 3, view_id: "v2" });
  assert.equal(again.ok, true, JSON.stringify(again.error));
  assert.equal(again.body.mode, "tail");
  assert.equal(again.body.first_seq, 4);
  await waitFor("the replay of 4..12", () => positions().length >= 19);
  assert.deepEqual(positions(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(positions(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 4, 5, 6, 7, 8, 9, 10, 11, 12], "nothing doubled after the replay");
  assert.equal(log().filter((e) => e.type === "stream.subscribe" && e.key === `${key.session_id}/${key.runtime_epoch}`).length, 2);
});

test("a failed rewind re-subscribe resyncs the other views: their discarded window is an explicit loss, never silent (KAI-062)", opts, async (t) => {
  const { proc, c, log, support } = await tailDaemon(t);
  const key = await launch(c, "rewind-fail", "TAIL:rewind-fail");
  const hex = key.session_id.replace(/-/g, "");
  const positions = () => c.binaries.filter((b) => b.session_id === hex).map((b) => b.position);
  const first = await c.request("session.attach", { ...key, after_seq: 0, view_id: "v1" });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  await waitFor("the pump of 1..10", () => positions().length >= 10);
  // A second view on a second connection attaches behind the head; the rewind's
  // subscribe fails (E_SEQ_EXPIRED after the stale frames), so no replay covers
  // the discarded window. The attaching view falls back to a snapshot; the first
  // view must be told to resync, never left with a silent hole.
  const c2 = await client.connect(socketPath(support));
  t.after(() => c2.close());
  const hello2 = await c2.request("hello", client.helloBody(proc.token, { capabilities: ["terminal.stream"] }));
  assert.equal(hello2.ok, true, JSON.stringify(hello2.error));
  const second = await c2.request("session.attach", { ...key, after_seq: 3, view_id: "v2" });
  assert.equal(second.ok, true, JSON.stringify(second.error));
  assert.equal(second.body.mode, "snapshot", "the expired rewind falls back to a snapshot");
  const resync = await waitFor("terminal.resync for the first view", () => c.events.find((e) => e.type === "terminal.resync" && e.body.session_id === key.session_id));
  assert.equal(resync.body.lost_from_seq, 11, "the first view had 1..10");
  assert.ok((resync.body.head_seq ?? 0) >= 12);
  // Its re-attach is explicit too: a snapshot or an expiry, then the tail.
  const again = await c.request("session.attach", { ...key, after_seq: 10, view_id: "v1b" });
  assert.equal(again.ok, true, JSON.stringify(again.error));
  await waitFor("the tail after the resync", () => positions().filter((p) => p >= 11).length >= 2);
  assert.deepEqual(positions().slice(0, 10), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(log().filter((e) => e.type === "stream.subscribe" && e.key === `${key.session_id}/${key.runtime_epoch}`).length >= 2, true);
});
