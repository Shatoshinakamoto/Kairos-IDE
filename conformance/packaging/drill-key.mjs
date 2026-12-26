// The drill-only update-signing key (M13 section 4 "Secrets", M13-C6;
// KAI-081). The key pair lives in the login Keychain as two generic passwords.
// The private key never reaches a command line, stdout, a log, an evidence file,
// the repo, or shell history: `tauri signer generate` writes it into a 0700
// temporary folder that is removed at once, and it enters the Keychain through
// `security -i` on stdin. Release builds never trust this key; only drill builds
// get its public key, through `tauri build --config` (package-mac.mjs --drill).
//
// Usage: node conformance/packaging/drill-key.mjs ensure|pubkey|status
//   ensure  creates the pair once; prints only {"created": bool}
//   pubkey  prints the public key (public by design)
//   status  prints whether both items exist
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { IDENTITY } from "../../scripts/fork-identity.mjs";

export const SERVICE_PRIVATE = `${IDENTITY.identifier}.update-drill.private`;
export const SERVICE_PUBLIC = `${IDENTITY.identifier}.update-drill.public`;
const ACCOUNT = "kairos-update-drill";
const desktopDir = new URL("../../apps/desktop/", import.meta.url);

function find(service) {
  const result = spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-a", ACCOUNT, "-w"], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** Stores a value through `security -i` so it never appears in argv. */
function store(service, value) {
  if (!/^[A-Za-z0-9+/=]+$/.test(value)) throw new Error(`refusing to store a value outside base64 for ${service}`);
  const result = spawnSync("/usr/bin/security", ["-i"], { input: `add-generic-password -U -s ${service} -a ${ACCOUNT} -w ${value}\n`, encoding: "utf8" });
  if (result.status !== 0 || find(service) !== value) throw new Error(`could not store ${service} in the login Keychain (security exit ${result.status})`);
}

export function status() {
  return { private: find(SERVICE_PRIVATE) !== null, public: find(SERVICE_PUBLIC) !== null };
}

export function ensure() {
  const now = status();
  if (now.private && now.public) return { created: false };
  const dir = mkdtempSync(join(tmpdir(), "kairos-drill-key-"));
  try {
    const key = join(dir, "drill.key");
    // --ci: no prompt and an empty key password; the Keychain is the protection.
    execFileSync("pnpm", ["exec", "tauri", "signer", "generate", "--ci", "-w", key], { cwd: desktopDir, stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, CI: "true" } });
    store(SERVICE_PRIVATE, readFileSync(key, "utf8").trim());
    store(SERVICE_PUBLIC, readFileSync(`${key}.pub`, "utf8").trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { created: true };
}

export function publicKey() {
  const value = find(SERVICE_PUBLIC);
  if (!value) throw new Error("no drill update key; run: node conformance/packaging/drill-key.mjs ensure");
  return value;
}

/** For package-mac.mjs only: the child-process environment tauri build signs with. */
export function signingEnv() {
  const value = find(SERVICE_PRIVATE);
  if (!value) throw new Error("no drill update key; run: node conformance/packaging/drill-key.mjs ensure");
  return { TAURI_SIGNING_PRIVATE_KEY: value, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  const result = command === "ensure" ? ensure() : command === "pubkey" ? { pubkey: publicKey() } : command === "status" ? status() : null;
  if (!result) {
    console.error("usage: drill-key.mjs ensure|pubkey|status");
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
