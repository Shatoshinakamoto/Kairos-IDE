// `kairos library ...` (KAI-115; docs/modules/m7-library.md section 8): the M7 library over the
// library.* rows. Every change is one journaled Mutation with a receipt, so a lost answer is
// retried with the same command_id and never commits twice. `--file` sends the absolute path and
// kairosd reads the file; `--text` content is journaled as its SHA-256 only, as data.place's fact
// is (journal.ts). Inside an agent's tool shell the report token authenticates as `hook` and the
// task defaults to the agent's own.
// Resources belong to a project (the maintainer, 2026-12-02): `--project` names it directly, `--task` names
// it through a task (recorded as provenance), and a write goes to the task's linked module unless
// `--module <id>` or `--project-wide` says otherwise. `list --task` shows what the task draws on.
import { basename, isAbsolute, resolve } from "node:path";
import { type Parsed, UsageError } from "./args.js";
import type { Connection, RuntimeAuth } from "./connect.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { TEXT_JOURNALED_AS_HASH } from "./journal.js";
import { runMutation, type RunOptions, type RunResult } from "./runner.js";

/** Library types whose `--text` the journal keeps as a hash (`kairos retry <id> --text`). */
export const LIBRARY_TEXT_TYPES = TEXT_JOURNALED_AS_HASH;

export const LIBRARY_USAGE = `  kairos library commit <relative_path> (--file <path> | --text <text>) [<scope>]
                 [--kind evidence|prototype|report|document|other] [--retention pinned|task|cache]
                 [--label <text>] [--media-type <type>] [--redact]
  kairos library document <file> [--name <relative_path>] [--role guide|architecture|reference|plan|decision]
                 [<scope>] [--redact]
  kairos library list [<scope>] [--kind <kind>] [--history] [--verify]
  kairos library show <artifact_id> [--content]
  kairos library link <url|absolute-path> --label <text> [--type <link_type>] [<scope>]
  kairos library unlink <link_id>
  kairos library delete <artifact_id|link_id> [--revision N]
                 removes the item for good: every version of an artifact's name and the stored
                 files nothing else uses, or a link. --revision N refuses if the item changed
                 (an artifact's revision is its version count less one; a link's is 0).
  kairos library export [<scope>] [--dest <dir>]
  kairos library validate <bundle_dir>
    <scope> is --project <id|name> and/or --task <id|key>, plus --module <id> or --project-wide.
    Resources belong to the project; a task is recorded as where one came from. A write with
    --task goes to the task's linked module (development process), else project-wide. list and
    export with --task cover the task's view: project-wide, its module's, its module design file,
    and what it committed. In an agent's tool shell the task defaults to the agent's own.`;

export interface LibraryDeps {
  parse(argv: string[], extra: { value?: readonly string[]; boolean?: readonly string[] }): Parsed;
  endpointOf(args: Parsed): Endpoint;
  runOptions(args: Parsed, endpoint: Endpoint, auth: RuntimeAuth | null): RunOptions;
  query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>, auth: RuntimeAuth | null): Promise<T | ExitCode>;
  /** A task by UUIDv7 task_id, or by key. */
  findTask(connection: Connection, value: string): Promise<Record<string, unknown>>;
  /** A project by project_id, or by exact name (project.list); absent means project_id only. */
  findProject?(connection: Connection, value: string): Promise<Record<string, unknown>>;
  /** The report token from an agent's tool shell, or null. */
  auth: RuntimeAuth | null;
  mutationFlags: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KINDS = ["evidence", "prototype", "report", "document", "other"];
const short = (hash: unknown) => (typeof hash === "string" ? hash.slice(0, 12) : String(hash));
const size = (n: unknown) => {
  if (typeof n !== "number") return String(n);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
};

/** Where a resource lives: its module, or `project` for a project-wide one. */
export const scopeOf = (a: Record<string, unknown>): string => (typeof a["module_id"] === "string" ? a["module_id"] : "project");

/** One line per artifact: scope, name, kind, size, short hash, retention, and a flag when not verified ok. */
export function artifactLine(a: Record<string, unknown>): string {
  const flag = a["verification"] === undefined || a["verification"] === "ok" ? "" : `  !! ${String(a["verification"]).toUpperCase()}`;
  const role = a["doc_role"] ? `/${String(a["doc_role"])}` : "";
  return `${scopeOf(a).padEnd(8)} ${String(a["relative_path"]).padEnd(32)} ${`${String(a["kind"])}${role}`.padEnd(22)} ${size(a["size"]).padStart(9)}  ${short(a["hash"])}  ${String(a["retention_class"]).padEnd(6)} ${String(a["id"])}${a["head"] === false ? "  (superseded)" : ""}${flag}`;
}

export function linkLine(l: Record<string, unknown>): string {
  return `${String(l["position"]).padStart(3)}. [${scopeOf(l)}] ${String(l["label"])} <${String(l["target"])}> ${String(l["link_type"])}  ${String(l["id"])}${l["removed_at"] ? "  (removed)" : ""}`;
}

/** Human lines for a library Mutation result (also used by `kairos retry`). */
export function libraryLines(type: string, b: Record<string, unknown>): string[] {
  if (type === "library.commit" || type === "library.document") {
    const a = (b["artifact"] ?? {}) as Record<string, unknown>;
    return [
      `artifact    ${String(a["id"])}${b["deduplicated"] ? " (already stored: same bytes at this name)" : ""}`,
      `name        ${String(a["relative_path"])}`,
      `scope       ${a["module_id"] ? `module ${String(a["module_id"])}` : "project-wide"} in project ${String(a["project_id"])}`,
      ...(a["origin_task_id"] ? [`from task   ${String(a["origin_task_id"])}`] : []),
      `kind        ${String(a["kind"])}${a["doc_role"] ? ` (${String(a["doc_role"])})` : ""}`,
      `sha256      ${String(a["hash"])}`,
      `size        ${size(a["size"])}`,
      `retention   ${String(a["retention_class"])}`,
      ...(a["redaction"] === "redacted" ? ["redaction   secrets were replaced with [REDACTED:<rule>]"] : []),
      ...(a["supersedes"] ? [`supersedes  ${String(a["supersedes"])}`] : []),
    ];
  }
  if (type === "library.link" || type === "library.unlink") return [linkLine((b["link"] ?? {}) as Record<string, unknown>)];
  if (type === "library.delete") {
    const a = (b["artifact"] ?? null) as Record<string, unknown> | null;
    const versions = Number(b["versions"] ?? 1);
    return [
      ...(b["item"] === "artifact" && a !== null
        ? [`deleted     artifact ${String(a["relative_path"])} (${versions} version${versions === 1 ? "" : "s"})`, `scope       ${a["module_id"] ? `module ${String(a["module_id"])}` : "project-wide"} in project ${String(a["project_id"])}`]
        : [`deleted     link ${linkLine((b["link"] ?? {}) as Record<string, unknown>)}`]),
      `id          ${String(b["id"])}`,
      `revision    ${String(b["revision"])}`,
      `files       ${String(b["blobs_removed"] ?? 0)} stored file${b["blobs_removed"] === 1 ? "" : "s"} removed`,
    ];
  }
  if (type === "library.export") {
    const bundle = (b["bundle"] ?? {}) as Record<string, unknown>;
    const validation = (b["validation"] ?? {}) as Record<string, unknown>;
    const excluded = Array.isArray(bundle["excluded"]) ? (bundle["excluded"] as Record<string, unknown>[]) : [];
    return [
      `bundle      ${String(bundle["path"])}`,
      `manifest    sha256 ${String(bundle["manifest_sha256"])}`,
      `files       ${String(bundle["files"])} (${size(bundle["bytes"])})`,
      `validation  ${validation["ok"] === true ? "clean" : `FAILED (${(validation["errors"] as unknown[] | undefined)?.length ?? "?"} errors)`}`,
      `excluded    ${excluded.length}`,
      ...excluded.map((e) => `  - ${String(e["source"])}: ${String(e["reason"])}${Array.isArray(e["rules"]) ? ` (${(e["rules"] as string[]).join(", ")})` : ""}`),
    ];
  }
  return [];
}

export function validationLines(report: Record<string, unknown>): string[] {
  const errors = Array.isArray(report["errors"]) ? (report["errors"] as Record<string, unknown>[]) : [];
  return [
    `bundle      ${report["ok"] === true ? "clean" : "INVALID"}`,
    `format      ${String(report["format"])} v${String(report["version"])}`,
    `project     ${String(report["project_id"])}`,
    `scope       ${String(report["scope"])}${report["task_id"] ? ` ${String(report["task_id"])}` : ""}`,
    `files       ${String(report["files"])}`,
    ...errors.map((e) => `  ${String(e["code"])}${e["path"] ? ` ${String(e["path"])}` : ""}: ${String(e["message"])}`),
  ];
}

/** The library.commit body from the command line, without command_id. */
/** `--task`, `--project`, and `--module`/`--project-wide`, resolved to body fields (task_id, project_id, module_id). */
export type ScopeFields = { task_id?: string; project_id?: string; module_id?: string | null };

/** `--module <id>` or `--project-wide` (module_id null); neither leaves module_id out. */
export function moduleField(args: Parsed): { module_id?: string | null } {
  const module = args.value("module");
  if (module !== undefined && args.has("project-wide")) throw new UsageError("give --module <id> or --project-wide, not both");
  if (module !== undefined) return { module_id: module };
  return args.has("project-wide") ? { module_id: null } : {};
}

export function commitBody(args: Parsed, cwd: string, scope: ScopeFields): Record<string, unknown> {
  const name = args.positionals[0];
  if (name === undefined || args.positionals.length !== 1) throw new UsageError("library commit takes one <relative_path>, the artifact's name in its project or module");
  const file = args.value("file");
  const text = args.value("text");
  if ((file === undefined) === (text === undefined)) throw new UsageError("give exactly one of --file <path> or --text <text>");
  const kind = args.value("kind") ?? "evidence";
  if (!KINDS.includes(kind)) throw new UsageError(`--kind must be one of ${KINDS.join(", ")}`);
  return {
    ...scope,
    kind,
    relative_path: name,
    ...(file === undefined ? { text } : { path: isAbsolute(file) ? file : resolve(cwd, file) }),
    ...(args.value("retention") === undefined ? {} : { retention_class: args.value("retention") }),
    ...(args.value("label") === undefined ? {} : { label: args.value("label") }),
    ...(args.value("media-type") === undefined ? {} : { media_type: args.value("media-type") }),
    ...(args.has("redact") ? { redact: true } : {}),
  };
}

export function documentBody(args: Parsed, cwd: string, scope: ScopeFields): Record<string, unknown> {
  const file = args.positionals[0];
  if (file === undefined || args.positionals.length !== 1) throw new UsageError("library document takes one <file>");
  const path = isAbsolute(file) ? file : resolve(cwd, file);
  const name = args.value("name") ?? basename(path); // not split("/"): a Windows path has backslashes
  return {
    ...scope,
    relative_path: name,
    path,
    doc_role: args.value("role") ?? "reference",
    ...(args.has("redact") ? { redact: true } : {}),
  };
}

export function linkBody(args: Parsed, scope: ScopeFields): Record<string, unknown> {
  const target = args.positionals[0];
  if (target === undefined || args.positionals.length !== 1) throw new UsageError("library link takes one <url|absolute-path>");
  const label = args.value("label");
  if (label === undefined) throw new UsageError("--label is required");
  // isAbsolute, not a leading "/": C:\notes.md is a file on Windows. On Mac and Linux the two mean the same.
  const targetKind = isAbsolute(target) ? "file" : "url";
  return { ...scope, target_kind: targetKind, target, label, ...(args.value("type") === undefined ? {} : { link_type: args.value("type") }) };
}

export async function libraryCommand(verb: string | undefined, argv: string[], io: Io, deps: LibraryDeps, cwd = process.cwd()): Promise<ExitCode> {
  const scopeFlags = ["task", "project", "module"] as const;
  const flags = {
    commit: { value: [...scopeFlags, "file", "text", "kind", "retention", "label", "media-type", ...deps.mutationFlags], boolean: ["redact", "project-wide"] },
    document: { value: [...scopeFlags, "name", "role", ...deps.mutationFlags], boolean: ["redact", "project-wide"] },
    list: { value: [...scopeFlags, "kind"], boolean: ["history", "verify", "project-wide"] },
    show: { value: [], boolean: ["content"] },
    link: { value: [...scopeFlags, "label", "type", ...deps.mutationFlags], boolean: ["project-wide"] },
    unlink: { value: [...deps.mutationFlags] },
    delete: { value: ["revision", ...deps.mutationFlags] },
    export: { value: [...scopeFlags, "dest", ...deps.mutationFlags], boolean: ["project-wide"] },
    validate: { value: [] },
  } as const;
  if (verb === undefined || !(verb in flags)) throw new UsageError(`unknown library command ${verb ?? "(none)"}\nusage:\n${LIBRARY_USAGE}`);
  const args = deps.parse(argv, flags[verb as keyof typeof flags]);
  if (args.rest.length) throw new UsageError("library commands take no arguments after --");
  const endpoint = deps.endpointOf(args);
  const auth = deps.auth;
  const json = args.has("json");

  /**
   * The scope flags as body fields. Without --task or --project, an agent's shell leaves both out
   * (kairosd uses the agent's own task); anywhere else one of them is required.
   */
  const scope = async (): Promise<ScopeFields | ExitCode> => {
    const task = args.value("task");
    const project = args.value("project");
    const module = moduleField(args);
    if (task === undefined && project === undefined && auth === null) {
      throw new UsageError("give --project <id|name> or --task <id|key> outside an agent's tool shell (KAIROS_REPORT_TOKEN unset)");
    }
    const out: ScopeFields = { ...module };
    if (task !== undefined) {
      if (UUID.test(task)) out.task_id = task;
      else {
        const found = await deps.query(endpoint, io, (c) => deps.findTask(c, task), auth);
        if (typeof found === "number") return found;
        out.task_id = String(found["task_id"]);
      }
    }
    if (project !== undefined) {
      if (UUID.test(project) || deps.findProject === undefined) out.project_id = project;
      else {
        const found = await deps.query(endpoint, io, (c) => deps.findProject!(c, project), auth);
        if (typeof found === "number") return found;
        out.project_id = String(found["project_id"]);
      }
    }
    return out;
  };
  // KAI-156: library.delete is desktop and cli only (a report token never erases evidence), so it
  // always connects with the CLI token, also inside an agent's tool shell.
  const mutate = async (type: string, body: Record<string, unknown>): Promise<ExitCode> => {
    const result: RunResult = await runMutation(type, body, deps.runOptions(args, endpoint, type === "library.delete" ? null : auth));
    const code = printResult(io, result, json, (b) => libraryLines(type, b));
    // An export whose own validation failed is a failed command for scripts, though it was receipted.
    if (code === EXIT.ok && type === "library.export" && result.response?.ok && (result.response.body["validation"] as { ok?: boolean } | undefined)?.ok !== true) return EXIT.failed;
    return code;
  };

  switch (verb) {
    case "commit":
    case "document": {
      const fields = await scope();
      if (typeof fields === "number") return fields;
      return mutate(`library.${verb}`, verb === "commit" ? commitBody(args, cwd, fields) : documentBody(args, cwd, fields));
    }
    case "link": {
      const fields = await scope();
      if (typeof fields === "number") return fields;
      return mutate("library.link", linkBody(args, fields));
    }
    case "unlink": {
      const id = args.positionals[0];
      if (id === undefined || args.positionals.length !== 1) throw new UsageError("library unlink takes one <link_id>");
      return mutate("library.unlink", { link_id: id });
    }
    case "delete": {
      const id = args.positionals[0];
      if (id === undefined || args.positionals.length !== 1 || !UUID.test(id)) throw new UsageError("library delete takes one <artifact_id|link_id> from kairos library list");
      const revision = args.value("revision");
      if (revision !== undefined && !/^\d+$/.test(revision)) throw new UsageError("--revision takes a whole number");
      return mutate("library.delete", { id, ...(revision === undefined ? {} : { expected_revision: Number(revision) }) });
    }
    case "export": {
      if (args.positionals.length) throw new UsageError("library export takes a scope and --dest");
      const fields = await scope();
      if (typeof fields === "number") return fields;
      const dest = args.value("dest");
      return mutate("library.export", { ...fields, ...(dest === undefined ? {} : { destination: isAbsolute(dest) ? dest : resolve(cwd, dest) }) });
    }
    case "list": {
      if (args.positionals.length) throw new UsageError("library list takes a scope, --kind, --history and --verify");
      const fields = await scope();
      if (typeof fields === "number") return fields;
      const body = await deps.query(endpoint, io, (c) => c.call("library.list", {
        ...fields,
        ...(args.value("kind") === undefined ? {} : { kind: args.value("kind") }),
        ...(args.has("history") ? { include_history: true } : {}),
        ...(args.has("verify") ? { verify: true } : {}),
      }), auth);
      if (typeof body === "number") return body;
      if (json) {
        io.out(`${JSON.stringify(body)}\n`);
        return EXIT.ok;
      }
      const t = body["task"] as Record<string, unknown> | null;
      const p = body["project"] as Record<string, unknown>;
      const modules = (body["modules"] as string[] | undefined) ?? [];
      const designs = (body["design_docs"] as Record<string, unknown>[] | undefined) ?? [];
      const artifacts = body["artifacts"] as Record<string, unknown>[];
      const links = body["links"] as Record<string, unknown>[];
      const moduleOnly = Object.hasOwn(body, "module_id") ? ` (${body["module_id"] === null ? "project-wide only" : `module ${String(body["module_id"])}`})` : "";
      io.out([
        t === null ? `library ${String(p["name"])}${moduleOnly}` : `library ${String(t["key"])}: ${String(t["title"])}`,
        `project     ${String(p["name"])} ${String(p["project_id"])}`,
        ...(t === null ? [] : [`draws on    project-wide${modules.length ? `, module ${modules.join(", ")}` : ""}, and what ${String(t["key"])} committed`]),
        ...designs.map((d) => `design      ${String(d["module_id"]).padEnd(8)} ${String(d["name"])}  ${String(d["path"])}`),
        `artifacts   ${artifacts.length}`,
        ...artifacts.map((a) => `  ${artifactLine(a)}`),
        `links       ${links.length}`,
        ...links.map((l) => `  ${linkLine(l)}`),
      ].join("\n") + "\n");
      return artifacts.some((a) => a["verification"] !== undefined && a["verification"] !== "ok") ? EXIT.failed : EXIT.ok;
    }
    case "show": {
      const id = args.positionals[0];
      if (id === undefined || args.positionals.length !== 1) throw new UsageError("library show takes one <artifact_id>");
      const body = await deps.query(endpoint, io, async (c) => {
        const first = await c.call("library.get", { artifact_id: id, ...(args.has("content") ? { content: true } : {}) });
        if (!args.has("content") || typeof first["content_base64"] !== "string") return { first, content: null as Buffer | null };
        const parts = [Buffer.from(first["content_base64"], "base64")];
        let offset = parts[0]!.byteLength;
        for (let more = first["content_truncated"] === true; more; ) {
          const next = await c.call("library.get", { artifact_id: id, content: true, offset });
          const bytes = Buffer.from(String(next["content_base64"] ?? ""), "base64");
          if (bytes.byteLength === 0) break;
          parts.push(bytes);
          offset += bytes.byteLength;
          more = next["content_truncated"] === true;
        }
        return { first, content: Buffer.concat(parts) };
      }, auth);
      if (typeof body === "number") return body;
      const a = body.first["artifact"] as Record<string, unknown>;
      const verification = String(body.first["verification"]);
      if (json) io.out(`${JSON.stringify(body.first)}\n`);
      else if (body.content !== null) io.out(body.content.toString("utf8"));
      else {
        io.out([
          `artifact    ${String(a["id"])}`,
          `name        ${String(a["relative_path"])}`,
          `kind        ${String(a["kind"])}${a["doc_role"] ? ` (${String(a["doc_role"])})` : ""}`,
          `media       ${String(a["media_type"])}`,
          `size        ${size(a["size"])}`,
          `sha256      ${String(a["hash"])}`,
          `verified    ${verification === "ok" ? "ok" : `${verification.toUpperCase()}: the stored bytes do not match this hash`}`,
          `retention   ${String(a["retention_class"])}`,
          `producer    ${String(a["producer_kind"])}${a["producer_id"] ? ` ${String(a["producer_id"])}` : ""}`,
          `created     ${String(a["created_at"])}${a["head"] === false ? " (superseded)" : ""}`,
          ...(a["supersedes"] ? [`supersedes  ${String(a["supersedes"])}`] : []),
          ...(a["label"] ? [`label       ${String(a["label"])}`] : []),
        ].join("\n") + "\n");
      }
      return verification === "ok" ? EXIT.ok : EXIT.failed;
    }
    case "validate": {
      const dir = args.positionals[0];
      if (dir === undefined || args.positionals.length !== 1) throw new UsageError("library validate takes one <bundle_dir>");
      const path = isAbsolute(dir) ? dir : resolve(cwd, dir);
      const report = await deps.query(endpoint, io, (c) => c.call("library.validate", { path }), auth);
      if (typeof report === "number") return report;
      io.out(json ? `${JSON.stringify(report)}\n` : `${validationLines(report).join("\n")}\n`);
      return report["ok"] === true ? EXIT.ok : EXIT.failed;
    }
  }
  return EXIT.usage;
}
