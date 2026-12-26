// M15-C2, static half: zero terminal byte types (Uint8Array, ArrayBuffer,
// Buffer) in React state or props anywhere under src/renderer. Terminal bytes
// travel on the MessagePort and into the ClientBinding; React holds notices
// and view models only.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../src/renderer/", import.meta.url));

function* sources(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* sources(path);
    else if (/\.(ts|tsx)$/.test(entry)) yield path;
  }
}

const FORBIDDEN = [
  /useState<[^>]*(Uint8Array|ArrayBuffer|Buffer)\b/,
  /useState\(\s*(new (Uint8Array|ArrayBuffer|Buffer)\b|.*\.buffer\b)/,
  /useRef<[^>]*(Uint8Array|ArrayBuffer|Buffer)\b/,
  /interface\s+\w*Props[\s\S]{0,400}(Uint8Array|ArrayBuffer|Buffer)\b/,
];

test("no terminal byte types in React state or props (M15-C2 static check)", () => {
  const offenders = [];
  let read = 0; // A folder that is not found, or an empty one, must not pass.
  for (const path of sources(root)) {
    read += 1;
    const text = readFileSync(path, "utf8");
    for (const pattern of FORBIDDEN) {
      if (pattern.test(text)) offenders.push(`${path}: ${pattern}`);
    }
  }
  assert.deepEqual(offenders, []);
  assert.ok(read > 100, `only ${read} files read`);
});
