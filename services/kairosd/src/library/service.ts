// kairosd's M7 library service (docs/modules/m7-library.md). Resources belong to a project and
// optionally one of its development modules; a task is provenance only (the maintainer, 2026-12-02,
// migration 0018). A task's view draws from its project, its linked module (development.json
// `links[KEY].moduleID`), that module's design file, and what it committed. Mutations follow M4 section 7 through
// `receipted`: replay by command_id first, then the effect (read and scan the content, write the
// blob), then one storage transaction that commits the row and the receipt (section 3). Queries
// read storage and the blob store. Every refusal names rule IDs and paths, never secret text.
import { constants } from "node:fs";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { leavesRoot, openNoFollow } from "@kairos/context";
import type { DevelopmentProcess } from "@kairos/domain/development";
import { kspError } from "@kairos/ksp/ksp";
import {
  ARTIFACT_KINDS,
  type ArtifactKind,
  type ArtifactView,
  BlobStore,
  type BundleScope,
  type CommitResult,
  type DeleteResult,
  defaultRetention,
  type DesignDoc,
  DOC_ROLES,
  isBinary,
  LIBRARY_COMMANDS,
  LIBRARY_QUERIES,
  type LibraryScope,
  type LinkView,
  mediaTypeFor,
  normalizeModuleId,
  type ProjectBrief,
  redactSecrets,
  refusedSource,
  RETENTION_CLASSES,
  scanSecrets,
  sha256,
  type TaskBrief,
  unsafeName,
  validateBundle,
  type ValidationReport,
  writeBundle,
} from "@kairos/library";
import { resolveModuleFile } from "../development/module-files.js";
import { failWith, type RequestContext } from "../ksp/handlers.js";
import type { StorageCodeMap } from "../ksp/identity.js";
import { receipted, type ReceiptedStorage } from "../ksp/receipted.js";

/** Section 5: inline content, encoded (the 256 KiB control body less base64 and envelope). */
export const INLINE_MAX_BYTES = 160 * 1024;
/** Section 5: a `path` source. */
export const PATH_MAX_BYTES = 64 * 1024 * 1024;
/** `library.get` returns content in chunks this size, from `offset`. */
export const GET_CHUNK_BYTES = 128 * 1024;

type Trace = (event: string, fields: object) => void;

/** The development store's reads the library uses (development/store.ts `DevelopmentStore`). */
export type LibraryDevelopment = {
  projectDir(projectId: string): string;
  load(projectId: string): Promise<DevelopmentProcess | null>;
};

/**
 * A module design file a view draws from (section 4.3): its absolute path, and where it sits, so a
 * viewer can open it as a document of the project's repository or the project folder.
 */
export type DesignDocView = { module_id: string; name: string; path: string; location: "repository" | "project"; relative_path: string };

/** Who owns a write: the project, the module (null for project-wide), and the task it came from. */
type Owner = { project: ProjectBrief; module_id: string | null; origin: TaskBrief | null };

/** What a read covers: a task's view, or a project (optionally one module). */
type View = { project: ProjectBrief; task: TaskBrief | null; module_id: string | null | undefined; modules: string[]; scope: LibraryScope; designDocs: DesignDocView[] };

export interface LibraryService {
  commit(body: Record<string, unknown>, request: RequestContext): Promise<object>;
  document(body: Record<string, unknown>, request: RequestContext): Promise<object>;
  list(body: Record<string, unknown>, request: RequestContext): Promise<object>;
  get(body: Record<string, unknown>): Promise<object>;
  link(body: Record<string, unknown>, request: RequestContext): Promise<object>;
  unlink(body: Record<string, unknown>, request: RequestContext): Promise<object>;
  export(body: Record<string, unknown>, request: RequestContext): Promise<object>;
  /** KAI-156: removes one artifact (every version of its name, and blobs nothing else names) or one link. */
  delete(body: Record<string, unknown>, request: RequestContext): Promise<object>;
  validate(body: Record<string, unknown>): Promise<ValidationReport>;
  /** Startup: removes stale staging files. Never throws. */
  start(): Promise<void>;
}

export type LibraryOptions = {
  support: string;
  storage: ReceiptedStorage;
  codes: StorageCodeMap;
  appVersion: string;
  /** UUIDv7 minting (@kairos/storage `uuidv7`), passed in so this module stays storage-free at load. */
  newId: () => string;
  trace?: Trace;
  now?: () => number;
  /** The development process (modules, task links, design files); absent means no module defaults. */
  development?: LibraryDevelopment;
};

const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const notFound = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_NOT_FOUND", message, details));
/** True for a path below `root`. Windows writes a backslash between folders, so looking for "root/" at its start finds nothing there. */
const under = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

const COMMIT_FIELDS = ["project_id", "module_id", "task_id", "kind", "relative_path", "text", "content_base64", "path", "media_type", "retention_class", "label", "workspace_id", "redact", "doc_role"] as const;

export function createLibraryService(options: LibraryOptions): LibraryService {
  const { support, storage, codes, newId } = options;
  const trace: Trace = options.trace ?? (() => undefined);
  const blobs = new BlobStore(join(support, "artifacts"));
  // Two requests with one command_id run one after the other, so the second replays the first.
  const locks = new Map<string, Promise<unknown>>();
  const serial = async <T>(key: unknown, work: () => Promise<T>): Promise<T> => {
    if (typeof key !== "string") return work();
    const prior = locks.get(key) ?? Promise.resolve();
    const next = prior.then(work, work);
    locks.set(key, next);
    try {
      return await next;
    } finally {
      if (locks.get(key) === next) locks.delete(key);
    }
  };

  // KAI-156: a blob's put-and-commit and its removal by library.delete never interleave, so a
  // delete never removes bytes a concurrent commit has just put and is about to name.
  const blobLocks = new Map<string, Promise<void>>();
  const lockBlob = async (hash: string): Promise<() => void> => {
    const prior = blobLocks.get(hash) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const chained = prior.then(() => held);
    blobLocks.set(hash, chained);
    await prior;
    return () => {
      release();
      if (blobLocks.get(hash) === chained) blobLocks.delete(hash);
    };
  };

  async function task(taskId: string): Promise<TaskBrief> {
    return (await storage.query<TaskBrief | null>(LIBRARY_QUERIES.task, { task_id: taskId })) ?? notFound("no task with that task_id", { task_id: taskId });
  }

  async function project(projectId: string): Promise<ProjectBrief> {
    return (await storage.query<ProjectBrief | null>(LIBRARY_QUERIES.project, { project_id: projectId })) ?? notFound("no project with that project_id", { project_id: projectId });
  }

  /** The project's development process, or null when it has none or the file cannot be read. */
  async function processOf(projectId: string): Promise<DevelopmentProcess | null> {
    if (options.development === undefined) return null;
    try {
      return await options.development.load(projectId);
    } catch (error) {
      trace("library.development_unreadable", { project_id: projectId, message: (error as Error).message.slice(0, 200) });
      return null;
    }
  }

  /** The module a task is linked to in its project's development process, or null. */
  async function linkedModule(brief: TaskBrief): Promise<string | null> {
    const process = await processOf(brief.project_id);
    // KAI-156 lane F: the process is on current keys (DevelopmentStore.load), as brief.key is.
    return normalizeModuleId(process?.links[brief.key.toUpperCase()]?.moduleID);
  }

  /** `module_id` as given: absent (undefined), null (project-wide), or a module of the project's process. */
  async function givenModule(body: Record<string, unknown>, projectId: string): Promise<string | null | undefined> {
    if (!Object.hasOwn(body, "module_id")) return undefined;
    if (body["module_id"] === null) return null;
    const id = normalizeModuleId(body["module_id"]) ?? invalid("module_id must be 1 to 32 of a-z, 0-9, _, ., and - (for example m7), or null for project-wide");
    const modules = (await processOf(projectId))?.modules ?? [];
    if (modules.length > 0 && !modules.some((m) => normalizeModuleId(m.id) === id)) return notFound("no module with that module_id in the project's development process", { module_id: id });
    return id;
  }

  /**
   * The task a request names. A bound hook connection defaults to, and is limited to, its own task
   * and that task's project.
   */
  function taskIdOf(body: Record<string, unknown>, request: RequestContext): string | null {
    const given = str(body["task_id"]);
    if (request.role !== "hook") return given;
    const own = request.binding?.task_id ?? null;
    if (own === null) return failWith(kspError("E_RUNTIME_TOKEN", "a hook connection must be bound to a runtime"));
    if (given !== null && given !== own) return failWith(kspError("E_ROLE_FORBIDDEN", "an agent's report token reaches only its own task", { task_id: given }));
    return own;
  }

  /** The project a request names directly or through its task; they must agree. */
  async function projectAndTask(body: Record<string, unknown>, request: RequestContext, taskId: string | null): Promise<{ project: ProjectBrief; task: TaskBrief | null }> {
    const brief = taskId === null ? null : await task(taskId);
    const named = body["project_id"] === undefined ? null : str(body["project_id"]) ?? invalid("project_id must be a UUID");
    if (brief !== null && named !== null && brief.project_id !== named) {
      if (request.role === "hook") return failWith(kspError("E_ROLE_FORBIDDEN", "an agent's report token reaches only its own task's project", { project_id: named }));
      return invalid("the task belongs to another project", { task_id: brief.task_id, project_id: named });
    }
    const projectId = named ?? brief?.project_id ?? invalid("give project_id or task_id");
    return { project: await project(projectId), task: brief };
  }

  /** Section 4.3: a write's owner. module_id absent means the task's linked module, else project-wide. */
  async function ownerOf(body: Record<string, unknown>, request: RequestContext): Promise<Owner> {
    const { project: brief, task: origin } = await projectAndTask(body, request, taskIdOf(body, request));
    const given = await givenModule(body, brief.project_id);
    const moduleId = given !== undefined ? given : origin === null ? null : await linkedModule(origin);
    return { project: brief, module_id: moduleId, origin };
  }

  /** Section 4.3: a read's coverage. A hook connection with no project_id reads its own task's view. */
  async function viewOf(body: Record<string, unknown>, request: RequestContext): Promise<View> {
    let taskId: string | null;
    if (request.role === "hook" && body["task_id"] === undefined && str(body["project_id"]) !== null) {
      // An agent reading its own project's library, or one of its modules.
      const own = await task(taskIdOf({}, request)!);
      if (own.project_id !== body["project_id"]) return failWith(kspError("E_ROLE_FORBIDDEN", "an agent's report token reaches only its own task's project", { project_id: body["project_id"] }));
      taskId = null;
    } else taskId = taskIdOf(body, request);
    const { project: brief, task: viewer } = await projectAndTask(body, request, taskId);
    const process = await processOf(brief.project_id);
    if (viewer !== null) {
      const linked = await linkedModule(viewer);
      const modules = linked === null ? [] : [linked];
      return { project: brief, task: viewer, module_id: undefined, modules, scope: { project_id: brief.project_id, modules, origin_task_id: viewer.task_id }, designDocs: await designDocs(brief, process, modules) };
    }
    const moduleId = await givenModule(body, brief.project_id);
    const shown = moduleId === undefined ? (process?.modules ?? []).map((m) => normalizeModuleId(m.id)).filter((m): m is string => m !== null) : moduleId === null ? [] : [moduleId];
    return {
      project: brief, task: null, module_id: moduleId, modules: moduleId === undefined ? [] : shown,
      scope: { project_id: brief.project_id, ...(moduleId === undefined ? {} : { module_id: moduleId }) },
      designDocs: await designDocs(brief, process, shown),
    };
  }

  /** The design files of `modules` that exist (repository `docs/modules/` first, then the project folder). */
  async function designDocs(brief: ProjectBrief, process: DevelopmentProcess | null, modules: readonly string[]): Promise<DesignDocView[]> {
    if (process === null || options.development === undefined || modules.length === 0) return [];
    const projectDir = options.development.projectDir(brief.project_id);
    const out: DesignDocView[] = [];
    for (const moduleId of modules) {
      const module = process.modules.find((m) => normalizeModuleId(m.id) === moduleId);
      if (module === undefined) continue;
      const path = await resolveModuleFile(module.file, projectDir, brief.repository_path);
      if (path === null) continue;
      const inRepo = brief.repository_path !== null && under(brief.repository_path, path);
      // A viewer opens the file by this path below its folder, and such a path has "/" on every system.
      const below = relative(inRepo ? brief.repository_path! : projectDir, path).split(sep).join("/");
      out.push({ module_id: moduleId, name: module.name, path, location: inRepo ? "repository" : "project", relative_path: below });
    }
    return out;
  }

  const producerOf = (request: RequestContext) =>
    request.role === "hook" && request.binding ? { producer_kind: "agent" as const, producer_id: request.binding.agent_id } : { producer_kind: "user" as const, producer_id: null };

  async function readSource(body: Record<string, unknown>): Promise<Buffer> {
    const sources = (["text", "content_base64", "path"] as const).filter((key) => body[key] !== undefined);
    if (sources.length !== 1) return invalid("give exactly one of text, content_base64, or path", { given: sources });
    const source = sources[0]!;
    if (source === "text") {
      if (typeof body["text"] !== "string") return invalid("text must be a string");
      const bytes = Buffer.from(body["text"], "utf8");
      if (bytes.byteLength > INLINE_MAX_BYTES) return invalid(`inline content is at most ${INLINE_MAX_BYTES} bytes; pass path for larger files`, { bytes: bytes.byteLength });
      return bytes;
    }
    if (source === "content_base64") {
      const encoded = body["content_base64"];
      if (typeof encoded !== "string" || encoded.length % 4 !== 0 || !BASE64.test(encoded)) return invalid("content_base64 must be padded standard base64");
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.byteLength > INLINE_MAX_BYTES) return invalid(`inline content is at most ${INLINE_MAX_BYTES} bytes; pass path for larger files`, { bytes: bytes.byteLength });
      return bytes;
    }
    const path = body["path"];
    if (typeof path !== "string" || !isAbsolute(path)) return invalid("path must be absolute");
    const refusal = refusedSource(path, support);
    if (refusal !== null) return failWith(kspError("E_SOURCE_REFUSED", `the library never reads this source: ${refusal.detail}`, { reason: refusal.reason }));
    let info;
    try {
      info = await lstat(path);
    } catch {
      return notFound("no file at path", { path });
    }
    if (info.isSymbolicLink()) return failWith(kspError("E_PATH_SYMLINK", "path is a symlink; commit the file it points to", { path }));
    if (!info.isFile()) return failWith(kspError("E_SOURCE_REFUSED", "path is not a regular file", { reason: "not_regular_file" }));
    if (info.size > PATH_MAX_BYTES) return invalid(`a file source is at most ${PATH_MAX_BYTES} bytes`, { bytes: info.size });
    const handle = await openNoFollow(path, constants.O_RDONLY);
    try {
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  /** Section 6.3: refuse, or redact a text artifact when asked. */
  function gate(bytes: Buffer, redact: boolean): { bytes: Buffer; redaction: "clean" | "redacted" } {
    const findings = scanSecrets(bytes);
    if (findings.length === 0) return { bytes, redaction: "clean" };
    if (redact && !isBinary(bytes)) {
      const redacted = Buffer.from(redactSecrets(bytes.toString("utf8")), "utf8");
      if (scanSecrets(redacted).length === 0) return { bytes: redacted, redaction: "redacted" };
    }
    return failWith(kspError("E_SECRET_DETECTED", redact ? "secret-shaped content that cannot be redacted (binary or unmatched)" : "secret-shaped content; remove it or pass redact", { findings }));
  }

  async function commitAs(type: "library.commit" | "library.document", raw: Record<string, unknown>, request: RequestContext): Promise<object> {
    const owner = await ownerOf(raw, request);
    // KAI-156: input_hash covers `raw`, the body the client sent; `body`, with the owner kairosd
    // resolved, was hashed before, so its receipts still replay (receipted's legacyRaw).
    const body = { ...raw, project_id: owner.project.project_id, ...(owner.origin === null ? {} : { task_id: owner.origin.task_id }) };
    const kind: ArtifactKind = type === "library.document" ? "document" : (raw["kind"] as ArtifactKind);
    if (!(ARTIFACT_KINDS as readonly string[]).includes(kind)) return invalid(`kind must be one of ${ARTIFACT_KINDS.join(", ")}`);
    const name = raw["relative_path"];
    const unsafe = unsafeName(name);
    if (unsafe !== null) return invalid(`relative_path ${unsafe}`, { field: "relative_path" });
    const retention = raw["retention_class"] ?? defaultRetention(kind);
    if (!(RETENTION_CLASSES as readonly string[]).includes(retention as string)) return invalid(`retention_class must be one of ${RETENTION_CLASSES.join(", ")}`);
    const docRole = type === "library.document" ? (raw["doc_role"] ?? "reference") : null;
    if (docRole !== null && !(DOC_ROLES as readonly string[]).includes(docRole as string)) return invalid(`doc_role must be one of ${DOC_ROLES.join(", ")}`);
    const label = raw["label"] === undefined ? null : raw["label"];
    if (label !== null && (typeof label !== "string" || label.trim() === "" || label.length > 200)) return invalid("label must be 1 to 200 characters");
    if (label !== null && scanSecrets(label).length > 0) return failWith(kspError("E_SECRET_DETECTED", "secret-shaped label", { findings: scanSecrets(label) }));
    const workspaceId = raw["workspace_id"] === undefined ? null : str(raw["workspace_id"]) ?? invalid("workspace_id must be a UUID");
    const producer = producerOf(request);
    return serial(raw["command_id"], async () => {
      // Set once the effect has the bytes; released after the row commits or the commit fails.
      let unlock: (() => void) | null = null;
      try {
        const { result, receipt } = await receipted<CommitResult>(storage, {
          type,
          handler: LIBRARY_COMMANDS.commitArtifact,
          raw,
          legacyRaw: body,
          fields: COMMIT_FIELDS,
          role: request.role,
          codes,
          ...(options.now ? { now: options.now } : {}),
          effect: async () => {
            const { bytes, redaction } = gate(await readSource(raw), raw["redact"] === true);
            unlock = await lockBlob(sha256(bytes)); // Held until the row commits (finally below).
            const put = await blobs.put(bytes);
            if (put.repaired) trace("attention.library_blob_repaired", { hash: put.hash });
            return {
              id: newId(),
              project_id: owner.project.project_id,
              module_id: owner.module_id,
              origin_task_id: owner.origin?.task_id ?? null,
              workspace_id: workspaceId,
              kind,
              relative_path: name as string,
              hash: put.hash,
              size: put.size,
              media_type: str(raw["media_type"]) ?? mediaTypeFor(name as string),
              retention_class: retention,
              redaction,
              ...producer,
              label,
              doc_role: docRole,
            };
          },
        });
        return { ...result, receipt };
      } finally {
        (unlock as (() => void) | null)?.();
      }
    });
  }

  return {
    commit: (body, request) => commitAs("library.commit", body, request),
    document: (body, request) => commitAs("library.document", body, request),

    async list(body, request) {
      const view = await viewOf(body, request);
      const artifacts = await storage.query<ArtifactView[]>(LIBRARY_QUERIES.artifacts, {
        ...view.scope,
        ...(typeof body["kind"] === "string" ? { kind: body["kind"] } : {}),
        history: body["include_history"] === true,
      });
      const links = await storage.query<LinkView[]>(LIBRARY_QUERIES.links, { ...view.scope, removed: body["include_removed_links"] === true });
      const listed = body["verify"] === true
        ? await Promise.all(artifacts.map(async (a) => ({ ...a, verification: await blobs.verify(a.hash, a.size) })))
        : artifacts;
      return {
        project: { project_id: view.project.project_id, name: view.project.name },
        task: view.task === null ? null : { task_id: view.task.task_id, key: view.task.key, title: view.task.title },
        ...(view.module_id === undefined ? {} : { module_id: view.module_id }),
        modules: view.modules,
        design_docs: view.designDocs,
        artifacts: listed,
        links,
      };
    },

    async get(body) {
      const id = str(body["artifact_id"]) ?? invalid("artifact_id is required");
      const artifact = (await storage.query<ArtifactView | null>(LIBRARY_QUERIES.artifact, { artifact_id: id })) ?? notFound("no artifact with that artifact_id", { artifact_id: id });
      const verification = await blobs.verify(artifact.hash, artifact.size);
      if (body["content"] !== true || verification !== "ok") return { artifact, verification };
      const offset = body["offset"] === undefined ? 0 : body["offset"];
      if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) return invalid("offset must be a non-negative integer");
      const all = await blobs.read(artifact.hash, offset + GET_CHUNK_BYTES);
      const chunk = all.subarray(Math.min(offset, all.byteLength));
      return { artifact, verification, content_base64: chunk.toString("base64"), content_truncated: offset + chunk.byteLength < artifact.size };
    },

    async link(raw, request) {
      const owner = await ownerOf(raw, request);
      const targetKind = raw["target_kind"];
      const target = raw["target"];
      if (targetKind !== "url" && targetKind !== "file") return invalid("target_kind must be url or file");
      if (typeof target !== "string" || target.length === 0 || target.length > 2048) return invalid("target must be 1 to 2,048 characters");
      if (targetKind === "url") {
        let url: URL;
        try {
          url = new URL(target);
        } catch {
          return invalid("target is not a URL");
        }
        if (!["http:", "https:", "file:"].includes(url.protocol)) return invalid("a url link must be http, https, or file");
      } else if (!isAbsolute(target)) return invalid("a file link must be an absolute path");
      const label = raw["label"];
      if (typeof label !== "string" || label.trim() === "" || label.length > 200) return invalid("label must be 1 to 200 characters");
      const linkType = raw["link_type"] ?? "reference";
      if (typeof linkType !== "string" || !/^[a-z_]{1,32}$/.test(linkType)) return invalid("link_type must be 1 to 32 of a-z and _");
      const findings = scanSecrets(`${target}\n${label}`);
      if (findings.length > 0) return failWith(kspError("E_SECRET_DETECTED", "a link must not carry a credential (a token in a URL, user:password@)", { findings }));
      const body = { ...raw, project_id: owner.project.project_id, ...(owner.origin === null ? {} : { task_id: owner.origin.task_id }) };
      return serial(raw["command_id"], async () => {
        const { result, receipt } = await receipted<{ link: LinkView }>(storage, {
          type: "library.link",
          handler: LIBRARY_COMMANDS.addLink,
          raw,
          legacyRaw: body,
          fields: ["project_id", "module_id", "task_id", "target_kind", "target", "label", "link_type"],
          role: request.role,
          codes,
          ...(options.now ? { now: options.now } : {}),
          effect: async () => ({ id: newId(), project_id: owner.project.project_id, module_id: owner.module_id, origin_task_id: owner.origin?.task_id ?? null, target_kind: targetKind, target, label, link_type: linkType, ...producerOf(request) }),
        });
        return { ...result, receipt };
      });
    },

    async unlink(raw, request) {
      const linkId = str(raw["link_id"]) ?? invalid("link_id is required");
      return serial(raw["command_id"], async () => {
        const { result, receipt } = await receipted<{ link: LinkView }>(storage, {
          type: "library.unlink",
          handler: LIBRARY_COMMANDS.removeLink,
          raw,
          fields: ["link_id"],
          role: request.role,
          codes,
          ...(options.now ? { now: options.now } : {}),
          args: () => ({ link_id: linkId }),
        });
        return { ...result, receipt };
      });
    },

    async export(raw, request) {
      const view = await viewOf(raw, request);
      const destination = raw["destination"] === undefined ? join(support, "exports") : raw["destination"];
      if (typeof destination !== "string" || !isAbsolute(destination)) return invalid("destination must be an absolute directory");
      const body = { ...raw, project_id: view.project.project_id, ...(view.task === null ? {} : { task_id: view.task.task_id }) };
      return serial(raw["command_id"], async () => {
        const { result, receipt } = await receipted<object>(storage, {
          type: "library.export",
          handler: LIBRARY_COMMANDS.recordExport,
          raw,
          legacyRaw: body,
          fields: ["project_id", "task_id", "module_id", "destination"],
          role: request.role,
          codes,
          ...(options.now ? { now: options.now } : {}),
          effect: async () => {
            const artifacts = await storage.query<ArtifactView[]>(LIBRARY_QUERIES.artifacts, { ...view.scope, history: true, oldest_first: true });
            const links = await storage.query<LinkView[]>(LIBRARY_QUERIES.links, { ...view.scope, removed: true });
            const designDocs: DesignDoc[] = view.designDocs.map((d) => ({ module_id: d.module_id, path: d.path }));
            const scope: BundleScope = view.task !== null
              ? { kind: "task", task: view.task, modules: view.modules, taskDir: await taskDirOf(view.task.key), designDocs }
              : view.module_id === undefined ? { kind: "project" } : { kind: "module", module_id: view.module_id };
            const bundle = await writeBundle({ destination, project: view.project, scope, artifacts, links, blobs, appVersion: options.appVersion });
            const validation = await validateBundle(bundle.path);
            trace(validation.ok ? "library.exported" : "attention.library_export_invalid", { project_id: view.project.project_id, task_id: view.task?.task_id ?? null, scope: scope.kind, files: bundle.files, excluded: bundle.excluded.length, errors: validation.errors.length });
            return { result: { bundle, validation } };
          },
        });
        return { ...result, receipt };
      });
    },

    async delete(raw, request) {
      const id = str(raw["id"]) ?? invalid("id is required: an artifact_id or link_id from library list");
      const expected = raw["expected_revision"];
      if (expected !== undefined && expected !== null && (typeof expected !== "number" || !Number.isInteger(expected) || expected < 0)) return invalid("expected_revision must be a non-negative integer");
      return serial(raw["command_id"], async () => {
        const { result, receipt } = await receipted<DeleteResult>(storage, {
          type: "library.delete",
          handler: LIBRARY_COMMANDS.deleteItem,
          raw,
          fields: ["id", "expected_revision"],
          role: request.role,
          codes,
          ...(options.now ? { now: options.now } : {}),
          args: () => ({ id, ...(typeof expected === "number" ? { expected_revision: expected } : {}) }),
        });
        // After the commit: remove the blobs no artifact names any more. A replay repeats this,
        // which finishes a removal a crash interrupted; a blob named again since is kept.
        const removed: string[] = [];
        if (result.item === "artifact") {
          for (const hash of result.orphaned_hashes) {
            const unlock = await lockBlob(hash);
            try {
              const named = await storage.query<number>(LIBRARY_QUERIES.hashUses, { hash });
              if (named === 0 && (await blobs.remove(hash))) removed.push(hash);
            } catch (error) {
              trace("attention.library_blob_remove_failed", { hash, message: (error as Error).message.slice(0, 200) });
            } finally {
              unlock();
            }
          }
        }
        trace("library.deleted", { id, item: result.item, ...(result.item === "artifact" ? { versions: result.versions, blobs_removed: removed.length } : {}), replayed: receipt.replayed });
        const { orphaned_hashes: _hashes, ...answer } = result.item === "artifact" ? result : { ...result, orphaned_hashes: [] };
        return { ...answer, blobs_removed: removed.length, receipt };
      });
    },

    async validate(body) {
      const path = body["path"];
      if (typeof path !== "string" || !isAbsolute(path)) return invalid("path must be an absolute bundle directory");
      return validateBundle(path);
    },

    async start() {
      try {
        const removed = await blobs.cleanStaging();
        if (removed > 0) trace("library.staging_cleaned", { removed });
      } catch (error) {
        trace("attention.library_start_failed", { message: (error as Error).message });
      }
    },
  };

  /** `<support>/tasks/<KEY>` when it and `<support>/tasks` are real directories (M6 section 4.3 step 2). */
  async function taskDirOf(key: string): Promise<string | null> {
    if (unsafeName(key) !== null || key.includes("/")) return null;
    for (const dir of [join(support, "tasks"), join(support, "tasks", key)]) {
      try {
        const info = await lstat(dir);
        if (!info.isDirectory() || info.isSymbolicLink()) return null;
      } catch {
        return null;
      }
    }
    // SECURITY: Windows has folder links that lstat does not report, and an agent may write below tasks (CWE-59).
    return (await leavesRoot(support, join(support, "tasks", key))) ? null : join(support, "tasks", key);
  }
}
