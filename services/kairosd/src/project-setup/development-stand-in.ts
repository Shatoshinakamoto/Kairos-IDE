// KAI-110 lane 3: a stand-in for lane 1's `DevelopmentStore` (services/kairosd/src/development/store.ts),
// behind the same signature, so the project wizard can write an enabled development.json before
// lane 1 lands. Integration swaps `standInDevelopmentStore` for lane 1's store; nothing else changes.
//
// It follows the spec's storage rules (kai-110-spec.md "Storage"): a locked read-modify-write, an
// atomic rename at mode 0600 in a 0700 directory, a symlinked file or directory refused, a
// malformed file thrown and never overwritten, and a no-op write skipped unless the file is new.
import { lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { replaceFile } from "@kairos/domain";
import { DEVELOPMENT_FILE_NAME, DEVELOPMENT_SCHEMA_VERSION, type DevelopmentProcess } from "@kairos/domain/development";

/** Lane 1's interface, restated (kai-110-spec.md "Shared kairosd interface"). */
export interface DevelopmentStore {
  projectDir(projectId: string): string;
  load(projectId: string): Promise<DevelopmentProcess | null>;
  mutate(projectId: string, body: (p: DevelopmentProcess) => void | Promise<void>): Promise<DevelopmentProcess>;
}

/** Focus Queue's `DevelopmentProcess()` default: enabled, in Planning, nothing recorded yet. */
export function defaultDevelopmentProcess(now: Date): DevelopmentProcess {
  return { schemaVersion: DEVELOPMENT_SCHEMA_VERSION, enabled: true, currentPhase: "planning", steps: {}, modules: [], links: {}, dependencies: {}, contracts: {}, updatedAt: now.toISOString() };
}

async function isSymlink(path: string): Promise<boolean> {
  try { return (await lstat(path)).isSymbolicLink(); } catch { return false; }
}

export function standInDevelopmentStore(options: { support: string; now?: () => Date }): DevelopmentStore {
  const now = options.now ?? (() => new Date());
  const locks = new Map<string, Promise<void>>();
  const projectDir = (projectId: string) => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(projectId)) throw new Error("project_id is not a safe folder name");
    return join(options.support, "projects", projectId);
  };
  async function read(file: string): Promise<DevelopmentProcess | null> {
    let text: string;
    try { text = await readFile(file, "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const parsed = JSON.parse(text) as unknown; // malformed throws, and the file is left as is
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${DEVELOPMENT_FILE_NAME} is not a JSON object`);
    const p = parsed as Partial<DevelopmentProcess>;
    // Lenient read: every field is optional, as in Focus Queue's init(from:).
    return { ...defaultDevelopmentProcess(now()), enabled: false, ...p } as DevelopmentProcess;
  }
  return {
    projectDir,
    async load(projectId) {
      return read(join(projectDir(projectId), DEVELOPMENT_FILE_NAME));
    },
    async mutate(projectId, body) {
      const dir = projectDir(projectId);
      const file = join(dir, DEVELOPMENT_FILE_NAME);
      const previous = locks.get(file) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((resolve) => { release = resolve; });
      locks.set(file, mine);
      await previous;
      try {
        if (await isSymlink(join(options.support, "projects")) || await isSymlink(dir) || await isSymlink(file)) {
          throw new Error("Development process storage is redirected.");
        }
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const existing = await read(file);
        const process = existing ?? defaultDevelopmentProcess(now());
        const before = JSON.stringify(process);
        await body(process);
        if (existing !== null && JSON.stringify(process) === before) return process;
        process.updatedAt = now().toISOString();
        const temp = join(dir, `.${DEVELOPMENT_FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
        const handle = await open(temp, "wx", 0o600);
        try {
          await handle.writeFile(`${JSON.stringify(process, null, 2)}\n`);
          await handle.sync();
        } finally { await handle.close(); }
        try { await replaceFile(temp, file); } catch (error) { await rm(temp, { force: true }); throw error; }
        return process;
      } finally {
        release();
        if (locks.get(file) === mine) locks.delete(file);
      }
    },
  };
}
