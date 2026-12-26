// Argument and socket-path guards shared by the fake pty hosts in this folder.
// KAI-194 incident: `process.argv[process.argv.indexOf(flag) + 1]` returns argv[0] (the
// node binary) when the flag is missing, so running a host fixture directly unlinked the
// Homebrew node binary and bound a socket in its place. These helpers refuse that.
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";

export function fixtureArg(flag, argv = process.argv) {
  const at = argv.indexOf(flag, 2);
  const value = at === -1 ? undefined : argv[at + 1];
  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error(`fixture: ${flag} <value> is required (fixtures are started by kairosd, not run directly)`);
  }
  return value;
}

// Resolves symlinks through the nearest existing ancestor, so /var and /private/var compare equal.
function realish(path) {
  let head = resolve(path);
  const tail = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) break;
    tail.unshift(head.slice(up.length + (up.endsWith(sep) ? 0 : 1)));
    head = up;
  }
  return resolve(realpathSync(head), ...tail);
}

const within = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

export function assertSafeEndpoint(endpoint, { execPath = process.execPath, tempRoot = tmpdir() } = {}) {
  // A named pipe is no file, so listening there replaces nothing. Only Windows has them, and only these names are Kairos's.
  if (process.platform === "win32" && /^\\\\\.\\pipe\\[\w-]*kairos[\w-]*$/i.test(endpoint)) return endpoint;
  const path = realish(endpoint);
  // The Node install prefix: <prefix>/bin/node, so two levels up. Windows: <prefix>\node.exe.
  const nodeInstall = process.platform === "win32" ? dirname(realish(execPath)) : dirname(dirname(realish(execPath)));
  if (within(path, nodeInstall) || within(path, dirname(realish(execPath)))) {
    throw new Error(`fixture: refusing socket ${endpoint}: it is inside the Node install ${nodeInstall}`);
  }
  const temp = realish(tempRoot);
  // Must sit inside a directory below the temp root (a fresh mkdtemp dir), never the root itself.
  if (!within(dirname(path), temp) || dirname(path) === temp) {
    throw new Error(`fixture: refusing socket ${endpoint}: it must live under a fresh mkdtemp directory in ${temp}`);
  }
  return endpoint;
}

export function fixtureEndpoint(argv = process.argv, options) {
  return assertSafeEndpoint(fixtureArg("--endpoint", argv), options);
}
