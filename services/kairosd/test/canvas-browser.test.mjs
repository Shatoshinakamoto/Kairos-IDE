// KAI-119 (docs/modules/m19-canvas.md): canvas drafts, frame and browser tokens, the loopback
// browser editor, and the canvas rows over the M12 gateway, in one in-process kairosd.
// C1 draft put/get/clear and draft_revision in watch; C2 the browser page and its API; C3 a
// draft another surface saved; C4 project scope; C5 the frame CSP, token binding, and the bind.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { CanvasBrowserServer, CanvasTokens, FRAME_CSP, SHELL_CSP } from "../dist/canvas/index.js";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";
import { HEADERS, cmd, fakeAdapter, http as gatewayHttp, ownSupport, pairDevice, remoteSocket, webDir } from "./remote-helpers.mjs";
import { removeFolder } from "../../../conformance/lib/system.mjs";

const opts = { timeout: 90_000 };
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

async function boot(t, { tasks = 2 } = {}) {
  const support = ownSupport();
  const seed = await seedIdentityStore(support, { tasks });
  const adapter = fakeAdapter();
  const opened = [];
  let parts = null;
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true,
    echo: () => {},
    canvasOpenUrl: async (url) => { opened.push(url); },
    remoteAdapter: adapter.adapter,
    remoteWebDir: webDir(support),
    remoteProbe: async () => {
      const port = parts?.service.gatewayPort;
      if (!port) return null;
      return (await gatewayHttp(port, "GET", "/.well-known/kairos")).json?.environment_id ?? null;
    },
    remoteSpawn: () => ({ on() {}, kill() {} }),
    testRemote: (p) => (parts = p),
  });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const desk = await ksp.KspClient.connect(socketPath(support), { strict: true, timeoutMs: 30_000 });
  assert.equal((await desk.hello({ token, role: "desktop", capabilities: [] })).ok, true);
  t.after(async () => {
    desk.close();
    daemon.stop();
    await daemon.stopped;
    removeFolder(dirname(support));
  });
  const raw = (type, body, ms) => desk.request(type, body, ms === undefined ? {} : { timeoutMs: ms });
  const call = async (type, body, ms) => {
    const answer = await raw(type, body, ms);
    assert.equal(answer.ok, true, `${type}: ${JSON.stringify(answer.error ?? answer)}`);
    return answer.body;
  };
  const projects = seed.projects.projects ?? seed.projects;
  const mock = join(support, "mock");
  mkdirSync(mock, { recursive: true });
  /** A task with a key in project `i`, and an open canvas on a new mockup in it. */
  const canvas = async (i, key, name = "login") => {
    const task = await call("task.create", { command_id: uuidv7(), project_id: projects[i].project_id, title: `Canvas ${key}`, key });
    const file = join(mock, `${name}.html`);
    writeFileSync(file, `<!doctype html><html><head><title>${name}</title></head><body><h1>Hi ${name}</h1></body></html>\n`);
    const open = await call("canvas.open", { command_id: uuidv7(), task: key, path: realpathSync(file), viewport: "mobile" });
    return { task_id: task.task_id ?? task.task?.task_id, task_key: key, key: open.session.key, file: realpathSync(file), project_id: projects[i].project_id };
  };
  return { support, raw, call, canvas, opened, projects, parts: () => parts, adapter };
}

/** A loopback request with explicit headers (Node sets Host from the URL unless given). */
function loop(url, { method = "GET", headers = {}, body } = {}) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = httpRequest({ host: target.hostname, port: target.port, path: target.pathname, method, headers: { ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const edit = (n) => ({ id: `e${n}`, kind: "text", selector: "h1", tag: "h1", before: "Hi", after: `Hello ${n}`, _private: true });

test("KAI-119 C1: draft put, get, revision in get/list/watch, and cleared by an edits feedback", opts, async (t) => {
  const d = await boot(t);
  const c = await d.canvas(0, "CAN-1");
  const ref = { task: c.task_id, key: c.key };
  assert.deepEqual(await d.call("canvas.draft.get", ref), { draft: null });
  assert.equal((await d.call("canvas.get", ref)).session.draft_revision, 0);

  // A parked watch that knows draft revision 0 answers as soon as a draft is saved.
  const session = (await d.call("canvas.get", ref)).session;
  const started = Date.now();
  const watching = d.call("canvas.watch", { ...ref, revision: session.revision, draft_revision: 0, wait_ms: 15_000 }, 30_000);
  await new Promise((r) => setTimeout(r, 200));
  const note = "x".repeat(5_000);
  const put = await d.call("canvas.draft.put", { command_id: uuidv7(), ...ref, edits: [edit(1), { kind: "zoom", selector: "p" }, { kind: "text", selector: "" }], viewport: "1280x800", note, artifact_sha256: null, surface: "browser" });
  const woke = await watching;
  assert.ok(Date.now() - started < 10_000, "the watch answered on the draft change, not at its deadline");
  assert.equal(woke.changed, true);
  assert.equal(woke.session.draft_revision, put.draft.revision);
  assert.equal(woke.session.revision, session.revision, "a draft does not bump the session revision");
  assert.deepEqual(put.draft.edits, [{ id: "e1", kind: "text", selector: "h1", tag: "h1", before: "Hi", after: "Hello 1" }], "normalizeEdits: unknown kinds, empty selectors, and _keys dropped");
  assert.equal(put.draft.note.length, 4_000, "the note is clipped to 4,000");
  assert.equal(put.draft.viewport, "custom", "1280x800 is the custom preset's spec");
  assert.equal(put.draft.surface, "browser");
  const file = join(d.support, "tasks", "CAN-1", "canvas", `${c.key}.draft.json`);
  assert.ok(existsSync(file), "the draft sits beside the session");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).revision, put.draft.revision);
  assert.deepEqual((await d.call("canvas.draft.get", ref)).draft, put.draft);
  const listed = (await d.call("canvas.list", { task: "CAN-1" })).sessions.find((s) => s.key === c.key);
  assert.equal(listed.draft_revision, put.draft.revision);

  // A watch that already knows this revision parks; a bad viewport is refused.
  const quiet = await d.call("canvas.watch", { ...ref, revision: session.revision, draft_revision: put.draft.revision, wait_ms: 300 });
  assert.equal(quiet.changed, false);
  const bad = await d.raw("canvas.draft.put", { command_id: uuidv7(), ...ref, edits: [], viewport: "30000x500", note: "", artifact_sha256: null, surface: "desktop" });
  assert.equal(bad.error.code, "E_INVALID_ARGUMENT");

  const second = await d.call("canvas.draft.put", { command_id: uuidv7(), ...ref, edits: [edit(1), edit(2)], viewport: "390x844", note: "keep", artifact_sha256: "ab".repeat(32), surface: "desktop" });
  assert.ok(second.draft.revision > put.draft.revision);
  assert.equal(second.draft.viewport, "390x844");

  // Chat leaves the draft; an edits feedback (the agent now has the edits) deletes it.
  await d.call("canvas.feedback", { command_id: uuidv7(), ...ref, items: [{ kind: "chat", text: "hello" }] });
  assert.equal((await d.call("canvas.draft.get", ref)).draft.revision, second.draft.revision);
  const applied = await d.call("canvas.feedback", { command_id: uuidv7(), ...ref, items: [{ kind: "edits", text: "", edits: [edit(1)] }] });
  assert.equal(applied.session.draft_revision, 0);
  assert.equal((await d.call("canvas.draft.get", ref)).draft, null);
  assert.equal(existsSync(file), false);
  const third = await d.call("canvas.draft.put", { command_id: uuidv7(), ...ref, edits: [], viewport: "mobile", note: "", artifact_sha256: null, surface: "phone" });
  assert.ok(third.draft.revision > second.draft.revision, "a revision never goes back, even after a clear");

  // Save and Finish ends the session and clears the draft; a later put is refused.
  await d.call("canvas.feedback", { command_id: uuidv7(), ...ref, items: [{ kind: "finish", text: "" }] });
  assert.equal((await d.call("canvas.draft.get", ref)).draft, null);
  const late = await d.raw("canvas.draft.put", { command_id: uuidv7(), ...ref, edits: [], viewport: "mobile", note: "", artifact_sha256: null, surface: "phone" });
  assert.equal(late.error.code, "E_REFUSED");
  assert.equal(late.error.details.reason, "ended");
});

test("KAI-119 C2/C5: canvas.browser serves the editor on 127.0.0.1; the API runs only its own canvas, from its own Origin; frames carry the sandbox CSP", opts, async (t) => {
  const d = await boot(t);
  const c = await d.canvas(0, "CAN-1");
  const other = await d.canvas(0, "CAN-2", "other");
  const ref = { task: c.task_id, key: c.key };

  const opened = await d.call("canvas.browser", { command_id: uuidv7(), ...ref, open: true });
  const match = /^http:\/\/127\.0\.0\.1:([0-9]+)\/canvas\/b\/([A-Za-z0-9_-]{43})\/$/.exec(opened.url);
  assert.ok(match, opened.url);
  assert.equal(opened.opened, true);
  assert.deepEqual(d.opened, [opened.url], "open: true opened the URL (through the injected opener)");
  const quiet = await d.call("canvas.browser", { command_id: uuidv7(), ...ref });
  assert.equal(quiet.opened, undefined);
  assert.equal(d.opened.length, 1, "without open nothing is opened");
  assert.equal(new URL(quiet.url).port, match[1], "the same server answers");
  const origin = `http://127.0.0.1:${match[1]}`;
  const host = { host: `127.0.0.1:${match[1]}` };
  const config = JSON.parse(readFileSync(join(d.support, "canvas", "browser.json"), "utf8"));
  assert.equal(config.port, Number(match[1]), "the port is recorded for the next start");

  // The shell page: strict CSP, no inline code; static assets; Host checked.
  const shell = await loop(opened.url);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers["content-security-policy"], SHELL_CSP);
  assert.equal(shell.headers["referrer-policy"], "no-referrer");
  assert.doesNotMatch(shell.text, /<script>|<style|style=/i, "no inline script or style");
  assert.match(shell.text, /<script src="\/canvas\/static\/shell\.js" defer><\/script>/);
  assert.equal((await loop(`${origin}/canvas/static/shell.js`)).status, 200);
  assert.equal((await loop(`${origin}/canvas/static/shell.css`)).status, 200);
  assert.equal((await loop(opened.url, { headers: { host: `evil.example:${match[1]}` } })).status, 421, "DNS rebinding: a foreign Host is refused");
  assert.equal((await loop(`${origin}/canvas/b/${"A".repeat(43)}/`)).status, 404, "an unknown token");

  // The API: POST JSON from the page's own Origin only, for the token's canvas only.
  const api = (op, body, headers = { origin }) => loop(`${opened.url}api/${op}`, { method: "POST", body, headers: { ...host, ...headers } });
  const got = await api("get", {});
  assert.equal(got.status, 200);
  assert.equal(got.json.ok, true, JSON.stringify(got.json));
  assert.equal(got.json.body.session.key, c.key);
  assert.equal((await api("get", {}, { origin: "https://evil.example" })).status, 403, "a foreign Origin is refused");
  assert.equal((await api("get", {}, {})).status, 403, "no Origin is refused");
  assert.equal((await loop(`${opened.url}api/get`, { headers: { ...host, origin } })).status, 405, "GET is not an API method");
  const foreign = await api("get", { key: other.key });
  assert.equal(foreign.status, 403, "a body naming another canvas is refused, not redirected");
  assert.equal((await api("get", { task: other.task_id })).status, 403);
  assert.equal((await api("ack", { through: 1 })).status, 404, "agent rows are not reachable from the page");
  const saved = await api("draft.put", { command_id: uuidv7(), edits: [edit(1)], viewport: "mobile", note: "from the browser", artifact_sha256: null, surface: "browser" });
  assert.equal(saved.json.ok, true, JSON.stringify(saved.json));
  assert.equal((await d.call("canvas.draft.get", ref)).draft.note, "from the browser", "C3: the desktop reads the browser's draft");
  const schema = await api("draft.put", { command_id: uuidv7(), edits: [], viewport: "tablet", note: "", artifact_sha256: null, surface: "browser" });
  assert.equal(schema.json.error.code, "E_SCHEMA", "the page's bodies pass the registry schema");
  const chat = await api("feedback", { command_id: uuidv7(), items: [{ kind: "chat", text: "from the browser" }] });
  assert.equal(chat.json.ok, true, JSON.stringify(chat.json));
  const pending = await d.call("canvas.await", { ...ref, wait_ms: 0 });
  assert.equal(pending.items.at(-1).text, "from the browser", "the agent's await receives the page's items");

  // Frames: a separate token, the exact CSP, the editor first in <head>, and no API reach.
  const frame = (await api("frame", {})).json.body;
  assert.match(frame.path, /^\/canvas\/frame\/[A-Za-z0-9_-]{43}\/index\.html$/);
  assert.ok(Date.parse(frame.expires_at) - Date.now() > 11 * 3_600_000, "frame tokens live 12 hours");
  const page = await loop(`${origin}${frame.path}`);
  assert.equal(page.status, 200);
  assert.equal(page.headers["content-security-policy"], FRAME_CSP);
  assert.equal(page.headers["content-security-policy"], "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'");
  assert.equal(page.headers["cache-control"], "no-store");
  assert.match(page.text, /^<!doctype html><html><head><script data-ecc-ui-canvas="transport">window\.__kairosCanvasTransport="postMessage";/);
  assert.match(page.text, /<script data-ecc-ui-canvas="editor">/);
  assert.match(page.text, /<h1>Hi login<\/h1>/);
  assert.ok(!page.text.includes(match[2]), "the frame never carries the browser token");
  const frameToken = /\/canvas\/frame\/([A-Za-z0-9_-]{43})\//.exec(frame.path)[1];
  assert.notEqual(frameToken, match[2]);
  assert.equal((await loop(`${origin}/canvas/b/${frameToken}/`)).status, 404, "a frame token is not a browser token");
  assert.equal((await loop(`${origin}/canvas/frame/${match[2]}/index.html`)).status, 404, "a browser token is not a frame token");
  const viaKsp = await d.call("canvas.frame", { task: "CAN-2", key: other.key });
  const otherPage = await loop(`${origin}${viaKsp.path}`);
  assert.match(otherPage.text, /Hi other/, "each frame token serves its own canvas");
});

test("KAI-119 C5: tokens are 256-bit, hashed at rest, bound to one canvas and kind, expire, and survive a restart", async (t) => {
  const support = mkdtempSync(join(tmpdir(), "canvas-tokens-"));
  t.after(() => removeFolder(support));
  let now = 1_800_000_000_000;
  const tokens = new CanvasTokens(support, () => now);
  const task = { id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708191", key: "CAN-1" };
  const frame = await tokens.issue("frame", task, "0123456789ab");
  assert.match(frame.token, TOKEN);
  assert.equal(frame.expires_at, now + 12 * 3_600_000);
  const browser = await tokens.issue("browser", task, "0123456789ab");
  assert.notEqual(frame.token, browser.token);
  const stored = readFileSync(join(support, "tasks", "CAN-1", "canvas", "0123456789ab.tokens.json"), "utf8");
  assert.ok(!stored.includes(frame.token) && !stored.includes(browser.token), "only hashes are stored");
  assert.deepEqual(await tokens.verify(frame.token, "frame"), { hash: JSON.parse(stored).tokens[0].hash, kind: "frame", task_id: task.id, task_key: "CAN-1", key: "0123456789ab", expires_at: frame.expires_at });
  assert.equal(await tokens.verify(frame.token, "browser"), null, "kinds do not cross");
  assert.equal(await tokens.verify(`${frame.token.slice(0, 42)}x`, "frame"), null);
  assert.equal(await tokens.verify("short", "frame"), null);
  const restarted = new CanvasTokens(support, () => now);
  assert.equal((await restarted.verify(browser.token, "browser")).key, "0123456789ab", "a new process reads the hashes back");
  now += 12 * 3_600_000;
  assert.equal(await restarted.verify(frame.token, "frame"), null, "a frame token expires after 12 hours");
  assert.notEqual(await restarted.verify(browser.token, "browser"), null);
});

test("KAI-119 C5: the browser server binds 127.0.0.1 only and keeps its recorded port", async (t) => {
  const support = mkdtempSync(join(tmpdir(), "canvas-bind-"));
  t.after(() => removeFolder(support));
  const service = { serveFrame: async () => ({ status: 404, headers: {}, body: "" }), browserSession: async () => null };
  const first = new CanvasBrowserServer({ support, service, dispatch: async () => ({ ok: true, body: {} }) });
  const origin = await first.ensure();
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
  assert.equal(first.address().address, "127.0.0.1");
  assert.equal(first.address().family, "IPv4");
  const port = first.port;
  // Any other local address of this Mac refuses the port.
  const others = Object.values(networkInterfaces()).flat().filter((a) => a && !a.internal && a.family === "IPv4").map((a) => a.address);
  for (const address of others.slice(0, 2)) {
    await assert.rejects(loop(`http://${address}:${port}/canvas/static/shell.js`), /ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/, address);
  }
  await first.close();
  const second = new CanvasBrowserServer({ support, service, dispatch: async () => ({ ok: true, body: {} }) });
  t.after(() => second.close());
  assert.equal(await second.ensure(), `http://127.0.0.1:${port}`, "a restart takes the recorded port");
});

test("KAI-119 C4: over the gateway a scoped phone reaches only its projects' canvases; the frame is served with its own CSP", opts, async (t) => {
  const d = await boot(t, { tasks: 2 });
  const mine = await d.canvas(0, "MINE-1", "mine");
  const theirs = await d.canvas(1, "THEIRS-1", "theirs");
  const configured = await d.raw("remote.configure", cmd({ enabled: true }));
  assert.equal(configured.ok, true, JSON.stringify(configured.error));
  const deadline = Date.now() + 10_000;
  while ((await d.call("remote.status", {})).phase !== "on") {
    if (Date.now() > deadline) throw new Error("remote never turned on");
    await new Promise((r) => setTimeout(r, 25));
  }
  const port = d.parts().service.gatewayPort;
  const store = d.parts().store;
  const phone = await remoteSocket(port, await pairDevice(port, store, { access: "respond", project_scope: [mine.project_id] }));

  assert.equal((await phone.request("canvas.get", { task: mine.task_id, key: mine.key })).ok, true);
  assert.equal((await phone.request("canvas.get", { task: "mine-1", key: mine.key })).ok, true, "by task key too");
  assert.equal((await phone.request("canvas.get", { task: theirs.task_id, key: theirs.key })).error.code, "E_NOT_FOUND");
  assert.equal((await phone.request("canvas.read", { task: "THEIRS-1", key: theirs.key })).error.code, "E_NOT_FOUND");
  assert.equal((await phone.request("canvas.draft.put", { command_id: uuidv7(), task: theirs.task_id, key: theirs.key, edits: [], viewport: "mobile", note: "", artifact_sha256: null, surface: "phone" })).error.code, "E_NOT_FOUND");
  assert.equal((await phone.request("canvas.frame", { task: theirs.task_id, key: theirs.key })).error.code, "E_NOT_FOUND");
  assert.equal((await phone.request("canvas.get", { key: mine.key })).error.code, "E_INVALID_ARGUMENT", "a scoped device names the task");
  const listed = (await phone.request("canvas.list", {})).body.sessions;
  assert.deepEqual(listed.map((s) => s.key), [mine.key], "the list shows only in-scope canvases");
  assert.equal((await phone.request("canvas.list", { task: theirs.task_id })).error.code, "E_NOT_FOUND");
  assert.equal((await phone.request("canvas.browser", { command_id: uuidv7(), task: mine.task_id, key: mine.key })).error.code, "E_ROLE_FORBIDDEN", "the browser link is a desktop and CLI row");
  assert.equal((await phone.request("canvas.await", { task: mine.task_id, key: mine.key, wait_ms: 0 })).error.code, "E_ROLE_FORBIDDEN", "the agent's rows stay local");

  const put = await phone.request("canvas.draft.put", { command_id: uuidv7(), task: mine.task_id, key: mine.key, edits: [edit(1)], viewport: "mobile", note: "from the phone", artifact_sha256: null, surface: "phone" });
  assert.equal(put.ok, true, JSON.stringify(put.error));
  assert.equal((await d.call("canvas.draft.get", { task: mine.task_id, key: mine.key })).draft.surface, "phone");
  const frame = await phone.request("canvas.frame", { task: mine.task_id, key: mine.key });
  assert.equal(frame.ok, true, JSON.stringify(frame.error));
  const page = await gatewayHttp(port, "GET", frame.body.path);
  assert.equal(page.status, 200);
  assert.equal(page.headers["content-security-policy"], FRAME_CSP, "the frame's CSP replaces the gateway's");
  assert.match(page.text, /Hi mine/);
  const filtered = await gatewayHttp(port, "GET", frame.body.path, { headers: { ...HEADERS, host: "evil.example:8443" } });
  assert.equal(filtered.status, 421, "the gateway's Host filter runs first");
  assert.equal((await gatewayHttp(port, "GET", `/canvas/frame/${"A".repeat(43)}/index.html`)).status, 404);

  const observer = await remoteSocket(port, await pairDevice(port, store, { access: "observe", project_scope: "all", label: "iPad" }));
  assert.equal((await observer.request("canvas.get", { task: theirs.task_id, key: theirs.key })).ok, true, "an all-projects device sees every canvas");
  assert.equal((await observer.request("canvas.draft.put", { command_id: uuidv7(), task: theirs.task_id, key: theirs.key, edits: [], viewport: "mobile", note: "", artifact_sha256: null, surface: "phone" })).error.code, "E_ACCESS_LEVEL", "draft.put needs respond");
});

test("KAI-119: the browser shell's generated module matches shell.js and shell.css", async () => {
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, [fileURLToPath(new URL("../scripts/gen-canvas-shell.mjs", import.meta.url)), "--check"], { stdio: "pipe" });
});
