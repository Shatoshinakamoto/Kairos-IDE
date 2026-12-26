// KAI-191 (M12 section 13): how Kairos talks to a cluster node. Every call is the system ssh with the
// user's own Host alias, BatchMode (never a prompt), and one shared connection per node.
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { offReason } from "@kairos/domain/platform-features";
import { NodeError } from "../errors.js";
import type { Runner, RunResult } from "../runner.js";

export const SSH = "/usr/bin/ssh";
/** A Host alias: the schema's NodeName. It never starts with a dash, so ssh cannot read it as an option. */
export const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const isNodeName = (value: unknown): value is string => typeof value === "string" && NODE_NAME.test(value);

/** Short on purpose: a Unix socket path may have 104 bytes, and ssh adds about 60 of its own. */
export const controlDir = (home: string = homedir()): string => join(home, ".cache", "kairos", "ssh");

/**
 * Throws a "refused" NodeError with the table's sentence where cluster nodes are switched off (KWB-18).
 * SECURITY: `kairos node run` and the other node commands start ssh in the command line's own process, so
 * kairosd's refusal does not reach them (CWE-602). On Windows SSH above would also name a folder that any
 * account may create, and a program put there would run (CWE-426).
 */
export function requireNodes(platform: string = process.platform): void {
  const off = offReason("nodes", platform);
  if (off !== null) throw new NodeError("refused", off);
}

/** Options for every ssh call; refused where nodes are switched off. `shared: false` gives the call its own connection (tunnels, terminals). */
export function sshOptions(options: { home?: string; shared?: boolean; connectTimeoutS?: number; platform?: string } = {}): string[] {
  requireNodes(options.platform);
  return [
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${options.connectTimeoutS ?? 10}`,
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    ...(options.shared === false
      ? ["-o", "ControlMaster=no", "-o", "ControlPath=none"]
      : ["-o", "ControlMaster=auto", "-o", `ControlPath=${join(controlDir(options.home), "%C")}`, "-o", "ControlPersist=60"]),
  ];
}

/** One word for the node's POSIX shell. */
export const shellQuote = (word: string): string => (/^[A-Za-z0-9_@%+:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

/** Full argv (without ssh itself) that runs `command`, one shell line, on the node. */
export function sshCommand(node: string, command: string, options: Parameters<typeof sshOptions>[0] & { tty?: boolean } = {}): string[] {
  if (!isNodeName(node)) throw new TypeError(`not a node name: ${JSON.stringify(node)}`);
  return [...sshOptions(options), options.tty === true ? "-tt" : "-T", node, "--", command];
}

/** Runs one shell line on the node. Exit code 255 is ssh's own failure: the node did not answer. */
export async function runOnNode(runner: Runner, node: string, command: string, options: { timeoutMs: number; home?: string }): Promise<RunResult & { unreachable: boolean }> {
  const argv = sshCommand(node, command, options.home === undefined ? {} : { home: options.home });
  mkdirSync(controlDir(options.home), { recursive: true, mode: 0o700 });
  const result = await runner(SSH, argv, { timeoutMs: options.timeoutMs });
  return { ...result, unreachable: result.timedOut || result.code === 255 || result.code === null };
}
