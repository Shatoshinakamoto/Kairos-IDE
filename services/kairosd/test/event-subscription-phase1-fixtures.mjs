// Private real-storage/Unix-socket fixtures only. No provider, terminal host or production DB.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { STORAGE_CODES } from "@kairos/storage";
import { createProject } from "@kairos/domain";
import { EventHub, EVENT_QUERY_MODULE } from "../dist/ksp/events.js";
import { HandlerRegistry, failWith } from "../dist/ksp/handlers.js";
import { KspServer } from "../dist/ksp/server.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { storageIdentity } from "../dist/identity/index.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { findProgram, removeFolder, socketAddress } from "../../../conformance/lib/system.mjs";

// A negative control inside the real writer transaction, not a seeded/offline DB mutation.
export const handlers = {
  // One private writer transaction creates a retained history larger than the live
  // queue bound. Domain operations append real semantic events and the writer adds
  // the real receipt. No direct SQLite seed, production endpoint or fake replay.
  "test.event.batch": (tx, { count }) => {
    if (!Number.isInteger(count) || count < 1 || count > 1_027) throw new Error("invalid private event batch size");
    const projects = [];
    for (let i = 0; i < count; i += 1) projects.push(createProject(tx, { name: `retained-${i}` }));
    return projects;
  },
  "test.event.rollback": (tx) => {
    const id = tx.newId();
    tx.run("INSERT INTO projects(id,name,created_at) VALUES(?,?,?)", id, "must roll back", tx.now());
    tx.appendEvent("project.created", { type: "project", id }, { project_id: id });
    throw new Error("fixture rollback after state and event");
  },
};
export async function eventEndpoint(t, limits = {}) {
  const parent = join(homedir(), "Library", "Caches", "kairos"); mkdirSync(parent, { recursive: true });
  const support = mkdtempSync(join(parent, "ev-"));
  let store, hub, server, net, token, state = "ready", pageReads = 0; const clients = [];
  const socketPath = socketAddress(join(support, "event.sock"));
  async function stop() {
    hub?.close();
    for (const client of clients.splice(0)) { client.close(); await client.closed; }
    for (const connection of server?.connections ?? []) connection.socket.destroy();
    if (net?.listening) await new Promise((resolve, reject) => net.close((error) => error ? reject(error) : resolve()));
    if (store) { const old = store; store = null; await old.close({ keep: true }); }
  }
  async function start() {
    store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE, EVENT_QUERY_MODULE, new URL(import.meta.url).href] });
    pageReads = 0;
    const reader = { async query(name, params) {
      const value = await store.storage.query(name, params);
      if (name === "events.after") pageReads += 1;
      return value;
    } };
    hub = new EventHub({ reader, cursorScope: "private-event-fixture", trace() {}, limits: { pollMs: 0, ...limits } });
    const handlers = new HandlerRegistry();
    const setup = storageSetupSource(store.storage, { machineId: "private-event-fixture", gitPath: findProgram("git"), env: process.env });
    registerSetup(handlers, async () => setup);
    registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES), () => null);
    handlers.register("event.subscribe", (request, body) => {
      if (state !== "ready") failWith(ksp.kspError("E_NOT_READY", "event reader is not ready"));
      return hub.subscribe(request, server.of(request.socket), body);
    });
    token = randomBytes(32).toString("hex");
    server = new KspServer({ registry: ksp.kspRegistry(), handlers, kspToken: token, daemonEpoch: 1,
      daemonState: () => state, hostLink: () => "absent", runtimeToken: () => null,
      onInput() {}, onEvent() {}, onClose(connection) { hub.dropConnection(connection); },
      onResponseQueued(connection, type, body) { if (type === "event.subscribe") hub.activate(connection, body.subscription_id); },
      trace() {}, strictSends: true });
    net = createServer((socket) => server.accept(socket));
    await new Promise((resolve, reject) => { net.once("error", reject); net.listen(socketPath, resolve); });
  }
  t.after(async () => { try { await stop(); } finally { removeFolder(support); } });
  await start();
  return { get store() { return store; }, get hub() { return hub; }, get pageReads() { return pageReads; },
    async connect(capabilities = ["event.push"], role = "desktop") {
      const client = await ksp.KspClient.connect(socketPath, { strict: true }); clients.push(client);
      assertHello(await client.hello({ token, role, capabilities })); return client;
    },
    broadcastLegacyState(type, body) { server.broadcast(type, body); },
    state(value) { state = value; }, async restart() { await stop(); await start(); },
    async batch(count) { return store.run("test.event.batch", { count }); },
    async rollback() { return store.run("test.event.rollback", {}, { command_id: randomUUID() }); },
  };
}
function assertHello(result) { if (!result.ok) throw new Error(`private fixture hello refused: ${result.error.code}`); }
