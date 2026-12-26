// `file.compile_latex` (KAI-122 lane I; the maintainer 2026-12-04): a .tex file under a Files root,
// compiled to PDF by Tectonic (tectonic.ts) and answered in windows. Schema: latex.schema.json.
//
// - Paths follow file.read's rules (files-api/paths.ts): relative, no `..`, no `.git`, symlinks
//   only inside the root. The main file is the opened .tex, run from its own folder, unless its
//   first lines carry `% !TEX root = <path>` (relative to its folder, inside the root).
// - Every run writes only below `<cacheDir>/work/<random>`, never into the root.
// - Cache: an output's id is the SHA-256 of the engine version, the root, the main file and the
//   content hash of every file the run read inside the root (Tectonic's --makefile-rules list).
//   `<cacheDir>/index/<sha256(root, main)>.json` remembers the last good output and its inputs; a
//   later open re-hashes those inputs (a stat-keyed memo skips unchanged files) and answers from
//   `<cacheDir>/out/<id>/` when they all match. Failed runs are not cached, so fixing an \input
//   file shows at once; they still coalesce with a run already in flight.
// - Concurrent opens of the same main file share one run; at most `maxConcurrent` runs at once.
// - Limits: `timeoutMs` per run (90 s), `maxPdfBytes` per PDF (25,000,000), LOG_MAX_BYTES of log,
//   PDF_WINDOW_BYTES of PDF per answer, so a body stays under the 262,144-byte KSP control cap.
import { createHash, randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { replaceFile } from "@kairos/domain";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, KspFailure } from "../ksp/handlers.js";
import { normalizePath, resolveInside } from "../files-api/paths.js";
import type { RootResolver } from "../files-api/service.js";
import { defaultHiddenFolders, defaultTectonicCacheDir, findTectonic, installFolder, runBounded, sandboxProfile, type RunOptions, type RunResult } from "./tectonic.js";

/** Per-run time limit (a new limit for this method, KAI-122 lane I): first use downloads bundle files. */
export const COMPILE_TIMEOUT_MS = 90_000;
/** A PDF larger than this is refused (failed, output_too_large). */
export const PDF_MAX_BYTES = 25_000_000;
/** PDF bytes per answer; base64 makes them 174,764 characters. */
export const PDF_WINDOW_BYTES = 131_072;
/** Log bytes kept per output (the tail). */
export const LOG_MAX_BYTES = 49_152;
/** At most this many parsed errors per answer. */
export const ERRORS_MAX = 20;
/** An answer's encoded body stays under this (the KSP control cap is 262,144). */
export const BODY_BUDGET = 250_000;
/** Runs at once across all files. */
export const MAX_CONCURRENT = 2;
/** Outputs kept in the cache (oldest dropped first), and their total bytes. */
export const CACHE_MAX_OUTPUTS = 64;
export const CACHE_MAX_BYTES = 512 * 1024 * 1024;
/** Inputs tracked per output; more than this and the output is not cached. */
export const DEPS_MAX = 2_000;
/** `ulimit -f` for a run, in 512-byte blocks (100 MB): bounds what a runaway document can write. */
export const FILE_SIZE_LIMIT_BLOCKS = 204_800;
const MAGIC_SCAN_BYTES = 4_096;
/** How much of a file is searched for \\documentclass before calling it a part, not a main file. */
const MAIN_SCAN_BYTES = 1024 * 1024;

export type LatexStatus = "compiled" | "failed" | "unavailable";
export type LatexReason = "errors" | "timeout" | "output_too_large" | "tectonic_missing" | "spawn_failed" | "not_tex" | "not_main";
export type LatexError = { file: string | null; line: number | null; message: string };

export interface LatexService {
  compile(body: Record<string, unknown>): Promise<object>;
}

export type LatexOptions = {
  resolver: RootResolver;
  /** kairosd's cache folder for this module, e.g. `<support>/cache/latex`. */
  cacheDir: string;
  trace?: (event: string, fields: object) => void;
  now?: () => number;
  /** Finds the binary each run, so installing Tectonic later needs no restart. */
  findBinary?: () => Promise<string | null>;
  timeoutMs?: number;
  maxPdfBytes?: number;
  maxConcurrent?: number;
  /** Tectonic's bundle cache, passed as TECTONIC_CACHE_DIR. */
  tectonicCacheDir?: string;
  /** Wrap runs in sandbox-exec (default: on macOS). */
  sandbox?: boolean;
  /** Test seam: the process runner. */
  run?: (options: RunOptions) => Promise<RunResult>;
};

type Meta = {
  root: string;
  main_path: string;
  engine_version: string;
  duration_ms: number;
  compiled_at: string;
  log: string;
  log_truncated: boolean;
  errors: LatexError[];
  pdf_size: number;
  pdf_sha256: string;
};

type Outcome = {
  status: LatexStatus;
  reason: LatexReason | null;
  message: string | null;
  output_id: string | null;
  cached: boolean;
  engine: { name: "tectonic"; version: string } | null;
  duration_ms: number;
  compiled_at: string | null;
  log: string;
  log_truncated: boolean;
  errors: LatexError[];
  pdfPath: string | null;
  pdf_size: number;
  pdf_sha256: string;
};

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const ID = /^[0-9a-f]{64}$/;

/** Strips ANSI escapes and control characters other than tab and newline; CRLF becomes LF. */
export function cleanLog(text: string): string {
  // Matching control characters is the point here (terminal escapes in Tectonic's output).
  // oxlint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

/** The last `max` bytes of `text` (UTF-8), cut at a line start when one is near. */
export function tailBytes(text: string, max: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return { text, truncated: false };
  let start = bytes.length - max;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  let cut = bytes.subarray(start).toString("utf8");
  const newline = cut.indexOf("\n");
  if (newline >= 0 && newline < 512) cut = cut.slice(newline + 1);
  return { text: cut, truncated: true };
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** Error lines from Tectonic's output: `error: file:line: message` first, then other `error:` lines. */
export function parseErrors(log: string): LatexError[] {
  const located: LatexError[] = [];
  const plain: LatexError[] = [];
  const generic = /^(something bad happened inside|the XeTeX engine had an unrecoverable error|the xdvipdfmx engine had an unrecoverable error)/;
  for (const line of log.split("\n")) {
    const match = /^error: (.+?):(\d+): (.+)$/.exec(line);
    if (match) {
      located.push({ file: clip(match[1]!, 240), line: Number(match[2]), message: clip(match[3]!.trim(), 240) });
      continue;
    }
    const other = /^error: (.+)$/.exec(line);
    if (other && !generic.test(other[1]!)) plain.push({ file: null, line: null, message: clip(other[1]!.trim(), 240) });
  }
  const seen = new Set<string>();
  const out: LatexError[] = [];
  for (const error of [...located, ...plain]) {
    const key = `${error.file}:${error.line}:${error.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(error);
    if (out.length >= ERRORS_MAX) break;
  }
  return out;
}

/** True when `text` has an uncommented \\documentclass (or LaTeX 2.09 \\documentstyle): a main file. */
export function isMainFile(text: string): boolean {
  return /^[^%\n]*\\document(class|style)\b/m.test(text);
}

/** The `% !TEX root = <path>` target in a file's first lines, or null. */
export function magicRoot(head: string): string | null {
  for (const line of head.split(/\r?\n/).slice(0, 40)) {
    const match = /^\s*%\s*!\s*TEX\s+root\s*=\s*(.+?)\s*$/i.exec(line);
    if (match) return match[1]!;
  }
  return null;
}

/**
 * Inputs from Tectonic's --makefile-rules file. Tectonic names a file it read relative to the
 * main folder as `<outdir>/<name>` (it joins the output folder), and absolute names as they are;
 * both are mapped back to paths under `mainDir`.
 *
 * Tectonic 0.17 does not escape spaces in these names (a task folder lives under
 * "Application Support"), and every name it writes is absolute. So a whitespace-separated piece
 * that is not absolute (Windows: `C:\...`) continues the name before it, joined by one space. An escaped
 * space (`\ `, as make writes it) is kept too.
 */
export function parseDepsFile(text: string, outDir: string, mainDir: string): string[] {
  const joined = text.replace(/\\\r?\n/g, " ");
  const colon = joined.search(/(?<!\\):(\s|$)/);
  if (colon < 0) return [];
  const pieces: string[] = [];
  let current = "";
  const rest = joined.slice(colon + 1);
  for (let i = 0; i < rest.length; i += 1) {
    const ch = rest[i]!;
    if (ch === "\\" && i + 1 < rest.length && rest[i + 1] === " ") {
      current += " ";
      i += 1;
    } else if (/\s/.test(ch)) {
      if (current !== "") pieces.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current !== "") pieces.push(current);
  const names: string[] = [];
  for (const piece of pieces) {
    if (names.length > 0 && !isAbsolute(piece)) names[names.length - 1] += ` ${piece}`;
    else names.push(piece);
  }
  const out: string[] = [];
  for (const name of names) {
    let absolute: string;
    if (name.startsWith(`${outDir}${sep}`)) absolute = join(mainDir, name.slice(outDir.length + 1));
    else if (isAbsolute(name)) absolute = name;
    else absolute = join(mainDir, name);
    out.push(absolute);
  }
  return [...new Set(out)];
}

const timestamp = (ms: number): string => new Date(ms).toISOString();

export function createLatexService(options: LatexOptions): LatexService {
  const { resolver, cacheDir } = options;
  const trace = options.trace ?? (() => {});
  const now = options.now ?? Date.now;
  const findBinary = options.findBinary ?? (() => findTectonic());
  const timeoutMs = options.timeoutMs ?? COMPILE_TIMEOUT_MS;
  const maxPdfBytes = options.maxPdfBytes ?? PDF_MAX_BYTES;
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT;
  const tectonicCacheDir = options.tectonicCacheDir ?? defaultTectonicCacheDir();
  const sandbox = options.sandbox ?? process.platform === "darwin";
  const run = options.run ?? runBounded;
  const indexDir = join(cacheDir, "index");
  const outDir = join(cacheDir, "out");
  const workDir = join(cacheDir, "work");

  // ---- small helpers ----
  const versions = new Map<string, string>();
  async function engineVersion(binary: string): Promise<string> {
    const known = versions.get(binary);
    if (known !== undefined) return known;
    const result = await run({ command: binary, args: ["--version"], cwd: "/", env: { PATH: "/usr/bin:/bin" }, timeoutMs: 10_000, captureBytes: 4_096 });
    const match = /Tectonic\s+(\S+)/i.exec(result.output);
    const version = match ? match[1]!.slice(0, 128) : "unknown";
    if (result.code === 0) versions.set(binary, version);
    return version;
  }

  const hashMemo = new Map<string, { key: string; hash: string }>();
  async function contentHash(path: string, info: Stats): Promise<string> {
    const key = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const hit = hashMemo.get(path);
    if (hit?.key === key) return hit.hash;
    const hash = sha256(await readFile(path));
    hashMemo.set(path, { key, hash });
    if (hashMemo.size > 4_096) hashMemo.delete(hashMemo.keys().next().value!);
    return hash;
  }

  /** Hashes inputs given as root-relative paths; null when one is gone or unreadable. */
  async function hashInputs(root: string, paths: readonly string[]): Promise<string[] | null> {
    const out: string[] = [];
    for (const rel of paths) {
      try {
        const found = await resolveInside(root, normalizePath(rel), rel);
        if (!found.exists || !found.stat.isFile()) return null;
        out.push(`${rel}\0${await contentHash(found.real, found.stat)}`);
      } catch {
        return null;
      }
    }
    return out;
  }

  const outputId = (version: string, root: string, main: string, hashed: readonly string[]): string =>
    sha256([`tectonic ${version}`, root, main, ...[...hashed].sort()].join("\n"));
  const indexPath = (root: string, main: string): string => join(indexDir, `${sha256(`${root}\0${main}`)}.json`);

  async function readMeta(id: string): Promise<Meta | null> {
    try {
      return JSON.parse(await readFile(join(outDir, id, "meta.json"), "utf8")) as Meta;
    } catch {
      return null;
    }
  }

  function fromMeta(id: string, meta: Meta, cached: boolean): Outcome {
    return {
      status: "compiled", reason: null, message: null, output_id: id, cached,
      engine: { name: "tectonic", version: meta.engine_version }, duration_ms: meta.duration_ms, compiled_at: meta.compiled_at,
      log: meta.log, log_truncated: meta.log_truncated, errors: meta.errors,
      pdfPath: join(outDir, id, "out.pdf"), pdf_size: meta.pdf_size, pdf_sha256: meta.pdf_sha256,
    };
  }

  async function lookup(root: string, main: string, binary: string): Promise<Outcome | null> {
    let index: { output_id: string; inputs: string[] };
    try {
      index = JSON.parse(await readFile(indexPath(root, main), "utf8")) as typeof index;
    } catch {
      return null;
    }
    if (!ID.test(index.output_id) || !Array.isArray(index.inputs)) return null;
    const hashed = await hashInputs(root, index.inputs);
    if (hashed === null) return null;
    const id = outputId(await engineVersion(binary), root, main, hashed);
    if (id !== index.output_id) return null;
    const meta = await readMeta(id);
    if (meta === null || meta.root !== root || meta.main_path !== main) return null;
    try {
      const info = await stat(join(outDir, id, "out.pdf"));
      if (info.size !== meta.pdf_size) return null;
    } catch {
      return null;
    }
    return fromMeta(id, meta, true);
  }

  async function prune(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(outDir);
    } catch {
      return;
    }
    const entries: { name: string; mtime: number; size: number }[] = [];
    for (const name of names) {
      try {
        const info = await stat(join(outDir, name, "out.pdf"));
        entries.push({ name, mtime: info.mtimeMs, size: info.size });
      } catch {
        entries.push({ name, mtime: 0, size: 0 });
      }
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    let total = 0;
    for (const [index, entry] of entries.entries()) {
      total += entry.size;
      if (index >= CACHE_MAX_OUTPUTS || total > CACHE_MAX_BYTES) await rm(join(outDir, entry.name), { recursive: true, force: true });
    }
  }

  // ---- one run ----
  async function compileNow(root: string, main: string, binary: string): Promise<Outcome> {
    const version = await engineVersion(binary);
    const engine = { name: "tectonic" as const, version };
    const mainAbs = join(root, ...main.split("/"));
    const mainDir = dirname(mainAbs);
    // Real paths throughout: the sandbox matches resolved paths (/var is /private/var on macOS).
    const name = `${process.pid}-${randomBytes(8).toString("hex")}`;
    await mkdir(join(workDir, name), { recursive: true, mode: 0o700 });
    const work = join(await realpath(workDir), name);
    const out = join(work, "out");
    const tmp = join(work, "tmp");
    await mkdir(out, { mode: 0o700 });
    await mkdir(tmp, { mode: 0o700 });
    await mkdir(tectonicCacheDir, { recursive: true }).catch(() => {});
    const engineCache = await realpath(tectonicCacheDir).catch(() => tectonicCacheDir);
    const depsFile = join(work, "deps.mk");
    const tectonicArgs = ["--untrusted", "--color", "never", "--keep-logs", "-o", out, "--makefile-rules", depsFile, mainAbs];
    let command = binary;
    let args: string[] = tectonicArgs;
    if (sandbox) {
      const profile = join(work, "sandbox.sb");
      await writeFile(profile, sandboxProfile({ read: [root, await installFolder(binary)], write: [work, engineCache], hide: await defaultHiddenFolders() }), { mode: 0o600 });
      command = "/bin/sh";
      args = ["-c", `ulimit -f ${FILE_SIZE_LIMIT_BLOCKS}; exec /usr/bin/sandbox-exec -f "$0" "$@"`, profile, binary, ...tectonicArgs];
    }
    const env: NodeJS.ProcessEnv = { HOME: process.env["HOME"] ?? "", PATH: "/usr/bin:/bin", TMPDIR: tmp, TECTONIC_CACHE_DIR: engineCache, LANG: "en_US.UTF-8" };
    if (process.platform === "win32") Object.assign(env, { PATH: "", TEMP: tmp, TMP: tmp, SystemRoot: process.env["SystemRoot"], USERPROFILE: process.env["USERPROFILE"] });
    const mainBefore = await hashInputs(root, [main]);
    const started = now();
    try {
      const result = await run({ command, args, cwd: mainDir, env, timeoutMs });
      // The run's private folder means nothing to the reader: `Writing \`main.pdf\`` reads better.
      const log = tailBytes(cleanLog(result.output).split(`${out}${sep}`).join("").split(work).join("<work>"), LOG_MAX_BYTES);
      const errors = parseErrors(log.text);
      const base: Omit<Outcome, "status" | "reason" | "message"> = {
        output_id: null, cached: false, engine, duration_ms: result.durationMs, compiled_at: timestamp(started),
        log: log.text, log_truncated: log.truncated || result.outputTruncated, errors, pdfPath: null, pdf_size: 0, pdf_sha256: "",
      };
      trace("latex.compile", { main, code: result.code, signal: result.signal, timed_out: result.timedOut, duration_ms: result.durationMs, errors: errors.length });
      if (result.spawnError !== null) return { ...base, status: "unavailable", reason: "spawn_failed", message: `Tectonic could not be started (${clip(result.spawnError, 200)}).` };
      if (result.timedOut) return { ...base, status: "failed", reason: "timeout", message: `LaTeX did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped.` };
      const pdfName = `${posix.basename(main).replace(/\.tex$/i, "")}.pdf`;
      const pdf = join(out, pdfName);
      let pdfInfo: Stats | null = null;
      try {
        pdfInfo = await stat(pdf);
      } catch {
        pdfInfo = null;
      }
      if (result.code !== 0 || pdfInfo === null || !pdfInfo.isFile()) {
        const count = errors.length;
        const message = result.signal === "SIGXFSZ" ? "LaTeX wrote more than the file size limit and was stopped."
          : count > 0 ? `LaTeX stopped with ${count === ERRORS_MAX ? `${count} or more errors` : count === 1 ? "1 error" : `${count} errors`}.`
          : "LaTeX produced no PDF.";
        return { ...base, status: "failed", reason: "errors", message };
      }
      if (pdfInfo.size > maxPdfBytes) return { ...base, status: "failed", reason: "output_too_large", message: `The PDF is ${pdfInfo.size} bytes, over the ${maxPdfBytes}-byte limit.` };
      // Inputs inside the root, as root-relative paths; the sandbox refused everything else.
      let inputs: string[] | null = null;
      try {
        const listed = parseDepsFile(await readFile(depsFile, "utf8"), out, mainDir);
        const rels = new Set<string>([main]);
        for (const path of listed) {
          const rel = relative(root, path);
          if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
          rels.add(rel.split(sep).join("/"));
        }
        inputs = rels.size <= DEPS_MAX ? [...rels].sort() : null;
      } catch {
        inputs = null;
      }
      const hashed = inputs === null ? null : await hashInputs(root, inputs);
      const mainAfter = await hashInputs(root, [main]);
      const bytes = await readFile(pdf);
      // Without a stable input list the output still answers, under an id no index points at.
      const id = hashed !== null ? outputId(version, root, main, hashed) : sha256(`${root}\0${main}\0${randomBytes(16).toString("hex")}`);
      const meta: Meta = {
        root, main_path: main, engine_version: version, duration_ms: result.durationMs, compiled_at: timestamp(started),
        log: log.text, log_truncated: base.log_truncated, errors, pdf_size: bytes.length, pdf_sha256: `sha256:${sha256(bytes)}`,
      };
      const target = join(outDir, id);
      const staging = join(work, "entry");
      await mkdir(staging, { mode: 0o700 });
      await writeFile(join(staging, "out.pdf"), bytes, { mode: 0o600 });
      await writeFile(join(staging, "meta.json"), JSON.stringify(meta), { mode: 0o600 });
      await mkdir(outDir, { recursive: true, mode: 0o700 });
      await rm(target, { recursive: true, force: true });
      await replaceFile(staging, target);
      const unchanged = mainBefore !== null && mainAfter !== null && mainBefore[0] === mainAfter[0];
      if (hashed !== null && unchanged) {
        await mkdir(indexDir, { recursive: true, mode: 0o700 });
        const temp = `${indexPath(root, main)}.${randomBytes(4).toString("hex")}.tmp`;
        await writeFile(temp, JSON.stringify({ output_id: id, inputs }), { mode: 0o600 });
        await replaceFile(temp, indexPath(root, main));
      }
      await prune();
      return fromMeta(id, meta, false);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  // ---- coalescing and the concurrency gate ----
  const inFlight = new Map<string, Promise<Outcome>>();
  let running = 0;
  const waiting: (() => void)[] = [];
  async function gated<T>(work: () => Promise<T>): Promise<T> {
    if (running >= maxConcurrent) await new Promise<void>((resolve) => waiting.push(resolve));
    running += 1;
    try {
      return await work();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  }

  async function outcomeFor(root: string, main: string, force: boolean): Promise<Outcome> {
    const key = `${root}\0${main}`;
    const pending = inFlight.get(key);
    if (pending !== undefined) return pending;
    const binary = await findBinary();
    if (binary === null) {
      return {
        status: "unavailable", reason: "tectonic_missing",
        message: "Tectonic is not installed, so LaTeX cannot be compiled. Install it with `brew install tectonic`.",
        output_id: null, cached: false, engine: null, duration_ms: 0, compiled_at: null, log: "", log_truncated: false, errors: [], pdfPath: null, pdf_size: 0, pdf_sha256: "",
      };
    }
    if (!force) {
      const hit = await lookup(root, main, binary);
      if (hit !== null) return hit;
    }
    const again = inFlight.get(key);
    if (again !== undefined) return again;
    const promise = gated(() => compileNow(root, main, binary)).finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  }

  // ---- the answer ----
  async function window(pdfPath: string, size: number, offset: number): Promise<{ data: string; eof: boolean }> {
    if (offset > size) return invalid("offset is past the end of the PDF", { offset, size });
    const length = Math.min(PDF_WINDOW_BYTES, size - offset);
    const handle = await open(pdfPath, "r");
    try {
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      if (filled !== length) return failWith(kspError("E_NOT_FOUND", "the compiled PDF changed while it was read", { reason: "output_gone" }));
      return { data: buffer.toString("base64"), eof: offset + length >= size };
    } finally {
      await handle.close();
    }
  }

  async function answer(path: string, main: string, outcome: Outcome, offset: number, withLog: boolean): Promise<object> {
    let pdf: object | null = null;
    if (outcome.status === "compiled" && outcome.pdfPath !== null) {
      let read;
      try {
        read = await window(outcome.pdfPath, outcome.pdf_size, offset);
      } catch (error) {
        if (error instanceof KspFailure) throw error;
        return failWith(kspError("E_NOT_FOUND", "the compiled PDF is no longer in the cache; compile again", { reason: "output_gone" }));
      }
      pdf = { size: outcome.pdf_size, sha256: outcome.pdf_sha256, offset, data_base64: read.data, eof: read.eof };
    }
    const body = {
      status: outcome.status, reason: outcome.reason, message: outcome.message, path, main_path: main,
      output_id: outcome.output_id, cached: outcome.cached, engine: outcome.engine, duration_ms: outcome.duration_ms, compiled_at: outcome.compiled_at,
      log: withLog ? outcome.log : "", log_truncated: withLog ? outcome.log_truncated : false, errors: withLog ? outcome.errors : [], pdf,
    };
    // Escapes can double a log's encoded size; trim from the start until the body fits.
    let encoded = Buffer.byteLength(JSON.stringify(body));
    while (encoded > BODY_BUDGET && body.log.length > 0) {
      const cut = tailBytes(body.log, Math.max(0, Buffer.byteLength(body.log) - (encoded - BODY_BUDGET) - 1024));
      body.log = cut.text;
      body.log_truncated = true;
      encoded = Buffer.byteLength(JSON.stringify(body));
    }
    return body;
  }

  return {
    async compile(body) {
      const rootSpec = body["root"];
      if (typeof rootSpec !== "object" || rootSpec === null || Array.isArray(rootSpec)) return invalid("root must be an object");
      const root = await resolver.resolve(rootSpec as Record<string, unknown>);
      const segments = normalizePath(String(body["path"] ?? ""));
      const path = segments.join("/");
      const found = await resolveInside(root.path, segments, path);
      if (!found.exists) return failWith(kspError("E_NOT_FOUND", `"${path}" does not exist`, { path }));
      if (!found.stat.isFile()) return invalid(`"${path}" is not a regular file`, { path });
      const offset = typeof body["offset"] === "number" ? body["offset"] : 0;
      const outputIdArg = body["output_id"];
      if (!/\.tex$/i.test(path)) {
        return answer(path, path, { status: "unavailable", reason: "not_tex", message: "Only .tex files compile to PDF.", output_id: null, cached: false, engine: null, duration_ms: 0, compiled_at: null, log: "", log_truncated: false, errors: [], pdfPath: null, pdf_size: 0, pdf_sha256: "" }, 0, true);
      }
      // The main file: the opened one, or its `% !TEX root` target (inside the root).
      let main = path;
      let partOnly = false;
      const handle = await open(found.real, "r");
      try {
        const head = Buffer.alloc(Math.min(MAIN_SCAN_BYTES, found.stat.size));
        await handle.read(head, 0, head.length, 0);
        const target = magicRoot(head.subarray(0, MAGIC_SCAN_BYTES).toString("utf8"));
        partOnly = target === null && !isMainFile(head.toString("utf8"));
        if (target !== null) {
          const joined = posix.normalize(posix.join(posix.dirname(path), target.replace(/\\/g, "/")));
          const mainSegments = normalizePath(joined);
          const mainFound = await resolveInside(root.path, mainSegments, joined);
          if (!mainFound.exists || !mainFound.stat.isFile()) return failWith(kspError("E_NOT_FOUND", `the % !TEX root file "${joined}" does not exist`, { path: joined }));
          main = mainSegments.join("/");
        }
      } finally {
        await handle.close();
      }
      if (partOnly) {
        return answer(path, main, {
          status: "unavailable", reason: "not_main",
          message: "This file has no \\documentclass, so it is part of a larger document. Add `% !TEX root = <main file>` to its first lines to compile the document it belongs to.",
          output_id: null, cached: false, engine: null, duration_ms: 0, compiled_at: null, log: "", log_truncated: false, errors: [], pdfPath: null, pdf_size: 0, pdf_sha256: "",
        }, 0, true);
      }
      if (typeof outputIdArg === "string") {
        const meta = ID.test(outputIdArg) ? await readMeta(outputIdArg) : null;
        if (meta === null || meta.root !== root.path || meta.main_path !== main) {
          return failWith(kspError("E_NOT_FOUND", "that output is no longer in the cache; compile again", { reason: "output_gone" }));
        }
        return answer(path, main, fromMeta(outputIdArg, meta, true), offset, offset === 0);
      }
      const outcome = await outcomeFor(root.path, main, body["force"] === true);
      return answer(path, main, outcome, offset, true);
    },
  };
}
