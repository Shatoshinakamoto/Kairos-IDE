// npm installs a program on Windows as a .cmd file. Node refuses to start one without
// a shell, and cmd.exe would read the arguments again, so a prompt could run something.
// kairosd therefore starts the program the file names. The terminal host does the same
// for agent terminals (services/kairos-pty/rust/src/win_command.rs).
import { existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";

/**
 * What a .cmd file of npm or of Kairos itself starts, relative to its own folder; null for any other batch
 * file. Kairos' own files name their folder `%here%`, which ends with a backslash: `"%here%..\node\bin\node.exe"`.
 */
export function parseNpmShim(text: string): { node: boolean; target: string } | null {
  const line = text.split(/\r?\n/).findLast((l) => l.includes("%*"));
  if (line === undefined) return null;
  const quoted = line.split('"').filter((_, index) => index % 2 === 1);
  const target = quoted.map((part) => /^%(?:~dp0\\?|dp0%\\|here%)(.+)$/.exec(part)?.[1]).findLast((part) => part !== undefined);
  if (target === undefined || target.includes("%")) return null;
  if (line.includes("%_prog%") || quoted.some((part) => part.toLowerCase().endsWith("node.exe"))) return /node/i.test(text) ? { node: true, target } : null;
  return { node: false, target };
}

export interface DirectCommandSeams {
  platform?: NodeJS.Platform;
  read?: (path: string) => string;
  exists?: (path: string) => boolean;
  node?: string;
}

/** `argv` with a .cmd file replaced by the program behind it. Unchanged on other systems and for any other program. */
export function directCommand(argv: readonly string[], { platform = process.platform, read = (path) => readFileSync(path, "utf8"), exists = existsSync, node = process.execPath }: DirectCommandSeams = {}): string[] {
  const [program, ...rest] = argv;
  if (platform !== "win32" || program === undefined || !/\.(?:cmd|bat)$/i.test(program)) return [...argv];
  const shim = parseNpmShim(read(program));
  if (shim === null) throw new Error(`${program} is a batch file Kairos cannot start safely; install the program itself`);
  const folder = win32.dirname(program);
  const target = win32.join(folder, shim.target);
  if (!shim.node) return [target, ...rest];
  const beside = win32.join(folder, "node.exe");
  return [exists(beside) ? beside : node, target, ...rest];
}
