#!/usr/bin/env node
// Stand-in for the desktop UI in kill-matrix rows (KAI-010 prep). It holds a
// KSP connection the way the app does, and reconnects every 250 ms when the
// coordinator goes away. SC6 itself is measured by the Tauri UI-kill harness
// (apps/desktop/test/live/m15-uikill-reconnect.mjs, KAI-062).
//   SIGUSR1  closes the terminal view (drops the connection, stays alive)
//   SIGTERM  graceful quit
// A crash is the harness sending SIGABRT.
import { connect, helloBody, readToken } from "./ksp-client.mjs";
import { kspAddress } from "../../lib/system.mjs";

const support = process.argv[process.argv.indexOf("--support") + 1];
const path = kspAddress(support); // kairosd is ready before this stub starts, so the name is there on Windows too.
let client = null;
let viewOpen = true;

async function attach() {
  while (viewOpen) {
    try {
      const c = await connect(path, { timeoutMs: 2_000 });
      const res = await c.request("hello", helloBody(readToken(support), { role: "desktop" }));
      if (!res.ok) throw new Error(res.error.code);
      client = c;
      process.stdout.write(`${JSON.stringify({ event: "attached", daemon_epoch: res.body.daemon_epoch, at: Date.now() })}\n`);
      await c.closed;
      client = null;
    } catch {
      // Coordinator not reachable; retry.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

// Windows has no SIGUSR1, and Node refuses to listen for it there.
if (process.platform !== "win32") process.on("SIGUSR1", () => {
  viewOpen = false;
  client?.close();
});
process.on("SIGTERM", () => {
  viewOpen = false;
  client?.close();
  process.exit(0);
});
setInterval(() => {}, 60_000);
attach();
