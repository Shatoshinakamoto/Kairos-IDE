// Canvas capability tokens (KAI-119, docs/modules/m19-canvas.md). A token is 32 random bytes
// (256 bits, base64url, 43 characters) bound to one canvas (task, key) and one use: `frame` (the
// sandboxed mockup page, 12 hours) or `browser` (the loopback editor page and its API, 7 days).
// Only SHA-256 hashes are stored, in tasks/<KEY>/canvas/<key>.tokens.json beside the session, so
// links survive a kairosd restart. kairosd is the only writer; a per-file mutex orders writes.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, open, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { replaceFile } from "@kairos/domain";

export type CanvasTokenKind = "frame" | "browser";
export type CanvasTokenRecord = { hash: string; kind: CanvasTokenKind; task_id: string; task_key: string; key: string; expires_at: number };

export const CANVAS_TOKEN_TTL_MS: Readonly<Record<CanvasTokenKind, number>> = Object.freeze({ frame: 12 * 3_600_000, browser: 7 * 24 * 3_600_000 });
/** Live tokens kept per canvas; the oldest go first. */
const MAX_PER_CANVAS = 200;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const KEY = /^[a-f0-9]{12}$/;
const TASK_KEY = /^[A-Za-z][A-Za-z0-9_-]*$/;

const hashOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

export class CanvasTokens {
  readonly #support: string;
  readonly #now: () => number;
  readonly #index = new Map<string, CanvasTokenRecord>();
  readonly #locks = new Map<string, Promise<void>>();
  #loaded: Promise<void> | null = null;

  constructor(support: string, now: () => number = Date.now) {
    this.#support = support;
    this.#now = now;
  }

  #file(taskKey: string, key: string): string {
    return join(this.#support, "tasks", taskKey, "canvas", `${key}.tokens.json`);
  }

  /** Reads every canvas's token file once; later changes go through this object. */
  #load(): Promise<void> {
    this.#loaded ??= (async () => {
      let tasks: string[] = [];
      try {
        tasks = await readdir(join(this.#support, "tasks"));
      } catch { /* no tasks folder yet */ }
      for (const task of tasks.filter((name) => TASK_KEY.test(name))) {
        let names: string[] = [];
        try {
          names = await readdir(join(this.#support, "tasks", task, "canvas"));
        } catch {
          continue;
        }
        for (const name of names.filter((n) => /^[a-f0-9]{12}\.tokens\.json$/.test(n))) {
          for (const record of await this.#read(join(this.#support, "tasks", task, "canvas", name))) this.#index.set(record.hash, record);
        }
      }
    })();
    return this.#loaded;
  }

  async #read(path: string): Promise<CanvasTokenRecord[]> {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8")) as { tokens?: unknown };
      if (!Array.isArray(parsed.tokens)) return [];
      return parsed.tokens.filter((t): t is CanvasTokenRecord => {
        const r = t as Record<string, unknown>;
        return typeof r === "object" && r !== null && typeof r["hash"] === "string" && /^[0-9a-f]{64}$/.test(r["hash"]) && (r["kind"] === "frame" || r["kind"] === "browser")
          && typeof r["task_id"] === "string" && typeof r["task_key"] === "string" && typeof r["key"] === "string" && KEY.test(r["key"]) && typeof r["expires_at"] === "number";
      });
    } catch {
      return [];
    }
  }

  async #withLock<T>(path: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(path) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((done) => (release = done));
    this.#locks.set(path, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.#locks.get(path) === next) this.#locks.delete(path);
    }
  }

  /** Issues a token for one canvas. The caller has checked that the session exists. */
  async issue(kind: CanvasTokenKind, task: { id: string; key: string }, key: string, ttlMs: number = CANVAS_TOKEN_TTL_MS[kind]): Promise<{ token: string; expires_at: number }> {
    if (!KEY.test(key) || !TASK_KEY.test(task.key)) throw new Error("bad canvas key or task key");
    await this.#load();
    const token = randomBytes(32).toString("base64url");
    const now = this.#now();
    const record: CanvasTokenRecord = { hash: hashOf(token), kind, task_id: task.id, task_key: task.key, key, expires_at: now + ttlMs };
    const path = this.#file(task.key, key);
    await this.#withLock(path, async () => {
      const kept = (await this.#read(path)).filter((r) => r.expires_at > now);
      kept.push(record);
      const dropped = kept.splice(0, Math.max(0, kept.length - MAX_PER_CANVAS));
      await writeAtomic(path, `${JSON.stringify({ tokens: kept }, null, 2)}\n`);
      for (const r of dropped) this.#index.delete(r.hash);
      // Expired records of this canvas leave the index too.
      for (const [hash, r] of this.#index) if (r.task_key === record.task_key && r.key === key && r.expires_at <= now) this.#index.delete(hash);
      this.#index.set(record.hash, record);
    });
    return { token, expires_at: record.expires_at };
  }

  /** The canvas a live token of `kind` names, or null. The stored hash is compared in constant time. */
  async verify(token: string, kind: CanvasTokenKind): Promise<CanvasTokenRecord | null> {
    if (!TOKEN.test(token)) return null;
    await this.#load();
    const hash = hashOf(token);
    const record = this.#index.get(hash);
    if (record === undefined) return null;
    if (!timingSafeEqual(Buffer.from(record.hash, "hex"), Buffer.from(hash, "hex"))) return null;
    if (record.kind !== kind || record.expires_at <= this.#now()) return null;
    return record;
  }
}

async function writeAtomic(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await replaceFile(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
