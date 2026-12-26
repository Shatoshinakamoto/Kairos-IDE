// KAI-110 lane 1: the single write path for `<support>/projects/<project_id>/development.json`,
// ported from Focus Queue's DevelopmentProcessStore (DevelopmentProcess.swift). kairosd is the only
// writer. Every write is a read-modify-write under a per-file lock, then an atomic rename with mode
// 0600; the project folder is created 0700 when missing. A symlinked folder or file is refused,
// a malformed file throws and is never overwritten, and a mutation that changes nothing writes
// nothing (unless the file did not exist yet).
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { replaceFile } from "@kairos/domain";
import { assertId, openNoFollow } from "@kairos/context";
import {
  DEVELOPMENT_FILE_NAME,
  defaultDevelopmentProcess,
  encodeDevelopmentProcess,
  parseDevelopmentProcess,
  projectTaskKeys,
  type DevelopmentProcess,
} from "@kairos/domain/development";

export interface DevelopmentStore {
  /** `<support>/projects/<id>`. */
  projectDir(projectId: string): string;
  /**
   * null when no file. A malformed file throws DevelopmentProcessError("malformed_file"). Task keys
   * come back projected onto current keys (KAI-156 lane F, `keyAliases`).
   */
  load(projectId: string): Promise<DevelopmentProcess | null>;
  /** KAI-156 lane F: former key -> current key (uppercase) for the project's rekeyed tasks; empty without a source. */
  keyAliases(projectId: string): Promise<ReadonlyMap<string, string>>;
  /** Locked read-modify-write. Missing file starts from the default process (enabled, planning). */
  mutate(projectId: string, body: (p: DevelopmentProcess) => void | Promise<void>): Promise<DevelopmentProcess>;
}

/** kairosd's own store: `mutateQuiet` lets `development.mutate` append its event in the receipt commit instead. */
export interface DevelopmentStoreInternal extends DevelopmentStore {
  /** As `mutate`, but never calls `written`; the caller reports the write itself. */
  mutateQuiet(projectId: string, body: (p: DevelopmentProcess) => void | Promise<void>, options?: DevelopmentMutateOptions): Promise<DevelopmentWriteResult>;
}

/**
 * KAI-110 lane 5 (Focus Queue import): `keepUpdatedAt` writes the body's own `updatedAt` instead of
 * stamping now (an import keeps Focus Queue's), and `after` runs inside the lock once the write is
 * decided, written or not (the import's database command), so no reconcile sees the file without it.
 */
export interface DevelopmentMutateOptions {
  keepUpdatedAt?: boolean;
  after?: (result: DevelopmentWriteResult) => Promise<void>;
}

export type DevelopmentWriteResult = { process: DevelopmentProcess; written: boolean; created: boolean };

/** Thrown when the project folder or development.json is a symlink (Focus Queue: "storage is redirected"). */
export class DevelopmentStorageRedirected extends Error {
  constructor() {
    super("Development process storage is redirected.");
    this.name = "DevelopmentStorageRedirected";
  }
}

export type DevelopmentWrite = { projectId: string; process: DevelopmentProcess; created: boolean };

export interface DevelopmentStoreOptions {
  support: string;
  /** Called after every write that changed bytes, still inside the lock (the `development.updated` event). */
  written?: (write: DevelopmentWrite) => void | Promise<void>;
  now?: () => string;
  /**
   * KAI-156 lane F: a project's former task keys and the current key each names (task_key_aliases).
   * development.json is outside the rekey's database transaction, so it may keep old keys; every
   * load projects them onto current keys, and a read-modify-write that changes nothing else writes
   * nothing, so the file keeps its bytes until a real change (which then stores current keys).
   */
  keyAliases?: (projectId: string) => Promise<ReadonlyMap<string, string>>;
}

/** KAI-156 lane F: `keyAliases` read from storage (`development.key_aliases`). */
export function storageKeyAliases(storage: { query<T = unknown>(name: string, params?: unknown): Promise<T> }): (projectId: string) => Promise<ReadonlyMap<string, string>> {
  return async (projectId) => new Map((await storage.query<{ alias: string; key: string }[]>("development.key_aliases", { project_id: projectId })).map((r) => [r.alias, r.key]));
}

/** Returns whether the path exists; throws DevelopmentStorageRedirected for a symlink. */
export async function checkNotLink(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new DevelopmentStorageRedirected();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Reads a file without following a final symlink; a missing file reads as null. */
export async function readText(path: string): Promise<string | null> {
  let handle;
  try {
    handle = await openNoFollow(path, constants.O_RDONLY);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new DevelopmentStorageRedirected();
    throw error;
  }
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * Atomic owner-only write: an O_EXCL 0600 temp file beside the target, fsync, then rename.
 * @param was the text the caller read before, for a file that others write too: an edit of theirs that lands while
 *   Windows keeps the file busy is not overwritten, and this throws (CWE-367)
 */
export async function writeOwnerOnly(file: string, text: string, was?: string | null): Promise<void> {
  const temp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.chmod(0o600);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  try {
    await replaceFile(temp, file, was === undefined ? {} : { unchanged: async () => (await readText(file)) === was });
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export function createDevelopmentStore(options: DevelopmentStoreOptions): DevelopmentStoreInternal {
  const now = options.now ?? (() => new Date().toISOString());
  const locks = new Map<string, Promise<void>>();
  async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    locks.set(key, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(key) === next) locks.delete(key);
    }
  }

  const projectDir = (projectId: string): string => {
    assertId("project", projectId);
    return join(options.support, "projects", projectId);
  };
  const filePath = (projectId: string): string => join(projectDir(projectId), DEVELOPMENT_FILE_NAME);
  const noAliases: ReadonlyMap<string, string> = new Map();
  const keyAliases = async (projectId: string): Promise<ReadonlyMap<string, string>> => (options.keyAliases === undefined ? noAliases : await options.keyAliases(projectId));

  /** Refuses a symlinked `projects/`, project folder or file. */
  async function validated(projectId: string): Promise<string> {
    const dir = projectDir(projectId);
    await checkNotLink(join(options.support, "projects"));
    await checkNotLink(dir);
    const file = join(dir, DEVELOPMENT_FILE_NAME);
    await checkNotLink(file);
    return file;
  }

  function mutateQuiet(projectId: string, body: (p: DevelopmentProcess) => void | Promise<void>, options: DevelopmentMutateOptions = {}): Promise<DevelopmentWriteResult> {
    const file = filePath(projectId);
    return withLock(file, async () => {
      await validated(projectId);
      const text = await readText(file);
      const existed = text !== null;
      // A malformed file throws here and is never overwritten.
      const process = existed ? parseDevelopmentProcess(text, { now: now() }) : defaultDevelopmentProcess(now());
      // KAI-156 lane F: the body sees current keys; projecting alone is not a change worth a write.
      if (existed) projectTaskKeys(process, await keyAliases(projectId));
      const before = encodeDevelopmentProcess(process);
      await body(process);
      let result: DevelopmentWriteResult;
      if (existed && encodeDevelopmentProcess(process) === before) {
        result = { process, written: false, created: false };
      } else {
        if (options.keepUpdatedAt !== true) process.updatedAt = now(); // KAI-110 lane 5: an import keeps Focus Queue's
        await mkdir(projectDir(projectId), { recursive: true, mode: 0o700 });
        await validated(projectId);
        await writeOwnerOnly(file, encodeDevelopmentProcess(process));
        result = { process, written: true, created: !existed };
      }
      await options.after?.(result); // KAI-110 lane 5
      return result;
    });
  }

  return {
    projectDir,
    async load(projectId) {
      const file = await validated(projectId);
      const text = await readText(file);
      if (text === null) return null;
      const process = parseDevelopmentProcess(text, { now: now() });
      projectTaskKeys(process, await keyAliases(projectId));
      return process;
    },
    keyAliases,
    async mutate(projectId, body) {
      const result = await mutateQuiet(projectId, body);
      if (result.written) await options.written?.({ projectId, process: result.process, created: result.created });
      return result.process;
    },
    mutateQuiet,
  };
}
