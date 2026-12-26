// M21 section 7 content transfer (KAI-193 L3). Content is addressed by sha256 and kept in M7's
// `<support>/artifacts/sha256/` store. `sync.blob.get` serves one chunk at a time, from the blob store
// or, for a large file this host holds only on disk, from that file once its bytes still hash to the
// name. A fetch assembles the chunks, checks the hash and size, and only then stores the blob.
// Files are placed with a temp file, fsync, and rename (master plan section 2.1 rule 3); the
// manifest is updated after that by the caller.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { openNoFollow } from "@kairos/context";
import { replaceFile } from "@kairos/domain";
import { BlobStore } from "@kairos/library";
import type { PeerHandle } from "../../remote/peer/contract.js";
import { BLOB_CHUNK_BYTES } from "./paths.js";

const DIGEST = /^[0-9a-f]{64}$/;

export interface BlobChunk {
  sha256: string;
  size: number;
  offset: number;
  length: number;
  data_base64: string;
  eof: boolean;
}

export class BlobUnavailable extends Error {
  readonly sha256: string;
  constructor(sha256: string, message: string) {
    super(message);
    this.sha256 = sha256;
  }
}

/** Streams a file's sha256 and size without holding it in memory. */
export async function hashFile(path: string): Promise<{ sha256: string; size: number; mtimeMs: number } | null> {
  let handle;
  try {
    handle = await openNoFollow(path, constants.O_RDONLY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EISDIR") return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1 << 20);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return { sha256: hash.digest("hex"), size: position, mtimeMs: Math.trunc(info.mtimeMs) };
  } finally {
    await handle.close();
  }
}

async function readWindow(path: string, offset: number, length: number): Promise<{ data: Buffer; size: number }> {
  const handle = await openNoFollow(path, constants.O_RDONLY);
  try {
    const size = (await handle.stat()).size;
    const data = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
    if (data.length > 0) await handle.read(data, 0, data.length, offset);
    return { data, size };
  } finally {
    await handle.close();
  }
}

/**
 * Renames a finished temp file over `path` when `guard` agrees; false means it did not agree. Windows refuses the
 * rename while another program has the file open, so it is tried again for a moment and `guard` is asked before
 * every try. SECURITY: an edit that lands while this waits is never overwritten (CWE-367).
 */
async function putInPlace(temp: string, path: string, guard?: () => Promise<boolean>): Promise<boolean> {
  let agreed = true;
  const ask = async (): Promise<boolean> => (agreed = guard === undefined || (await guard().catch(() => false)));
  if (!(await ask())) return false;
  try {
    await replaceFile(temp, path, { unchanged: ask });
  } catch (error) {
    if (agreed) throw error;
  }
  return agreed;
}

/**
 * Writes `bytes` at `path` through a temp file, fsync and rename. `guard`, when given, runs after the
 * temp file is durable and just before the rename: answering false drops the write (the temp file is
 * removed and the path is untouched) and the call answers null.
 */
export async function writeAtomic(path: string, bytes: Uint8Array, guard?: () => Promise<boolean>): Promise<{ size: number; mtimeMs: number } | null> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.kairos-sync-tmp`);
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  try {
    if (!(await putInPlace(temp, path, guard))) {
      await rm(temp, { force: true });
      return null;
    }
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  try {
    const dir = await open(dirname(path), constants.O_RDONLY);
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch {
    /* Directory fsync is best effort on filesystems that refuse it. */
  }
  const info = await lstat(path);
  return { size: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
}

export interface BlobSourceOptions {
  store: BlobStore;
  /** Disk files whose synced version is this content (from the manifest), for blobs not in the store. */
  diskCandidates: (sha256: string) => Promise<string[]>;
}

/** Serves `sync.blob.get` chunks. */
export class BlobSource {
  readonly #o: BlobSourceOptions;
  /** path -> the hash it had at this stat, so serving a large file chunk by chunk hashes it once. */
  readonly #verified = new Map<string, { sha256: string; size: number; mtimeMs: number }>();
  constructor(options: BlobSourceOptions) {
    this.#o = options;
  }

  async #locate(sha256: string): Promise<string | null> {
    const stored = this.#o.store.pathOf(sha256);
    const cachedStore = this.#verified.get(stored);
    if (cachedStore?.sha256 === sha256 && (await this.#same(stored, cachedStore))) return stored;
    if ((await this.#o.store.verify(sha256)) === "ok") {
      await this.#remember(stored, sha256);
      return stored;
    }
    for (const path of await this.#o.diskCandidates(sha256)) {
      const cached = this.#verified.get(path);
      if (cached?.sha256 === sha256 && (await this.#same(path, cached))) return path;
      const seen = await hashFile(path).catch(() => null);
      if (seen === null) continue;
      this.#keep(path, seen);
      if (seen.sha256 === sha256) return path;
    }
    return null;
  }

  async #same(path: string, cached: { size: number; mtimeMs: number }): Promise<boolean> {
    try {
      const info = await lstat(path);
      return info.isFile() && info.size === cached.size && Math.trunc(info.mtimeMs) === cached.mtimeMs;
    } catch {
      return false;
    }
  }

  async #remember(path: string, sha256: string): Promise<void> {
    try {
      const info = await lstat(path);
      this.#keep(path, { sha256, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) });
    } catch {
      /* gone meanwhile */
    }
  }

  #keep(path: string, entry: { sha256: string; size: number; mtimeMs: number }): void {
    this.#verified.delete(path);
    this.#verified.set(path, entry);
    if (this.#verified.size > 64) this.#verified.delete(this.#verified.keys().next().value as string);
  }

  async chunk(sha256: string, offset = 0, length = BLOB_CHUNK_BYTES): Promise<BlobChunk> {
    if (!DIGEST.test(sha256)) throw new BlobUnavailable(sha256, "sha256 must be 64 hex characters");
    const path = await this.#locate(sha256);
    if (path === null) throw new BlobUnavailable(sha256, "this host does not hold that content");
    const { data, size } = await readWindow(path, offset, Math.min(Math.max(1, length), BLOB_CHUNK_BYTES));
    return { sha256, size, offset, length: data.length, data_base64: data.toString("base64"), eof: offset + data.length >= size };
  }
}

/**
 * Fetches one blob from the given peers in order, chunk by chunk, verifies it, and puts it in the
 * store. Answers the stored path. A peer that fails or sends wrong bytes is skipped.
 */
export async function fetchBlob(store: BlobStore, peers: PeerHandle[], sha256: string, size: number, trace?: (event: string, detail: Record<string, unknown>) => void): Promise<string> {
  if ((await store.verify(sha256)) === "ok") return store.pathOf(sha256);
  let lastError = "no peer is connected";
  for (const peer of peers) {
    try {
      const parts: Buffer[] = [];
      let offset = 0;
      for (;;) {
        const chunk = await peer.request<BlobChunk>("sync.blob.get", { sha256, offset, length: BLOB_CHUNK_BYTES });
        const data = Buffer.from(chunk.data_base64, "base64");
        if (chunk.offset !== offset || data.length !== chunk.length) throw new Error("chunk does not match the request");
        parts.push(data);
        offset += data.length;
        if (chunk.eof || data.length === 0) break;
        if (offset > size) throw new Error("more bytes than the manifest's size");
      }
      const bytes = Buffer.concat(parts);
      const got = createHash("sha256").update(bytes).digest("hex");
      if (got !== sha256 || bytes.length !== size) throw new Error(`content hash ${got.slice(0, 12)} or size ${bytes.length} does not match`);
      return (await store.put(bytes)).path;
    } catch (error) {
      lastError = `${peer.label}: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
      trace?.("sync.files.fetch_failed", { sha256, peer: peer.hostId, message: lastError });
    }
  }
  throw new BlobUnavailable(sha256, lastError);
}

/**
 * R3 m3: fetches a blob straight into place at `path`, never whole in memory. Chunks stream into a
 * temp file beside the target while they are hashed; after the hash and size check the temp file is
 * fsynced and renamed (when `guard` agrees, as in writeAtomic). For large files, which the blob store
 * does not keep. Answers null when the guard refused; throws BlobUnavailable when no peer served it.
 */
export async function fetchToFile(peers: PeerHandle[], sha256: string, size: number, path: string, guard: () => Promise<boolean>, trace?: (event: string, detail: Record<string, unknown>) => void): Promise<{ size: number; mtimeMs: number } | null> {
  let lastError = "no peer is connected";
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  for (const peer of peers) {
    const temp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.kairos-sync-tmp`);
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    let placed = false;
    try {
      const hash = createHash("sha256");
      let offset = 0;
      for (;;) {
        const chunk = await peer.request<BlobChunk>("sync.blob.get", { sha256, offset, length: BLOB_CHUNK_BYTES });
        const data = Buffer.from(chunk.data_base64, "base64");
        if (chunk.offset !== offset || data.length !== chunk.length) throw new Error("chunk does not match the request");
        if (offset + data.length > size) throw new Error("more bytes than the manifest's size");
        hash.update(data);
        await handle.write(data, 0, data.length, offset);
        offset += data.length;
        if (chunk.eof || data.length === 0) break;
      }
      const got = hash.digest("hex");
      if (got !== sha256 || offset !== size) throw new Error(`content hash ${got.slice(0, 12)} or size ${offset} does not match`);
      await handle.sync();
      await handle.close();
      if (!(await putInPlace(temp, path, guard))) return null;
      placed = true;
      try {
        const dir = await open(dirname(path), constants.O_RDONLY);
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      } catch {
        /* Directory fsync is best effort. */
      }
      const info = await lstat(path);
      return { size: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
    } catch (error) {
      lastError = `${peer.label}: ${String((error as Error)?.message ?? error).slice(0, 200)}`;
      trace?.("sync.files.fetch_failed", { sha256, peer: peer.hostId, message: lastError });
    } finally {
      await handle.close().catch(() => {});
      if (!placed) await rm(temp, { force: true });
    }
  }
  throw new BlobUnavailable(sha256, lastError);
}

/** R3 m3: a temp file older than this is left from a crash; the scan removes it. */
export const ORPHAN_TEMP_MS = 10 * 60_000;
export const isSyncTemp = (name: string): boolean => name.endsWith(".kairos-sync-tmp");
