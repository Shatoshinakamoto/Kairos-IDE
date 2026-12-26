// Shared fixtures for the M12 remote tests (KAI-094 lane A2): real storage with the remote
// module, a WebCrypto device (P-256 key, P1363 signatures, exactly what the PWA does), and a
// fake Tailscale adapter shaped like strategy section 6.1.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { openStorage, uuidv7 } from "@kairos/storage";
import { REMOTE_STORE_MODULE } from "../dist/remote/store.js";
import { TEST_MODULE } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { removeFolder } from "../../../conformance/lib/system.mjs";

export const ENVIRONMENT_ID = "0193a6f0-7c1e-8d2a-9b3c-4d5e6f708100";
export const DNS = "mac.example-tailnet.ts.net";
export const OWNER = "owner@example.com";

export async function remoteStorage(t) {
  const migrations = migrationsWithPending();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-remote-store-"));
  const storage = await openStorage({
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE, REMOTE_STORE_MODULE],
    migrationsDir: migrations.dir,
  });
  t.after(async () => {
    await storage.close();
    removeFolder(dir);
    migrations.cleanup();
  });
  return {
    storage,
    dir,
    all: (sql, ...params) => storage.query("test.all", { sql, params }),
  };
}

export const cmd = (body = {}) => ({ command_id: uuidv7(), ...body });

/** A phone: a non-extractable P-256 key in WebCrypto, signing like the PWA (strategy section 6.4). */
export async function webDevice() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const { kty, crv, x, y } = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return {
    jwk: { kty, crv, x, y },
    async sign(origin, deviceId, challenge) {
      const bytes = new TextEncoder().encode(`kairos-remote-v1\n${origin}\n${deviceId}\n${challenge}`);
      return Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, bytes)).toString("base64url");
    },
  };
}

// ---- Gateway harness: a fake adapter, raw HTTP and WebSocket clients, a booted kairosd ----

import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { ksp } from "@kairos/ksp";

export const PORT = 8443;
export const ORIGIN = `https://${DNS}:${PORT}`;
export const HEADERS = { host: `${DNS}:${PORT}`, "tailscale-user-login": OWNER, origin: ORIGIN };

const NINE = ["tailscale_installed", "daemon_running", "logged_in", "node_online", "magicdns", "https_certs", "not_tagged", "port_available", "funnel_off"];

/** Strategy section 6.1 in memory: a running, HTTPS-enabled, owner-logged-in Mac unless a test changes `s`. */
export function fakeAdapter(overrides = {}) {
  const s = {
    installed: true,
    status: { backendState: "Running", online: true, dnsName: DNS, tailscaleIps: ["100.64.0.1"], magicDnsEnabled: true, certDomains: [DNS], httpsEnabled: true, tagged: false, ownerLogin: OWNER, tailnetName: "example-tailnet.ts.net", version: "1.90.0", health: [] },
    routes: [],
    sessions: [],
    startFails: null,
    ...overrides,
  };
  const adapter = {
    locate: async () => (s.installed ? { path: "/fake/tailscale", variant: "homebrew", env: {} } : null),
    readStatus: async () => s.status,
    readServe: async () => s.routes,
    startServe: async (_bin, { httpsPort, target }) => {
      if (s.startFails) throw Object.assign(new Error(`serve failed ${s.startFails}`), { code: s.startFails });
      const route = { httpsPort, target, foreground: true, funnel: false };
      const exits = [];
      const session = {
        httpsPort, target, stopped: false,
        stop: async () => { session.stopped = true; s.routes = s.routes.filter((r) => r !== route); },
        onExit: (cb) => exits.push(cb),
        crash: (reason) => { s.routes = s.routes.filter((r) => r !== route); for (const cb of exits) cb(reason); },
      };
      s.routes.push(route);
      s.sessions.push(session);
      return session;
    },
    preflight: ({ bin, status }) => {
      const failing = bin === null ? "tailscale_installed" : status === null ? "daemon_running" : !status.httpsEnabled ? "https_certs" : status.tagged ? "not_tagged" : null;
      let seen = false;
      return NINE.map((id) => {
        if (seen) return { id, state: "skipped", summary: "Waiting for the checks above", fix: null };
        if (id === failing) {
          seen = true;
          return { id, state: "fail", summary: `${id} failed`, fix: id === "https_certs" ? { kind: "open_url", label: "Open DNS settings", value: "https://login.tailscale.com/admin/dns" } : null };
        }
        return { id, state: "ok", summary: `${id} ok`, fix: null };
      });
    },
    redact: (text) => text,
  };
  return { s, adapter: async () => adapter };
}

/** One HTTP request straight to the gateway, as Tailscale Serve would forward it. */
export function http(port, method, path, { headers = HEADERS, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { ...headers, ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* HTML or empty */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}

/** A minimal masked RFC 6455 client speaking KSP frames, with a request/response helper. */
export function wsConnect(port, { ticket, headers = HEADERS, protocols } = {}) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const req = httpRequest({ host: "127.0.0.1", port, path: "/ksp", headers: {
      ...headers, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": key,
      "sec-websocket-protocol": protocols ?? `kairos.ksp.v1, kairos.ticket.${ticket}`,
    } });
    req.on("response", (res) => resolve({ refused: res.statusCode }));
    req.on("error", reject);
    req.on("upgrade", (res, socket) => {
      const decoder = new ksp.FrameDecoder();
      const messages = [];
      const waiters = [];
      let buffer = Buffer.alloc(0);
      let closeCode = null;
      const closed = new Promise((done) => socket.on("close", () => done(closeCode)));
      const deliver = (msg) => {
        messages.push(msg);
        for (const w of [...waiters]) if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
      };
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          if (buffer.length < 2) return;
          const opcode = buffer[0] & 0x0f;
          let len = buffer[1] & 0x7f;
          let off = 2;
          if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); off = 10; }
          if (buffer.length < off + len) return;
          const payload = buffer.subarray(off, off + len);
          buffer = buffer.subarray(off + len);
          if (opcode === 0x8) closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          else if (opcode === 0x2) {
            for (const frame of decoder.push(Buffer.from(payload))) {
              if (frame.frameType === ksp.FRAME_BINARY) deliver({ binary: frame.body });
              else deliver(JSON.parse(frame.body.toString("utf8")));
            }
          }
        }
      });
      const sendFrame = (opcode, payload) => {
        const mask = randomBytes(4);
        const len = payload.length;
        const head = len < 126 ? Buffer.from([0x80 | opcode, 0x80 | len]) : len < 65536 ? Buffer.from([0x80 | opcode, 0x80 | 126, len >> 8, len & 255]) : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 0x80 | 127; h.writeBigUInt64BE(BigInt(len), 2); return h; })();
        const masked = Buffer.from(payload);
        for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
        socket.write(Buffer.concat([head, mask, masked]));
      };
      let next = 1;
      const wait = (match, ms = 5_000) => {
        const found = messages.find(match);
        if (found) return Promise.resolve(found);
        return new Promise((ok, fail) => {
          const w = { match, resolve: ok };
          waiters.push(w);
          setTimeout(() => fail(new Error("timed out waiting for a message")), ms).unref();
        });
      };
      resolve({
        protocol: res.headers["sec-websocket-protocol"],
        socket, messages, closed, sendFrame,
        send: (bytes) => sendFrame(0x2, bytes),
        sendText: (text) => sendFrame(0x1, Buffer.from(text)),
        wait,
        async request(type, body) {
          const id = `r${next++}`;
          sendFrame(0x2, ksp.encodeControl({ v: 1, kind: "req", id, type, body }));
          return wait((m) => m.kind === "res" && m.id === id);
        },
        hello(token, extra = {}) {
          return this.request("hello", { protocol: { major: 1, minor: 0 }, client: { name: "remote-test", version: "0" }, role: "remote", token, capabilities: ["event.push"], ...extra });
        },
        close: () => socket.destroy(),
      });
    });
    req.end();
  });
}

/** pair → challenge → ticket, the PWA's steps, through the gateway. */
export async function pairDevice(port, store, { access = "respond", project_scope = "all", label = "iPhone", headers = HEADERS } = {}) {
  const begin = await store.pairBegin(cmd({ access, project_scope }), "desktop", ORIGIN);
  const device = await webDevice();
  const paired = await http(port, "POST", "/api/pair", { headers, body: { code: begin.code, public_key_jwk: device.jwk, label } });
  if (paired.status !== 200) throw new Error(`pair ${paired.status} ${paired.text}`);
  return { ...device, device_id: paired.json.device_id, paired: paired.json };
}

/** `headers` lets a test post as the native app (Origin tauri://localhost); the signature always binds ORIGIN. */
export async function ticketFor(port, device, headers = HEADERS) {
  const ch = await http(port, "POST", "/api/challenge", { headers, body: { device_id: device.device_id } });
  if (ch.status !== 200) throw new Error(`challenge ${ch.status} ${ch.text}`);
  const signature = await device.sign(ORIGIN, device.device_id, ch.json.challenge);
  const t = await http(port, "POST", "/api/ticket", { headers, body: { device_id: device.device_id, challenge: ch.json.challenge, signature } });
  if (t.status !== 200) throw new Error(`ticket ${t.status} ${t.text}`);
  return t.json.ticket;
}

/** A connected, hello'd remote socket for a paired device. */
export async function remoteSocket(port, device, extra) {
  const ticket = await ticketFor(port, device);
  const ws = await wsConnect(port, { ticket });
  const hello = await ws.hello(ticket, extra);
  if (hello.ok !== true) throw new Error(`hello ${JSON.stringify(hello.error)}`);
  return ws;
}

/**
 * A support directory the test removes itself, after its kairosd stops: tempSupport's own
 * t.after would run first and delete the log directory under a live daemon.
 */
export function ownSupport() {
  const dir = join(mkdtempSync(join(tmpdir(), "kd-r")), "s");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function webDir(root) {
  const dir = join(root, "remote-web");
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Kairos</title>");
  writeFileSync(join(dir, "assets", "app.js"), "console.log('kairos');");
  mkdirSync(join(dir, "icons"), { recursive: true });
  writeFileSync(join(dir, "icons", "icon.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  writeFileSync(join(dir, "manifest.webmanifest"), "{}");
  writeFileSync(join(dir, "sw.js"), "");
  writeFileSync(join(root, "secret.txt"), "outside the web dir");
  return dir;
}
