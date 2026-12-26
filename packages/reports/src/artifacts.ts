// M11 sections 2 and 6: report artifacts. Until the library (M7, KAI-115) exposes its commit
// API, the file sink writes `<root>/<yyyy-mm-dd>/<run-id>.md` and `.json` with a temporary file,
// fsync, and rename, so a crash never leaves a partial artifact under the final name.
import { createHash } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { replaceFile } from "@kairos/domain";
import { localDay } from "./schedule.js";

export interface WrittenArtifact {
  path: string;
  sha256: string;
  bytes: number;
  data_path: string;
  data_sha256: string;
}

export interface ArtifactSink {
  write(runId: string, at: number, markdown: string, json: string): Promise<WrittenArtifact>;
}

export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

async function writeAtomic(path: string, data: string): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  const handle = await open(temp, "w", 0o600);
  try {
    await handle.writeFile(data, "utf8");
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

export class FileArtifactSink implements ArtifactSink {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  async write(runId: string, at: number, markdown: string, json: string): Promise<WrittenArtifact> {
    if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error("run id must be a UUID");
    const dir = join(this.root, localDay(at));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, `${runId}.md`);
    const dataPath = join(dir, `${runId}.json`);
    try {
      await writeAtomic(dataPath, json);
      await writeAtomic(path, markdown);
    } catch (error) {
      await rm(dataPath, { force: true });
      await rm(path, { force: true });
      throw error;
    }
    return { path, sha256: sha256(markdown), bytes: Buffer.byteLength(markdown, "utf8"), data_path: dataPath, data_sha256: sha256(json) };
  }
}
