// Real authenticated KSP + real storage for focused setup tests. This is not a
// daemon/native-terminal acceptance harness and never seeds project/task rows.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { storageIdentity } from "../dist/identity/index.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { KspServer } from "../dist/ksp/server.js";
import { STORAGE_CODES } from "@kairos/storage";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { kspAddress, prepareAddresses } from "../../../conformance/lib/system.mjs";

export async function setupEndpoint(t, { runtimeToken = () => null } = {}) {
  const parent = join(homedir(), "Library", "Caches", "kairos"); mkdirSync(parent, { recursive: true });
  const support = mkdtempSync(join(parent, "su-"));
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let state = "ready"; let server; let net; const clients = []; const traces = [];
  t.after(async () => {
    for (const client of clients) client.close();
    for (const connection of server?.connections ?? []) connection.socket.destroy();
    if (net?.listening) await new Promise((resolve, reject) => net.close((error) => error ? reject(error) : resolve()));
    await store.close({ keep: true }); rmSync(support, { recursive: true, force: true });
  });
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString("hex"); writeFileSync(join(support, "run", "ksp.token"), token, { mode: 0o600 });
  const handlers = new HandlerRegistry();
  const source = storageSetupSource(store.storage, { machineId: "setup-wire", gitPath: "/usr/bin/git", env: process.env, support });
  registerSetup(handlers, async () => source);
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES), () => null);
  server = new KspServer({ registry: ksp.kspRegistry(), handlers, kspToken: token, daemonEpoch: 1, daemonState: () => state,
    hostLink: () => "absent", runtimeToken, onInput() {}, onEvent() {}, onClose() {},
    trace: (event, fields) => traces.push({ event, ...fields }), strictSends: true });
  net = createServer((socket) => server.accept(socket));
  prepareAddresses(support);
  const socket = kspAddress(support);
  await new Promise((resolve, reject) => { net.once("error", reject); net.listen(socket, resolve); });
  const connect = async (hello = {}) => {
    const client = await ksp.KspClient.connect(socket, { strict: true }); clients.push(client);
    const answer = await client.hello({ token, role: "cli", capabilities: [], ...hello });
    return { client, hello: answer };
  };
  return { support, store, connect, traces, clients, state: (value) => { state = value; } };
}
