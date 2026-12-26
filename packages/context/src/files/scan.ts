// Read-only scan of the central context files. It opens files for reading only, never
// follows a symlink, and never writes: a rescan cannot change an authored byte.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { openNoFollow } from "../open-no-follow.js";
import { classifyPath, type LayoutEntry } from "./layout.js";

/** Largest JSON file read whole to check that it parses. Larger files are flagged, not parsed. */
export const JSON_PARSE_LIMIT_BYTES = 8 * 1024 * 1024;
const SCAN_ROOTS = ["user", "projects", "tasks"] as const;
const HASH_CONCURRENCY = 16;

export interface Observation {
  entry: LayoutEntry;
  sha256: string;
  bytes: number;
  /** True when the last byte is LF, or the file is empty. */
  endsWithNewline: boolean;
  /** True when the file ends inside a multi-byte UTF-8 sequence. */
  truncatedUtf8: boolean;
  /** For `.json` files: whether the whole file parses. Null for Markdown. */
  jsonParses: boolean | null;
  /**
   * Scope files (`data.md`) only: the fact lines (`- <fact>`, M6 section 6), in file order, from the
   * same read as the hash, without the "- " prefix. Null for every other kind. Feeds `scoped_data`.
   */
  facts: string[] | null;
}

/** M6 section 6 eligible lines: `- ` then at least one character, after a trailing CR is removed. */
export function factLines(text: string): string[] {
  const facts: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.length > 2 && line.startsWith("- ")) facts.push(line.slice(2));
  }
  return facts;
}

export interface ScanResult {
  observations: Map<string, Observation>;
  /** Paths skipped because they are symlinks or other non-regular files. */
  skipped: string[];
}

function endsInsideUtf8Sequence(tail: Buffer): boolean {
  // Walk back over at most 3 continuation bytes to the lead byte and compare the expected length.
  let continuation = 0;
  for (let i = tail.length - 1; i >= 0 && continuation < 4; i--) {
    const byte = tail[i]!;
    if ((byte & 0xc0) === 0x80) {
      continuation++;
      continue;
    }
    const expected = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return expected > continuation + 1;
  }
  return false;
}

async function observe(absolute: string, entry: LayoutEntry, _walkedSize: number): Promise<Observation> {
  const hash = createHash("sha256");
  // Size and hash come from the same read. The walk's size can predate a write that lands before this
  // read, and a row with a new hash but the old size never heals: later rescans see an unchanged hash.
  let size = 0;
  let last = 0;
  let tail = Buffer.alloc(0);
  const keep: Buffer[] | null = entry.kind === "data" ? [] : null;
  const source = await openNoFollow(absolute, constants.O_RDONLY);
  try {
    for await (const chunk of source.createReadStream({ autoClose: false })) {
      const buffer = chunk as Buffer;
      hash.update(buffer);
      size += buffer.length;
      last = buffer[buffer.length - 1] ?? last;
      tail = Buffer.concat([tail, buffer]).subarray(-4);
      keep?.push(buffer);
    }
  } finally {
    await source.close();
  }
  let jsonParses: boolean | null = null;
  if (entry.path.endsWith(".json")) {
    if (size > JSON_PARSE_LIMIT_BYTES) {
      jsonParses = false;
    } else {
      const handle = await openNoFollow(absolute, constants.O_RDONLY);
      try {
        const text = await handle.readFile("utf8");
        try {
          JSON.parse(text);
          jsonParses = true;
        } catch {
          jsonParses = false;
        }
      } finally {
        await handle.close();
      }
    }
  }
  return {
    entry,
    sha256: hash.digest("hex"),
    bytes: size,
    endsWithNewline: size === 0 || last === 0x0a,
    truncatedUtf8: endsInsideUtf8Sequence(tail),
    jsonParses,
    facts: keep === null ? null : factLines(Buffer.concat(keep).toString("utf8")),
  };
}

async function walk(support: string, relative: string, found: { path: string; size: number }[], skipped: string[]): Promise<void> {
  let names;
  try {
    names = await readdir(join(support, ...relative.split("/")), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  for (const dirent of names) {
    const child = `${relative}/${dirent.name}`;
    if (dirent.isSymbolicLink()) {
      skipped.push(child);
    } else if (dirent.isDirectory()) {
      await walk(support, child, found, skipped);
    } else if (dirent.isFile()) {
      const info = await lstat(join(support, ...child.split("/")));
      found.push({ path: child, size: info.size });
    } else {
      skipped.push(child);
    }
  }
}

export async function scanContextFiles(support: string): Promise<ScanResult> {
  const found: { path: string; size: number }[] = [];
  const skipped: string[] = [];
  for (const root of SCAN_ROOTS) {
    await walk(support, root, found, skipped);
  }
  found.sort((a, b) => (a.path < b.path ? -1 : 1));
  const observations = new Map<string, Observation>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < found.length) {
      const item = found[next++]!;
      const entry = classifyPath(item.path);
      if (!entry) {
        continue;
      }
      try {
        observations.set(item.path, await observe(join(support, ...item.path.split("/")), entry, item.size));
      } catch (error) {
        // A file that vanished or became a symlink between the walk and the read is a race, not an error.
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          continue;
        }
        if (code === "ELOOP") {
          skipped.push(item.path);
          continue;
        }
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: HASH_CONCURRENCY }, worker));
  return { observations, skipped: skipped.sort() };
}
