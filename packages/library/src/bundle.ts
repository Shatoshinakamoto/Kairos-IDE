// M7 export bundle and its validator (docs/modules/m7-library.md section 7, master plan decision A).
// A bundle covers one scope of a project's library: the whole project, one module, or one task's
// view (project-wide resources, its module's, what it committed, its module design file, and its
// task folder). It is a plain directory: JSON records, the original files, and manifest.json with
// the SHA-256 and size of every other file. It carries no device or install identity. Every file
// is secret-scanned on the way out and again by the validator (section 6.4).
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { type BlobStore, sha256 } from "./blob-store.js";
import { basenameOf, DIGEST, unsafeName } from "./paths.js";
import { scanSecrets } from "./secrets.js";
import { ARTIFACT_KINDS, type ArtifactView, type LinkView, type ProjectBrief, RETENTION_CLASSES, type TaskBrief } from "./store.js";

export const BUNDLE_FORMAT = "kairos.library.bundle";
/** 2 since migration 0018: bundles are project-scoped. */
export const BUNDLE_VERSION = 2;
export const MANIFEST = "manifest.json";
/** The task folder's authored files that travel with the bundle (M6 layout), then evidence/. */
export const TASK_FILES = ["data.md", "plan.md", "agent-log.md"] as const;
export const MAX_TASK_FILE_BYTES = 64 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type FileRole = "record" | "artifact" | "task_file" | "design_doc";
const ROLE_FOLDERS: Readonly<Record<FileRole, string>> = { record: "records/", artifact: "artifacts/", task_file: "task/", design_doc: "design/" };
export type BundleScopeKind = "project" | "module" | "task";
export type ManifestFile = { path: string; sha256: string; size: number; role: FileRole; artifact_id?: string };
export type Excluded = { source: string; reason: "secret_detected" | "blob_missing" | "blob_mismatch" | "symlink" | "not_regular_file" | "too_large"; rules?: string[] };
export type Manifest = {
  format: typeof BUNDLE_FORMAT;
  version: typeof BUNDLE_VERSION;
  created_at: string;
  project_id: string;
  scope: BundleScopeKind;
  /** The module of a `module` bundle; null otherwise. */
  module_id: string | null;
  /** The modules a `task` view draws from; empty otherwise. */
  modules: string[];
  task_id: string | null;
  task_key: string | null;
  app_version: string;
  files: ManifestFile[];
  excluded: Excluded[];
};

/** A module's design file a task view draws from (section 4.3). */
export type DesignDoc = { module_id: string; path: string };

/** What the bundle covers. `module_id` null is the project-wide resources only. */
export type BundleScope =
  | { kind: "project" }
  | { kind: "module"; module_id: string | null }
  | { kind: "task"; task: TaskBrief; modules: string[]; taskDir: string | null; designDocs: DesignDoc[] };

export type ExportInput = {
  /** Parent directory; the bundle is created inside it. */
  destination: string;
  project: ProjectBrief;
  scope: BundleScope;
  /** Every version, oldest first. */
  artifacts: ArtifactView[];
  /** Every link, removed ones included. */
  links: LinkView[];
  blobs: BlobStore;
  appVersion: string;
  now?: Date;
};

export type ExportResult = { path: string; manifest_sha256: string; files: number; bytes: number; excluded: Excluded[] };

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
const rulesOf = (findings: { rule: string }[]) => [...new Set(findings.map((f) => f.rule))].sort();
const json = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "project";

/** `KAI-115`, `kairos`, or `kairos-m7` (`kairos-project` for the project-wide resources alone). */
function bundleLabel(input: ExportInput): string {
  if (input.scope.kind === "task") return input.scope.task.key;
  if (input.scope.kind === "module") return `${slug(input.project.name)}-${input.scope.module_id ?? "project"}`;
  return slug(input.project.name);
}

async function writeSynced(path: string, bytes: Uint8Array): Promise<void> {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function fsyncDir(dir: string): Promise<void> {
  // Windows refuses to flush a folder (EPERM); NTFS journals the rename itself.
  if (process.platform === "win32") return;
  const handle = await open(dir, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** Regular files under `dir` (relative POSIX paths, sorted), with symlinks and specials reported. */
async function walk(dir: string, prefix = ""): Promise<{ files: string[]; skipped: { path: string; reason: "symlink" | "not_regular_file" }[] }> {
  const out = { files: [] as string[], skipped: [] as { path: string; reason: "symlink" | "not_regular_file" }[] };
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    const rel = prefix === "" ? name : `${prefix}/${name}`;
    const info = await lstat(join(dir, name));
    if (info.isSymbolicLink()) out.skipped.push({ path: rel, reason: "symlink" });
    else if (info.isDirectory()) {
      const inner = await walk(join(dir, name), rel);
      out.files.push(...inner.files);
      out.skipped.push(...inner.skipped);
    } else if (info.isFile()) out.files.push(rel);
    else out.skipped.push({ path: rel, reason: "not_regular_file" });
  }
  return out;
}

/**
 * Writes the bundle into `<destination>/<KEY>-library-<stamp>.partial/` and renames it when
 * complete, so a crash never leaves a bundle that looks finished.
 */
export async function writeBundle(input: ExportInput): Promise<ExportResult> {
  const now = input.now ?? new Date();
  await mkdir(input.destination, { recursive: true, mode: 0o700 });
  const label = bundleLabel(input);
  let name = `${label}-library-${stamp(now)}`;
  for (let n = 2; (await exists(join(input.destination, name))) || (await exists(join(input.destination, `${name}.partial`))); n += 1) {
    name = `${label}-library-${stamp(now)}-${n}`;
  }
  const final = join(input.destination, name);
  const partial = `${final}.partial`;
  await mkdir(partial, { mode: 0o700 });
  const files: ManifestFile[] = [];
  const excluded: Excluded[] = [];
  let bytes = 0;

  const place = async (rel: string, content: Uint8Array, role: FileRole, artifactId?: string) => {
    const target = join(partial, ...rel.split("/"));
    await mkdir(join(target, ".."), { recursive: true, mode: 0o700 });
    await writeSynced(target, content);
    files.push({ path: rel, sha256: sha256(content), size: content.byteLength, role, ...(artifactId === undefined ? {} : { artifact_id: artifactId }) });
    bytes += content.byteLength;
  };

  try {
    // Records: an entry whose own JSON trips the scanner is left out whole (defense in depth;
    // commit and link already refuse secrets).
    const keptArtifacts: ArtifactView[] = [];
    for (const artifact of input.artifacts) {
      const findings = scanSecrets(JSON.stringify(artifact));
      if (findings.length > 0) excluded.push({ source: `record:artifact:${artifact.id}`, reason: "secret_detected", rules: rulesOf(findings) });
      else keptArtifacts.push(artifact);
    }
    const keptLinks: LinkView[] = [];
    for (const link of input.links) {
      const findings = scanSecrets(JSON.stringify(link));
      if (findings.length > 0) excluded.push({ source: `record:link:${link.id}`, reason: "secret_detected", rules: rulesOf(findings) });
      else keptLinks.push(link);
    }
    const project = { project_id: input.project.project_id, name: input.project.name };
    await place("records/project.json", json(scanSecrets(JSON.stringify(project)).length > 0 ? { ...project, name: "[REDACTED]" } : project), "record");
    const scope = input.scope;
    if (scope.kind === "task") {
      const task = { task_id: scope.task.task_id, key: scope.task.key, title: scope.task.title, status: scope.task.status, project_id: scope.task.project_id };
      const taskFindings = scanSecrets(JSON.stringify(task));
      await place("records/task.json", json(taskFindings.length > 0 ? { ...task, title: "[REDACTED]" } : task), "record");
    }
    await place("records/artifacts.json", json(keptArtifacts), "record");
    await place("records/links.json", json(keptLinks), "record");

    for (const artifact of keptArtifacts) {
      const source = `artifact:${artifact.id}`;
      const verification = await input.blobs.verify(artifact.hash, artifact.size);
      if (verification !== "ok") {
        excluded.push({ source, reason: verification === "missing" ? "blob_missing" : "blob_mismatch" });
        continue;
      }
      const content = await input.blobs.read(artifact.hash);
      const findings = scanSecrets(content);
      if (findings.length > 0) {
        excluded.push({ source, reason: "secret_detected", rules: rulesOf(findings) });
        continue;
      }
      await place(`artifacts/${artifact.id}/${basenameOf(artifact.relative_path)}`, content, "artifact", artifact.id);
    }

    /** A file read from disk (task folder, design file): never a symlink, a special, oversized, or secret-shaped. */
    const placeFile = async (path: string, source: string, rel: string, role: FileRole) => {
      const info = await lstat(path);
      if (info.isSymbolicLink()) return excluded.push({ source, reason: "symlink" });
      if (!info.isFile()) return excluded.push({ source, reason: "not_regular_file" });
      if (info.size > MAX_TASK_FILE_BYTES) return excluded.push({ source, reason: "too_large" });
      const content = await readFile(path);
      const findings = scanSecrets(content);
      if (findings.length > 0) return excluded.push({ source, reason: "secret_detected", rules: rulesOf(findings) });
      return place(rel, content, role);
    };

    if (scope.kind === "task") {
      for (const doc of scope.designDocs) {
        // A file on this computer's disk, not a name in the bundle: on Windows its folders are parted by "\".
        const name = basename(doc.path);
        if (unsafeName(name) !== null || unsafeName(doc.module_id) !== null) continue;
        try {
          await placeFile(doc.path, `design:${doc.module_id}/${name}`, `design/${doc.module_id}/${name}`, "design_doc");
        } catch {
          excluded.push({ source: `design:${doc.module_id}/${name}`, reason: "not_regular_file" });
        }
      }
    }

    const taskDir = scope.kind === "task" ? scope.taskDir : null;
    if (taskDir !== null) {
      const candidates: string[] = [];
      for (const file of TASK_FILES) if (await exists(join(taskDir, file))) candidates.push(file);
      const evidence = await walk(join(taskDir, "evidence"), "evidence");
      candidates.push(...evidence.files);
      for (const skip of evidence.skipped) excluded.push({ source: `task:${skip.path}`, reason: skip.reason });
      for (const rel of candidates) {
        const source = `task:${rel}`;
        if (unsafeName(rel) !== null) continue;
        await placeFile(join(taskDir, ...rel.split("/")), source, `task/${rel}`, "task_file");
      }
    }

    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const manifest: Manifest = {
      format: BUNDLE_FORMAT,
      version: BUNDLE_VERSION,
      created_at: now.toISOString(),
      project_id: input.project.project_id,
      scope: scope.kind,
      module_id: scope.kind === "module" ? scope.module_id : null,
      modules: scope.kind === "task" ? [...scope.modules] : [],
      task_id: scope.kind === "task" ? scope.task.task_id : null,
      task_key: scope.kind === "task" ? scope.task.key : null,
      app_version: input.appVersion,
      files,
      excluded,
    };
    const manifestBytes = json(manifest);
    await writeSynced(join(partial, MANIFEST), manifestBytes);
    await fsyncDir(partial);
    await rename(partial, final);
    await fsyncDir(input.destination);
    return { path: final, manifest_sha256: sha256(manifestBytes), files: files.length, bytes, excluded };
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    throw error;
  }
}

export type ValidationCode =
  | "manifest_invalid" | "path_unsafe" | "symlink" | "missing_file" | "extra_file" | "size_mismatch"
  | "hash_mismatch" | "record_invalid" | "relationship_broken" | "secret_detected";
export type ValidationError = { code: ValidationCode; path?: string; message: string };
export type ValidationReport = {
  ok: boolean;
  format: string | null;
  version: number | null;
  project_id: string | null;
  scope: BundleScopeKind | null;
  task_id: string | null;
  files: number;
  errors: ValidationError[];
};

const MAX_ERRORS = 200;
const SCOPES: readonly BundleScopeKind[] = ["project", "module", "task"];
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** M7 section 7.1: the bundle at `root` is clean when `errors` is empty. Never throws for bundle content. */
export async function validateBundle(root: string): Promise<ValidationReport> {
  const errors: ValidationError[] = [];
  const fail = (code: ValidationCode, message: string, path?: string) => {
    if (errors.length < MAX_ERRORS) errors.push({ code, message, ...(path === undefined ? {} : { path }) });
  };
  const report = (manifest: Partial<Manifest> | null, files: number): ValidationReport => ({
    ok: errors.length === 0,
    format: typeof manifest?.format === "string" ? manifest.format : null,
    version: typeof manifest?.version === "number" ? manifest.version : null,
    project_id: typeof manifest?.project_id === "string" ? manifest.project_id : null,
    scope: SCOPES.includes(manifest?.scope as BundleScopeKind) ? (manifest!.scope as BundleScopeKind) : null,
    task_id: typeof manifest?.task_id === "string" ? manifest.task_id : null,
    files,
    errors,
  });

  let rootInfo;
  try {
    rootInfo = await lstat(root);
  } catch {
    fail("manifest_invalid", "bundle directory does not exist");
    return report(null, 0);
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    fail("symlink", "bundle root must be a real directory");
    return report(null, 0);
  }

  // Rule 2: nothing is a symlink; gather every regular file.
  const tree = await walk(root);
  for (const skip of tree.skipped) fail(skip.reason === "symlink" ? "symlink" : "path_unsafe", `${skip.reason === "symlink" ? "symlink" : "special file"} in bundle`, skip.path);
  const present = new Set(tree.files);

  // Rule 1: the manifest.
  let manifest: Partial<Manifest> | null = null;
  try {
    const parsed: unknown = JSON.parse(await readFile(join(root, MANIFEST), "utf8"));
    if (isObject(parsed)) manifest = parsed as Partial<Manifest>;
  } catch {
    /* reported below */
  }
  if (manifest === null) {
    fail("manifest_invalid", "manifest.json is missing or is not a JSON object");
    return report(null, tree.files.length);
  }
  if (manifest.format !== BUNDLE_FORMAT) fail("manifest_invalid", `format must be ${BUNDLE_FORMAT}`);
  if (manifest.version !== BUNDLE_VERSION) fail("manifest_invalid", `version must be ${BUNDLE_VERSION}`);
  if (typeof manifest.project_id !== "string" || !UUID.test(manifest.project_id)) fail("manifest_invalid", "project_id must be a canonical UUID");
  if (!SCOPES.includes(manifest.scope as BundleScopeKind)) fail("manifest_invalid", "scope must be project, module, or task");
  const isTask = manifest.scope === "task";
  if (isTask ? typeof manifest.task_id !== "string" || !UUID.test(manifest.task_id) : manifest.task_id !== null) fail("manifest_invalid", isTask ? "a task bundle's task_id must be a canonical UUID" : "task_id must be null outside a task bundle");
  if (manifest.module_id !== null && (manifest.scope !== "module" || typeof manifest.module_id !== "string")) fail("manifest_invalid", "module_id is a string only in a module bundle");
  if (!Array.isArray(manifest.modules) || !manifest.modules.every((m) => typeof m === "string") || (!isTask && manifest.modules.length > 0)) fail("manifest_invalid", "modules must be a list of strings, empty outside a task bundle");
  if (!Array.isArray(manifest.files)) {
    fail("manifest_invalid", "files must be an array");
    return report(manifest, tree.files.length);
  }
  if (!Array.isArray(manifest.excluded)) fail("manifest_invalid", "excluded must be an array");

  // Rule 3: every listed file matches; nothing unlisted.
  const listed = new Map<string, ManifestFile>();
  for (const entry of manifest.files as unknown[]) {
    if (!isObject(entry) || typeof entry["path"] !== "string" || typeof entry["sha256"] !== "string" || typeof entry["size"] !== "number" || !Object.hasOwn(ROLE_FOLDERS, entry["role"] as string)) {
      fail("manifest_invalid", "a files entry lacks path, sha256, size, or role");
      continue;
    }
    const file = entry as unknown as ManifestFile;
    const why = unsafeName(file.path);
    if (why !== null || file.path === MANIFEST) {
      fail("path_unsafe", `path ${why ?? "is reserved"}`, file.path.slice(0, 300));
      continue;
    }
    if (listed.has(file.path)) {
      fail("manifest_invalid", "path listed twice", file.path);
      continue;
    }
    if (!DIGEST.test(file.sha256)) fail("manifest_invalid", "sha256 must be 64 lowercase hex", file.path);
    listed.set(file.path, file);
  }
  const contents = new Map<string, Buffer>();
  for (const [path, file] of listed) {
    if (!present.has(path)) {
      fail("missing_file", "listed file is not in the bundle", path);
      continue;
    }
    const content = await readFile(join(root, ...path.split("/")));
    contents.set(path, content);
    if (content.byteLength !== file.size) fail("size_mismatch", `size ${content.byteLength} is not the listed ${file.size}`, path);
    else if (sha256(content) !== file.sha256) fail("hash_mismatch", "SHA-256 does not match the manifest", path);
  }
  for (const path of present) if (path !== MANIFEST && !listed.has(path)) fail("extra_file", "file is not listed in the manifest", path);

  // Rule 5: no secrets anywhere, the manifest included.
  for (const path of present) {
    const content = contents.get(path) ?? (await readFile(join(root, ...path.split("/"))));
    const findings = scanSecrets(content);
    if (findings.length > 0) fail("secret_detected", `secret-shaped content (${rulesOf(findings).join(", ")})`, path);
  }

  // Rule 4: records and relationships.
  const record = (path: string): unknown => {
    const content = contents.get(path);
    if (content === undefined) {
      fail("record_invalid", "record file is missing", path);
      return null;
    }
    try {
      return JSON.parse(content.toString("utf8"));
    } catch {
      fail("record_invalid", "record is not JSON", path);
      return null;
    }
  };
  const projectId = manifest.project_id;
  const taskId = manifest.task_id ?? null;
  const modules = new Set(Array.isArray(manifest.modules) ? manifest.modules : []);
  const project = record("records/project.json");
  if (project !== null && (!isObject(project) || project["project_id"] !== projectId || typeof project["name"] !== "string")) fail("record_invalid", "project record must carry the manifest's project_id and a name", "records/project.json");
  if (isTask) {
    const task = record("records/task.json");
    if (task !== null && (!isObject(task) || task["task_id"] !== taskId || task["project_id"] !== projectId || typeof task["key"] !== "string")) fail("record_invalid", "task record must carry the manifest's task_id, project_id, and a key", "records/task.json");
  } else if (listed.has("records/task.json")) fail("record_invalid", "only a task bundle carries a task record", "records/task.json");
  /** Section 7.1 rule 4: a record belongs to the bundle's project and falls inside its scope. */
  const outOfScope = (r: Record<string, unknown>, chainHasOrigin: boolean): string | null => {
    if (r["project_id"] !== projectId) return "names another project";
    if (manifest!.scope === "module" && r["module_id"] !== manifest!.module_id) return "is outside the bundle's module";
    if (isTask && r["module_id"] !== null && !modules.has(r["module_id"] as string) && r["origin_task_id"] !== taskId && !chainHasOrigin) return "is outside the task's view";
    return null;
  };
  const artifacts = record("records/artifacts.json");
  const byId = new Map<string, Record<string, unknown>>();
  if (artifacts !== null) {
    if (!Array.isArray(artifacts)) fail("record_invalid", "artifacts record must be an array", "records/artifacts.json");
    else {
      for (const a of artifacts as unknown[]) {
        if (!isObject(a) || typeof a["id"] !== "string" || !UUID.test(a["id"]) || typeof a["hash"] !== "string" || !DIGEST.test(a["hash"]) || typeof a["size"] !== "number"
          || !(ARTIFACT_KINDS as readonly string[]).includes(a["kind"] as string) || !(RETENTION_CLASSES as readonly string[]).includes(a["retention_class"] as string)
          || unsafeName(a["relative_path"]) !== null) {
          fail("record_invalid", "an artifact record lacks a valid id, hash, size, kind, retention_class, or relative_path", "records/artifacts.json");
          continue;
        }
        if (byId.has(a["id"])) fail("record_invalid", `artifact ${a["id"]} appears twice`, "records/artifacts.json");
        byId.set(a["id"], a);
      }
      // A task's view keeps whole version chains of the names it committed to.
      const nameKey = (a: Record<string, unknown>) => `${String(a["module_id"])}\u0000${String(a["relative_path"])}`;
      const originNames = new Set([...byId.values()].filter((a) => taskId !== null && a["origin_task_id"] === taskId).map(nameKey));
      for (const a of byId.values()) {
        const why = outOfScope(a, originNames.has(nameKey(a)));
        if (why !== null) fail("relationship_broken", `artifact ${String(a["id"])} ${why}`, "records/artifacts.json");
      }
      for (const a of byId.values()) {
        const prior = a["supersedes"];
        if (prior !== null && (typeof prior !== "string" || !byId.has(prior))) fail("relationship_broken", `artifact ${String(a["id"])} supersedes an artifact not in the bundle`, "records/artifacts.json");
      }
    }
  }
  const links = record("records/links.json");
  if (links !== null) {
    if (!Array.isArray(links)) fail("record_invalid", "links record must be an array", "records/links.json");
    else {
      for (const l of links as unknown[]) {
        if (!isObject(l) || typeof l["id"] !== "string" || !UUID.test(l["id"]) || !["url", "file"].includes(l["target_kind"] as string) || typeof l["target"] !== "string" || typeof l["label"] !== "string" || typeof l["position"] !== "number") {
          fail("record_invalid", "a link record lacks a valid id, target_kind, target, label, or position", "records/links.json");
          continue;
        }
        const why = outOfScope(l, false);
        if (why !== null) fail("relationship_broken", `link ${l["id"]} ${why}`, "records/links.json");
      }
    }
  }
  for (const file of listed.values()) {
    if (!file.path.startsWith(ROLE_FOLDERS[file.role])) fail("path_unsafe", `${file.role} files live under ${ROLE_FOLDERS[file.role]}`, file.path);
    if (!isTask && (file.role === "task_file" || file.role === "design_doc")) fail("path_unsafe", `only a task bundle carries ${file.role} files`, file.path);
    if (file.role !== "artifact") continue;
    const owner = typeof file.artifact_id === "string" ? byId.get(file.artifact_id) : undefined;
    if (owner === undefined) {
      fail("relationship_broken", "artifact file names no artifact record", file.path);
      continue;
    }
    if (file.path !== posix.join("artifacts", file.artifact_id!, basenameOf(owner["relative_path"] as string))) fail("path_unsafe", "artifact file is not at artifacts/<id>/<name>", file.path);
    if (owner["hash"] !== file.sha256 || owner["size"] !== file.size) fail("relationship_broken", "artifact file does not match its record's hash and size", file.path);
  }
  return report(manifest, tree.files.length);
}
