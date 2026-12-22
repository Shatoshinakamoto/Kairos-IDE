// A throwaway kairosd plus Rust PTY host for live 1.9a app runs (KAI-056).
// Never touches the installed kairosd: the support folder, the plists, and a
// copy of the host binary live under --root, and both units carry test labels
// (io.github.shatoshinakamoto.kairos-fork.test-kai056.<tag>.*), so nothing loads at login.
// The host runs --model process with kairos-term as its model, so attaches get
// real snapshots (M15-C1); --model none matches a Phase 1 default host.
//
//   node apps/desktop/test/live/throwaway-kairosd.mjs up --root <dir> [--tag t] [--model process|none] --host-bin <kairos-pty> [--model-entry <main.mjs>]
// --model-entry runs kairos-term from a staged copy (KAI-091 QA stages it under
// ~/Library/Caches: a launchd host reading the model from ~/Documents can stall on TCC).
//   node apps/desktop/test/live/throwaway-kairosd.mjs down --root <dir>
//
// `up` prints {support, labels}; point the app at it with KAIROS_SUPPORT=<support>.
// `down` boots both units out and deletes --root. Build first (tsc -b), so
// services/kairosd/dist and services/kairos-term/dist exist.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ServicePair, TEST_LABEL_ROOT, bootout, launchctl, plist, stageKairosd } from "../../../../conformance/survival/launchd.mjs";
import { ksp } from "@kairos/ksp";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { root: { type: "string" }, tag: { type: "string", default: "live" }, model: { type: "string", default: "process" }, "host-bin": { type: "string" }, "model-entry": { type: "string" } },
});
const [verb] = positionals;
if (!values.root || !["up", "down"].includes(verb ?? "")) {
  console.error("usage: throwaway-kairosd.mjs up|down --root <dir> [--tag t] [--model process|none] [--host-bin <kairos-pty>]");
  process.exit(2);
}
const root = resolve(values.root);
// Refuse anything that is not a scratch folder, so `down` can never delete real data.
if (!/\/(scratchpad|tmp)\//.test(`${root}/`) || !/kai(0(56|62|89|91|95)|110)/.test(root)) {
  console.error(`refusing --root ${root}: it must be under a scratchpad or tmp folder and name kai056, kai062, kai089, kai091, kai095, or kai110`);
  process.exit(2);
}
const statePath = join(root, "throwaway.json");

/** ServicePair with the host's terminal model as a process (kairos-term), as the CLI runtime runs it. */
class ModelPair extends ServicePair {
  constructor(options, modelEntry) {
    super(options);
    this.modelEntry = modelEntry;
  }
  install() {
    if (this.model !== "process") return super.install();
    const logs = join(this.support, "logs");
    mkdirSync(logs, { recursive: true, mode: 0o700 });
    mkdirSync(join(this.support, "run"), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.root, "bin"), { recursive: true });
    copyFileSync(this.sourceHostBin, this.hostBin);
    chmodSync(this.hostBin, 0o755);
    writeFileSync(this.files.host, plist({
      label: this.labels.host,
      args: [this.hostBin, "--endpoint", join(this.support, "run", "pty.sock"), "--token-file", join(this.support, "run", "pty.token"),
        "--model", "process", "--model-entry", this.modelEntry, "--node-path", this.nodePath, "--log-file", join(logs, "kairos-pty.log")],
      runAtLoad: false,
      keepAlive: false,
      stderr: join(logs, "kairos-pty.stderr.log"),
    }));
    this.writeKairosdPlist();
    this.installed = true;
    for (const unit of ["host", "kairosd"]) {
      const boot = launchctl(["bootstrap", `gui/${process.getuid()}`, this.files[unit]]);
      if (boot.status !== 0) throw new Error(`launchctl bootstrap ${this.labels[unit]} failed: ${(boot.stderr || boot.stdout).trim()}`);
    }
  }
}

async function waitReady(support, ms = 30_000) {
  const end = Date.now() + ms;
  let last = "";
  while (Date.now() < end) {
    try {
      const token = readFileSync(join(support, "run", "ksp.token"), "utf8").trim();
      const client = await ksp.KspClient.connect(join(support, "run", "ksp.sock"), { timeoutMs: 2_000 });
      const hello = await client.hello({ token, role: "desktop", capabilities: [], client: { name: "kai-056-throwaway", version: "0" } });
      client.close();
      if (hello.ok && hello.body.daemon_state === "ready") return hello.body;
      last = hello.ok ? hello.body.daemon_state : hello.error.code;
    } catch (error) { last = error.message; }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`throwaway kairosd not ready within ${ms} ms (${last})`);
}

if (verb === "up") {
  const hostBin = values["host-bin"] ?? process.env.KAIROS_PTY_BIN;
  if (!hostBin || !existsSync(hostBin)) { console.error("--host-bin (or KAIROS_PTY_BIN) must name a built kairos-pty"); process.exit(2); }
  const modelEntry = values["model-entry"] ? resolve(values["model-entry"]) : join(repo, "services", "kairos-term", "main.mjs");
  for (const built of [join(repo, "services", "kairosd", "dist", "main.js"), modelEntry]) {
    if (!existsSync(built)) { console.error(`missing build output ${built}; run tsc -b first`); process.exit(2); }
  }
  mkdirSync(root, { recursive: true });
  const kairosdMain = stageKairosd(repo, join(root, "kd"));
  const pair = new ModelPair({ root, prefix: `${TEST_LABEL_ROOT}kai056`, tag: values.tag, hostBin, kairosdMain, model: values.model }, modelEntry);
  writeFileSync(statePath, JSON.stringify({ labels: pair.labels, support: pair.support }, null, 2));
  pair.install();
  const hello = await waitReady(pair.support);
  console.log(JSON.stringify({ support: pair.support, labels: pair.labels, model: values.model, daemon_epoch: hello.daemon_epoch }));
} else {
  if (!existsSync(statePath)) { console.error(`no ${statePath}; nothing to remove`); process.exit(1); }
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const labels = Object.values(state.labels);
  if (labels.some((label) => !label.startsWith(`${TEST_LABEL_ROOT}kai056.`))) { console.error("refusing non-test labels"); process.exit(2); }
  const left = bootout(labels);
  if (left.length) { console.error(`still loaded: ${left.join(", ")}`); process.exit(1); }
  rmSync(root, { recursive: true, force: true });
  console.log(JSON.stringify({ removed: root, labels }));
}
